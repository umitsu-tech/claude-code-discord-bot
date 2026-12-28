import { afterEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { createConnection } from 'node:net'
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ChannelParams, PermissionRequestParams, ToolArgs } from './mcp'
import { RouterBusyError, RouterHub, pickClient, readThreadTable } from './router-hub'
import { RouterLink } from './router-link'
import { lineReader } from './router-protocol'

// 本物の Discord にはつながない。gateway の代わりに、ツールの呼び出しと許可の確認を覚えるだけの偽物を router に渡す

const quiet = () => {}
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out')
    await Bun.sleep(10)
  }
}

async function startHub(
  opts: { maxBuffer?: number; threads?: Record<string, { client: string }>; onLost?: () => void; ownershipCheckMs?: number } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'router-test-'))
  const threadsFile = join(dir, 'threads.json')
  if (opts.threads) writeFileSync(threadsFile, JSON.stringify({ threads: opts.threads }))
  const calls: { name: string; args: ToolArgs }[] = []
  const permissions: { params: PermissionRequestParams; owner: string }[] = []
  const hub = new RouterHub({
    sockPath: join(dir, 'router.sock'),
    threadsFile,
    maxBuffer: opts.maxBuffer,
    onLost: opts.onLost,
    ownershipCheckMs: opts.ownershipCheckMs,
    log: quiet,
    callTool: async (name, args) => {
      calls.push({ name, args })
      return { content: [{ type: 'text', text: `ran ${name}` }] }
    },
    onPermissionRequest: (params, owner) => permissions.push({ params, owner }),
  })
  await hub.start()
  cleanups.push(async () => {
    await hub.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  return { hub, dir, sockPath: join(dir, 'router.sock'), calls, permissions }
}

function connect(sockPath: string, name = 'default', opts: { connectWaitMs?: number } = {}) {
  const received: ChannelParams[] = []
  const verdicts: string[] = []
  const link = new RouterLink({
    sockPath,
    name,
    claudePid: 4242,
    log: quiet,
    connectWaitMs: opts.connectWaitMs,
    onChannel: p => received.push(p),
    onPermission: (id, behavior) => verdicts.push(`${id}:${behavior}`),
    onSessionControl: async req => ({ ok: true, message: `${name} got ${req.action}` }),
  })
  link.start()
  cleanups.push(() => link.stop())
  return { link, received, verdicts }
}

const msg = (chatId: string, content = 'hi'): ChannelParams => ({ content, meta: { chat_id: chatId } })

describe('pickClient', () => {
  const connected = (names: string[]) => (n: string) => names.includes(n)
  test('sends everything to the default client when the table is empty', () => {
    expect(pickClient('t1', {}, connected(['default', 'th-1']))).toBe('default')
  })
  test('sends a thread to its client only while that client is connected', () => {
    const table = { t1: { client: 'th-1' } }
    expect(pickClient('t1', table, connected(['default', 'th-1']))).toBe('th-1')
    expect(pickClient('t1', table, connected(['default']))).toBe('default')
    expect(pickClient('c2', table, connected(['default', 'th-1']))).toBe('default')
  })
})

describe('readThreadTable', () => {
  test('treats a missing or broken file as an empty table and keeps only valid entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'router-test-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'threads.json')
    expect(readThreadTable(file)).toEqual({})
    writeFileSync(file, '{broken')
    const errors: string[] = []
    expect(readThreadTable(file, e => errors.push(e))).toEqual({})
    expect(errors).toHaveLength(1)
    writeFileSync(file, JSON.stringify({ threads: { t1: { client: 'th-1' }, t2: { client: 'bad name' }, t3: 'x' } }))
    expect(readThreadTable(file)).toEqual({ t1: { client: 'th-1' } })
  })
})

