#!/bin/sh
# start-router.sh — 受け口（router）を前に出したまま動かす（discord-bot プラグイン同梱）
#   systemd のユーザーのサービス（scripts/discord-router.service）の ExecStart から呼ぶ。
#   手で試すときも、このスクリプトを直接動かせばよい（Ctrl+C で止まる）。
#
#   依存（channel/node_modules）を入れてから、channel/router.ts を exec で動かす。
#   exec にするのは、systemd の止める合図（SIGTERM）を router が直接受けて、ソケットを片付けてから終わるため。
#
#   環境変数は router.ts の先頭のコメントを参照（DISCORD_STATE_DIR / DISCORD_BOT_STATE_DIR / DISCORD_ROUTER_SOCK）
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
cd "${root}/channel"
bun install --no-summary
exec bun router.ts
