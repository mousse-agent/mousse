/**
 * A person typing into a thread's browser from another device (the phone's routed `browser.view.send`), on real managed
 * Chromium (skipped without it): the view is told which kind of field has the keyboard (`focus`), and typing sent for
 * one focus is refused whole once the field or the page has moved on, so a password never lands in another field.
 *
 * Inputs listed: a text field, a password field, a textarea, a contenteditable, a field in an open shadow root, and a
 * password field in a frame from another site; focus moved by a press, and a new document (navigation). Typing: with
 * the current generation, a stale one, and none (an older phone).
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
import type { BrowserObservation, BrowserSessionRecord } from '../src/shared/browser/types'
import { THREAD_VIEW_STREAM_METHOD, type ThreadBrowserFrameEvent } from '../src/shared/browser/threadView'
import type { WatchedBrowserFocus, WatchedBrowserInput, WatchedBrowserSent } from '../src/shared/browser/watched'
import { newId, type NodeId } from '../src/shared/net'
import type { EngineCaller } from '../src/mms/net/contracts'
import { RemoteThreadBrowsers } from '../src/mms/bridge/remote/RemoteThreadBrowsers'
import { RemoteThreadViews } from '../src/mms/bridge/routed/remoteThreadViews'
import { EngineHost, type EngineHostPort } from '../src/mms/netEngine/session/host'
import { fakeLink, helloFirst } from './netEngine/fakeLink'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()
const profileId = '66666666-6666-4666-8666-666666666666'
const THREAD = 'thread-focus'
const VIEW = 'view-phone'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'mousse-focus-browser-'))
  const workerArtifactRoot = join(root, 'worker-artifacts')
  await mkdir(workerArtifactRoot)
  const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
  await broker.start()
  const artifacts = new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot })
  const browser = new MmsBrowserService({ profileId, profileRoot: root, workerArtifactRoot, artifacts, installationBrowserRoot: MANAGED_BROWSER_ROOT,
    threadExists: (threadId) => threadId === THREAD, createManagedBackend: () => broker,
    views: { computerName: 'Studio', personWaitMs: 300 } })
  const site = await startFixtureSite()

  // The thread's computer serves its view over its engine host; the phone's view reads it as the routed rows do.
  const viewerNode = newId('node') as NodeId
  const ownerNode = newId('node') as NodeId
  const link = fakeLink({ ownerOnCaller: ownerNode, callerOnOwner: viewerNode, grant: '1', endpoint: 'e' })
  helloFirst(link.outbound)
  const caller = { source: 'engine', node: viewerNode, role: 'owner', grant: '1', endpoint: 'e' } as unknown as EngineCaller
  const host = new RemoteThreadBrowsers({ browsers: () => browser.views, admit: () => undefined, mayUse: () => undefined })
  new EngineHost(link.inbound, { caller: () => caller, name: () => 'Owner', threadview: (who, channel) => host.accept(who, channel) } as unknown as EngineHostPort)
  const shown: ThreadBrowserFrameEvent[] = []
  const window = { id: 'phone-1', emit: (_type: string, data: unknown) => void shown.push(data as ThreadBrowserFrameEvent) }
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
  const open = async (url: string) => {
    const answer = await dispatchBrowserTool({ port, binding, name: 'browser_open', args: { url } })
    return (JSON.parse(answer.text) as { session: BrowserSessionRecord }).session.id
  }
  const reader: BrowserToolContext = { execution: { profileId, threadId: THREAD, turnId: 'reader', actor: { kind: 'main' }, source: 'schedule', policySnapshotId: policy.id, cancellationId: 'reader' }, policy, target: { backend: 'managed-chromium' } }
  /** What the page says its fields hold: the name whole, the password by its length. */
  const state = async (sessionId: string): Promise<string> => {
    const seen = await browser.tools.invoke('browser_observe', { sessionId }, reader)
    if (!seen.ok) throw new Error(seen.error.message)
    const observation = seen.value.observation as BrowserObservation
    return /name=\[[^\]]*\] pass=\d+/.exec(observation.elements.map((element) => `${element.name ?? ''} ${element.text ?? ''}`).join(' '))?.[0] ?? ''
  }
  let seq = 0
  const send = async (holdId: string, inputs: Array<WatchedBrowserInput | { input: WatchedBrowserInput; focus?: number }>) => {
    const ids = shown.map((event) => event.frame?.id ?? 0).filter((id) => id > 0)
    const picture = ids.length ? Math.max(...ids) : undefined
    const sent: WatchedBrowserSent[] = inputs.map((entry) => {
      const { input, focus } = 'input' in entry ? entry : { input: entry, focus: undefined }
      return { seq: ++seq, input, ...(picture !== undefined ? { picture } : {}), ...(focus !== undefined ? { focus } : {}) }
    })
    return (await host.send(caller, THREAD, VIEW, holdId, sent)).acks
  }
  /** The newest focus the phone's view stream told. */
  const focus = (): WatchedBrowserFocus | undefined => shown.filter((event) => event.focus).at(-1)?.focus
  return { open, state, send, host, viewer, window, shown, focus, ownerNode, caller, origin: site.origin }
}

const press = (x: number, y: number): WatchedBrowserInput[] => [
  { kind: 'pointer', type: 'move', x, y, button: 'none', buttons: 0 },
  { kind: 'pointer', type: 'down', x, y, button: 'left', buttons: 1, clicks: 1 },
  { kind: 'pointer', type: 'up', x, y, button: 'left', buttons: 0, clicks: 1 }
]
/** The fields of `focus-lab.html`, by the point of the page that presses each. */
const FIELDS = {
  name: [120, 35], pass: [120, 95], notes: [120, 155], editor: [120, 215], shadow: [120, 275], framePass: [410, 45], blank: [900, 600]
} as const

