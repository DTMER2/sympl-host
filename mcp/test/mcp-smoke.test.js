import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { launch } from "./target.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const [SERVER_COMMAND, SERVER_ARGS] = launch("serve");

function createClient(child) {
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  let nextId = 1;

  rl.on("line", (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const resolver = pending.get(message.id);
    if (!resolver) return;
    pending.delete(message.id);
    resolver(message);
  });

  return (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, 10000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`
      );
    });
}

test("MCP server exposes tools and edits a note", { timeout: 30000 }, async (t) => {
  const vault = await fs.mkdtemp(path.join(os.tmpdir(), "yaml-mcp-test-"));
  const child = spawn(SERVER_COMMAND, SERVER_ARGS, {
    cwd: path.resolve(HERE, ".."),
    env: { ...process.env, SYMPL_VAULT: vault },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(async () => {
    child.kill();
    await fs.rm(vault, { recursive: true, force: true });
  });

  const call = createClient(child);
  const init = await call("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  });
  assert.equal(init.result.serverInfo.name, "sympl");
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`
  );

  const list = await call("tools/list", {});
  const names = list.result.tools.map((tool) => tool.name);
  assert.ok(names.includes("notes_list_documents"));
  assert.ok(names.includes("notes_edit_tab"));
  assert.ok(names.includes("notes_delete_document"));
  assert.ok(names.includes("notes_put_image"));
  assert.ok(names.includes("notes_get_image"));
  assert.ok(names.includes("notes_list_images"));

  const created = await call("tools/call", {
    name: "notes_create_document",
    arguments: {
      title: "テスト",
      tabs: [{ title: "メモ", content: "status: draft\n" }],
    },
  });
  assert.equal(created.result.isError, undefined);
  const createdData = JSON.parse(created.result.content[0].text);
  const tabId = createdData.document.tabs[0].id;

  const edited = await call("tools/call", {
    name: "notes_edit_tab",
    arguments: {
      tabId,
      baseHash: createdData.hashes[tabId],
      mode: "replaceText",
      oldText: "status: draft",
      newText: "status: done",
    },
  });
  const editedData = JSON.parse(edited.result.content[0].text);
  assert.equal(editedData.validation.ok, true);

  const read = await call("tools/call", {
    name: "notes_read_tab",
    arguments: { tabId },
  });
  const readData = JSON.parse(read.result.content[0].text);
  assert.match(readData.content, /status: done/);

  const conflict = await call("tools/call", {
    name: "notes_edit_tab",
    arguments: {
      tabId,
      baseHash: createdData.hashes[tabId],
      mode: "replace",
      content: "overwritten\n",
    },
  });
  assert.equal(conflict.result.isError, true);
  assert.match(conflict.result.content[0].text, /CONFLICT/);

  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==";
  const putImage = await call("tools/call", {
    name: "notes_put_image",
    arguments: { id: "img-smoke", data: png, mimeType: "image/png" },
  });
  const putImageData = JSON.parse(putImage.result.content[0].text);
  assert.equal(putImageData.id, "img-smoke");
  assert.equal(putImageData.type, "image/png");

  const getImage = await call("tools/call", {
    name: "notes_get_image",
    arguments: { id: "img-smoke" },
  });
  const getImageData = JSON.parse(getImage.result.content[0].text);
  assert.equal(getImageData.data, png);
});
