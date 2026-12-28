# 仕組み

この文書の図は、受け口（router）を使う形で描いています。紫の箱が router の仕事で、環境変数 `DISCORD_ROUTER_SOCK` なしで起動したとき（各セッションが自分で Discord につなぐ形）は、そのセッションの channel サーバーが同じ仕事をします。違いは各図の注記と、下の「受け口（router）」にあります。

## /clear の流れ

![/clear の流れ](diagrams/clear-flow.png)

- `/clear` はターン実行中でもキューされ、ターン終了直後に実行されます。プロセスと MCP 接続は残り、セッション ID だけ変わります
- 手動でターミナルから `/clear` した場合はマーカーが無いので通知しません。10 分より古いマーカーも無視します
- 送り先の特定は `CLAUDE_PID` → その TTY → 同じ TTY を持つ tmux ペイン、の順です。tmux の外では NG を返します

## Bot ステータス

![Bot ステータスのデータの流れ](diagrams/presence.png)

`channel/presence.ts` が、channel サーバーを起動した Claude Code 本体の PID を親プロセスをたどって特定し、その PID を `_claude_pid` に持つステータスラインのダンプを 20 秒ごとに読んでアクティビティを更新します（その PID のダンプが無ければ退席中のままです。PID を特定できなかったときだけ、生きているセッションの最新のダンプを使います）。ctx 80% 以上で取り込み中（赤）、対象が無ければ退席中（黄）です。 Bot が送れるアクティビティのフィールドは name / type / state / url だけです。`DISCORD_PRESENCE_MODE` で playing（既定）/ watching / listening / competing / custom を選べます（custom は吹き出し表示で狭い）。

### 作業中のセッションの数

`DISCORD_PRESENCE_AGENTS=on` のときは、更新のたびに `claude agents --json`（同じマシンの Claude Code のセッションの一覧）を動かし、`kind` が `background` で `state` が `working`（ターン実行中）か `blocked`（返事待ち）のものを数えて、1 行目の使用量の後ろに `作業 N` を足します。`done`・`failed`・`stopped` と、対話のセッション（`kind: "interactive"`）は数えません。

- `Bun.spawn` で非同期に動かします。同期で動かすと、更新のたびに Discord のイベント処理が 0.2〜0.3 秒止まるためです。数が取れてから描くので、1 回の更新でプレゼンスを送るのは 1 度だけです。前回の取得が終わっていなければ重ねて動かさず、前回の数のまま描きます
- 0 件のとき、`claude` が PATH に無い・終了コードが 0 でない・5 秒で終わらない・出力が配列でないときは何も足しません。失敗の理由は、変わったときだけ標準エラーに出します
- 環境変数は `startPresence()` で読むので、channel サーバーが起動時に読み込む置き場の `.env` に書いても効きます（ランチャーは `DISCORD_PRESENCE_*` を claude に渡さないため、`.env` に書くのが確実です）。Bot トークンは `claude agents` に渡しません
- 既定は off です。更新のたびにプロセスを 1 つ起こすコストを使わない人にかけないことと、数えるのがこの Bot と関係のない作業も含むマシン全体のセッションで、サーバーの全員に見えるステータスに出るためです。agent view は research preview なので、`claude agents --json` の出力の形が変わったら表示されなくなります（壊れはしません）
- メンバー一覧では、アクティビティが幅を超えると後ろが省略されます。5h・7d まで並ぶと `作業 N` が隠れることがあります（実機では `ctx 63% · 作業 2` は省略されずに見えました）。全文はプロフィールに出ます。見え方は `docs/preview/presence-preview.html` で確かめられます（Discord の見た目をまねた再現）

![Bot のステータスの見え方（再現）](img/presence-preview.png)

## Embed の返信

reply ツールは `text` に加えて `embeds`（Discord API の Embed オブジェクトの配列）を受け付けます。状態の一覧のように構造のある情報を、左の色の帯・題名・横に並ぶ項目の枠で出すためです。マークダウンの見出しより字の大きさがそろって読みやすくなります。`text` と一緒にも、`embeds` だけでも送れます。

```js
{
  "chat_id": "...",
  "text": "いまのセッションです",   // 省略可
  "embeds": [
    {
      "title": "Sessions",
      "color": "#5865F2",           // "#RRGGBB" か整数（0x5865F2 = 5793266）
      "fields": [
        { "name": "main", "value": "running · ctx 42%", "inline": true },
        { "name": "docs", "value": "idle · ctx 8%", "inline": true }
      ],
      "footer": { "text": "2 sessions" },
      "timestamp": "2026-11-19T12:00:00+09:00"
    }
  ]
}
```

