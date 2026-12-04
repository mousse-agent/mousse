/**
 * A thread agent's browser without a window, watched and taken over from the thread (`browser.view.*`),
 * on real managed Chromium (needs the managed Chrome; skipped without it). The agent's calls go through
 * the thread's browser (`MmsBrowserService.dispatch`), as a turn sent from the command line makes them.
 *
 * - The person watches it, takes it over, and a sentence typed with Enter lands whole.
 * - While they hold it, the agent's act and new tab in it are refused in the user's terms; reads go on;
 *   after Give back the agent acts again. Taking over mid-action tells the agent whether it took effect.
 * - Each session is a browser of its own: while the person holds one, the agent opens and uses another,
 *   and the held one keeps its hold, picture and input; either can close while the other is in use.
 * - The view follows the thread's newest open session, stays on the one a person holds while they hold
 *   it, and says when none is open; another thread's view never reaches it.
 * - A hold lasts while its window says it is there, and ends when it stops, as a bot's does.
 * - An agent that asked for a person (`browser_request_human`) has the browser again in a later turn when nobody holds it.
 * - Nothing is captured while nobody watches.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserBroker } from '../src/mms/browser/BrowserBroker'
import { MmsBrowserService } from '../src/mms/browser/MmsBrowserService'
import { BrowserArtifactService } from '../src/mms/browser/BrowserArtifactService'
import { createAllowHttpPolicy } from '../src/mms/browser/defaultPorts'
import { BrowserAutomationError } from '../src/mms/browser/automation/BrowserSessionManager'
import { ExecutionPolicyService } from '../src/mms/execution/ExecutionPolicyService'
import { dispatchBrowserTool } from '../src/mms/orchestrator/browser/dispatch'
import { snapshotBrowserExecutionBinding } from '../src/mms/orchestrator/browser/binding'
import { browserToolCapability } from '../src/mms/orchestrator/browser/tools'
import { BROWSER_AUTOMATION_TOOLS, type BrowserToolContext } from '../src/shared/browser/automation'
import type { BrowserRuntimePort } from '../src/shared/browser/runtime'
import { BROWSER_MODIFIERS, type BrowserObservation, type BrowserSessionRecord } from '../src/shared/browser/types'
import type { ThreadBrowserFrameEvent } from '../src/shared/browser/threadView'
import type { ThreadBrowserTabFrameEvent } from '../src/mms/browser/viewer/ThreadBrowsers'
import type { WatchedBrowserAck, WatchedBrowserInput, WatchedBrowserSent } from '../src/shared/browser/watched'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()
const profileId = '44444444-4444-4444-8444-444444444444'
const THREAD = 'thread-agent'
const OTHER = 'thread-other'
const VIEW = 'view-one'
const PLATFORM = process.platform === 'darwin' ? 'mac' as const : 'other' as const
/** What the agent reads when it acts, opens or loads while the person holds its browser. */
const USER_HOLDS = /^human_controlled: The user is using this browser now\. It comes back to you once they leave it for 15 seconds, reply or close it: carry on without it meanwhile, or ask them in your reply\.$/
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function fixture(options: { holdLeaseMs?: number; personWaitMs?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mousse-thread-browser-'))
  const workerArtifactRoot = join(root, 'worker-artifacts')
  await mkdir(workerArtifactRoot)
  const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
  await broker.start()
  const artifacts = new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot })
  const browser = new MmsBrowserService({ profileId, profileRoot: root, workerArtifactRoot, artifacts, installationBrowserRoot: MANAGED_BROWSER_ROOT,
    threadExists: (threadId) => threadId === THREAD || threadId === OTHER, createManagedBackend: () => broker,
    // The agent's actions wait a moment for a person who holds the browser (a real one waits 20 seconds).
    views: { computerName: 'Test computer', personWaitMs: options.personWaitMs ?? 300, ...(options.holdLeaseMs ? { holdLeaseMs: options.holdLeaseMs } : {}) } })
  const site = await startFixtureSite()
  cleanups.push(async () => {
    await browser.dispose()
    await broker.close()
    await site.close()
    await rm(root, { force: true, recursive: true })
  })
  // The thread's agent, as a turn sent from the command line drives it: the managed browser, through the thread's browser.
  const tools = [...BROWSER_AUTOMATION_TOOLS]
  const policy = new ExecutionPolicyService().snapshot(profileId, { allowedTools: [...tools], allowedCapabilities: [...new Set(tools.map(browserToolCapability))], allowedEffects: ['read', 'external'], maxToolCalls: 500, maxElapsedMs: 600_000 })
  const binding = (threadId: string, turnId = `turn-${threadId}`) => snapshotBrowserExecutionBinding({ mode: 'structured', vision: false, policy,
    execution: { profileId, threadId, turnId, actor: { kind: 'main' }, source: 'cli', policySnapshotId: policy.id, cancellationId: turnId } })
  const port: BrowserRuntimePort = {
    resolveTarget: () => ({ backend: 'managed-chromium' }),
    requestAccess: async () => 'already-allowed',
    dispatch: async (context, name, args) => {
      const result = await browser.dispatch(context, name, args)
      if (!result.ok) throw new BrowserAutomationError(result.error)
      return result.value
    }
  }
  /** One call of the thread agent's, as the model sees the answer. */
  const agent = async (name: string, args: Record<string, unknown>, threadId = THREAD, turnId?: string) => {
    const answer = await dispatchBrowserTool({ port, binding: binding(threadId, turnId), name, args })
    return { isError: answer.isError, text: answer.text, json: (() => { try { return JSON.parse(answer.text) as Record<string, unknown> } catch { return {} } })() }
  }
  const reader: BrowserToolContext = { execution: { profileId, threadId: THREAD, turnId: 'reader', actor: { kind: 'main' }, source: 'schedule', policySnapshotId: policy.id, cancellationId: 'reader' }, policy, target: { backend: 'managed-chromium' } }
  const lifecycle = (sessionId: string): BrowserSessionRecord['lifecycle'] => browser.sessions.trustedSessionScope({ profileId, threadId: THREAD, sessionId }).record.lifecycle
  /** What the page wrote down (it notes every input that reached it). */
  const page = async (sessionId: string): Promise<string> => {
    const seen = await browser.tools.invoke('browser_observe', { sessionId }, reader)
    if (!seen.ok) throw new Error(seen.error.message)
    const observation = seen.value.observation as BrowserObservation
    return `${observation.elements.map((element) => `${element.name ?? ''} ${element.text ?? ''}`).join(' ')} ${observation.title}`
  }
  const events: ThreadBrowserFrameEvent[] = []
  const watch = () => browser.views.watch(THREAD, 'w1', { width: 960, fps: 30, connectionId: 'c1', viewId: VIEW, emit: async (event) => { events.push(event) } })
  const shown = (): number | undefined => {
    const ids = events.map((event) => event.frame?.id ?? 0).filter((id) => id > 0)
    return ids.length ? Math.max(...ids) : undefined
  }
  // Each hold numbers its inputs from 1, as a window's does.
  const counts = new Map<string, number>()
  const send = async (holdId: string, inputs: WatchedBrowserInput[]): Promise<WatchedBrowserAck[]> => {
    const picture = shown()
    let seq = counts.get(holdId) ?? 0
    const sent: WatchedBrowserSent[] = inputs.map((input) => ({ seq: ++seq, input, ...(picture !== undefined ? { picture } : {}) }))
    counts.set(holdId, seq)
    return (await browser.views.send(THREAD, VIEW, holdId, sent, 'c1')).acks
  }
  /** The agent fills the form's field (the top text field) and presses Send, each step on a fresh look, as a model does. */
  const submit = async (sessionId: string, text: string) => {
    const look = async () => (await agent('browser_observe', { sessionId })).json as { observation: BrowserObservation; session: BrowserSessionRecord }
    const act = (seen: Awaited<ReturnType<typeof look>>, action: Record<string, unknown>) => agent('browser_act', { sessionId, tabId: seen.observation.tabId,
      generation: seen.observation.generation, observationId: seen.observation.observationId, controlLeaseId: seen.session.controlLeaseId, action })
    const filling = await look()
    const field = filling.observation.elements.filter((element) => element.role === 'textbox' && element.bounds).sort((a, b) => a.bounds!.y - b.bounds!.y || a.bounds!.x - b.bounds!.x)[0]!
    const filled = await act(filling, { type: 'fill', target: { kind: 'ref', ref: field.ref }, text })
    if (filled.isError) return filled
    const sending = await look()
    return act(sending, { type: 'click', target: { kind: 'ref', ref: sending.observation.elements.find((element) => element.name === 'Send')!.ref } })
  }
  return { browser, agent, page, lifecycle, watch, events, send, submit, origin: site.origin }
}

