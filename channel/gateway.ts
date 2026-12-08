/**
 * gateway.ts — channel サーバーの Discord の部分（gateway の接続を持つ側）。
 * 受信の絞り込み（access.json）、ペアリング、ツールの中身（reply・fetch_messages など）、
 * 許可の確認のボタン、スラッシュコマンドの登録と受け付け、Bot のステータス、ボイスの中継を持つ。
 * Claude（MCP）には触らない。Claude へ渡す口と /model・/effort・/restart の実行は、
 * startGateway() に渡す hooks を通す。hooks を用意するのは、自分でログインする channel サーバー（server.ts）と、
 * 受け口の router（router.ts。各セッションの channel サーバーへソケットで振り分ける）のどちらか。
 *
 * server.ts から切り出したもの。元は anthropics/claude-plugins-official の external_plugins/discord
 * (version 0.0.4, Copyright (c) Anthropic, Apache License 2.0。./LICENSE を参照)。
 * 変更点は server.ts の先頭のコメントにまとめてある。
 */
import {
  Client,
  GatewayIntentBits,
  Partials,
  ChannelType,
  ButtonBuilder,
  ButtonStyle,
  ActionRowBuilder,
  MessageFlags,
  type Message,
  type Attachment,
  type Interaction,
  type ChatInputCommandInteraction,
} from 'discord.js'
import { randomBytes } from 'crypto'
import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, statSync } from 'fs'
import { join } from 'path'
import {
  APPROVED_DIR,
  INBOX_DIR,
  assertSendable,
  isStatic,
  loadAccess,
  pruneExpired,
  resolveGroupPolicy,
  saveAccess,
  type Access,
} from './access'
import type { ChannelParams, PermissionBehavior, PermissionRequestParams, ToolArgs, ToolResult } from './mcp'
import { startPresence } from './presence'
import { registerSlashCommands, toSkillInvocation, findCommand, type CommandDef } from './commands'
import type { ControlResult, SessionControlRequest } from './session-control'
import { initVoiceControl, activeChannelId as voiceActiveChannelId, type TranscriptEvent } from './voice-control'
import { handleVoiceCommand } from './voice-command'
import { validateEmbeds } from './embeds'
import { handleEmbedCommand } from './embed-command'

export type GatewayHooks = {
  /** Discord から届いたもの（メッセージ・スラッシュコマンド・ボイスの文字起こし）を Claude へ渡す */
  deliver(params: ChannelParams): Promise<void>
  /** 許可の確認への答えを、確認を出した Claude へ返す。届け先が無ければ false */
  permissionVerdict(requestId: string, behavior: PermissionBehavior): boolean
  /** /model・/effort・/restart を、その Claude のペインに打ち込む */
  sessionControl(req: SessionControlRequest): Promise<ControlResult>
  /** gateway につながったあとに 1 回呼ぶ */
  onReady?(): void
  /** Bot のステータスに使う Claude Code の PID（router のとき）。無ければ親をたどって探す */
  claudePid?(): number | null
}

// Permission-reply spec from anthropics/claude-cli-internal
// src/services/mcp/channelPermissions.ts — inlined (no CC repo dep).
// 5 lowercase letters a-z minus 'l'. Case-insensitive for phone autocorrect.
// Strict: no bare yes/no (conversational), no prefix/suffix chatter.
const PERMISSION_REPLY_RE = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i

const client = new Client({
  intents: [
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
  ],
  // DMs arrive as partial channels — messageCreate never fires without this.
  partials: [Partials.Channel],
})

let hooks: GatewayHooks

const MAX_CHUNK_LIMIT = 2000
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024

type GateResult =
  | { action: 'deliver'; access: Access }
  | { action: 'drop' }
  | { action: 'pair'; code: string; isResend: boolean }

// Track message IDs we recently sent, so reply-to-bot in guild channels
// counts as a mention without needing fetchReference().
const recentSentIds = new Set<string>()
const RECENT_SENT_CAP = 200

const dmChannelUsers = new Map<string, string>()

