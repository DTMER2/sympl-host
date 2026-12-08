import fsp from "node:fs/promises";
import path from "node:path";

// 変更通知のための Vault の見た目: index.json と docs/<フォルダ>/<ノート> の
// ファイルごとの mtime と size。キーは "index" か "<フォルダ>/<ファイル名>"。
// ファイルごとに持つのは、自分の書き込みだけを既知にするため（acknowledge）。
// まとめて取り込むと、保存のあいだに iCloud から届いた別の端末の変更まで
// 既知にしてしまい、エディタへ知らせ損ねる。

const NOTE_FILE = /\.(?:yaml|md)$/;
const INDEX_KEY = "index";

// macOS は正規化の違う名前を同じファイルとして扱い、readdir は作ったときの
// 形（iOS の NFD など）を返す。自分の書き込みと突き合わせられるように NFC にそろえる
function keyOf(folder, name) {
  return `${folder}/${name}`.normalize("NFC");
}

function describe(stat) {
  return `${stat.mtimeMs}:${stat.size}`;
}

/** Map<key, "mtime:size">。Vault がまだなければ空。 */
export async function collectEntries(vault) {
  const entries = new Map();
  const indexStat = await fsp.stat(vault.indexPath).catch(() => null);
  if (indexStat) entries.set(INDEX_KEY, describe(indexStat));

  const folders = await fsp.readdir(vault.docsDir, { withFileTypes: true }).catch(() => []);
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    const dir = path.join(vault.docsDir, folder.name);
    const names = await fsp.readdir(dir).catch(() => []);
    for (const name of names) {
      if (!NOTE_FILE.test(name)) continue;
      const stat = await fsp.stat(path.join(dir, name)).catch(() => null);
      if (stat?.isFile()) entries.set(keyOf(folder.name, name), describe(stat));
    }
  }
  return entries;
}

/** Vault の書き込んだパスを collectEntries のキーにする。対象外なら null。 */
export function entryKey(vault, file) {
  const resolved = path.resolve(file);
  if (resolved === vault.indexPath) return INDEX_KEY;
  const relative = path.relative(vault.docsDir, resolved);
  const parts = relative.split(path.sep);
  if (parts.length !== 2 || parts[0] === ".." || !NOTE_FILE.test(parts[1])) return null;
  return keyOf(parts[0], parts[1]);
}

export function sameEntries(a, b) {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

/**
 * known のうち keys（自分で書いた・消したファイル）だけを current に合わせた
 * 新しい Map。ほかのファイルの変化は残るので、次の比較で外部の変更として届く。
 */
export function acknowledge(known, current, keys) {
  const next = new Map(known);
  for (const key of keys) {
    if (current.has(key)) next.set(key, current.get(key));
    else next.delete(key);
  }
  return next;
}
