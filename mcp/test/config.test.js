import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  configDir,
  defaultVaultPath,
  envValue,
  legacyConfigDir,
  readConfig,
  resolveVaultPath,
  writeConfig,
} from "../lib/config.js";

async function tempHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "sympl-config-test-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

const mac = (home, env = {}) => ({ home, env, platform: "darwin" });

test("envValue prefers the new name and falls back to the old one", () => {
  const names = ["SYMPL_VAULT", "YAML_NOTES_VAULT"];
  assert.equal(envValue(names, { SYMPL_VAULT: "/a", YAML_NOTES_VAULT: "/b" }), "/a");
  assert.equal(envValue(names, { YAML_NOTES_VAULT: "/b" }), "/b");
  assert.equal(envValue(names, {}), "");
});

test("config folders use the Sympl name, with the old one kept for reading", () => {
  assert.equal(configDir(mac("/h")), "/h/Library/Application Support/Sympl");
  assert.equal(legacyConfigDir(mac("/h")), "/h/Library/Application Support/YAML Notes");
  const linux = { home: "/h", env: {}, platform: "linux" };
  assert.equal(configDir(linux), "/h/.config/sympl");
  assert.equal(legacyConfigDir(linux), "/h/.config/yaml-notes");
  assert.equal(configDir(mac("/h", { YAML_NOTES_CONFIG_DIR: "/c" })), "/c");
  assert.equal(legacyConfigDir(mac("/h", { SYMPL_CONFIG_DIR: "/c" })), null);
});

test("the default vault is Documents/Sympl unless only the old folder exists", () => {
  const only = (...paths) => (p) => paths.includes(p);
  const current = "/h/Documents/Sympl";
  const legacy = "/h/Documents/YAML Notes";
  assert.equal(defaultVaultPath({ ...mac("/h"), exists: only() }), current);
  assert.equal(defaultVaultPath({ ...mac("/h"), exists: only(legacy) }), legacy);
  assert.equal(defaultVaultPath({ ...mac("/h"), exists: only(current, legacy) }), current);
});

test("an old config is read, and writing moves it to the new folder", async (t) => {
  const home = await tempHome(t);
  const options = mac(home);
  const oldDir = legacyConfigDir(options);
  await fs.mkdir(oldDir, { recursive: true });
  await fs.writeFile(path.join(oldDir, "config.json"), '{"vaultPath":"/old/vault"}');

  assert.deepEqual(readConfig(options), { vaultPath: "/old/vault" });
  assert.equal(resolveVaultPath(options), "/old/vault");

  writeConfig({ extra: true }, options);
  const written = JSON.parse(await fs.readFile(path.join(configDir(options), "config.json"), "utf8"));
  assert.deepEqual(written, { vaultPath: "/old/vault", extra: true });
});

test("the new config wins over the old one", async (t) => {
  const home = await tempHome(t);
  const options = mac(home);
  for (const [dir, vault] of [[legacyConfigDir(options), "/old"], [configDir(options), "/new"]]) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ vaultPath: vault }));
  }
  assert.equal(resolveVaultPath(options), "/new");
  assert.equal(resolveVaultPath(mac(home, { YAML_NOTES_VAULT: "/env" })), "/env");
});
