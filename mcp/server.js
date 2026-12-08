#!/usr/bin/env node
// 中身は lib/server-main.js。AI に登録済みの設定がこのファイルを呼ぶので残す
import { runServer } from "./lib/server-main.js";

await runServer();