function noteSent(id: string): void {
  recentSentIds.add(id)
  if (recentSentIds.size > RECENT_SENT_CAP) {
    // Sets iterate in insertion order — this drops the oldest.
    const first = recentSentIds.values().next().value
    if (first) recentSentIds.delete(first)
  }
}

async function gate(msg: Message): Promise<GateResult> {
  const access = loadAccess()
  const pruned = pruneExpired(access)
  if (pruned) saveAccess(access)

  if (access.dmPolicy === 'disabled') return { action: 'drop' }

  const senderId = msg.author.id
  const isDM = msg.channel.type === ChannelType.DM

  if (isDM) {
    if (access.allowFrom.includes(senderId)) return { action: 'deliver', access }
    if (access.dmPolicy === 'allowlist') return { action: 'drop' }

    // pairing mode — check for existing non-expired code for this sender
    for (const [code, p] of Object.entries(access.pending)) {
      if (p.senderId === senderId) {
        // Reply twice max (initial + one reminder), then go silent.
        if ((p.replies ?? 1) >= 2) return { action: 'drop' }
        p.replies = (p.replies ?? 1) + 1
        saveAccess(access)
        return { action: 'pair', code, isResend: true }
      }
    }
    // Cap pending at 3. Extra attempts are silently dropped.
    if (Object.keys(access.pending).length >= 3) return { action: 'drop' }

    const code = randomBytes(3).toString('hex') // 6 hex chars
    const now = Date.now()
    access.pending[code] = {
      senderId,
      chatId: msg.channelId, // DM channel ID — used later to confirm approval
      createdAt: now,
      expiresAt: now + 60 * 60 * 1000, // 1h
      replies: 1,
    }
    saveAccess(access)
    return { action: 'pair', code, isResend: false }
  }

  // We key on channel ID (not guild ID) — simpler, and lets the user
  // opt in per-channel rather than per-server. Threads inherit their
  // parent channel's opt-in; the reply still goes to msg.channelId
  // (the thread), this is only the gate lookup.
  const channelId = msg.channel.isThread()
    ? msg.channel.parentId ?? msg.channelId
    : msg.channelId
  const policy = resolveGroupPolicy(access, channelId, msg.guildId)
  if (!policy) return { action: 'drop' }
  const groupAllowFrom = policy.allowFrom ?? []
  const requireMention = policy.requireMention ?? true
  if (groupAllowFrom.length > 0 && !groupAllowFrom.includes(senderId)) {
    return { action: 'drop' }
  }
  if (requireMention && !(await isMentioned(msg, access.mentionPatterns))) {
    return { action: 'drop' }
  }
  return { action: 'deliver', access }
}

async function isMentioned(msg: Message, extraPatterns?: string[]): Promise<boolean> {
  if (client.user && msg.mentions.has(client.user)) return true

  // Reply to one of our messages counts as an implicit mention.
  const refId = msg.reference?.messageId
  if (refId) {
    if (recentSentIds.has(refId)) return true
    // Fallback: fetch the referenced message and check authorship.
    // Can fail if the message was deleted or we lack history perms.
    try {
      const ref = await msg.fetchReference()
      if (ref.author.id === client.user?.id) return true
    } catch {}
  }

  const text = msg.content
  for (const pat of extraPatterns ?? []) {
    try {
      if (new RegExp(pat, 'i').test(text)) return true
    } catch {}
  }
  return false
}

// The /discord-bot:access skill drops a file at approved/<senderId> when it pairs
// someone. Poll for it, send confirmation, clean up. Discord DMs have a
// distinct channel ID ≠ user ID, so we need the chatId stashed in the
// pending entry — but by the time we see the approval file, pending has
// already been cleared. Instead: the approval file's *contents* carry
// the DM channel ID. (The skill writes it.)