- 扱うキーは `title`・`description`・`url`・`color`・`fields`（`name`・`value`・`inline`）・`footer`（`text`）・`timestamp` だけです。それ以外のキー（`image` や `author` など）はエラーにします。黙って捨てると、書いたのに表示されない理由が分からなくなるためです
- `channel/embeds.ts` が Discord の上限を送る前に確かめます。上限は 1 メッセージ 10 個、`title` 256 文字、`description` 4096 文字、`fields` 25 個、`fields` の `name` 256 文字・`value` 1024 文字、`footer.text` 2048 文字、そのメッセージの全 Embed の合計 6000 文字です。超えたら `embeds[0].fields[2].value is 1200 characters (max 1024)` のように、どこが駄目かを書いたエラーをツールの結果として返します。Discord と同じく、前後の空白は数えません
- 中身が空の Embed（`color` だけなど）や、`name`・`value` が空の field もエラーです
- 本文が 2000 文字を超えて分割されるときは、Embed は最後のメッセージに付けます。本文の途中に Embed が挟まらないようにするためです
- 見え方は `docs/preview/embed-preview.html` で手元で確かめられます。Discord の見た目を CSS でまねた再現なので、字形や余白は本物と少し違います

![Embed の見え方（再現）](img/embed-preview.png)

## スラッシュコマンド

![スラッシュコマンドの流れ](diagrams/slash-command.png)

channel サーバーは起動時に、Bot が参加している各サーバーへスラッシュコマンドを登録します（ギルドコマンドなので即時反映）。定義は `channel/commands.json`（同梱: `/ctx`、`/clear`、`/model`、`/effort`）と、`~/.claude/discord-bot/commands.json`（追加分）を合わせたものです。ワークスペース固有のコマンドは追加分のファイルに書きます。同名なら追加分が勝ちます。

```js
[
  {
    "name": "task",
    "description": "タスク台帳を操作する",
    "skill": "/task-memo",
    "options": [
      { "name": "text", "description": "操作と内容（例: 追加 明日〇〇する）", "required": true }
    ]
  }
]
```

コマンドを受けると、送信者が allowlist に居ることと送信先が受信設定済みのチャンネル（または DM）であることを確認し、 3 秒以内に「受け付けたよ」を本人にだけ見える形で返してから、`<skill> <引数...>` の 1 行を Claude に渡します（例: `/discord-bot:ctx`、`/task-memo 追加 明日〇〇する`）。Claude はそれをスキル呼び出しとして実行し、結果を通常のメッセージとしてチャンネルに投稿します。登録には Bot の招待時に `applications.commands` スコープが必要で、無い場合は起動ログに再認可用の URL が出ます。`DISCORD_SLASH_COMMANDS=off` で登録を止められます。

### サーバー側で処理するコマンド（action）

定義に `skill` ではなく `action` を書いたコマンドは、Claude に渡さず channel サーバー自身が処理します（`channel/session-control.ts`、`/voice` は `channel/voice-command.ts`、`embed-command` は `channel/embed-command.ts`）。Claude のターンを使わないので、 Claude が長い作業の途中でも即座に効きます。 `action` は `model`・`effort`・`restart`・`voice`・`embed-command` です。前の 4 つは同梱の `commands.json` にあり、追加分の `commands.json` からも同名で上書きできます。`embed-command` は追加分に自分で書きます（下の「コマンドの出力を Embed で返す」）。

```js
[
  {
    "name": "effort",
    "description": "Claude の思考の深さ（effort）を切り替える",
    "action": "effort",
    "options": [
      { "name": "level", "description": "low / medium / high / xhigh / max / auto", "required": true }
    ]
  }
]
```

### コマンドの出力を Embed で返す（embed-command）

`action: "embed-command"` のコマンドは、定義に書いたコマンドを channel サーバーが動かし、標準出力の JSON を Embed にして返事にします。Claude のターンを使わないので、Claude が長い作業の途中でもすぐ返ります。セッションの一覧のような、決まった手順で作れる情報の表示に向いています。定義は追加分の `~/.claude/discord-bot/commands.json` に書きます。

```js
[
  {
    "name": "sessions",
    "description": "tmux のセッションの一覧を表示する",
    "action": "embed-command",
    "command": ["uv", "run", "--script", "/abs/path/tmux_sessions.py"],
    "timeout_ms": 15000,   // 省略時 15000。1000〜600000 に丸める
    "ephemeral": false     // true で本人にだけ見せる。省略時 false（チャンネルの全員に見える）
  }
]
```

コマンドは標準出力に次の形の JSON を 1 つ書きます。`embeds` の中身は reply ツールの `embeds` と同じで、同じ検査をします。

```js
{
  "content": "いまのセッション",                 // 省略可。2000 文字まで
  "embeds": [{ "title": "tmux sessions", "fields": [] }]   // 必須。content があれば空の配列でもよい
}
```

例として、tmux のセッションの一覧を返すスクリプトです。

