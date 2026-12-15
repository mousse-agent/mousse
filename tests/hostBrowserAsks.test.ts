/**
 * Asks for a person in the host browser pilot (`browser_request_human`), on real managed Chromium against a local fixture
 * site (skipped without it), through the bot's own runs (`BotTabs.turn`) and a thread agent's calls
 * (`MmsBrowserService.dispatch`): each ask is its own and stays on the page the run used last; only that page pauses
 * agents; a person resumes one deliberately (holding that page, naming that ask); a Stop of the run ends its asks.
 *
 * Inputs listed: two runs asking at once (the same reason too); Show of each page; an agent acting on an asked page and on
 * another; plain release, a hold lost, the turn's end; Resume with another id, on another page, without a hold, and right;
 * a Stop; asking with no page.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserBroker } from '../src/mms/browser/BrowserBroker'
import { MmsBrowserService } from '../src/mms/browser/MmsBrowserService'
import { BrowserArtifactService } from '../src/mms/browser/BrowserArtifactService'
import { createAllowHttpPolicy } from '../src/mms/browser/defaultPorts'
import { HOST_BROWSER_SESSION_ID } from '../src/mms/browser/host/hostAdapters'
import { hostBrowserPilotFromEnv } from '../src/mms/platform/MmsProfilePlatform'
import { ExecutionPolicyService } from '../src/mms/execution/ExecutionPolicyService'
import { browserToolCapability } from '../src/mms/orchestrator/browser/tools'
import { BotTabs } from '../src/mms/bots/browser/BotTabs'
import { BROWSER_AUTOMATION_TOOLS, type BrowserAutomationTool, type BrowserToolContext } from '../src/shared/browser/automation'
import { encodeMessage } from '../src/mms/netEngine/session/frame'
import { askDisplay } from '../src/mms/browser/host/HostBrowserTabs'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()
// The integration run sets this: real Chromium is then required, never skipped.
if (process.env.MOUSSE_REQUIRE_REAL_BROWSER === '1' && !chrome.ok) throw new Error(`Managed Chromium is required: ${chrome.message}`)
const profileId = '77777777-7777-4777-8777-77777777777f'
const HOME = 'bot-home'
const THREAD = 'pilot-thread'
/** A bot id as the bots routes accept it (lower-case letters, digits and hyphens). */
const botId = 'helper-bot'
const VIEW = 'view-desk'
const CONNECTION = 'gui-window'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

const tools = [...BROWSER_AUTOMATION_TOOLS]
const policy = new ExecutionPolicyService().snapshot(profileId, { allowedTools: [...tools], allowedCapabilities: [...new Set(tools.map(browserToolCapability))], allowedEffects: ['read', 'external'], maxToolCalls: 500, maxElapsedMs: 600_000 })

async function harness() {
  const root = await mkdtemp(join(tmpdir(), 'mousse-host-asks-'))
  const workerArtifactRoot = join(root, 'worker-artifacts')
  await mkdir(workerArtifactRoot)
  const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
  await broker.start()
  const site = await startFixtureSite()
  const browser = new MmsBrowserService({ profileId, profileRoot: root, workerArtifactRoot, artifacts: new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot }),
    installationBrowserRoot: MANAGED_BROWSER_ROOT, isBotHomeThread: (id) => id === HOME, tabWait: { timeoutMs: 0 },
    threadExists: (id) => id === HOME || id === THREAD, createManagedBackend: () => broker,
    views: { computerName: 'Studio' }, ...hostBrowserPilotFromEnv({ MOUSSE_HOST_BROWSER_PILOT_THREADS: `${HOME},${THREAD}` }) })
  cleanups.push(async () => { await browser.dispose(); await broker.close(); await site.close(); await rm(root, { force: true, recursive: true }) })
  const bot = new BotTabs({ profileId, browser: () => browser, homeThread: (id) => (id === botId ? HOME : undefined), botOfHomeThread: (id) => (id === HOME ? botId : undefined), listedSettleMs: 1 })
  cleanups.push(() => bot.dispose())
  const turn = (lane: 'chat' | 'run') => {
    const started = bot.turn({ botId, activationId: `a-${lane}`, runId: `r-${lane}`, homeThreadId: HOME, lane, signal: new AbortController().signal })!
    const context = { execution: started.binding.execution, policy: started.binding.policy }
    return (tool: BrowserAutomationTool, args: Record<string, unknown>) => started.runtime.dispatch(context, tool, args)
  }
  return { browser, bot, turn, url: `${site.origin}/form.html` }
}

