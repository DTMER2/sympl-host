// iCloud Drive の競合版（NSFileVersion の unresolved conflict）を読み、解決済みにする。
//
// 2 台の端末が同じファイルをほぼ同時に（または相手の書き込みが届く前に）書くと、
// iCloud はどちらか 1 つをファイルとして残し、もう一方を「競合版」として脇へ置く。
// 脇へ置かれた版の変更はファイルからは見えなくなるので、Vault が読み出して取り込む。
// Node から NSFileVersion は呼べないため、macOS の osascript（JXA）を使う。
import { execFile } from "node:child_process";

const SCRIPT = `ObjC.import("Foundation");
function versionsOf(url) {
  const versions = $.NSFileVersion.unresolvedConflictVersionsOfItemAtURL(url);
  if (!versions || (versions.isNil && versions.isNil())) return [];
  const list = [];
  for (let i = 0; i < versions.count; i += 1) list.push(versions.objectAtIndex(i));
  return list;
}
function run(argv) {
  const request = JSON.parse(argv[0]);
  const out = {};
  if (request.op === "list") {
    for (const file of request.files) {
      const items = [];
      for (const version of versionsOf($.NSURL.fileURLWithPath(file))) {
        const text = $.NSString.stringWithContentsOfURLEncodingError(version.URL, $.NSUTF8StringEncoding, null);
        items.push({
          id: version.URL.path.js,
          content: !text || (text.isNil && text.isNil()) ? null : text.js,
          savedBy: ObjC.unwrap(version.localizedNameOfSavingComputer) || null,
        });
      }
      if (items.length > 0) out[file] = items;
    }
  } else if (request.op === "resolve") {
    for (const file of Object.keys(request.ids)) {
      const url = $.NSURL.fileURLWithPath(file);
      let remaining = 0;
      for (const version of versionsOf(url)) {
        if (request.ids[file].includes(version.URL.path.js)) version.resolved = true;
        else remaining += 1;
      }
      // 読んだあとに届いた版が残っていれば、次の回で取り込む
      if (remaining === 0) $.NSFileVersion.removeOtherVersionsOfItemAtURLError(url, null);
    }
  }
  return JSON.stringify(out);
}`;

function runScript(request) {
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", SCRIPT, JSON.stringify(request)],
      // ロックを持ったまま待つので、ほかの操作のロック待ち（5 秒）より短く切る
      { maxBuffer: 64 * 1024 * 1024, timeout: 4000 },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        try {
          resolve(JSON.parse(stdout || "{}"));
        } catch (parseError) {
          reject(parseError);
        }
      }
    );
  });
}

/**
 * macOS の iCloud Drive のフォルダなら NSFileVersion を使う実装、それ以外は null。
 *   list(files)  → { [file]: [{ id, content, savedBy }] }（競合版のあるファイルだけ）
 *   resolve(ids) → ids = { [file]: [id, …] } の版を解決済みにする
 */
export function cloudConflictsFor(root, platform = process.platform) {
  if (platform !== "darwin" || !String(root).includes("/Library/Mobile Documents/")) return null;
  return {
    list: (files) => runScript({ op: "list", files }),
    resolve: async (ids) => {
      if (Object.keys(ids).length > 0) await runScript({ op: "resolve", ids });
    },
  };
}
