/**
 * router-hub.ts — 受け口（router）の、ソケットと振り分けの部分。Discord には触らない
 * （Discord の側は gateway.ts。router.ts が両方をつなぐ）。
 *
 * - 各セッションの channel サーバー（client）を Unix ソケットで受け、名前（hello の name）で覚える。
 *   同じ名前の client が新しくつないだら、古い方に superseded を送って切る
 * - Discord から届いたものは、スレッドとセッションの対応表（threads.json）で行き先を決める。
 *   表に無いもの、表の client がつながっていないものは既定の client（常駐）へ渡す
 * - 既定の client がつながっていないあいだに届いたものは、上限つきで預かり、つながったら順に渡す
 * - ツールの呼び出しは、作る側が渡す callTool（gateway.ts の中身）で実行して結果を返す
 * - 許可の確認は、確認を出した client を request_id で覚え、答えはその client にだけ返す
 * - /model・/effort・/restart は、行き先の client に回して結果を待つ（Discord の 3 秒の応答期限に収める）
 *
 * threads.json の形（段階 2 では空か、無くてよい）:
 *   { "threads": { "<スレッドのチャンネル ID>": { "client": "<client の名前>" } } }
 */
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync } from 'fs'
import { dirname } from 'path'
import type { ChannelParams, PermissionBehavior, PermissionRequestParams, ToolArgs, ToolResult } from './mcp'
import type { ControlResult, SessionControlRequest } from './session-control'
import {
  CLIENT_NAME_RE,
  DEFAULT_CLIENT,
  ROUTER_PROTO,
  lineReader,
  writeMessage,
} from './router-protocol'

/** 既定の client がつながっていないあいだに預かる件数の上限。超えたら古いものから捨てる */
const DEFAULT_MAX_BUFFER = 100
/** つないでから hello が来るまで待つ時間 */
const HELLO_TIMEOUT_MS = 10_000
/** /model・/effort・/restart の結果を待つ時間。Discord の 3 秒の応答期限に収める */
const SESSION_CONTROL_TIMEOUT_MS = 2_500
/** 覚えておく許可の確認の数。答えがターミナルで出たものは消えないので、古いものから捨てる */
const MAX_PERMISSION_OWNERS = 500
/** 起動のロックをほかの router が持っているときに待つ時間 */
const START_LOCK_WAIT_MS = 5_000
/** これより古いロックは、持ち主が起動の途中で落ちた残りとみなす（起動の手順は数ミリ秒で終わる） */
const START_LOCK_STALE_MS = 30_000

export type ThreadTable = Record<string, { client: string }>

/** threads.json を読む。無い・読めない・形が違うときは空の表（読めない理由は onError に渡す） */
export function readThreadTable(file: string, onError?: (msg: string) => void): ThreadTable {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') onError?.(`${file} を読めない: ${e}`)
    return {}
  }
  const threads = (parsed as { threads?: unknown } | null)?.threads
  if (typeof threads !== 'object' || threads === null || Array.isArray(threads)) {
    onError?.(`${file} に threads のオブジェクトが無い`)
    return {}
  }
  const out: ThreadTable = {}
  for (const [id, v] of Object.entries(threads)) {
    const client = (v as { client?: unknown } | null)?.client
    if (typeof client === 'string' && CLIENT_NAME_RE.test(client)) out[id] = { client }
  }
  return out
}

/** 行き先の client の名前。表にあってつながっていればその client、それ以外は既定の client */
export function pickClient(chatId: string | undefined, table: ThreadTable, isConnected: (name: string) => boolean): string {
  const assigned = chatId ? table[chatId]?.client : undefined
  if (assigned && isConnected(assigned)) return assigned
  return DEFAULT_CLIENT
}

export type HubOptions = {
  sockPath: string
  threadsFile: string
  /** ツールの中身（gateway.ts の callTool）。失敗も ToolResult で返す */
  callTool(name: string, args: ToolArgs): Promise<ToolResult>
  /** client から許可の確認が届いたとき（gateway.ts の sendPermissionRequest） */
  onPermissionRequest(params: PermissionRequestParams, owner: string): void
  maxBuffer?: number
  helloTimeoutMs?: number
  sessionControlTimeoutMs?: number
  log?(msg: string): void
}

type Conn = { sock: Socket; name: string | null; claudePid: number | null; helloTimer: ReturnType<typeof setTimeout> | null }
type PendingControl = { resolve: (r: ControlResult) => void; timer: ReturnType<typeof setTimeout>; conn: Conn }

