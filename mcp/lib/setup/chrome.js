// Chrome（と Chromium 系のブラウザ）に native messaging host を登録する。
// macOS・Linux はブラウザごとのフォルダに JSON を置き、Windows はレジストリに
// JSON の場所を書く。Chrome は拡張が接続するたびにこの登録を読むので、
// 登録のあと拡張を入れ直したり Chrome を再起動したりしなくてよい。
import fs from "node:fs";
import path from "node:path";

import { exists, installDir, writeFileAtomic, writeJsonFile } from "./context.js";

export const HOST_NAME = "io.github.lactam6.sympl";

// Chrome ウェブストアの Sympl。ストアの ID は掲載ごとに決まり、版を上げても変わらない
export const STORE_EXTENSION_ID = "pfbddaaongacnhaglbjgddahlojgjkif";
// 開発リポジトリの npm run dist で作る dist/sympl（manifest に key 入り）
export const LOCAL_BUILD_EXTENSION_ID = "idlfakdfgcogclkokoeanmdelegfpkjp";
export const DEFAULT_EXTENSION_IDS = [STORE_EXTENSION_ID, LOCAL_BUILD_EXTENSION_ID];

const ID_PATTERN = /^[a-p]{32}$/;
const ORIGIN_PATTERN = /^chrome-extension:\/\/[a-p]{32}\/$/;

export function isExtensionId(value) {
  return ID_PATTERN.test(value);
}

/**
 * Chromium 系のブラウザ。profile はユーザーデータのフォルダ（入っているかの判定と、
 * 手元で読み込んだ Sympl の ID 探しに使う）、hostDir は登録の JSON の置き場所、
 * regKey は Windows の登録先。
 */
export function browsers(ctx) {
  const { home, env, platform } = ctx;
  if (platform === "darwin") {
    const base = path.join(home, "Library", "Application Support");
    return [
      ["Google Chrome", "Google/Chrome"],
      ["Google Chrome Beta", "Google/Chrome Beta"],
      ["Google Chrome Canary", "Google/Chrome Canary"],
      ["Chromium", "Chromium"],
      ["Brave", "BraveSoftware/Brave-Browser"],
      ["Microsoft Edge", "Microsoft Edge"],
    ].map(([name, dir]) => ({
      name,
      profile: path.join(base, dir),
      hostDir: path.join(base, dir, "NativeMessagingHosts"),
    }));
  }
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    // Brave は Chrome のレジストリの登録を読む
    return [
      ["Google Chrome", "Google/Chrome/User Data", "Google\\Chrome"],
      ["Chromium", "Chromium/User Data", "Chromium"],
      ["Brave", "BraveSoftware/Brave-Browser/User Data", "Google\\Chrome"],
      ["Microsoft Edge", "Microsoft/Edge/User Data", "Microsoft\\Edge"],
    ].map(([name, dir, key]) => ({
      name,
      profile: path.join(local, dir),
      regKey: `HKCU\\Software\\${key}\\NativeMessagingHosts\\${HOST_NAME}`,
    }));
  }
  const config = env.XDG_CONFIG_HOME || path.join(home, ".config");
  return [
    ["Google Chrome", "google-chrome"],
    ["Google Chrome Beta", "google-chrome-beta"],
    ["Google Chrome Dev", "google-chrome-unstable"],
    ["Chromium", "chromium"],
    ["Brave", "BraveSoftware/Brave-Browser"],
    ["Microsoft Edge", "microsoft-edge"],
  ].map(([name, dir]) => ({
    name,
    profile: path.join(config, dir),
    hostDir: path.join(config, dir, "NativeMessagingHosts"),
  }));
}

/** 登録するブラウザ。Chrome はまだ起動したことがなくても登録し、ほかは入っているものだけ。 */
export function targetBrowsers(ctx) {
  return browsers(ctx).filter((b, i) => i === 0 || exists(b.profile));
}

function profileDirs(root) {
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && (e.name === "Default" || e.name.startsWith("Profile ")))
      .map((e) => path.join(root, e.name));
  } catch {
    return [];
  }
}

/**
 * 「パッケージ化されていない拡張機能を読み込む」で入れた Sympl の ID。
 * 読み込んだフォルダに vault-client.js があり、manifest が nativeMessaging を求めるものを Sympl とみなす。
 */
export function findUnpackedSymplIds(ctx) {
  const ids = new Set();
  for (const browser of browsers(ctx)) {
    for (const profile of profileDirs(browser.profile)) {
      for (const name of ["Secure Preferences", "Preferences"]) {
        let settings;
        try {
          settings = JSON.parse(fs.readFileSync(path.join(profile, name), "utf8"))?.extensions?.settings;
        } catch {
          continue;
        }
        if (!settings || typeof settings !== "object") continue;
        for (const [id, setting] of Object.entries(settings)) {
          if (!isExtensionId(id) || typeof setting?.path !== "string") continue;
          if (!path.isAbsolute(setting.path)) continue; // ストアから入れたものは相対パス
          if (!exists(path.join(setting.path, "vault-client.js"))) continue;
          try {
            const manifest = JSON.parse(fs.readFileSync(path.join(setting.path, "manifest.json"), "utf8"));
            if (manifest?.permissions?.includes("nativeMessaging")) ids.add(id);
          } catch {
            // manifest が読めないものは除く
          }
        }
      }
    }
  }
  return [...ids];
}

