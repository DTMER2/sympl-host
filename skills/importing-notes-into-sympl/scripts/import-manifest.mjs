#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

class CliError extends Error {}

function reportFatal(error) {
  if (error instanceof CliError) {
    console.error(error.message);
  } else {
    console.error(error?.stack || error?.message || String(error));
  }
  process.exitCode = 1;
}

process.once("uncaughtException", reportFatal);
process.once("unhandledRejection", reportFatal);

function usage(message) {
  if (message) console.error(message);
  console.error(`
usage: node import-manifest.mjs <manifest.json> [--dry-run] [--vault <path>] [--mcp <path/to/mcp/server.js>]

manifest.json:
{
  "title": "ドキュメント名",
  "tabs": [
    { "title": "タブ名", "file": "tabs/example.yaml" }
  ],
  "images": [
    { "id": "img-example", "file": "media/example.png",
      "mimeType": "image/png", "width": 1200, "height": 896 }
  ]
}

--dry-run はファイル・YAML・画像参照・同名ドキュメントを確認するだけで、
Vault には書き込みません。
`);
  process.exit(2);
}

function expandHome(value) {
  if (value === "~") return process.env.HOME || value;
  if (value.startsWith("~/")) return path.join(process.env.HOME || "", value.slice(2));
  return value;
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

// Sympl の MCP サーバー（mcp/server.js）の場所。
// --mcp <server.js> > 環境変数 SYMPL_MCP（旧名 YAML_NOTES_MCP）> 今いる場所とこのスクリプトから上へたどって探す
async function findServerUpward(start) {
  let dir = path.resolve(start);
  for (;;) {
    const candidate = path.join(dir, "mcp", "server.js");
    if (await exists(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function optionValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] || "" : null;
}

const serverArg = optionValue("--mcp") ?? (process.env.SYMPL_MCP || process.env.YAML_NOTES_MCP || "");
const SERVER_PATH = serverArg
  ? path.resolve(expandHome(serverArg))
  : (await findServerUpward(process.cwd())) ?? (await findServerUpward(HERE));
if (!SERVER_PATH || !(await exists(SERVER_PATH))) {
  console.error(
    "Sympl の MCP サーバー（mcp/server.js）が見つかりません。" +
      " --mcp <path/to/mcp/server.js> か環境変数 SYMPL_MCP で指定してください。"
  );
  process.exit(2);
}
const MCP_ROOT = path.dirname(SERVER_PATH);
const SDK_ROOT = path.join(
  MCP_ROOT,
  "node_modules",
  "@modelcontextprotocol",
  "sdk",
  "dist",
  "esm"
);

if (!(await exists(SDK_ROOT))) {
  console.error(`MCP SDK がありません。先に \`npm --prefix "${MCP_ROOT}" install\` を実行してください。`);
  process.exit(2);
}

const { Client } = await import(
  pathToFileURL(path.join(SDK_ROOT, "client", "index.js")).href
);
const { StdioClientTransport } = await import(
  pathToFileURL(path.join(SDK_ROOT, "client", "stdio.js")).href
);
const yamlModule = await import(
  pathToFileURL(path.join(MCP_ROOT, "node_modules", "js-yaml", "index.js")).href
);
const yaml = yamlModule.default ?? yamlModule;

function resolveFile(baseDir, value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("file が空です");
  }
  const expanded = expandHome(value);
  return path.isAbsolute(expanded) ? expanded : path.resolve(baseDir, expanded);
}

function fail(message) {
  throw new CliError(message);
}

const args = process.argv.slice(2);
let manifestArg = "";
let vault = process.env.SYMPL_VAULT || process.env.YAML_NOTES_VAULT || "";
let dryRun = false;

for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "--dry-run") {
    dryRun = true;
  } else if (arg === "--mcp") {
    index += 1; // 上で読んでいる
  } else if (arg === "--vault") {
    vault = args[index + 1] || "";
    index += 1;
    if (!vault) usage("--vault の後にパスを指定してください");
  } else if (arg === "--help" || arg === "-h") {
    usage();
  } else if (arg.startsWith("-")) {
    usage(`unknown option: ${arg}`);
  } else if (!manifestArg) {
    manifestArg = arg;
  } else {
    usage(`unexpected argument: ${arg}`);
  }
}

if (!manifestArg) usage("manifest.json を指定してください");

const manifestPath = path.resolve(manifestArg);
const baseDir = path.dirname(manifestPath);
let manifest;
try {
  manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
} catch (error) {
  fail(`manifest.json を読めません: ${error.message}`);
}

const title = typeof manifest.title === "string" ? manifest.title.trim() : "";
if (!title) fail("manifest.title が空です");
if (!Array.isArray(manifest.tabs) || manifest.tabs.length === 0) {
  fail("manifest.tabs が空です");
}
if (manifest.tabs.length > 100) fail("タブが多すぎます（上限 100）");

