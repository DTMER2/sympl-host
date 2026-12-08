import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { cloudConflictsFor } from "./cloud-conflicts.js";
import { resolveVaultPath } from "./config.js";
import { NotesError, assert } from "./errors.js";
import { validateYaml } from "./yaml.js";

export const SCHEMA_VERSION = 2;
export const DEFAULT_DOC_TITLE = "無題のドキュメント";
export const MAX_TAB_BYTES = 2 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const IMAGE_ID_PATTERN = /^img-[A-Za-z0-9_-]{1,120}$/;
const IMAGE_EXTENSIONS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 30000;
const LOCK_RETRY_MS = 30;
const DEFAULT_NOTE_FILE_EXTENSION = "yaml";
const NOTE_FILE_EXTENSIONS = ["yaml", "md"];
// 保存のたびに iCloud の競合版を探すと osascript の起動が重いので、間隔を空ける
const CONFLICT_SCAN_INTERVAL_MS = 10000;
const CONFLICT_COPY_SUFFIX = "（競合コピー）";

export function now() {
  return Date.now();
}

export function hashContent(content) {
  return `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`;
}

const EMPTY_CONTENT_HASH = hashContent("");

// iCloud の競合版から作る競合コピーのタブ ID。同じ競合を別の端末（iOS）も取り込んだとき
// 同じ ID になり、index.json を突き合わせたときに 1 つにまとまる。iOS の
// VaultStore.conflictCopyId と同じ規則
export function conflictCopyId(tabId, content) {
  const digest = createHash("sha256").update(`${tabId}\n${content}`, "utf8").digest("hex");
  return `tab-conflict-${digest.slice(0, 32)}`;
}

// index.json の構造: ドキュメントとタブの所属・順序・タイトル、ファイル名の記録。
// 更新日時と、開いているドキュメント・タブ（端末ごとの表示）は含めない
export function indexStructure(index) {
  const fileNames = index?.fileNames && typeof index.fileNames === "object" ? index.fileNames : {};
  return JSON.stringify({
    schemaVersion: index?.schemaVersion,
    noteFileExtension: index?.noteFileExtension,
    fileNames: Object.keys(fileNames).sort().map((id) => [id, fileNames[id]]),
    documents: (Array.isArray(index?.documents) ? index.documents : []).map((doc) => ({
      id: doc?.id,
      title: doc?.title,
      createdAt: doc?.createdAt,
      tabs: (Array.isArray(doc?.tabs) ? doc.tabs : []).map((tab) => ({
        id: tab?.id,
        title: tab?.title,
        createdAt: tab?.createdAt,
      })),
    })),
  });
}

export function createDocId() {
  return `doc-${randomUUID()}`;
}

export function createTabId() {
  return `tab-${randomUUID()}`;
}

