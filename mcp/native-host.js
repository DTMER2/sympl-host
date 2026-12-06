#!/usr/bin/env node
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { asNotesError, assert } from "./lib/errors.js";
import { describeLocation, setLocation } from "./lib/location.js";
import { Vault } from "./lib/vault.js";

const HOST_VERSION = "0.1.0";
const MAX_CHUNK_BYTES = 600_000;
const DEBUG = Boolean(process.env.SYMPL_DEBUG || process.env.YAML_NOTES_DEBUG);

// 保存先の切り替え（setLocation）で入れ替える
let vault = new Vault();
let watcher = null;
let indexWatcher = null;
let pollTimer = null;
let watchTimer = null;
let suppressUntil = 0;
let lastSignature = "";
let pendingNotify = false;

function debug(...args) {
  if (DEBUG) console.error("[sympl-host]", ...args);
}

function sendRaw(payload) {
  const json = JSON.stringify(payload);
  const body = Buffer.from(json, "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([header, body]));
}

function send(payload) {
  const json = JSON.stringify(payload);
  const body = Buffer.from(json, "utf8");

  // Chrome の native messaging はホスト -> Chrome が 1MB まで。
  // 大きい応答は base64 のチャンクに分ける。
  if (body.length <= MAX_CHUNK_BYTES) {
    sendRaw(payload);
    return;
  }

  const total = Math.ceil(body.length / MAX_CHUNK_BYTES);
  for (let index = 0; index < total; index += 1) {
    const slice = body.subarray(
      index * MAX_CHUNK_BYTES,
      Math.min(body.length, (index + 1) * MAX_CHUNK_BYTES)
    );
    sendRaw({
      chunk: true,
      id: payload.id,
      index,
      total,
      b64: slice.toString("base64"),
    });
  }
}

function sendError(id, error) {
  const normalized = asNotesError(error);
  send({ id, ok: false, error: normalized.toJSON() });
}

function respond(id, data) {
  send({ id, ok: true, data });
}

function signatureOfEntries(entries) {
  return entries
    .map(([file, stat]) => `${file}:${stat.mtimeMs}:${stat.size}`)
    .sort()
    .join("|");
}

async function collectSignature() {
  const entries = [];
  try {
    const indexStat = await fsp.stat(vault.indexPath);
    entries.push(["index", indexStat]);
  } catch {
    // Vault がまだない
  }
  try {
    for (const docId of await fsp.readdir(vault.docsDir)) {
      const dir = path.join(vault.docsDir, docId);
      const stat = await fsp.stat(dir).catch(() => null);
      if (!stat?.isDirectory()) continue;
      for (const name of await fsp.readdir(dir)) {
        if (!/\.(?:yaml|md)$/.test(name)) continue;
        const fileStat = await fsp.stat(path.join(dir, name)).catch(() => null);
        if (fileStat) entries.push([`${docId}/${name}`, fileStat]);
      }
    }
  } catch {
    // まだない
  }
  return signatureOfEntries(entries);
}

// 自分で書いた直後の状態を「既知」にしておく。そうしないと抑止が明けたあと、
// 自分の保存を外部の変更としてエディタへ送り返し、編集中の内容を読み込み直させてしまう
async function rememberOwnWrite() {
  if (!watcher && !pollTimer) return;
  lastSignature = await collectSignature();
}

function notifyChanged() {
  pendingNotify = true;
  clearTimeout(watchTimer);

  // 自分の保存直後はイベントを抑える。ただし、その間に起きた外部変更を
  // 捨てないように、抑止が終わってからもう一度確認する。
  const delay = Math.max(0, suppressUntil - Date.now()) + 250;
  watchTimer = setTimeout(() => {
    void collectSignature().then((signature) => {
      if (Date.now() < suppressUntil) {
        notifyChanged();
        return;
      }
      if (!pendingNotify) return;
      if (signature === lastSignature) {
        pendingNotify = false;
        return;
      }
      lastSignature = signature;
      pendingNotify = false;
      send({ event: "changed", at: Date.now() });
    });
  }, delay);
}

async function startPolling() {
  if (pollTimer) return;
  lastSignature = await collectSignature();
  pollTimer = setInterval(() => {
    void collectSignature().then((signature) => {
      if (signature === lastSignature) return;
      if (Date.now() < suppressUntil) return;
      lastSignature = signature;
      send({ event: "changed", at: Date.now() });
    });
  }, 1500);
}

async function startWatching() {
  if (watcher || pollTimer) return;
  await vault.ensure();

  // Linux の再帰 fs.watch（Node 20/22）は、ファイルの inode を見張る。Vault は
  // 一時ファイル + rename で保存するので、一度保存したファイルはそれ以降の変更が
  // 通知されなくなる（CI で確認）。Linux では確実なポーリングを使う
  if (process.platform === "linux") {
    await startPolling();
    debug("polling", vault.docsDir);
    return;
  }

  lastSignature = await collectSignature();

  try {
    watcher = fs.watch(
      vault.docsDir,
      { recursive: true, persistent: true },
      (_event, filename) => {
        if (!filename) return;
        const name = String(filename);
        if (
          name.includes(".tmp-") ||
          name.startsWith(".history") ||
          name.startsWith(".trash") ||
          name.endsWith(".lock")
        ) {
          return;
        }
        notifyChanged();
      }
    );
    watcher.on("error", () => {
      watcher?.close();
      watcher = null;
      void startPolling();
    });

    indexWatcher = fs.watch(vault.root, { persistent: true }, (_event, filename) => {
      if (filename && String(filename) !== "index.json") return;
      notifyChanged();
    });
    indexWatcher.on("error", () => {
      indexWatcher?.close();
      indexWatcher = null;
    });
    debug("watching", vault.docsDir);
  } catch {
    await startPolling();
  }
}

function stopWatching() {
  watcher?.close();
  watcher = null;
  indexWatcher?.close();
  indexWatcher = null;
  clearInterval(pollTimer);
  pollTimer = null;
  clearTimeout(watchTimer);
  watchTimer = null;
}

async function handleMessage(message) {
  const { id, op } = message ?? {};
  if (!op) {
    sendError(id, new Error("op がありません"));
    return;
  }

  try {
    switch (op) {
      case "hello":
        respond(id, {
          host: "sympl-host",
          version: HOST_VERSION,
          root: vault.root,
        });
        return;

      case "load": {
        const result = await vault.loadState();
        respond(id, result.data);
        return;
      }

      case "save": {
        suppressUntil = Date.now() + 1200;
        const result = await vault.saveState({
          state: message.state,
          baseHashes: message.baseHashes,
          baseDocIds: message.baseDocIds,
        });
        await rememberOwnWrite();
        respond(id, result.data);
        return;
      }

      case "import": {
        suppressUntil = Date.now() + 1200;
        const result = await vault.importState(message.state);
        await rememberOwnWrite();
        respond(id, result.data);
        return;
      }

      case "getTab": {
        const result = await vault.readTab(message.tabId, {
          offset: message.offset,
          limit: message.limit,
        });
        respond(id, result.data);
        return;
      }

      case "getImage": {
        const result = await vault.getImage(message.imageId);
        respond(id, result);
        return;
      }

      case "saveImage": {
        const result = await vault.putImage({
          id: message.imageId,
          data: message.data,
          mimeType: message.mimeType,
          width: message.width,
          height: message.height,
        });
        respond(id, result);
        return;
      }

      case "listImages": {
        const result = await vault.listImages();
        respond(id, result);
        return;
      }

      case "watch":
        await startWatching();
        respond(id, { watching: true, root: vault.root });
        return;

      case "getLocation":
        respond(id, describeLocation(vault.root));
        return;

      case "getNoteFileExtension":
      case "setNoteFileExtension": {
        const current = vault;
        let extension;
        if (op === "setNoteFileExtension") {
          assert(message.root === current.root, "CONFLICT", "同期フォルダが切り替わりました。");
          suppressUntil = Date.now() + 1200;
          extension = await current.setNoteFileExtension(message.extension);
          if (current === vault) await rememberOwnWrite();
        } else {
          extension = await current.getNoteFileExtension();
        }
        respond(id, { root: current.root, extension });
        return;
      }

      case "setLocation": {
        const info = await setLocation({
          base: message.base,
          rootName: message.rootName,
          path: message.path,
          confirm: message.confirm,
        });
        if (info.root !== vault.root) {
          // 古い保存先の変更通知を止めて、新しい保存先を見張り直す
          const watching = Boolean(watcher || pollTimer);
          stopWatching();
          vault = new Vault(info.root);
          if (watching) await startWatching();
        }
        respond(id, info);
        return;
      }

      case "ping":
        respond(id, { at: Date.now(), root: vault.root });
        return;

      default:
        sendError(id, new Error(`未知の op です: ${op}`));
    }
  } catch (error) {
    debug("error", op, error);
    sendError(id, error);
  }
}

let input = Buffer.alloc(0);

process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, chunk]);
  while (input.length >= 4) {
    const length = input.readUInt32LE(0);
    if (length === 0) {
      input = input.subarray(4);
      continue;
    }
    if (input.length < 4 + length) return;
    const body = input.subarray(4, 4 + length);
    input = input.subarray(4 + length);

    let message;
    try {
      message = JSON.parse(body.toString("utf8"));
    } catch (error) {
      sendError(null, error);
      continue;
    }
    void handleMessage(message);
  }
});

process.stdin.on("end", () => {
  stopWatching();
  process.exit(0);
});

process.stdout.on("error", (error) => {
  // Chrome がポートを閉じた後に書き込むと EPIPE になる。静かに終了する。
  if (error?.code === "EPIPE") process.exit(0);
  debug("stdout error", error);
});

process.on("SIGTERM", () => {
  stopWatching();
  process.exit(0);
});

debug("started", vault.root, process.argv[2] || "");