function keysFor(text: string): WatchedBrowserInput[] {
  return [...text].flatMap((char): WatchedBrowserInput[] => {
    const upper = char.toUpperCase()
    const code = char === ' ' ? 'Space' : /[a-z]/i.test(char) ? `Key${upper}` : /\d/.test(char) ? `Digit${char}` : ''
    const keyCode = char === ' ' ? 32 : upper.charCodeAt(0)
    const shift = /[A-Z]/.test(char) ? BROWSER_MODIFIERS.shift : 0
    return [
      { kind: 'keys', type: 'down', key: char, code, keyCode, modifiers: shift, text: char },
      { kind: 'keys', type: 'up', key: char, code, keyCode, modifiers: shift }
    ]
  })
}
const press = (x: number, y: number): WatchedBrowserInput[] => [
  { kind: 'pointer', type: 'move', x, y, button: 'none', buttons: 0 },
  { kind: 'pointer', type: 'down', x, y, button: 'left', buttons: 1, clicks: 1 },
  { kind: 'pointer', type: 'up', x, y, button: 'left', buttons: 0, clicks: 1 }
]
const enter: WatchedBrowserInput[] = [
  { kind: 'keys', type: 'down', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0 },
  { kind: 'keys', type: 'up', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0 }
]

type Opened = { session: BrowserSessionRecord; observation: BrowserObservation }

