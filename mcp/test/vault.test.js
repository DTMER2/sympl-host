import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Vault } from "../lib/vault.js";

async function makeVault() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sympl-test-"));
  const vault = new Vault(root);
  await vault.ensure();
  return { vault, root, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

test("the optional .md extension migrates legacy notes and is used by subsequent saves", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  const doc = (await vault.createDocument({
    title: "同期", tabs: [{ title: "メモ", content: "note: original\n" }],
  })).data.document;
  const tabId = doc.tabs[0].id;
  const dir = path.join(root, "docs", "同期");
  const yaml = path.join(dir, "メモ.yaml");
  const foreign = path.join(dir, "メモ.md");
  const markdown = path.join(dir, "メモ_2.md");
  await fs.writeFile(foreign, "existing file\n");
  const index = await vault.readIndex();
  delete index.noteFileExtension;
  await vault.writeIndex(index);
  assert.equal(await vault.getNoteFileExtension(), "yaml");

  await vault.setNoteFileExtension("md");
  assert.equal(await fs.readFile(foreign, "utf8"), "existing file\n");
  assert.equal(await fs.readFile(markdown, "utf8"), "note: original\n");
  await assert.rejects(fs.access(yaml), { code: "ENOENT" });
  const reopened = new Vault(root);
  assert.equal(await reopened.getNoteFileExtension(), "md");
  const { data } = await reopened.loadState();
  data.state.documents[0].tabs[0].content = "note: modified\n";
  await reopened.saveState({ state: data.state, baseHashes: data.hashes, baseDocIds: data.baseDocIds });
  assert.equal(await fs.readFile(markdown, "utf8"), "note: modified\n");
  assert.equal((await reopened.readTab(tabId)).data.content, "note: modified\n");

  await reopened.setNoteFileExtension("yaml");
  assert.equal(await fs.readFile(path.join(dir, "メモ_2.yaml"), "utf8"), "note: modified\n");
  await assert.rejects(fs.access(markdown), { code: "ENOENT" });
  assert.equal(await fs.readFile(foreign, "utf8"), "existing file\n");
});

test("changing extension preserves the basename assigned to each duplicate title", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  for (const content of ["id: first\n", "id: second\n"]) {
    await vault.createDocument({ title: "同名", tabs: [{ title: "メモ", content }] });
  }
  const dir = path.join(root, "docs", "同名");
  await vault.setNoteFileExtension("md");
  assert.equal(await fs.readFile(path.join(dir, "メモ.md"), "utf8"), "id: first\n");
  assert.equal(await fs.readFile(path.join(dir, "メモ_2.md"), "utf8"), "id: second\n");
});

test("an old ID-based path migrates without selecting a foreign Markdown file", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  const doc = (await vault.createDocument({
    title: "同期", tabs: [{ title: "メモ", content: "owned: true\n" }],
  })).data.document;
  const tabId = doc.tabs[0].id;
  const titleDir = path.join(root, "docs", "同期");
  const legacyDir = path.join(root, "docs", doc.id);
  await fs.mkdir(legacyDir);
  await fs.rename(path.join(titleDir, "メモ.yaml"), path.join(legacyDir, `${tabId}.yaml`));
  const index = await vault.readIndex();
  delete index.fileNames[tabId];
  await vault.writeIndex(index);
  const foreign = path.join(titleDir, `${tabId}.md`);
  await fs.writeFile(foreign, "foreign: true\n");

  await vault.setNoteFileExtension("md");
  assert.equal((await vault.readTab(tabId)).data.content, "owned: true\n");
  assert.equal(await fs.readFile(foreign, "utf8"), "foreign: true\n");
  assert.equal(await fs.readFile(path.join(titleDir, `${tabId}_2.md`), "utf8"), "owned: true\n");
});

test("a failed extension migration leaves the original file and index intact", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  const doc = (await vault.createDocument({
    title: "同期", tabs: [{ title: "メモ", content: "keep: true\n" }],
  })).data.document;
  vault.writeIndex = async () => { throw new Error("index write failure"); };
  await assert.rejects(vault.setNoteFileExtension("md"), /index write failure/);
  assert.equal(await vault.getNoteFileExtension(), "yaml");
  assert.equal((await vault.readTab(doc.tabs[0].id)).data.content, "keep: true\n");
  assert.deepEqual(await fs.readdir(path.join(root, "docs", "同期")), ["メモ.yaml"]);
});

