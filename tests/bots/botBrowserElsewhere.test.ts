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

function computer() {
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
      const uiTabId = params.uiTabId as string
      const runId = params.runId as string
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
  const bots = new BotTabs({ profileId: PROFILE, browser: () => service, homeThread: () => HOME })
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
  return { service, bots, remote, run, openTab, driving, sessions, frameAsks, settled }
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
})
