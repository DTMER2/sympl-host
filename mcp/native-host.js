#!/usr/bin/env node
// 中身は lib/native-host-main.js。既に登録してあるラッパーがこのファイルを呼ぶので残す
import { runNativeHost } from "./lib/native-host-main.js";

runNativeHost();
