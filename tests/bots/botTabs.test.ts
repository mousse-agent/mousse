/**
 * A bot's browser on the in-app browser (`BotTabs`): its run drives the bot's own in-app tab while a window is on screen,
 * choosing from the tab list it shares with its owner (the tab in front, an open page, a blank tab, then a new one),
 * falls back to a signed-out browser without a window when none is, two runs at once each get a tab of their own, a
 * run's end leaves every tab open and the bot never closes its owner's, deleting the bot erases its sign-ins, and the
 * owner's views elsewhere are the home thread's views.
 */
import { describe, expect, it, vi } from 'vitest'
import { BrowserAutomationError } from '../../src/mms/browser/automation/BrowserSessionManager'
import { BOT_BROWSER_CLOSE_UNCONFIRMED, BOT_BROWSER_HELD, BOT_CLOSE_UNCONFIRMED, BOT_SESSION_GONE, HOLD_EXPIRED_NOTICE, BOT_HEADLESS_NOTE, BOT_SIGN_IN_NEEDS_APP, BOT_TAB_NOT_READY, BotTabs, type BotTabsBrowser } from '../../src/mms/bots/browser/BotTabs'
import type { BrowserAutomationTool, BrowserToolContext, BrowserToolResult } from '../../src/shared/browser/automation'

const PROFILE = '22222222-2222-4222-8222-222222222222'
const HOME = '33333333-3333-4333-8333-333333333333'
const BOT = 'bot_1'

type TabFacts = { front?: boolean; blank?: boolean; kept?: boolean }

