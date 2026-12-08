// スキル（YAML ノートの書き方・資料の取り込み方）を AI のスキルのフォルダへ写す。
// 写したフォルダには印のファイルを置き、次の setup では印のあるものだけを入れ替える。
// 利用者が自分で置いた同じ名前のフォルダ（リンクも）には触らない。
import fs from "node:fs";
import path from "node:path";

import { exists, which, xdgConfigHome } from "./context.js";

const MARKER = ".installed-by-sympl-host";

export function skillNames(sourceDir) {
  if (!sourceDir) return [];
  try {
    return fs
      .readdirSync(sourceDir, { withFileTypes: true })
      // 開発リポジトリの .opencode/skills には Sympl と関係ないスキルもあるので、名前で絞る
      .filter((e) => e.isDirectory() && e.name.includes("sympl") && exists(path.join(sourceDir, e.name, "SKILL.md")))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/** スキルを置けるクライアントと、そのフォルダ。 */
export function skillTargets(ctx) {
  const targets = [];
  const claudeDir = path.join(ctx.home, ".claude");
  if (exists(claudeDir) || which("claude", ctx) || ctx.env.SYMPL_CLAUDE_BIN) {
    targets.push({ name: "Claude Code", dir: path.join(claudeDir, "skills") });
  }
  const opencodeDir = path.join(xdgConfigHome(ctx), "opencode");
  if (exists(opencodeDir) || which("opencode", ctx)) {
    targets.push({ name: "opencode", dir: path.join(opencodeDir, "skills") });
  }
  return targets;
}

function ownedBySymplHost(dir) {
  try {
    return !fs.lstatSync(dir).isSymbolicLink() && exists(path.join(dir, MARKER));
  } catch {
    return false;
  }
}

/** sourceDir のスキルを skillsDir（~/.sympl-host/skills）へ写す。 */
export function stageSkills(sourceDir, skillsDir) {
  if (!sourceDir || path.resolve(sourceDir) === path.resolve(skillsDir)) return;
  fs.rmSync(skillsDir, { recursive: true, force: true });
  for (const name of skillNames(sourceDir)) {
    fs.cpSync(path.join(sourceDir, name), path.join(skillsDir, name), {
      recursive: true,
      dereference: true,
    });
  }
}

/**
 * Returns [{ name, dir, installed: [...], skipped: [...] }]。
 * skipped は利用者が自分で置いた同じ名前のフォルダ。
 */
export function installSkills(ctx, sourceDir) {
  const names = skillNames(sourceDir);
  return skillTargets(ctx).map((target) => {
    const installed = [];
    const skipped = [];
    for (const name of names) {
      const dest = path.join(target.dir, name);
      if (exists(dest) || isLink(dest)) {
        if (!ownedBySymplHost(dest)) {
          skipped.push(name);
          continue;
        }
        fs.rmSync(dest, { recursive: true, force: true });
      }
      fs.cpSync(path.join(sourceDir, name), dest, { recursive: true, dereference: true });
      fs.writeFileSync(path.join(dest, MARKER), "sympl-host setup が置きました。sympl-host uninstall で消えます。\n");
      installed.push(name);
    }
    return { ...target, installed, skipped };
  });
}

function isLink(file) {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

/** setup が置いたスキルだけを消す。 */
export function removeSkills(ctx, names) {
  const removed = [];
  for (const target of skillTargets(ctx)) {
    for (const name of names) {
      const dest = path.join(target.dir, name);
      if (ownedBySymplHost(dest)) {
        fs.rmSync(dest, { recursive: true, force: true });
        removed.push(dest);
      }
    }
  }
  return removed;
}