function checkApprovals(): void {
  let files: string[]
  try {
    files = readdirSync(APPROVED_DIR)
  } catch {
    return
  }
  if (files.length === 0) return

  for (const senderId of files) {
    const file = join(APPROVED_DIR, senderId)
    let dmChannelId: string
    try {
      dmChannelId = readFileSync(file, 'utf8').trim()
    } catch {
      rmSync(file, { force: true })
      continue
    }
    if (!dmChannelId) {
      // No channel ID — can't send. Drop the marker.
      rmSync(file, { force: true })
      continue
    }

    void (async () => {
      try {
        const ch = await fetchTextChannel(dmChannelId)
        if ('send' in ch) {
          await ch.send("Paired! Say hi to Claude.")
        }
        rmSync(file, { force: true })
      } catch (err) {
        process.stderr.write(`discord channel: failed to send approval confirm: ${err}\n`)
        // Remove anyway — don't loop on a broken send.
        rmSync(file, { force: true })
      }
    })()
  }
}

// Discord caps messages at 2000 chars (hard limit — larger sends reject).
// Split long replies, preferring paragraph boundaries when chunkMode is
// 'newline'.

function chunk(text: string, limit: number, mode: 'length' | 'newline'): string[] {
  if (text.length <= limit) return [text]
  const out: string[] = []
  let rest = text
  while (rest.length > limit) {
    let cut = limit
    if (mode === 'newline') {
      // Prefer the last double-newline (paragraph), then single newline,
      // then space. Fall back to hard cut.
      const para = rest.lastIndexOf('\n\n', limit)
      const line = rest.lastIndexOf('\n', limit)
      const space = rest.lastIndexOf(' ', limit)
      cut = para > limit / 2 ? para : line > limit / 2 ? line : space > 0 ? space : limit
    }
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest) out.push(rest)
  return out
}

async function fetchTextChannel(id: string) {
  const ch = await client.channels.fetch(id)
  if (!ch || !ch.isTextBased()) {
    throw new Error(`channel ${id} not found or not text-based`)
  }
  return ch
}

/** session-control の完了通知などに使う。受信設定は確かめない（依頼元のチャンネルへ返すだけ）。送れなければ投げる */
export async function postToChannel(chatId: string, text: string): Promise<void> {
  const ch = await client.channels.fetch(chatId)
  if (!ch || !ch.isTextBased() || !('send' in ch)) throw new Error('channel is not sendable')
  await ch.send(text)
}

// Outbound gate — tools can only target chats the inbound gate would deliver
// from. DM channel ID ≠ user ID, so we inspect the fetched channel's type.
// Thread → parent lookup mirrors the inbound gate.
// allowActiveVoice は reply だけが渡す。fetch_messages / react / edit_message /
// download_attachment まで一時許可を効かせると、入室中は VC のテキストチャットの
// 履歴や添付まで読めてしまうため、返事の送信口だけに絞る
async function fetchAllowedChannel(id: string, opts: { allowActiveVoice?: boolean } = {}) {
  const ch = await fetchTextChannel(id)
  const access = loadAccess()
  if (ch.type === ChannelType.DM) {
    const userId = ch.recipientId ?? dmChannelUsers.get(id)
    if (userId && access.allowFrom.includes(userId)) return ch
  } else {
    const key = ch.isThread() ? ch.parentId ?? ch.id : ch.id
    if (resolveGroupPolicy(access, key, 'guildId' in ch ? ch.guildId : undefined)) return ch
    // Bot が今まさに入室中のボイスチャンネルは、access.groups に無くても一時的に許可する（reply のみ）。
    // 通話の文字起こしへの返事を、そのボイスチャンネル付属のテキストチャットに出すため。
    // 退室すれば voiceActiveChannelId() が null に戻り、この許可も外れる
    if (opts.allowActiveVoice && id === voiceActiveChannelId()) return ch
  }
  throw new Error(`channel ${id} is not allowlisted — add via /discord-bot:access`)
}

async function downloadAttachment(att: Attachment): Promise<string> {
  if (att.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`attachment too large: ${(att.size / 1024 / 1024).toFixed(1)}MB, max ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB`)
  }
  const res = await fetch(att.url)
  const buf = Buffer.from(await res.arrayBuffer())
  const name = att.name ?? `${att.id}`
  const rawExt = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : 'bin'
  const ext = rawExt.replace(/[^a-zA-Z0-9]/g, '') || 'bin'
  const path = join(INBOX_DIR, `${Date.now()}-${att.id}.${ext}`)
  mkdirSync(INBOX_DIR, { recursive: true })
  writeFileSync(path, buf)
  return path
}