/** 別の router がすでに同じソケットで動いている */
export class RouterBusyError extends Error {}

export class RouterHub {
  private server: Server | null = null
  private readonly clients = new Map<string, Conn>()
  /** 名乗る前のものも含めた、いまの接続すべて（止めるときに閉じる） */
  private readonly conns = new Set<Conn>()
  private buffer: ChannelParams[] = []
  private readonly permissionOwners = new Map<string, string>()
  private readonly controls = new Map<string, PendingControl>()
  private seq = 0
  private lastTableError = ''
  private readonly log: (msg: string) => void

  constructor(private readonly opts: HubOptions) {
    this.log = opts.log ?? (msg => process.stderr.write(`discord router: ${msg}\n`))
  }

  /** ソケットで待ち受ける。別の router が動いていれば RouterBusyError を投げる（gateway にログインする前に呼ぶ） */
  async start(): Promise<void> {
    const path = this.opts.sockPath
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const server = createServer(sock => this.onConnection(sock))
    // 「残ったソケットか確かめて消す → 待ち受ける」を、同時に起動したほかの router と重ならないようにする。
    // 重なると、相手が待ち受けたばかりのソケットを消してしまい、router が 2 つ Discord にログインしうる
    await withStartLock(`${path}.lock`, async () => {
      await clearStaleSocket(path)
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(path, () => {
          server.off('error', reject)
          resolve()
        })
      })
      // ソケットにつなげる人は Discord に書き込める。持ち主だけにする
      chmodSync(path, 0o600)
    })
    server.on('error', e => this.log(`ソケットのエラー: ${e}`))
    this.server = server
    this.log(`${path} で待ち受けを始めた`)
  }

  async stop(): Promise<void> {
    for (const conn of this.conns) conn.sock.end()
    const server = this.server
    this.server = null
    if (server) await new Promise<void>(resolve => server.close(() => resolve()))
    try {
      if (lstatSync(this.opts.sockPath).isSocket()) unlinkSync(this.opts.sockPath)
    } catch {}
  }

  /** つながっている client の名前 */
  connectedClients(): string[] {
    return [...this.clients.keys()]
  }

  /** 既定の client が動かしている Claude Code の PID（Bot のステータスに使う）。つながっていなければ null */
  claudePid(): number | null {
    return this.clients.get(DEFAULT_CLIENT)?.claudePid ?? null
  }

  /** 預かっている件数 */
  bufferedCount(): number {
    return this.buffer.length
  }

  /** Discord から届いたものを、行き先の client へ渡す。どこにも渡せなければ預かる */
  deliver(params: ChannelParams): void {
    const target = pickClient(params.meta?.chat_id, this.readTable(), name => this.clients.has(name))
    if (this.send(target, { t: 'channel', params })) return
    if (target !== DEFAULT_CLIENT && this.send(DEFAULT_CLIENT, { t: 'channel', params })) return
    this.buffer.push(params)
    const max = this.opts.maxBuffer ?? DEFAULT_MAX_BUFFER
    if (this.buffer.length > max) {
      this.buffer.shift()
      this.log(`預かりが ${max} 件を超えたので、いちばん古いものを捨てた`)
    }
    this.log(`${DEFAULT_CLIENT} がつながっていないので預かった（${this.buffer.length} 件）`)
  }

  /** 許可の確認への答えを、確認を出した client にだけ返す。届け先が無ければ false */
  permissionVerdict(requestId: string, behavior: PermissionBehavior): boolean {
    const owner = this.permissionOwners.get(requestId)
    if (!owner) {
      this.log(`許可の答え ${requestId} の届け先が分からない（router の起動し直しより前の確認か、すでに答えたもの）`)
      return false
    }
    if (!this.send(owner, { t: 'permission', requestId, behavior })) {
      this.log(`許可の答え ${requestId} を届けられない（${owner} がつながっていない）`)
      return false
    }
    this.permissionOwners.delete(requestId)
    return true
  }

  /** /model・/effort・/restart を行き先の client に回して、結果を待つ */
  sessionControl(req: SessionControlRequest): Promise<ControlResult> {
    const target = pickClient(req.chatId, this.readTable(), name => this.clients.has(name))
    const conn = this.clients.get(target)
    if (!conn) {
      return Promise.resolve({ ok: false, message: 'Claude のセッションが受け口（router）につながっていないので送れなかったよ。' })
    }
    const id = `${Date.now()}-${++this.seq}`
    const timeoutMs = this.opts.sessionControlTimeoutMs ?? SESSION_CONTROL_TIMEOUT_MS
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.controls.delete(id)
        resolve({ ok: false, message: 'セッションからの返事が間に合わなかったよ（コマンドは届いているかもしれない）。' })
      }, timeoutMs)
      this.controls.set(id, { resolve, timer, conn })
      if (!writeMessage(conn.sock, { t: 'sessionControl', id, req })) {
        clearTimeout(timer)
        this.controls.delete(id)
        resolve({ ok: false, message: 'Claude のセッションとの接続が切れていて送れなかったよ。' })
      }
    })
  }

  private send(name: string, msg: Parameters<typeof writeMessage>[1]): boolean {
    const conn = this.clients.get(name)
    return conn ? writeMessage(conn.sock, msg) : false
  }

  private readTable(): ThreadTable {
    let error = ''
    const table = readThreadTable(this.opts.threadsFile, msg => { error = msg })
    // 同じ理由をメッセージのたびにログへ出さない
    if (error && error !== this.lastTableError) this.log(`${error}（空の表として扱う）`)
    this.lastTableError = error
    return table
  }

  private onConnection(sock: Socket): void {
    const conn: Conn = { sock, name: null, claudePid: null, helloTimer: null }
    this.conns.add(conn)
    conn.helloTimer = setTimeout(() => {
      if (conn.name) return
      this.log('hello が来ない接続を切った')
      sock.destroy()
    }, this.opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS)
    sock.on(
      'data',
      lineReader({
        onMessage: m => this.onMessage(conn, m),
        onBadLine: line => this.log(`読めない行を捨てた: ${line.slice(0, 200)}`),
        onOverflow: () => {
          this.log(`${conn.name ?? '名乗る前の client'} から長すぎる行が来たので切った`)
          sock.destroy()
        },
      }),
    )
    sock.on('error', e => this.log(`${conn.name ?? '名乗る前の client'} とのソケットのエラー: ${e}`))
    sock.on('close', () => this.onClose(conn))
  }

  private onMessage(conn: Conn, m: Record<string, unknown>): void {
    if (m.t === 'hello') {
      this.onHello(conn, m)
      return
    }
    if (!conn.name) {
      this.log(`名乗る前の client からの ${String(m.t)} を捨てた`)
      return
    }
    // superseded を送ったあとも、古い接続は相手が閉じるまで届き続ける。今その名前で登録している接続からのものだけを受ける
    if (this.clients.get(conn.name) !== conn) {
      this.log(`置き換わった古い ${conn.name} からの ${String(m.t)} を捨てた`)
      return
    }
    switch (m.t) {
      case 'tool':
        void this.runTool(conn, m)
        return
      case 'permissionRequest': {
        const p = m.params as Partial<PermissionRequestParams> | undefined
        if (!p || typeof p.request_id !== 'string' || typeof p.tool_name !== 'string') {
          this.log(`形の違う permissionRequest を捨てた`)
          return
        }
        const params: PermissionRequestParams = {
          request_id: p.request_id,
          tool_name: p.tool_name,
          description: String(p.description ?? ''),
          input_preview: String(p.input_preview ?? ''),
        }
        this.permissionOwners.delete(params.request_id)
        this.permissionOwners.set(params.request_id, conn.name)
        if (this.permissionOwners.size > MAX_PERMISSION_OWNERS) {
          const oldest = this.permissionOwners.keys().next().value
          if (oldest) this.permissionOwners.delete(oldest)
        }
        this.opts.onPermissionRequest(params, conn.name)
        return
      }
      case 'sessionControlResult': {
        const id = String(m.id ?? '')
        const pending = this.controls.get(id)
        if (!pending || pending.conn !== conn) return
        this.controls.delete(id)
        clearTimeout(pending.timer)
        pending.resolve({ ok: m.ok === true, message: String(m.message ?? '') })
        return
      }
      default:
        this.log(`知らない種類のメッセージ ${String(m.t)} を捨てた（${conn.name}）`)
    }
  }

  private onHello(conn: Conn, m: Record<string, unknown>): void {
    if (conn.name) return // 2 回目の hello は無視する
    const name = m.name
    if (typeof name !== 'string' || !CLIENT_NAME_RE.test(name)) {
      this.log(`名前の形が違う hello なので切った: ${JSON.stringify(name)}`)
      conn.sock.destroy()
      return
    }
    if (m.proto !== ROUTER_PROTO) {
      this.log(`${name} の約束事の版が違う（client ${String(m.proto)}、router ${ROUTER_PROTO}）。プラグインと router の版をそろえてね`)
    }
    if (conn.helloTimer) clearTimeout(conn.helloTimer)
    const old = this.clients.get(name)
    if (old && old !== conn) {
      writeMessage(old.sock, { t: 'superseded' })
      old.sock.end()
      this.log(`${name} が新しくつないだので、古い接続に superseded を送って切った`)
    }
    conn.name = name
    conn.claudePid = typeof m.claudePid === 'number' ? m.claudePid : null
    this.clients.set(name, conn)
    writeMessage(conn.sock, { t: 'welcome', proto: ROUTER_PROTO })
    this.log(`${name} がつながった（pid ${String(m.pid)}、claude ${conn.claudePid ?? '不明'}）`)
    if (name === DEFAULT_CLIENT && this.buffer.length > 0) {
      const items = this.buffer.splice(0)
      for (const params of items) writeMessage(conn.sock, { t: 'channel', params })
      this.log(`預かっていた ${items.length} 件を ${name} に渡した`)
    }
  }

  private onClose(conn: Conn): void {
    this.conns.delete(conn)
    if (conn.helloTimer) clearTimeout(conn.helloTimer)
    if (conn.name && this.clients.get(conn.name) === conn) {
      this.clients.delete(conn.name)
      this.log(`${conn.name} との接続が切れた`)
    }
    for (const [id, pending] of this.controls) {
      if (pending.conn !== conn) continue
      this.controls.delete(id)
      clearTimeout(pending.timer)
      pending.resolve({ ok: false, message: 'Claude のセッションとの接続が切れたよ。' })
    }
  }

  private async runTool(conn: Conn, m: Record<string, unknown>): Promise<void> {
    const id = String(m.id ?? '')
    const name = String(m.name ?? '')
    const args = typeof m.args === 'object' && m.args !== null && !Array.isArray(m.args) ? (m.args as ToolArgs) : {}
    let result: ToolResult
    try {
      result = await this.opts.callTool(name, args)
    } catch (e) {
      result = { content: [{ type: 'text', text: `${name} failed: ${e instanceof Error ? e.message : String(e)}` }], isError: true }
    }
    if (!writeMessage(conn.sock, { t: 'toolResult', id, result })) {
      this.log(`${name} の結果を返せなかった（${conn.name} との接続が切れた）`)
    }
  }
}

