// 今動いている sympl-host がどの形で配られたものかと、setup のあと Chrome や AI が
// 呼ぶコマンドを決める。
//
//   source … git clone したフォルダ（mcp/cli.js と node_modules）。その場で使う
//   bundle … npm のパッケージ（node で動かす 1 ファイル sympl-host.mjs）。npx の
//              一時フォルダは消えたり場所が変わったりするので ~/.sympl-host へ写す
//   binary … Node.js の要らない実行ファイル（Homebrew・.pkg・Claude Desktop の .mcpb）
//
// 形はビルドのときに process.env.SYMPL_BUILD へ埋め込む（scripts/build-dist.mjs）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { exists, installDir } from "./context.js";

const BUILD = process.env.SYMPL_BUILD || "source";

function moduleDir() {
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
  }
}

/** Homebrew の Cellar の中の版付きのパスを、版が上がっても変わらない <prefix>/bin のパスにする。 */
export function stableBinPath(file, existsFn = exists) {
  const match = /^(.*)[/\\]Cellar[/\\][^/\\]+[/\\][^/\\]+[/\\]bin[/\\]([^/\\]+)$/.exec(file);
  if (match) {
    const stable = path.join(match[1], "bin", match[2]);
    if (existsFn(stable)) return stable;
  }
  return file;
}

function firstExisting(candidates) {
  return candidates.find((dir) => exists(path.join(dir, "writing-sympl-notes", "SKILL.md"))) || "";
}

/** 今動いているものの形と場所。 */
export function currentRuntime(ctx, { kind = BUILD } = {}) {
  if (kind === "binary") {
    const self = ctx.execPath;
    const dir = path.dirname(self);
    return {
      kind,
      self,
      skillsDir: firstExisting([
        path.join(dir, "skills"),
        path.join(dir, "..", "share", "sympl-host", "skills"),
        path.join(dir, "..", "skills"),
      ]),
    };
  }
  if (kind === "bundle") {
    const dir = moduleDir();
    return {
      kind,
      self: path.join(dir, "sympl-host.mjs"),
      skillsDir: firstExisting([path.join(dir, "skills")]),
    };
  }
  // source: lib/setup/runtime.js から mcp/ へ
  const mcpDir = path.resolve(moduleDir(), "..", "..");
  return {
    kind: "source",
    self: path.join(mcpDir, "cli.js"),
    skillsDir: firstExisting([
      path.join(mcpDir, "..", "skills"), // lactam6/sympl-host
      path.join(mcpDir, "..", ".opencode", "skills"), // 開発リポジトリ
    ]),
  };
}

/** Claude Desktop など GUI のアプリからも見つかる node の場所。 */
export function nodePath(ctx) {
  return stableBinPath(ctx.execPath);
}

function isEphemeral(file) {
  const tmp = os.tmpdir();
  return (
    file.startsWith(tmp) ||
    file.includes(`${path.sep}_npx${path.sep}`) ||
    file.includes(`${path.sep}Claude Extensions${path.sep}`)
  );
}

/**
 * setup のあとの置き場所。
 *   copies: [from, to] の組（本体を ~/.sympl-host へ写す）
 *   command(sub): AI や Chrome が呼ぶ { command, args }
 */
export function installPlan(ctx, runtime, { copyBinary = false } = {}) {
  const dir = installDir(ctx);
  const exe = ctx.platform === "win32" ? ".exe" : "";

  if (runtime.kind === "bundle") {
    const target = path.join(dir, "sympl-host.mjs");
    const node = nodePath(ctx);
    return {
      dir,
      target,
      copies: [[runtime.self, target]],
      skillsDir: path.join(dir, "skills"),
      command: (sub) => ({ command: node, args: [target, sub] }),
    };
  }

  if (runtime.kind === "binary") {
    const stable = stableBinPath(runtime.self);
    const copy = copyBinary || isEphemeral(stable);
    const target = copy ? path.join(dir, "bin", `sympl-host${exe}`) : stable;
    return {
      dir,
      target,
      copies: copy ? [[runtime.self, target]] : [],
      skillsDir: copy ? path.join(dir, "skills") : runtime.skillsDir,
      command: (sub) => ({ command: target, args: [sub] }),
    };
  }

  const node = nodePath(ctx);
  return {
    dir,
    target: runtime.self,
    copies: [],
    skillsDir: runtime.skillsDir,
    command: (sub) => ({ command: node, args: [runtime.self, sub] }),
  };
}

/** 中身が同じなら写さない（Claude Desktop は起動のたびに呼ぶので）。 */
export function copyIfChanged(from, to) {
  if (path.resolve(from) === path.resolve(to)) return false;
  try {
    const a = fs.readFileSync(from);
    const b = fs.readFileSync(to);
    if (a.equals(b)) return false;
  } catch {
    // まだない
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const temp = `${to}.tmp-${process.pid}`;
  fs.copyFileSync(from, temp);
  fs.chmodSync(temp, 0o755);
  fs.renameSync(temp, to);
  return true;
}
