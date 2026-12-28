# 変更履歴

版ごとの変更点をまとめる。1 件 1〜2 行、Issue と PR の番号つき。詳しい経緯は [archive/migration-plan.md](archive/migration-plan.md) を参照。

## v0.13.1（2026-12-29）

- #118 `--channels` の無い claude の channel サーバーが、受け口（router）につながないようにした。チャンネルのセッションの Bash からプラグインが有効なフォルダで `claude agents` などを動かすと、環境変数を受け継いで同じ名前でつなぎ、動いているセッションが切り離されていた。親の claude の起動の引数で見分け、調べられないときは今までどおりつなぐ

## v0.13.0（2026-12-08）

- #113 受け口（router）を追加（段階 2。つなぐのは常駐の 1 本だけで、Discord から見た動きは今までと同じ）。`channel/router.ts` が gateway の接続を 1 本だけ持ち、`DISCORD_ROUTER_SOCK` を付けて起動した channel サーバーは自分でログインせず、Unix ソケット（`router.sock`、改行区切りの JSON）で router につなぐ。ツール・受信の絞り込み・許可のボタン・スラッシュコマンド・Bot のステータス・ボイスは router、`/model`・`/effort`・`/restart` は client が受け持つ。行き先はスレッドの対応表（`threads.json`、今は空）で決め、無いものは常駐（`default`）へ。常駐がつながっていないあいだは 100 件まで預かる。許可の答えは確認を出した client にだけ返す（同じ名前でも別のセッションに入れ替わっていたら返さない）。同じ名前の client が新しくつないだら古い方を `superseded` で切る。systemd のユニットの雛形（`scripts/discord-router.service`）と起動スクリプト（`scripts/start-router.sh`）、切り替えと戻し方の手順を追加。router はソケットを自分だけの名前で待ち受けてからハードリンクで `router.sock` に付け（同時に起動しても取れるのは 1 つ）、名前を消されたり取られたりしたら止まる。`start-discord.sh` は tmux サーバーの環境に残った `DISCORD_ROUTER_*` を外してから起動する。環境変数が無ければ今までどおり。server-admin は今のまま各セッションで動かす

## v0.12.1（2026-12-08）

- #113 受け口（router）の準備として、`channel/server.ts` を `gateway.ts`（Discord の側）・`mcp.ts`（MCP の側）・`access.ts`（.env と access.json）に分けた。動きは変えていない。`session-control.ts` は Discord の Client の代わりに投稿の関数を受け取る形にした

## v0.12.0（2026-12-07）

- #110 server-admin の `edit_channel` に `category_id` を追加し、チャンネルのカテゴリ（親）を移せるようにした。空文字ならカテゴリから外し、省略したときは変えない。権限をカテゴリに合わせる指定（`lock_permissions`）は Modify Channel に無いので出していない

## v0.11.0（2026-11-19）

- #105 Bot のステータスに、同じマシンで作業中のバックグラウンドのセッションの数（`作業 N`）を出せるようにした。`DISCORD_PRESENCE_AGENTS=on` のとき、更新のたびに `claude agents --json` を非同期で動かし、`kind: background` で `state` が `working` か `blocked` のものを数える。0 件や取得の失敗では何も足さない。既定は off。設定は `.env` に書いても効く

## v0.10.0（2026-11-19）

- #103 reply ツールに `embeds` を追加。`text` なし・`embeds` だけでも送れる。Discord の Embed の上限を送る前に `channel/embeds.ts` で確かめ、どこが駄目かを書いたエラーにする。action `embed-command` を追加。追加分の `commands.json` に書いたコマンドをシェルを通さずに動かし、標準出力の JSON（`{ content?, embeds }`）を Embed で返す。Claude のターンを使わない。時間切れはプロセスグループごと止め、Bot トークンは渡さない。`channel/` に bun test のテストを追加

## v0.9.2（2026-09-25）

