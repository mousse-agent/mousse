/**
 * A thread agent's browser on one computer, watched and used from another (issue #2706), on real managed Chromium
 * (needs the managed Chrome; skipped without it), across two engine ends: the thread's computer serves the view stream
 * through its engine host, and the other computer's view reads it as its window would.
 *
 * - Pictures cross whole and sharp at the window's size (the page laid out at the window's size and pixel ratio).
 * - The person's input from the other computer lands; meanwhile the agent's actions wait and are refused in the user's
 *   terms.
 * - The browser goes back to the agent by itself: when the window gives it back (as it does after the person's idle
 *   time), and when the device loses access.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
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
import { THREAD_VIEW_STREAM_METHOD, type ThreadBrowserFrameEvent } from '../src/shared/browser/threadView'
import type { WatchedBrowserInput, WatchedBrowserSent } from '../src/shared/browser/watched'
import { newId, NetError, type NodeId } from '../src/shared/net'
import type { EngineCaller } from '../src/mms/net/contracts'
import { RemoteThreadBrowsers } from '../src/mms/bridge/remote/RemoteThreadBrowsers'
import { RemoteThreadViews } from '../src/mms/bridge/routed/remoteThreadViews'
import { EngineHost, type EngineHostPort } from '../src/mms/netEngine/session/host'
import { fakeLink } from './netEngine/fakeLink'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()
const profileId = '55555555-5555-4555-8555-555555555555'
const THREAD = 'thread-remote'
const VIEW = 'view-remote'
const PLATFORM = process.platform === 'darwin' ? 'mac' as const : 'other' as const
const USER_HOLDS = /^human_controlled: The user is using this browser now\./
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'mousse-remote-thread-browser-'))
  const workerArtifactRoot = join(root, 'worker-artifacts')
  await mkdir(workerArtifactRoot)
  const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
  await broker.start()
  const artifacts = new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot })
  const browser = new MmsBrowserService({ profileId, profileRoot: root, workerArtifactRoot, artifacts, installationBrowserRoot: MANAGED_BROWSER_ROOT,
    threadExists: (threadId) => threadId === THREAD, createManagedBackend: () => broker,
    views: { computerName: 'Studio', personWaitMs: 300 } })
  const site = await startFixtureSite()

  // The thread's computer: its thread views behind the routed checks, served by its engine host to the other computer.
  const viewerNode = newId('node') as NodeId
  const ownerNode = newId('node') as NodeId
  const link = fakeLink({ ownerOnCaller: ownerNode, callerOnOwner: viewerNode, grant: '1', endpoint: 'e' })
  const caller = { source: 'engine', node: viewerNode, role: 'owner', grant: '1', endpoint: 'e' } as unknown as EngineCaller
  const access = { use: true }
  const host = new RemoteThreadBrowsers({
    browsers: () => browser.views,
    admit: (_who, threadId) => {
      if (threadId !== THREAD) throw new NetError('stream_unknown')
    },
    mayUse: () => {
      if (!access.use) throw new NetError('forbidden')
    }
  })
  new EngineHost(link.inbound, { caller: () => caller, threadview: (who, channel) => host.accept(who, channel) } as unknown as EngineHostPort)
  // The other computer's window.
  const shown: ThreadBrowserFrameEvent[] = []
  const window = { id: 'window-1', emit: (_type: string, data: unknown) => void shown.push(data as ThreadBrowserFrameEvent) }
  const viewer = new RemoteThreadViews({
    open: () => link.outbound.open('mousse.rpc', THREAD_VIEW_STREAM_METHOD),
    status: () => undefined,
    online: () => link.outbound.isOpen(),
    computer: (node) => ({ node, name: 'Studio' })
  })
  cleanups.push(async () => {
    viewer.close()
    host.close()
    await browser.dispose()
    await broker.close()
    await site.close()
    await rm(root, { force: true, recursive: true })
  })

  // The thread's agent, as a turn sent from another computer drives it: the managed browser, through the thread's browser.
  const tools = [...BROWSER_AUTOMATION_TOOLS]
  const policy = new ExecutionPolicyService().snapshot(profileId, { allowedTools: [...tools], allowedCapabilities: [...new Set(tools.map(browserToolCapability))], allowedEffects: ['read', 'external'], maxToolCalls: 500, maxElapsedMs: 600_000 })
  const binding = snapshotBrowserExecutionBinding({ mode: 'structured', vision: false, policy,
    execution: { profileId, threadId: THREAD, turnId: 'turn-1', actor: { kind: 'main' }, source: 'cli', policySnapshotId: policy.id, cancellationId: 'turn-1' } })
  const port: BrowserRuntimePort = {
    resolveTarget: () => ({ backend: 'managed-chromium' }),
    requestAccess: async () => 'already-allowed',
    dispatch: async (context, name, args) => {
      const result = await browser.dispatch(context, name, args)
      if (!result.ok) throw new BrowserAutomationError(result.error)
      return result.value
    }
  }
  const agent = async (name: string, args: Record<string, unknown>) => {
    const answer = await dispatchBrowserTool({ port, binding, name, args })
    return { isError: answer.isError, text: answer.text, json: (() => { try { return JSON.parse(answer.text) as Record<string, unknown> } catch { return {} } })() }
  }
  const reader: BrowserToolContext = { execution: { profileId, threadId: THREAD, turnId: 'reader', actor: { kind: 'main' }, source: 'schedule', policySnapshotId: policy.id, cancellationId: 'reader' }, policy, target: { backend: 'managed-chromium' } }
  const lifecycle = (sessionId: string): BrowserSessionRecord['lifecycle'] => browser.sessions.trustedSessionScope({ profileId, threadId: THREAD, sessionId }).record.lifecycle
  const page = async (sessionId: string): Promise<string> => {
    const seen = await browser.tools.invoke('browser_observe', { sessionId }, reader)
    if (!seen.ok) throw new Error(seen.error.message)
    const observation = seen.value.observation as BrowserObservation
    return `${observation.elements.map((element) => `${element.name ?? ''} ${element.text ?? ''}`).join(' ')} ${observation.title}`
  }
  /** The agent clicks Send on the page as it is now. */
  const clickSend = async (sessionId: string) => {
    const seen = (await agent('browser_observe', { sessionId })).json as { observation: BrowserObservation; session: BrowserSessionRecord }
    return agent('browser_act', { sessionId, tabId: seen.observation.tabId, generation: seen.observation.generation, observationId: seen.observation.observationId,
      controlLeaseId: seen.session.controlLeaseId, action: { type: 'click', target: { kind: 'ref', ref: seen.observation.elements.find((element) => element.name === 'Send')!.ref } } })
  }
  let seq = 0
  /** The person's input from the other computer, on the newest picture it showed. */
  const send = async (holdId: string, inputs: WatchedBrowserInput[]) => {
    const ids = shown.map((event) => event.frame?.id ?? 0).filter((id) => id > 0)
    const picture = ids.length ? Math.max(...ids) : undefined
    const sent: WatchedBrowserSent[] = inputs.map((input) => ({ seq: ++seq, input, ...(picture !== undefined ? { picture } : {}) }))
    return (await host.send(caller, THREAD, VIEW, holdId, sent)).acks
  }
  return { agent, page, lifecycle, clickSend, send, host, viewer, window, shown, ownerNode, caller, access, link, origin: site.origin }
}

