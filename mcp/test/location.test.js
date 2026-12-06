import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { readConfig, writeConfig } from "../lib/config.js";
import { followingVault } from "../lib/following-vault.js";
import {
  describeLocation,
  hasNotes,
  iCloudDrivePath,
  setLocation,
  targetPath,
} from "../lib/location.js";

async function setup(t, { iCloud = true, env = {} } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "sympl-location-test-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const options = {
    home,
    platform: "darwin",
    env: { SYMPL_CONFIG_DIR: path.join(home, "config"), ...env },
  };
  await fs.mkdir(path.join(home, "Documents"), { recursive: true });
  if (iCloud) await fs.mkdir(iCloudDrivePath(options), { recursive: true });
  writeConfig({ vaultPath: path.join(home, "Documents", "Sympl") }, options);
  return { home, options };
}

async function putNotes(root) {
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(
    path.join(root, "index.json"),
    JSON.stringify({ version: 1, documents: [{ id: "doc-1", title: "a", tabs: [] }] })
  );
}

test("describeLocation tells iCloud, Documents and other folders apart", async (t) => {
  const { home, options } = await setup(t);
  const iCloud = iCloudDrivePath(options);
  assert.deepEqual(describeLocation(path.join(iCloud, "Notes"), options), {
    base: "icloud",
    rootName: "Notes",
    path: path.join(iCloud, "Notes"),
    root: path.join(iCloud, "Notes"),
    iCloudAvailable: true,
    envOverride: false,
  });
  assert.equal(describeLocation(path.join(home, "Documents", "Sympl"), options).base, "documents");
  assert.equal(describeLocation("/srv/notes", options).base, "custom");
  assert.equal(iCloudDrivePath({ ...options, platform: "linux" }), null);
});

test("describeLocation reports a missing iCloud Drive and an env override", async (t) => {
  const { options } = await setup(t, { iCloud: false, env: { YAML_NOTES_VAULT: "/x" } });
  const info = describeLocation("/x", options);
  assert.equal(info.iCloudAvailable, false);
  assert.equal(info.envOverride, true);
});

test("targetPath resolves each kind and rejects bad input", async (t) => {
  const { home, options } = await setup(t);
  assert.equal(
    targetPath({ base: "documents", rootName: " Notes " }, options),
    path.join(home, "Documents", "Notes")
  );
  assert.equal(
    targetPath({ base: "icloud", rootName: "Notes" }, options),
    path.join(iCloudDrivePath(options), "Notes")
  );
  assert.equal(targetPath({ base: "custom", path: "~/work/notes" }, options), path.join(home, "work", "notes"));

  const bad = [
    { base: "documents", rootName: "" },
    { base: "documents", rootName: "a/b" },
    { base: "documents", rootName: ".." },
    { base: "custom", path: "relative/notes" },
    { base: "custom", path: "~" },
    { base: "custom", path: "/" },
    { base: "elsewhere" },
  ];
  for (const request of bad) {
    assert.throws(() => targetPath(request, options), { code: "INVALID_ARGUMENT" }, JSON.stringify(request));
  }
});

test("targetPath refuses iCloud when iCloud Drive is off", async (t) => {
  const { options } = await setup(t, { iCloud: false });
  assert.throws(() => targetPath({ base: "icloud", rootName: "Notes" }, options), {
    code: "INVALID_ARGUMENT",
  });
});

test("hasNotes looks at index.json and docs/ without creating anything", async (t) => {
  const { home } = await setup(t);
  const empty = path.join(home, "empty");
  assert.equal(await hasNotes(empty), false);
  await assert.rejects(fs.stat(empty));

  const withIndex = path.join(home, "with-index");
  await putNotes(withIndex);
  assert.equal(await hasNotes(withIndex), true);

  const withDocs = path.join(home, "with-docs");
  await fs.mkdir(path.join(withDocs, "docs", "doc-1"), { recursive: true });
  assert.equal(await hasNotes(withDocs), true);
});

test("setLocation switches to an empty folder and writes the config", async (t) => {
  const { home, options } = await setup(t);
  const info = await setLocation({ base: "documents", rootName: "Notes" }, options);
  const target = path.join(home, "Documents", "Notes");
  assert.equal(info.root, target);
  assert.equal(info.base, "documents");
  assert.equal(readConfig(options).vaultPath, target);
  assert.ok((await fs.stat(target)).isDirectory());
});

test("setLocation asks for confirm when the folder already has notes", async (t) => {
  const { home, options } = await setup(t);
  const target = path.join(home, "Documents", "Old");
  await putNotes(target);

  await assert.rejects(setLocation({ base: "documents", rootName: "Old" }, options), {
    code: "CONFLICT",
  });
  assert.equal(readConfig(options).vaultPath, path.join(home, "Documents", "Sympl"));

  const info = await setLocation({ base: "documents", rootName: "Old", confirm: true }, options);
  assert.equal(info.root, target);
  assert.equal(readConfig(options).vaultPath, target);
});

test("setLocation keeps the current folder without a conflict", async (t) => {
  const { home, options } = await setup(t);
  await putNotes(path.join(home, "Documents", "Sympl"));
  const info = await setLocation({ base: "documents", rootName: "Sympl" }, options);
  assert.equal(info.root, path.join(home, "Documents", "Sympl"));
});

test("setLocation refuses when an environment variable fixes the vault", async (t) => {
  const { options } = await setup(t, { env: { SYMPL_VAULT: "/fixed" } });
  await assert.rejects(setLocation({ base: "documents", rootName: "Notes" }, options), {
    code: "INVALID_ARGUMENT",
  });
});

test("setLocation refuses a path that is a file", async (t) => {
  const { home, options } = await setup(t);
  const file = path.join(home, "file.txt");
  await fs.writeFile(file, "x");
  await assert.rejects(setLocation({ base: "custom", path: file }, options), {
    code: "INVALID_ARGUMENT",
  });
});

test("followingVault uses the folder the config names at each call", async (t) => {
  const { home } = await setup(t);
  let root = path.join(home, "a");
  const vault = followingVault({ resolve: () => root });
  assert.equal(vault.root, path.join(home, "a"));
  await vault.ensure();
  root = path.join(home, "b");
  assert.equal(vault.root, path.join(home, "b"));
  const listed = await vault.listDocuments();
  assert.ok(listed);
  assert.ok((await fs.stat(path.join(home, "b"))).isDirectory());
});