- #96 同梱スキルを Claude Opus 5.5 向けに書き直し。clear・ctx・setup-channel の本文から強調と重複を外し、`description` は何をしていつ使うかだけにして呼び出しの言い回しを `when_to_use` へ移した（ctx は `effort: low`）。access・configure は説明文と強調だけを手直し。`clear_session.sh` を POSIX sh にし（値のない `--chat-id` で止まらなくなる不具合も修正）、setup-channel の受信設定を `register_channel.py` に出した。自動で直すのは `guilds` が無くトップレベルの `allowFrom` がある構成だけで、`create_channel` が書くエントリの `requireMention` を false にする。それ以外の構成では何も書かずに止め、手で決める。書き込む直前に access.json を読み直し、途中で変わっていたら書かずに止める

## v0.9.1（2026-09-19）

- #93 複数インスタンスで `/restart` が起動し直しに失敗する問題を修正。`pickSession` が別インスタンスのダンプに落ちないようにし（PID が分かるときはその PID のダンプだけ）、cwd は `lsof` を優先し、`start-discord.sh` が `DISCORD_TMUX_SESSION` も claude に渡す。README に起動側フォルダの信頼が必要なことを追記

## v0.9.0（2026-09-19）

- #91 ギルド単位の既定受信設定 `guilds` を追加。個別登録（`groups`）の無いチャンネルでもギルドの既定（メンション必須など）に従って受信・返信・スラッシュコマンドを受け付ける。`/discord-bot:access guild add / rm` を追加

## v0.8.1〜v0.8.3（2026-09-19）

- #89 環境変数の `DISCORD_BOT_TOKEN` が置き場の `.env` より優先され、別インスタンスが既存 Bot のトークンで接続する問題を修正。`restart-helper.sh` がトークンを unset してからランチャーを呼び、`start-discord.sh` は `DISCORD_STATE_DIR` 指定時に `env -u DISCORD_BOT_TOKEN` を付ける
- #87 `start-discord.sh` が `DISCORD_STATE_DIR` などを claude に引き継がない（tmux サーバーの環境が使われる）問題を修正。起動コマンドの頭に付けて渡す
- #85 複数インスタンス運用に対応。`start-discord.sh` の二重起動判定を対象 tmux セッション内に限定し、`/discord-bot:configure` `/discord-bot:access` が `DISCORD_STATE_DIR` を読むようにし、README に「複数インスタンスで動かす」を追加

## v0.8.0（2026-09-14）

- ボイスチャンネル対応（発話の文字起こしのみ、読み上げは未対応）。親 issue #61、子issue #62〜#67 （voice プロセスの骨格 PR #69、Silero VAD PR #71、whisper-server 連携 PR #72、channel サーバー側の中継 PR #68、 `/voice` join・leave・status PR #70、ドキュメント・検証手順 PR #77）
- #73 入室が間欠的に Ready に到達しない症状への自動リトライ（PR #75）
- #74 文字起こしを VC のテキストチャットへ自動投稿（PR #76）

## v0.7.2〜v0.7.4（2026-09-07・2026-09-14）

- #57 配布元をマーケットプレイス `claude-plugins` へ移行（PR #58）
- #59 GitHub ユーザー名の参照を更新（PR #60）

## v0.7.1（2026-09-05）

- #47 Discord から `/model` `/effort` を切り替え（PR #50）
- #46 Discord から常駐セッションを再起動 `/restart`（PR #51）

## v0.6.3〜v0.6.7（issue の外で実施、2026-09-03）

- 判断: 開発フラグの不具合は anthropics/claude-code#82939 で既報のため、こちらからは報告しない（2026-09-03）
- docs/diagrams/ に構成図・処理フロー図を追加（Mermaid → draw.io へ置き換え）、README の文章と表を整理

## v0.1.0〜v0.6.8（2026-09-02〜04、公開）

- issue #1〜#9 をすべてクローズしてプラグインへ集約（PR #10〜#45）
  - #1 サーバー管理 MCP の取り込み、#4 ギルド ID 自動判定、#3 setup-channel とフックの移植、
    #5 公式 Discord プラグインのフォーク（channel/、Apache-2.0）とプレゼンス統合、
    #6 スラッシュコマンド `/ctx` `/clear`、#7 ワークスペース用コマンド化、#8 公開準備、#9 ダンプ掃除

## 構成図の整理（version 変更なし、2026-09-15）

- #78 voice.sock を垂直 1 本・音声の線を折れ 1 回に（PR #79）
- #80 全部の矢印を箱の辺に垂直に出入りさせる（PR #81）