const tabs = [];
for (const [index, tab] of manifest.tabs.entries()) {
  const tabTitle = typeof tab?.title === "string" ? tab.title.trim() : "";
  if (!tabTitle) fail(`tabs[${index}].title が空です`);
  let content;
  try {
    content = await fs.readFile(resolveFile(baseDir, tab.file), "utf8");
  } catch (error) {
    fail(`タブ「${tabTitle}」のファイルを読めません: ${error.message}`);
  }
  if (!content.trim()) fail(`タブ「${tabTitle}」の内容が空です`);

  let docs;
  try {
    docs = yaml.loadAll(content, undefined, { schema: yaml.DEFAULT_SCHEMA });
  } catch (error) {
    fail(`タブ「${tabTitle}」のYAMLが不正です: ${error.message}`);
  }
  for (const [docIndex, doc] of docs.entries()) {
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      fail(`タブ「${tabTitle}」の ${docIndex + 1} 番目の文書がマップではありません`);
    }
    const keys = Object.keys(doc);
    if (keys.includes("単元")) {
      fail(
        `タブ「${tabTitle}」の ${docIndex + 1} 番目の文書が \`単元:\` を使っています。` +
          " 対象名をトップレベルキーにする（writing-sympl-notes の形式）に直してください。"
      );
    }
    if (keys.length !== 1) {
      fail(
        `タブ「${tabTitle}」の ${docIndex + 1} 番目の文書にトップレベルキーが複数あります: ${keys.join(", ")}`
      );
    }
    // 「対象: 一行の説明」も「対象: の下にマップ／配列」もよい。空（対象: だけ）は書き忘れとみなす
    const value = doc[keys[0]];
    if (value === null || value === undefined || value === "") {
      fail(
        `タブ「${tabTitle}」の ${docIndex + 1} 番目の文書「${keys[0]}」に中身がありません。` +
          " 1行の説明を値に書くか、下に性質を並べてください。"
      );
    }
  }

  tabs.push({ title: tabTitle, content, docs: docs.length });
}

const images = Array.isArray(manifest.images) ? manifest.images : [];
for (const [index, image] of images.entries()) {
  if (!/^img-[A-Za-z0-9_-]{1,120}$/.test(image?.id || "")) {
    fail(`images[${index}].id は img- で始まるIDにしてください`);
  }
  if (!(await exists(resolveFile(baseDir, image.file)))) {
    fail(`画像 ${image.id} のファイルが見つかりません: ${image.file}`);
  }
}

const imageRefs = new Map();
for (const tab of tabs) {
  for (const match of tab.content.matchAll(
    /#\s*yaml-image:\/\/([A-Za-z0-9_-]+)\?w=(\d+)/g
  )) {
    const id = match[1];
    if (!imageRefs.has(id)) imageRefs.set(id, []);
    imageRefs.get(id).push(tab.title);
  }
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(MCP_ROOT, "server.js")],
  env: vault ? { ...process.env, SYMPL_VAULT: vault } : { ...process.env },
});
const client = new Client(
  { name: "sympl-import", version: "0.0.1" },
  { capabilities: {} }
);
await client.connect(transport);

function parseResult(result, label) {
  if (result?.isError) {
    throw new Error(`${label}: ${result.content?.[0]?.text || "MCP error"}`);
  }
  const text = result?.content?.find((item) => item.type === "text")?.text;
  return text ? JSON.parse(text) : result?.structuredContent;
}

async function callTool(name, args) {
  return parseResult(
    await client.callTool({ name, arguments: args }),
    name
  );
}

try {
  const docs = await callTool("notes_list_documents", { query: title });
  if (docs.documents?.some((doc) => doc.title === title)) {
    fail(
      `同名のドキュメントが既にあります: ${title}\n` +
        "新規作成せず、既存ドキュメントを notes_edit_tab で更新してください。"
    );
  }

  const existingImages = await callTool("notes_list_images", {});
  const availableImages = new Set(
    (existingImages.images || []).map((image) => image.id)
  );
  for (const image of images) availableImages.add(image.id);

  const missing = [...imageRefs.keys()].filter((id) => !availableImages.has(id));
  if (missing.length > 0) {
    fail(
      `本文が参照している画像が Vault にも manifest にもありません: ${missing.join(", ")}`
    );
  }

  console.log(`source: ${manifestPath}`);
  console.log(`title:  ${title}`);
  for (const tab of tabs) {
    console.log(`  tab: ${tab.title} (${tab.docs} documents)`);
  }
  console.log(`images: ${images.length} new, ${existingImages.images?.length || 0} existing`);
  for (const [id, tabTitles] of imageRefs) {
    console.log(`  ref: ${id} <- ${tabTitles.join(", ")}`);
  }

  if (dryRun) {
    console.log("dry-run: OK（Vault には書き込んでいません）");
    process.exitCode = 0;
  } else {
    for (const image of images) {
      const file = resolveFile(baseDir, image.file);
      const bytes = await fs.readFile(file);
      const saved = await callTool("notes_put_image", {
        id: image.id,
        data: bytes.toString("base64"),
        ...(image.mimeType ? { mimeType: image.mimeType } : {}),
        ...(Number.isFinite(image.width) ? { width: image.width } : {}),
        ...(Number.isFinite(image.height) ? { height: image.height } : {}),
      });
      console.log(
        `image: ${saved.id} ${saved.type} ${saved.size}B` +
          (existingImages.images?.some((item) => item.id === saved.id)
            ? " (overwrite)"
            : "")
      );
    }

    const created = await callTool("notes_create_document", {
      title,
      tabs: tabs.map((tab) => ({ title: tab.title, content: tab.content })),
    });
    const document = created.document;
    console.log(`created: ${document.id} ${document.title}`);

    const detail = await callTool("notes_get_document", {
      documentId: document.id,
    });
    for (const tab of detail.document.tabs) {
      const [read, validation] = await Promise.all([
        callTool("notes_read_tab", { tabId: tab.id }),
        callTool("notes_validate_yaml", { tabId: tab.id }),
      ]);
      const docCount = (read.content.match(/^---$/gm) || []).length + 1;
      console.log(
        `verify: ${tab.title} docs=${docCount} validation=${validation.ok}`
      );
      if (!validation.ok) {
        throw new Error(`タブ「${tab.title}」のYAML検証に失敗しました`);
      }
    }
    console.log("done. 拡張を再読み込みして表示を確認してください。");
  }
} finally {
  await client.close();
}
