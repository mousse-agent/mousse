import { expect, it } from 'vitest'
import { snapshotBrowserExecutionBinding } from '../../src/mms/orchestrator/browser/binding'
import { browserTools } from '../../src/mms/run/mcp/appTools/browser'
import type { AppToolHost } from '../../src/mms/run/mcp/appTools/host'
import { ExecutionPolicyService } from '../../src/mms/execution/ExecutionPolicyService'
import { BROWSER_AUTOMATION_TOOLS } from '../../src/shared/browser/automation'
import type { BrowserRuntimePort } from '../../src/shared/browser/runtime'

// The app tool a bot's browser_act goes through: a fill that names a saved password runs only for a bot's turn that may
// use its secrets, and what any bot's browser call returns is masked with the bot's secrets (a page may show a value).
// The browser is a stand-in that shows the secret on the page it returns.

const PASSWORD = 'correct-horse-battery-staple'
const profileId = '22222222-2222-4222-8222-222222222222'

function world() {
  const dispatched: string[] = []
  const runtime: BrowserRuntimePort = {
    resolveTarget: () => ({ backend: 'managed-chromium' }),
    requestAccess: async () => 'already-allowed',
    dispatch: async (_context, name) => (dispatched.push(name), { action: { requestId: 'r', outcome: 'verified', dispatched: true, artifactIds: [], message: `page says ${PASSWORD}` } } as never)
  }
  const host = {
    browserRuntime: () => runtime,
    secrets: () => ({ masker: (threadId: string) => threadId === 'bot-home' ? (text: string) => text.replaceAll(PASSWORD, '[secret]') : undefined })
  } as unknown as AppToolHost
  const act = browserTools(host).find((tool) => tool.name === 'browser_act')!
  const policy = new ExecutionPolicyService().snapshot(profileId, { allowedTools: [...BROWSER_AUTOMATION_TOOLS], allowedCapabilities: ['browser.session', 'browser.observe', 'browser.action', 'browser.extract', 'browser.task'], allowedEffects: ['read', 'external'], maxToolCalls: 50, maxElapsedMs: 60_000 })
  const browser = snapshotBrowserExecutionBinding({ execution: { profileId, threadId: 'bot-home', turnId: 'run-1', actor: { kind: 'agent', definitionId: 'bot:b' }, policySnapshotId: policy.id, source: 'schedule', cancellationId: 'run-1' }, policy, mode: 'structured', vision: false })
  const call = (action: Record<string, unknown>, bot?: { appTools: string[] }) => act.handler(
    { sessionId: 's', tabId: 't', generation: 1, observationId: 'o', controlLeaseId: 'l', action },
    { turn: { browser, ...(bot ? { bot: { appTools: new Set(bot.appTools) } } : {}) }, signal: new AbortController().signal } as never
  )
  return { call, dispatched }
}

const fill = { type: 'fill', target: { kind: 'ref', ref: 'el_1' }, secret: 'SITE_PASSWORD' }

it.each([
  ['a thread agent', undefined, /Only a bot types a saved password/],
  ['a bot turn without its secrets (not for its owner)', { appTools: ['browser_act'] }, /only in your chat or work for your owner/]
])('%s is refused a saved password before the browser is called', async (_who, bot, refusal) => {
  const { call, dispatched } = world()
  const result = await call(fill, bot)
  expect(result.isError).toBe(true)
  expect(result.text).toMatch(refusal)
  expect(dispatched).toEqual([])
})

it('a bot turn that may use its secrets fills it, and what comes back is masked', async () => {
  const { call, dispatched } = world()
  const result = await call(fill, { appTools: ['browser_act', 'secret_request'] })
  expect(dispatched).toEqual(['browser_act'])
  expect(result.isError).toBeFalsy()
  expect(result.text).toContain('page says [secret]')
  expect(result.text).not.toContain(PASSWORD)
  // Masked for any of the bot's browser calls, not only a fill with a secret.
  expect((await call({ type: 'click', target: { kind: 'ref', ref: 'el_2' } }, { appTools: ['browser_act'] })).text).not.toContain(PASSWORD)
})