// att.name is uploader-controlled. It lands inside a [...] annotation in the
// notification body and inside a newline-joined tool result — both are places
// where delimiter chars let the attacker break out of the untrusted frame.
function safeAttName(att: Attachment): string {
  return (att.name ?? att.id).replace(/[\[\]\r\n;]/g, '_')
}

// Stores full permission details for "See more" expansion keyed by request_id.
const pendingPermissions = new Map<string, { tool_name: string; description: string; input_preview: string }>()

// Receive permission_request from CC → format → send to all allowlisted DMs.
// Groups are intentionally excluded — the security thread resolution was
// "single-user mode for official plugins." Anyone in access.allowFrom
// already passed explicit pairing; group members haven't.
export function sendPermissionRequest(params: PermissionRequestParams): void {
  const { request_id, tool_name, description, input_preview } = params
  pendingPermissions.set(request_id, { tool_name, description, input_preview })
  const access = loadAccess()
  const text = `🔐 Permission: ${tool_name}`
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`perm:more:${request_id}`)
      .setLabel('See more')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`perm:allow:${request_id}`)
      .setLabel('Allow')
      .setEmoji('✅')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`perm:deny:${request_id}`)
      .setLabel('Deny')
      .setEmoji('❌')
      .setStyle(ButtonStyle.Danger),
  )
  for (const userId of access.allowFrom) {
    void (async () => {
      try {
        const user = await client.users.fetch(userId)
        await user.send({ content: text, components: [row] })
      } catch (e) {
        process.stderr.write(`permission_request send to ${userId} failed: ${e}\n`)
      }
    })()
  }
}