```python
#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# ///
import json
import subprocess

FMT = "#{session_name}\t#{session_windows}\t#{?session_attached,attached,detached}"
out = subprocess.run(["tmux", "list-sessions", "-F", FMT], capture_output=True, text=True, check=True).stdout

fields = []
for line in out.splitlines():
    name, windows, state = line.split("\t")
    fields.append({"name": name, "value": f"{windows} windows · {state}", "inline": True})

embed = {"title": "tmux sessions", "color": 0x5865F2, "fields": fields[:25]}
if not fields:
    embed["description"] = "セッションはありません"
print(json.dumps({"embeds": [embed]}, ensure_ascii=False))
```

- `command` はシェルを通さずに、引数の配列のまま実行します（`Bun.spawn`）。パイプやリダイレクトが要るときはスクリプトの中に書きます。作業ディレクトリは channel サーバーのものなので、パスは絶対パスで書きます。`command` が文字列の配列でない定義は登録せず、起動ログに理由を出します
- スラッシュコマンドの `options` はコマンドに渡しません（定義にあっても登録しません）。Discord から渡る値でコマンドの動きが変わらないようにするためです
- 環境変数は channel サーバーのものを引き継ぎます。Bot トークン（`DISCORD_BOT_TOKEN`）だけは渡しません
- 3 秒の応答期限に間に合わせるため、受けたらすぐ `deferReply` し、コマンドが終わったら `editReply` で Embed を出します
- 失敗したときは、本人にだけ見える形で短いエラーを返します。終了コードが 0 でないときは標準エラーの先頭 300 文字を添え、出力が JSON でない・形が違うときはどこが違うかを書きます。全文は channel サーバーの標準エラーに残します。全員に見える形の定義では、考え中の返事を消してから本人にだけ見える返事を送ります。消せなかったときは、全員に見える返事を「失敗した」とだけ書き換えます
- `timeout_ms` を過ぎたら、コマンドが起こした子プロセスごと止めます（新しいプロセスグループで起動し、グループに SIGKILL を送る）。裏で動き続けるプロセスを残すと、標準出力が閉じないので時間切れになります。標準出力は 1 MiB まで読み、超えたらその時点で同じようにグループごと止めます

### /model と /effort の流れ

![/model と /effort の流れ](diagrams/switch-flow.png)

`/clear` と同じ「claude の PID → その TTY → 同じ TTY を持つ tmux ペイン」でペインを特定し、そこへ `/model <alias>` や `/effort <level>` を打ち込みます。違うのは、送るのが Claude ではなく channel サーバーだという点です。図の 2〜5 が channel サーバーの内部処理、6〜7 が Claude 側の反映、8 が切り替わり検知です。

- 引数を検証します（図の 2）。model は `best` `fable` `opus` `sonnet` `haiku` `sonnet[1m]` `opus[1m]` `opusplan` か `claude-` で始まる完全なモデル ID、effort は `low` `medium` `high` `xhigh` `max` `auto` です。無効な値は何も送らず、依頼した本人にだけ見える形で理由と有効な一覧を返します
- ペインを特定できなければ（図の 3）、同じく本人にだけ見える形で NG を返します（tmux の外では送れません）
- ステータスラインのダンプから現在値を控えてから送信し（図の 3〜4）、「/model sonnet を送ったよ（今は Fable 5.1 / effort high）。次のメッセージから切り替わるよ」と返します（図の 5）。スラッシュコマンドはターン実行中でもキューされ、ターン終了直後に実行されます（図の 6）
- 送信後は 2 秒おきに最大 90 秒ダンプを読み直し（図の 8）、送信時刻より新しい更新で `model.id` / `model.display_name` / `effort.level` が変わったら「モデルを Sonnet 5 に切り替えたよ（effort high）」を依頼元のチャンネルへ投稿します。検知できないままタイムアウトしたときは何も投稿せず、標準エラーにログを残すだけです（検知できなくても切り替わりは効いています）

- `/model <alias>` の引数指定は「切り替えてデフォルトとして保存」する挙動（ピッカーの Enter 相当）です。セッション限定にする指定方法が無いため、ターミナルで新しく開くセッションのデフォルトモデルも変わります
- `effort` の `low`〜`xhigh` はモデルごとに保存され、`max` はセッション限り、`auto` は保存済みの設定をクリアします

### /restart の流れ

![/restart の流れ](diagrams/restart-flow.png)

Claude Code のバージョンを上げるには、常駐セッションを新しいバイナリで立ち上げ直す必要があります。ただし claude が終了するとその子プロセスである channel サーバーも一緒に死ぬので、終了待ちから起動し直しまでは外に出した補助スクリプトが担当します。図のレーンは、再起動前のセッション（1〜5）、claude の外で動く補助スクリプト（6〜8）、再起動後の新しいセッション（9〜10）です。

