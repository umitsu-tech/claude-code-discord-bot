# Claude Code 用 Discord Bot プラグイン（discord-bot）

*A Claude Code plugin that turns a Discord bot into a remote front-end for a Claude Code session: check context usage and clear the session from Discord, show usage in the bot's status, manage server channels, and run skills via slash commands. Forked from the official Discord channel plugin. Documentation is in Japanese.*

開発者が運用している Discord サーバー管理 Bot「kuroko-chan」の中身です。Claude Code のプラグインとして動きます。Discord 社および Anthropic 社とは無関係の、非公式なコミュニティ製プラグインです。

Claude Code の channel 機能（`claude --channels ...`）で Discord のメッセージを会話に流し込むとき、公式の Discord プラグインが担当するのはメッセージの送受信だけです。このプラグインは公式プラグインの channel サーバーをフォークして土台にし、その上にセッション管理（`/ctx` `/clear` `/restart` `/model` `/effort`）、サーバー管理、Bot ステータス表示、音声入力を載せたものです。作った経緯と考え方は [docs/background.md](docs/background.md) にあります。

![全体構成](docs/diagrams/architecture.png)

図は受け口（router）を使う形です。環境変数 `DISCORD_ROUTER_SOCK` なしで起動して、各セッションが自分で Discord につなぐ形は [architecture-direct.png](docs/diagrams/architecture-direct.png) にあります。違いは [docs/how-it-works.md](docs/how-it-works.md) の「受け口（router）」で説明しています。

## 機能

| 機能 | Discord での操作 |
| --- | --- |
| メッセージの送受信 | 公式プラグインからフォークした channel サーバー（`channel/`）。アクセス管理は `/discord-bot:access` |
| コンテキストの表示とクリア | `/ctx` で ctx / 5h / 7d の使用率、`/clear` でセッションをクリア |
| 再起動とモデル切り替え | `/restart`（`claude update` を挟む）、`/model alias:sonnet`、`/effort level:low` |
| Bot ステータスに使用量を表示 | アクティビティを `ctx 53% · 5h 46% · 7d 17%` に常時更新（ctx 80% 以上で赤）。`DISCORD_PRESENCE_AGENTS=on` で作業中のバックグラウンドのセッションの数（`作業 2`）も出せる |
| サーバー管理 | チャンネル・カテゴリ・フォーラムスレッドの作成・編集・削除・一覧（`server-admin` MCP、9 ツール）。`/discord-bot:setup-channel` で作成から受信テストまで |
| スラッシュコマンドの追加 | `~/.claude/discord-bot/commands.json` に書けば任意のスキルを引数付きで呼べる。決まったコマンドの出力を Claude を通さずに Embed で返すこともできる（`embed-command`） |
| Embed の返信 | Claude が状態の一覧などを Embed（色の帯・題名・横に並ぶ項目）で返せる。上限は送る前に検査する |
| 音声入力（聞き取りのみ） | `/voice join`・`leave`・`status`。発話を whisper.cpp でローカル文字起こしし、テキストチャットに返す |

使い方の詳細と返事の例は [docs/usage.md](docs/usage.md) にあります。

## セットアップ

必要なものは tmux、uv、bun と Discord の Bot です。Bot は Message Content Intent を有効にし、`bot` と `applications.commands` の2 つのスコープでサーバーに招待してください（Bot の作り方は `channel/UPSTREAM-README.md` の Quick Setup 1〜3 と同じです）。動作確認は macOS で行っています。

1. プラグインを入れる。公式の Discord プラグインを使っていた場合は無効にしてください（同じトークンで Gateway 接続が 2 本になり、返信が二重になります）

   ```sh
   claude plugin marketplace add umitsu-tech/claude-plugins
   cd <Discord セッションに使うプロジェクト>
   claude plugin install discord-bot@ryuki-plugins --scope project
   ```

