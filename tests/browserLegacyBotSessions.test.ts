/**
 * A bot's old browser stays out of reach now that bots use in-app tabs (`BrowserSessionManager.legacyBotSession`):
 * a session an older version recorded for a bot (under its keeper, or on its `botbrowser_<botId>` profile, which may
 * still hold the bot's sign-ins until its data is erased) is listed nowhere and answers no call, and nothing opens a
 * bot's old profile again. An ordinary session recorded the same way is unaffected (the control row).
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserSessionManager } from '../src/mms/browser/automation/BrowserSessionManager'
import { ExecutionPolicyService } from '../src/mms/execution/ExecutionPolicyService'
import { BROWSER_AUTOMATION_TOOLS, type BrowserToolContext } from '../src/shared/browser/automation'
import type { BrowserSessionRecord } from '../src/shared/browser/types'

const profileId = '10000000-0000-4000-8000-000000000077'
const THREAD = 'bot-home'
const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const record = (id: string, extra: Partial<BrowserSessionRecord> = {}): BrowserSessionRecord => ({
  id, profileId, threadId: THREAD, persistent: true, backend: 'managed-chromium', browserVersion: '1', generation: 1, lifecycle: 'agent-controlled', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...extra
})

/** The rows: how an older version recorded each session, and whether it is a bot's old browser. */
const ROWS = [
  { name: 'kept by a bot\'s keeper', id: 'sess_kept', stored: { record: record('sess_kept'), owner: { threadId: THREAD, keeper: 'bot-browser' } }, legacy: true },
  { name: 'on a bot\'s old profile', id: 'sess_profile', stored: { record: record('sess_profile', { workspaceId: 'botbrowser_bot-abc' }), owner: { threadId: THREAD } }, legacy: true },
  { name: 'an ordinary session (control)', id: 'sess_plain', stored: { record: record('sess_plain', { persistent: false }), owner: { threadId: THREAD } }, legacy: false }
] as const

async function manager(calls: string[]) {
  const profileRoot = await mkdtemp(join(tmpdir(), 'mousse-legacy-bot-'))
  roots.push(profileRoot)
  mkdirSync(join(profileRoot, 'browser'))
  writeFileSync(join(profileRoot, 'browser', 'automation-sessions.json'), JSON.stringify(ROWS.map((row) => row.stored)))
  return new BrowserSessionManager({ profileId, profileRoot, broker: { call: async (request: { method: string }) => { calls.push(request.method); throw new Error('no worker here') } } as never })
}

function context(): BrowserToolContext {
  const policy = new ExecutionPolicyService().snapshot(profileId, { allowedTools: [...BROWSER_AUTOMATION_TOOLS], allowedCapabilities: ['browser.session', 'browser.observe'], allowedEffects: ['read', 'external'], maxToolCalls: 100, maxElapsedMs: 60_000 })
  return { execution: { profileId, threadId: THREAD, turnId: 'turn', actor: { kind: 'main' }, policySnapshotId: policy.id, source: 'cli', cancellationId: 'turn' }, policy, target: { backend: 'managed-chromium' } }
}

describe('a bot\'s old browser, as an older version recorded it', () => {
  it.each(ROWS)('$name: listed and reachable only when it is not a bot\'s', async (row) => {
    const sessions = await manager([])
    const listed = sessions.listThreadSessions({ profileId, threadId: THREAD }).map((entry) => entry.id)
    expect(listed.includes(row.id)).toBe(!row.legacy)
    expect(sessions.list(context()).map((entry) => entry.id).includes(row.id)).toBe(!row.legacy)
    if (row.legacy) {
      expect(sessions.keptRefusal(row.id)).toMatch(/bot's old browser/)
      expect(() => sessions.trustedSessionScope({ profileId, threadId: THREAD, sessionId: row.id })).toThrow(/bot's old browser/)
      await expect(sessions.close(context(), row.id)).rejects.toMatchObject({ code: 'policy_denied' })
    } else {
      expect(sessions.keptRefusal(row.id)).toBeUndefined()
      expect(sessions.trustedSessionScope({ profileId, threadId: THREAD, sessionId: row.id }).record.id).toBe(row.id)
    }
  })

  it('a bot\'s old profile is never opened again; another named profile goes to the worker', async () => {
    const calls: string[] = []
    const sessions = await manager(calls)
    await expect(sessions.open(context(), { workspaceId: 'botbrowser_bot-abc' })).rejects.toMatchObject({ code: 'policy_denied', message: expect.stringMatching(/bot's old browser/) })
    expect(calls).toEqual([])
    // The control: any other profile is asked of the worker (which this test has not).
    await expect(sessions.open(context(), { workspaceId: 'research' })).rejects.toThrow(/no worker here/)
    expect(calls).toEqual(['session.open'])
  })
})
