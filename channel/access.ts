/**
 * access.ts — 置き場（DISCORD_STATE_DIR）の .env と access.json を扱う。
 *
 * server.ts から切り出したもの。元は anthropics/claude-plugins-official の external_plugins/discord
 * (version 0.0.4, Copyright (c) Anthropic, Apache License 2.0。./LICENSE を参照)。
 * 変更点は server.ts の先頭のコメントにまとめてある。
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync, realpathSync, chmodSync } from 'fs'
import { homedir } from 'os'
import { join, sep } from 'path'

export const STATE_DIR = process.env.DISCORD_STATE_DIR ?? join(homedir(), '.claude', 'channels', 'discord')
export const ACCESS_FILE = join(STATE_DIR, 'access.json')
export const APPROVED_DIR = join(STATE_DIR, 'approved')
export const ENV_FILE = join(STATE_DIR, '.env')
export const INBOX_DIR = join(STATE_DIR, 'inbox')

/**
 * Load ~/.claude/channels/discord/.env into process.env. Real env wins.
 * Plugin-spawned servers don't get an env block — this is where the token lives.
 * import の時点では読まない（読み込む順番を今までと同じにするため、起動する側が呼ぶ）
 */
export function loadEnvFile(): void {
  try {
    // Token is a credential — lock to owner. No-op on Windows (would need ACLs).
    chmodSync(ENV_FILE, 0o600)
    for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
      const m = line.match(/^(\w+)=(.*)$/)
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
    }
  } catch {}
}

export type PendingEntry = {
  senderId: string
  chatId: string // DM channel ID — where to send the approval confirm
  createdAt: number
  expiresAt: number
  replies: number
}

export type GroupPolicy = {
  requireMention: boolean
  allowFrom: string[]
}

export type Access = {
  dmPolicy: 'pairing' | 'allowlist' | 'disabled'
  allowFrom: string[]
  /** Keyed on channel ID (snowflake), not guild ID. One entry per guild channel. */
  groups: Record<string, GroupPolicy>
  /** ギルド単位の既定。groups に個別登録の無いチャンネルはこれに従う（groups が優先）。無ければ捨てる */
  guilds: Record<string, GroupPolicy>
  pending: Record<string, PendingEntry>
  mentionPatterns?: string[]
  // delivery/UX config — optional, defaults live in the reply handler
  /** Emoji to react with on receipt. Empty string disables. Unicode char or custom emoji ID. */
  ackReaction?: string
  /** Which chunks get Discord's reply reference when reply_to is passed. Default: 'first'. 'off' = never thread. */
  replyToMode?: 'off' | 'first' | 'all'
  /** Max chars per outbound message before splitting. Default: 2000 (Discord's hard cap). */
  textChunkLimit?: number
  /** Split on paragraph boundaries instead of hard char count. */
  chunkMode?: 'length' | 'newline'
  /** ボイス文字起こしを VC のテキストチャットへ自動投稿するか。既定（未指定）は有効。 */
  voiceEcho?: boolean
}

function defaultAccess(): Access {
  return {
    dmPolicy: 'pairing',
    allowFrom: [],
    groups: {},
    guilds: {},
    pending: {},
  }
}

// reply's files param takes any path. .env is ~60 bytes and ships as an
// upload. Claude can already Read+paste file contents, so this isn't a new
// exfil channel for arbitrary paths — but the server's own state is the one
// thing Claude has no reason to ever send.
export function assertSendable(f: string): void {
  let real, stateReal: string
  try {
    real = realpathSync(f)
    stateReal = realpathSync(STATE_DIR)
  } catch { return } // statSync will fail properly; or STATE_DIR absent → nothing to leak
  const inbox = join(stateReal, 'inbox')
  if (real.startsWith(stateReal + sep) && !real.startsWith(inbox + sep)) {
    throw new Error(`refusing to send channel state: ${f}`)
  }
}

function readAccessFile(): Access {
  try {
    const raw = readFileSync(ACCESS_FILE, 'utf8')
    const parsed = JSON.parse(raw) as Partial<Access>
    return {
      dmPolicy: parsed.dmPolicy ?? 'pairing',
      allowFrom: parsed.allowFrom ?? [],
      groups: parsed.groups ?? {},
      guilds: parsed.guilds ?? {},
      pending: parsed.pending ?? {},
      mentionPatterns: parsed.mentionPatterns,
      ackReaction: parsed.ackReaction,
      replyToMode: parsed.replyToMode,
      textChunkLimit: parsed.textChunkLimit,
      chunkMode: parsed.chunkMode,
      voiceEcho: parsed.voiceEcho,
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultAccess()
    try { renameSync(ACCESS_FILE, `${ACCESS_FILE}.corrupt-${Date.now()}`) } catch {}
    process.stderr.write(`discord: access.json is corrupt, moved aside. Starting fresh.\n`)
    return defaultAccess()
  }
}

let staticMode = false
let bootAccess: Access | null = null

/** DISCORD_ACCESS_MODE=static か。initAccess() のあとで意味を持つ */
export function isStatic(): boolean {
  return staticMode
}

/**
 * 起動時に loadEnvFile() のあとで 1 回呼ぶ（.env に書いた DISCORD_ACCESS_MODE も効くように）。
 * In static mode, access is snapshotted at boot and never re-read or written.
 * Pairing requires runtime mutation, so it's downgraded to allowlist with a
 * startup warning — handing out codes that never get approved would be worse.
 */
export function initAccess(): void {
  staticMode = process.env.DISCORD_ACCESS_MODE === 'static'
  if (!staticMode) return
  const a = readAccessFile()
  if (a.dmPolicy === 'pairing') {
    process.stderr.write(
      'discord channel: static mode — dmPolicy "pairing" downgraded to "allowlist"\n',
    )
    a.dmPolicy = 'allowlist'
  }
  a.pending = {}
  bootAccess = a
}

export function loadAccess(): Access {
  return bootAccess ?? readAccessFile()
}

export function saveAccess(a: Access): void {
  if (staticMode) return
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
  const tmp = ACCESS_FILE + '.tmp'
  writeFileSync(tmp, JSON.stringify(a, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, ACCESS_FILE)
}

export function pruneExpired(a: Access): boolean {
  const now = Date.now()
  let changed = false
  for (const [code, p] of Object.entries(a.pending)) {
    if (p.expiresAt < now) {
      delete a.pending[code]
      changed = true
    }
  }
  return changed
}

/** チャンネルの受信設定を解決する。個別登録（groups）が優先、無ければギルドの既定（guilds）、どちらも無ければ undefined */
export function resolveGroupPolicy(access: Access, channelKey: string, guildId: string | null | undefined): GroupPolicy | undefined {
  return access.groups[channelKey] ?? (guildId ? access.guilds[guildId] : undefined)
}