2. Bot トークンを保存する。公式プラグインで設定済みならそのまま使えます

   ```
   /discord-bot:configure <トークン>
   ```

3. ステータスラインの JSON を保存する。`settings.json` の `statusLine.command` をラッパー経由にします

   ```json
   { "statusLine": { "type": "command", "command": "uv run ~/path/to/claude-code-discord-bot/scripts/statusline_dump.py -- <元のコマンド>" } }
   ```

4. channel プラグインとして承認する。Claude Code は公式以外の channel プラグインからの通知を既定で捨てるため、管理者設定 `/Library/Application Support/ClaudeCode/managed-settings.json`（macOS、要 sudo）に次を書きます

   ```json
   { "allowedChannelPlugins": [ { "plugin": "discord-bot", "marketplace": "ryuki-plugins" }, { "plugin": "discord", "marketplace": "claude-plugins-official" } ] }
   ```

   承認しない場合は `DISCORD_BOT_CHANNEL_MODE=official` で起動すると公式プラグインが送受信を担当します（スラッシュコマンドは使えません）。

5. 起動する。tmux セッション `discord` の中で claude が動きます。初回は DM に届くペアリングコードを `/discord-bot:access pair <コード>` で承認してください

   ```sh
   ~/path/to/claude-code-discord-bot/scripts/start-discord.sh                       # 新規
   ~/path/to/claude-code-discord-bot/scripts/start-discord.sh --resume <session-id> # 会話を引き継ぐ
   ```

   起動画面に「messages from plugin:discord-bot@ryuki-plugins inject directly in this session」と出て、「not on the approved channels allowlist」の行が無ければ届く状態です。

6. 音声入力を使う場合（任意）。Node.js 22.12 以上と whisper.cpp が必要です。`scripts/setup-voice.sh` が導入とモデルのダウンロードを一度に行います。ボイスチャンネル側の準備は [docs/usage.md](docs/usage.md) の /voice の節を見てください

## 複数インスタンスで動かす

別の Bot トークンと別のサーバーで、もう 1 本の Discord セッションを同じマシンで並行して動かせます。プラグイン本体は共用で、置き場を環境変数で分けるだけです。起動側のプロジェクトに、次の環境変数を設定してから `start-discord.sh` を呼ぶラッパーを置いてください。tmux で起動するコマンドは呼び出し元のシェルの環境変数を引き継がないため、`start-discord.sh` がこれらを claude の起動コマンドに付けて渡します。`DISCORD_STATE_DIR` を指定したときは環境変数の `DISCORD_BOT_TOKEN` を使わず、その置き場の `.env` のトークンだけを使います。

| 環境変数 | 既定値 | 分けるもの |
| --- | --- | --- |
| `DISCORD_STATE_DIR` | `~/.claude/channels/discord` | Bot トークン（`.env`）と許可リスト（`access.json`） |
| `DISCORD_BOT_STATE_DIR` | `~/.claude/discord-bot` | `/clear` `/restart` のマーカー、voice のソケット・ログ・`voice.json` |
| `DISCORD_TMUX_SESSION` | `discord` | tmux セッション名。claude にも渡され、`/restart` が同じセッションへ起動し直すのに使います |
| `DISCORD_GUILD_ID` | （自動検出） | server-admin MCP が操作するサーバー。`.env` に書いても読まれます |

2 本目の `DISCORD_STATE_DIR` には `.env`（`DISCORD_BOT_TOKEN=` と `DISCORD_GUILD_ID=`）を自分で作ってください。`/discord-bot:configure` と `/discord-bot:access` はこの環境変数が設定されたセッションではそのディレクトリを読み書きします。音声入力を両方で使う場合は、2 本目の `voice.json` で `whisper.port` を別の番号にしてください（モデルの置き場は共用できます）。