/** reply・fetch_messages・react・edit_message・download_attachment の中身。失敗も ToolResult で返す */
export async function callTool(name: string, args: ToolArgs): Promise<ToolResult> {
  try {
    switch (name) {
      case 'reply': {
        const chat_id = args.chat_id as string
        const text = (args.text as string | undefined) ?? ''
        const reply_to = args.reply_to as string | undefined
        const files = (args.files as string[] | undefined) ?? []
        // 上限を超える Embed は Discord に送る前に止める（どのキーが駄目かをエラーに書く）
        const embeds = args.embeds === undefined ? [] : validateEmbeds(args.embeds)
        if (!text && embeds.length === 0 && files.length === 0) {
          throw new Error('nothing to send — pass text, embeds, or files')
        }

        const ch = await fetchAllowedChannel(chat_id, { allowActiveVoice: true })
        if (!('send' in ch)) throw new Error('channel is not sendable')

        for (const f of files) {
          assertSendable(f)
          const st = statSync(f)
          if (st.size > MAX_ATTACHMENT_BYTES) {
            throw new Error(`file too large: ${f} (${(st.size / 1024 / 1024).toFixed(1)}MB, max 25MB)`)
          }
        }
        if (files.length > 10) throw new Error('Discord allows max 10 attachments per message')

        const access = loadAccess()
        const limit = Math.max(1, Math.min(access.textChunkLimit ?? MAX_CHUNK_LIMIT, MAX_CHUNK_LIMIT))
        const mode = access.chunkMode ?? 'length'
        const replyMode = access.replyToMode ?? 'first'
        const chunks = chunk(text, limit, mode)
        const sentIds: string[] = []

        try {
          for (let i = 0; i < chunks.length; i++) {
            const shouldReplyTo =
              reply_to != null &&
              replyMode !== 'off' &&
              (replyMode === 'all' || i === 0)
            const sent = await ch.send({
              // embeds だけ・files だけのときは本文を付けない
              ...(chunks[i] ? { content: chunks[i] } : {}),
              ...(i === 0 && files.length > 0 ? { files } : {}),
              // 本文が分割されたときは最後のメッセージに付ける（本文の途中に挟まらないように）
              ...(i === chunks.length - 1 && embeds.length > 0 ? { embeds } : {}),
              ...(shouldReplyTo
                ? { reply: { messageReference: reply_to, failIfNotExists: false } }
                : {}),
            })
            noteSent(sent.id)
            sentIds.push(sent.id)
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          throw new Error(`reply failed after ${sentIds.length} of ${chunks.length} chunk(s) sent: ${msg}`)
        }

        const result =
          sentIds.length === 1
            ? `sent (id: ${sentIds[0]})`
            : `sent ${sentIds.length} parts (ids: ${sentIds.join(', ')})`
        return { content: [{ type: 'text', text: result }] }
      }
      case 'fetch_messages': {
        const ch = await fetchAllowedChannel(args.channel as string)
        const limit = Math.min((args.limit as number) ?? 20, 100)
        const msgs = await ch.messages.fetch({ limit })
        const me = client.user?.id
        const arr = [...msgs.values()].reverse()
        const out =
          arr.length === 0
            ? '(no messages)'
            : arr
                .map(m => {
                  const who = m.author.id === me ? 'me' : m.author.username
                  const atts = m.attachments.size > 0 ? ` +${m.attachments.size}att` : ''
                  // Tool result is newline-joined; multi-line content forges
                  // adjacent rows. History includes ungated senders (no-@mention
                  // messages in an opted-in channel never hit the gate but
                  // still live in channel history).
                  const text = m.content.replace(/[\r\n]+/g, ' ⏎ ')
                  return `[${m.createdAt.toISOString()}] ${who}: ${text}  (id: ${m.id}${atts})`
                })
                .join('\n')
        return { content: [{ type: 'text', text: out }] }
      }
      case 'react': {
        const ch = await fetchAllowedChannel(args.chat_id as string)
        const msg = await ch.messages.fetch(args.message_id as string)
        await msg.react(args.emoji as string)
        return { content: [{ type: 'text', text: 'reacted' }] }
      }
      case 'edit_message': {
        const ch = await fetchAllowedChannel(args.chat_id as string)
        const msg = await ch.messages.fetch(args.message_id as string)
        const edited = await msg.edit(args.text as string)
        return { content: [{ type: 'text', text: `edited (id: ${edited.id})` }] }
      }
      case 'download_attachment': {
        const ch = await fetchAllowedChannel(args.chat_id as string)
        const msg = await ch.messages.fetch(args.message_id as string)
        if (msg.attachments.size === 0) {
          return { content: [{ type: 'text', text: 'message has no attachments' }] }
        }
        const lines: string[] = []
        for (const att of msg.attachments.values()) {
          const path = await downloadAttachment(att)
          const kb = (att.size / 1024).toFixed(0)
          lines.push(`  ${path}  (${safeAttName(att)}, ${att.contentType ?? 'unknown'}, ${kb}KB)`)
        }
        return {
          content: [{ type: 'text', text: `downloaded ${lines.length} attachment(s):\n${lines.join('\n')}` }],
        }
      }
      default:
        return {
          content: [{ type: 'text', text: `unknown tool: ${name}` }],
          isError: true,
        }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      content: [{ type: 'text', text: `${name} failed: ${msg}` }],
      isError: true,
    }
  }
}

// Button-click handler for permission requests. customId is
// `perm:allow:<id>`, `perm:deny:<id>`, or `perm:more:<id>`.
// Security mirrors the text-reply path: allowFrom must contain the sender.
async function handleInteraction(interaction: Interaction): Promise<void> {
  if (interaction.isChatInputCommand()) {
    await handleSlashCommand(interaction).catch(e => process.stderr.write(`discord channel: slash command failed: ${e}\n`))
    return
  }
  if (!interaction.isButton()) return
  const m = /^perm:(allow|deny|more):([a-km-z]{5})$/.exec(interaction.customId)
  if (!m) return
  const access = loadAccess()
  if (!access.allowFrom.includes(interaction.user.id)) {
    await interaction.reply({ content: 'Not authorized.', ephemeral: true }).catch(() => {})
    return
  }
  const [, behavior, request_id] = m

  if (behavior === 'more') {
    const details = pendingPermissions.get(request_id)
    if (!details) {
      await interaction.reply({ content: 'Details no longer available.', ephemeral: true }).catch(() => {})
      return
    }
    const { tool_name, description, input_preview } = details
    let prettyInput: string
    try {
      prettyInput = JSON.stringify(JSON.parse(input_preview), null, 2)
    } catch {
      prettyInput = input_preview
    }
    const expanded =
      `🔐 Permission: ${tool_name}\n\n` +
      `tool_name: ${tool_name}\n` +
      `description: ${description}\n` +
      `input_preview:\n${prettyInput}`
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`perm:allow:${request_id}`)
        .setLabel('Allow')
        .setEmoji('✅')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`perm:deny:${request_id}`)
        .setLabel('Deny')
        .setEmoji('❌')
        .setStyle(ButtonStyle.Danger),
    )
    await interaction.update({ content: expanded, components: [row] }).catch(() => {})
    return
  }

  if (!hooks.permissionVerdict(request_id, behavior as PermissionBehavior)) {
    // 確認を出したセッションがつながっていないか、router が起動し直して届け先を忘れた。ボタンは残して、本人にだけ伝える
    await interaction
      .reply({ content: 'この確認を出したセッションに答えを届けられなかったよ（つながっていない、別のセッションに入れ替わった、受け口が起動し直して届け先が分からない、のどれか）。ターミナルで答えてね。', flags: MessageFlags.Ephemeral })
      .catch(() => {})
    return
  }
  pendingPermissions.delete(request_id)
  const label = behavior === 'allow' ? '✅ Allowed' : '❌ Denied'
  // Replace buttons with the outcome so the same request can't be answered
  // twice and the chat history shows what was chosen.
  await interaction
    .update({ content: `${interaction.message.content}\n\n${label}`, components: [] })
    .catch(() => {})
}