test("titles produce readable paths across collisions, reserved names and long Unicode", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  const first = (await vault.createDocument({
    title: "同名", tabs: [{ title: "タブ", content: "first: true\n" }],
  })).data.document;
  const second = (await vault.createDocument({
    title: "同名", tabs: [{ title: "タブ", content: "second: true\n" }],
  })).data.document;
  assert.equal(await fs.readFile(path.join(root, "docs", "同名", "タブ.yaml"), "utf8"), "first: true\n");
  assert.equal(await fs.readFile(path.join(root, "docs", "同名", "タブ_2.yaml"), "utf8"), "second: true\n");
  assert.equal((await vault.readTab(first.tabs[0].id)).data.content, "first: true\n");
  assert.equal((await vault.readTab(second.tabs[0].id)).data.content, "second: true\n");

  await vault.updateDocument(first.id, { title: ".." });
  assert.deepEqual(await fs.readdir(path.join(root, "docs", first.id)), ["タブ.yaml"]);
  await vault.updateDocument(first.id, { title: "CON.notes" });
  await fs.access(path.join(root, "docs", "_CON.notes", "タブ.yaml"));

  const long = "資料📝".repeat(35);
  await vault.updateDocument(first.id, { title: long });
  const read = (await vault.readTab(first.tabs[0].id)).data;
  await vault.editTab({ tabId: read.tabId, baseHash: read.hash, mode: "replace", content: "long: true\n", title: long });
  assert.equal((await vault.readTab(read.tabId)).data.content, "long: true\n");
  assert.equal((await vault.readTab(second.tabs[0].id)).data.content, "second: true\n");
});

test("editor rename preserves old ID files and foreign destination files", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  const doc = (await vault.createDocument({
    title: "旧名", tabs: [{ title: "タブ", content: "owned: true\n" }],
  })).data.document;
  const tabId = doc.tabs[0].id;
  const index = await vault.readIndex();
  const legacyDir = path.join(root, "docs", doc.id);
  await fs.mkdir(legacyDir);
  const legacyFile = path.join(legacyDir, `${tabId}.yaml`);
  await fs.rename(path.join(root, "docs", "旧名", "タブ.yaml"), legacyFile);
  delete index.fileNames[tabId];
  await vault.writeIndex(index);

  const otherDir = path.join(root, "docs", "新名");
  const otherFile = path.join(otherDir, "タブ.yaml");
  await fs.mkdir(otherDir);
  await fs.writeFile(otherFile, "foreign: true\n");
  const { data } = await vault.loadState();
  data.state.documents[0].title = "新名";
  await vault.saveState({ state: data.state, baseHashes: data.hashes, baseDocIds: data.baseDocIds });
  assert.equal(await fs.readFile(otherFile, "utf8"), "foreign: true\n");
  assert.equal(await fs.readFile(path.join(otherDir, "タブ_2.yaml"), "utf8"), "owned: true\n");
  assert.equal((await vault.readTab(tabId)).data.content, "owned: true\n");
  await assert.rejects(fs.access(legacyFile), { code: "ENOENT" });
});

test("recovers a legacy filename shortened in the index", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  const title = "A".repeat(65);
  const tabTitle = "B".repeat(65);
  const doc = (await vault.createDocument({
    title, tabs: [{ title: tabTitle, content: "legacy: true\n" }],
  })).data.document;
  const tabId = doc.tabs[0].id;
  const index = await vault.readIndex();
  const legacyName = `${title} - ${tabTitle}`;
  const dir = path.join(root, "docs", title);
  const newPath = path.join(dir, `${tabTitle}.yaml`);
  const oldPath = path.join(dir, `${legacyName}.yaml`);
  await fs.rename(newPath, oldPath);
  index.fileNames[tabId] = legacyName.slice(0, 80);
  await vault.writeIndex(index);
  assert.equal((await vault.readTab(tabId)).data.content, "legacy: true\n");
  const { data } = await vault.loadState();
  await vault.saveState({ state: data.state, baseHashes: data.hashes, baseDocIds: data.baseDocIds });
  assert.equal(await fs.readFile(newPath, "utf8"), "legacy: true\n");
  await assert.rejects(fs.access(oldPath), { code: "ENOENT" });
});