function keysFor(text: string): WatchedBrowserInput[] {
  return [...text].flatMap((char): WatchedBrowserInput[] => {
    const upper = char.toUpperCase()
    const code = char === ' ' ? 'Space' : /[a-z]/i.test(char) ? `Key${upper}` : ''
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

describe.skipIf(!chrome.ok)('a thread agent\'s browser used from another computer', () => {
  it('is watched sharp at the window\'s size, used from there, and goes back to the agent when the window gives it back', async () => {
    const { agent, page, lifecycle, clickSend, send, host, viewer, window, shown, ownerNode, caller, link, origin } = await fixture()
    const opened = (await agent('browser_open', { url: `${origin}/input-lab.html` })).json as Opened
    const sessionId = opened.session.id

    // Watched from the other computer at its size: the page laid out at 1,280 by 720 at twice the pixels (a large window
    // on a sharp screen), so its pictures are 2,560 pixels wide, and a sharp one at that size follows once it is still.
    const answer = await viewer.watch(window, ownerNode, THREAD, { watchId: 'w1', width: 2560, fps: 30, viewId: VIEW, page: { width: 1280, height: 720, scale: 2 } })
    expect(answer.browser).toMatchObject({ open: true, control: 'bot' })
    await expect.poll(() => shown.find((event) => event.frame?.sharp && event.frame.width === 2560)?.frame, { timeout: 15_000 }).toMatchObject({ width: 2560, height: 1440, mimeType: 'image/jpeg' })
    expect(shown.every((event) => event.threadId === `${ownerNode}:${THREAD}`)).toBe(true)
    // Each picture was acked over the view's own stream.
    expect(link.crossed.some((row) => row.label === 'mousse.rpc' && row.header.t === 'ack')).toBe(true)

    // The person takes it there and types a sentence with Enter: it lands whole. The agent's action meanwhile is refused.
    const { hold, browser: held } = await host.hold(caller, THREAD, VIEW, { op: 'take', platform: PLATFORM })
    expect(held).toMatchObject({ control: 'owner', holder: 'this-view' })
    expect(lifecycle(sessionId)).toBe('human-controlled')
    const sentence = 'Typed on another computer'
    const acks = await send(hold!.id, [...press(240, 48), ...keysFor(sentence), ...enter])
    expect(acks.every((ack) => ack.status === 'applied')).toBe(true)
    await expect.poll(() => page(sessionId), { timeout: 5_000 }).toContain(`submitted:${sentence}`)
    const refused = await clickSend(sessionId)
    expect(refused.isError).toBe(true)
    expect(refused.text).toMatch(USER_HOLDS)

    // The window gives it back (after the person's idle time, as it does by itself): the agent acts again.
    await host.hold(caller, THREAD, VIEW, { op: 'release', holdId: hold!.id })
    expect(lifecycle(sessionId)).not.toBe('human-controlled')
    expect((await clickSend(sessionId)).isError).toBe(false)
  }, 120_000)

  it('goes back to the agent at once when the device loses access while it holds it', async () => {
    const { agent, lifecycle, clickSend, host, viewer, window, ownerNode, caller, access, origin } = await fixture()
    const opened = (await agent('browser_open', { url: `${origin}/input-lab.html` })).json as Opened
    const sessionId = opened.session.id
    await viewer.watch(window, ownerNode, THREAD, { watchId: 'w1', width: 960, fps: 15, viewId: VIEW })
    await host.hold(caller, THREAD, VIEW, { op: 'take', platform: PLATFORM })
    expect(lifecycle(sessionId)).toBe('human-controlled')
    // "Work on threads" goes off for that device: its hold ends as if its lease ran out, and the agent acts.
    access.use = false
    host.reconcile()
    await expect.poll(() => lifecycle(sessionId), { timeout: 5_000 }).not.toBe('human-controlled')
    expect((await clickSend(sessionId)).isError).toBe(false)
  }, 120_000)
})
