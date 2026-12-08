# sympl-host

[Sympl](#sympl) のノートを PC のフォルダ（Vault）に YAML ファイルとして保存し、Claude Code・Claude Desktop・opencode などの AI から MCP で読み書きできるようにします。

```
AI クライアント ──stdio MCP──> sympl-host serve ───────┐
                                                       ├─ Vault（YAML ファイル）
Sympl（Chrome） ──Native Messaging──> sympl-host native-host ─┘
```

- 使える OS: macOS・Linux（Windows でも setup は動くように作ってありますが、まだ試していません）

## Sympl

Sympl は、YAML でノートを書く Chrome 拡張です。Chrome ウェブストアから入れます。Sympl だけでもノートは書けます（ノートはブラウザの中に保存されます）。sympl-host は、ノートをファイルにして AI と共有したいときだけ使います。

## 入れる

ターミナルで次の 1 行を実行します（Node.js 20 以上が要ります）。

```bash
npx sympl-host setup
```

終わったら、Sympl の左の「設定」を開き、「AI と連携する」の「接続を確かめる」を押します。「つながりました」と出れば完了です。拡張機能を入れ直したり、Chrome を再起動したりする必要はありません。

setup は次のことをまとめて行います。

- 本体を `~/.sympl-host/` に置く（npx の一時フォルダは消えることがあるため）
- Chrome（入っていれば Chrome Beta・Chromium・Brave・Edge も）に、Sympl から呼べるように登録する
- 入っている AI に MCP サーバー `sympl` を登録する
  - Claude Code: `claude mcp add --scope user`（どのフォルダで開いても使えます）
  - Claude Desktop: `claude_desktop_config.json`（Claude Desktop を開き直すと使えます）
  - opencode: `~/.config/opencode/opencode.json`
- AI のスキル（ノートの書き方・資料の取り込み方）を入れるか尋ね、入れる場合は `~/.claude/skills/` と `~/.config/opencode/skills/` に置く

設定ファイルを書き換えるときは、元のファイルを `<ファイル名>.before-sympl-host` として残します。設定ファイルが JSON として読めない（コメントが入っているなど）ときは書き換えず、手で足す内容を表示します。

### Node.js を入れていない場合

[Releases](https://github.com/lactam6/sympl-host/releases) に、Node.js の要らない版があります。

| 使い方 | 入れ方 |
| --- | --- |
| macOS | `sympl-host-<版>.pkg` を開いて入れる。入れ終わると setup まで済んでいます（スキルは入れません。入れる場合は `sympl-host setup --skills`） |
| macOS（Homebrew） | `brew install lactam6/sympl/sympl-host` のあと `sympl-host setup` |
| Claude Desktop だけを使う | `sympl-host-<版>.mcpb` を開くと Claude Desktop に入ります。Claude Desktop が初めて起動したときに Chrome への登録も済ませます（macOS のみ） |
| Linux・Windows | `sympl-host-<版>-<OS>-<CPU>.tar.gz`（Windows は `.zip`）を展開し、`bin/sympl-host setup`（Windows は `bin\sympl-host.exe setup`）を実行する |

.pkg は署名していないため、macOS が「開発元を確認できない」と止めることがあります。その場合は Finder でファイルを右クリックし、「開く」を選びます。

### 手元で読み込んだ Sympl を使う場合

ストアから入れた Sympl は、何も指定しなくてもつながります。「パッケージ化されていない拡張機能を読み込む」で入れた Sympl は、setup が Chrome の設定から見つけて登録します。見つからないときは、Sympl の「AI と連携する」に出る 1 行（`--extension-id` 付き）をそのまま実行してください。

## 保存先

ノートは `~/Documents/Sympl/` に保存されます。保存先は、Sympl の左下の「保存済み」を押して開く画面の「保存先を変更」から、iCloud Drive・ドキュメント・その他のフォルダに変えられます（`npx sympl-host setup --vault "/保存したい/フォルダ"` でも決められます）。保存先を変えても、元のフォルダのファイルは残ります。AI の MCP サーバーも、次の操作から新しい保存先を使います。

フォルダが空なら、それまでブラウザの中に書いたノートが最初につないだときにフォルダへ移ります。フォルダに書けないとき（sympl-host が止まっている、同期フォルダが一時的に使えないなど）は、変更をブラウザの中に控え、つながりしだい自動で送ります。

以前の版の既定の保存先 `~/Documents/YAML Notes/` を使っている場合は、`~/Documents/Sympl/` がない限りそのまま使います。環境変数 `YAML_NOTES_VAULT` なども引き続き読みます（新しい名前は `SYMPL_VAULT`）。

## AI ができること

| ツール | 内容 |
| --- | --- |
| `notes_list_documents` / `notes_get_document` / `notes_read_tab` / `notes_search` | 読む・探す |
| `notes_validate_yaml` | YAML として読めるか確かめる |
| `notes_create_document` / `notes_create_tab` / `notes_update_document` / `notes_move_tab` | 作る・並べ替える |
| `notes_edit_tab` | 部分的に書き換える（コメントや書式は保たれる） |
| `notes_put_image` / `notes_get_image` / `notes_list_images` | Vault の画像 |
| `notes_delete_document` / `notes_delete_tab` | `confirm: true` のときだけ Vault の `.trash` へ移す |

書き込みには、読んだときの `hash` が要ります。Sympl など別の場所で先に書き換えられていた場合は `CONFLICT` を返し、上書きしません。

## 状態を見る・解除する

```bash
npx sympl-host status      # 保存先と、Chrome に登録した内容
npx sympl-host uninstall   # Chrome・AI・スキルの登録と ~/.sympl-host を消す
```

解除しても Vault のノートは消えません。AI の設定は、sympl-host が登録した `sympl` だけを消します。

## 以前の手順（git clone）で入れた場合

clone したフォルダのままでも動きます。`npx sympl-host setup` を実行すると、Chrome と AI の登録が `~/.sympl-host/` を使うものに置き換わります。そのあと clone したフォルダを消す場合は、Claude Code で以前 `claude mcp add sympl ...` を実行したフォルダで `claude mcp remove sympl` も実行してください（以前の手順はそのフォルダだけの登録だったため、残っているとそちらが使われます）。

## 開発

```bash
git clone https://github.com/lactam6/sympl-host.git
cd sympl-host
npm --prefix mcp install
npm --prefix mcp test
node mcp/cli.js setup        # clone したフォルダをそのまま使う
```

`./scripts/install-native-host.sh --extension-id <ID>` は、Chrome への登録だけを clone したフォルダに向けます（AI には登録しません）。

## ライセンス

MIT