test("create, read, edit and search a note", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "買い物",
    tabs: [{ title: "メモ", content: "status: draft\nitems:\n  - milk\n" }],
  });
  assert.equal(created.ok, true);
  const doc = created.data.document;
  const tab = doc.tabs[0];

  const read = await vault.readTab(tab.id);
  assert.equal(read.data.title, "メモ");
  assert.match(read.data.content, /milk/);
  assert.match(read.data.hash, /^sha256:/);

  const edited = await vault.editTab({
    tabId: tab.id,
    baseHash: read.data.hash,
    mode: "replaceText",
    oldText: "status: draft",
    newText: "status: done",
  });
  assert.equal(edited.ok, true);
  assert.equal(edited.data.validation.ok, true);
  assert.notEqual(edited.data.hash, read.data.hash);

  const after = await vault.readTab(tab.id);
  assert.match(after.data.content, /status: done/);

  const search = await vault.search("milk");
  assert.equal(search.data.matches.length, 1);
  assert.equal(search.data.matches[0].tabId, tab.id);

  const conflict = await vault.editTab({
    tabId: tab.id,
    baseHash: read.data.hash,
    mode: "replace",
    content: "overwritten\n",
  }).catch((error) => error);
  assert.equal(conflict.code, "CONFLICT");
});

test("editor save keeps per-tab hashes and applies local edits", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "ノート",
    tabs: [{ title: "タブ 1", content: "a: 1\n" }],
  });
  const tabId = created.data.document.tabs[0].id;

  const loaded = await vault.loadState();
  const state = loaded.data.state;
  state.documents[0].tabs[0].content = "a: 2\n";

  const saved = await vault.saveState({
    state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.data.conflicts, []);
  assert.equal((await vault.readTab(tabId)).data.content, "a: 2\n");
  assert.match(saved.data.hashes[tabId], /^sha256:/);
});

test("external edit with no local change is returned as updated", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "ノート",
    tabs: [{ title: "タブ 1", content: "value: old\n" }],
  });
  const tabId = created.data.document.tabs[0].id;
  const loaded = await vault.loadState();

  const current = await vault.readTab(tabId);
  await vault.editTab({
    tabId,
    baseHash: current.data.hash,
    mode: "replace",
    content: "value: ai\n",
  });

  const saved = await vault.saveState({
    state: loaded.data.state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });

  assert.equal(saved.data.conflicts.length, 0);
  assert.equal(saved.data.updated.length, 1);
  assert.equal(saved.data.updated[0].content, "value: ai\n");
  assert.equal((await vault.readTab(tabId)).data.content, "value: ai\n");
});

test("external edit with a local change becomes a conflict", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "ノート",
    tabs: [{ title: "タブ 1", content: "value: old\n" }],
  });
  const tabId = created.data.document.tabs[0].id;
  const loaded = await vault.loadState();
  loaded.data.state.documents[0].tabs[0].content = "value: local\n";

  const current = await vault.readTab(tabId);
  await vault.editTab({
    tabId,
    baseHash: current.data.hash,
    mode: "replace",
    content: "value: ai\n",
  });

  const saved = await vault.saveState({
    state: loaded.data.state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });

  assert.equal(saved.data.conflicts.length, 1);
  assert.equal(saved.data.conflicts[0].content, "value: ai\n");
  assert.equal(saved.data.conflicts[0].deleted, false);
  assert.equal((await vault.readTab(tabId)).data.content, "value: ai\n");
});

test("editor deletion removes the file and index entry", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "ノート",
    tabs: [
      { title: "A", content: "a: 1\n" },
      { title: "B", content: "b: 1\n" },
    ],
  });
  const [tabA, tabB] = created.data.document.tabs;
  const loaded = await vault.loadState();
  loaded.data.state.documents[0].tabs =
    loaded.data.state.documents[0].tabs.filter((tab) => tab.id !== tabB.id);

  const saved = await vault.saveState({
    state: loaded.data.state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });

  assert.ok(saved.data.removed.includes(tabB.id));
  assert.ok(saved.data.hashes[tabA.id]);
  await assert.rejects(vault.readTab(tabB.id), /見つかりません/);
});

test("documents created while the editor is open are preserved", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  await vault.createDocument({
    title: "既存",
    tabs: [{ title: "タブ 1", content: "a: 1\n" }],
  });
  const loaded = await vault.loadState();

  const added = await vault.createDocument({
    title: "外部で追加",
    tabs: [{ title: "AI", content: "ai: true\n" }],
  });

  const saved = await vault.saveState({
    state: loaded.data.state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });

  assert.ok(saved.data.hashes[added.data.document.tabs[0].id]);
  const list = await vault.listDocuments();
  assert.equal(list.data.documents.length, 2);
});