// Slash command → Claude へのスキル呼び出し。送信者は allowFrom に居ること、
// 送信先はチャンネル受信設定（groups）済みか DM であること（reply ツールの出口ゲートと揃える）。
// 3 秒以内に ephemeral で受け付けを返し、結果は Claude が reply ツールで通常のメッセージとして投稿する。
// action 付きのコマンド（/model、/effort、/restart、/voice、embed-command）は Claude に渡さず、channel サーバー自身が処理する。
async function handleSlashCommand(interaction: ChatInputCommandInteraction): Promise<void> {
  const access = loadAccess()
  if (!access.allowFrom.includes(interaction.user.id)) {
    await interaction.reply({ content: 'Not authorized.', flags: MessageFlags.Ephemeral }).catch(() => {})
    return
  }
  const ch = interaction.channel
  const isDM = !interaction.inGuild()
  if (!isDM) {
    const key = ch && 'isThread' in ch && ch.isThread() ? ch.parentId ?? interaction.channelId : interaction.channelId
    if (!resolveGroupPolicy(access, key, interaction.guildId)) {
      await interaction
        .reply({ content: 'このチャンネルは受信設定されていません。/discord-bot:setup-channel か /discord-bot:access group add（サーバー全体なら guild add）で登録してください。', flags: MessageFlags.Ephemeral })
        .catch(() => {})
      return
    }
  }
  const def = findCommand(slashCommands, interaction.commandName)
  if (def?.action === 'model' || def?.action === 'effort') {
    const optName = def.options?.[0]?.name ?? (def.action === 'model' ? 'alias' : 'level')
    const value = interaction.options.getString(optName) ?? ''
    const result = await hooks.sessionControl({ action: def.action, value, chatId: interaction.channelId })
    // NG は本人にだけ、成功は通常のメッセージ（他の人にも見えるほうが分かりやすい）
    await interaction
      .reply(result.ok ? { content: result.message } : { content: result.message, flags: MessageFlags.Ephemeral })
      .catch(() => {})
    if (isDM) dmChannelUsers.set(interaction.channelId, interaction.user.id)
    return
  }
  if (def?.action === 'restart') {
    const raw = (interaction.options.getString('resume') ?? '').trim().toLowerCase()
    const resume = ['yes', 'y', 'true', '1', 'on'].includes(raw)
    const result = await hooks.sessionControl({ action: 'restart', resume, chatId: interaction.channelId })
    await interaction
      .reply(result.ok ? { content: result.message } : { content: result.message, flags: MessageFlags.Ephemeral })
      .catch(() => {})
    if (isDM) dmChannelUsers.set(interaction.channelId, interaction.user.id)
    return
  }
  if (def?.action === 'voice') {
    await handleVoiceCommand(interaction, access.allowFrom).catch(e =>
      process.stderr.write(`discord channel: voice command failed: ${e}\n`),
    )
    return
  }
  if (def?.action === 'embed-command') {
    await handleEmbedCommand(interaction, def).catch(e =>
      process.stderr.write(`discord channel: embed-command failed: ${e}\n`),
    )
    if (isDM) dmChannelUsers.set(interaction.channelId, interaction.user.id)
    return
  }

  const invocation = toSkillInvocation(slashCommands, interaction)
  if (!invocation) {
    await interaction.reply({ content: '未登録のコマンドです。', flags: MessageFlags.Ephemeral }).catch(() => {})
    return
  }
  await interaction.reply({ content: `受け付けたよ: ${invocation}`, flags: MessageFlags.Ephemeral }).catch(() => {})
  if (isDM) dmChannelUsers.set(interaction.channelId, interaction.user.id)
  if ('sendTyping' in (ch ?? {})) {
    void (ch as { sendTyping: () => Promise<void> }).sendTyping().catch(() => {})
  }
  hooks.deliver({
    content: invocation,
    meta: {
      chat_id: interaction.channelId,
      user: interaction.user.username,
      user_id: interaction.user.id,
      ts: interaction.createdAt.toISOString(),
      via: 'slash_command',
      command: interaction.commandName,
    },
  }).catch(err => {
    process.stderr.write(`discord channel: failed to deliver slash command to Claude: ${err}\n`)
  })
}

