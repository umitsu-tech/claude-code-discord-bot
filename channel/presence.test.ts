import { describe, expect, test } from 'bun:test'
import { agentsEnabled, buildPresence, countWorkingAgents, hasChannelArg, isChannelSession, type Dump } from './presence'

describe('countWorkingAgents', () => {
  test('counts background sessions that are working or blocked', () => {
    const agents = [
      { kind: 'background', state: 'working', status: 'busy' },
      { kind: 'background', state: 'blocked', status: 'waiting' },
      { kind: 'background', state: 'done', status: 'idle' },
      { kind: 'background', state: 'failed' },
      { kind: 'background', state: 'stopped' },
      { kind: 'interactive', status: 'busy' },
      { kind: 'interactive', state: 'working' },
    ]
    expect(countWorkingAgents(agents)).toBe(2)
  })

  test('returns 0 for an empty list and null for output that is not a list', () => {
    expect(countWorkingAgents([])).toBe(0)
    expect(countWorkingAgents({ sessions: [] })).toBeNull()
    expect(countWorkingAgents(null)).toBeNull()
  })

  test('ignores entries that are not objects', () => {
    expect(countWorkingAgents([null, 'background', 3, { kind: 'background', state: 'working' }])).toBe(1)
  })
})

describe('hasChannelArg', () => {
  test('accepts a claude that got this plugin through --channels', () => {
    for (const argv of [
      ['claude', '--channels', 'plugin:discord-bot@ryuki-plugins', '--permission-mode', 'auto', '--continue'],
      ['claude', '--resume', 'abc', '--channels', 'plugin:discord-bot@ryuki-plugins'],
      ['claude', '--channels=plugin:discord-bot@ryuki-plugins'],
      ['claude', '--channels', 'server:webhook', 'plugin:telegram@x', 'plugin:discord-bot@ryuki-plugins'],
      ['claude', '--dangerously-load-development-channels', 'plugin:discord-bot@ryuki-plugins'],
    ]) {
      expect(hasChannelArg(argv)).toBe(true)
    }
  })

  test('rejects a claude without it', () => {
    for (const argv of [
      ['claude', 'agents', '--json'],
      ['claude', 'ls'],
      ['claude', '--channels', 'plugin:discord@claude-plugins-official'],
      ['claude', '--channels', 'plugin:discord-bot-fork@x'],
      ['claude', '--channels', 'plugin:telegram@x', '--plugin-dir', 'plugin:discord-bot@x'],
      ['claude', '-p', 'plugin:discord-bot@ryuki-plugins'],
    ]) {
      expect(hasChannelArg(argv)).toBe(false)
    }
  })

  test('does not take text inside a prompt for the option', () => {
    const text = 'claude --channels plugin:discord-bot@ryuki-plugins の使い方を説明して'
    expect(hasChannelArg(['claude', '-p', text])).toBe(false)
    expect(hasChannelArg(['claude', '--', '--channels', 'plugin:discord-bot@ryuki-plugins'])).toBe(false)
  })
})

describe('isChannelSession', () => {
  test('treats a claude it cannot look up as a channel session', () => {
    expect(isChannelSession(null)).toBe(true)
    expect(isChannelSession(2 ** 22 + 1)).toBe(true) // PID の上限より大きいので、いつも見つからない
  })
})

describe('agentsEnabled', () => {
  test('is off unless set to an on value', () => {
    expect(agentsEnabled(undefined)).toBe(false)
    expect(agentsEnabled('')).toBe(false)
    expect(agentsEnabled('off')).toBe(false)
    expect(agentsEnabled('0')).toBe(false)
    for (const v of ['on', 'ON', 'true', 'yes', '1', ' on ']) expect(agentsEnabled(v)).toBe(true)
  })
})

describe('buildPresence', () => {
  const dump: Dump = {
    context_window: { used_percentage: 53, total_input_tokens: 106_000, context_window_size: 200_000 },
    rate_limits: { five_hour: { used_percentage: 46 }, seven_day: { used_percentage: 17 } },
  }

  test('appends the number of working sessions after the usage', () => {
    expect(buildPresence(dump, 2).line1).toBe('ctx 53% · 5h 46% · 7d 17% · 作業 2')
  })

  test('shows nothing extra for 0, unknown, or no argument', () => {
    for (const agents of [0, null, undefined]) {
      expect(buildPresence(dump, agents).line1).toBe('ctx 53% · 5h 46% · 7d 17%')
    }
  })

  test('does not add the count when there is no session dump', () => {
    expect(buildPresence(null, 3).line1).toBe('Claude セッションなし')
  })
})