export function isSafeId(value) {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampText(value, max) {
  const text = typeof value === "string" ? value : "";
  return text.length > max ? text.slice(0, max) : text;
}

function cleanTitle(value, fallback) {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? text.slice(0, 120) : fallback;
}

function safeNumber(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

async function atomicWrite(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${Math.random()
    .toString(36)
    .slice(2)}`;
  await fs.writeFile(temp, content, "utf8");
  await fs.rename(temp, file);
}

async function atomicWriteBuffer(file, buffer) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${Math.random()
    .toString(36)
    .slice(2)}`;
  await fs.writeFile(temp, buffer);
  await fs.rename(temp, file);
}

function createImageId() {
  return `img-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

function assertImageId(value) {
  assert(
    typeof value === "string" && IMAGE_ID_PATTERN.test(value),
    "INVALID_ARGUMENT",
    `不正な画像 ID: ${value}`
  );
  return value;
}

function normalizeImageData(value) {
  const text = typeof value === "string" ? value.trim() : "";
  const match = text.match(/^data:[^;]+;base64,(.*)$/s);
  const base64 = (match ? match[1] : text).replace(/\s+/g, "");
  assert(
    base64.length > 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(base64),
    "INVALID_ARGUMENT",
    "画像データは base64 で指定してください"
  );
  const buffer = Buffer.from(base64, "base64");
  assert(
    buffer.length > 0,
    "INVALID_ARGUMENT",
    "画像データが空です"
  );
  assert(
    buffer.length <= MAX_IMAGE_BYTES,
    "TOO_LARGE",
    `画像が大きすぎます（上限 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)}MB）`
  );
  return { buffer };
}

function detectImageType(buffer, fallback = "image/png") {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  if (buffer.subarray(0, 6).toString("ascii") === "GIF87a" ||
      buffer.subarray(0, 6).toString("ascii") === "GIF89a") {
    return "image/gif";
  }
  return fallback;
}

async function readIfExists(file) {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

/* ---------- ファイル名（設定したタイトルから作る） ---------- */

// ファイル名に使えない文字を _ に置き換え、両端の空白や予約名を避ける。
const UNSAFE_FILENAME = /[\\/:*?"<>|\u0000-\u001f]/g;
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const MAX_NAME_BYTES = 240;

function limitNameBytes(name, maximum) {
  let result = "";
  let bytes = 0;
  for (const character of name) {
    bytes += Buffer.byteLength(character);
    if (bytes > maximum) break;
    result += character;
  }
  return result.replace(/[. ]+$/, "");
}

function cleanFileNamePart(value) {
  const text = typeof value === "string" ? value.replace(UNSAFE_FILENAME, "_").trim() : "";
  const name = limitNameBytes(text.replace(/^\.+/, ""), 115);
  return RESERVED_NAMES.test(name) ? `_${name}` : name;
}

function legacyNamePart(title) {
  return title.replace(UNSAFE_FILENAME, "_").trim().slice(0, 80);
}

function filenameKey(name) {
  return name.normalize("NFC").toLowerCase();
}

function isRecordedName(name) {
  return typeof name === "string" && name !== "." && name !== ".." &&
    name.length > 0 && !/[\\/:*?"<>|\u0000-\u001f]/.test(name) &&
    Buffer.byteLength(name, "utf8") <= 250;
}

function tabFileName(tab) {
  return cleanFileNamePart(tab.title) || tab.id;
}

/* ---------- index.json ---------- */

function emptyIndex() {
  return {
    schemaVersion: SCHEMA_VERSION,
    documents: [],
    ui: { activeDocumentId: null },
    fileNames: {},
    noteFileExtension: DEFAULT_NOTE_FILE_EXTENSION,
  };
}

function normalizeIndex(raw) {
  if (!raw || typeof raw !== "object") {
    throw new NotesError("IO_ERROR", "index.json の形式が不正です");
  }

  const documents = [];
  const docIds = new Set();
  const tabIds = new Set();

  for (const rawDoc of Array.isArray(raw.documents) ? raw.documents : []) {
    if (!rawDoc || typeof rawDoc !== "object") continue;
    if (!isSafeId(rawDoc.id) || docIds.has(rawDoc.id)) continue;

    const tabs = [];
    for (const rawTab of Array.isArray(rawDoc.tabs) ? rawDoc.tabs : []) {
      if (!rawTab || typeof rawTab !== "object") continue;
      if (!isSafeId(rawTab.id) || tabIds.has(rawTab.id)) continue;
      const createdAt = safeNumber(rawTab.createdAt, now());
      tabs.push({
        id: rawTab.id,
        title: cleanTitle(rawTab.title, `タブ ${tabs.length + 1}`),
        createdAt,
        updatedAt: safeNumber(rawTab.updatedAt, createdAt),
      });
      tabIds.add(rawTab.id);
    }

    const createdAt = safeNumber(rawDoc.createdAt, now());
    const activeTabId = tabs.some((tab) => tab.id === rawDoc.activeTabId)
      ? rawDoc.activeTabId
      : tabs[0]?.id ?? null;

    documents.push({
      id: rawDoc.id,
      title: cleanTitle(rawDoc.title, DEFAULT_DOC_TITLE),
      activeTabId,
      createdAt,
      updatedAt: safeNumber(rawDoc.updatedAt, createdAt),
      tabs,
    });
    docIds.add(rawDoc.id);
  }

  let activeDocumentId = raw?.ui?.activeDocumentId ?? null;
  if (!documents.some((doc) => doc.id === activeDocumentId)) {
    activeDocumentId = null;
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    documents,
    ui: { activeDocumentId },
    fileNames: normalizeFileNames(raw?.fileNames),
    noteFileExtension: raw.noteFileExtension === "md" ? "md" : DEFAULT_NOTE_FILE_EXTENSION,
  };
}

// タブ ID → 拡張子を除いた実ファイル名。タイトルは持たない：リネームは
// すべて ID で記録する（タイトルを変えると次回の書き込みで作り直す）。
function normalizeFileNames(value) {
  const names = Object.create(null);
  if (!value || typeof value !== "object" || Array.isArray(value)) return names;
  for (const [id, name] of Object.entries(value)) {
    if (isSafeId(id) && isRecordedName(name)) names[id] = name;
  }
  return names;
}

function normalizeIncomingState(value) {
  const source = value && typeof value === "object" ? value : {};
  const documents = [];
  const docIds = new Set();
  const tabIds = new Set();
  let totalBytes = 0;

  for (const rawDoc of Array.isArray(source.documents) ? source.documents : []) {
    if (!rawDoc || typeof rawDoc !== "object") continue;
    assert(
      isSafeId(rawDoc.id),
      "INVALID_ARGUMENT",
      `ドキュメント ID が不正です: ${rawDoc.id}`
    );
    assert(
      !docIds.has(rawDoc.id),
      "INVALID_ARGUMENT",
      `ドキュメント ID が重複しています: ${rawDoc.id}`
    );

    const tabs = [];
    for (const rawTab of Array.isArray(rawDoc.tabs) ? rawDoc.tabs : []) {
      if (!rawTab || typeof rawTab !== "object") continue;
      assert(
        isSafeId(rawTab.id),
        "INVALID_ARGUMENT",
        `タブ ID が不正です: ${rawTab.id}`
      );
      assert(
        !tabIds.has(rawTab.id),
        "INVALID_ARGUMENT",
        `タブ ID が重複しています: ${rawTab.id}`
      );
      const content = typeof rawTab.content === "string" ? rawTab.content : "";
      const bytes = Buffer.byteLength(content, "utf8");
      assert(
        bytes <= MAX_TAB_BYTES,
        "TOO_LARGE",
        `タブが大きすぎます: ${rawTab.id}`
      );
      totalBytes += bytes;
      assert(
        totalBytes <= MAX_TOTAL_BYTES,
        "TOO_LARGE",
        "ノート全体が大きすぎます"
      );
      const createdAt = safeNumber(rawTab.createdAt, now());
      tabs.push({
        id: rawTab.id,
        title: cleanTitle(rawTab.title, `タブ ${tabs.length + 1}`),
        createdAt,
        updatedAt: safeNumber(rawTab.updatedAt, createdAt),
        content,
      });
      tabIds.add(rawTab.id);
    }

    const createdAt = safeNumber(rawDoc.createdAt, now());
    const activeTabId = tabs.some((tab) => tab.id === rawDoc.activeTabId)
      ? rawDoc.activeTabId
      : tabs[0]?.id ?? null;

    documents.push({
      id: rawDoc.id,
      title: cleanTitle(rawDoc.title, DEFAULT_DOC_TITLE),
      activeTabId,
      createdAt,
      updatedAt: safeNumber(rawDoc.updatedAt, createdAt),
      tabs,
    });
    docIds.add(rawDoc.id);
  }

  let activeDocumentId = source.activeDocumentId ?? null;
  if (!documents.some((doc) => doc.id === activeDocumentId)) {
    activeDocumentId = null;
  }

  return { documents, activeDocumentId };
}

function summaryTab(tab, hash = undefined) {
  return {
    id: tab.id,
    title: tab.title,
    createdAt: tab.createdAt,
    updatedAt: tab.updatedAt,
    ...(hash !== undefined ? { hash } : {}),
  };
}

function summaryDoc(doc) {
  return {
    id: doc.id,
    title: doc.title,
    activeTabId: doc.activeTabId,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    tabCount: doc.tabs.length,
    tabs: doc.tabs.map((tab) => summaryTab(tab)),
  };
}

export class Vault {
  constructor(root = resolveVaultPath(), options = {}) {
    this.root = path.resolve(root);
    this.historyLimit = Number.isInteger(options.historyLimit)
      ? options.historyLimit
      : 20;
    // index.json とノートのファイルを書いた・消したときに、そのパスで呼ぶ。
    // native host が自分の書き込みと外部の変更を見分けるのに使う
    this.onWrite = typeof options.onWrite === "function" ? options.onWrite : null;
    // iCloud の競合版を読む口（lib/cloud-conflicts.js）。テストでは差し替える
    this.cloudConflicts = options.cloudConflicts !== undefined
      ? options.cloudConflicts
      : cloudConflictsFor(this.root);
    this.conflictScanIntervalMs = Number.isFinite(options.conflictScanIntervalMs)
      ? options.conflictScanIntervalMs
      : CONFLICT_SCAN_INTERVAL_MS;
  }

  #conflictScanAt = 0;

  #wrote(file) {
    try {
      this.onWrite?.(file);
    } catch {
      // 通知の失敗で保存を失敗させない
    }
  }

  get indexPath() {
    return path.join(this.root, "index.json");
  }

  get docsDir() {
    return path.join(this.root, "docs");
  }

  get historyDir() {
    return path.join(this.root, ".history");
  }

  get imagesDir() {
    return path.join(this.root, "images");
  }

  get trashDir() {
    return path.join(this.root, ".trash");
  }

  // ドキュメントのフォルダ。リネーム済み（fileNames に tab ごとの記録のある）
  // ドキュメントはタイトル名のフォルダ、記録のない（旧形式の）ドキュメントは
  // ID 名のフォルダ。title を渡さなければ ID 名。
  docDir(docId, title = null) {
    assert(isSafeId(docId), "INVALID_ARGUMENT", `不正なドキュメント ID: ${docId}`);
    const cleaned = title ? cleanFileNamePart(title) : "";
    const name = cleaned || docId;
    return path.join(this.docsDir, name);
  }

  // タブのファイル。docDir と同じ規則でフォルダを決めてから fileNames を引く。
  tabPath(doc, tab, fileNames, extension = DEFAULT_NOTE_FILE_EXTENSION) {
    assert(isSafeId(tab.id), "INVALID_ARGUMENT", `不正なタブ ID: ${tab.id}`);
    const dirName = this.#docDirName(doc, fileNames);
    const name = fileNames[tab.id] ?? tabFileName(tab);
    const suffix = extension === "md" ? "md" : DEFAULT_NOTE_FILE_EXTENSION;
    return path.join(this.docsDir, dirName, `${name}.${suffix}`);
  }

  // index.fileNames を見ながら、このドキュメントのフォルダ名を決める。
  // タイトルがファイル名に使えて、記録のあるタブが 1 つでもあれば（＝移行
  // 済み・リネーム済み）タイトル名。さもなくば ID 名（旧形式のまま）。
  #docDirName(doc, fileNames = {}) {
    const cleaned = cleanFileNamePart(doc.title);
    if (!cleaned) return doc.id;
    const hasNames = doc.tabs?.some?.((tab) => fileNames[tab.id]) ?? false;
    return hasNames ? cleaned : doc.id;
  }

  async ensure() {
    await fs.mkdir(this.docsDir, { recursive: true });
    await fs.mkdir(this.historyDir, { recursive: true });
    await fs.mkdir(this.trashDir, { recursive: true });
    await fs.mkdir(this.imagesDir, { recursive: true });
    try {
      await fs.writeFile(
        this.indexPath,
        `${JSON.stringify(emptyIndex(), null, 2)}\n`,
        { encoding: "utf8", flag: "wx" }
      );
      this.#wrote(this.indexPath);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }

  async readIndex() {
    await this.ensure();
    const raw = await readIfExists(this.indexPath);
    if (raw === null) return emptyIndex();
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new NotesError(
        "IO_ERROR",
        `index.json を読み込めません: ${error.message}`
      );
    }
    return normalizeIndex(parsed);
  }

  async writeIndex(index) {
    // 構造の変わらない書き込み（本文の編集に伴う更新日時、開いているタブの切り替え）は
    // しない。index.json は全端末が書く 1 つのファイルで、書くたびに iCloud の競合の
    // もとになる。更新日時は読むときにファイルの更新時刻で補う（#fileTime）
    const raw = await readIfExists(this.indexPath);
    if (raw !== null) {
      try {
        if (indexStructure(JSON.parse(raw)) === indexStructure(index)) return;
      } catch {
        // 読めない index.json は書き直す
      }
    }
    await atomicWrite(this.indexPath, `${JSON.stringify(index, null, 2)}\n`);
    this.#wrote(this.indexPath);
  }

  async getNoteFileExtension() {
    const index = await this.readIndex();
    return index.noteFileExtension;
  }

  async setNoteFileExtension(extension) {
    assert(extension === "yaml" || extension === "md", "INVALID_ARGUMENT", "同期ファイルの保存形式が不正です");
    return this.withLock(async () => {
      const index = await this.readIndex();
      if (extension === index.noteFileExtension) return extension;
      const current = await this.#loadCurrentTabs(index);
      assert([...current.values()].every(({ exists }) => exists),
        "CONFLICT", "同期フォルダで一部のノートが見つかりません。同期を確認してから再試行してください。");
      await this.#publishNames({ ...index, noteFileExtension: extension }, index.documents, current);
      return extension;
    });
  }

  async #findTabFile(index, doc, tab) {
    const recorded = index.fileNames[tab.id];
    const dir = this.#docDirName(doc, index.fileNames);
    const names = recorded ? [recorded, tab.id] : [tab.id];
    const legacyTitle = legacyNamePart(doc.title);
    const legacyName = [legacyTitle, legacyNamePart(tab.title)].filter(Boolean).join(" - ");
    // 古いインデックスが書き直されると、タブのファイル名が80文字に切られていた。
    if (recorded && legacyName.length > 80 && recorded === legacyName.slice(0, 80) &&
        isRecordedName(legacyName) && !Object.values(index.fileNames).includes(legacyName)) {
      names.push(legacyName);
    }
    const dirs = new Set([dir, doc.id]);
    if (isRecordedName(legacyTitle)) dirs.add(legacyTitle);
    // 設定の拡張子を先にすべて探し、なければもう一方も探す（iOS の VaultStore と
    // 同じ）。別の端末が拡張子を切り替えた直後は、index.json だけが先に届き、
    // ファイルはまだ前の拡張子のことがある。見つけたファイルは次の公開で
    // 設定の拡張子へ移る（#publishNames の preferredPaths）
    const extensions = [index.noteFileExtension, ...NOTE_FILE_EXTENSIONS.filter(
      (extension) => extension !== index.noteFileExtension
    )];
    for (const extension of extensions) {
      for (const name of names) {
        for (const directory of dirs) {
          const file = path.join(this.docsDir, directory, `${name}.${extension}`);
          const content = await readIfExists(file);
          if (content !== null) return { file, content };
        }
      }
    }
    if (!recorded || !isRecordedName(legacyTitle)) return null;

    // 旧版では同名フォルダに番号を付けてもインデックスに記録していなかった。
    const matches = [];
    for (const entry of await fs.readdir(this.docsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(`${legacyTitle} `)) continue;
      if (!/^\d+$/.test(entry.name.slice(legacyTitle.length + 1))) continue;
      for (const name of names) {
        const file = path.join(this.docsDir, entry.name, `${name}.${index.noteFileExtension}`);
        const content = await readIfExists(file);
        if (content !== null) matches.push({ file, content });
      }
    }
    assert(matches.length < 2, "CONFLICT", "タブの保存ファイルを一意に特定できません");
    return matches[0] ?? null;
  }

  async #writeNamedTab(doc, tab, content, { previous, extension, preferredPath, reservedNames }) {
    const dir = this.docDir(doc.id, doc.title);
    const base = preferredPath ? path.parse(preferredPath).name : tabFileName(tab);
    await fs.mkdir(dir, { recursive: true });
    const occupied = new Set((await fs.readdir(dir)).map(filenameKey));
    for (let index = 1; ; index += 1) {
      const suffix = index === 1 ? "" : `_${index}`;
      const name = preferredPath && index === 1
        ? base
        : `${limitNameBytes(base, MAX_NAME_BYTES - suffix.length)}${suffix}`;
      const file = path.join(dir, `${name}.${extension}`);
      if (previous?.file === file) {
        return { name, file, created: false };
      }
      if (occupied.has(filenameKey(path.basename(file)))) continue;
      if (index > 1 && reservedNames.has(filenameKey(file))) continue;
      const handle = await fs.open(file, "wx").catch((error) => {
        if (error.code !== "EEXIST") throw error;
        return null;
      });
      if (!handle) continue;
      try {
        await handle.writeFile(content, "utf8");
        await handle.close();
        this.#wrote(file);
        return { name, file, created: true };
      } catch (error) {
        await handle.close().catch(() => {});
        await fs.unlink(file).catch(() => {});
        throw error;
      }
    }
  }

  async #publishNames(index, documents, current, writes = new Map(), changedDocId = null) {
    const extension = index.noteFileExtension;
    const preferredPaths = new Map();
    for (const doc of documents) {
      const dir = this.docDir(doc.id, doc.title);
      for (const tab of doc.tabs) {
        const file = current.get(tab.id)?.file;
        if (!file || path.extname(file) === `.${extension}`) continue;
        const { name } = path.parse(file);
        preferredPaths.set(tab.id, path.join(dir, `${name}.${extension}`));
      }
    }
    const reservedNames = new Set(Array.from(preferredPaths.values(), filenameKey));
    const names = Object.create(null);
    const created = [];
    const replaced = [];
    const edited = [];
    try {
      for (const doc of documents) {
        for (const tab of doc.tabs) {
          if (changedDocId && changedDocId !== doc.id) {
            if (index.fileNames[tab.id]) names[tab.id] = index.fileNames[tab.id];
            continue;
          }
          const previous = current.get(tab.id);
          const write = writes.get(tab.id);
          if (!previous?.exists && !write) {
            // ファイルが見つからないタブも記録名は残す。外すと、遅れて届いた
            // ファイルを（ID 名でしか探さず）見つけられなくなる
            if (index.fileNames[tab.id]) names[tab.id] = index.fileNames[tab.id];
            continue;
          }
          const content = write?.content ?? previous.content;
          const { name, file, created: isNew } = await this.#writeNamedTab(
            doc, tab, content, { previous, extension, preferredPath: preferredPaths.get(tab.id), reservedNames }
          );
          names[tab.id] = name;
          if (isNew) created.push({ file, content });
          else if (write && content !== previous.content) {
            await this.#assertFileUnchanged(previous);
            await atomicWrite(file, content);
            this.#wrote(file);
            edited.push({ file, content, before: previous.content });
          }
          if (previous?.exists && previous.file !== file) replaced.push(previous);
        }
      }
      for (const previous of replaced) await this.#assertFileUnchanged(previous);
      await this.writeIndex({ ...index, documents, fileNames: names });
    } catch (error) {
      await Promise.allSettled(created.map((entry) => this.#removePreviousFile(entry)));
      await Promise.allSettled(edited.map(async ({ file, content, before }) => {
        if (await readIfExists(file) !== content) return;
        await atomicWrite(file, before);
        this.#wrote(file);
      }));
      throw error;
    }

    for (const previous of replaced) await this.#removePreviousFile(previous);
  }

  async #assertFileUnchanged(previous) {
    assert(
      await readIfExists(previous.file) === previous.content,
      "CONFLICT",
      "タブが別の場所で更新されています"
    );
  }

  async #removePreviousFile(previous) {
    // 公開後に、移動元に後続の外部編集がない場合だけ旧パスを片付ける。
    if (!previous?.file || await readIfExists(previous.file).catch(() => null) !== previous.content) return;
    await fs.unlink(previous.file).catch(() => {});
    this.#wrote(previous.file);
    await fs.rmdir(path.dirname(previous.file)).catch(() => {});
  }

  imageMetadataPath(imageId) {
    assertImageId(imageId);
    return path.join(this.imagesDir, `${imageId}.json`);
  }

  async readImageMetadata(imageId) {
    assertImageId(imageId);
    const raw = await readIfExists(this.imageMetadataPath(imageId));
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.id !== imageId) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  async putImage({ id, data, mimeType, width, height } = {}) {
    await this.ensure();
    const imageId = id ? assertImageId(id) : createImageId();
    const { buffer } = normalizeImageData(data);
    const detected = detectImageType(buffer);
    const type =
      typeof mimeType === "string" && IMAGE_EXTENSIONS[mimeType]
        ? mimeType
        : detected;
    const ext = IMAGE_EXTENSIONS[type] || IMAGE_EXTENSIONS["image/png"];
    const fileName = `${imageId}.${ext}`;
    const metadata = {
      id: imageId,
      ext,
      type,
      width: Number.isFinite(width) && width > 0 ? Math.round(width) : null,
      height: Number.isFinite(height) && height > 0 ? Math.round(height) : null,
      size: buffer.length,
      createdAt: now(),
    };

    await atomicWriteBuffer(path.join(this.imagesDir, fileName), buffer);
    await atomicWrite(
      this.imageMetadataPath(imageId),
      `${JSON.stringify(metadata, null, 2)}\n`
    );

    return metadata;
  }

  async getImage(imageId) {
    await this.ensure();
    assertImageId(imageId);

    let metadata = await this.readImageMetadata(imageId);
    if (!metadata) {
      const entries = await fs.readdir(this.imagesDir).catch(() => []);
      const fileName = entries.find(
        (name) => name.startsWith(`${imageId}.`) && !name.endsWith(".json")
      );
      if (!fileName) {
        throw new NotesError("NOT_FOUND", `画像が見つかりません: ${imageId}`);
      }
      const ext = path.extname(fileName).slice(1);
      const type =
        Object.entries(IMAGE_EXTENSIONS).find(([, value]) => value === ext)?.[0] ||
        "image/png";
      metadata = { id: imageId, ext, type, width: null, height: null, createdAt: null };
    }

    let buffer;
    try {
      buffer = await fs.readFile(
        path.join(this.imagesDir, `${imageId}.${metadata.ext}`)
      );
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw new NotesError("NOT_FOUND", `画像が見つかりません: ${imageId}`);
      }
      throw error;
    }
    return {
      ...metadata,
      size: buffer.length,
      data: buffer.toString("base64"),
    };
  }

  async listImages() {
    await this.ensure();
    const entries = await fs.readdir(this.imagesDir).catch(() => []);
    const images = [];
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      const imageId = name.slice(0, -5);
      if (!IMAGE_ID_PATTERN.test(imageId)) continue;
      const metadata = await this.readImageMetadata(imageId).catch(() => null);
      if (metadata) images.push(metadata);
    }
    images.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return { images, count: images.length };
  }

  async withLock(fn) {
    await this.ensure();
    const lockPath = path.join(this.root, ".lock");
    const startedAt = Date.now();
    let handle = null;

    while (!handle) {
      try {
        handle = await fs.open(lockPath, "wx");
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        try {
          const stat = await fs.stat(lockPath);
          if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
            await fs.unlink(lockPath).catch(() => {});
            continue;
          }
        } catch {
          // ロックが消えた場合はすぐ再試行する
        }
        if (Date.now() - startedAt > LOCK_TIMEOUT_MS) {
          throw new NotesError(
            "IO_ERROR",
            "Vault がロックされています。しばらく待って再試行してください。"
          );
        }
        await sleep(LOCK_RETRY_MS + Math.random() * 20);
      }
    }

    try {
      return await fn();
    } finally {
      await handle.close().catch(() => {});
      await fs.unlink(lockPath).catch(() => {});
    }
  }

  async #readTabFile(index, doc, tab) {
    return (await this.#findTabFile(index, doc, tab))?.content ?? null;
  }

  // インデックスに載っているのにファイルが見つからない（または空の）タブは、
  // 別のクライアントの保存が途中で失敗したあとなどに起きる。直近の控えを探す。
  // 戻すのは、いちばん新しい控えがゴミ箱の控え（消したときの内容）のときだけ。
  // .history の控えは「上書きされる前の内容」で、いまの内容より 1 版古い。
  // iCloud の反映待ちで見えないだけのファイルをそれで戻すと、次の保存で
  // 古い版を書き戻してしまう
  async #recoverableContent(tabId) {
    const candidates = [];
    const historyDir = path.join(this.historyDir, tabId);
    const historyNames = await fs.readdir(historyDir).catch(() => []);
    for (const name of historyNames) {
      candidates.push({ name, file: path.join(historyDir, name), fromTrash: false });
    }
    const suffix = `-tab-${tabId}.yaml`;
    const trashNames = await fs.readdir(this.trashDir).catch(() => []);
    for (const name of trashNames) {
      if (name.endsWith(suffix)) {
        candidates.push({ name, file: path.join(this.trashDir, name), fromTrash: true });
      }
    }
    const hasHistory = historyNames.length > 0;
    // 名前の先頭が ISO 時刻なので、文字列の降順が新しい順になる
    candidates.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
    for (const { file, fromTrash } of candidates) {
      const content = await readIfExists(file);
      if (content !== null) return { content: fromTrash ? content : null, hasHistory };
    }
    return { content: null, hasHistory };
  }

  async #loadCurrentTabs(index, docId = null) {
    const map = new Map();

    for (const doc of index.documents) {
      if (docId && doc.id !== docId) continue;
      for (const tab of doc.tabs) {
        const entry = await this.#findTabFile(index, doc, tab);
        const content = entry?.content ?? null;
        map.set(tab.id, {
          file: entry?.file ?? null,
          docId: doc.id,
          meta: tab,
          content: content ?? "",
          hash: content === null ? null : hashContent(content),
          exists: content !== null,
        });
      }
    }

    return map;
  }

  async loadState() {
    return this.withLock(() => this.#loadState());
  }

  async #loadState() {
    await this.#mergeCloudConflicts();
    const index = await this.readIndex();
    const hashes = {};
    const documents = [];
    const recoveredTabs = [];

    for (const doc of index.documents) {
      const tabs = [];
      for (const tab of doc.tabs) {
        const found = await this.#findTabFile(index, doc, tab);
        const stored = found?.content ?? null;
        const fileTime = found ? await this.#fileTime(found.file) : 0;
        let content = stored ?? "";
        let recovered = false;
        if (stored === null || stored === "") {
          const candidate = await this.#recoverableContent(tab.id);
          // ファイルごと消えているなら直近の控えを戻す。空ファイルは、
          // 上書きの履歴がなく削除済みの控えだけがあるときに戻す（保存の
          // 取り違えで空になったもので、利用者が消したものではない）
          const restorable = stored === null
            ? Boolean(candidate.content)
            : Boolean(candidate.content) && !candidate.hasHistory;
          if (restorable) {
            content = candidate.content;
            recovered = true;
            recoveredTabs.push(tab.id);
          }
        }
        tabs.push({
          id: tab.id,
          title: tab.title,
          content,
          createdAt: tab.createdAt,
          updatedAt: Math.max(tab.updatedAt, fileTime),
        });
        // ファイルが欠けている場合は hash を返さない。次の保存で書き直す。
        // 空ファイルから控えを戻したときは、いまのファイルの hash を基点に
        // 返す（次の保存で戻した内容を書き込むため）
        if (stored !== null) hashes[tab.id] = hashContent(stored);
      }
      documents.push({
        id: doc.id,
        title: doc.title,
        activeTabId: doc.activeTabId,
        createdAt: doc.createdAt,
        updatedAt: Math.max(doc.updatedAt, ...tabs.map((tab) => tab.updatedAt)),
        tabs,
      });
    }

    return {
      ok: true,
      data: {
        state: {
          documents,
          activeDocumentId: index.ui.activeDocumentId,
        },
        hashes,
        baseDocIds: documents.map((doc) => doc.id),
        root: this.root,
        recovered: recoveredTabs,
      },
    };
  }

  async saveState({ state, baseHashes = {}, baseDocIds = [] } = {}) {
    return this.withLock(async () => {
      await this.#mergeCloudConflicts();
      const index = await this.readIndex();
      const incoming = normalizeIncomingState(state);
      const current = await this.#loadCurrentTabs(index);
      const base =
        baseHashes && typeof baseHashes === "object" ? baseHashes : {};
      const baseDocSet = new Set(
        Array.isArray(baseDocIds) ? baseDocIds.filter(isSafeId) : []
      );
      const incomingDocIds = new Set(incoming.documents.map((doc) => doc.id));
      const incomingTabIds = new Set(
        incoming.documents.flatMap((doc) => doc.tabs.map((tab) => tab.id))
      );



      const finalDocs = [];
      const writes = new Map();
      const deletes = new Map();
      const conflicts = [];
      const updated = [];
      const removed = [];
      const removedDocuments = [];
      const hashFor = new Map();
      const conflictsByDoc = new Map();

      const recordConflict = (docId, tab, cur, deleted) => {
        conflicts.push({
          documentId: docId,
          tabId: tab.id,
          title: tab.title,
          content: cur?.content ?? "",
          hash: cur?.hash ?? null,
          deleted: Boolean(deleted),
        });
        conflictsByDoc.set(docId, true);
      };

      for (const doc of incoming.documents) {
        const currentDoc = index.documents.find(
          (candidate) => candidate.id === doc.id
        );
        const wasBaseDoc = baseDocSet.has(doc.id);
        const outTabs = [];

        for (const tab of doc.tabs) {
          const cur = current.get(tab.id);
          const baseHash =
            typeof base[tab.id] === "string" ? base[tab.id] : null;
          const localHash = hashContent(tab.content);
          let finalContentHash = null;

          if (cur?.exists) {
            if (!baseHash) {
              if (localHash !== cur.hash) {
                recordConflict(doc.id, tab, cur, false);
              }
              finalContentHash = cur.hash;
            } else if (localHash === cur.hash) {
              finalContentHash = cur.hash;
            } else if (cur.hash === baseHash) {
              writes.set(tab.id, {
                docId: doc.id,
                content: tab.content,
                hash: localHash,
              });
              finalContentHash = localHash;
            } else if (localHash === baseHash) {
              updated.push({
                documentId: doc.id,
                tabId: tab.id,
                content: cur.content,
                hash: cur.hash,
              });
              finalContentHash = cur.hash;
            } else {
              recordConflict(doc.id, tab, cur, false);
              finalContentHash = cur.hash;
            }
          } else if (cur) {
            // インデックスには載っているがファイルが見つからないタブ。iCloud の
            // 反映待ちや、別の端末の改名・移動の途中でも起きるので、消えたとは
            // 扱わない（扱うとタブがインデックスから外れ、遅れて届いたファイルが
            // 宙に浮く）。タブはインデックスに残し、
            // - エディタが前に読んでいて手を付けていない（localHash === baseHash）
            //   なら、何も書かず baseHash を返して待つ。hash を返さないと次の
            //   保存が base なしになり、遅れて届く別の端末の版を古い内容で上書きする
            // - base がなく空なら書かない。読み込めなかっただけの内容を空で消さない
            // - エディタで書き換えた、または base がなく中身がある（控えから
            //   戻した内容など）なら書き込む
            if (baseHash && localHash === baseHash) {
              finalContentHash = baseHash;
            } else if (baseHash || localHash !== EMPTY_CONTENT_HASH) {
              writes.set(tab.id, {
                docId: doc.id,
                content: tab.content,
                hash: localHash,
              });
              finalContentHash = localHash;
            }
          } else if (baseHash) {
            // インデックスから外れたタブ（MCP や別の端末で削除された）
            if (localHash === baseHash) {
              removed.push(tab.id);
              continue;
            }
            recordConflict(doc.id, tab, cur, true);
            continue;
          } else {
            writes.set(tab.id, {
              docId: doc.id,
              content: tab.content,
              hash: localHash,
            });
            finalContentHash = localHash;
          }

          if (outTabs.some((candidate) => candidate.id === tab.id)) continue;
          outTabs.push({
            id: tab.id,
            title: tab.title,
            createdAt: cur?.meta?.createdAt ?? tab.createdAt,
            updatedAt: tab.updatedAt,
          });
          if (finalContentHash !== null) hashFor.set(tab.id, finalContentHash);
        }

        // エディタで削除されたタブと、編集中に外部で追加されたタブを分ける
        if (currentDoc) {
          for (const meta of currentDoc.tabs) {
            if (incomingTabIds.has(meta.id)) continue;
            if (outTabs.some((tab) => tab.id === meta.id)) continue;

            if (Object.prototype.hasOwnProperty.call(base, meta.id)) {
              deletes.set(meta.id, { docId: currentDoc.id });
              removed.push(meta.id);
            } else {
              const cur = current.get(meta.id);
              outTabs.push({ ...meta });
              if (cur?.hash) hashFor.set(meta.id, cur.hash);
            }
          }
        }

        if (outTabs.length === 0) {
          if (conflictsByDoc.has(doc.id)) {
            // 競合コピーをエディタが作るまで、空のドキュメントとして残す
            finalDocs.push({
              id: doc.id,
              title: doc.title,
              activeTabId: null,
              createdAt: currentDoc?.createdAt ?? doc.createdAt,
              updatedAt: doc.updatedAt,
              tabs: [],
            });
            continue;
          }
          if (currentDoc || wasBaseDoc) removedDocuments.push(doc.id);
          continue;
        }

        const activeTabId = outTabs.some((tab) => tab.id === doc.activeTabId)
          ? doc.activeTabId
          : outTabs[0].id;

        finalDocs.push({
          id: doc.id,
          title: doc.title,
          activeTabId,
          createdAt: currentDoc?.createdAt ?? doc.createdAt,
          updatedAt: doc.updatedAt,
          tabs: outTabs,
        });
      }

      // エディタが知らないドキュメント（MCP が追加したもの）は残す。
      // ただし baseDocIds にあり、エディタから消えたものは削除対象にする。
      for (const currentDoc of index.documents) {
        if (incomingDocIds.has(currentDoc.id)) continue;
        const wasBaseDoc = baseDocSet.has(currentDoc.id);
        const keptTabs = [];

        for (const meta of currentDoc.tabs) {
          if (incomingTabIds.has(meta.id)) continue;
          if (wasBaseDoc && Object.prototype.hasOwnProperty.call(base, meta.id)) {
            deletes.set(meta.id, { docId: currentDoc.id });
            removed.push(meta.id);
          } else {
            keptTabs.push({ ...meta });
            const cur = current.get(meta.id);
            if (cur?.hash) hashFor.set(meta.id, cur.hash);
          }
        }

        if (keptTabs.length === 0) {
          removedDocuments.push(currentDoc.id);
          continue;
        }

        finalDocs.push({
          ...currentDoc,
          tabs: keptTabs,
          activeTabId: keptTabs.some(
            (tab) => tab.id === currentDoc.activeTabId
          )
            ? currentDoc.activeTabId
            : keptTabs[0].id,
        });
      }

      for (const [tabId, op] of writes) {
        const prev = current.get(tabId);
        if (prev?.exists) await this.#snapshot(op.docId, tabId, prev.content);
      }

      const activeDocumentId = finalDocs.some(
        (doc) => doc.id === incoming.activeDocumentId
      )
        ? incoming.activeDocumentId
        : finalDocs.some((doc) => doc.id === index.ui.activeDocumentId)
          ? index.ui.activeDocumentId
          : finalDocs[0]?.id ?? null;

      await this.#publishNames({ ...index, ui: { activeDocumentId } }, finalDocs, current, writes);
      // 消したタブのファイルは、インデックスの書き換えが済んでからゴミ箱へ移す。
      // 先に移すと、公開に失敗したときインデックスだけが古いまま残り、
      // 次の読み込みで内容を失った扱いになる
      for (const [tabId, op] of deletes) {
        const prev = current.get(tabId);
        if (prev?.exists) {
          await this.#trashTab(op.docId, tabId, prev);
        }
      }
      for (const tabId of deletes.keys()) await this.#removePreviousFile(current.get(tabId));

      return {
        ok: true,
        data: {
          hashes: Object.fromEntries(hashFor),
          conflicts,
          updated,
          removed: [...new Set(removed)],
          removedDocuments: [...new Set(removedDocuments)],
          documents: finalDocs.map(summaryDoc),
          activeDocumentId,
        },
      };
    });
  }

  async importState(state) {
    return this.withLock(async () => {
      const index = await this.readIndex();
      assert(
        index.documents.length === 0,
        "CONFLICT",
        "Vault に既にノートがあります。import は空の Vault にだけ実行できます。"
      );

      const incoming = normalizeIncomingState(state);
      const documents = [];
      const writes = new Map();

      for (const doc of incoming.documents) {
        const tabs = doc.tabs.length > 0 ? doc.tabs : [
          {
            id: createTabId(),
            title: "タブ 1",
            content: "",
            createdAt: now(),
            updatedAt: now(),
          },
        ];
        for (const tab of tabs) writes.set(tab.id, { content: tab.content });
        documents.push({
          id: doc.id,
          title: doc.title,
          activeTabId: tabs.some((tab) => tab.id === doc.activeTabId)
            ? doc.activeTabId
            : tabs[0].id,
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
          tabs: tabs.map(({ content, ...meta }) => meta),
        });
      }

      const activeDocumentId = documents.some((doc) => doc.id === incoming.activeDocumentId)
        ? incoming.activeDocumentId
        : documents[0]?.id ?? null;
      await this.#publishNames({ ...index, ui: { activeDocumentId } }, documents, new Map(), writes);

      return this.#loadState();
    });
  }

  async listDocuments({ query = "", limit = 100 } = {}) {
    const index = await this.#withFileTimes(await this.readIndex());
    const needle = String(query || "").trim().toLowerCase();
    const documents = [...index.documents]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .filter((doc) => {
        if (!needle) return true;
        if (doc.title.toLowerCase().includes(needle)) return true;
        return doc.tabs.some((tab) =>
          tab.title.toLowerCase().includes(needle)
        );
      })
      .slice(0, Math.max(1, Math.min(500, Number(limit) || 100)))
      .map(summaryDoc);

    return {
      ok: true,
      data: { documents, root: this.root },
    };
  }

  async getDocument(documentId) {
    return this.withLock(async () => {
      assert(isSafeId(documentId), "INVALID_ARGUMENT", "documentId が不正です");
      const index = await this.#withFileTimes(await this.readIndex());
      const doc = index.documents.find((candidate) => candidate.id === documentId);
      assert(doc, "NOT_FOUND", `ドキュメントが見つかりません: ${documentId}`);

      const tabs = [];
      for (const tab of doc.tabs) {
        const content = await this.#readTabFile(index, doc, tab);
        tabs.push(
          summaryTab(tab, content === null ? null : hashContent(content))
        );
      }

      return {
        ok: true,
        data: {
          document: {
            id: doc.id,
            title: doc.title,
            activeTabId: doc.activeTabId,
            createdAt: doc.createdAt,
            updatedAt: doc.updatedAt,
            tabs,
          },
        },
      };
    });
  }

  async #findTab(tabId) {
    assert(isSafeId(tabId), "INVALID_ARGUMENT", `tabId が不正です: ${tabId}`);
    const index = await this.readIndex();
    for (const doc of index.documents) {
      const tab = doc.tabs.find((candidate) => candidate.id === tabId);
      if (tab) return { index, doc, tab };
    }
    throw new NotesError("NOT_FOUND", `タブが見つかりません: ${tabId}`);
  }

  async readTab(tabId, { offset = 0, limit = 2000 } = {}) {
    return this.withLock(async () => {
      const { index, doc, tab } = await this.#findTab(tabId);
      const content = (await this.#readTabFile(index, doc, tab)) ?? "";
      const lines = content.split("\n");
      const start = Math.max(0, Math.floor(Number(offset) || 0));
      const max = Math.max(1, Math.min(5000, Math.floor(Number(limit) || 2000)));
      const end = Math.min(lines.length, start + max);
      const slice = lines.slice(start, end);

      return {
        ok: true,
        data: {
          documentId: doc.id,
          documentTitle: doc.title,
          tabId: tab.id,
          title: tab.title,
          content: slice.join("\n"),
          hash: hashContent(content),
          updatedAt: tab.updatedAt,
          totalLines: lines.length,
          offset: start,
          limit: end - start,
          truncated: start > 0 || end < lines.length,
        },
      };
    });
  }

  async createDocument({ title, tabs } = {}) {
    return this.withLock(async () => {
      const index = await this.readIndex();
      const createdAt = now();
      const docId = createDocId();
      const inputTabs =
        Array.isArray(tabs) && tabs.length > 0
          ? tabs
          : [{ title: "タブ 1", content: "" }];

      assert(inputTabs.length <= 100, "INVALID_ARGUMENT", "タブが多すぎます");

      const metaTabs = [];
      let totalBytes = 0;

      for (let i = 0; i < inputTabs.length; i += 1) {
        const input = inputTabs[i] ?? {};
        const tabId = createTabId();
        const content = typeof input.content === "string" ? input.content : "";
        const bytes = Buffer.byteLength(content, "utf8");
        assert(bytes <= MAX_TAB_BYTES, "TOO_LARGE", "タブが大きすぎます");
        totalBytes += bytes;
        assert(
          totalBytes <= MAX_TOTAL_BYTES,
          "TOO_LARGE",
          "ノート全体が大きすぎます"
        );
        metaTabs.push({
          id: tabId,
          title: cleanTitle(input.title, `タブ ${i + 1}`),
          createdAt,
          updatedAt: createdAt,
        });
      }

      const doc = {
        id: docId,
        title: cleanTitle(title, DEFAULT_DOC_TITLE),
        activeTabId: metaTabs[0].id,
        createdAt,
        updatedAt: createdAt,
        tabs: metaTabs,
      };

      const writes = new Map(metaTabs.map((tab, index) => [
        tab.id, { content: typeof inputTabs[index]?.content === "string" ? inputTabs[index].content : "" },
      ]));
      index.ui.activeDocumentId ??= doc.id;
      await this.#publishNames(index, [doc, ...index.documents], new Map(), writes, doc.id);

      const hashes = {};
      for (let i = 0; i < metaTabs.length; i += 1) {
        hashes[metaTabs[i].id] = hashContent(
          typeof inputTabs[i]?.content === "string" ? inputTabs[i].content : ""
        );
      }

      return {
        ok: true,
        data: { document: summaryDoc(doc), hashes },
      };
    });
  }

  // タイトルを変えたら、ファイル名も新しいタイトルに合わせて作り直す。
  // previousTitle は旧フォルダ名の探索にだけ使う（doc.title はすでに新タイトル）。
  // 古いファイルは「記録名 → タイトル名 → ID 名」を旧フォルダ・新フォルダの
  // 順に探す。見つからなければ作らない（空ファイルで本物を隠さない）。

  async updateDocument(documentId, { title } = {}) {
    return this.withLock(async () => {
      const index = await this.readIndex();
      const doc = index.documents.find((candidate) => candidate.id === documentId);
      assert(doc, "NOT_FOUND", `ドキュメントが見つかりません: ${documentId}`);
      const nextTitle = cleanTitle(title, doc.title);
      if (nextTitle !== doc.title) {
        const current = await this.#loadCurrentTabs(index, doc.id);
        doc.title = nextTitle;
        doc.updatedAt = now();
        await this.#publishNames(index, index.documents, current, undefined, doc.id);
      }
      return { ok: true, data: { document: summaryDoc(doc) } };
    });
  }

  async deleteDocument(documentId) {
    return this.withLock(async () => {
      const index = await this.readIndex();
      const position = index.documents.findIndex(
        (candidate) => candidate.id === documentId
      );
      assert(position >= 0, "NOT_FOUND", `ドキュメントが見つかりません: ${documentId}`);
      const doc = index.documents[position];

      const entries = await Promise.all(doc.tabs.map((tab) => this.#findTabFile(index, doc, tab)));
      const tabs = doc.tabs.map((tab, index) => ({ ...tab, content: entries[index]?.content ?? "" }));

      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      await atomicWrite(
        path.join(this.trashDir, `${stamp}-doc-${doc.id}.json`),
        `${JSON.stringify({ kind: "document", document: doc, tabs }, null, 2)}\n`
      );

      for (const tab of doc.tabs) delete index.fileNames[tab.id];

      index.documents.splice(position, 1);
      if (index.ui.activeDocumentId === doc.id) {
        index.ui.activeDocumentId = index.documents[0]?.id ?? null;
      }
      await this.writeIndex(index);
      for (const entry of entries) await this.#removePreviousFile(entry);

      return {
        ok: true,
        data: { deleted: true, documentId: doc.id, title: doc.title },
      };
    });
  }

  async createTab(documentId, { title, content = "", index: position } = {}) {
    return this.withLock(async () => {
      const vaultIndex = await this.readIndex();
      const doc = vaultIndex.documents.find(
        (candidate) => candidate.id === documentId
      );
      assert(doc, "NOT_FOUND", `ドキュメントが見つかりません: ${documentId}`);
      assert(
        typeof content === "string",
        "INVALID_ARGUMENT",
        "content は文字列で指定してください"
      );
      assert(
        Buffer.byteLength(content, "utf8") <= MAX_TAB_BYTES,
        "TOO_LARGE",
        "タブが大きすぎます"
      );

      const timestamp = now();
      const tab = {
        id: createTabId(),
        title: cleanTitle(title, `タブ ${doc.tabs.length + 1}`),
        createdAt: timestamp,
        updatedAt: timestamp,
      };

      const current = await this.#loadCurrentTabs(vaultIndex, doc.id);

      const at = Number.isFinite(position)
        ? Math.max(0, Math.min(doc.tabs.length, Math.floor(position)))
        : doc.tabs.length;
      doc.tabs.splice(at, 0, tab);
      doc.updatedAt = timestamp;
      await this.#publishNames(vaultIndex, vaultIndex.documents, current, new Map([[tab.id, { content }]]), doc.id);

      return {
        ok: true,
        data: {
          documentId: doc.id,
          tab: summaryTab(tab, hashContent(content)),
          content,
        },
      };
    });
  }

  async editTab({
    tabId,
    baseHash,
    mode,
    content,
    oldText,
    newText,
    replaceAll = false,
    text,
    afterLine,
    title,
    strict = false,
  } = {}) {
    return this.withLock(async () => {
      assert(isSafeId(tabId), "INVALID_ARGUMENT", "tabId が不正です");
      assert(
        typeof baseHash === "string" && baseHash.length > 0,
        "INVALID_ARGUMENT",
        "baseHash が必要です。notes_read_tab で取得してください"
      );

      const index = await this.readIndex();
      let doc = null;
      let tab = null;
      for (const candidate of index.documents) {
        const found = candidate.tabs.find((item) => item.id === tabId);
        if (found) {
          doc = candidate;
          tab = found;
          break;
        }
      }
      assert(doc && tab, "NOT_FOUND", `タブが見つかりません: ${tabId}`);

      const entry = await this.#findTabFile(index, doc, tab);
      assert(entry, "NOT_FOUND", "タブのファイルがありません");
      const before = entry.content;
      const currentHash = hashContent(before);
      if (currentHash !== baseHash) {
        throw new NotesError(
          "CONFLICT",
          "タブが別の場所で更新されています。notes_read_tab で読み直してください。",
          { tabId, currentHash }
        );
      }

      let next = before;
      if (mode === "replace") {
        assert(typeof content === "string", "INVALID_ARGUMENT", "content が必要です");
        next = content;
      } else if (mode === "replaceText") {
        assert(
          typeof oldText === "string" && oldText.length > 0,
          "INVALID_ARGUMENT",
          "oldText が必要です"
        );
        assert(
          typeof newText === "string",
          "INVALID_ARGUMENT",
          "newText が必要です"
        );
        const count = before.split(oldText).length - 1;
        assert(count > 0, "NOT_FOUND", "oldText が見つかりません");
        assert(
          count === 1 || replaceAll,
          "INVALID_ARGUMENT",
          `oldText が ${count} 箇所あります。replaceAll を指定するか、より長い文字列を指定してください`
        );
        next = replaceAll
          ? before.split(oldText).join(newText)
          : before.replace(oldText, newText);
      } else if (mode === "insert") {
        assert(typeof text === "string", "INVALID_ARGUMENT", "text が必要です");
        const lines = before.split("\n");
        const at = Number.isFinite(afterLine)
          ? Math.max(0, Math.min(lines.length, Math.floor(afterLine)))
          : lines.length;
        const block = text.endsWith("\n") ? text : `${text}\n`;
        lines.splice(at, 0, ...block.slice(0, -1).split("\n"));
        next = lines.join("\n");
      } else {
        throw new NotesError(
          "INVALID_ARGUMENT",
          "mode は replace / replaceText / insert のいずれかです"
        );
      }

      assert(
        Buffer.byteLength(next, "utf8") <= MAX_TAB_BYTES,
        "TOO_LARGE",
        "タブが大きすぎます"
      );

      const validation = validateYaml(next);
      if (strict && !validation.ok) {
        throw new NotesError(
          "INVALID_YAML",
          "YAML が不正なため保存しませんでした",
          validation
        );
      }

      const current = await this.#loadCurrentTabs(index, doc.id);
      assert(current.get(tab.id)?.content === before, "CONFLICT", "タブが別の場所で更新されています");
      await this.#snapshot(doc.id, tab.id, before);

      const timestamp = now();
      tab.updatedAt = timestamp;
      tab.title = cleanTitle(title, tab.title);
      doc.updatedAt = timestamp;
      await this.#publishNames(index, index.documents, current, new Map([[tab.id, { content: next }]]), doc.id);

      return {
        ok: true,
        data: {
          documentId: doc.id,
          tabId: tab.id,
          title: tab.title,
          hash: hashContent(next),
          updatedAt: timestamp,
          validation,
        },
      };
    });
  }

  async deleteTab(tabId) {
    return this.withLock(async () => {
      const { index, doc, tab } = await this.#findTab(tabId);
      assert(
        doc.tabs.length > 1,
        "LAST_TAB",
        "最後のタブは削除できません。ドキュメントごと削除してください。"
      );

      const entry = await this.#findTabFile(index, doc, tab);
      const content = entry?.content ?? "";
      await this.#snapshot(doc.id, tab.id, content);
      if (entry) await this.#trashTab(doc.id, tab.id, entry);

      doc.tabs = doc.tabs.filter((candidate) => candidate.id !== tab.id);
      if (doc.activeTabId === tab.id) {
        doc.activeTabId = doc.tabs[0]?.id ?? null;
      }
      doc.updatedAt = now();
      delete index.fileNames[tab.id];
      await this.writeIndex(index);
      await this.#removePreviousFile(entry);

      return {
        ok: true,
        data: {
          deleted: true,
          documentId: doc.id,
          tabId: tab.id,
          title: tab.title,
        },
      };
    });
  }

  async moveTab(tabId, position) {
    return this.withLock(async () => {
      const { index, doc, tab } = await this.#findTab(tabId);
      const from = doc.tabs.findIndex((candidate) => candidate.id === tab.id);
      const to = Math.max(0, Math.min(doc.tabs.length - 1, Math.floor(Number(position))));
      assert(Number.isFinite(to), "INVALID_ARGUMENT", "index が不正です");
      doc.tabs.splice(from, 1);
      doc.tabs.splice(to, 0, tab);
      doc.updatedAt = now();
      await this.writeIndex(index);
      return {
        ok: true,
        data: {
          documentId: doc.id,
          tabs: doc.tabs.map((item) => summaryTab(item)),
        },
      };
    });
  }

  async search(query, { documentId = null, limit = 50 } = {}) {
    return this.withLock(async () => {
      const needle = String(query || "").toLowerCase();
      assert(needle.length > 0, "INVALID_ARGUMENT", "query が必要です");
      const index = await this.readIndex();
      const max = Math.max(1, Math.min(200, Number(limit) || 50));
      const matches = [];

      for (const doc of index.documents) {
        if (documentId && doc.id !== documentId) continue;
        for (const tab of doc.tabs) {
          const content = (await this.#readTabFile(index, doc, tab)) ?? "";
          const lines = content.split("\n");
          for (let i = 0; i < lines.length; i += 1) {
            if (!lines[i].toLowerCase().includes(needle)) continue;
            matches.push({
              documentId: doc.id,
              documentTitle: doc.title,
              tabId: tab.id,
              tabTitle: tab.title,
              line: i + 1,
              snippet: lines[i].trim().slice(0, 240),
            });
            if (matches.length >= max) {
              return {
                ok: true,
                data: { query, matches, truncated: true },
              };
            }
          }
        }
      }

      return {
        ok: true,
        data: { query, matches, truncated: false },
      };
    });
  }

  async validateTab(tabId) {
    return this.withLock(async () => {
      const { index, doc, tab } = await this.#findTab(tabId);
      const content = (await this.#readTabFile(index, doc, tab)) ?? "";
      return {
        ok: true,
        data: {
          tabId: tab.id,
          documentId: doc.id,
          ...validateYaml(content),
        },
      };
    });
  }

  validateContent(content) {
    return { ok: true, data: validateYaml(content) };
  }

  /* ---------- 更新日時と iCloud の競合 ---------- */

  // ファイルの更新時刻（ミリ秒）。index.json は構造が変わったときしか書かないので、
  // 本文の編集の日時はファイルの側にある
  async #fileTime(file) {
    try {
      return Math.floor((await fs.stat(file)).mtimeMs);
    } catch {
      return 0;
    }
  }

  async #withFileTimes(index) {
    const documents = [];
    for (const doc of index.documents) {
      const tabs = [];
      for (const tab of doc.tabs) {
        const time = await this.#fileTime(this.tabPath(doc, tab, index.fileNames, index.noteFileExtension));
        tabs.push({ ...tab, updatedAt: Math.max(tab.updatedAt, time) });
      }
      documents.push({ ...doc, tabs, updatedAt: Math.max(doc.updatedAt, ...tabs.map((tab) => tab.updatedAt)) });
    }
    return { ...index, documents };
  }

  // 削除の控えのあるタブとドキュメント。タブは <時刻>-tab-<tabId>.yaml、ドキュメントは
  // <時刻>-doc-<docId>.json（中にタブの一覧がある）
  async #trashedIds() {
    const tabs = new Set();
    const docs = new Set();
    for (const name of await fs.readdir(this.trashDir).catch(() => [])) {
      const base = name.replace(/\.[^.]+$/, "");
      const tabAt = base.indexOf("-tab-");
      if (tabAt >= 0) {
        tabs.add(base.slice(tabAt + 5));
        continue;
      }
      const docAt = base.indexOf("-doc-");
      if (docAt < 0) continue;
      docs.add(base.slice(docAt + 5));
      try {
        const data = JSON.parse(await fs.readFile(path.join(this.trashDir, name), "utf8"));
        for (const tab of data?.document?.tabs ?? []) {
          if (typeof tab?.id === "string") tabs.add(tab.id);
        }
      } catch {
        // 中身を読めなくても、ドキュメントの ID だけで足りる
      }
    }
    return { tabs, docs };
  }

  /**
   * index.json の競合版にしか無いタブ・ドキュメントのうち、ファイルが残っているものを
   * current に足す。iOS の VaultStore.mergedIndex と同じ規則:
   * - いまの版にあるタブの記録名やタイトルは変えない（改名が届く途中かもしれない）
   * - ゴミ箱に控えのあるもの（削除したもの）は戻さない
   * - 版での並びを保ち、直前にあったタブ（ドキュメント）の後ろへ入れる
   */
  // versions: [{ id, index }]。戻り値の pending は、ファイルがまだ届いていないタブを
  // 含む版の id。その版は解決せずに残し、ファイルが届いてから取り込み直す
  async #mergeIndexVersions(current, versions, trashed) {
    const pending = new Set();
    let merged = structuredClone(current);
    let changed = false;
    const known = new Set(current.documents.flatMap((doc) => doc.tabs.map((tab) => tab.id)));
    const insertAfterAnchor = (list, versionList, position, item) => {
      const anchor = versionList.slice(0, position).reverse()
        .find((previous) => list.some((entry) => entry.id === previous.id));
      const at = anchor ? list.findIndex((entry) => entry.id === anchor.id) + 1 : (position === 0 ? 0 : list.length);
      list.splice(at, 0, item);
    };

    for (const { id: versionId, index: version } of versions) {
      const lookup = { ...version, noteFileExtension: merged.noteFileExtension };
      for (const [versionPosition, versionDoc] of version.documents.entries()) {
        if (trashed.docs.has(versionDoc.id)) continue;
        const candidates = [];
        for (const tab of versionDoc.tabs) {
          if (known.has(tab.id) || trashed.tabs.has(tab.id)) continue;
          if (await this.#findTabFile(lookup, versionDoc, tab)) candidates.push(tab);
          else pending.add(versionId);
        }
        if (candidates.length === 0) continue;

        const docPosition = merged.documents.findIndex((doc) => doc.id === versionDoc.id);
        if (docPosition >= 0) {
          for (const meta of candidates) {
            const trial = structuredClone(merged);
            const doc = trial.documents[docPosition];
            const order = versionDoc.tabs.findIndex((tab) => tab.id === meta.id);
            insertAfterAnchor(doc.tabs, versionDoc.tabs, order, { ...meta });
            if (version.fileNames[meta.id]) trial.fileNames[meta.id] = version.fileNames[meta.id];
            // 改名などでフォルダが変わり、いまの index からは読めないものは戻さない
            if (!(await this.#findTabFile(trial, doc, meta))) continue;
            merged = trial;
            known.add(meta.id);
            changed = true;
          }
        } else {
          const trial = structuredClone(merged);
          const entry = { ...structuredClone(versionDoc), tabs: candidates.map((tab) => ({ ...tab })) };
          if (!entry.tabs.some((tab) => tab.id === entry.activeTabId)) entry.activeTabId = entry.tabs[0].id;
          insertAfterAnchor(trial.documents, version.documents, versionPosition, entry);
          for (const meta of candidates) {
            if (version.fileNames[meta.id]) trial.fileNames[meta.id] = version.fileNames[meta.id];
          }
          let readable = true;
          for (const meta of candidates) {
            if (!(await this.#findTabFile(trial, entry, meta))) readable = false;
          }
          if (!readable) continue;
          merged = trial;
          for (const meta of candidates) known.add(meta.id);
          changed = true;
        }
      }
    }
    return { index: merged, changed, pending };
  }

  /**
   * iCloud の競合版を取り込んで、解決済みにする。ロックの中で呼ぶ。
   * - index.json: 競合版にしか無いタブ・ドキュメントを戻す（#mergeIndexVersions）
   * - タブのファイル: 中身の違う競合版を「（競合コピー）」のタブとして、元のタブの
   *   後ろに足す
   * 取り込みは補助なので、失敗しても読み込み・保存は続ける（次の回にもう一度試す）
   */
  async #mergeCloudConflicts() {
    if (!this.cloudConflicts) return;
    // osascript はロックの中で動くので、読み込み・保存のたびには起動しない
    if (this.#conflictScanAt && Date.now() - this.#conflictScanAt < this.conflictScanIntervalMs) return;
    this.#conflictScanAt = Date.now();
    try {
      let index = await this.readIndex();
      const current = await this.#loadCurrentTabs(index);
      const tabFiles = new Map(
        [...current].filter(([, entry]) => entry.exists).map(([tabId, entry]) => [entry.file, tabId])
      );
      const found = await this.cloudConflicts.list([this.indexPath, ...tabFiles.keys()]);
      const resolved = {};
      let changed = false;
      const trashed = await this.#trashedIds();

      const indexVersions = [];
      const indexIds = [];
      for (const version of found[this.indexPath] ?? []) {
        if (version.content === null) continue;
        indexIds.push(version.id);
        try {
          indexVersions.push({ id: version.id, index: normalizeIndex(JSON.parse(version.content)) });
        } catch {
          // 読めない版は取り込まずに片付ける
        }
      }
      if (indexIds.length > 0) {
        const merged = await this.#mergeIndexVersions(index, indexVersions, trashed);
        if (merged.changed) {
          index = merged.index;
          changed = true;
        }
        const done = indexIds.filter((id) => !merged.pending.has(id));
        if (done.length > 0) resolved[this.indexPath] = done;
      }

      for (const [file, tabId] of tabFiles) {
        const versions = found[file];
        if (!versions?.length) continue;
        const doc = index.documents.find((candidate) => candidate.tabs.some((tab) => tab.id === tabId));
        if (!doc) continue;
        for (const version of versions) {
          if (version.content === null) continue;
          (resolved[file] ??= []).push(version.id);
          if (version.content === current.get(tabId).content) continue;
          const id = conflictCopyId(tabId, version.content);
          // すでにある（別の端末が取り込んだ）か、削除した競合コピーなら作らない
          if (trashed.tabs.has(id)) continue;
          if (index.documents.some((candidate) => candidate.tabs.some((tab) => tab.id === id))) continue;
          const position = doc.tabs.findIndex((tab) => tab.id === tabId);
          const stamp = now();
          const copy = {
            id,
            title: cleanTitle(`${doc.tabs[position].title}${CONFLICT_COPY_SUFFIX}`, CONFLICT_COPY_SUFFIX),
            createdAt: stamp,
            updatedAt: stamp,
          };
          const { name } = await this.#writeNamedTab(doc, copy, version.content, {
            extension: index.noteFileExtension,
            reservedNames: new Set(),
          });
          index.fileNames[id] = name;
          doc.tabs.splice(position + 1, 0, copy);
          doc.updatedAt = stamp;
          changed = true;
        }
      }

      if (changed) await this.writeIndex(index);
      await this.cloudConflicts.resolve(resolved);
    } catch {
      // 取り込めなかった競合は残る。次の読み込み・保存で取り込み直す
    }
  }

  async #snapshot(docId, tabId, content) {
    const dir = path.join(this.historyDir, tabId);
    await fs.mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = path.join(
      dir,
      `${stamp}-${Math.random().toString(36).slice(2, 8)}.yaml`
    );
    await atomicWrite(file, content);
    const entries = (await fs.readdir(dir)).sort().reverse();
    for (const old of entries.slice(this.historyLimit)) {
      await fs.unlink(path.join(dir, old)).catch(() => {});
    }
  }

  async #trashTab(docId, tabId, { content }) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    await atomicWrite(
      path.join(this.trashDir, `${stamp}-tab-${tabId}.yaml`),
      content
    );
  }
}

export function createVault(root, options) {
  return new Vault(root, options);
}