test("tabs added externally while the editor is open are preserved on the next save", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "既存",
    tabs: [{ title: "A", content: "a: 1\n" }],
  });
  const docId = created.data.document.id;
  const tabA = created.data.document.tabs[0];
  const loaded = await vault.loadState();

  const added = await vault.createTab(docId, {
    title: "AI",
    content: "ai: true\n",
  });
  const tabB = added.data.tab;

  const first = await vault.saveState({
    state: loaded.data.state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });
  assert.ok(first.data.hashes[tabB.id]);

  // エディタは自分が知っているタブの hash だけを base に入れる
  const second = await vault.saveState({
    state: loaded.data.state,
    baseHashes: { [tabA.id]: loaded.data.hashes[tabA.id] },
    baseDocIds: loaded.data.baseDocIds,
  });
  assert.ok(second.data.hashes[tabB.id]);
  const reloaded = await vault.loadState();
  assert.equal(reloaded.data.state.documents[0].tabs.length, 2);
});

test("externally deleted tab with local edits becomes a deletion conflict", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "ノート",
    tabs: [
      { title: "A", content: "a: 1\n" },
      { title: "B", content: "b: 1\n" },
    ],
  });
  const [tabA, tabB] = created.data.document.tabs;
  const loaded = await vault.loadState();
  loaded.data.state.documents[0].tabs.find(
    (tab) => tab.id === tabB.id
  ).content = "b: local\n";

  await vault.deleteTab(tabB.id);

  const saved = await vault.saveState({
    state: loaded.data.state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });

  assert.equal(saved.data.conflicts.length, 1);
  assert.equal(saved.data.conflicts[0].tabId, tabB.id);
  assert.equal(saved.data.conflicts[0].deleted, true);
  assert.ok(saved.data.hashes[tabA.id]);
});

test("import only works into an empty vault", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const state = {
    activeDocumentId: "doc-import",
    documents: [
      {
        id: "doc-import",
        title: "取り込み",
        activeTabId: "tab-import",
        tabs: [
          {
            id: "tab-import",
            title: "タブ 1",
            content: "imported: true\n",
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  };

  const imported = await vault.importState(state);
  assert.equal(imported.data.state.documents.length, 1);
  assert.equal(imported.data.state.documents[0].tabs[0].content, "imported: true\n");

  await assert.rejects(vault.importState(state), /既にノートがあります/);
});

test("a tab can contain multiple YAML documents separated by ---", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const result = vault.validateContent("単元: A\na: 1\n---\n単元: B\nb: 2\n");
  assert.equal(result.ok, true);
});

test("images are stored in the vault and can be read back", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);

  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==";
  const saved = await vault.putImage({
    id: "img-test",
    data: `data:image/png;base64,${png}`,
    mimeType: "image/png",
    width: 1,
    height: 1,
  });
  assert.equal(saved.id, "img-test");
  assert.equal(saved.type, "image/png");
  assert.equal(saved.size > 0, true);

  const file = path.join(root, "images", "img-test.png");
  const stat = await fs.stat(file);
  assert.equal(stat.size, saved.size);

  const read = await vault.getImage("img-test");
  assert.equal(read.type, "image/png");
  assert.equal(read.data, png);
  assert.equal(read.width, 1);

  const listed = await vault.listImages();
  assert.equal(listed.count, 1);
  assert.equal(listed.images[0].id, "img-test");

  const bad = await vault.putImage({ id: "../escape", data: png }).catch((error) => error);
  assert.equal(bad.code, "INVALID_ARGUMENT");
});

test("history keeps previous versions", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "ノート",
    tabs: [{ title: "タブ 1", content: "v: 1\n" }],
  });
  const tabId = created.data.document.tabs[0].id;
  const first = await vault.readTab(tabId);
  await vault.editTab({
    tabId,
    baseHash: first.data.hash,
    mode: "replace",
    content: "v: 2\n",
  });
  const second = await vault.readTab(tabId);
  await vault.editTab({
    tabId,
    baseHash: second.data.hash,
    mode: "replace",
    content: "v: 3\n",
  });

  const dir = path.join(vault.historyDir, tabId);
  const entries = await fs.readdir(dir);
  assert.ok(entries.length >= 2);
  const contents = await Promise.all(
    entries.map((name) => fs.readFile(path.join(dir, name), "utf8"))
  );
  assert.ok(contents.includes("v: 1\n"));
  assert.ok(contents.includes("v: 2\n"));
});