function fixture(options: { window?: boolean; tabs?: string[]; facts?: Record<string, TabFacts>; refuse?: string[]; windowOpens?: 'at-once' | 'by-hand' | 'never'; sessionThreads?: Record<string, string>; startedBy?: Record<string, string>; onCall?: (name: BrowserAutomationTool, args: Record<string, unknown>) => void; liveSessions?: Array<{ id: string; lifecycle: string }> } = {}) {
  const tabs = [...(options.tabs ?? [])]
  // What the window said of each tab (`MmsBrowserService.botTabStates`): in front, blank, taken back by the owner.
  const facts: Record<string, TabFacts> = { ...(options.facts ?? {}) }
  let window = options.window ?? true
  let serial = 0
  const opened: Array<{ target: BrowserToolContext['target']; runId?: string }> = []
  const closedTabs: Array<{ sessionId: string; runId?: string }> = []
  const removedDirs: string[] = []
  const closedSessions: Array<{ sessionId: string; runId?: string }> = []
  const requested: string[] = []
  const purged: string[] = []
  const views = {
    view: vi.fn(async () => ({ open: true, control: 'bot' as const })),
    watch: vi.fn(async () => ({ open: true, control: 'bot' as const })),
    unwatch: vi.fn(),
    hold: vi.fn(async () => ({ browser: { open: true, control: 'owner' as const }, hold: { holdId: 'hold_1' } })),
    send: vi.fn(async () => ({ acks: [], lastSeq: 1 })),
    chooseFiles: vi.fn(),
    endHoldsOf: vi.fn(async () => undefined),
    tab: vi.fn(),
    close: vi.fn(async () => ({ open: false, control: 'bot' as const }))
  }
  const browser = {
    windowPresent: () => window,
    botTabs: (home: string) => (home === HOME ? [...tabs] : []),
    botTabStates: (home: string) => (home === HOME ? tabs.map((uiTabId) => ({ uiTabId, front: facts[uiTabId]?.front === true, blank: facts[uiTabId]?.blank === true, kept: facts[uiTabId]?.kept === true })) : []),
    waitForBotTab: vi.fn(async (_home: string, key: string, pick: () => string | undefined) => {
      requested.push(key)
      if (options.windowOpens === 'never') throw new BrowserAutomationError({ code: 'setup_required', message: 'The in-app browser did not connect in time.' })
      // The window opens a bot tab for the request: at once, or when the test says.
      if (options.windowOpens !== 'by-hand') tabs.push(`tab_new_${tabs.length + 1}`)
      for (;;) {
        const found = pick()
        if (found) return found
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
    }),
    queueBotPurge: (home: string) => { purged.push(home) },
    dispatch: vi.fn(async (context: BrowserToolContext, name: BrowserAutomationTool, args?: Record<string, unknown>): Promise<BrowserToolResult> => {
      if (name !== 'browser_open') { options.onCall?.(name, args ?? {}); return { ok: true, value: {} } }
      const target = context.target!
      if (target.backend === 'electron-attached' && options.refuse?.includes(target.uiTabId))
        return { ok: false, error: { code: 'human_controlled', message: 'This browser tab is in use by another agent execution' } }
      opened.push({ target, runId: context.execution.runId })
      const sessionId = `session_${++serial}`
      return { ok: true, value: { session: { id: sessionId } as never, observation: { sessionId, tabId: `public_${serial}`, warnings: [] } as never } }
    }),
    workspaceDataDir: (workspaceId: string) => { removedDirs.push(workspaceId); return `/nonexistent-mousse-test/${workspaceId}` },
    sessions: {
      threadOf: (sessionId: string) => options.sessionThreads?.[sessionId],
      // The in-app sessions open on the bot's tabs now, as the profile's inventory lists them.
      listThreadSessions: () => opened.filter((open) => open.target?.backend === 'electron-attached').map((_open, index) => ({ id: `session_${index + 1}`, backend: 'electron-attached', lifecycle: 'ready' }))
        .filter((record) => !closedSessions.some((closed) => closed.sessionId === record.id)).concat((options.liveSessions ?? []) as never[]),
      tabs: vi.fn(async () => ({})),
      // `closeTab`: the session's own tab closes with it in the window, even as its only tab.
      close: vi.fn(async (context: BrowserToolContext, sessionId: string, options?: { closeTab?: boolean }) => {
        if (options?.closeTab) closedTabs.push({ sessionId, runId: context.execution.runId })
        closedSessions.push({ sessionId, runId: context.execution.runId }); return {}
      })
    },
    artifacts: {},
    views
  } as unknown as BotTabsBrowser
  let deleted = false
  const bots = new BotTabs({ profileId: PROFILE, browser: () => browser, homeThread: () => (deleted ? undefined : HOME), formerHomeThread: () => HOME,
    startedBy: (threadId) => options.startedBy?.[threadId], closeCheckMs: 200 })
  const run = (activationId: string, runId: string) => {
    const turn = bots.turn({ botId: BOT, activationId, lane: 'work', homeThreadId: HOME, runId, signal: new AbortController().signal })!
    const context: BrowserToolContext = { execution: turn.binding.execution, policy: turn.binding.policy }
    return {
      open: (url = 'https://example.com') => turn.runtime.dispatch(context, 'browser_open', { url }),
      call: (name: BrowserAutomationTool, args: Record<string, unknown>) => turn.runtime.dispatch(context, name, args)
    }
  }
  const setFacts = (uiTabId: string, next: TabFacts) => {
    if (next.front) for (const known of Object.values(facts)) known.front = false
    facts[uiTabId] = { ...facts[uiTabId], ...next }
  }
  return { bots, browser, views, run, opened, setFacts, openTab: (uiTabId: string) => { tabs.push(uiTabId) }, closeTab: (uiTabId: string) => { tabs.splice(tabs.indexOf(uiTabId), 1) }, closedTabs, closedSessions, removedDirs, requested, purged, setWindow: (on: boolean) => { window = on }, deleteBot: () => { deleted = true } }
}

describe('a bot run while a Mousse window is on screen', () => {
  it('opens its browser in the bot\'s own in-app tab, asking the window for one when it has none', async () => {
    const f = fixture({ window: true, tabs: [] })
    await f.run('act_1', 'run_1').open()
    expect(f.requested).toEqual(['run_1'])
    expect(f.opened).toEqual([{ target: { backend: 'electron-attached', uiTabId: 'tab_new_1' }, runId: 'run_1' }])
  })

  it('uses a bot tab already open (the one its owner signed in with) without asking for another', async () => {
    const f = fixture({ window: true, tabs: ['tab_signed_in'] })
    await f.run('act_1', 'run_1').open()
    expect(f.requested).toEqual([])
    expect(f.opened[0]!.target).toEqual({ backend: 'electron-attached', uiTabId: 'tab_signed_in' })
  })
})

describe('a bot closes a browser a thread it started left open', () => {
  it('closes that thread\'s browser session when it asks to close it, from a later turn; another bot\'s thread and its owner\'s threads stay refused', async () => {
    const f = fixture({ window: true, tabs: ['tab_owner'],
      sessionThreads: { session_started: 'thread_started', session_other_bot: 'thread_other_bot', session_owner: 'thread_owner', session_home: HOME },
      startedBy: { thread_started: BOT, thread_other_bot: 'bot_2' } })
    const later = f.run('act_chat', 'run_chat')
    await later.call('browser_tabs', { sessionId: 'session_started', operation: 'close', tabId: 'public_1' })
    expect(f.views.close).toHaveBeenCalledWith('thread_started', { sessionId: 'session_started', signal: expect.any(AbortSignal) })
    // Anything else goes to the browser as before, where another thread's session is refused to the bot.
    for (const sessionId of ['session_other_bot', 'session_owner', 'session_home']) await later.call('browser_tabs', { sessionId, operation: 'close', tabId: 'public_1' })
    expect(f.views.close).toHaveBeenCalledTimes(1)
    expect(f.browser.dispatch).toHaveBeenCalledTimes(3)
    // Only a close: reading or acting in that thread's browser still goes to the browser, which refuses it.
    await later.call('browser_tabs', { sessionId: 'session_started', operation: 'list' })
    expect(f.views.close).toHaveBeenCalledTimes(1)
  })
})

describe('a bot\'s close is checked afterwards', () => {
  it('a later turn closes its own tab, and hears it closed only once the window closed it', async () => {
    let fixtureRef: ReturnType<typeof fixture> | undefined
    // The window closes the tab a moment after the session lets it go.
    const f = fixtureRef = fixture({ window: true, tabs: ['tab_dashboard', 'tab_anchor'], facts: { tab_anchor: { front: true } },
      onCall: (name, args) => { if (name === 'browser_tabs' && args.operation === 'close') setTimeout(() => fixtureRef!.closeTab('tab_dashboard'), 20) } })
    const earlier = f.run('act_work', 'run_work')
    await earlier.open('http://localhost:8317/management.html')
    f.bots.activationEnded({ botId: BOT, activationId: 'act_work' })
    const later = f.run('act_chat', 'run_chat')
    const opened = await later.open()
    await later.call('browser_tabs', { sessionId: opened.session!.id, operation: 'close', tabId: 'public_1' })
    expect(f.browser.botTabs(HOME)).toEqual(['tab_anchor'])
  })

  it('says the tab is still open when the window never closed it', async () => {
    const f = fixture({ window: true, tabs: ['tab_dashboard', 'tab_anchor'] })
    const run = f.run('act_chat', 'run_chat')
    const opened = await run.open()
    await expect(run.call('browser_tabs', { sessionId: opened.session!.id, operation: 'close', tabId: 'public_2' })).rejects.toMatchObject({ code: 'invalid_action', message: BOT_CLOSE_UNCONFIRMED })
  })

  it('says a started thread\'s browser is still open when its session did not end', async () => {
    const f = fixture({ window: true, tabs: [], sessionThreads: { session_started: 'thread_started' }, startedBy: { thread_started: BOT },
      liveSessions: [{ id: 'session_started', lifecycle: 'ready' }] })
    await expect(f.run('act_chat', 'run_chat').call('browser_tabs', { sessionId: 'session_started', operation: 'close' })).rejects.toMatchObject({ message: BOT_BROWSER_CLOSE_UNCONFIRMED })
  })

  it('never closes a started thread\'s browser a person holds now', async () => {
    const f = fixture({ window: true, tabs: [], sessionThreads: { session_started: 'thread_started' }, startedBy: { thread_started: BOT },
      liveSessions: [{ id: 'session_started', lifecycle: 'human-controlled' }] })
    await expect(f.run('act_chat', 'run_chat').call('browser_tabs', { sessionId: 'session_started', operation: 'close' })).rejects.toMatchObject({ code: 'human_controlled', message: BOT_BROWSER_HELD })
    expect(f.views.close).not.toHaveBeenCalled()
  })

  it('a tab gone because the window went away is not a confirmed close', async () => {
    let fixtureRef: ReturnType<typeof fixture> | undefined
    const f = fixtureRef = fixture({ window: true, tabs: ['tab_dashboard', 'tab_anchor'],
      onCall: (name, args) => { if (name === 'browser_tabs' && args.operation === 'close') { fixtureRef!.setWindow(false); fixtureRef!.closeTab('tab_dashboard') } } })
    const run = f.run('act_chat', 'run_chat')
    const opened = await run.open()
    await expect(run.call('browser_tabs', { sessionId: opened.session!.id, operation: 'close', tabId: 'public_2' })).rejects.toMatchObject({ message: BOT_CLOSE_UNCONFIRMED })
  })

  it('a close that never reaches a tab of the window (a browser without a window) waits for nothing', async () => {
    const f = fixture({ window: false, tabs: [] })
    const run = f.run('act_chat', 'run_chat')
    const opened = await run.open()
    await expect(run.call('browser_tabs', { sessionId: opened.session!.id, operation: 'close', tabId: 'public_2' })).resolves.toEqual({})
  })
})

describe('two runs of one bot at once (its chat and its work)', () => {
  it('each drives a tab of its own, and each run\'s end closes only its own sessions, leaving every tab open', async () => {
    const f = fixture({ window: true, tabs: ['tab_owner'] })
    const chat = f.run('act_chat', 'run_chat')
    const work = f.run('act_work', 'run_work')
    await chat.open()
    await work.open()
    expect(f.opened.map((open) => [open.runId, open.target])).toEqual([
      ['run_chat', { backend: 'electron-attached', uiTabId: 'tab_owner' }],
      ['run_work', { backend: 'electron-attached', uiTabId: 'tab_new_2' }]
    ])
    f.bots.activationEnded({ botId: BOT, activationId: 'act_work' })
    await vi.waitFor(() => expect(f.closedSessions).toEqual([{ sessionId: 'session_2', runId: 'run_work' }]))
    // The work's tab stays open for the owner and the next run; the chat's tab and session are untouched.
    expect(f.closedTabs).toEqual([])
    f.bots.activationEnded({ botId: BOT, activationId: 'act_chat' })
    await vi.waitFor(() => expect(f.closedSessions).toContainEqual({ sessionId: 'session_1', runId: 'run_chat' }))
    expect(f.closedTabs).toEqual([])
  })

  it('two runs waiting for a tab at once each take a different one', async () => {
    const f = fixture({ window: true, tabs: [], windowOpens: 'by-hand' })
    const chat = f.run('act_chat', 'run_chat').open()
    const work = f.run('act_work', 'run_work').open()
    await vi.waitFor(() => expect(f.requested).toEqual(['run_chat', 'run_work']))
    f.openTab('tab_a')
    await new Promise((resolve) => setTimeout(resolve, 10))
    f.openTab('tab_b')
    await Promise.all([chat, work])
    const byRun = Object.fromEntries(f.opened.map((open) => [open.runId, open.target]))
    expect(new Set([byRun.run_chat, byRun.run_work].map((target) => (target as { uiTabId: string }).uiTabId))).toEqual(new Set(['tab_a', 'tab_b']))
    f.bots.activationEnded({ botId: BOT, activationId: 'act_work' })
    await vi.waitFor(() => expect(f.closedSessions.map((closed) => closed.runId)).toEqual(['run_work']))
    expect(f.closedTabs).toEqual([])
  })

  it('the same activation on a new run closes its old run\'s sessions, and the new run goes on in the same tab', async () => {
    const f = fixture({ window: true, tabs: [] })
    await f.run('act_1', 'run_old').open()
    await f.run('act_1', 'run_new').open()
    await vi.waitFor(() => expect(f.closedSessions).toEqual([{ sessionId: 'session_1', runId: 'run_old' }]))
    expect(f.closedTabs).toEqual([])
    expect(f.opened.map((open) => (open.target as { uiTabId: string }).uiTabId)).toEqual(['tab_new_1', 'tab_new_1'])
    expect(f.requested).toEqual(['run_old'])
  })

  it('gets a fresh tab when the window says another run already drives the one it chose', async () => {
    const f = fixture({ window: true, tabs: ['tab_busy'], refuse: ['tab_busy'] })
    await f.run('act_1', 'run_1').open()
    expect(f.opened).toEqual([{ target: { backend: 'electron-attached', uiTabId: 'tab_new_2' }, runId: 'run_1' }])
  })

  it('work that waits for its owner keeps its tab open', async () => {
    const f = fixture({ window: true, tabs: [] })
    await f.run('act_1', 'run_1').open()
    f.bots.activationEnded({ botId: BOT, activationId: 'act_1', waitingForOwner: true })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(f.closedTabs).toEqual([])
    expect(f.closedSessions).toEqual([])
  })
})

describe('the tab list a bot shares with its owner', () => {
  // Which tab a run opens its browser in. Inputs: which tab is in front, which are blank, which the owner took back, and
  // which another live run of the bot drives (`busy`: the chat's run already holds it).
  it.each<[string, { tabs: string[]; facts?: Record<string, TabFacts>; busy?: string }, string]>([
    ['the tab in front, though older pages are open', { tabs: ['tab_page', 'tab_front'], facts: { tab_front: { front: true } } }, 'tab_front'],
    ['the tab in front, even blank', { tabs: ['tab_page', 'tab_front'], facts: { tab_front: { front: true, blank: true } } }, 'tab_front'],
    ['an open page before a blank tab', { tabs: ['tab_blank', 'tab_page'], facts: { tab_blank: { blank: true } } }, 'tab_page'],
    ['a blank tab before a new one', { tabs: ['tab_blank'], facts: { tab_blank: { blank: true } } }, 'tab_blank'],
    ['not the tab in front another run drives: the next open page', { tabs: ['tab_front', 'tab_blank', 'tab_page'], facts: { tab_front: { front: true }, tab_blank: { blank: true } }, busy: 'tab_front' }, 'tab_page'],
    ['not a tab its owner took back, though in front', { tabs: ['tab_kept', 'tab_page'], facts: { tab_kept: { front: true, kept: true } } }, 'tab_page'],
    ['a new tab when its owner took back every tab', { tabs: ['tab_kept'], facts: { tab_kept: { front: true, kept: true } } }, 'tab_new_2']
  ])('%s', async (_name, input, expected) => {
    const f = fixture({ window: true, tabs: input.tabs, ...(input.facts ? { facts: input.facts } : {}) })
    if (input.busy) {
      // The chat's run holds the busy tab: it was the only free one when it opened.
      await f.run('act_chat', 'run_chat').open()
      expect(f.opened[0]!.target).toEqual({ backend: 'electron-attached', uiTabId: input.busy })
    }
    await f.run('act_work', 'run_work').open()
    expect(f.opened.at(-1)).toEqual({ target: { backend: 'electron-attached', uiTabId: expected }, runId: 'run_work' })
    expect(f.requested).toEqual(expected.startsWith('tab_new') ? ['run_work'] : [])
  })

  it('the tab a turn opened stays open after it, and the next turn uses it again without asking for another', async () => {
    const f = fixture({ window: true, tabs: [] })
    await f.run('act_1', 'run_1').open()
    f.bots.activationEnded({ botId: BOT, activationId: 'act_1' })
    await vi.waitFor(() => expect(f.closedSessions).toEqual([{ sessionId: 'session_1', runId: 'run_1' }]))
    expect(f.closedTabs).toEqual([])
    await f.run('act_2', 'run_2').open()
    expect(f.opened.map((open) => (open.target as { uiTabId: string }).uiTabId)).toEqual(['tab_new_1', 'tab_new_1'])
    expect(f.requested).toEqual(['run_1'])
  })

  it('a run whose tab its owner takes back uses another on its next open', async () => {
    const f = fixture({ window: true, tabs: ['tab_shared', 'tab_other'], facts: { tab_shared: { front: true } } })
    const run = f.run('act_1', 'run_1')
    await run.open()
    f.setFacts('tab_shared', { kept: true })
    await run.open('https://example.com/next')
    expect(f.opened.map((open) => (open.target as { uiTabId: string }).uiTabId)).toEqual(['tab_shared', 'tab_other'])
  })

  it('the owner\'s Close lets go of the bot\'s browser: a tab opened for the bot closes, never one the owner opened', async () => {
    const f = fixture({ window: true, tabs: ['tab_owner'] })
    await f.run('act_chat', 'run_chat').open()
    await f.run('act_work', 'run_work').open()
    await f.bots.close(BOT)
    expect(f.closedSessions.map((closed) => closed.runId).sort()).toEqual(['run_chat', 'run_work'])
    // Only the work's tab, which the window opened for it; the chat ran in its owner's tab.
    expect(f.closedTabs).toEqual([{ sessionId: 'session_2', runId: 'run_work' }])
  })
})

describe('a bot run with no Mousse window open', () => {
  it('falls back to a signed-out browser without a window, and is told so', async () => {
    const f = fixture({ window: false, tabs: [] })
    const output = await f.run('act_1', 'run_1').open()
    expect(f.opened).toEqual([{ target: { backend: 'managed-chromium' }, runId: 'run_1' }])
    expect(f.requested).toEqual([])
    expect(output.observation?.warnings).toContain(BOT_HEADLESS_NOTE)
    // The owner's view says so too.
    expect((await f.bots.view(BOT)).background).toBe(BOT_HEADLESS_NOTE)
  })

  // While the window is alive (shown or hidden), a run never quietly lands in the signed-out browser: it has an in-app tab,
  // or a clear error. Only once the window is gone does it go on without one.
  it.each([
    ['never opens the tab', 'stays', 'error'],
    ['never opens the tab', 'goes', 'headless'],
    ['loses the tab before its session opens', 'stays', 'error'],
    ['loses the tab before its session opens', 'goes', 'headless']
  ] as const)('a window that %s and then %s: %s', async (failure, window, outcome) => {
    const f = fixture(failure === 'never opens the tab' ? { window: true, tabs: [], windowOpens: 'never' } : { window: true, tabs: ['tab_gone'] })
    const dispatch = f.browser.dispatch as unknown as ReturnType<typeof vi.fn>
    const real = dispatch.getMockImplementation()!
    if (failure === 'loses the tab before its session opens') {
      dispatch.mockImplementation(async (context: BrowserToolContext, name: BrowserAutomationTool, args: unknown) => {
        if (context.target?.backend !== 'electron-attached') return real(context, name, args)
        if (window === 'goes') f.setWindow(false)
        return { ok: false, error: { code: 'setup_required', message: 'The selected in-app browser is not connected' } }
      })
    } else if (window === 'goes') {
      const wait = f.browser.waitForBotTab as unknown as ReturnType<typeof vi.fn>
      const waitReal = wait.getMockImplementation()!
      wait.mockImplementation(async (...args: Parameters<typeof waitReal>) => { f.setWindow(false); return waitReal(...args) })
    }
    const opening = f.run('act_1', 'run_1').open()
    if (outcome === 'error') {
      await expect(opening).rejects.toMatchObject({ code: 'setup_required', message: BOT_TAB_NOT_READY })
      expect(f.opened.filter((open) => open.target?.backend === 'managed-chromium')).toEqual([])
    } else {
      const output = await opening
      expect(f.opened).toEqual([{ target: { backend: 'managed-chromium' }, runId: 'run_1' }])
      expect(output.observation?.warnings).toContain(BOT_HEADLESS_NOTE)
    }
  })

  it('a picked tab its owner closes before the session opens: the run goes on in another tab of the window', async () => {
    const f = fixture({ window: true, tabs: ['tab_gone', 'tab_2'], facts: { tab_gone: { front: true } } })
    const dispatch = f.browser.dispatch as unknown as ReturnType<typeof vi.fn>
    const real = dispatch.getMockImplementation()!
    dispatch.mockImplementation(async (context: BrowserToolContext, name: BrowserAutomationTool, args: unknown) => {
      if (context.target?.backend === 'electron-attached' && context.target.uiTabId === 'tab_gone') {
        f.closeTab('tab_gone')
        return { ok: false, error: { code: 'setup_required', message: 'The selected in-app browser is not connected' } }
      }
      return real(context, name, args)
    })
    await f.run('act_1', 'run_1').open()
    expect(f.opened).toEqual([{ target: { backend: 'electron-attached', uiTabId: 'tab_2' }, runId: 'run_1' }])
  })

  it('refuses signing in for the bot, and says to open Mousse', async () => {
    const f = fixture({ window: false })
    await expect(f.bots.open(BOT, 'https://accounts.example.com', { viewId: 'view_1', connectionId: 'conn_1' })).rejects.toThrow(BOT_SIGN_IN_NEEDS_APP)
    expect(f.views.hold).not.toHaveBeenCalled()
  })

  it('a run that already drives an in-app tab keeps it when the window goes off screen', async () => {
    const f = fixture({ window: true, tabs: ['tab_1'] })
    const run = f.run('act_1', 'run_1')
    await run.open()
    f.setWindow(false)
    await run.open('https://example.com/next')
    expect(f.opened.map((open) => open.target)).toEqual([{ backend: 'electron-attached', uiTabId: 'tab_1' }, { backend: 'electron-attached', uiTabId: 'tab_1' }])
  })
})

describe('the bot\'s chat notice when a hold runs out', () => {
  it('says once in the bot\'s chat that it has its browser back', () => {
    const f = fixture()
    let expired: ((threadId: string) => void) | undefined
    ;(f.views as unknown as { onHoldExpired: (listener: (threadId: string) => void) => void }).onHoldExpired = (listener) => { expired = listener }
    const notices: Array<[string, string]> = []
    f.run('act_1', 'run_1')
    f.bots.setNotice((botId, text) => notices.push([botId, text]))
    expired!(HOME)
    expired!('another-thread')
    expect(notices).toEqual([[BOT, HOLD_EXPIRED_NOTICE]])
  })

  it('is set without creating the browser, and says so once the browser exists', () => {
    // The profile sets the notice while it is built, before the app configures the browser: creating it then would lose that.
    const f = fixture()
    let expired: ((threadId: string) => void) | undefined
    ;(f.views as unknown as { onHoldExpired: (listener: (threadId: string) => void) => void }).onHoldExpired = (listener) => { expired = listener }
    const browser = vi.fn(() => f.browser)
    let created: ((browser: BotTabsBrowser) => void) | undefined
    const bots = new BotTabs({ profileId: PROFILE, browser, whenBrowser: (use) => { created = use }, homeThread: () => HOME })
    const notices: Array<[string, string]> = []
    bots.setNotice((botId, text) => notices.push([botId, text]))
    expect(browser).not.toHaveBeenCalled()
    expect(expired).toBeUndefined()
    created!(f.browser)
    bots.turn({ botId: BOT, activationId: 'act_1', lane: 'work', homeThreadId: HOME, runId: 'run_1', signal: new AbortController().signal })
    expired!(HOME)
    expect(notices).toEqual([[BOT, HOLD_EXPIRED_NOTICE]])
  })
})

describe('deleting a bot', () => {
  it('purge with no browser available fails, so the purge is tried again; a plain removal still succeeds', async () => {
    const bots = new BotTabs({ profileId: PROFILE, browser: () => undefined, homeThread: () => HOME })
    await expect(bots.removeBot(BOT, true)).rejects.toThrow(/could not be erased/)
    await expect(bots.removeBot(BOT, false)).resolves.toBeUndefined()
  })

  it.each([
    [true, [HOME]],
    [false, []]
  ])('purge %s: erases its in-app sign-ins (%j), even once it is marked deleted', async (purge, expected) => {
    const f = fixture()
    f.deleteBot()
    await f.bots.removeBot(BOT, purge)
    expect(f.purged).toEqual(expected)
    // The managed browser profile a bot had before it used the in-app browser goes with a purge too.
    expect(f.removedDirs).toEqual(purge ? [`botbrowser_${BOT}`] : [])
  })
})

describe('the owner\'s views of the bot\'s browser', () => {
  it('are the home thread\'s views: another computer\'s connection as it is, this app\'s as one that follows the in-app tab', async () => {
    const f = fixture()
    await f.bots.hold(BOT, 'view_1', { op: 'take' }, 'remote:nod_phone')
    expect(f.views.hold).toHaveBeenLastCalledWith(HOME, 'view_1', { op: 'take' }, 'remote:nod_phone')
    await f.bots.send(BOT, 'view_1', 'hold_1', [{ seq: 1, input: { kind: 'click', x: 1, y: 2 } }] as never, 'remote:nod_phone')
    expect(f.views.send).toHaveBeenLastCalledWith(HOME, 'view_1', 'hold_1', expect.any(Array), 'remote:nod_phone')
    await f.bots.hold(BOT, 'view_2', { op: 'take' }, 'conn_app')
    expect(f.views.hold).toHaveBeenLastCalledWith(HOME, 'view_2', { op: 'take' }, 'remote:app:conn_app')
    await f.bots.endHoldsOf(BOT, 'remote:nod_phone')
    expect(f.views.endHoldsOf).toHaveBeenLastCalledWith('remote:nod_phone', [HOME])
  })

  it('signing in from a phone while the window is open takes the bot\'s tab for that view', async () => {
    const f = fixture({ window: true, tabs: ['tab_1'] })
    const answer = await f.bots.open(BOT, undefined, { viewId: 'view_1', connectionId: 'remote:nod_phone' })
    // Always the in-app tab, where the sign-in is kept, never a background browser still open.
    expect(f.views.hold).toHaveBeenCalledWith(HOME, 'view_1', { op: 'take' }, 'remote:nod_phone', { inApp: true })
    // A session is opened on that very tab first, so the hold has one to take.
    expect(f.opened).toEqual([{ target: { backend: 'electron-attached', uiTabId: 'tab_1' }, runId: `owner-${BOT}` }])
    expect(answer.hold).toEqual({ holdId: 'hold_1' })
  })
})

describe('a bot run through the profile\'s real browser service', () => {
  it('opens an unattended in-app session on its own bot tab, and a second run at once on a tab the window opens for it', async () => {
    const { MmsBrowserService } = await import('../../src/mms/browser/MmsBrowserService')
    const { BrowserArtifactService } = await import('../../src/mms/browser/BrowserArtifactService')
    const { dispatchBrowserTool } = await import('../../src/mms/orchestrator/browser/dispatch')
    const { makeBrowserCommandTempRoot, removeBrowserCommandTempRoot } = await import('../fixtures/agent-platform/browser-command-transport/ownedTemp')
    const { randomBytes, randomUUID } = await import('node:crypto')
    const { join } = await import('node:path')
    const root = makeBrowserCommandTempRoot()
    const opens: Array<Record<string, unknown>> = []
    let serial = 0
    const router = { dispatch: vi.fn(async (input: { request: { id: string; method: string; params: Record<string, unknown> } }) => {
      const { request } = input
      if (request.method === 'session.open') opens.push(request.params)
      const result = request.method === 'session.open'
        ? { session: { id: `session_${++serial}`, profileId: PROFILE, threadId: request.params.threadId, runId: request.params.runId, backend: 'electron-attached', persistent: false, browserVersion: 'fixture', generation: 1, lifecycle: 'agent-controlled', controlLeaseId: 'lease_1', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' } }
        : { ok: true }
      return { status: 'completed' as const, dispatched: true as const, response: { version: 1 as const, id: request.id, ok: true as const, result } }
    }) }
    const artifacts = new BrowserArtifactService({ profileId: PROFILE, profileRoot: root, workerArtifactRoot: join(root, 'browser', 'worker-artifacts') })
    const service = new MmsBrowserService({ profileId: PROFILE, profileRoot: root, workerArtifactRoot: join(root, 'browser', 'worker-artifacts'), artifacts,
      installationBrowserRoot: join(root, 'browser-binaries'), threadExists: () => true, isBotHomeThread: (threadId) => threadId === HOME, commandRouter: router as never,
      tabWait: { pollMs: 1, timeoutMs: 5_000 } })
    const owner = { connectionId: 'conn_1', profileId: PROFILE, profileEpoch: 1 }
    const registered: Array<{ registrationId: string; registrationEpoch: number }> = []
    const register = (uiTabId: string) => {
      const registration = service.registerAttachment({ registrationId: randomUUID(), registrationEpoch: 1, closureToken: randomBytes(32).toString('base64url'), uiTabId, threadId: HOME, botHomeThreadId: HOME }, owner)
      service.completeAttachment?.(registration as never, owner)
      registered.push(registration)
    }
    try {
      register('bot_tab_1')
      service.tabRequestState({ visible: true })
      const bots = new BotTabs({ profileId: PROFILE, browser: () => service, homeThread: () => HOME })
      const call = (activationId: string, runId: string) => {
        const turn = bots.turn({ botId: BOT, activationId, lane: 'work', homeThreadId: HOME, runId, signal: new AbortController().signal })!
        return dispatchBrowserTool({ port: turn.runtime, binding: turn.binding, name: 'browser_open', args: { url: 'https://example.com' } })
      }
      const first = await call('act_chat', 'run_chat')
      expect(first.isError, first.text).toBe(false)
      // The second run's tab: its bot's one registered tab is the first run's, so the window opens a new one.
      const second = call('act_work', 'run_work')
      await vi.waitFor(() => expect(service.tabRequestState({ visible: true }).tabRequests).toEqual([{ requestId: expect.any(String), threadId: HOME, bot: true, registeredTabs: 1 }]))
      register('bot_tab_2')
      const answered = await second
      expect(answered.isError, answered.text).toBe(false)
      expect(opens.map((params) => [params.uiTabId, params.threadId, params.runId])).toEqual([['bot_tab_1', HOME, 'run_chat'], ['bot_tab_2', HOME, 'run_work']])
      // The owner signs in from a phone while both runs use their tabs: the phone's view holds the tab a run has open,
      // and no session of the owner's is opened on a tab a run drives (the window would refuse it).
      const signIn = await bots.open(BOT, undefined, { viewId: 'view_phone', connectionId: 'remote:nod_phone' })
      expect(opens).toHaveLength(2)
      expect(signIn.hold).toBeDefined()
    } finally {
      for (const registration of registered) service.unregisterAttachment(registration, owner)
      await service.dispose(); await artifacts.dispose()
      removeBrowserCommandTempRoot(root)
    }
  })
})

describe('a session of an earlier turn', () => {
  it.each([
    ['ended with its turn', { ok: false, error: { code: 'session_closed', message: 'Browser session is unavailable' } }],
    ['never known', { ok: false, error: { code: 'invalid_action', message: 'Browser session identity is invalid' } }]
  ] as const)('%s: the bot is told each turn starts with none, and how to pick its tab up again', async (_name, refusal) => {
    const f = fixture({ window: true, tabs: ['tab_owner'], facts: { tab_owner: { front: true } } })
    vi.mocked(f.browser.dispatch).mockImplementationOnce(async () => refusal as BrowserToolResult)
    const error = await f.run('act_2', 'run_2').call('browser_observe', { sessionId: 'session_1' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(BrowserAutomationError)
    expect((error as BrowserAutomationError).code).toBe('session_closed')
    expect((error as BrowserAutomationError).message).toBe(BOT_SESSION_GONE)
    expect(BOT_SESSION_GONE).toContain('browser_open with no url')
  })

  it('any other refusal reaches the bot as it was', async () => {
    const f = fixture({ window: true, tabs: [] })
    vi.mocked(f.browser.dispatch).mockImplementationOnce(async () => ({ ok: false, error: { code: 'stale_ref', message: 'Unknown element' } }) as BrowserToolResult)
    await expect(f.run('act_1', 'run_1').call('browser_act', { sessionId: 'session_1' })).rejects.toMatchObject({ code: 'stale_ref', message: 'Unknown element' })
  })
})
