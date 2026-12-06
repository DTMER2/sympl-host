# sympl-host

[Sympl](#sympl) のノートを PC のフォルダ（Vault）に YAML ファイルとして保存し、Claude Code・opencode・Claude Desktop などの AI から MCP で読み書きできるようにします。

```
AI クライアント ──stdio MCP──> mcp/server.js ──────┐
                                                    ├─ Vault（YAML ファイル）
Sympl（Chrome） ──Native Messaging──> native host ─┘
```

- 使える OS: macOS と Linux（Windows は未対応）
- 必要なもの: Chrome に入れた Sympl、Node.js 20 以上、git

## Sympl

Sympl は、YAML でノートを書く Chrome 拡張です。Chrome ウェブストアから入れます。Sympl だけでもノートは書けます（ノートはブラウザの中に保存されます）。このリポジトリは、ノートをファイルにして AI と共有したいときだけ使います。

## 1. Vault につなぐ

1. Chrome で `chrome://extensions` を開き、Sympl の「詳細」を押して ID（英小文字32文字）を控える
2. ターミナルで次を実行する

   ```bash
   git clone https://github.com/lactam6/sympl-host.git ~/sympl-host
   cd ~/sympl-host
   npm --prefix mcp install
   ./scripts/install-native-host.sh --extension-id <控えた ID>
   ```

3. `chrome://extensions` で Sympl をいったんオフにしてオンに戻す（または Chrome を再起動する）
4. Sympl を開き、左下の「保存済み」を押して、保存先がフォルダのパスになっていれば完了

ノートは `~/Documents/Sympl/` に保存されます。保存先は、Sympl の左下の「保存済み」を押して開く画面の「保存先を変更」から、iCloud Drive・ドキュメント・その他のフォルダに変えられます（入れるときに手順 2 の最後のコマンドへ `--vault "/保存したい/フォルダ"` を付けても決められます）。保存先を変えても、元のフォルダのファイルは残ります。AI の MCP サーバーも、次の操作から新しい保存先を使います。

フォルダが空なら、それまでブラウザの中に書いたノートが最初につないだときにフォルダへ移ります。フォルダに書けないとき（sympl-host が止まっている、同期フォルダが一時的に使えないなど）は、変更をブラウザの中に控え、つながりしだい自動で送ります。

以前の版の既定の保存先 `~/Documents/YAML Notes/` を使っている場合は、`~/Documents/Sympl/` がない限りそのまま使います。環境変数 `YAML_NOTES_VAULT` なども引き続き読みます（新しい名前は `SYMPL_VAULT`）。

clone したフォルダは消さないでください。Chrome はこのフォルダの中のプログラムを呼び出して Vault を読み書きします。更新するときは `git pull` と `npm --prefix mcp install` を実行します。

## 2. AI に MCP サーバーを登録する

`~/sympl-host` 以外に clone した場合は、パスを読み替えてください。

Claude Code:

```bash
claude mcp add sympl -- node ~/sympl-host/mcp/server.js
```

opencode（`opencode.json`）:

```json
{
  "mcp": {
    "sympl": {
      "type": "local",
      "command": ["node", "/Users/<あなた>/sympl-host/mcp/server.js"],
      "enabled": true
    }
  }
}
```

Claude Desktop（`claude_desktop_config.json`）:

```json
{
  "mcpServers": {
    "sympl": {
      "command": "node",
      "args": ["/Users/<あなた>/sympl-host/mcp/server.js"]
    }
  }
}
```

MCP サーバーは、手順 1 で決めた Vault を使います。

### AI ができること

| ツール | 内容 |
| --- | --- |
| `notes_list_documents` / `notes_get_document` / `notes_read_tab` / `notes_search` | 読む・探す |
| `notes_validate_yaml` | YAML として読めるか確かめる |
| `notes_create_document` / `notes_create_tab` / `notes_update_document` / `notes_move_tab` | 作る・並べ替える |
| `notes_edit_tab` | 部分的に書き換える（コメントや書式は保たれる） |
| `notes_put_image` / `notes_get_image` / `notes_list_images` | Vault の画像 |
| `notes_delete_document` / `notes_delete_tab` | `confirm: true` のときだけ Vault の `.trash` へ移す |

書き込みには、読んだときの `hash` が要ります。Sympl など別の場所で先に書き換えられていた場合は `CONFLICT` を返し、上書きしません。

## 3. スキル（任意）

`skills/` には、AI に YAML ノートの書き方と、資料（Google ドキュメント、docx、Markdown、PDF）の取り込み方を教えるスキルが入っています。

- Claude Code: `~/.claude/skills/` にフォルダごとコピーかリンク
- opencode: `~/.config/opencode/skills/` にフォルダごとコピーかリンク

## 解除する

```bash
./scripts/install-native-host.sh --uninstall
```

Vault のノートは消えません。

## 開発

```bash
npm --prefix mcp test
```

## ライセンス

MIT