describe.skipIf(!chrome.ok)('typing from a phone into a thread\'s browser', () => {
  it('is told the kind of field that has the keyboard, in the page, a frame from another site and a shadow root', async () => {
    const { open, send, host, viewer, window, shown, focus, ownerNode, caller, origin } = await fixture()
    await open(`${origin}/focus-lab.html`)
    await viewer.watch(window, ownerNode, THREAD, { watchId: 'w1', width: 1280, fps: 15, viewId: VIEW })
    // Presses land on a picture the phone has shown.
    await expect.poll(() => shown.some((event) => event.frame?.sharp), { timeout: 15_000 }).toBe(true)
    const { hold, browser: held } = await host.hold(caller, THREAD, VIEW, { op: 'take', platform: 'other' })
    expect(held.focus).toMatchObject({ kind: 'none' })
    let last = held.focus?.generation ?? 0
    const cases: Array<[keyof typeof FIELDS, WatchedBrowserFocus['kind']]> = [
      ['name', 'text'], ['pass', 'password'], ['notes', 'textarea'], ['editor', 'contenteditable'], ['shadow', 'text'], ['framePass', 'password'], ['name', 'text'], ['blank', 'none']
    ]
    for (const [field, kind] of cases) {
      const acks = await send(hold!.id, press(...FIELDS[field]))
      expect(acks.map((ack) => ack.reason ?? ack.status), field).toEqual(['applied', 'applied', 'applied'])
      // Told on the view stream, and in the acks: only the kind and its generation, which rose with the move.
      await expect.poll(() => focus(), { timeout: 5_000, message: field }).toMatchObject({ kind })
      const now = focus()!
      expect(Object.keys(now).sort()).toEqual(['generation', 'kind'])
      expect(now.generation, field).toBeGreaterThan(last)
      last = now.generation
      expect(acks.every((ack) => ack.focus && typeof ack.focus.generation === 'number')).toBe(true)
    }
  }, 120_000)

  it('refuses typing meant for a field the keyboard has left, and types it for the field that still has it', async () => {
    const { open, state, send, host, viewer, window, shown, focus, ownerNode, caller, origin } = await fixture()
    const sessionId = await open(`${origin}/focus-lab.html`)
    await viewer.watch(window, ownerNode, THREAD, { watchId: 'w1', width: 1280, fps: 15, viewId: VIEW })
    // Presses land on a picture the phone has shown.
    await expect.poll(() => shown.some((event) => event.frame?.sharp), { timeout: 15_000 }).toBe(true)
    const { hold } = await host.hold(caller, THREAD, VIEW, { op: 'take', platform: 'other' })
    const logged: string[] = []
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map((arg) => typeof arg === 'string' ? arg : JSON.stringify(arg)).join(' ')))
    }

    // The person is in the password field, and its focus generation is what the phone types for.
    await send(hold!.id, press(...FIELDS.pass))
    await expect.poll(() => focus(), { timeout: 5_000 }).toMatchObject({ kind: 'password' })
    const inPassword = focus()!.generation
    // The keyboard moves to the name field (a page's script, a redirect, another press) before the typing arrives.
    await send(hold!.id, press(...FIELDS.name))
    await expect.poll(() => focus(), { timeout: 5_000 }).toMatchObject({ kind: 'text' })
    const secret = 'hunter2-Secret'
    const stale = await send(hold!.id, [{ input: { kind: 'type', text: secret }, focus: inPassword }, { input: { kind: 'paste', text: secret }, focus: inPassword }, { input: { kind: 'compose', text: 'ab', selectionStart: 2, selectionEnd: 2 }, focus: inPassword }])
    expect(stale.map((ack) => [ack.status, ack.reason])).toEqual([['refused', 'focus-changed'], ['refused', 'focus-changed'], ['refused', 'focus-changed']])
    expect(stale[0]!.focus).toMatchObject({ kind: 'text' })
    // Nothing of it was typed anywhere.
    expect(await state(sessionId)).toBe('name=[] pass=0')

    // Typed for the focus the name field has now: it lands.
    const current = focus()!.generation
    const typed = await send(hold!.id, [{ input: { kind: 'type', text: 'Ada' }, focus: current }])
    expect(typed.map((ack) => ack.status)).toEqual(['applied'])
    await expect.poll(() => state(sessionId), { timeout: 5_000 }).toBe('name=[Ada] pass=0')

    // An older phone sends no focus: its typing goes as before.
    const older = await send(hold!.id, [{ kind: 'type', text: ' L' }])
    expect(older.map((ack) => ack.status)).toEqual(['applied'])
    await expect.poll(() => state(sessionId), { timeout: 5_000 }).toBe('name=[Ada L] pass=0')

    // A new document: the generation moves on, nothing has the keyboard, and typing meant for before is refused.
    const before = focus()!.generation
    const navigated = await send(hold!.id, [{ kind: 'navigate', url: `${origin}/focus-lab.html?again=1` }])
    expect(navigated.map((ack) => ack.status)).toEqual(['applied'])
    await expect.poll(() => focus(), { timeout: 5_000 }).toMatchObject({ kind: 'none' })
    expect(focus()!.generation).toBeGreaterThan(before)
    const afterNavigation = await send(hold!.id, [{ input: { kind: 'type', text: secret }, focus: before }])
    expect(afterNavigation.map((ack) => ack.reason)).toEqual(['focus-changed'])
    expect(await state(sessionId)).toBe('name=[] pass=0')

    // The typed text is in no log line, and in no answer.
    expect(logged.filter((line) => line.includes(secret))).toEqual([])
    expect(JSON.stringify([stale, afterNavigation])).not.toContain(secret)
  }, 120_000)
})
