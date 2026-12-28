/**
 * router-link.ts — channel サーバーを client として動かすときの、受け口（router）とのつながり。
 * server.ts が DISCORD_ROUTER_SOCK のあるときだけ使う。Discord にはログインせず、ツールの呼び出しも
 * 許可の確認も router に送り、router から届いたものを Claude へ渡す。
 *
 * - つなげないとき・切れたときは、0.5 秒から 10 秒まで間隔を延ばしながらつなぎ直す。
 *   自分で gateway にログインし直すことはしない（router が戻ったときに接続が 2 本になり、返事が二重になるため）
 * - superseded を受けたら（同じ名前の新しいセッションが router につないだ）、つなぎ直さない
 * - つながっていないあいだのツールの呼び出しは、つながるまで少し待ってから送る。待っても駄目ならエラーを返す
 */
import { createConnection, type Socket } from 'node:net'
import type { ChannelParams, PermissionBehavior, PermissionRequestParams, ToolArgs, ToolResult } from './mcp'
import type { ControlResult, SessionControlRequest } from './session-control'
import { ROUTER_PROTO, lineReader, writeMessage } from './router-protocol'

const RECONNECT_MIN_MS = 500
const RECONNECT_MAX_MS = 10_000
/** ツールの結果を待つ時間。reply で大きな添付を送るときに足りるだけ長くする */
const TOOL_TIMEOUT_MS = 180_000
/** つながっていないときに、ツールの呼び出しをつながるまで待つ時間 */
const CONNECT_WAIT_MS = 15_000
/** つながっていないあいだに預かる許可の確認の数 */
const MAX_PERMISSION_QUEUE = 20

export type LinkOptions = {
  sockPath: string
  /** router に名乗る名前。対応表に無いものを受けるのは既定の default */
  name: string
  /** この channel サーバーを動かしている Claude Code の PID（router が Bot のステータスに使う） */
  claudePid: number | null
  onChannel(params: ChannelParams): void
  onPermission(requestId: string, behavior: PermissionBehavior): void
  onSessionControl(req: SessionControlRequest): Promise<ControlResult>
  /** welcome を受けるたびに呼ぶ。first は起動してから初めてつながったとき */
  onWelcome?(first: boolean): void
  log?(msg: string): void
  reconnectMinMs?: number
  reconnectMaxMs?: number
  toolTimeoutMs?: number
  connectWaitMs?: number
}

type PendingTool = { name: string; resolve: (r: ToolResult) => void; timer: ReturnType<typeof setTimeout> }

export function toolError(name: string, msg: string): ToolResult {
  return { content: [{ type: 'text', text: `${name} failed: ${msg}` }], isError: true }
}

export class RouterLink {
  private sock: Socket | null = null
  /** welcome を受けて、送ってよい状態か */
  private ready = false
  private welcomedOnce = false
  private stopped = false
  private superseded = false
  /** つなげない状態が続いているか（同じ失敗をログに出し続けないため） */
  private failing = false
  private backoffMs: number
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private readonly tools = new Map<string, PendingTool>()
  private waiters: (() => void)[] = []
  private permissionQueue: PermissionRequestParams[] = []
  private seq = 0
  private readonly log: (msg: string) => void

  constructor(private readonly opts: LinkOptions) {
    this.backoffMs = opts.reconnectMinMs ?? RECONNECT_MIN_MS
    this.log = opts.log ?? (msg => process.stderr.write(`discord channel: router-link: ${msg}\n`))
  }

  start(): void {
    this.connect()
  }

  stop(): void {
    this.stopped = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.sock?.destroy()
    this.failTools('止めた')
    this.wakeWaiters()
  }

  isConnected(): boolean {
    return this.ready
  }

  isSuperseded(): boolean {
    return this.superseded
  }