describe('lineReader', () => {
  test('joins lines split across chunks and drops lines that are not messages', () => {
    const got: unknown[] = []
    const bad: string[] = []
    const feed = lineReader({ onMessage: m => got.push(m), onBadLine: l => bad.push(l), onOverflow: quiet })
    feed(Buffer.from('{"t":"wel'))
    feed(Buffer.from('come"}\nnot json\n[1]\n\n{"t":"superseded"}\n'))
    expect(got).toEqual([{ t: 'welcome' }, { t: 'superseded' }])
    expect(bad).toEqual(['not json', '[1]'])
  })

  test('keeps a multibyte character that is split across chunks', () => {
    const got: Record<string, unknown>[] = []
    const feed = lineReader({ onMessage: m => got.push(m), onBadLine: quiet, onOverflow: quiet })
    const bytes = Buffer.from('{"t":"channel","text":"日本語🎤"}\n')
    const cut = bytes.indexOf(Buffer.from('本')) + 1 // 「本」の 3 バイトの途中で切る
    feed(bytes.subarray(0, cut))
    feed(bytes.subarray(cut))
    expect(got).toEqual([{ t: 'channel', text: '日本語🎤' }])
  })
})

describe('RouterHub and RouterLink', () => {
  test('delivers messages to the default client and runs its tool calls', async () => {
    const { hub, sockPath, calls } = await startHub()
    const { link, received } = connect(sockPath)
    await waitFor(() => link.isConnected())
    expect(hub.claudePid()).toBe(4242)
    hub.deliver(msg('c1'))
    await waitFor(() => received.length === 1)
    expect(received[0]).toEqual(msg('c1'))
    const result = await link.callTool('reply', { chat_id: 'c1', text: 'yo' })
    expect(result).toEqual({ content: [{ type: 'text', text: 'ran reply' }] })
    expect(calls).toEqual([{ name: 'reply', args: { chat_id: 'c1', text: 'yo' } }])
  })

  test('holds messages while the default client is away, up to the limit, and hands them over in order', async () => {
    const { hub, sockPath } = await startHub({ maxBuffer: 2 })
    for (const text of ['1', '2', '3']) hub.deliver(msg('c1', text))
    expect(hub.bufferedCount()).toBe(2)
    const { received } = connect(sockPath)
    await waitFor(() => received.length === 2)
    expect(received.map(p => p.content)).toEqual(['2', '3'])
    expect(hub.bufferedCount()).toBe(0)
  })

  test('routes a thread in the table to its client, and to the default client once that client leaves', async () => {
    const { hub, sockPath } = await startHub({ threads: { t1: { client: 'th-1' } } })
    const main = connect(sockPath)
    const thread = connect(sockPath, 'th-1')
    await waitFor(() => main.link.isConnected() && thread.link.isConnected())
    hub.deliver(msg('t1'))
    hub.deliver(msg('c2'))
    await waitFor(() => thread.received.length === 1 && main.received.length === 1)
    expect(thread.received[0]!.meta.chat_id).toBe('t1')
    expect(main.received[0]!.meta.chat_id).toBe('c2')
    thread.link.stop()
    await waitFor(() => !hub.connectedClients().includes('th-1'))
    hub.deliver(msg('t1'))
    await waitFor(() => main.received.length === 2)
  })

  test('supersedes the older client when a new one connects with the same name', async () => {
    const { hub, sockPath } = await startHub()
    const old = connect(sockPath)
    await waitFor(() => old.link.isConnected())
    const fresh = connect(sockPath)
    await waitFor(() => old.link.isSuperseded() && fresh.link.isConnected())
    hub.deliver(msg('c1'))
    await waitFor(() => fresh.received.length === 1)
    expect(old.received).toHaveLength(0)
    expect((await old.link.callTool('reply', {})).isError).toBe(true)
  })

  test('ignores what a superseded connection sends before it closes', async () => {
    const { sockPath, calls } = await startHub()
    // 送る側を閉じずに書き続けられるソケットで、置き換わったあとの古い接続をまねる
    const raw = createConnection({ path: sockPath, allowHalfOpen: true })
    cleanups.push(() => void raw.destroy())
    let rawGot = ''
    raw.on('data', d => { rawGot += d.toString() })
    raw.write(JSON.stringify({ t: 'hello', name: 'default', proto: 1, pid: 1, claudePid: null }) + '\n')
    await waitFor(() => rawGot.includes('welcome'))
    const fresh = connect(sockPath)
    await waitFor(() => rawGot.includes('superseded') && fresh.link.isConnected())
    raw.write(JSON.stringify({ t: 'tool', id: 'x', name: 'reply', args: { chat_id: 'c1', text: 'stale' } }) + '\n')
    await Bun.sleep(100)
    expect(calls).toHaveLength(0)
  })

  test('returns a permission verdict only to the client that asked', async () => {
    const { hub, sockPath, permissions } = await startHub()
    const main = connect(sockPath)
    const other = connect(sockPath, 'th-1')
    await waitFor(() => main.link.isConnected() && other.link.isConnected())
    main.link.sendPermissionRequest({ request_id: 'abcde', tool_name: 'Bash', description: 'd', input_preview: '{}' })
    await waitFor(() => permissions.length === 1)
    expect(permissions[0]!.owner).toBe('default')
    expect(hub.permissionVerdict('abcde', 'allow')).toBe(true)
    await waitFor(() => main.verdicts.length === 1)
    expect(main.verdicts).toEqual(['abcde:allow'])
    expect(other.verdicts).toHaveLength(0)
    expect(hub.permissionVerdict('zzzzz', 'deny')).toBe(false)
  })

  test('does not hand a verdict to a different session that took over the same name', async () => {
    const { hub, sockPath, permissions } = await startHub()
    // 確認を出した古いセッション（channel サーバーの PID 1）を、生のソケットでまねる
    const raw = createConnection(sockPath)
    cleanups.push(() => void raw.destroy())
    let rawGot = ''
    raw.on('data', d => { rawGot += d.toString() })
    raw.write(JSON.stringify({ t: 'hello', name: 'default', proto: 1, pid: 1, claudePid: null }) + '\n')
    await waitFor(() => rawGot.includes('welcome'))
    raw.write(JSON.stringify({ t: 'permissionRequest', params: { request_id: 'qwert', tool_name: 'Bash', description: 'd', input_preview: '{}' } }) + '\n')
    await waitFor(() => permissions.length === 1)
    // 同じ名前の別のセッション（このテストのプロセスの PID）に入れ替わる
    const fresh = connect(sockPath)
    await waitFor(() => fresh.link.isConnected() && rawGot.includes('superseded'))
    expect(hub.permissionVerdict('qwert', 'allow')).toBe(false)
    await Bun.sleep(50)
    expect(fresh.verdicts).toHaveLength(0)
  })

  test('passes /model and friends to the client and reports when no session is connected', async () => {
    const { hub, sockPath } = await startHub()
    const req = { action: 'model' as const, value: 'sonnet', chatId: 'c1' }
    expect((await hub.sessionControl(req)).ok).toBe(false)
    const { link } = connect(sockPath)
    await waitFor(() => link.isConnected())
    expect(await hub.sessionControl(req)).toEqual({ ok: true, message: 'default got model' })
  })

  test('refuses to start a second router on a socket that is in use', async () => {
    const { sockPath } = await startHub()
    const second = new RouterHub({
      sockPath,
      threadsFile: join(tmpdir(), 'none.json'),
      log: quiet,
      callTool: async () => ({ content: [] }),
      onPermissionRequest: quiet,
    })
    await expect(second.start()).rejects.toBeInstanceOf(RouterBusyError)
  })

  test('lets only one of two routers started at the same moment listen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'router-test-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    // 前の router が落ちて残したソケットファイルがある状態（待ち受けたまま SIGKILL で止める）から、2 つを同時に起こす
    const sockPath = join(dir, 'router.sock')
    const dead = Bun.spawn(['bun', '-e', `require('node:net').createServer().listen(${JSON.stringify(sockPath)}); setInterval(() => {}, 1000)`])
    await waitFor(() => existsSync(sockPath), 5000)
    dead.kill('SIGKILL')
    await dead.exited
    const hubs = [0, 1].map(
      () =>
        new RouterHub({
          sockPath,
          threadsFile: join(dir, 'threads.json'),
          log: quiet,
          callTool: async () => ({ content: [] }),
          onPermissionRequest: quiet,
        }),
    )
    const results = await Promise.allSettled(hubs.map(h => h.start()))
    cleanups.push(async () => {
      for (const [i, r] of results.entries()) if (r.status === 'fulfilled') await hubs[i]!.stop()
    })
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find(r => r.status === 'rejected') as PromiseRejectedResult
    expect(rejected.reason).toBeInstanceOf(RouterBusyError)
  })

  test('notices when its socket name is taken, and leaves the new owner alone when it stops', async () => {
    let lost = 0
    const { hub, dir, sockPath } = await startHub({ onLost: () => lost++, ownershipCheckMs: 20 })
    expect(hub.ownsSocketPath()).toBe(true)
    expect(readdirSync(dir)).toEqual(['router.sock']) // 一時の名前は残さない
    // 名前を消され、別の router がそこで待ち受けた
    rmSync(sockPath)
    const other = new RouterHub({
      sockPath,
      threadsFile: join(dir, 'threads.json'),
      log: quiet,
      callTool: async () => ({ content: [] }),
      onPermissionRequest: quiet,
    })
    await other.start()
    cleanups.push(() => other.stop())
    await waitFor(() => lost === 1)
    await hub.stop()
    expect(other.ownsSocketPath()).toBe(true)
    const { link } = connect(sockPath)
    await waitFor(() => link.isConnected())
  })

  test('fails a tool call when the router is not there', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'router-test-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const { link } = connect(join(dir, 'router.sock'), 'default', { connectWaitMs: 100 })
    const result = await link.callTool('reply', { chat_id: 'c1', text: 'yo' })
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('reply failed')
  })
})

