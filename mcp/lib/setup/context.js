// setup が触る PC の情報（OS・ホーム・環境変数・コマンドの実行）をまとめる。
// テストでは home や PATH を一時フォルダに差し替えて、本物の設定に触らずに動かす。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function createContext(overrides = {}) {
  const env = overrides.env ?? process.env;
  return {
    platform: overrides.platform ?? process.platform,
    home: overrides.home ?? os.homedir(),
    env,
    execPath: overrides.execPath ?? process.execPath,
    run:
      overrides.run ??
      ((command, args, options = {}) =>
        spawnSync(command, args, {
          encoding: "utf8",
          env,
          // Windows の claude は claude.cmd なので shell 経由で探させる
          shell: (overrides.platform ?? process.platform) === "win32",
          ...options,
        })),
  };
}

/** setup が本体と登録ファイルを置くフォルダ。SYMPL_HOST_HOME で変えられる。 */
export function installDir(ctx) {
  return ctx.env.SYMPL_HOST_HOME
    ? path.resolve(ctx.env.SYMPL_HOST_HOME)
    : path.join(ctx.home, ".sympl-host");
}

/** XDG_CONFIG_HOME か ~/.config。opencode は macOS でもここを使う。 */
export function xdgConfigHome(ctx) {
  return ctx.env.XDG_CONFIG_HOME || path.join(ctx.home, ".config");
}

/** PATH の中のコマンドの場所。なければ ""。 */
export function which(name, ctx) {
  const dirs = (ctx.env.PATH || ctx.env.Path || "").split(ctx.platform === "win32" ? ";" : ":");
  const exts =
    ctx.platform === "win32"
      ? (ctx.env.PATHEXT || ".EXE;.CMD;.BAT").split(";").map((e) => e.toLowerCase())
      : [""];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) return candidate;
      } catch {
        // 次の候補へ
      }
    }
  }
  return "";
}

export function exists(file) {
  try {
    fs.accessSync(file);
    return true;
  } catch {
    return false;
  }
}

export function readJsonFile(file) {
  const text = fs.readFileSync(file, "utf8");
  return text.trim() ? JSON.parse(text) : {};
}

/** 一時ファイルに書いてから置き換える（途中で止まっても壊れた JSON を残さない）。 */
export function writeFileAtomic(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, text, "utf8");
  if (mode !== undefined) fs.chmodSync(temp, mode);
  fs.renameSync(temp, file);
}

export function writeJsonFile(file, value, mode) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, mode);
}