2 本目の起動側フォルダは、一度そのフォルダで `claude` を対話で起動し、フォルダを信頼するか聞くダイアログに答えておいてください。信頼していないフォルダでは Claude Code がフックとステータスラインの実行をスキップするため、`/clear` の完了通知が出ず、Bot のステータス表示も更新されません（`claude --debug` のログに `workspace trust not accepted` と出ます）。ダイアログが出ない場合は、公式ドキュメントにあるとおり `~/.claude.json` の `projects["<フォルダのパス>"].hasTrustDialogAccepted` を `true` にしてください。

1 つの Bot を複数のサーバーに招待する構成は勧めません。server-admin MCP は `DISCORD_GUILD_ID` が無いと参加サーバーを自動検出しますが、複数に参加していると起動を止めるためです。サーバーごとに Bot を分けてください。

## 受け口（router）で動かす

Discord の gateway の接続を 1 つの受け口（router）に持たせ、各セッションの channel サーバーはローカルの Unix ソケットで router につなぐ形でも動かせます（スレッドごとに担当のセッションを付けるための土台で、今は常駐の 1 本だけをつなぎます）。router は systemd のユーザーのサービスとして動かし、セッションは環境変数 `DISCORD_ROUTER_SOCK` を付けて起動します。環境変数を付けなければ、今までどおり各セッションが自分でログインします。雛形・切り替えの手順・戻し方は [docs/how-it-works.md](docs/how-it-works.md) の「受け口（router）」にあります。

## コマンドを動かすスラッシュコマンド（embed-command）の注意

`action: "embed-command"` のスラッシュコマンドは、channel サーバー（受け口の router を使うときは router）を動かしているユーザーの権限で、手元のコマンドを実行します。書き方は [docs/how-it-works.md](docs/how-it-works.md) の「コマンドの出力を Embed で返す（embed-command）」にあります。

- 動かすコマンドは、手元の `~/.claude/discord-bot/commands.json` にしか書けません。Discord から選べるのは定義済みのコマンド名だけで、コマンドや引数を Discord から渡すことはできません（スラッシュコマンドの `options` もコマンドには渡しません）
- 打てるのは、ほかのスラッシュコマンドと同じく `access.json` の `allowFrom` に載っている利用者だけです。打てる場所も、受信設定のあるチャンネルか DM に限ります
- コマンドはシェルを通さずに引数の配列のまま実行します。環境変数は channel サーバー（router を使うときは router）のものを引き継ぎますが、Bot トークン（`DISCORD_BOT_TOKEN`）は渡しません
- 出力はそのまま Discord に出ます。既定ではチャンネルの全員に見えるので、秘密の情報を出すコマンドは登録しないでください

## ドキュメント

| ファイル | 区分 | 内容 |
| --- | --- | --- |
| [docs/usage.md](docs/usage.md) | 説明 | Discord での使い方と返事の例 |
| [docs/how-it-works.md](docs/how-it-works.md) | 説明 | /clear・/model・/restart・音声の流れ、受け口（router）、サーバー管理 MCP、制約 |
| [docs/background.md](docs/background.md) | 説明 | 背景と考え方、関連記事 |
| [docs/development.md](docs/development.md) | 手順 | 更新のしかた、ディレクトリ構成、voice の導入・動作確認 |
| [docs/verify/voice.md](docs/verify/voice.md) | 手順 | 音声機能の通し検証手順 |
| [docs/verify/0.7.1.md](docs/verify/0.7.1.md) | 手順 | /model・/effort・/restart の実機確認手順 |
| [docs/changelog.md](docs/changelog.md) | 記録 | 版ごとの変更履歴 |
| [docs/archive/migration-plan.md](docs/archive/migration-plan.md) | 記録 | 2026-09-03 の移植手順書 |

## ライセンス

MIT License です。ただし `channel/` は公式 Discord プラグイン（`anthropics/claude-plugins-official`、Apache-2.0）のフォークなので、そのディレクトリは Apache-2.0 のままです（`channel/LICENSE`）。改変した内容は `channel/server.ts` の先頭に書いてあります。
