/**
 * A bot asks its owner to act in its own browser (`browser_request_human`, `BotTabs.requestHuman`), in its in-app tab
 * or its browser without a window, and only there. While the ask is open, the bot's list entry and its browser view
 * carry the reason it gave (`asks`, as a thread's view cuts it); it ends when the owner takes control, when the bot acts
 * on its browser again, when its run is stopped, when the owner hands it back and when the tab closes. A run that ends
 * while its ask is open keeps its browser for the owner. Each start and end tells the bots list.
 *
 * The browser here is scripted at the browser service's surface: a session's record as the session manager keeps it
 * (lifecycle and `humanHandoff`), which is what the views and `BotTabs` read. What main and the worker do with the
 * handoff is not exercised here.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_ASK_OWN_ONLY, BotTabs, type BotTabsBrowser } from '../../src/mms/bots/browser/BotTabs'
import type { BrowserAutomationTool, BrowserToolContext, BrowserToolResult } from '../../src/shared/browser/automation'
import { browserAskOf } from '../../src/shared/browser/threadView'
import type { BrowserSessionRecord } from '../../src/shared/browser/types'

const PROFILE = '22222222-2222-4222-8222-222222222222'
const HOME = '33333333-3333-4333-8333-333333333333'
const BOT = 'bot_1'
const SETTLE_MS = 20
const settle = () => new Promise((resolve) => setTimeout(resolve, SETTLE_MS * 4))
const REASON = 'Type the code your bank texted you, then hand the page back.'

type Kind = 'in-app' | 'headless'

/** The browser service as `BotTabs` uses it, with sessions kept the way the session manager keeps their records. */
function scriptedBrowser(kind: Kind) {
  const records = new Map<string, BrowserSessionRecord>()
  const listeners = new Set<(homeThreadId: string) => void>()
  const calls: Array<{ name: string; sessionId?: unknown }> = []
  const controls: Array<{ sessionId: string; owner: string }> = []
  const closed: string[] = []
  let held = false
  let serial = 0
  let threadAsks: string | undefined
  let shown: string | undefined
  let controlFails = false
  const expiredListeners = new Set<(threadId: string) => void>()
  const tabs =kind === 'in-app' ? [{ uiTabId: 'tab_bank', front: true, blank: false, kept: false, page: { title: 'Bank', site: 'bank.example.com' } }] : []
  const now = () => new Date().toISOString()
  const browser = {
    windowPresent: () => kind === 'in-app',
    botTabs: () => tabs.map((tab) => tab.uiTabId),
    botTabStates: () => tabs.map((tab) => ({ ...tab })),
    onBotTabsChanged: (listener: (homeThreadId: string) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    waitForBotTab: async () => 'tab_bank',
    dispatch: async (context: BrowserToolContext, name: BrowserAutomationTool, args?: Record<string, unknown>): Promise<BrowserToolResult> => {
      calls.push({ name, sessionId: args?.sessionId })
      if (name === 'browser_open') {
        const id = `session_${++serial}`
        records.set(id, { id, profileId: PROFILE, threadId: HOME, runId: context.execution.runId, persistent: false,
          backend: context.target?.backend === 'electron-attached' ? 'electron-attached' : 'managed-chromium', browserVersion: '1', generation: 1, lifecycle: 'ready', createdAt: now(), updatedAt: now() })
        return { ok: true, value: { session: { id } as never, observation: { sessionId: id, tabId: 'page_1', url: typeof args?.url === 'string' ? args.url : 'https://bank.example.com/login?next=/home', title: typeof args?.url === 'string' && !args.url.includes('bank') ? 'News' : 'Bank', warnings: [] } as never } }
      }
      const record = records.get(String(args?.sessionId))
      if (!record || record.lifecycle === 'closed') return { ok: false, error: { code: 'session_closed', message: 'Session closed' } }
      if (name === 'browser_request_human') {
        record.lifecycle = 'human-controlled'
        record.humanHandoff = { requestId: 'handoff_1', reason: String(args?.reason), state: 'waiting-human', createdAt: now(), updatedAt: now() } as never
        return { ok: true, value: { handoff: { requestId: 'handoff_1', state: 'waiting-human' } } }
      }
      if (record.lifecycle === 'human-controlled') return { ok: false, error: { code: 'human_controlled', message: 'The person holds this tab' } }
      return { ok: true, value: { action: { requestId: 'a', outcome: 'succeeded', dispatched: true, artifactIds: [] } as never } }
    },
    sessions: {
      threadOf: () => HOME,
      listThreadSessions: () => [...records.values()].map((record) => ({ ...record })),
      control: async (_context: BrowserToolContext, sessionId: string, owner: 'agent' | 'human') => {
        controls.push({ sessionId, owner })
        if (controlFails) throw new Error('The browser did not answer')
        const record = records.get(sessionId)!
        record.lifecycle = owner === 'agent' ? 'agent-controlled' : 'human-controlled'
        if (owner === 'agent' && record.humanHandoff) record.humanHandoff = { ...record.humanHandoff, state: 'resumed' } as never
        return { session: { ...record } }
      },
      close: async (_context: BrowserToolContext, sessionId: string) => {
        closed.push(sessionId)
        const record = records.get(sessionId)
        if (record) {
          record.lifecycle = 'closed'
          if (record.humanHandoff) record.humanHandoff = { ...record.humanHandoff, state: 'closed' } as never
        }
        return {}
      }
    },
    views: {
      held: () => held,
      inAppHeld: () => held,
      onHoldExpired: (listener: (threadId: string) => void) => { expiredListeners.add(listener); return () => { expiredListeners.delete(listener) } },
      // As `ThreadBrowsers` tells it: the ask of the session the view shows (the newest unless set), cut and hidden while
      // held. A thread agent's ask (`threadAsks`) never stands in for the bot's.
      view: async () => {
        const record = records.get(shown ?? [...records.keys()].pop() ?? '')
        const asks = threadAsks ?? browserAskOf(record, held)
        return { open: true, control: 'bot' as const, ...(asks !== undefined ? { asks } : {}), problem: { kind: 'needs-you', reason: 'sign-in' } }
      },
      hold: async () => ({ browser: { open: true, control: 'owner' as const } }),
      close: async () => ({ open: false, control: 'bot' as const })
    },
    artifacts: {}
  }
  return {
    browser: browser as unknown as BotTabsBrowser, records, calls, controls, closed, tabs,
    setHeld: (on: boolean) => { held = on },
    setThreadAsks: (text: string | undefined) => { threadAsks = text },
    setShown: (sessionId: string | undefined) => { shown = sessionId },
    setControlFails: (on: boolean) => { controlFails = on },
    // A view's hold ran out (its window went away): the browser is the agent's again.
    expireHold: () => { held = false; for (const listener of expiredListeners) listener(HOME) },
    tabsChanged: () => { for (const listener of listeners) listener(HOME) }
  }
}

function harness(kind: Kind) {
  const b = scriptedBrowser(kind)
  const said: string[] = []
  const tabs = new BotTabs({ profileId: PROFILE, browser: () => b.browser, homeThread: () => HOME, botOfHomeThread: () => BOT, listedSettleMs: SETTLE_MS })
  tabs.setSetup({ status: async () => ({ availability: 'ready' }) as never, install: async () => ({}) })
  tabs.setChanged((botId) => { said.push(botId) })
  tabs.setNotice(() => {})
  const run =(activationId: string, runId: string) => {
    const turn = tabs.turn({ botId: BOT, activationId, lane: 'work', homeThreadId: HOME, runId, signal: new AbortController().signal })!
    const context: BrowserToolContext = { execution: turn.binding.execution, policy: turn.binding.policy }
    return (name: BrowserAutomationTool, args: Record<string, unknown> = {}) => turn.runtime.dispatch(context, name, args)
  }
  const asks = () => tabs.listed(BOT)?.asks
  return { ...b, tabs, said, run, asks }
}

describe.each(['in-app', 'headless'] as const)('a bot asks its owner to step in, in its %s browser', (kind) => {
  let h: ReturnType<typeof harness>
  beforeEach(() => { h = harness(kind) })
  afterEach(async () => { await h.tabs.dispose() })

  async function asked() {
    const call = h.run('act_1', 'run_1')
    const opened = await call('browser_open', kind === 'in-app' ? {} : { url: 'https://bank.example.com/login' })
    const sessionId = opened.session!.id
    await settle()
    h.said.length = 0
    const answer = await call('browser_request_human', { sessionId, reason: REASON })
    await settle()
    return { call, sessionId, answer }
  }

  it('refuses a session that is not its run\'s own', async () => {
    const call = h.run('act_1', 'run_1')
    await call('browser_open', kind === 'in-app' ? {} : { url: 'https://bank.example.com/' })
    await expect(call('browser_request_human', { sessionId: 'session_of_a_thread', reason: REASON })).rejects.toThrow(BOT_ASK_OWN_ONLY)
    expect(h.calls.map((entry) => entry.name)).not.toContain('browser_request_human')
    expect(h.asks()).toBeUndefined()
  })
})