- channel サーバーはペインを特定し、`lsof -a -p <pid> -d cwd -Fn` で cwd を、ステータスラインのダンプから `session_id` を取ります（図の 2）
- 補助スクリプト `scripts/restart-helper.sh` を、`Bun.spawn` の `detached`（POSIX では `setsid` 相当）と `unref()` で親から切り離して起動します（図の 3）。引数は環境変数で渡し、標準出力・標準エラーは `~/.claude/discord-bot/restart.log` へ追記します
- 「再起動するね」を返してから 1 秒待って、ペインへ `/exit` を送ります（図の 4）。先に `/exit` を送ると、返事が Discord に届く前に claude ごと channel サーバーが落ちてしまうためです（claude と channel サーバーの終了が図の 5）
- 補助スクリプトは 1 秒おきに `kill -0` で claude の終了を待ちます（図の 6）。90 秒たっても終わらなければ `C-c` と `/exit` を送り直し、 180 秒で諦めて「claude が終了しないので再起動を中止したよ」を Discord REST で投稿して終わります
- claude が終わったら `claude update` を実行します（図の 7。180 秒で打ち切り。終了コードの意味が公開されていないので、失敗しても起動し直しへ進みます）。前後の `claude --version` を控えます
- `~/.claude/discord-bot/restart-done.json` に依頼元のチャンネル・前後のバージョン・引き継ぎの有無・依頼時刻を書き、元の cwd で `scripts/start-discord.sh` を実行します（図の 8）。tmux セッションを作るか新しいウィンドウにするかはランチャーが判断します（図の 9）
- 起動し直した channel サーバーが ready 時に `notifyRestartDone()` でマーカーを読んで消し（図の 10）、「再起動したよ（2.1.261 → 2.1.262）。ここからは新しいセッションで応対するね」を依頼元へ投稿します

- 既定では会話を引き継ぎません。`/restart resume:yes` のときだけ `--resume <session_id>` を付けて起動し直します
- ターミナルで `/exit` したときは補助スクリプトが動いていないので、そのまま終了してウィンドウが閉じます（今までどおり）
- 取り残し対策として、完了通知は 10 分より古いマーカーを無視します（消すだけで投稿しません）

## 音声の流れ

音声入力（聞き取りのみ、読み上げは未対応）の全体像。

![全体構成（受け口 router を使う形）](diagrams/architecture.png)
![全体構成（各セッションが直接つなぐ形）](diagrams/architecture-direct.png)
![音声機能の構成](diagrams/voice-architecture.png)
![音声のシーケンス](diagrams/voice-sequence.png)

### channel（Bun）と voice（Node）の分担

`@discordjs/voice` が Bun で動かないため、ボイスチャンネルへの入退室と音声受信は別プロセス `voice/`（Node）に切り出してある。voice プロセスは Gateway 接続を持たない（トークンも持たない）。channel サーバーが張っている Gateway 1 本を Unix ドメインソケット `~/.claude/discord-bot/voice.sock` 越しに借りる形にしてある。 channel 側の中継は `channel/voice-control.ts`、`/voice` コマンドの処理は `channel/voice-command.ts` が担う。

voice プロセスの起動は `/voice join` が呼ばれたときだけ行われる。channel サーバー起動時には何もしない。起動は `voice-control.ts` が `node voice/index.js` を detached で spawn し、標準出力・標準エラーは `~/.claude/discord-bot/voice.log` にリダイレクトする。

### ソケットのプロトコル

改行区切りの JSON を 1 行 1 メッセージとしてやりとりする。voice 側が listen し、channel 側が繋ぎに行く。

channel → voice

- `join` / `leave` / `status`（`requestId` 付き。応答はこれで突き合わせる）
- `gateway`（Bot 自身の `VOICE_STATE_UPDATE` と `VOICE_SERVER_UPDATE` をそのまま中継）

voice → channel

- `sendPayload`（op 4。channel が該当ギルドの shard へ送る）
- `joined` / `left` / `status` / `error`（要求への応答）
- `transcript`（発話の文字起こし。要求に紐づかない）
- `superseded`（新しい channel サーバーに接続が置き換わったことの通知）

voice は最後に繋いだクライアントを正として扱い、新しいクライアントが繋いだら古いソケットに `superseded` を送ってから `end()` する（`/restart` で新旧 channel が重なる期間の混線防止。受け取った側は次の `join()` まで自動再接続しない）。

### Gateway 中継

`/voice join` を受けると、channel は voice へ `join` を送る。voice は `@discordjs/voice` の adapterCreator から受け取った op 4（Voice State Update）を `sendPayload` として channel へ返し、 channel は該当ギルドの shard へ実際に送信する。Discord から返ってくる `VOICE_STATE_UPDATE` と `VOICE_SERVER_UPDATE` は channel の `client.on('raw', ...)` で受け（Bot 自身のものだけを選別する）、 `gateway` メッセージとして voice へ中継する。voice はこの 2 つを adapter に渡し、Ready に到達すると `joined` を channel へ返す。

