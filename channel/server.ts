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
import { callTool, destroyGateway, postToChannel, sendPermissionRequest, startGateway } from './gateway'
import { switchSetting, restartSession, notifyRestartDone } from './session-control'

loadEnvFile()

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

// Last-resort safety net — without these the process dies silently on any
// unhandled promise rejection. With them it logs and keeps serving tools.
process.on('unhandledRejection', err => {
  process.stderr.write(`discord channel: unhandled rejection: ${err}\n`)
})
process.on('uncaughtException', err => {
  process.stderr.write(`discord channel: uncaught exception: ${err}\n`)
})

const mcp = createMcpServer({
  callTool,
  onPermissionRequest: sendPermissionRequest,
})

await mcp.server.connect(new StdioServerTransport())

// When Claude Code closes the MCP connection, stdin gets EOF. Without this
// the gateway stays connected as a zombie holding resources.
let shuttingDown = false
function shutdown(): void {
  if (shuttingDown) return
  shuttingDown = true
  process.stderr.write('discord channel: shutting down\n')
  setTimeout(() => process.exit(0), 2000)
  void destroyGateway().finally(() => process.exit(0))
}
process.stdin.on('end', shutdown)
process.stdin.on('close', shutdown)
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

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
