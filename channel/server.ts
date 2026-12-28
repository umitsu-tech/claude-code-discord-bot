#!/usr/bin/env bun
/**
 * Discord channel for Claude Code — discord-bot plugin fork.
 *
 * Forked from anthropics/claude-plugins-official, external_plugins/discord (version 0.0.4),
 * Copyright (c) Anthropic. Licensed under the Apache License, Version 2.0 (see ./LICENSE).
 * Modifications by umitsu-tech (2026-09-03):
 *   - skill names /discord:access -> /discord-bot:access (plugin namespace)
 *   - presence.ts: show Claude Code context usage in the bot's activity (startPresence on clientReady)
 *   - 'ready' -> 'clientReady' (discord.js 14.27 deprecation)
 *   - commands.ts: slash commands (/ctx, /clear, ...) forwarded to Claude as skill invocations
 *   - session-control.ts: /model, /effort and /restart handled in-server (tmux send-keys to the claude pane)
 *   - voice-control.ts: relays Gateway voice events to/from the voice process over a Unix socket, and
 *     forwards its transcripts to Claude as notifications/claude/channel (meta.via = 'voice')
 *   - embeds.ts: the reply tool accepts Discord embeds, checked against Discord's limits before sending
 *   - embed-command.ts: slash commands whose action is 'embed-command' run a fixed local command and
 *     answer with its JSON output as embeds, without a Claude turn
 *   - split into access.ts (.env and access.json), gateway.ts (the Discord side: gateway, gate, tools,
 *     buttons, slash commands) and mcp.ts (the MCP side: tool list, notifications). This file only wires them
 *   - router.ts / router-hub.ts / router-link.ts: one router process owns the gateway connection; with
 *     DISCORD_ROUTER_SOCK set, this server runs as a client of it over a Unix socket and never logs in
 */
/**
 * Discord channel for Claude Code.
 *
 * Self-contained MCP server with full access control: pairing, allowlists,
 * guild-channel support with mention-triggering. State lives in
 * ~/.claude/channels/discord/access.json — managed by the /discord-bot:access skill.
 *
 * Discord's search API isn't exposed to bots — fetch_messages is the only
 * lookback, and the instructions tell the model this.
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ENV_FILE, initAccess, loadEnvFile } from './access'
import { createMcpServer } from './mcp'
import { findClaudePid, isChannelSession } from './presence'
import { RouterLink, toolError } from './router-link'
import { DEFAULT_CLIENT } from './router-protocol'
import { switchSetting, restartSession, notifyRestartDone, type PostFn } from './session-control'

// 受け口（router）の client として動くか。.env を読む前の環境変数だけで決める。
// .env に書いても切り替わらないので、環境変数なしで起動し直せば、いつでも自分で gateway にログインする形に戻る
const ROUTER_SOCK = process.env.DISCORD_ROUTER_SOCK

// client のときも .env は読む（/restart の補助スクリプトが失敗を知らせるトークンなどを引き継ぐため）。ログインはしない
loadEnvFile()

// Last-resort safety net — without these the process dies silently on any
// unhandled promise rejection. With them it logs and keeps serving tools.
process.on('unhandledRejection', err => {
  process.stderr.write(`discord channel: unhandled rejection: ${err}\n`)
})
process.on('uncaughtException', err => {
  process.stderr.write(`discord channel: uncaught exception: ${err}\n`)
})

// When Claude Code closes the MCP connection, stdin gets EOF. Without this
// the gateway stays connected as a zombie holding resources.
let shuttingDown = false
function onShutdown(close: () => Promise<void>): void {
  const shutdown = (): void => {
    if (shuttingDown) return
    shuttingDown = true
    process.stderr.write('discord channel: shutting down\n')
    setTimeout(() => process.exit(0), 2000)
    void close().finally(() => process.exit(0))
  }
  process.stdin.on('end', shutdown)
  process.stdin.on('close', shutdown)
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

const NOT_CHANNEL_SESSION =
  'このセッションは --channels plugin:discord-bot を付けずに起動しているので、受け口（router）につないでいない'

if (ROUTER_SOCK) await runClient(ROUTER_SOCK)
else await runDirect()

/** 今までの形。自分で gateway にログインし、Discord とのやりとりをすべてこのプロセスで行う */
async function runDirect(): Promise<void> {
  const TOKEN = process.env.DISCORD_BOT_TOKEN

  if (!TOKEN) {
    process.stderr.write(
      `discord channel: DISCORD_BOT_TOKEN required\n` +
      `  set in ${ENV_FILE}\n` +
      `  format: DISCORD_BOT_TOKEN=MTIz...\n`,
    )
    process.exit(1)
  }

  initAccess()

  // client のときは Discord の側を読み込まない（discord.js の Client を作らない）ので、ここで読む
  const { callTool, destroyGateway, postToChannel, sendPermissionRequest, startGateway } = await import('./gateway')

  const mcp = createMcpServer({
    callTool,
    onPermissionRequest: sendPermissionRequest,
  })

  await mcp.server.connect(new StdioServerTransport())
  onShutdown(destroyGateway)

  startGateway(TOKEN, {
    deliver: params => mcp.notifyChannel(params),
    permissionVerdict: (requestId, behavior) => {
      void mcp.notifyPermission(requestId, behavior)
      return true
    },
    sessionControl: async req =>
      req.action === 'restart'
        ? restartSession(req.resume, req.chatId)
        : switchSetting(req.action, req.value, req.chatId, postToChannel),
    // Discord からの /restart で起動し直された場合、依頼元のチャンネルへ完了を伝える
    onReady: () => void notifyRestartDone(postToChannel),
  })
}

