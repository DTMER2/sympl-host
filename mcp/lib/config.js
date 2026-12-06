import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CONFIG_FILE = "config.json";

export function configDir() {
  if (process.env.YAML_NOTES_CONFIG_DIR) {
    return path.resolve(process.env.YAML_NOTES_CONFIG_DIR);
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "YAML Notes");
  }
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || os.homedir(), "YAML Notes");
  }
  return path.join(
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
    "yaml-notes"
  );
}

export function defaultVaultPath() {
  return path.join(os.homedir(), "Documents", "YAML Notes");
}

export function readConfig() {
  try {
    const raw = fs.readFileSync(path.join(configDir(), CONFIG_FILE), "utf8");
    const value = JSON.parse(raw);
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

export function writeConfig(patch) {
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true });
  const next = { ...readConfig(), ...patch };
  const file = path.join(dir, CONFIG_FILE);
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  fs.renameSync(temp, file);
  return next;
}

export function resolveVaultPath() {
  const fromEnv = process.env.YAML_NOTES_VAULT;
  if (fromEnv) return path.resolve(fromEnv);
  const config = readConfig();
  if (typeof config.vaultPath === "string" && config.vaultPath.trim()) {
    return path.resolve(config.vaultPath);
  }
  return defaultVaultPath();
}

export function nativeHostManifestPath({
  platform = process.platform,
  home = os.homedir(),
} = {}) {
  if (platform === "darwin") {
    return path.join(
      home,
      "Library",
      "Application Support",
      "Google",
      "Chrome",
      "NativeMessagingHosts"
    );
  }
  if (platform === "win32") {
    return null;
  }
  return path.join(home, ".config", "google-chrome", "NativeMessagingHosts");
}
