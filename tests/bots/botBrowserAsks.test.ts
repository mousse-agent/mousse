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
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_ASK_OWN_ONLY, BOT_ASK_SENT, BotTabs, type BotTabsBrowser } from '../../src/mms/bots/browser/BotTabs'
import { botsFeedSource } from '../../src/mms/bridge/remote/BotStreamSources'
import { BOT_BROWSER_TOOLS } from '../../src/shared/bots/personal/manifest'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { BrowserAutomationTool, BrowserToolContext, BrowserToolResult } from '../../src/shared/browser/automation'
import { MAX_BROWSER_VIEW_ASK_CHARS, browserAskOf } from '../../src/shared/browser/threadView'
import type { BrowserSessionRecord } from '../../src/shared/browser/types'
import type { BotReachPort } from '../../src/mms/protocol/botReachPort'
import { botFixture, createBot, type BotFixture } from './botFixture'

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

  it('hands its own session over, is told to say so in its reply and end its turn, and its entry and view carry the reason', async () => {
    expect(BOT_BROWSER_TOOLS).toContain('browser_request_human')
    const { answer } = await asked()
    expect(answer.handoff).toEqual({ requestId: 'handoff_1', state: 'waiting-human', message: BOT_ASK_SENT })
    expect(BOT_ASK_SENT).toMatch(/reply/)
    expect(h.asks()).toBe(REASON)
    expect(h.tabs.listed(BOT)).toMatchObject({ site: 'bank.example.com', asks: REASON })
    expect((await h.tabs.view(BOT)).asks).toBe(REASON)
    expect(h.said).toEqual([BOT])
  })

  it('refuses a session that is not its run\'s own', async () => {
    const call = h.run('act_1', 'run_1')
    await call('browser_open', kind === 'in-app' ? {} : { url: 'https://bank.example.com/' })
    await expect(call('browser_request_human', { sessionId: 'session_of_a_thread', reason: REASON })).rejects.toThrow(BOT_ASK_OWN_ONLY)
    expect(h.calls.map((entry) => entry.name)).not.toContain('browser_request_human')
    expect(h.asks()).toBeUndefined()
  })

  it('cuts a long reason as a thread\'s view does', async () => {
    const call = h.run('act_1', 'run_1')
    const sessionId = (await call('browser_open', {})).session!.id
    await call('browser_request_human', { sessionId, reason: 'x'.repeat(1_000) })
    expect(h.asks()).toBe('x'.repeat(MAX_BROWSER_VIEW_ASK_CHARS))
  })

  it.skipIf(kind === 'in-app')('names the page of the session it asked about, not the one its run opened last', async () => {
    const call = h.run('act_1', 'run_1')
    const bank = (await call('browser_open', { url: 'https://bank.example.com/login' })).session!.id
    await call('browser_open', { url: 'https://news.example.org/today' })
    await settle()
    expect(h.tabs.listed(BOT)).toEqual({ title: 'News', site: 'news.example.org' })
    await call('browser_request_human', { sessionId: bank, reason: REASON })
    await settle()
    expect(h.tabs.listed(BOT)).toEqual({ title: 'Bank', site: 'bank.example.com', asks: REASON })
  })

  it('ends when the owner takes control, and the list hears it', async () => {
    await asked()
    h.said.length = 0
    h.setHeld(true)
    await h.tabs.hold(BOT, 'view_1', { op: 'take' } as never)
    await settle()
    expect(h.asks()).toBeUndefined()
    expect((await h.tabs.view(BOT)).asks).toBeUndefined()
    expect(h.said).toEqual([BOT])
  })

  it('ends when the run acts on its browser again: the browser is the bot\'s again', async () => {
    const { call, sessionId } = await asked()
    h.said.length = 0
    const acted = await call('browser_act', { sessionId, tabId: 'page_1', action: { type: 'click' } })
    expect(acted.action?.outcome).toBe('succeeded')
    expect(h.controls).toEqual([{ sessionId, owner: 'agent' }])
    await settle()
    expect(h.asks()).toBeUndefined()
    expect(h.said).toEqual([BOT])
  })

  it('outlives its run\'s end for the owner, and ends when the bot\'s next run acts on its browser', async () => {
    const { sessionId } = await asked()
    h.tabs.activationEnded({ botId: BOT, activationId: 'act_1' })
    await settle()
    expect(h.closed).toEqual([])
    expect(h.asks()).toBe(REASON)
    h.said.length = 0
    await h.run('act_2', 'run_2')('browser_open', kind === 'in-app' ? {} : { url: 'https://bank.example.com/' })
    await settle()
    expect(h.closed).toContain(sessionId)
    expect(h.asks()).toBeUndefined()
    expect(h.said).toContain(BOT)
  })

  it('ends with its run when the run is stopped', async () => {
    const { sessionId } = await asked()
    h.said.length = 0
    h.tabs.activationEnded({ botId: BOT, activationId: 'act_1', stopped: true })
    await settle()
    expect(h.closed).toEqual([sessionId])
    expect(h.asks()).toBeUndefined()
    expect(h.said).toEqual([BOT])
  })

  it('ends when the owner stops the run after it ended with its ask open', async () => {
    const { sessionId } = await asked()
    h.tabs.activationEnded({ botId: BOT, activationId: 'act_1' })
    await settle()
    expect(h.asks()).toBe(REASON)
    h.said.length = 0
    h.tabs.activationEnded({ botId: BOT, activationId: 'act_1', stopped: true })
    await settle()
    expect(h.closed).toEqual([sessionId])
    expect(h.asks()).toBeUndefined()
    expect(h.said).toEqual([BOT])
  })

  it('a view\'s hold that runs out tells the list, and a waiting run whose page was handed back lets go of it', async () => {
    const { sessionId } = await asked()
    h.tabs.activationEnded({ botId: BOT, activationId: 'act_1' })
    h.setHeld(true)
    await settle()
    expect(h.asks()).toBeUndefined()
    h.said.length = 0
    // Its window went away while the owner held the page, which they had handed back: the run lets go of it.
    const record = h.records.get(sessionId)!
    record.lifecycle = 'agent-controlled'
    record.humanHandoff = { ...record.humanHandoff!, state: 'resumed' } as never
    h.expireHold()
    await settle()
    expect(h.said).toContain(BOT)
    expect(h.closed).toEqual([sessionId])
  })

  it('keeps the ask when giving the browser back fails, and tries again at the next action', async () => {
    const { call, sessionId } = await asked()
    h.setControlFails(true)
    await expect(call('browser_act', { sessionId, tabId: 'page_1', action: { type: 'click' } })).rejects.toThrow()
    await settle()
    expect(h.asks()).toBe(REASON)
    h.setControlFails(false)
    await call('browser_act', { sessionId, tabId: 'page_1', action: { type: 'click' } })
    await settle()
    expect(h.controls).toEqual([{ sessionId, owner: 'agent' }, { sessionId, owner: 'agent' }])
    expect(h.asks()).toBeUndefined()
  })

  it('shows its ask in the view only over the page it asked about', async () => {
    const { call, sessionId } = await asked()
    const other = (await call('browser_open', kind === 'in-app' ? {} : { url: 'https://news.example.com/' })).session!.id
    // `browser_open` ends this run's asks: ask again, then the view follows the other session.
    await call('browser_request_human', { sessionId, reason: REASON })
    h.setShown(other)
    expect((await h.tabs.view(BOT)).asks).toBeUndefined()
    expect(h.asks()).toBe(REASON)
    h.setShown(sessionId)
    expect((await h.tabs.view(BOT)).asks).toBe(REASON)
  })

  it('ends when the owner hands it back after the run ended, and the waiting run lets go of its browser', async () => {
    const { sessionId } = await asked()
    h.tabs.activationEnded({ botId: BOT, activationId: 'act_1' })
    await settle()
    h.said.length = 0
    // Resume agent in the Browser panel: the session is the agent's again, and the window's report says so.
    const record = h.records.get(sessionId)!
    record.lifecycle = 'agent-controlled'
    record.humanHandoff = { ...record.humanHandoff!, state: 'resumed' } as never
    h.tabsChanged()
    await settle()
    expect(h.asks()).toBeUndefined()
    expect(h.closed).toEqual([sessionId])
    expect(h.said.length).toBeGreaterThan(0)
  })

  it('ends when the tab closes', async () => {
    const { sessionId } = await asked()
    h.said.length = 0
    // The tab (and its session with it) closes: the owner closed it, or the page did.
    h.records.get(sessionId)!.lifecycle = 'closed'
    h.tabs.length = 0
    h.tabsChanged()
    await settle()
    expect(h.asks()).toBeUndefined()
    expect(h.said).toEqual([BOT])
  })

  it('is never set by a page\'s problem or a thread\'s ask, only by its own request', async () => {
    const call = h.run('act_1', 'run_1')
    await call('browser_open', kind === 'in-app' ? {} : { url: 'https://bank.example.com/' })
    h.setThreadAsks('A thread agent\'s ask')
    expect((await h.tabs.view(BOT)).asks).toBeUndefined()
    expect(h.asks()).toBeUndefined()
  })
})

