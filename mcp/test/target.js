// テストで動かすもの。既定は手元のソース。SYMPL_TEST_TARGET に npm のパッケージの
// sympl-host.mjs か実行ファイルのパスを渡すと、配る形のものを同じテストで確かめられる
// （scripts/build-dist.mjs が使う）。
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const target = process.env.SYMPL_TEST_TARGET || "";

/** sub: "native-host" | "serve"。Returns [command, args]。 */
export function launch(sub) {
  if (!target) {
    const file = sub === "serve" ? "server.js" : "native-host.js";
    return [process.execPath, [path.resolve(HERE, "..", file)]];
  }
  if (target.endsWith(".mjs") || target.endsWith(".js")) return [process.execPath, [target, sub]];
  return [target, [sub]];
}