### VAD の終端 2 系統

発話区間の検出（`voice/receiver.js`）は、話者ごとに `EndBehaviorType.Manual` で購読を開き、閉じるタイミングを 2 系統で判定する。

- `silence-vad` — データは届き続けているが、Silero VAD が `silenceMs`（既定 700ms）分ずっと「発話でない」と判定し続けた場合。購読は閉じない（データがまだ来る可能性があるため、バッファと VAD の内部状態だけリセットして同じ購読のまま次の発話を受け続ける）
- `silence-nodata` — 相手のクライアントが送信そのものを止め、データが `silenceMs` の間 1 バイトも届かない場合（壁時計ベースの watchdog タイマーで検出する）。この場合だけ購読を閉じてよい

Discord の `speaking` の `end` イベントは使わない。日本語の間投詞程度の間（0.5 秒前後）で on/off が揺れることがあるため、Manual 購読はその間も開いたままにしておく。

### whisper-server の起動管理

文字起こしはローカルの whisper.cpp（`whisper-server` 常駐 + 発話ごとに `POST /inference`）。 `voice/transcriber.js` が voice プロセス起動時と各 `join` のたびに疎通確認（`GET /health`）し、応答が無ければ `spawn` で起動する。既に動いていたものは「自分のものではない」扱いにして、 voice プロセス終了時にも止めない。落ちたら 1 回だけ再起動を試み、それでも駄目なら `down` のまま次の `join` を待つ。実測の所要時間は発話の長さ（1.6 / 7 / 12 秒）に関わらず約 2.5 秒（whisper が 30 秒枠で処理するため）。

### 返事の行き先

文字起こし結果（`transcript`）は voice から channel へソケットで送られ、channel は `notifications/claude/channel` として Claude へ渡す（`meta.via: 'voice'`）。Claude が reply ツールを呼ぶと、返事は Bot が入室中のボイスチャンネルに付属するテキストチャットへ通常のメッセージとして投稿される。文字起こしの対象は `access.allowFrom` に載っているユーザーだけで、対象外のユーザーの発話は channel 側で捨てられる。

文字起こしが完成すると、Claude への通知と同時に `🎤 <表示名>: <文字起こし>` の形でその場のボイスチャンネルのテキストチャットにも投稿される。何を聞き取ったかをその場で確認できるようにするためで、 `access.json` の `voiceEcho: false` で無効化できる。

### /voice コマンド

`/voice join`・`/voice leave`・`/voice status` は action 方式（下の「サーバー側で処理するコマンド（action）」の一覧に `voice` が加わる。Claude のターンを使わず channel サーバー自身が処理する）。

- `/voice join` — 呼び出し元が今いるボイスチャンネルへ入室する。voice プロセスが未起動なら起動する
- `/voice leave` — 退室する
- `/voice status` — 入室状態と whisper の状態（`ready` / `starting` / `down`）を確認する

いずれも `deferReply` → `editReply` で本人にだけ返す（voice プロセスとの往復に最大 30 秒かかるため）。

## 受け口（router）

既定では、各セッションの channel サーバーが自分で Discord の gateway にログインします。受け口（router）を使うと、gateway の接続を router の 1 本にまとめ、各セッションの channel サーバーはローカルの Unix ソケットで router につなぎます。スレッドごとに担当のセッションを付ける（#113）ための土台です。今の段階でつなぐのは常駐の 1 本だけで、Discord から見た動きは今までと同じです。

```
Discord ══ gateway（1 本） ══ router（systemd のユーザーのサービス。channel/router.ts）
                               │ ~/.claude/discord-bot/router.sock（改行区切りの JSON）
                               └── 常駐の claude の channel サーバー（client、名前 default）
```

channel サーバーは、環境変数 `DISCORD_ROUTER_SOCK`（ソケットのパス）があるときだけ client として動き、ログインしません。無ければ今までどおり自分でログインします。この切り替えは起動したときの環境変数だけで決まり、置き場の `.env` に書いても効きません。router を止めて、環境変数なしで常駐を起動し直せば、いつでも今の形に戻せます。

### どちらで何を動かすか

