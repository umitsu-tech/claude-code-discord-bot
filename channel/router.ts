#!/usr/bin/env bun
/**
 * router.ts — 受け口（router）の入口。Discord の gateway の接続を 1 本だけ持ち、各セッションの channel サーバー
 * （client。DISCORD_ROUTER_SOCK を付けて起動したもの）に Unix ソケットで振り分ける。
 * systemd のユーザーのサービスとして、channel サーバーとは別のプロセスで動かす（scripts/start-router.sh）。
 *
 * gateway.ts（Discord の側）と router-hub.ts（ソケットと振り分け）をつなぐだけ。受信の絞り込み、ツールの中身、
 * 許可のボタン、スラッシュコマンド、Bot のステータス、ボイスの中継は、今までの channel サーバーと同じ gateway.ts が受け持つ。
 *
 * 終了コード: 2 は設定の誤り（トークンが無い、別の router が動いている、ソケットを作れない）。
 * systemd の RestartPreventExitStatus=2 で、起こし直しを繰り返さないようにする
 *
 * 環境変数
 *   DISCORD_STATE_DIR      .env（トークン）と access.json の置き場（既定 ~/.claude/channels/discord）
 *   DISCORD_BOT_STATE_DIR  router.sock・threads.json・voice.sock などの置き場（既定 ~/.claude/discord-bot）
 *   DISCORD_ROUTER_SOCK    待ち受けるソケット（既定 <DISCORD_BOT_STATE_DIR>/router.sock）
 */
import { homedir } from 'os'
import { join } from 'path'
import { ENV_FILE, initAccess, loadEnvFile } from './access'
import { callTool, destroyGateway, sendPermissionRequest, startGateway } from './gateway'
import { RouterBusyError, RouterHub } from './router-hub'
import { routerSockPath } from './router-protocol'

const EXIT_CONFIG = 2

function log(msg: string): void {
  process.stderr.write(`discord router: ${msg}\n`)
}

// 置き場の場所は .env を読む前に決める（client の側も .env を読む前の環境変数で決めるので、食い違わないように）
const stateDir = process.env.DISCORD_BOT_STATE_DIR ?? join(homedir(), '.claude', 'discord-bot')
const sockPath = routerSockPath()

loadEnvFile()

const TOKEN = process.env.DISCORD_BOT_TOKEN
if (!TOKEN) {
  log(`DISCORD_BOT_TOKEN required (set in ${ENV_FILE})`)
  process.exit(EXIT_CONFIG)
}

initAccess()

process.on('unhandledRejection', err => {
  log(`unhandled rejection: ${err}`)
})
process.on('uncaughtException', err => {
  log(`uncaught exception: ${err}`)
})

const hub = new RouterHub({
  sockPath,
  threadsFile: join(stateDir, 'threads.json'),
  callTool,
  onPermissionRequest: params => sendPermissionRequest(params),
  // ソケットの名前を消された・取られたら、client がつなげない router が Discord につながり続けないよう止める。
  // 終了コード 1 なので systemd が起こし直し、別の router が動いていれば、そこで終了コード 2 で止まる
  onLost: () => shutdown('ソケットを失った', 1),
})

// gateway にログインする前に待ち受けを始める。別の router が動いていたら、IDENTIFY を使わずに止まる
try {
  await hub.start()
} catch (e) {
  log(e instanceof RouterBusyError ? `${e.message}。起動をやめる` : `ソケットで待ち受けられない: ${e}`)
  process.exit(EXIT_CONFIG)
}

let shuttingDown = false
function shutdown(reason: string, code = 0): void {
  if (shuttingDown) return
  shuttingDown = true
  log(`${reason}ので止める`)
  setTimeout(() => process.exit(code), 3000)
  void Promise.allSettled([hub.stop(), destroyGateway()]).finally(() => process.exit(code))
}
process.on('SIGTERM', () => shutdown('SIGTERM を受けた'))
process.on('SIGINT', () => shutdown('SIGINT を受けた'))

startGateway(TOKEN, {
  deliver: async params => hub.deliver(params),
  permissionVerdict: (requestId, behavior) => hub.permissionVerdict(requestId, behavior),
  sessionControl: req => hub.sessionControl(req),
  claudePid: () => hub.claudePid(),
})