describe.skipIf(!chrome.ok)('a thread agent\'s browser without a window, from the thread', () => {
  it('is watched and taken over: a sentence and Enter land whole; the agent acts and loads nothing in it until it is given back', async () => {
    const { browser, agent, page, lifecycle, watch, events, send, origin } = await fixture()
    const frames = vi.spyOn(browser.sessions, 'viewerNext')
    const opened = (await agent('browser_open', { url: `${origin}/input-lab.html` })).json as Opened
    const sessionId = opened.session.id
    // Nobody watches yet: the thread's view knows the browser, and nothing is captured.
    expect(await browser.views.view(THREAD, { viewId: VIEW, connectionId: 'c1' })).toMatchObject({ open: true, control: 'bot' })
    await sleep(300)
    expect(frames).not.toHaveBeenCalled()

    await watch()
    await expect.poll(() => events.filter((event) => event.frame).length, { timeout: 10_000 }).toBeGreaterThan(0)
    const { hold, browser: held } = await browser.views.hold(THREAD, VIEW, { op: 'take', platform: PLATFORM }, 'c1')
    expect(held).toMatchObject({ open: true, control: 'owner', holder: 'this-view' })
    expect(lifecycle(sessionId)).toBe('human-controlled')

    // The person clicks the field, types a sentence and presses Enter: it lands whole.
    const sentence = 'The quick brown fox jumps over the lazy dog'
    const acks = await send(hold!.id, [...press(240, 48), ...keysFor(sentence), ...enter])
    expect(acks.every((ack) => ack.status === 'applied')).toBe(true)
    await expect.poll(() => page(sessionId), { timeout: 5_000 }).toContain(`submitted:${sentence}`)

    // While they hold it, the agent acts and loads nothing in it, and hears why in the user's terms; it still reads.
    const seen = (await agent('browser_observe', { sessionId })).json as { observation: BrowserObservation; session: BrowserSessionRecord }
    expect(seen.observation.sessionId).toBe(sessionId)
    const sendButton = seen.observation.elements.find((element) => element.name === 'Send')!
    const acted = await agent('browser_act', { sessionId, tabId: seen.observation.tabId, generation: seen.observation.generation, observationId: seen.observation.observationId,
      controlLeaseId: opened.session.controlLeaseId, action: { type: 'click', target: { kind: 'ref', ref: sendButton.ref } } })
    expect(acted).toMatchObject({ isError: true })
    expect(acted.text).toMatch(USER_HOLDS)
    const refused = await agent('browser_tabs', { sessionId, operation: 'new', url: `${origin}/nav-a.html` })
    expect(refused.isError).toBe(true)
    expect(refused.text).toMatch(USER_HOLDS)
    expect(browser.sessions.listThreadSessions({ profileId, threadId: THREAD })).toHaveLength(1)

    // Give back: the agent has it again and acts.
    await browser.views.hold(THREAD, VIEW, { op: 'release', holdId: hold!.id }, 'c1')
    expect(lifecycle(sessionId)).not.toBe('human-controlled')
    const again = (await agent('browser_observe', { sessionId })).json as { observation: BrowserObservation; session: BrowserSessionRecord }
    const clicked = await agent('browser_act', { sessionId, tabId: again.observation.tabId, generation: again.observation.generation, observationId: again.observation.observationId,
      controlLeaseId: again.session.controlLeaseId, action: { type: 'click', target: { kind: 'ref', ref: again.observation.elements.find((element) => element.name === 'Send')!.ref } } })
    expect(clicked.isError).toBe(false)
  }, 90_000)

  it('taking over while the agent acts tells it the user took over, and whether its action took effect', async () => {
    const { browser, agent, origin } = await fixture()
    const opened = (await agent('browser_open', { url: `${origin}/input-lab.html` })).json as Opened
    await browser.views.view(THREAD, { viewId: VIEW, connectionId: 'c1' })
    const seen = opened.observation
    const go = seen.elements.find((element) => element.name === 'Send')!
    // The agent clicks Send; its cursor glides there first, and the person takes over meanwhile.
    const acting = agent('browser_act', { sessionId: seen.sessionId, tabId: seen.tabId, generation: seen.generation, observationId: seen.observationId,
      controlLeaseId: opened.session.controlLeaseId, action: { type: 'click', target: { kind: 'ref', ref: go.ref } } })
    await sleep(60)
    await browser.views.hold(THREAD, VIEW, { op: 'take', platform: PLATFORM }, 'c1')
    const told = await acting
    expect(told.isError).toBe(true)
    const result = told.json as { action: { outcome: string; code: string; takeover: string; message: string } }
    expect(result.action).toMatchObject({ outcome: 'blocked', code: 'human_controlled', takeover: 'not-applied' })
    expect(result.action.message).toMatch(/^The user took over the browser before this action ran: it was not applied\. .* It comes back to you once they leave it for 15 seconds, reply or close it\.$/)
  }, 60_000)

  it('follows the thread\'s newest open session, stays on the one a person holds, and says when there is none; another thread\'s view never reaches it', async () => {
    const { browser, agent, lifecycle, origin } = await fixture()
    const holding = (): string[] => browser.sessions.listThreadSessions({ profileId, threadId: THREAD }).filter((record) => lifecycle(record.id) === 'human-controlled').map((record) => record.id)
    const take = async (): Promise<string> => (await browser.views.hold(THREAD, VIEW, { op: 'take', platform: PLATFORM }, 'c1')).hold!.id
    const giveBack = (holdId: string) => browser.views.hold(THREAD, VIEW, { op: 'release', holdId }, 'c1')
    const first = ((await agent('browser_open', { url: `${origin}/form.html` })).json as Opened).session.id
    let hold = await take()
    expect(holding()).toEqual([first])
    // A browser the agent opens while the person holds one opens beside it, and the view stays on the held one; once
    // given back, the view follows the newest.
    const newest = (await agent('browser_open', { url: `${origin}/nav-a.html` })).json as Opened
    const second = newest.session.id
    expect(second).not.toBe(first)
    expect(holding()).toEqual([first])
    expect((await giveBack(hold)).browser).toMatchObject({ open: true, holder: 'bot', tabId: newest.observation.tabId })
    hold = await take()
    expect(holding()).toEqual([second])
    await giveBack(hold)

    // Another thread's view shows nothing and holds nothing of it.
    expect(await browser.views.view(OTHER, { viewId: VIEW, connectionId: 'c1' })).toMatchObject({ open: false })
    await expect(browser.views.hold(OTHER, VIEW, { op: 'take', force: true, platform: PLATFORM }, 'c1')).rejects.toMatchObject({ code: 'session_closed' })
    expect(holding()).toEqual([])

    // The newest closes: the view follows the one still open.
    await closeSession(browser, second)
    hold = await take()
    expect(holding()).toEqual([first])
    await giveBack(hold)
    // None is open: the view says so, and there is nothing to take.
    await closeSession(browser, first)
    expect(await browser.views.view(THREAD, { viewId: VIEW, connectionId: 'c1' })).toMatchObject({ open: false })
    await expect(browser.views.hold(THREAD, VIEW, { op: 'take', platform: PLATFORM }, 'c1')).rejects.toMatchObject({ code: 'session_closed', message: 'No browser is open for this thread.' })
  }, 90_000)

  it('while the person holds one browser the agent opens and uses another; the held one keeps its hold, pictures and input, and the other may close meanwhile', async () => {
    const { browser, agent, page, lifecycle, watch, events, send, submit, origin } = await fixture()
    const applied = (acks: WatchedBrowserAck[]) => acks.length > 0 && acks.every((ack) => ack.status === 'applied')
    const first = (await agent('browser_open', { url: `${origin}/input-lab.html` })).json as Opened
    await watch()
    await expect.poll(() => events.filter((event) => event.frame).length, { timeout: 10_000 }).toBeGreaterThan(0)
    const holdId = (await browser.views.hold(THREAD, VIEW, { op: 'take', platform: PLATFORM }, 'c1')).hold!.id
    expect(applied(await send(holdId, [...press(240, 48), ...keysFor('person in A'), ...enter]))).toBe(true)

    // The agent opens another browser: it opens though the person holds the first (an action there would wait for them, then be refused).
    const opened = await agent('browser_open', { url: `${origin}/input-lab.html` })
    expect(opened.isError).toBe(false)
    const second = opened.json as Opened
    expect(second.session.id).not.toBe(first.session.id)

    // The agent sends the form in it while the person types in the first: each lands in its own browser alone.
    const [sent, typed] = await Promise.all([submit(second.session.id, 'agent in B'), send(holdId, [...press(240, 48), ...keysFor(' and more'), ...enter])])
    expect(sent.isError).toBe(false)
    expect(applied(typed)).toBe(true)
    await expect.poll(() => page(second.session.id), { timeout: 5_000 }).toContain('submitted:agent in B')
    await expect.poll(() => page(first.session.id), { timeout: 5_000 }).toContain('submitted:person in A and more')
    expect(await page(first.session.id)).not.toContain('agent in B')
    expect(await page(second.session.id)).not.toContain('person in A')
    // A long step of the agent's there (a wait) runs its course while the person types in the first: their input never cuts into it.
    const [waited, typedOn] = await Promise.all([
      agent('browser_wait', { sessionId: second.session.id, tabId: second.observation.tabId, condition: { type: 'text', text: 'never on the page', present: true }, timeoutMs: 2_000 }),
      sleep(300).then(() => send(holdId, [...keysFor(' too'), ...enter]))
    ])
    expect(waited.text).toMatch(/^timeout: Wait condition was not met/)
    expect(applied(typedOn)).toBe(true)
    await expect.poll(() => page(first.session.id), { timeout: 5_000 }).toContain('submitted:person in A and more too')

    // The first is the same browser, held as it was: the same hold, its count going on, and only its pictures in the view.
    const renewed = await browser.views.hold(THREAD, VIEW, { op: 'renew', holdId }, 'c1')
    expect(renewed.hold).toMatchObject({ id: holdId, lastSeq: typedOn.at(-1)!.seq })
    expect(renewed.browser).toMatchObject({ holder: 'this-view', tabId: first.observation.tabId })
    expect(lifecycle(first.session.id)).toBe('human-controlled')
    expect(lifecycle(second.session.id)).not.toBe('human-controlled')
    expect(events.some((event) => event.frame?.pageKey?.includes(second.observation.tabId))).toBe(false)

    // The second closes while the person types in the first: their hold and input carry on there.
    const [more] = await Promise.all([send(holdId, [...press(240, 48), ...keysFor(' still'), ...enter]), closeSession(browser, second.session.id)])
    expect(applied(more)).toBe(true)
    await expect.poll(() => page(first.session.id), { timeout: 5_000 }).toContain('submitted:person in A and more too still')
    expect(await browser.views.view(THREAD, { viewId: VIEW, connectionId: 'c1' })).toMatchObject({ open: true, holder: 'this-view', hold: { id: holdId }, tabId: first.observation.tabId })
    expect(lifecycle(first.session.id)).toBe('human-controlled')
  }, 90_000)

  it('when the held browser closes while the agent uses another, the view moves there: the old hold reaches nothing, and the person and the agent go on in the one still open', async () => {
    const { browser, agent, page, lifecycle, watch, events, send, submit, origin } = await fixture()
    const first = (await agent('browser_open', { url: `${origin}/input-lab.html` })).json as Opened
    await watch()
    await expect.poll(() => events.filter((event) => event.frame).length, { timeout: 10_000 }).toBeGreaterThan(0)
    const old = (await browser.views.hold(THREAD, VIEW, { op: 'take', platform: PLATFORM }, 'c1')).hold!.id
    const second = (await agent('browser_open', { url: `${origin}/input-lab.html` })).json as Opened

    // The held one closes while the agent sends a form in the other: the agent's steps go on.
    const [sent] = await Promise.all([submit(second.session.id, 'agent in B'), closeSession(browser, first.session.id)])
    expect(sent.isError).toBe(false)
    await expect.poll(() => page(second.session.id), { timeout: 5_000 }).toContain('submitted:agent in B')

    // The view shows the one still open, and its pictures reach the same watch. The old hold is over: its input reaches nothing.
    expect(await browser.views.view(THREAD, { viewId: VIEW, connectionId: 'c1' })).toMatchObject({ open: true, control: 'bot', holder: 'bot', tabId: second.observation.tabId })
    await expect.poll(() => events.some((event) => event.frame?.pageKey?.includes(second.observation.tabId)), { timeout: 10_000 }).toBe(true)
    // Its pictures are numbered after the closed one's: input made on a picture of one never lands on the other.
    const numbers = (tabId: string) => events.filter((event) => event.frame?.pageKey?.includes(tabId)).map((event) => event.frame!.id!)
    expect(Math.min(...numbers(second.observation.tabId))).toBeGreaterThan(Math.max(...numbers(first.observation.tabId)))
    await expect(browser.views.hold(THREAD, VIEW, { op: 'renew', holdId: old }, 'c1')).rejects.toMatchObject({ code: 'hold_ended' })
    expect((await send(old, keysFor('lost'))).every((ack) => ack.status === 'refused' && ack.reason === 'not-held')).toBe(true)

    // The person takes it over: their input lands there, on its latest picture, and the agent's action there waits for them.
    const next = (await browser.views.hold(THREAD, VIEW, { op: 'take', platform: PLATFORM }, 'c1')).hold!.id
    expect(lifecycle(second.session.id)).toBe('human-controlled')
    const typed = await send(next, [...press(240, 48), ...keysFor(' and the person'), ...enter])
    expect(typed.every((ack) => ack.status === 'applied')).toBe(true)
    await expect.poll(() => page(second.session.id), { timeout: 5_000 }).toContain('submitted:agent in B and the person')
    expect(await page(second.session.id)).not.toContain('lost')
    expect((await submit(second.session.id, 'while held')).text).toMatch(USER_HOLDS)
    // Given back, the agent has it again.
    await browser.views.hold(THREAD, VIEW, { op: 'release', holdId: next }, 'c1')
    expect((await submit(second.session.id, 'back to the agent')).isError).toBe(false)
    await expect.poll(() => page(second.session.id), { timeout: 5_000 }).toContain('submitted:back to the agent')
  }, 90_000)

  it('a hold lasts while its window says it is there; when it stops, the hold ends and the agent has its browser back', async () => {
    const { browser, agent, lifecycle, origin } = await fixture({ holdLeaseMs: 600 })
    const sessionId = ((await agent('browser_open', { url: `${origin}/form.html` })).json as Opened).session.id
    const { hold } = await browser.views.hold(THREAD, VIEW, { op: 'take', platform: PLATFORM }, 'c1')
    // The window says it is there, longer than one lease: still held.
    for (let beat = 0; beat < 6; beat += 1) {
      await sleep(200)
      await browser.views.hold(THREAD, VIEW, { op: 'renew', holdId: hold!.id }, 'c1')
    }
    expect(lifecycle(sessionId)).toBe('human-controlled')
    // It stops: after one lease the hold ends, and the agent's browser is its own again.
    await expect.poll(() => lifecycle(sessionId), { timeout: 5_000 }).not.toBe('human-controlled')
    await expect(browser.views.hold(THREAD, VIEW, { op: 'renew', holdId: hold!.id }, 'c1')).rejects.toMatchObject({ code: 'hold_ended' })
    const opened = await agent('browser_tabs', { sessionId, operation: 'new', url: `${origin}/nav-a.html` })
    expect(opened.isError).toBe(false)
  }, 60_000)

  it('the agent\'s action waits while the person uses the browser and goes once it is given back; reads go on meanwhile', async () => {
    const { browser, agent, lifecycle, origin } = await fixture({ personWaitMs: 10_000 })
    const sessionId = ((await agent('browser_open', { url: `${origin}/form.html` })).json as Opened).session.id
    const { hold } = await browser.views.hold(THREAD, VIEW, { op: 'take', platform: PLATFORM }, 'c1')
    let done = false
    const waiting = agent('browser_tabs', { sessionId, operation: 'new', url: `${origin}/nav-a.html` }).finally(() => { done = true })
    // A read goes at once; the action waits.
    expect((await agent('browser_tabs', { sessionId, operation: 'list' })).isError).toBe(false)
    await sleep(400)
    expect(done).toBe(false)
    expect(lifecycle(sessionId)).toBe('human-controlled')
    // Given back (the view's idle time ran out, a message, Give back): the action goes.
    await browser.views.hold(THREAD, VIEW, { op: 'release', holdId: hold!.id }, 'c1')
    expect((await waiting).isError).toBe(false)
  }, 60_000)

  it('an agent that asked for the person waits in the turn that asked; in a later turn, with nobody holding the browser, it has it again', async () => {
    const { browser, agent, lifecycle, origin } = await fixture()
    const sessionId = ((await agent('browser_open', { url: `${origin}/form.html` }, THREAD, 'turn-1')).json as Opened).session.id
    const asked = await agent('browser_request_human', { sessionId, reason: 'Sign in to the shop' }, THREAD, 'turn-1')
    expect(asked.isError).toBe(false)
    expect(lifecycle(sessionId)).toBe('human-controlled')
    // The browser is the person's: the view says what the agent asks.
    expect(await browser.views.view(THREAD, { viewId: VIEW, connectionId: 'c1' })).toMatchObject({ control: 'owner', asks: 'Sign in to the shop' })
    // In the turn that asked, the agent still waits for the person.
    expect((await agent('browser_tabs', { sessionId, operation: 'new', url: `${origin}/nav-a.html` }, THREAD, 'turn-1')).isError).toBe(true)
    expect(lifecycle(sessionId)).toBe('human-controlled')
    // The person answered (a new turn) without using the page: the agent's action ends the ask, and goes.
    const opened = await agent('browser_tabs', { sessionId, operation: 'new', url: `${origin}/nav-a.html` }, THREAD, 'turn-2')
    expect(opened.isError).toBe(false)
    expect(lifecycle(sessionId)).not.toBe('human-controlled')
    expect((await browser.views.view(THREAD, { viewId: VIEW, connectionId: 'c1' })).asks).toBeUndefined()
  }, 60_000)
})