async function handleInbound(msg: Message): Promise<void> {
  const result = await gate(msg)

  if (result.action === 'drop') return

  if (result.action === 'pair') {
    const lead = result.isResend ? 'Still pending' : 'Pairing required'
    try {
      await msg.reply(
        `${lead} — run in Claude Code:\n\n/discord-bot:access pair ${result.code}`,
      )
    } catch (err) {
      process.stderr.write(`discord channel: failed to send pairing code: ${err}\n`)
    }
    return
  }

  const chat_id = msg.channelId

  if (msg.channel.type === ChannelType.DM) {
    dmChannelUsers.set(chat_id, msg.author.id)
  }

  // Permission-reply intercept: if this looks like "yes xxxxx" for a
  // pending permission request, emit the structured event instead of
  // relaying as chat. The sender is already gate()-approved at this point
  // (non-allowlisted senders were dropped above), so we trust the reply.
  const permMatch = PERMISSION_REPLY_RE.exec(msg.content)
  if (permMatch) {
    const behavior: PermissionBehavior = permMatch[1]!.toLowerCase().startsWith('y') ? 'allow' : 'deny'
    const delivered = hooks.permissionVerdict(permMatch[2]!.toLowerCase(), behavior)
    // 届け先が無かったときは ⚠️ で知らせる（確認を出したセッションがつながっていない）
    const emoji = !delivered ? '⚠️' : behavior === 'allow' ? '✅' : '❌'
    void msg.react(emoji).catch(() => {})
    return
  }

  // Typing indicator — signals "processing" until we reply (or ~10s elapses).
  if ('sendTyping' in msg.channel) {
    void msg.channel.sendTyping().catch(() => {})
  }

  // Ack reaction — lets the user know we're processing. Fire-and-forget.
  const access = result.access
  if (access.ackReaction) {
    void msg.react(access.ackReaction).catch(() => {})
  }

  // Attachments are listed (name/type/size) but not downloaded — the model
  // calls download_attachment when it wants them. Keeps the notification
  // fast and avoids filling inbox/ with images nobody looked at.
  const atts: string[] = []
  for (const att of msg.attachments.values()) {
    const kb = (att.size / 1024).toFixed(0)
    atts.push(`${safeAttName(att)} (${att.contentType ?? 'unknown'}, ${kb}KB)`)
  }

  // Attachment listing goes in meta only — an in-content annotation is
  // forgeable by any allowlisted sender typing that string.
  const content = msg.content || (atts.length > 0 ? '(attachment)' : '')

  hooks.deliver({
    content,
    meta: {
      chat_id,
      message_id: msg.id,
      user: msg.author.username,
      user_id: msg.author.id,
      ts: msg.createdAt.toISOString(),
      ...(atts.length > 0 ? { attachment_count: String(atts.length), attachments: atts.join('; ') } : {}),
    },
  }).catch(err => {
    process.stderr.write(`discord channel: failed to deliver inbound to Claude: ${err}\n`)
  })
}

