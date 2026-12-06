# 取り込みの詳細手順

## 前提

- sympl-mcp の `mcp/server.js` が MCP サーバーとして動くこと
- 初回は `npm --prefix <mcp のディレクトリ> install`
- 以下の `$SKILL` は、このスキルのディレクトリ（`SKILL.md` がある場所）
- スクリプトは MCP サーバーを、今いる場所とスクリプトの場所から上へたどって探す。見つからなければ `--mcp <path/to/mcp/server.js>` か `YAML_NOTES_MCP` で指定する
- Markdown への変換には `pandoc` を使う（なくても docx / txt は取得できる）
- 本文の書き方は `writing-yaml-notes` に従う

## 1. 元資料を書き出す（Google ドキュメントの場合）

```bash
bash "$SKILL"/scripts/export-google-doc.sh \
  "https://docs.google.com/document/d/<ID>/edit" ./work/source
```

出力:

```text
work/source/doc.docx
work/source/doc.txt
work/source/doc.md
work/source/media/image1.png
...
```

- 共有リンクなら `curl` で取得できる。
- 非公開の資料は、ブラウザや Drive コネクタで正規にアクセスする。認証を回避しない。
- docx の画像順は本文順と一致しないことがある。`doc.md` の画像参照位置と本文の見出しを照合する。

## 2. 単元と重複を洗い出す

```bash
grep -nE '^(#|##|###)|^[0-9]+\.|^・' work/source/doc.txt | head -100
```

- 見出し・太字・箇条書きのまとまりを「単元」として列挙する。
- 同じ対象が複数箇所に出ていないか検索する。
- 上位の文脈に入れるべき対象を決める（例: クッシング症候群は「二次性肥満の原因」の中に置く）。

## 3. タブYAMLを書く

本文の形は `writing-yaml-notes` に従う。取り込み側で決めるのは、どの資料をどのタブに入れるかだけ。

1行で済む対象は `対象: 説明` でよい。例は `writing-yaml-notes` の `references/format-examples.md`。

## 4. manifest.json を作る

```json
{
  "title": "内分泌・代謝 まとめ",
  "tabs": [
    { "title": "糖尿病", "file": "tabs/diabetes.yaml" },
    { "title": "脂質異常症", "file": "tabs/lipids.yaml" }
  ],
  "images": [
    {
      "id": "img-pituitary-mri",
      "file": "media/pituitary-mri.png",
      "mimeType": "image/png",
      "width": 1200,
      "height": 896
    }
  ]
}
```

- `file` は manifest からの相対パス。
- `images` は省略できる。
- `width` / `height` は元画像のピクセル数。省略すると表示比が 0.5 になる。

## 5. ローカル検証

YAML として読めるかと、形（トップレベルのキーが1つ、中身が空でない）は、次の dry-run がまとめて確かめる。単体で確かめたいときは `js-yaml` の `loadAll` を使う（`load` は `---` 区切りで「expected a single document」になる）。

## 6. dry-run

```bash
node "$SKILL"/scripts/import-manifest.mjs \
  ./work/manifest.json --dry-run
```

確認されること:

- タブファイルが読める
- 各タブが `loadAll` で読める
- 各文書のトップレベルのキーが1つ（対象名）で、中身が空でない（`対象: 説明` の1行でもよい）
- 画像参照の ID が manifest か Vault に存在する
- 同名ドキュメントがない

## 7. 取り込む

```bash
node "$SKILL"/scripts/import-manifest.mjs \
  ./work/manifest.json
```

- 画像を先に `notes_put_image` で保存する。
- 同名ドキュメントがある場合は中止する。
- `notes_create_document` で1ドキュメントを作る。
- 作成後に全タブを検証する。

Vault を明示する場合:

```bash
node "$SKILL"/scripts/import-manifest.mjs \
  ./work/manifest.json --vault "/path/to/YAML Notes"
```

## 8. MCP を直接使う場合

```text
notes_list_documents { query: "<タイトル>" }
notes_list_images
notes_put_image { id, data, mimeType, width, height }
notes_create_document { title, tabs: [{ title, content }] }
notes_get_document { documentId }
notes_read_tab { tabId }
notes_validate_yaml { tabId }
```

画像は本文より先に保存する。`notes_create_document` の `tabs[].content` は複数YAML文書を含んでよい。

## 9. 既存ドキュメントを更新する場合

新規作成しない。既存のタブを編集する。

```text
notes_get_document { documentId }
notes_read_tab { tabId }          # hash を取る
notes_edit_tab {
  tabId,
  baseHash: "<read_tab の hash>",
  mode: "replaceText",
  oldText: "...",
  newText: "..."
}
```

- まず `replaceText` を使う。画像参照行やコメントを壊さない。
- 全面改稿のときだけ `mode: "replace"`。
- `CONFLICT` のときは `notes_read_tab` で最新の `hash` を取り直す。

## 10. 検証と反映

- 全タブで `notes_validate_yaml` が `ok: true`
- `---` 区切りの文書数が期待どおり
- `yaml-image://` の ID が `notes_list_images` にある
- 同名ドキュメントを二重に作っていない
- `chrome://extensions` で拡張を再読み込みし、エディタタブも再読み込み

## よくあるエラー

| 症状 | 原因 | 対処 |
| --- | --- | --- |
| `expected a single document` | 検証に `yaml.load` を使った | `yaml.loadAll` にする |
| `画像が見つかりません` | 画像 ID が Vault にない | `notes_list_images` を確認し、`notes_put_image` で保存する |
| 同名ドキュメントが2つある | 作成前の確認をしていない | 既存を `notes_edit_tab` で更新する |
| `CONFLICT` | 読み込み後に別の更新があった | `notes_read_tab` で hash を取り直す |
| 画像が表示されない | 拡張を再読み込みしていない | `chrome://extensions` で再読み込み |
| 非公開Docが取れない | 共有設定がない | ブラウザ / Drive で正規にアクセスする |
