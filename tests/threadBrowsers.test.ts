/**
 * A thread agent's browser without a window, watched and taken over from the thread (`browser.view.*`),
 * on real managed Chromium (needs the managed Chrome; skipped without it). The agent's calls go through
 * the thread's browser (`MmsBrowserService.dispatch`), as a turn sent from the command line makes them.
 *
 * - The person watches it, takes it over, and a sentence typed with Enter lands whole.
 * - While they hold it, the agent's act, open and new tab are refused in the user's terms; reads go on;
 *   after Give back the agent acts again. Taking over mid-action tells the agent whether it took effect.
 * - The view follows the thread's newest open session, stays on the one a person holds while they hold
 *   it, and says when none is open; another thread's view never reaches it.
 * - A hold lasts while its window says it is there, and ends when it stops, as a bot's does.
 * - An agent that asked for a person (`browser_request_human`) has the browser again in a later turn when nobody holds it.
 * - Nothing is captured while nobody watches.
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
import { type BrowserObservation, type BrowserSessionRecord } from '../src/shared/browser/types'
import type { ThreadBrowserFrameEvent } from '../src/shared/browser/threadView'
import type { WatchedBrowserAck, WatchedBrowserInput, WatchedBrowserSent } from '../src/shared/browser/watched'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()
const profileId = '44444444-4444-4444-8444-444444444444'
const THREAD = 'thread-agent'
const OTHER = 'thread-other'
const VIEW = 'view-one'
const PLATFORM = process.platform === 'darwin' ? 'mac' as const : 'other' as const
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
  let seq = 0
  const send = async (holdId: string, inputs: WatchedBrowserInput[]): Promise<WatchedBrowserAck[]> => {
    const picture = shown()
    const sent: WatchedBrowserSent[] = inputs.map((input) => ({ seq: ++seq, input, ...(picture !== undefined ? { picture } : {}) }))
    return (await browser.views.send(THREAD, VIEW, holdId, sent, 'c1')).acks
  }
  return { browser, agent, page, lifecycle, watch, events, send, origin: site.origin }
}

type Opened = { session: BrowserSessionRecord; observation: BrowserObservation }

describe.skipIf(!chrome.ok)('a thread agent\'s browser without a window, from the thread', () => {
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
})