| 受け持ち | 置き場所 | 理由 |
| --- | --- | --- |
| gateway の接続、受信の絞り込み（access.json）、ペアリング | router | 接続を 1 本にするため |
| reply・fetch_messages・react・edit_message・download_attachment | router | client からソケットで送り、router が実行して結果を返す。添付のダウンロード先（置き場の `inbox/`）は同じマシンなのでそのまま読める |
| 許可の確認（DM のボタン、`yes xxxxx` の返事） | router | 答えは、確認を出した client にだけ返す（request_id で覚える） |
| スラッシュコマンドの登録と受け付け、Bot のステータス | router | `/ctx` のようなスキルの呼び出しは client に渡す。ステータスは常駐の client が名乗った claude の PID のダンプで描く（つながっていなければ「Claude セッションなし」） |
| `/model`・`/effort`・`/restart` | client | ペインは claude の PID からしか引けないので、router が client に回し、client が今までと同じ `session-control.ts` で打ち込む。結果は 2.5 秒まで待って Discord に返す |
| `/restart` の完了の知らせ | client | 起動し直した client が router に初めてつながったところで、reply と同じ道で投稿する |
| ボイス（`/voice`、voice.sock の中継） | router | gateway のボイスのイベントを使うため。voice プロセスは router が起こす。常駐の `/restart` ではボイスチャンネルから外れなくなり、そのあいだの文字起こしは預かって新しいセッションに渡す。router を起こし直すと外れる |
| embed-command | router | 決まったコマンドを動かすだけなので。作業ディレクトリと環境変数は router のもの（下の「動かし方」の PATH） |
| server-admin（MCP） | 各セッション（今のまま） | gateway を持たず、REST を直接呼ぶだけなので router と関係しない |

### 振り分けと預かり

- client は最初に名前（`DISCORD_ROUTER_CLIENT`、既定 `default`）を名乗ります。同じ名前の client が新しくつないだら、router は古い方に `superseded` を送って切ります。`/restart` で新旧のセッションが重なったときや、うっかり 2 本立てたときに返事が二重にならないようにするためで、切られた側はつなぎ直しません
- `--channels`（または `--dangerously-load-development-channels`）でこのプラグインを渡されていない claude の channel サーバーは、`DISCORD_ROUTER_SOCK` があっても router につなぎません。チャンネルのセッションの Bash から `claude agents` などを動かすと、環境変数を受け継いだ channel サーバーが起き、同じ名前で入れ替わってしまうためです。見分けには親の claude の起動の引数を使い、調べられないときはつなぎます。macOS では引数の区切りが分からないので、プロンプトの文に `--channels plugin:discord-bot` と書いてあると、付けて起動したものとみなします。つながないときは、ツールの呼び出しに理由を書いたエラーを返します
- 行き先は、スレッドとセッションの対応表 `~/.claude/discord-bot/threads.json`（`{"threads": {"<スレッドの ID>": {"client": "<名前>"}}}`）で決めます。表に無いもの、表の client がつながっていないものは `default` に渡します。今の段階では表は空（ファイルが無くてよい）で、すべて `default` に渡ります
- `default` がつながっていないあいだに届いたメッセージ・スラッシュコマンド・文字起こしは、100 件まで預かり、つながったら順に渡します。超えたら古いものから捨てます。預かりはメモリだけなので、router を止めると消えます
- client は、Claude Code との初期化（MCP の `initialized`）が済んでから router につなぎます。済む前に預かりを渡すと取りこぼされるおそれがあるためです
- client は、router につなげないとき・切れたときは 0.5 秒から 10 秒まで間隔を延ばしながらつなぎ直します。自分でログインし直すことはしません（router が戻ったときに接続が 2 本になり、返事が二重になるため）。つながっていないあいだのツールの呼び出しは、つながるまで 15 秒待ってから送り、それでも駄目ならエラーを返します
- 許可の確認は、出した client の名前と channel サーバーの PID で覚え、答えはその client にだけ返します。同じ名前でも、確認を出したあとで別のセッションに入れ替わっていたら（`/restart` など）届けません
- router が起動し直すと、答えの出ていない許可の確認の届け先を忘れます。届け先の分からないボタンを押すと「届けられなかった」と本人にだけ返るので、ターミナルで答えてください

ソケットのメッセージ（`channel/router-protocol.ts`）:

- client → router: `hello`（名前・約束事の版・PID・claude の PID）、`tool`（ツールの呼び出し）、`permissionRequest`、`sessionControlResult`
- router → client: `welcome`、`channel`（Claude へ渡すもの）、`permission`（許可の答え）、`sessionControl`（`/model` などの依頼）、`toolResult`、`superseded`

ソケットは持ち主だけが読み書きできるようにします（0600）。つなげる人は Bot として Discord に書き込めるためです。

router は、まず自分だけの名前（`router.sock.<PID>-<乱数>`）で待ち受け、そのソケットを `router.sock` にハードリンクで付けます。名前がすでにあるとリンクは失敗するので、同時に起動しても名前を取れるのは 1 つだけです。前の router が落ちて残したソケットは、つないでみて誰も待ち受けていなければ消してから取ります。起動したあとも 2 秒ごとに `router.sock` が自分のソケットを指しているかを確かめ、消されたり別の router に取られたりしていたら止まります（終了コード 1）。client がつなげない router が Discord につながり続けないようにするためです。

### 動かし方