describe('server.ts as a router client', () => {
  /** claude という名前で起こした sh の子として server.ts を動かし、MCP でつなぐ。args は claude の引数の代わり */
  async function startServer(dir: string, sockPath: string, args: string[]) {
    const claude = join(dir, 'claude')
    if (!existsSync(claude)) symlinkSync('/bin/sh', claude)
    const transport = new StdioClientTransport({
      command: claude,
      // 後ろに exit を続けて、sh が server.ts に置き換わらず親として残るようにする
      args: ['-c', `"${process.execPath}" "${join(import.meta.dir, 'server.ts')}"; exit $?`, 'claude', ...args],
      env: { PATH: process.env.PATH ?? '', HOME: dir, DISCORD_STATE_DIR: dir, DISCORD_BOT_STATE_DIR: dir, DISCORD_ROUTER_SOCK: sockPath },
      stderr: 'ignore',
    })
    const client = new Client({ name: 'test', version: '0' })
    await client.connect(transport)
    cleanups.push(() => client.close())
    return client
  }

  test('does not take over the channel session when its claude was started without --channels', async () => {
    const { dir, sockPath, calls } = await startHub()
    const session = connect(sockPath)
    await waitFor(() => session.link.isConnected())
    const others = [['agents', '--json']]
    // 引数の区切りが分かるのは /proc のある Linux だけ
    if (existsSync('/proc/self/cmdline')) others.push(['-p', 'explain claude --channels plugin:discord-bot@test'])
    for (const args of others) {
      const other = await startServer(dir, sockPath, args)
      const result = await other.callTool({ name: 'reply', arguments: { chat_id: 'c1', text: 'yo' } })
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result.content)).toContain('--channels')
    }
    expect(calls).toHaveLength(0)
    expect(session.link.isSuperseded()).toBe(false)
    expect(session.link.isConnected()).toBe(true)
  })

  test('takes over from the previous session when its claude was started with --channels', async () => {
    const { dir, sockPath, calls } = await startHub()
    const previous = connect(sockPath)
    await waitFor(() => previous.link.isConnected())
    const restarted = await startServer(dir, sockPath, ['--channels', 'plugin:discord-bot@test'])
    await waitFor(() => previous.link.isSuperseded(), 5000)
    const result = await restarted.callTool({ name: 'reply', arguments: { chat_id: 'c1', text: 'yo' } })
    expect(result.isError).toBeFalsy()
    expect(calls).toEqual([{ name: 'reply', args: { chat_id: 'c1', text: 'yo' } }])
  })
})