/**
 * One agent tab watched on its own, by the reference this computer gives it (`ThreadBrowsers.tabs`, `watchTab`), on
 * real managed Chromium: the watch stays on its tab, never brings it forward, shares one capture among its views, ends
 * when the tab closes, and its reference resolves in its own thread alone.
 */
describe.skipIf(!chrome.ok)('one agent tab watched by its reference', () => {
  /** One view watching a tab by its reference, keeping what it is sent. */
  const tabWatch = (browser: MmsBrowserService, ref: string, at: string, threadId = THREAD) => {
    const events: ThreadBrowserTabFrameEvent[] = []
    const watch = () => browser.views.watchTab(threadId, ref, `w-${at}`, { width: 640, fps: 10, connectionId: `c-${at}`, emit: async (event) => { events.push(event) } })
    return { events, watch, frames: () => events.filter((event) => event.frame) }
  }
  /** The agent opens a tab in a session, as a model does: the tab its list did not have before. */
  const openTab = async (agent: Awaited<ReturnType<typeof fixture>>['agent'], sessionId: string, url: string): Promise<string> => {
    const ids = async () => ((await agent('browser_tabs', { sessionId, operation: 'list' })).json as { tabs: Array<{ id: string }> }).tabs.map((tab) => tab.id)
    const before = await ids()
    expect((await agent('browser_tabs', { sessionId, operation: 'new', url })).isError).toBe(false)
    return (await ids()).find((id) => !before.includes(id))!
  }

  it('stays on its tab while the agent opens another browser and another tab, never brings it forward, and its views share one capture', async () => {
    const { browser, agent, origin } = await fixture()
    const captures = vi.spyOn(browser.sessions, 'viewerNext')
    const first = (await agent('browser_open', { url: `${origin}/input-lab.html` })).json as Opened
    // Listing the agent's tabs only reads them: nothing is captured.
    const listed = await browser.views.tabs(THREAD)
    expect(listed).toEqual([expect.objectContaining({ url: `${origin}/input-lab.html`, latest: true })])
    const ref = listed[0]!.ref
    expect(ref).toMatch(/^btab_/)
    expect(ref).not.toContain(first.observation.tabId)
    await sleep(300)
    expect(captures).not.toHaveBeenCalled()

    // Two windows watch it: one capture of the tab serves both, and each is sent that tab, named by its reference.
    const one = tabWatch(browser, ref, 'one')
    const two = tabWatch(browser, ref, 'two')
    expect(await one.watch()).toMatchObject({ open: true })
    await two.watch()
    await expect.poll(() => one.frames().length > 0 && two.frames().length > 0, { timeout: 10_000 }).toBe(true)
    expect(new Set(captures.mock.calls.map(([, input]) => input.watchKey)).size).toBe(1)
    expect([...one.events, ...two.events].every((event) => event.ref === ref && event.threadId === THREAD)).toBe(true)

    // The agent opens another browser, then a tab in this one, which comes to the front: the watch stays on its tab, a
    // still now marked as behind, and only its pictures reach the views.
    const second = (await agent('browser_open', { url: `${origin}/nav-a.html` })).json as Opened
    expect((await agent('browser_tabs', { sessionId: first.session.id, operation: 'new', url: `${origin}/nav-b.html` })).isError).toBe(false)
    await expect.poll(() => one.events.some((event) => event.behind === true), { timeout: 10_000 }).toBe(true)
    // Watching never brings it forward: a while later, renewed, it is still behind.
    await sleep(1_000)
    expect(await one.watch()).toMatchObject({ open: true, behind: true, tab: { url: `${origin}/input-lab.html` } })
    const pictured = [...one.frames(), ...two.frames()].map((event) => event.frame!.pageKey ?? '')
    expect(pictured.length).toBeGreaterThan(0)
    expect(pictured.every((key) => key.includes(first.observation.tabId))).toBe(true)

    // The thread's own view follows the newest browser, as before.
    expect(await browser.views.view(THREAD)).toMatchObject({ open: true, tabId: second.observation.tabId })
    // The list names every tab, newest browser first, the watched one by the same reference; the thread view's tab is the latest.
    const now = await browser.views.tabs(THREAD)
    expect(now.map((tab) => tab.url)).toEqual([`${origin}/nav-a.html`, `${origin}/input-lab.html`, `${origin}/nav-b.html`])
    expect(now[1]!.ref).toBe(ref)
    expect(now.filter((tab) => tab.latest).map((tab) => tab.url)).toEqual([`${origin}/nav-a.html`])
  }, 90_000)

  it('reopens the same tab by its reference, ends when the tab closes, and resolves in its own thread alone', async () => {
    const { browser, agent, origin } = await fixture()
    const captures = vi.spyOn(browser.sessions, 'viewerNext')
    const first = (await agent('browser_open', { url: `${origin}/input-lab.html` })).json as Opened
    const extra = await openTab(agent, first.session.id, `${origin}/nav-a.html`)
    const listed = await browser.views.tabs(THREAD)
    const refOf = (url: string) => listed.find((tab) => tab.url === url)!.ref
    const ref = refOf(`${origin}/input-lab.html`)
    const other = refOf(`${origin}/nav-a.html`)
    const refused = { code: 'stale_ref', message: 'That tab is no longer open.' }

    // Another thread lists none of these tabs and resolves none of their references; a made-up one is refused alike.
    expect(await browser.views.tabs(OTHER)).toEqual([])
    await expect(tabWatch(browser, ref, 'elsewhere', OTHER).watch()).rejects.toMatchObject(refused)
    await expect(tabWatch(browser, 'btab_made-up', 'made-up').watch()).rejects.toMatchObject(refused)

    // Watched, let go, and watched again by the same reference: the same tab each time, captured only while watched.
    const once = tabWatch(browser, ref, 'once')
    await once.watch()
    await expect.poll(() => once.frames().length, { timeout: 10_000 }).toBeGreaterThan(0)
    browser.views.unwatchTab(THREAD, ref, 'w-once', 'c-once')
    await sleep(500)
    const stopped = captures.mock.calls.length
    await sleep(1_000)
    expect(captures.mock.calls.length).toBe(stopped)
    const again = tabWatch(browser, ref, 'again')
    await again.watch()
    await expect.poll(() => again.frames().length, { timeout: 10_000 }).toBeGreaterThan(0)
    expect([...once.frames(), ...again.frames()].every((event) => event.frame!.pageKey?.includes(first.observation.tabId))).toBe(true)

    // The agent closes a watched tab: its view is told, its capture stops, and its reference is refused from then on.
    const closing = tabWatch(browser, other, 'closing')
    await closing.watch()
    await expect.poll(() => closing.frames().length, { timeout: 10_000 }).toBeGreaterThan(0)
    expect((await agent('browser_tabs', { sessionId: first.session.id, operation: 'close', tabId: extra })).isError).toBe(false)
    await expect.poll(() => closing.events.at(-1)?.stalled, { timeout: 5_000 }).toBe('The tab closed.')
    await expect(closing.watch()).rejects.toMatchObject(refused)
    expect((await browser.views.tabs(THREAD)).map((tab) => tab.ref)).toEqual([ref])

    // A tab that closed by itself while nobody watched it: its reference is refused at the next watch.
    const quiet = await openTab(agent, first.session.id, `${origin}/closes-itself.html?after=1000`)
    const quietRef = (await browser.views.tabs(THREAD)).find((tab) => tab.url.includes('closes-itself'))!.ref
    await expect.poll(async () => ((await agent('browser_tabs', { sessionId: first.session.id, operation: 'list' })).json as { tabs: Array<{ id: string }> }).tabs.some((tab) => tab.id === quiet), { timeout: 10_000 }).toBe(false)
    await expect(tabWatch(browser, quietRef, 'quiet').watch()).rejects.toMatchObject(refused)

    // A watched tab that closes by itself ends the same way.
    const selfClosing = await openTab(agent, first.session.id, `${origin}/closes-itself.html?after=4000`)
    const itself = (await browser.views.tabs(THREAD)).find((tab) => tab.url.includes('closes-itself'))!.ref
    const gone = tabWatch(browser, itself, 'gone')
    await gone.watch()
    await expect.poll(() => gone.events.at(-1)?.stalled, { timeout: 10_000 }).toBe('The tab closed.')
    const capturesOfIt = () => captures.mock.calls.filter(([, input]) => input.tabId === selfClosing).length
    const after = capturesOfIt()
    await sleep(1_500)
    expect(capturesOfIt()).toBe(after)
    await expect(gone.watch()).rejects.toMatchObject(refused)

    // Its browser closes: the tab's view is told, and its reference is refused.
    await closeSession(browser, first.session.id)
    await expect(again.watch()).rejects.toMatchObject(refused)
    await expect.poll(() => again.events.at(-1)?.stalled, { timeout: 5_000 }).toMatch(/^The (browser|tab) closed\.$/)
    expect(await browser.views.tabs(THREAD)).toEqual([])
  }, 90_000)
})

/** Closes a thread's session as the host does (its agent's own scope). */
async function closeSession(browser: MmsBrowserService, sessionId: string): Promise<void> {
  const scope = browser.sessions.trustedSessionScope({ profileId, threadId: THREAD, sessionId })
  const policy = new ExecutionPolicyService().snapshot(profileId, { allowedTools: [...BROWSER_AUTOMATION_TOOLS], allowedCapabilities: ['browser.session'], allowedEffects: ['read', 'external'], maxToolCalls: 10, maxElapsedMs: 60_000 })
  await browser.sessions.close({ execution: { profileId, threadId: scope.threadId, ...(scope.runId ? { runId: scope.runId } : {}), turnId: 'closer', actor: { kind: 'main' }, source: 'cli', policySnapshotId: policy.id, cancellationId: 'closer' }, policy, target: { backend: 'managed-chromium' } }, sessionId)
}
