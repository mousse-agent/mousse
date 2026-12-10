/**
 * A saved sign-in password typed in a bot's in-app tab: the daemon resolves it only for an in-app session of the bot's
 * own home thread (whose tabs main keeps to the bot's partition), sends the window its value with its one site, and
 * never returns it. A thread that is not a bot's home is refused.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { BrowserBackendRouter, type BrowserBackendPort } from '../../src/mms/browser/BrowserBackendRouter'
import { BrowserSessionManager } from '../../src/mms/browser/automation/BrowserSessionManager'
import { validateAttachedBrowserWorkerRequest } from '../../src/mms/protocol/connectionCommandValidate'
import { BROWSER_AUTOMATION_TOOLS, type BrowserToolContext } from '../../src/shared/browser/automation'
import { ATTACHED_CAPABILITY_DEFAULT } from '../../src/shared/browser/attached'

const profileId = '11111111-1111-4111-8111-111111111111'
const HOME = '33333333-3333-4333-8333-333333333333'
const OTHER = '44444444-4444-4444-8444-444444444444'
const PASSWORD = 'hunter2-private-0123456789'
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function context(threadId: string): BrowserToolContext {
  // A bot's run is unattended; an in-app session of any other thread is a person's own run at the window.
  return { execution: { profileId, threadId, runId: 'run_1', turnId: 'run_1', actor: { kind: 'agent', definitionId: 'bot:bot_1' }, policySnapshotId: 'policy_1', source: threadId === HOME ? 'schedule' : 'gui', cancellationId: 'run_1' },
    policy: { version: 1, id: 'policy_1', profileId, allowedTools: BROWSER_AUTOMATION_TOOLS, allowedCapabilities: ['browser.session', 'browser.observe', 'browser.action', 'browser.extract'], allowedEffects: ['read', 'write', 'external'], approvalEffects: [], maxToolCalls: 100, maxElapsedMs: 60_000, maxArtifactBytes: 1024 },
    target: { backend: 'electron-attached', uiTabId: 'bot_tab' } }
}

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-bot-sign-in-')); roots.push(root)
  const attached = { call: vi.fn<BrowserBackendPort['call']>(async (sent) => {
    // The window's command boundary checks every request the daemon sends.
    validateAttachedBrowserWorkerRequest(sent)
    return { version: 1, id: sent.id, ok: true, result: sent.method === 'session.open' ? {
      session: { id: 'session_1', profileId, threadId: sent.params.threadId, runId: 'run_1', backend: 'electron-attached', persistent: false, browserVersion: 'fixture', generation: 1, lifecycle: 'agent-controlled', controlLeaseId: 'lease_1', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' },
      capabilities: ATTACHED_CAPABILITY_DEFAULT
    } : { requestId: 'req', outcome: 'verified', dispatched: true, artifactIds: [] } }
  }) }
  const managed = { call: vi.fn<BrowserBackendPort['call']>() }
  const used = vi.fn()
  const sessions = new BrowserSessionManager({ profileId, profileRoot: root, broker: new BrowserBackendRouter({ profileId, managed, attached }),
    botHomeThread: (threadId) => threadId === HOME,
    signInSecrets: { resolve: ({ name }) => { if (name !== 'SITE_PASSWORD') throw new Error(`no secret named ${name}`); return { value: PASSWORD, origin: 'https://accounts.example.com', used } } } })
  const fill = async (threadId: string) => {
    const opened = await sessions.open(context(threadId), {})
    return sessions.act(context(threadId), { sessionId: opened.session!.id, tabId: 'tab_1', generation: 1, observationId: 'obs_1', controlLeaseId: 'lease_1',
      action: { type: 'fill', target: { kind: 'ref', ref: 'el_1' }, text: '', secret: 'SITE_PASSWORD' } })
  }
  return { sessions, attached, used, fill }
}

it('types it in the bot\'s own in-app tab, sending the window its value and site only, and never returning it', async () => {
  const f = fixture()
  const result = await f.fill(HOME)
  const act = f.attached.call.mock.calls.map(([sent]) => sent).find((sent) => sent.method === 'act')!
  expect(act.params.action).toMatchObject({ type: 'fill', secret: 'SITE_PASSWORD', text: PASSWORD, signInOrigin: 'https://accounts.example.com' })
  expect(f.used).toHaveBeenCalledOnce()
  expect(JSON.stringify(result)).not.toContain(PASSWORD)
  await f.sessions.closeAll()
})

it('refuses it in an in-app tab of a thread that is not a bot\'s home', async () => {
  const f = fixture()
  const refused = await f.fill(OTHER).then(() => undefined, (error: Error) => error)
  expect(refused?.message).toMatch(/only in a bot's own browser/)
  expect(refused?.message).not.toContain(PASSWORD)
  expect(f.attached.call.mock.calls.some(([sent]) => sent.method === 'act')).toBe(false)
  expect(f.used).not.toHaveBeenCalled()
  await f.sessions.closeAll()
})

it('lets only a bot\'s home thread open an in-app tab without a person\'s run', async () => {
  const f = fixture()
  const unattended = { ...context(OTHER), execution: { ...context(OTHER).execution, source: 'schedule' as const } }
  await expect(f.sessions.open(unattended, {})).rejects.toThrow(/requires managed Chromium/)
  await expect(f.sessions.open(context(HOME), {})).resolves.toMatchObject({ session: { backend: 'electron-attached' } })
  await f.sessions.closeAll()
})