/**
 * 起動の手順を、ロックファイル（O_EXCL で作る）で 1 つずつにする。ほかの router が持っていれば少し待ち、
 * 待っても空かなければ RouterBusyError。持ち主が途中で落ちて残ったロックは、古ければ消してやり直す
 */
async function withStartLock(lockPath: string, fn: () => Promise<void>): Promise<void> {
  const deadline = Date.now() + START_LOCK_WAIT_MS
  for (;;) {
    try {
      closeSync(openSync(lockPath, 'wx', 0o600))
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
    try {
      if (Date.now() - statSync(lockPath).mtimeMs > START_LOCK_STALE_MS) {
        unlinkSync(lockPath)
        continue
      }
    } catch {
      continue // 確かめているあいだに消えた。もう一度作ってみる
    }
    if (Date.now() > deadline) throw new RouterBusyError(`別の router が起動の途中（${lockPath}）`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  try {
    await fn()
  } finally {
    try {
      unlinkSync(lockPath)
    } catch {}
  }
}

/** 前の router が残したソケットファイルを消す。別の router が動いていれば RouterBusyError */
async function clearStaleSocket(path: string): Promise<void> {
  try {
    if (!lstatSync(path).isSocket()) throw new Error(`${path} はソケットではない。中身を確かめてから消してね`)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
    throw e
  }
  await new Promise<void>((resolve, reject) => {
    const probe = createConnection(path)
    probe.once('connect', () => {
      probe.destroy()
      reject(new RouterBusyError(`別の router が ${path} で動いている`))
    })
    probe.once('error', err => {
      if ((err as NodeJS.ErrnoException).code !== 'ECONNREFUSED') {
        reject(err)
        return
      }
      try {
        unlinkSync(path)
        resolve()
      } catch (unlinkErr) {
        reject(unlinkErr)
      }
    })
  })
}