  /** ツールを router で動かして結果を返す。失敗も ToolResult（isError: true）で返す */
  async callTool(name: string, args: ToolArgs): Promise<ToolResult> {
    if (!this.ready) await this.waitReady(this.opts.connectWaitMs ?? CONNECT_WAIT_MS)
    const sock = this.sock
    if (!this.ready || !sock) {
      return toolError(
        name,
        this.superseded
          ? '同じ名前の新しいセッションが受け口（router）につないだので、このセッションは切り離されている'
          : `受け口（router）につながっていない（${this.opts.sockPath}）`,
      )
    }
    const id = `${Date.now()}-${++this.seq}`
    const timeoutMs = this.opts.toolTimeoutMs ?? TOOL_TIMEOUT_MS
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.tools.delete(id)
        resolve(toolError(name, `受け口（router）から ${timeoutMs / 1000} 秒以内に結果が来なかった`))
      }, timeoutMs)
      this.tools.set(id, { name, resolve, timer })
      if (!writeMessage(sock, { t: 'tool', id, name, args })) {
        clearTimeout(timer)
        this.tools.delete(id)
        resolve(toolError(name, '受け口（router）との接続が切れていて送れなかった'))
      }
    })
  }

  /** 許可の確認を router に送る。つながっていなければ、つながったときに送る */
  sendPermissionRequest(params: PermissionRequestParams): void {
    if (this.ready && this.sock && writeMessage(this.sock, { t: 'permissionRequest', params })) return
    this.permissionQueue.push(params)
    if (this.permissionQueue.length > MAX_PERMISSION_QUEUE) this.permissionQueue.shift()
  }

  private connect(): void {
    if (this.stopped || this.superseded || this.sock) return
    const s = createConnection(this.opts.sockPath)
    this.sock = s
    s.once('connect', () => {
      writeMessage(s, { t: 'hello', name: this.opts.name, proto: ROUTER_PROTO, pid: process.pid, claudePid: this.opts.claudePid })
    })
    s.on(
      'data',
      lineReader({
        onMessage: m => this.onMessage(s, m),
        onBadLine: line => this.log(`読めない行を捨てた: ${line.slice(0, 200)}`),
        onOverflow: () => {
          this.log('router から長すぎる行が来たので切った')
          s.destroy()
        },
      }),
    )
    s.on('error', err => {
      if (this.failing || this.ready) return
      this.failing = true
      const code = (err as NodeJS.ErrnoException).code ?? err.message
      this.log(`受け口（router）につなげない（${code}）。つながるまで繰り返す`)
    })
    s.on('close', () => this.onClose(s))
  }

  private onClose(s: Socket): void {
    if (this.sock !== s) return
    this.sock = null
    if (this.ready) {
      this.log('受け口（router）との接続が切れた')
      this.failing = true
    }
    this.ready = false
    this.failTools('受け口（router）との接続が切れた（結果は分からない）')
    if (this.stopped || this.superseded) {
      this.wakeWaiters()
      return
    }
    const wait = this.backoffMs
    this.backoffMs = Math.min(this.backoffMs * 2, this.opts.reconnectMaxMs ?? RECONNECT_MAX_MS)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, wait)
  }

  private onMessage(s: Socket, m: Record<string, unknown>): void {
    switch (m.t) {
      case 'welcome': {
        this.ready = true
        this.failing = false
        this.backoffMs = this.opts.reconnectMinMs ?? RECONNECT_MIN_MS
        if (m.proto !== ROUTER_PROTO) {
          this.log(`約束事の版が違う（router ${String(m.proto)}、client ${ROUTER_PROTO}）。プラグインと router の版をそろえてね`)
        }
        this.log(`受け口（router）につながった（${this.opts.name}）`)
        for (const params of this.permissionQueue.splice(0)) writeMessage(s, { t: 'permissionRequest', params })
        this.wakeWaiters()
        const first = !this.welcomedOnce
        this.welcomedOnce = true
        this.opts.onWelcome?.(first)
        return
      }
      case 'channel':
        this.opts.onChannel(m.params as ChannelParams)
        return
      case 'permission':
        this.opts.onPermission(String(m.requestId), m.behavior === 'allow' ? 'allow' : 'deny')
        return
      case 'sessionControl': {
        const id = String(m.id ?? '')
        void (async () => {
          let r: ControlResult
          try {
            r = await this.opts.onSessionControl(m.req as SessionControlRequest)
          } catch (e) {
            r = { ok: false, message: `セッションの操作に失敗したよ（${e instanceof Error ? e.message : String(e)}）。` }
          }
          writeMessage(s, { t: 'sessionControlResult', id, ok: r.ok, message: r.message })
        })()
        return
      }
      case 'toolResult': {
        const pending = this.tools.get(String(m.id ?? ''))
        if (!pending) return
        this.tools.delete(String(m.id))
        clearTimeout(pending.timer)
        pending.resolve(m.result as ToolResult)
        return
      }
      case 'superseded':
        this.superseded = true
        this.ready = false
        this.log('同じ名前の新しいセッションが受け口（router）につないだので、こちらはつなぎ直さない')
        return
      default:
        this.log(`知らない種類のメッセージ ${String(m.t)} を捨てた`)
    }
  }

  private waitReady(ms: number): Promise<void> {
    if (this.ready || this.stopped || this.superseded) return Promise.resolve()
    return new Promise(resolve => {
      const done = (): void => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter(w => w !== done)
        resolve()
      }, ms)
      this.waiters.push(done)
    })
  }

  private wakeWaiters(): void {
    for (const w of this.waiters.splice(0)) w()
  }

  private failTools(reason: string): void {
    for (const [id, pending] of this.tools) {
      this.tools.delete(id)
      clearTimeout(pending.timer)
      pending.resolve(toolError(pending.name, reason))
    }
  }
}