// voice プロセスからの文字起こしを Claude へ通知する。handleInbound() とは別の薄い経路
// （Discord のテキストメッセージではなく音声由来なので gate() は通さない）。
// 文字起こしの対象は access.allowFrom に載っているユーザーだけ — 無い場合は捨ててログに残す
function notifyVoiceTranscript(t: TranscriptEvent): void {
  const access = loadAccess()
  if (!access.allowFrom.includes(t.userId)) {
    process.stderr.write(`discord channel: voice transcript from unlisted user ${t.userId} dropped\n`)
    return
  }

  // Claude への通知を待たせないため await しない。失敗しても通知は止めず stderr にログを残すだけ
  if (access.voiceEcho !== false) void echoVoiceTranscript(t)

  hooks.deliver({
    content: t.text,
    meta: {
      chat_id: t.channelId,
      user: t.username,
      user_id: t.userId,
      ts: t.endedAt,
      via: 'voice',
    },
  }).catch(err => {
    process.stderr.write(`discord channel: failed to deliver voice transcript to Claude: ${err}\n`)
  })
}

// 文字起こしを、入室中のボイスチャンネル付属のテキストチャットへ Bot が投稿する。
// reply ツールと同じ経路（fetchAllowedChannel の allowActiveVoice 一時許可 → send）を使う
async function echoVoiceTranscript(t: TranscriptEvent): Promise<void> {
  try {
    const ch = await fetchAllowedChannel(t.channelId, { allowActiveVoice: true })
    if (!('send' in ch)) return
    const text = chunk(`🎤 ${t.username}: ${t.text}`, MAX_CHUNK_LIMIT, 'length')[0]
    await ch.send(text)
  } catch (err) {
    process.stderr.write(`discord channel: failed to echo voice transcript: ${err}\n`)
  }
}

let slashCommands: CommandDef[] = []

/** gateway にログインし、Discord からのイベントの受け口を用意する。ログインに失敗したらプロセスを終える */
export function startGateway(token: string, h: GatewayHooks): void {
  hooks = h

  if (!isStatic()) setInterval(checkApprovals, 5000).unref()

  client.on('error', err => {
    process.stderr.write(`discord channel: client error: ${err}\n`)
  })

  client.on('interactionCreate', interaction => {
    void handleInteraction(interaction)
  })

  client.on('messageCreate', msg => {
    if (msg.author.bot) return
    handleInbound(msg).catch(e => process.stderr.write(`discord: handleInbound failed: ${e}\n`))
  })

  client.once('clientReady', c => {
    process.stderr.write(`discord channel: gateway connected as ${c.user.tag}\n`)
    startPresence(c, hooks.claudePid)
    void registerSlashCommands(c).then(defs => { slashCommands = defs })
    // Discord からの /restart で起動し直された場合、依頼元のチャンネルへ完了を伝える（direct のとき）
    hooks.onReady?.()
    // Gateway のボイスイベント中継と、voice プロセスからの transcript の受け口を用意する
    // （voice プロセス自体はまだ起動しない — 起動は join() が呼ばれたとき）
    initVoiceControl(c, notifyVoiceTranscript)
  })

  client.login(token).catch(err => {
    process.stderr.write(`discord channel: login failed: ${err}\n`)
    process.exit(1)
  })
}

/** gateway の接続を閉じる */
export function destroyGateway(): Promise<void> {
  return Promise.resolve(client.destroy())
}