describe.skipIf(!chrome.ok)('asks for a person in the host browser pilot', () => {
  it('two runs\' asks are each their own, on each run\'s page; only that page pauses; Resume is deliberate; a Stop ends its asks', async () => {
    const { browser, bot, turn, url } = await harness()
    const chat = turn('chat')
    const work = turn('run')
    const opened = await Promise.all([chat('browser_open', { url: `${url}?chat` }), work('browser_open', { url: `${url}?work` })])
    const [chatPage, workPage] = opened.map((output) => output.observation!.tabId)
    const asked = await Promise.all([chat, work].map((call) => call('browser_request_human', { sessionId: HOST_BROWSER_SESSION_ID, reason: 'Sign in please' })))
    expect(asked.map((output) => output.handoff?.state)).toEqual(['waiting-human', 'waiting-human'])
    const [chatAsk, workAsk] = asked.map((output) => output.handoff!.requestId)
    // The same reason, two asks.
    expect(chatAsk).not.toBe(workAsk)
    // Each page shows its own ask, and the list names the newest.
    const shown = async (tabId: string) => (await bot.tab(botId, VIEW, { op: 'show', tabId }, CONNECTION)).browser as { asks?: string; ask?: { requestId: string; tabId: string } }
    expect((await shown(chatPage!)).ask).toEqual({ tabId: chatPage, requestId: chatAsk })
    expect((await shown(workPage!)).ask).toEqual({ tabId: workPage, requestId: workAsk })
    await expect.poll(() => bot.listed(botId)?.asks, { timeout: 5_000 }).toBe('Sign in please')
    // Only the asked page pauses: the chat run's action there is refused; a page with no ask acts.
    const look = await chat('browser_find', { sessionId: HOST_BROWSER_SESSION_ID, tabId: chatPage, query: 'Name' })
    await expect(chat('browser_act', { sessionId: HOST_BROWSER_SESSION_ID, tabId: chatPage, generation: look.generation, observationId: look.observationId, controlLeaseId: look.controlLeaseId, action: { type: 'reload' } }))
      .rejects.toMatchObject({ code: 'human_controlled' })
    const fresh = await chat('browser_tabs', { sessionId: HOST_BROWSER_SESSION_ID, operation: 'new', url: `${url}?other` })
    const other = await chat('browser_find', { sessionId: HOST_BROWSER_SESSION_ID, tabId: fresh.tab!.id, query: 'Name' })
    await expect(chat('browser_act', { sessionId: HOST_BROWSER_SESSION_ID, tabId: fresh.tab!.id, generation: other.generation, observationId: other.observationId, controlLeaseId: other.controlLeaseId, action: { type: 'reload' } })).resolves.toBeDefined()
    const views = browser.views
    const openAsks = async () => ((await views.view(HOME, { viewId: VIEW, connectionId: CONNECTION })) as { hostAsks?: Array<{ requestId: string }> }).hostAsks?.map((ask) => ask.requestId).sort()
    expect(await openAsks()).toEqual([chatAsk, workAsk].sort())
    // Nothing answers an ask by itself: holding and plainly releasing the page, a hold lost, the run's turn ending.
    await views.tab(HOME, VIEW, { op: 'show', tabId: workPage! }, CONNECTION)
    const hold = (await views.hold(HOME, VIEW, { op: 'take', platform: 'other' }, CONNECTION)).hold!
    await views.hold(HOME, VIEW, { op: 'release', holdId: hold.id }, CONNECTION)
    const again = (await views.hold(HOME, VIEW, { op: 'take', platform: 'other' }, CONNECTION)).hold!
    await views.endHoldsOf(CONNECTION, [HOME])
    bot.activationEnded({ botId, activationId: 'a-run' })
    expect(await openAsks()).toEqual([chatAsk, workAsk].sort())
    // Resume is deliberate: not without this view's current hold, not another page's ask, not an unknown one.
    await expect(views.resumeAsk(HOME, VIEW, again.id, workAsk, CONNECTION)).rejects.toMatchObject({ code: 'hold_ended' })
    const held = (await views.hold(HOME, VIEW, { op: 'take', platform: 'other' }, CONNECTION)).hold!
    await expect(views.resumeAsk(HOME, VIEW, held.id, chatAsk, CONNECTION)).rejects.toMatchObject({ code: 'stale_request' })
    await expect(views.resumeAsk(HOME, VIEW, held.id, 'ask_unknown', CONNECTION)).rejects.toMatchObject({ code: 'stale_request' })
    expect(await openAsks()).toEqual([chatAsk, workAsk].sort())
    // The right one: only that ask ends.
    await views.resumeAsk(HOME, VIEW, held.id, workAsk, CONNECTION)
    expect(await openAsks()).toEqual([chatAsk])
    // A Stop of the chat run ends its ask.
    bot.activationEnded({ botId, activationId: 'a-chat', stopped: true })
    await expect.poll(openAsks, { timeout: 5_000 }).toEqual([])
  }, 90_000)

  it('a thread agent asks on its own page, and is refused when it has no page to ask about', async () => {
    const { browser, url } = await harness()
    const context = (runId: string): BrowserToolContext => ({ execution: { profileId, threadId: THREAD, runId, turnId: runId, actor: { kind: 'main' }, source: 'cli', policySnapshotId: policy.id, cancellationId: runId }, policy })
    const none = await browser.dispatch(context('run-empty'), 'browser_request_human', { sessionId: HOST_BROWSER_SESSION_ID, reason: 'Help' })
    expect(none).toMatchObject({ ok: false, error: { code: 'invalid_action' } })
    // Nothing was opened for it.
    expect(browser.hostTabs!.inventory({ owner: browser.hostOwnerOf(THREAD)!, clientKey: 'check', access: 'read' }).tabs).toEqual([])
    const opened = await browser.dispatch(context('run-a'), 'browser_open', { url })
    expect(opened.ok).toBe(true)
    const asked = await browser.dispatch(context('run-a'), 'browser_request_human', { sessionId: HOST_BROWSER_SESSION_ID, reason: 'Check the form' })
    expect(asked).toMatchObject({ ok: true, value: { handoff: { state: 'waiting-human' } } })
    // The run finishing does not answer it; a Stop of it does.
    await browser.runEnded('run-a', THREAD)
    const listed = () => browser.hostTabs!.inventory({ owner: browser.hostOwnerOf(THREAD)!, clientKey: 'check', access: 'read' }).tabs.flatMap((tab) => tab.asks ?? [])
    expect(listed()).toHaveLength(1)
    await browser.runEnded('run-a', THREAD, { stopped: true })
    expect(listed()).toHaveLength(0)
  }, 60_000)

  it.each([
    ['ascii', 'x'.repeat(4096)],
    ['cjk', '漢'.repeat(4096)],
    ['emoji', '😀'.repeat(2048)],
    ['escapes', `x${'\u0001'.repeat(2000)}"\\`.repeat(2)],
    ['mixed', ['漢', '😀', 'x', '\u0001', '"'].join('').repeat(600)]
  ])('64 open asks with long %s reasons fit one message to a watching view, all of them, in order', async (_kind, reason) => {
    const { browser, turn, url } = await harness()
    const run = turn('chat')
    await run('browser_open', { url })
    const ids: string[] = []
    for (let index = 0; index < 64; index++) {
      if (index > 0 && index % 16 === 0) await run('browser_tabs', { sessionId: HOST_BROWSER_SESSION_ID, operation: 'new', url: `${url}?n=${index}` })
      ids.push((await run('browser_request_human', { sessionId: HOST_BROWSER_SESSION_ID, reason: index === 0 ? 'Please review the address.' : reason })).handoff!.requestId)
    }
    const { frame: _frame, ...view } = await browser.views.watch(HOME, 'w-size', { width: 720, fps: 5, viewId: VIEW, connectionId: CONNECTION, emit: async () => undefined }) as { frame?: unknown; hostAsks: Array<{ requestId: string; reason: string }> }
    // Every ask, in the order asked; a short reason whole, a long one cut with an ellipsis, never broken mid-character.
    expect(view.hostAsks.map((ask) => ask.requestId)).toEqual(ids)
    expect(view.hostAsks[0]!.reason).toBe('Please review the address.')
    for (const ask of view.hostAsks.slice(1)) {
      expect(ask.reason.endsWith('…')).toBe(true)
      expect(reason.startsWith(ask.reason.slice(0, -1))).toBe(true)
      expect(ask.reason).toBe(ask.reason.toWellFormed())
    }
    // The whole view, as the engine sends it, fits one message.
    expect(() => encodeMessage({ t: 'view', browser: view, acks: true })).not.toThrow()
    // The host keeps each whole reason, and the oldest ask is still there to answer.
    const owner = browser.hostOwnerOf(HOME)!
    const kept = browser.hostTabs!.inventory({ owner, clientKey: 'check', access: 'read' }).tabs.flatMap((tab) => tab.asks ?? [])
    expect(kept.find((ask) => ask.requestId === ids[1])?.reason).toBe(reason)
    const firstPage = browser.hostTabs!.inventory({ owner, clientKey: 'check', access: 'read' }).tabs.find((tab) => tab.asks?.some((ask) => ask.requestId === ids[0]))!
    await browser.views.tab(HOME, VIEW, { op: 'show', tabId: firstPage.id }, CONNECTION)
    const hold = (await browser.views.hold(HOME, VIEW, { op: 'take', platform: 'other' }, CONNECTION)).hold!
    await browser.views.resumeAsk(HOME, VIEW, hold.id, ids[0]!, CONNECTION)
    const after = browser.hostTabs!.inventory({ owner, clientKey: 'check', access: 'read' }).tabs.flatMap((tab) => tab.asks ?? []).map((ask) => ask.requestId)
    expect(after).toEqual(ids.slice(1))
    browser.views.unwatch(HOME, 'w-size', CONNECTION)
    expect(askDisplay('short')).toBe('short')
  }, 120_000)

  it('the bot\'s owner resumes one ask through the bot\'s own browser (its home and view), and only that one', async () => {
    const { browser, bot, turn, url } = await harness()
    const chat = turn('chat')
    const work = turn('run')
    const opened = await Promise.all([chat('browser_open', { url: `${url}?chat` }), work('browser_open', { url: `${url}?work` })])
    const [chatPage] = opened.map((output) => output.observation!.tabId)
    const [chatAsk, workAsk] = (await Promise.all([chat, work].map((call) => call('browser_request_human', { sessionId: HOST_BROWSER_SESSION_ID, reason: 'Same reason' })))).map((output) => output.handoff!.requestId)
    await bot.tab(botId, VIEW, { op: 'show', tabId: chatPage! }, CONNECTION)
    const hold = (await bot.hold(botId, VIEW, { op: 'take', platform: 'other' }, CONNECTION)).hold!
    // Another page's ask, under this hold: refused; this page's: only it ends.
    await expect(bot.resumeAsk(botId, VIEW, hold.id, workAsk!, CONNECTION)).rejects.toMatchObject({ code: 'stale_request' })
    const answer = await bot.resumeAsk(botId, VIEW, hold.id, chatAsk!, CONNECTION)
    expect((answer.browser as { hostAsks?: Array<{ requestId: string }> }).hostAsks?.map((ask) => ask.requestId)).toEqual([workAsk])
    const owner = browser.hostOwnerOf(HOME)!
    expect(browser.hostTabs!.inventory({ owner, clientKey: 'check', access: 'read' }).tabs.flatMap((tab) => tab.asks ?? []).map((ask) => ask.requestId)).toEqual([workAsk])
  }, 60_000)

  it('watching views hear asks arrive, a Resume and a Stop at once, in order, with no renewal and nothing per picture', async () => {
    const { browser, bot, turn, url } = await harness()
    const chat = turn('chat')
    const work = turn('run')
    const [a, b] = (await Promise.all([chat('browser_open', { url: `${url}?a` }), work('browser_open', { url: `${url}?b` })])).map((output) => output.observation!.tabId!)
    type Event = { hostAsks?: Array<{ requestId: string }>; ask?: { requestId: string } | null; frame?: unknown }
    const desk: Event[] = []
    const phone: Event[] = []
    const owner: Event[] = []
    const views = browser.views
    await views.tab(HOME, VIEW, { op: 'show', tabId: a }, CONNECTION)
    await views.watch(HOME, 'w-desk', { width: 480, fps: 5, viewId: VIEW, connectionId: CONNECTION, emit: async (event) => void desk.push(event as Event) })
    // A view in another window that names no page: it shows the first open page (A).
    await views.watch(HOME, 'w-phone', { width: 480, fps: 5, viewId: 'view-phone', connectionId: 'remote:phone', emit: async (event) => void phone.push(event as Event) })
    // The bot's own browser view.
    await bot.watch(botId, 'w-bot', { width: 480, fps: 5, viewId: 'view-bot', connectionId: 'bot-window', emit: async (event) => void owner.push(event as Event) })
    const last = (stream: Event[]) => [...stream].reverse().find((event) => event.hostAsks !== undefined)
    const ids = (event: Event | undefined) => event?.hostAsks?.map((ask) => ask.requestId)
    // Asks on B, then A, with the same reason: each its own, oldest first; A's is the one the views on A show.
    const onB = (await work('browser_request_human', { sessionId: HOST_BROWSER_SESSION_ID, reason: 'Same' })).handoff!.requestId
    const onA = (await chat('browser_request_human', { sessionId: HOST_BROWSER_SESSION_ID, reason: 'Same' })).handoff!.requestId
    for (const stream of [desk, phone, owner]) await expect.poll(() => ids(last(stream)), { timeout: 3_000 }).toEqual([onB, onA])
    expect(last(desk)?.ask).toEqual({ tabId: a, requestId: onA })
    expect(last(phone)?.ask).toEqual({ tabId: a, requestId: onA })
    // A held page's plain release and a lost hold change nothing.
    const hold = (await views.hold(HOME, VIEW, { op: 'take', platform: 'other' }, CONNECTION)).hold!
    await views.hold(HOME, VIEW, { op: 'release', holdId: hold.id }, CONNECTION)
    // Resume A from the view holding it: both views hear it, the shown ask clears explicitly.
    const again = (await views.hold(HOME, VIEW, { op: 'take', platform: 'other' }, CONNECTION)).hold!
    await views.resumeAsk(HOME, VIEW, again.id, onA, CONNECTION)
    for (const stream of [desk, phone, owner]) await expect.poll(() => ids(last(stream)), { timeout: 3_000 }).toEqual([onB])
    expect(last(desk)?.ask).toBeNull()
    expect(last(phone)?.ask).toBeNull()
    // A Stop of the work run clears B: an explicit empty list.
    bot.activationEnded({ botId, activationId: 'a-run', stopped: true })
    for (const stream of [desk, phone, owner]) await expect.poll(() => ids(last(stream)), { timeout: 3_000 }).toEqual([])
    // Steady: pictures may come, but no ask is told again while nothing changes.
    const counts = [desk, phone, owner].map((stream) => stream.filter((event) => event.hostAsks !== undefined).length)
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect([desk, phone, owner].map((stream) => stream.filter((event) => event.hostAsks !== undefined).length)).toEqual(counts)
  }, 90_000)

  it('a run closing the page views watch moves every view to the page left, with that page\'s ask, picture and list', async () => {
    const { browser, bot, turn, url } = await harness()
    const chat = turn('chat')
    const work = turn('run')
    const [a, b] = (await Promise.all([chat('browser_open', { url: `${url}?a` }), work('browser_open', { url: `${url}?b` })])).map((output) => output.observation!.tabId!)
    const owner = browser.hostOwnerOf(HOME)!
    expect(browser.hostTabs!.inventory({ owner, clientKey: 'check', access: 'read' }).safeTabClose).toBe(true)
    await chat('browser_request_human', { sessionId: HOST_BROWSER_SESSION_ID, reason: 'On A' })
    const onB = (await work('browser_request_human', { sessionId: HOST_BROWSER_SESSION_ID, reason: 'On B' })).handoff!.requestId
    type Event = { hostAsks?: unknown[]; ask?: { tabId: string; requestId: string } | null; tabs?: Array<{ id: string }>; frame?: { pageKey?: string } }
    const views = browser.views
    // A view that chose A, one that names no page (the first: A), and the bot's own view.
    const chose: Event[] = []
    const implicit: Event[] = []
    const ownView: Event[] = []
    await views.tab(HOME, VIEW, { op: 'show', tabId: a }, CONNECTION)
    await views.watch(HOME, 'w-chose', { width: 480, fps: 5, viewId: VIEW, connectionId: CONNECTION, emit: async (event) => void chose.push(event as Event) })
    await views.watch(HOME, 'w-implicit', { width: 480, fps: 5, viewId: 'view-phone', connectionId: 'remote:phone', emit: async (event) => void implicit.push(event as Event) })
    await bot.watch(botId, 'w-bot', { width: 480, fps: 5, viewId: 'view-bot', connectionId: 'bot-window', emit: async (event) => void ownView.push(event as Event) })
    const streams = [chose, implicit, ownView]
    for (const stream of streams) await expect.poll(() => stream.some((event) => event.frame?.pageKey && JSON.parse(event.frame.pageKey)[0] === a), { timeout: 10_000 }).toBe(true)
    const marks = streams.map((stream) => stream.length)
    // The chat run closes A, the page they watch.
    await chat('browser_tabs', { sessionId: HOST_BROWSER_SESSION_ID, operation: 'close', tabId: a })
    for (const [index, stream] of streams.entries()) {
      const after = () => stream.slice(marks[index])
      // B's picture comes, B's ask is shown, and the list has only B: no renewal, no new list change needed.
      await expect.poll(() => after().some((event) => event.frame?.pageKey && JSON.parse(event.frame.pageKey)[0] === b), { timeout: 10_000 }).toBe(true)
      await expect.poll(() => [...after()].reverse().find((event) => event.ask !== undefined)?.ask, { timeout: 5_000 }).toEqual({ tabId: b, requestId: onB })
      expect([...after()].reverse().find((event) => event.tabs)?.tabs?.map((tab) => tab.id)).toEqual([b])
      // Nothing of A comes after B's first picture.
      const firstB = after().findIndex((event) => event.frame?.pageKey && JSON.parse(event.frame.pageKey)[0] === b)
      expect(after().slice(firstB).some((event) => event.frame?.pageKey && JSON.parse(event.frame.pageKey)[0] === a)).toBe(false)
    }
    // A fresh read of the view that chose A says B too.
    const read = await views.view(HOME, { viewId: VIEW, connectionId: CONNECTION }) as { tabId?: string; ask?: { requestId: string } }
    expect(read.tabId).toBe(b)
    expect(read.ask?.requestId).toBe(onB)
  }, 90_000)
})