/**
 * 受け口（router）の client として動く。gateway にはログインせず、Discord とのやりとりは router に任せる。
 * このプロセスに残るのは、MCP（Claude Code とのやりとり）と、claude のペインへの打ち込み（/model・/effort・/restart）だけ
 */
async function runClient(sockPath: string): Promise<void> {
  const name = process.env.DISCORD_ROUTER_CLIENT || DEFAULT_CLIENT
  const log = (msg: string): void => {
    process.stderr.write(`discord channel: ${msg}\n`)
  }
  log(`受け口（router）の client として動く（${sockPath}、名前 ${name}）。gateway にはログインしない`)

  // --channels の無い claude（チャンネルのセッションの Bash から呼んだ claude agents など）は、環境変数を受け継いでここに来る。
  // つなぐと、同じ名前で動いているチャンネルのセッションが切り離されるので、router にはつながない
  const claudePid = findClaudePid()
  const joins = isChannelSession(claudePid)
  if (!joins) log('この claude は --channels でこのプラグインを渡されていないので、受け口（router）につながない')

  // 切り替えの完了の知らせなどは、reply ツールと同じ道で router に投稿してもらう
  const post: PostFn = async (chatId, text) => {
    const r = await link.callTool('reply', { chat_id: chatId, text })
    if (r.isError) throw new Error(r.content.map(c => c.text).join(' '))
  }

  const mcp = createMcpServer({
    callTool: async (toolName, args) =>
      joins ? link.callTool(toolName, args) : toolError(toolName, NOT_CHANNEL_SESSION),
    onPermissionRequest: params => link.sendPermissionRequest(params),
  })

  const link: RouterLink = new RouterLink({
    sockPath,
    name,
    claudePid,
    onChannel: params => {
      mcp.notifyChannel(params).catch(err => log(`failed to deliver to Claude: ${err}`))
    },
    onPermission: (requestId, behavior) => {
      void mcp.notifyPermission(requestId, behavior)
    },
    onSessionControl: async req =>
      req.action === 'restart'
        ? restartSession(req.resume, req.chatId)
        : switchSetting(req.action, req.value, req.chatId, post),
    // /restart で起動し直されたなら、router につながったところで依頼元のチャンネルへ完了を伝える
    onWelcome: first => {
      if (first) void notifyRestartDone(post)
    },
  })

  // Claude Code との初期化が済んでから router につなぐ。済む前に預かりのメッセージを渡すと、取りこぼされるおそれがあるため。
  // initialized が来ないときに黙ったままにならないよう、10 秒たったらつなぐ
  let started = false
  const startLink = (): void => {
    if (started || !joins) return
    started = true
    link.start()
  }
  mcp.server.oninitialized = startLink
  setTimeout(startLink, 10_000).unref()

  await mcp.server.connect(new StdioServerTransport())
  onShutdown(async () => link.stop())
}
