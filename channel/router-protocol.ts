/**
 * router-protocol.ts — 受け口（router）と各セッションの channel サーバー（client）のあいだの約束事。
 *
 * Unix ドメインソケット（既定 <DISCORD_BOT_STATE_DIR>/router.sock）で、改行区切りの JSON を 1 行 1 メッセージで
 * やりとりする（voice.sock と同じ作り）。router が listen し、client がつなぎに行く。
 * client は最初に hello で名前を名乗る。同じ名前の client が新しくつないだら、router は古い方に superseded を
 * 送って切る（/restart で新旧のセッションが重なったときや、二重に立てたときに、返事が二重にならないように）。
 *
 * client → router
 *   hello                 { name, proto, pid, claudePid }  名乗る。router は welcome で返す
 *   tool                  { id, name, args }               ツールの呼び出し。router が実行して toolResult で返す
 *   permissionRequest     { params }                       Claude Code からの許可の確認。router が DM のボタンを出す
 *   sessionControlResult  { id, ok, message }              sessionControl の結果
 * router → client
 *   welcome               { proto }
 *   channel               { params }                       Claude へ渡すもの（notifications/claude/channel の params）
 *   permission            { requestId, behavior }          許可の確認への答え。確認を出した client にだけ送る
 *   sessionControl        { id, req }                      /model・/effort・/restart。client が自分の claude のペインに打ち込む
 *   toolResult            { id, result }
 *   superseded            {}                               同じ名前の新しい client に置き換わった。client はつなぎ直さない
 */
import type { Socket } from 'node:net'
import { StringDecoder } from 'node:string_decoder'
import { homedir } from 'os'
import { join } from 'path'
import type { ChannelParams, PermissionBehavior, PermissionRequestParams, ToolArgs, ToolResult } from './mcp'
import type { ControlResult, SessionControlRequest } from './session-control'

/** 約束事の版。変えたら上げる（食い違っても動かし続け、ログに出すだけ） */
export const ROUTER_PROTO = 1
/** 対応表に無いものを受ける client（常駐）の名前 */
export const DEFAULT_CLIENT = 'default'
/** client の名前に使える文字。ログやファイル名に出しても困らないものだけ */
export const CLIENT_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/
/** 1 行の上限（文字数）。これを超える行が来たら、その接続を切る */
export const MAX_LINE_CHARS = 8 * 1024 * 1024

export type ClientMessage =
  | { t: 'hello'; name: string; proto: number; pid: number; claudePid: number | null }
  | { t: 'tool'; id: string; name: string; args: ToolArgs }
  | { t: 'permissionRequest'; params: PermissionRequestParams }
  | ({ t: 'sessionControlResult'; id: string } & ControlResult)

export type RouterMessage =
  | { t: 'welcome'; proto: number }
  | { t: 'channel'; params: ChannelParams }
  | { t: 'permission'; requestId: string; behavior: PermissionBehavior }
  | { t: 'sessionControl'; id: string; req: SessionControlRequest }
  | { t: 'toolResult'; id: string; result: ToolResult }
  | { t: 'superseded' }

/** router.sock の既定の場所。DISCORD_ROUTER_SOCK があればそちら */
export function routerSockPath(): string {
  const stateDir = process.env.DISCORD_BOT_STATE_DIR ?? join(homedir(), '.claude', 'discord-bot')
  return process.env.DISCORD_ROUTER_SOCK || join(stateDir, 'router.sock')
}

/** 1 行を書く。ソケットが閉じていれば何もせず false */
export function writeMessage(sock: Socket, msg: ClientMessage | RouterMessage): boolean {
  if (sock.destroyed || !sock.writable) return false
  sock.write(JSON.stringify(msg) + '\n')
  return true
}

/**
 * ソケットから届いたバイト列を行に区切り、JSON として読んで onMessage に渡す。
 * 読めない行は onBadLine に渡して捨てる。行が MAX_LINE_CHARS を超えたら onOverflow を呼ぶ（呼び出し側が接続を切る）
 */
export function lineReader(handlers: {
  onMessage(msg: Record<string, unknown>): void
  onBadLine(line: string): void
  onOverflow(): void
}): (chunk: Buffer) => void {
  let buf = ''
  // 日本語や絵文字の途中で塊（chunk）が切れても化けないよう、文字の途中のバイトは次の塊まで持ち越す
  const decoder = new StringDecoder('utf8')
  return chunk => {
    buf += decoder.write(chunk)
    let idx: number
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (!line.trim()) continue
      let msg: unknown
      try {
        msg = JSON.parse(line)
      } catch {
        handlers.onBadLine(line)
        continue
      }
      if (typeof msg === 'object' && msg !== null && typeof (msg as { t?: unknown }).t === 'string') {
        handlers.onMessage(msg as Record<string, unknown>)
      } else {
        handlers.onBadLine(line)
      }
    }
    if (buf.length > MAX_LINE_CHARS) {
      buf = ''
      handlers.onOverflow()
    }
  }
}
