---
name: importing-notes-into-yaml-notes
description: Use when moving existing material (a Google Doc, Word/docx, Markdown, PDF text, plain study or work notes) into Sympl (YAML notes) through its MCP server (sympl-mcp); triggers include 「Docから取り込む」「このノートをSymplに移す」「1つのドキュメントにまとめて入れる」「画像も含める」.
---

# 資料を Sympl に取り込む

## Overview

手元の資料を、Sympl の**1ドキュメント**（複数タブ）として Vault に入れる。流れは「テキストにする → 構造化する → 画像を保存する → MCP で作る → 確かめる」。

**REQUIRED SUB-SKILL:** 本文の形と、重複の統合は `writing-yaml-notes` に従う。このスキルは取り込みの手順だけを扱う。

## 前提

- Sympl の MCP サーバー（[sympl-mcp](https://github.com/lactam6/sympl-mcp) の `mcp/server.js`）が AI に登録されていること
- 付属スクリプトを使う場合は Node.js と、MCP サーバーの依存（`npm --prefix <mcp のディレクトリ> install`）
- このスキルの `scripts/` は、どのディレクトリからでも実行できる。MCP サーバーは自動で探し、見つからなければ `--mcp <path/to/mcp/server.js>` か環境変数 `YAML_NOTES_MCP` で指定する

## 全体の流れ

| # | すること | 主な道具 |
| --- | --- | --- |
| 1 | 元資料をテキスト（と画像）にする | 下の表 |
| 2 | 全文を読み、対象と重複を洗い出す | 読む・検索する |
| 3 | タブごとの YAML を書く | `writing-yaml-notes` |
| 4 | manifest を作り、dry-run で確かめる | `scripts/import-manifest.mjs --dry-run` |
| 5 | 取り込む（画像 → ドキュメント → 検証） | `scripts/import-manifest.mjs`、または MCP を直接 |
| 6 | エディタで表示を確かめる | Sympl |

詳細なコマンド: `references/import-workflow.md`

## 1. テキストにする

| 元資料 | やり方 |
| --- | --- |
| Google ドキュメント（リンク共有） | `scripts/export-google-doc.sh <URL> <出力先>` で docx / txt / Markdown と画像を取る |
| Google ドキュメント（非公開） | ブラウザや Drive のコネクタなど、正規の方法で開く。認証を回避しない |
| Word（docx） | `pandoc in.docx -t gfm --extract-media=<出力先> -o out.md` |
| Markdown・テキスト | そのまま読む |
| PDF | テキストを抜き出す（`pdftotext` など）。図は画像として切り出す |

画像の位置は、Markdown の `![](...)` と本文の順序で確かめる。docx の画像の並びは本文の順と一致しないことがある。

## 2. 対象と重複を洗い出す

- 見出し・太字・箇条書きのまとまりを「対象」として列挙する。
- 同じ対象が複数の箇所に出ていないか検索する。
- どのタブ（単元のまとまり）に入れるかを決める。

## 3. タブの YAML を書く

本文の形は `writing-yaml-notes` に従う。1行で済む対象は `対象: 説明`、性質が複数あればマップ。取り込み側で決めるのは、どの内容をどのタブに入れるかだけ。

## 4. manifest と dry-run

manifest の例: `assets/manifest.example.json`（`file` は manifest からの相対パス、`images` は省略できる）

```bash
node <このスキルのディレクトリ>/scripts/import-manifest.mjs ./work/manifest.json --dry-run
```

dry-run で確かめること:

- タブのファイルが読め、`loadAll` で YAML として読める
- どの文書もトップレベルのキーが1つ（対象名）で、中身が空でない
- `単元:` で書き始めていない
- 画像参照の ID が manifest か Vault にある
- 同じ名前のドキュメントがまだない

## 5. 取り込む

```bash
node <このスキルのディレクトリ>/scripts/import-manifest.mjs ./work/manifest.json
```

スクリプトは、画像を先に `notes_put_image` で保存し、`notes_create_document` で1ドキュメントを作り、全タブを `notes_validate_yaml` で確かめる。Vault を指定するときは `--vault <path>`。

MCP を直接使う場合の順番:

```text
notes_list_documents { query: "<タイトル>" }      # 同名がないか
notes_list_images                                  # 使い回せる画像
notes_put_image { id, data, mimeType, width, height }
notes_create_document { title, tabs: [{ title, content }] }
notes_get_document { documentId }
notes_validate_yaml { tabId }                      # 全タブ
```

- 画像 ID は `img-` で始め、中身がわかる名前にする。`width` / `height` は元画像のピクセル数。
- 画像データを YAML に base64 で埋め込まない。本文には `# yaml-image://<id>?w=640` の1行を置く。

## 6. 既にあるドキュメントを更新するとき

新しく作らない。`notes_get_document` → `notes_read_tab`（`hash` を取る）→ `notes_edit_tab`（`baseHash` 付き、まず `replaceText`）の順に使う。全文の置き換えは全面的に書き直すときだけ。`CONFLICT` が返ったら `notes_read_tab` で `hash` を取り直す。

## よくある失敗

| 失敗 | 直し方 |
| --- | --- |
| 同じタイトルのドキュメントを2つ作る | 先に `notes_list_documents` で確かめる |
| 画像が出ない | ID の綴りと `notes_list_images` を確かめる |
| 「expected a single document」 | 検証に `loadAll` を使う |
| 編集で `CONFLICT` | `notes_read_tab` で最新の `hash` を取り、`replaceText` でやり直す |
| MCP サーバーが見つからない | `--mcp <path/to/mcp/server.js>` か `YAML_NOTES_MCP` を指定する |
| 非公開の資料が取れない | 正規の方法で開く。認証を回避しない |

## ファイル

- `references/import-workflow.md` … 手順の詳細とコマンド
- `scripts/export-google-doc.sh` … リンク共有の Google ドキュメントを docx / txt / Markdown と画像に書き出す
- `scripts/import-manifest.mjs` … manifest から Vault にドキュメントを作る（`--dry-run` で確認だけ）
- `assets/manifest.example.json` … manifest の例
