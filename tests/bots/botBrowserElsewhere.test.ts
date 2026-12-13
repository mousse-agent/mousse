/**
 * A bot's browser seen from the owner's other computer, while the bot works in its in-app tabs on its own computer: the
 * other computer's view shows the open tab live (state and pictures) whether or not a run of the bot is using it, and
 * its "Open it" takes the bot's tab. Real `BotTabs`, the profile's real browser service and thread views, and the remote
 * rows (`RemoteBotBrowsers`); only the window's worker is faked, keeping its rule that a tab one run's session drives
 * refuses a session of another run (`AttachedBrowserHost`, `backend.ts`).
 *
 * The cases, by what the bot's tabs are doing when the other computer looks:
 * - a run of the bot opened its tab and its turn ended (its session closed, the tab stays open);
 * - a run is using its tab now (or waits for its owner with it);
 * - the bot has no tab at all;
 * - a later run of the bot wants the tab the owner's view follows, with and without a person holding it.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BotTabs } from '../../src/mms/bots/browser/BotTabs'
import { MmsBrowserService } from '../../src/mms/browser/MmsBrowserService'
import { BrowserArtifactService } from '../../src/mms/browser/BrowserArtifactService'
import { RemoteBotBrowsers } from '../../src/mms/bridge/remote/RemoteBotBrowsers'
import { dispatchBrowserTool } from '../../src/mms/orchestrator/browser/dispatch'
import type { BotBrowserFrameEvent } from '../../src/shared/bots/personal/browser'
import { makeBrowserCommandTempRoot, removeBrowserCommandTempRoot } from '../fixtures/agent-platform/browser-command-transport/ownedTemp'

const PROFILE = '22222222-2222-4222-8222-222222222222'
const HOME = '33333333-3333-4333-8333-333333333333'
const BOT = 'bot_1'
const OTHER = 'nod_other_computer'
const PAGE = 'http://127.0.0.1:8765/sign-in.html'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function computer(options: { viewerIdleMs?: number; openDelayMs?: number; closeDelayMs?: number; refuseOwner?: string } = {}) {
  const root = makeBrowserCommandTempRoot()
  // The window's worker: which session drives which tab, by run, as main keeps it.
  const driving = new Map<string, { sessionId: string; runId: string }>()
  const sessions = new Map<string, { uiTabId: string; runId: string }>()
  const frameAsks: Array<{ sessionId: string }> = []
  const taken = new Set<string>()
  let serial = 0
  const router = { dispatch: vi.fn(async (input: { request: { id: string; method: string; params: Record<string, unknown> } }) => {
    const { request } = input
    const answer = (result: unknown) => ({ status: 'completed' as const, dispatched: true as const, response: { version: 1 as const, id: request.id, ok: true as const, result } })
    const refuse = (code: string, message: string) => ({ status: 'completed' as const, dispatched: true as const, response: { version: 1 as const, id: request.id, ok: false as const, error: { code, message } } })
    const params = request.params
    if (request.method === 'session.open') {
      // The window's worker answers a moment later, as a real one does: what else starts meanwhile is seen.
      if (options.openDelayMs) await new Promise((resolve) => setTimeout(resolve, options.openDelayMs))
      const uiTabId = params.uiTabId as string
      const runId = params.runId as string
      // The window refuses the owner's session in its own words (a tab another run drives, one a person controls).
      if (options.refuseOwner && runId === `owner-${BOT}`) return refuse('human_controlled', options.refuseOwner)
      const held = driving.get(uiTabId)
      if (held && held.runId !== runId) return refuse('human_controlled', 'This browser tab is in use by another agent execution')
      // Its own run opening it again while a person has control of it is refused too (`session.ts` reopen).
      if (held && taken.has(uiTabId)) return refuse('human_controlled', 'You have control of this tab; resume the agent to continue')
      const sessionId = held?.sessionId ?? `session_${++serial}_${randomUUID().slice(0, 8)}`
      driving.set(uiTabId, { sessionId, runId })
      sessions.set(sessionId, { uiTabId, runId })
      return answer({
        session: { id: sessionId, profileId: PROFILE, threadId: params.threadId, runId, backend: 'electron-attached', persistent: false, browserVersion: 'fixture', generation: 1, lifecycle: 'agent-controlled', controlLeaseId: 'lease_1', createdAt: `2026-12-01T00:00:0${serial}Z`, updatedAt: '2026-12-01T00:00:00Z' }
      })
    }
    if (request.method === 'control.take' || request.method === 'control.release') {
      const tab = sessions.get(params.sessionId as string)?.uiTabId
      if (tab) request.method === 'control.take' ? taken.add(tab) : taken.delete(tab)
      return answer({ ok: true })
    }
    if (request.method === 'session.close') {
      if (options.closeDelayMs) await new Promise((resolve) => setTimeout(resolve, options.closeDelayMs))
      const session = sessions.get(params.sessionId as string)
      if (session) {
        sessions.delete(params.sessionId as string)
        if (driving.get(session.uiTabId)?.sessionId === params.sessionId) driving.delete(session.uiTabId)
      }
      return answer({ session: { id: params.sessionId, lifecycle: 'closed' } })
    }
    if (request.method === 'frame.next') {
      frameAsks.push({ sessionId: params.sessionId as string })
      // A long poll: after the first picture, nothing new paints for a while.
      if (frameAsks.length > 1) await new Promise((resolve) => setTimeout(resolve, 50))
      const tab = sessions.get(params.sessionId as string)?.uiTabId ?? 'gone'
      return answer({ tabId: `public_${tab}`, url: PAGE, title: 'Sign in', viewport: { width: 800, height: 600 }, behind: false, frameSeq: 1, stateSeq: 1,
        picture: { data: Buffer.from('jpeg').toString('base64'), width: 800, height: 600, at: Date.now(), sharp: true } })
    }
    if (request.method === 'tabs.list') {
      const tab = sessions.get(params.sessionId as string)?.uiTabId ?? 'gone'
      return answer({ tabs: [{ id: `public_${tab}`, url: PAGE, title: 'Sign in', active: true }] })
    }
    return answer({ ok: true })
  }) }
  const artifacts = new BrowserArtifactService({ profileId: PROFILE, profileRoot: root, workerArtifactRoot: join(root, 'browser', 'worker-artifacts') })
  const service = new MmsBrowserService({ profileId: PROFILE, profileRoot: root, workerArtifactRoot: join(root, 'browser', 'worker-artifacts'), artifacts,
    installationBrowserRoot: join(root, 'browser-binaries'), threadExists: () => true, isBotHomeThread: (threadId) => threadId === HOME, commandRouter: router as never,
    tabWait: { pollMs: 1, timeoutMs: 2_000 } })
  const owner = { connectionId: 'conn_window', profileId: PROFILE, profileEpoch: 1 }
  const registered: Array<{ registrationId: string; registrationEpoch: number }> = []
  // The window opens (or has) one of the bot's tabs.
  const openTab = (uiTabId: string) => {
    const registration = service.registerAttachment({ registrationId: randomUUID(), registrationEpoch: 1, closureToken: randomBytes(32).toString('base64url'), uiTabId, threadId: HOME, botHomeThreadId: HOME }, owner)
    service.completeAttachment?.(registration as never, owner)
    registered.push(registration)
  }
  // The window is alive on the bot's computer.
  service.windowPresence('conn_window', true)
  const bots = new BotTabs({ profileId: PROFILE, browser: () => service, homeThread: () => HOME, ...(options.viewerIdleMs ? { viewerIdleMs: options.viewerIdleMs } : {}) })
  // The other computer's calls, through the rows it reaches the bot's browser by.
  const remote = new RemoteBotBrowsers({ browsers: () => bots, bot: () => undefined })
  const run = async (activationId: string, runId: string) => {
    const turn = bots.turn({ botId: BOT, activationId, lane: 'chat', homeThreadId: HOME, runId, signal: new AbortController().signal })!
    const opened = await dispatchBrowserTool({ port: turn.runtime, binding: turn.binding, name: 'browser_open', args: { url: PAGE } })
    expect(opened.isError, opened.text).toBe(false)
    return { end: () => bots.activationEnded({ botId: BOT, activationId }), wait: () => bots.activationEnded({ botId: BOT, activationId, waitingForOwner: true }) }
  }
  cleanups.push(async () => {
    remote.close()
    for (const registration of registered) service.unregisterAttachment(registration, owner)
    await service.dispose(); await artifacts.dispose()
    removeBrowserCommandTempRoot(root)
  })
  // The ended runs' sessions closed (a moment after their end), as the profile's inventory says.
  const settled = () => vi.waitFor(() => expect(service.sessions.listThreadSessions({ profileId: PROFILE, threadId: HOME })).toEqual([]))
  // The other computer's watch, as its stream starts one (`remote:<node>:v<n>`), and how it ends.
  const watch = async (watchId: string) => {
    const lifetime = new AbortController()
    await bots.watch(BOT, watchId, { width: 480, fps: 5, connectionId: `${RemoteBotBrowsers.connectionOf(OTHER)}:v1`, viewId: 'view_b', lifetime: lifetime.signal, emit: async () => undefined })
    return { unwatch: () => bots.unwatch(BOT, watchId, `${RemoteBotBrowsers.connectionOf(OTHER)}:v1`), drop: () => lifetime.abort() }
  }
  // The owner's sessions on the bot's tabs now, by tab.
  const owners = () => [...sessions.values()].filter((session) => session.runId === `owner-${BOT}`).map((session) => session.uiTabId)
  return { service, bots, remote, run, openTab, driving, sessions, frameAsks, settled, watch, owners }
}

describe('the bot\'s open tab, seen from the owner\'s other computer', () => {
  it('shows open, live, once the run that opened it ended: the tab stays open with its page', async () => {
    const a = computer()
    a.openTab('bot_tab_1')
    const done = await a.run('act_1', 'run_1')
    done.end()
    await a.settled()
    const { browser } = await a.remote.view(OTHER, BOT, 'view_b')
    expect(browser.open).toBe(true)
    // Its pictures: the other computer's watch asks the window's worker for the tab's frames, and gets them.
    const frames: BotBrowserFrameEvent[] = []
    const watched = await a.bots.watch(BOT, 'watch_b', { width: 480, fps: 5, connectionId: `${RemoteBotBrowsers.connectionOf(OTHER)}:v1`, viewId: 'view_b',
      emit: async (event) => { frames.push(event) } })
    expect(watched.open).toBe(true)
    await vi.waitFor(() => expect(frames.some((event) => event.frame?.data)).toBe(true))
    expect(a.frameAsks.every((ask) => a.sessions.get(ask.sessionId)?.uiTabId === 'bot_tab_1')).toBe(true)
    a.bots.unwatch(BOT, 'watch_b', `${RemoteBotBrowsers.connectionOf(OTHER)}:v1`)
  })

  it('says closed, with no session opened, when the bot has no tab', async () => {
    const a = computer()
    const { browser } = await a.remote.view(OTHER, BOT, 'view_b')
    expect(browser.open).toBe(false)
    expect(a.sessions.size).toBe(0)
  })

  it('this computer\'s own window is never given a session for its view: it shows the tab itself', async () => {
    const a = computer()
    a.openTab('bot_tab_1')
    await a.bots.view(BOT, { connectionId: 'conn_window_renderer' })
    expect(a.sessions.size).toBe(0)
  })
})

describe('"Open it" from the owner\'s other computer', () => {
  it('takes the tab a run of the bot is using now, instead of being refused by it', async () => {
    const a = computer()
    a.openTab('bot_tab_1')
    await a.run('act_live', 'run_live')
    const answer = await a.remote.open(OTHER, BOT, { viewId: 'view_b', platform: 'mac' })
    expect(answer.hold).toBeDefined()
    expect(answer.browser.open).toBe(true)
  })

  it('takes the open tab a finished run left, and holds it for the other computer\'s view', async () => {
    const a = computer()
    a.openTab('bot_tab_1')
    ;(await a.run('act_1', 'run_1')).end()
    await a.settled()
    const answer = await a.remote.open(OTHER, BOT, { viewId: 'view_b', platform: 'other' })
    expect(answer.hold).toBeDefined()
    expect([...a.driving.entries()]).toEqual([['bot_tab_1', { sessionId: expect.any(String), runId: `owner-${BOT}` }]])
  })

  it('opens again from the other computer while its own view still holds the tab', async () => {
    const a = computer()
    a.openTab('bot_tab_1')
    ;(await a.run('act_1', 'run_1')).end()
    await a.settled()
    expect((await a.remote.open(OTHER, BOT, { viewId: 'view_b', platform: 'mac' })).hold).toBeDefined()
    // Open it again (the side panel's button, or a second view): the tab it holds is not opened a second time.
    const again = await a.remote.open(OTHER, BOT, { viewId: 'view_b', platform: 'mac' })
    expect(again.browser.open).toBe(true)
    expect(again.hold).toBeDefined()
  })

  it('with no tab, has the window open one for the bot and holds it', async () => {
    const a = computer()
    const opening = a.remote.open(OTHER, BOT, { viewId: 'view_b' })
    await vi.waitFor(() => expect(a.service.tabRequestState().tabRequests).toEqual([expect.objectContaining({ threadId: HOME, bot: true })]))
    a.openTab('bot_tab_new')
    const answer = await opening
    expect(answer.hold).toBeDefined()
    expect(a.driving.get('bot_tab_new')?.runId).toBe(`owner-${BOT}`)
  })
})

describe('a later run of the bot and the tab the other computer follows', () => {
  it('takes the tab back from the owner\'s view when nobody holds it, without opening another', async () => {
    const a = computer()
    a.openTab('bot_tab_1')
    ;(await a.run('act_1', 'run_1')).end()
    await a.settled()
    expect((await a.remote.view(OTHER, BOT)).browser.open).toBe(true)
    await a.run('act_2', 'run_2')
    expect(a.driving.get('bot_tab_1')?.runId).toBe('run_2')
    expect(a.service.tabRequestState().tabRequests).toEqual([])
  })

  it('leaves it alone while a person on the other computer holds it: the run gets a tab of its own', async () => {
    const a = computer()
    a.openTab('bot_tab_1')
    ;(await a.run('act_1', 'run_1')).end()
    await a.settled()
    expect((await a.remote.open(OTHER, BOT, { viewId: 'view_b' })).hold).toBeDefined()
    const later = a.run('act_2', 'run_2')
    await vi.waitFor(() => expect(a.service.tabRequestState().tabRequests).toEqual([expect.objectContaining({ threadId: HOME, bot: true })]))
    a.openTab('bot_tab_2')
    await later
    expect(a.driving.get('bot_tab_1')?.runId).toBe(`owner-${BOT}`)
    expect(a.driving.get('bot_tab_2')?.runId).toBe('run_2')
  })

  it('a run starting while the other computer\'s view opens the owner\'s session keeps the bot\'s one tab', async () => {
    const a = computer({ openDelayMs: 20 })
    a.openTab('bot_tab_1')
    const viewing = a.remote.view(OTHER, BOT, 'view_b')
    const running = a.run('act_1', 'run_1')
    await Promise.all([viewing, running])
    expect(a.driving.get('bot_tab_1')?.runId).toBe('run_1')
    expect(a.service.tabRequestState().tabRequests).toEqual([])
    expect(a.owners()).toEqual([])
  })
})

describe('the owner\'s session for views elsewhere goes when nothing needs it', () => {
  it('closes when the other computer\'s last watch ends, or its connection drops', async () => {
    const a = computer()
    a.openTab('bot_tab_1')
    ;(await a.run('act_1', 'run_1')).end()
    await a.settled()
    const first = await a.watch('watch_1')
    const second = await a.watch('watch_2')
    expect(a.owners()).toEqual(['bot_tab_1'])
    first.unwatch()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(a.owners()).toEqual(['bot_tab_1'])
    second.drop()
    await vi.waitFor(() => expect(a.owners()).toEqual([]))
  })

  it('closes a while after views elsewhere stop asking, when none watches', async () => {
    const a = computer({ viewerIdleMs: 50 })
    a.openTab('bot_tab_1')
    ;(await a.run('act_1', 'run_1')).end()
    await a.settled()
    expect((await a.remote.view(OTHER, BOT, 'view_b')).browser.open).toBe(true)
    expect(a.owners()).toEqual(['bot_tab_1'])
    await vi.waitFor(() => expect(a.owners()).toEqual([]))
  })

  it('closes when the bot is removed', async () => {
    const a = computer()
    a.openTab('bot_tab_1')
    ;(await a.run('act_1', 'run_1')).end()
    await a.settled()
    await a.watch('watch_1')
    expect(a.owners()).toEqual(['bot_tab_1'])
    await a.bots.removeBot(BOT, false)
    expect(a.owners()).toEqual([])
  })

  it('a watch that starts while a run takes the tab opens no owner\'s session on another free tab', async () => {
    const a = computer()
    a.openTab('bot_tab_1')
    a.openTab('bot_tab_2')
    ;(await a.run('act_1', 'run_1')).end()
    await a.settled()
    await a.watch('watch_1')
    expect(a.owners()).toEqual(['bot_tab_1'])
    // The run's open waits after the owner's session let the tab go, before its own session exists: the window renews
    // its watch then.
    let gate!: () => void
    const gated = new Promise<void>((resolve) => { gate = resolve })
    let reached!: () => void
    const atGate = new Promise<void>((resolve) => { reached = resolve })
    const dispatch = a.service.dispatch.bind(a.service)
    vi.spyOn(a.service, 'dispatch').mockImplementation(async (context, name, params) => {
      if (context.execution.runId === 'run_2') {
        reached()
        await gated
      }
      return dispatch(context, name, params)
    })
    const running = a.run('act_2', 'run_2')
    await atGate
    expect(a.owners()).toEqual([])
    await a.watch('watch_2')
    gate()
    await running
    expect(a.driving.get('bot_tab_1')?.runId).toBe('run_2')
    expect(a.driving.has('bot_tab_2')).toBe(false)
    expect(a.owners()).toEqual([])
  })
})

describe('views elsewhere follow the tab the bot used last', () => {
  it('moves the owner\'s session to the tab a run used, once that run ends', async () => {
    const a = computer()
    a.openTab('bot_tab_1')
    ;(await a.run('act_1', 'run_1')).end()
    await a.settled()
    await a.watch('watch_1')
    // A person on the other computer holds the bot's tab: the next run works in a tab of its own.
    const held = await a.remote.open(OTHER, BOT, { viewId: 'view_b' })
    const later = a.run('act_2', 'run_2')
    await vi.waitFor(() => expect(a.service.tabRequestState().tabRequests).toEqual([expect.objectContaining({ threadId: HOME, bot: true })]))
    a.openTab('bot_tab_2')
    const done = await later
    expect(a.driving.get('bot_tab_2')?.runId).toBe('run_2')
    // They give it back, and the run ends: the views follow its tab, as it left it.
    await a.remote.hold(OTHER, BOT, 'view_b', { op: 'release', holdId: held.hold!.id })
    done.end()
    await vi.waitFor(() => expect(a.owners()).toEqual(['bot_tab_2']))
  })
})

describe('the owner\'s session after a person\'s hold, and while it closes', () => {
  it('closes once the person gives the tab back, when no view watches any more', async () => {
    const a = computer({ viewerIdleMs: 50 })
    a.openTab('bot_tab_1')
    ;(await a.run('act_1', 'run_1')).end()
    await a.settled()
    const watching = await a.watch('watch_1')
    const held = await a.remote.open(OTHER, BOT, { viewId: 'view_b' })
    watching.drop()
    await new Promise((resolve) => setTimeout(resolve, 150))
    // Held all along: still there.
    expect(a.owners()).toEqual(['bot_tab_1'])
    await a.remote.hold(OTHER, BOT, 'view_b', { op: 'release', holdId: held.hold!.id })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(a.owners()).toEqual([])
  })

  it('a run starting while the owner\'s session closes waits for it, and keeps the bot\'s tab', async () => {
    const a = computer({ closeDelayMs: 50 })
    a.openTab('bot_tab_1')
    ;(await a.run('act_1', 'run_1')).end()
    await a.settled()
    const watching = await a.watch('watch_1')
    expect(a.owners()).toEqual(['bot_tab_1'])
    watching.unwatch()
    await a.run('act_2', 'run_2')
    expect(a.driving.get('bot_tab_1')?.runId).toBe('run_2')
    expect(a.service.tabRequestState().tabRequests).toEqual([])
  })
})

describe('Open it refused by the window says why', () => {
  it.each([
    ['This browser tab is in use by another agent execution', 'tab_in_use'],
    ['You have control of this tab; resume the agent to continue', 'tab_held']
  ])('refused with "%s": its reason is %s', async (message, reason) => {
    const a = computer({ refuseOwner: message })
    a.openTab('bot_tab_1')
    await expect(a.bots.open(BOT, undefined, { viewId: 'view_b', connectionId: `${RemoteBotBrowsers.connectionOf(OTHER)}:v1` }))
      .rejects.toMatchObject({ code: 'human_controlled', details: { reason } })
  })
})