router は channel サーバーとは別のプロセスで、systemd のユーザーのサービスとして動かします。雛形は `scripts/discord-router.service`、起動スクリプトは `scripts/start-router.sh`（依存を入れて `channel/router.ts` を動かす）です。

1. このリポジトリを、版で変わらない場所に clone しておきます（main）。プラグインの導入先（`~/.claude/plugins/cache/.../<版>/`）は版が変わるたびに場所が変わるので、router には使いません。プラグインを更新したら、clone も同じ版に `git pull` してから router を起こし直します（`systemctl --user restart discord-router`）。router と client の約束事の版が食い違うと、両方のログに出ます
2. 雛形の `<このリポジトリのフォルダ>` を clone の絶対パスに書き換えて置き、PATH を写したファイルを作ります。systemd のユーザーのサービスは PATH が最小限なので、bun と、router が動かすもの（Bot のステータスの `claude agents`、voice の `node`、embed-command に書いたコマンド）が見つかるようにするためです

   ```sh
   mkdir -p ~/.config/systemd/user ~/.config/discord-bot
   sed "s#<このリポジトリのフォルダ>#/path/to/claude-code-discord-bot#" scripts/discord-router.service \
     > ~/.config/systemd/user/discord-router.service
   printf 'PATH=%s\n' "$PATH" > ~/.config/discord-bot/router.env
   systemctl --user daemon-reload
   ```

   置き場を既定から変えている（`DISCORD_STATE_DIR`、`DISCORD_BOT_STATE_DIR`、`DISCORD_BOT_STATUSLINE_DIR`）なら、同じ値を `router.env` にも書きます。router とセッションで置き場が違うと、受信の絞り込みやペアリングが食い違います。`DISCORD_SLASH_COMMANDS` と `DISCORD_PRESENCE_MODE` も、今までどおり `.env` ではなくこちらに書きます

3. 起こし直しの決まり: `Restart=on-failure` で、間隔は 10 秒から 5 分まで延ばし（`RestartSteps`、systemd 254 から）、1 時間に 20 回を超えたら止めたままにします（`StartLimitBurst`）。起動のたびに Discord の IDENTIFY（24 時間で 1000 回まで。使い切るとトークンが無効にされる）を使うので、起こし直しが続いても使い切らないようにするためです。トークンが無い・別の router がすでに動いている、のような設定の誤りは終了コード 2 で終わり、起こし直しません（`RestartPreventExitStatus=2`）。router はソケットで待ち受けてから gateway にログインするので、2 本目の router は IDENTIFY を使わずに止まります。ソケットの名前を失って止まったとき（終了コード 1）は起こし直され、別の router が動いていれば、そこで終了コード 2 で止まります
4. ログは `journalctl --user -u discord-router -f` で見ます。ログインしていないあいだも動かすなら `loginctl enable-linger "$USER"` を一度実行します

### 切り替えの手順

router と、自分でログインする常駐を同時に動かすと、同じメッセージに二重に返事をします。また router は常駐がつながるまでメッセージを預かるので、常駐を止めずに router を先に起こすと、そのあいだのメッセージを古い常駐と新しい常駐の両方が受けます。常駐を止めてから router を起こしてください。

1. 上の「動かし方」の 1・2 を済ませます（まだ start しない）
2. 常駐の claude を終えます（ターミナルで `/exit`）。会話を引き継ぐなら、先にセッション ID を控えます
3. router を起こし、`gateway connected` が出るのを確かめます

   ```sh
   systemctl --user start discord-router
   journalctl --user -u discord-router -n 20
   ```

4. 環境変数を付けて常駐を起こします。`start-discord.sh` は `DISCORD_ROUTER_SOCK` を claude に引き継ぐので、`/restart` で起動し直したあとも client のままです

   ```sh
   DISCORD_ROUTER_SOCK="$HOME/.claude/discord-bot/router.sock" scripts/start-discord.sh --resume <session-id>
   ```

   router のログに `default がつながった`、常駐の channel サーバーのログに `受け口（router）につながった` が出ます。常駐を自動で起こし直す仕組み（見張りのスクリプトなど）を使っているなら、そこにも `DISCORD_ROUTER_SOCK` を足します
5. Discord で、メッセージへの返事、`/ctx`、`/model`、Bot のステータスを確かめます。よければ `systemctl --user enable discord-router` で、ログインしたときに起動するようにします

### 戻し方

1. 常駐の claude を終えます（ターミナルで `/exit`）。`/restart` は使いません。今の環境変数を引き継いで client のまま起動し直すためです
2. router を止め、自動の起動も外します

   ```sh
   systemctl --user disable --now discord-router
   ```

3. 環境変数なしで常駐を起こします（シェルに `DISCORD_ROUTER_SOCK` を export しているなら、先に `unset DISCORD_ROUTER_SOCK`。tmux サーバーの環境に残った値は、`start-discord.sh` が外してから起動します）

   ```sh
   scripts/start-discord.sh --resume <session-id>
   ```