describe('a bot\'s ask in its list entry, for the phone', () => {
  let f: BotFixture
  let botId: string
  let h: ReturnType<typeof scriptedBrowser>
  let tabs: BotTabs
  beforeEach(async () => {
    h = scriptedBrowser('in-app')
    tabs = new BotTabs({ profileId: PROFILE, browser: () => h.browser, homeThread: () => HOME, botOfHomeThread: () => botId, listedSettleMs: SETTLE_MS })
    f = botFixture({ browser: tabs })
    await f.bots.reconcileOnStartup()
    ;({ botId } = await createBot(f))
  })
  afterEach(async () => {
    await tabs.dispose()
    f.close()
  })

  it('carries the reason while it is open, and nothing once it ended', async () => {
    const turn = tabs.turn({ botId, activationId: 'act_1', lane: 'work', homeThreadId: HOME, runId: 'run_1', signal: new AbortController().signal })!
    const context: BrowserToolContext = { execution: turn.binding.execution, policy: turn.binding.policy }
    const sessionId = (await turn.runtime.dispatch(context, 'browser_open', {})).session!.id
    await turn.runtime.dispatch(context, 'browser_request_human', { sessionId, reason: REASON })
    const reach = { isPhone: () => true, level: () => 'use', canReach: () => true, everyone: () => true, hiddenFor: () => undefined } as unknown as BotReachPort
    const phoneRow = () => (botsFeedSource({ personalBots: f.bots, botReach: reach, orchestrator: new EventEmitter() }, 'nod_phone').snapshot() as { bots: BotSummary[] }).bots.find((bot) => bot.id === botId)!
    expect(f.bots.service.list().bots.find((bot) => bot.id === botId)!.browser).toEqual({ title: 'Bank', site: 'bank.example.com', asks: REASON })
    expect(phoneRow().browser?.asks).toBe(REASON)
    await turn.runtime.dispatch(context, 'browser_act', { sessionId, tabId: 'page_1', action: { type: 'click' } })
    expect(phoneRow().browser).toEqual({ title: 'Bank', site: 'bank.example.com' })
  })
})