export function readAllowedOrigins(file) {
  try {
    const origins = JSON.parse(fs.readFileSync(file, "utf8")).allowed_origins;
    return Array.isArray(origins) ? origins.filter((o) => ORIGIN_PATTERN.test(o)) : [];
  } catch {
    return [];
  }
}

export function mergeOrigins(existing, ids) {
  return [...new Set([...existing, ...ids.map((id) => `chrome-extension://${id}/`)])];
}

/** Chrome が起動するプログラム。Chrome は引数を足して呼ぶので、"native-host" を付けて渡す。 */
export function writeHostLauncher(ctx, { command, args }) {
  const dir = installDir(ctx);
  if (ctx.platform === "win32") {
    const file = path.join(dir, "native-host.bat");
    const quoted = [command, ...args].map((part) => `"${part}"`).join(" ");
    writeFileAtomic(file, `@echo off\r\n${quoted} %*\r\n`);
    return file;
  }
  const file = path.join(dir, "native-host");
  const quote = (part) => `'${String(part).replace(/'/g, `'\\''`)}'`;
  writeFileAtomic(file, `#!/bin/sh\nexec ${[command, ...args].map(quote).join(" ")} "$@"\n`, 0o755);
  return file;
}

function manifestFor(launcher, origins) {
  return {
    name: HOST_NAME,
    description: "Sympl native messaging host",
    path: launcher,
    type: "stdio",
    allowed_origins: origins,
  };
}

/**
 * 登録を書く。前からある登録の allowed_origins は残す（開発版とストア版の両方で使えるように）。
 * userDataDirs: Chrome を --user-data-dir で起動している場合の、そのフォルダ。
 * Returns [{ browser, file }]。
 */
export function registerHost(ctx, { launcher, extensionIds, userDataDirs = [] }) {
  const written = [];

  if (ctx.platform === "win32") {
    const file = path.join(installDir(ctx), `${HOST_NAME}.json`);
    const origins = mergeOrigins(readAllowedOrigins(file), extensionIds);
    writeJsonFile(file, manifestFor(launcher, origins));
    for (const browser of targetBrowsers(ctx)) {
      const result = ctx.run("reg", ["add", browser.regKey, "/ve", "/t", "REG_SZ", "/d", file, "/f"], {
        shell: false,
      });
      if (result.status === 0) written.push({ browser: browser.name, file: browser.regKey, origins });
    }
    return written;
  }

  const dirs = [
    ...targetBrowsers(ctx).map((b) => [b.name, b.hostDir]),
    ...userDataDirs.map((d) => [d, path.join(path.resolve(d), "NativeMessagingHosts")]),
  ];
  for (const [browser, dir] of dirs) {
    const file = path.join(dir, `${HOST_NAME}.json`);
    const origins = mergeOrigins(readAllowedOrigins(file), extensionIds);
    writeJsonFile(file, manifestFor(launcher, origins), 0o644);
    written.push({ browser, file, origins });
  }
  return written;
}

/** 登録の一覧（status 用）。 */
export function registeredHosts(ctx) {
  if (ctx.platform === "win32") {
    const file = path.join(installDir(ctx), `${HOST_NAME}.json`);
    if (!exists(file)) return [];
    return [{ browser: "Windows", file, origins: readAllowedOrigins(file), path: readLauncher(file) }];
  }
  return browsers(ctx)
    .map((b) => ({ browser: b.name, file: path.join(b.hostDir, `${HOST_NAME}.json`) }))
    .filter((entry) => exists(entry.file))
    .map((entry) => ({ ...entry, origins: readAllowedOrigins(entry.file), path: readLauncher(entry.file) }));
}

function readLauncher(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")).path || "";
  } catch {
    return "";
  }
}

/** 登録を消す。Returns 消したものの一覧。 */
export function unregisterHost(ctx) {
  const removed = [];
  if (ctx.platform === "win32") {
    for (const browser of browsers(ctx)) {
      const result = ctx.run("reg", ["delete", browser.regKey, "/f"], { shell: false });
      if (result.status === 0) removed.push(browser.regKey);
    }
    return [...new Set(removed)];
  }
  for (const browser of browsers(ctx)) {
    const file = path.join(browser.hostDir, `${HOST_NAME}.json`);
    if (exists(file)) {
      fs.rmSync(file, { force: true });
      removed.push(file);
    }
  }
  return removed;
}