router を止めたあと、client の常駐は自分でログインしないので Discord が黙ります。router を止めたら、必ず 3 で常駐を起動し直してください。

## サーバー管理 MCP

`mcp/server-admin/` は Python（FastMCP + httpx）の MCP サーバーで、Discord REST API v10 を直接呼びます。ツールは list_channels / create_channel / create_category / edit_channel / delete_channel / create_forum_thread / list_threads / close_thread / reopen_thread の 9 つです。 Claude から見たツール名は `mcp__plugin_discord-bot_server-admin__<tool>` になります。 `create_channel` の直後には `hooks/remind-channel-access.py` が「access.json に受信設定を入れる」ことを促す注意書きを注入します。 `requireMention` が `true` のままだとメンション無しの投稿が届かない、という公式プラグインの落とし穴を塞ぐためです。受信設定そのものは `/discord-bot:setup-channel` が `skills/setup-channel/scripts/register_channel.py` で入れます。書き換えるのは新しいチャンネルの `groups` のエントリだけです。自動で直すのは、`guilds`（ギルド単位の既定）が無く、トップレベルの `allowFrom` に 1 人以上いる構成だけで、`create_channel` が自動で書くエントリ（`requireMention: true` とトップレベル `allowFrom` の写し）の `requireMention` を false にします。`guilds` がある構成、トップレベルの `allowFrom` が空の構成、エントリが自動の形でない場合は、何も書かずに止まり、Claude がユーザーと access.json を見て手で決めます。channel サーバーは `groups` を `guilds` より優先し、`allowFrom` が空のエントリでは送り主を確かめないので、構成によって正しい直し方が変わるためです。書き込む直前に access.json を読み直し、途中で変わっていたら何も書かずに止めます。作成時の `allowFrom` の写しがあとの変更に追従しないことなど、受信設定のエントリの設計の見直しは #98 で扱います。

## 制約と注意

- Discord セッションは tmux の中で動かす前提です。tmux の外やリモート（SDK）セッションでは `/clear` `/model` `/effort` `/restart` を送れず、その旨を Discord に返します
- `--channels` 付きの claude を 2 つ立てると Discord に二重返信します。ランチャーは検出して止めますが、手で起動するときは注意してください
- Bot のステータスをプログラムから読み取るには Developer Portal で Presence Intent を有効にする必要があります（設定するだけなら不要）。`scripts/discord_presence_check.py` は確認用です
- `/compact` は対象外です。同じ仕組みで送れますが、要約中に Discord 側が無音になるので用意していません
- 音声入力は聞き取りのみで、読み上げ（音声合成）には対応していません。返事は常にテキストです
- `/restart` すると voice プロセスと Gateway の接続が切れ、ボイスチャンネルから外れます（Discord は Gateway セッションが切れると Bot を通話から外すため）。自動再入室はしないので、`/restart` のあとは `/voice join` を打ち直してください。受け口（router）を使っているときは、常駐の `/restart` では外れず、router を起こし直したときに外れます
- 1 発話あたり約 2.5 秒の遅延があります（whisper-server が発話を受け取ってから文字になるまで）。喋り終えてから 2〜3 秒後に文字になる感覚です
- Discord の音声受信（`@discordjs/voice` でのボイスチャンネル参加・受信）は公式にサポートされた領域ではありません。Discord 側の仕様変更で壊れる可能性があります
- 入室が間欠的に `Ready` に到達しないことがあります。`voice.json` の `voice.readyTimeoutS`（既定 8 秒）で 1 回だけ自動的に接続をやり直しますが（合計最大 16 秒。#73）、それでも失敗したらもう一度 `/voice join` を打ってください

## channel プラグインの承認リスト

Claude Code は `--channels` に渡された channel プラグインを承認リスト（Anthropic 側の設定 `tengu_harbor_ledger`、 `{plugin, marketplace}` の配列）と突き合わせ、載っていなければ「not on the approved channels allowlist」として通知を捨てます。公式の `discord@claude-plugins-official` は載っていますが、フォークしたこのプラグインは載っていません。

回避策は 2 つあります。

- 管理者設定 `allowedChannelPlugins` に同じ形式で書く（README のセットアップ 4）。管理者設定が承認リストの代わりになります
- `--dangerously-load-development-channels plugin:discord-bot@ryuki-plugins` を付けて起動する。起動時に「WARNING: Loading development channels」の確認が出て、承認すると読み込まれます。ただし 2026-09-03 の検証ではこの環境（Claude Max、macOS、tmux）で確認ダイアログが出ずフラグが無視されました。同じ症状が anthropics/claude-code#82939 で報告されています。 `--channels` と両方に同じプラグインを渡すと `--channels` 側で判定されて弾かれるので、付けるなら開発フラグだけにします
