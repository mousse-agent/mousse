/**
 * Browser grants for person-started task trees (docs/plans/tool-api.md §2.6): who gets a browser binding, which tab
 * each agent drives, and what a turn that only reads pages may call.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MmsProfileServices } from '../../src/mms/MmsProfileServices'
import { BrowserArtifactService } from '../../src/mms/browser/BrowserArtifactService'
import { MmsBrowserService } from '../../src/mms/browser/MmsBrowserService'
import { BrowserSessionManager } from '../../src/mms/browser/automation/BrowserSessionManager'
import { BrowserToolDispatcher } from '../../src/mms/browser/automation/BrowserToolDispatcher'
import { ExecutionPolicyService } from '../../src/mms/execution/ExecutionPolicyService'
import { mainBrowserBinding } from '../../src/mms/platform/mainBrowserBinding'
import { BROWSER_AUTOMATION_TOOLS, type BrowserToolOutput } from '../../src/shared/browser/automation'
import type { BrowserRuntimePort } from '../../src/shared/browser/runtime'
import type { ExecutionContext, ExecutionPolicySnapshot } from '../../src/shared/execution/types'
import { makeBrowserCommandTempRoot, removeBrowserCommandTempRoot } from '../fixtures/agent-platform/browser-command-transport/ownedTemp'
import { appToolRegistry, appTurn, fakeAppToolHost, refusalOf } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

const PROFILE = '33333333-3333-4333-8333-333333333333'

let fx: DelegationFixture | undefined
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  fx?.dispose()
  fx = undefined
  while (cleanups.length) await cleanups.pop()!()
})

/** Profile services over the fixture's run engine; threads in `readOnly` are read-only subagents. */
function profileServices(f: DelegationFixture, readOnly: ReadonlySet<string> = new Set()): MmsProfileServices {
  return {
    profileId: PROFILE,
    runEngine: f.engine,
    settings: { get: () => ({ integrations: { tools: { enabled: true, enabledTools: [...BROWSER_AUTOMATION_TOOLS] } } }) },
    threads: {
      getThread: (id: string) => ({ id, projectId: undefined, ...(readOnly.has(id) ? { workspaceBinding: { policy: 'shared', access: 'read-only' } } : {}) })
    },
    projects: { getProject: () => undefined },
    modeRegistry: { getModeSync: () => undefined }
  } as unknown as MmsProfileServices
}

/** A run in `running`, as the turn executor leaves it. */
function started(f: DelegationFixture, runId: string) {
  if (f.engine.getRun(runId)!.status === 'queued') f.engine.markStarting(runId)
  if (f.engine.getRun(runId)!.status === 'starting') f.engine.markRunning(runId)
  return f.engine.getRun(runId)!
}

async function sendRun(f: DelegationFixture, threadId: string, source: string) {
  const sent = await f.engine.dispatch({ kind: 'send', threadId, clientRequestId: `send:${threadId}:${randomUUID()}`, source } as never)
  if (sent.status !== 'accepted') throw new Error(`send rejected: ${JSON.stringify(sent)}`)
  return started(f, sent.runId)
}

describe('which runs a browser grant covers', () => {
  it('a person\'s run roots a grant; its subagents at any depth, their result wake and a resume join it', async () => {
    fx = delegationFixture()
    const services = profileServices(fx)
    const bind = (threadId: string, runId: string, source: string) => mainBrowserBinding(services, { threadId, turnId: `turn:${runId}`, runId, source, mode: 'agent' })

    const root = await fx.runningRun('root')
    const rootBinding = bind('root', root.runId, 'gui')
    expect(rootBinding?.execution).toMatchObject({ source: 'gui', browserGrant: { rootThreadId: 'root', lease: true } })
    const grantId = rootBinding!.execution.browserGrant!.grantId

    const child = await fx.delegate(root.runId, 'call-1')
    started(fx, child.childRunId)
    const childBinding = bind(child.childThreadId, child.childRunId, 'delegation')
    // The tree's backend, and a tab lease of the child's own.
    expect(childBinding?.execution).toMatchObject({ threadId: child.childThreadId, source: 'gui', browserGrant: { grantId, rootThreadId: 'root', lease: true } })

    const grandchild = await fx.delegate(child.childRunId, 'call-2')
    expect(bind(grandchild.childThreadId, grandchild.childRunId, 'delegation')?.execution.browserGrant?.grantId).toBe(grantId)

    // The child's result wakes the root once the root's run ended: the wake joins while the result waits.
    fx.finish(grandchild.childRunId)
    fx.finish(child.childRunId)
    fx.engine.markTerminal(root.runId, 'completed')
    const wakeRunId = fx.reconciler.runOnce().wakes.wakes[0]
    expect(wakeRunId).toBeDefined()
    expect(bind('root', wakeRunId, 'wake')?.execution.browserGrant?.grantId).toBe(grantId)

    // The timer's resume of a run in the tree joins while the tree still works.
    const resume = fx.store.createRun({ threadId: 'root', source: 'resume', outcome: { continuationOf: wakeRunId } })
    expect(bind('root', resume.runId, 'resume')?.execution.browserGrant?.grantId).toBe(grantId)
  })

  it('a read-only subagent holds browser.read only: read tools, no tab lease', async () => {
    fx = delegationFixture()
    const root = await fx.runningRun('root')
    const child = await fx.delegate(root.runId, 'call-1')
    const services = profileServices(fx, new Set([child.childThreadId]))
    mainBrowserBinding(services, { threadId: 'root', turnId: 't-root', runId: root.runId, source: 'gui', mode: 'agent' })
    const binding = mainBrowserBinding(services, { threadId: child.childThreadId, turnId: 't-child', runId: child.childRunId, source: 'delegation', mode: 'agent' })
    expect(binding?.execution.browserGrant).toMatchObject({ rootThreadId: 'root', lease: false })
    expect(binding?.policy.allowedTools).toEqual(expect.arrayContaining(['browser_tabs', 'browser_observe', 'browser_find', 'browser_extract', 'browser_wait']))
    expect(binding?.policy.allowedTools).not.toEqual(expect.arrayContaining(['browser_open']))
    expect(binding?.policy.allowedTools).not.toEqual(expect.arrayContaining(['browser_act']))
    expect(binding?.policy.allowedEffects).toEqual(['read'])
  })

  // Who roots a grant, as the stored run says. Rows: [what, thread, how the run is made, the backend it gets or undefined].
  it('the owner\'s unattended runs root a grant on the managed browser; a webhook, an unverified remote send and other sources root none', async () => {
    fx = delegationFixture()
    const f = fx
    const services = profileServices(f)
    const bind = (threadId: string, runId: string, source: string) => mainBrowserBinding(services, { threadId, turnId: `turn:${runId}`, runId, source, mode: 'agent' })
    const person = await f.runningRun('person')
    const webhookRun = f.store.createRun({ threadId: 'hooked', source: 'schedule', clientRequestId: 'schedule:job-1:webhook:delivery-1' })
    const rows: Array<[string, string, () => { runId: string; source: string }, string | undefined]> = [
      ['a timed occurrence', 'timed', () => f.store.createRun({ threadId: 'timed', source: 'schedule', clientRequestId: 'schedule:job-1:2026-11-30T09:00:00.000Z' }), 'schedule'],
      ['Run now', 'manual', () => f.store.createRun({ threadId: 'manual', source: 'schedule', clientRequestId: 'schedule:job-1:manual:abc' }), 'schedule'],
      ['a webhook delivery', 'hooked', () => webhookRun, undefined],
      // A schedule run whose occurrence cannot be read counts as a webhook's.
      ['a schedule run with no receipt', 'bare', () => f.store.createRun({ threadId: 'bare', source: 'schedule' }), undefined],
      ['the verified owner\'s phone', 'phone', () => f.store.createRun({ threadId: 'phone', source: 'remote', outcome: { sentByOwner: true } }), 'remote'],
      ['a remote send not verified as the owner', 'unverified', () => f.store.createRun({ threadId: 'unverified', source: 'remote' }), undefined],
      ['an agent\'s message in a person\'s chain', 'messaged', () => f.store.createRun({ threadId: 'messaged', source: 'mcp', outcome: { sentByAgent: true, agentChain: `chain:${person.runId}` } }), 'cli'],
      ['an agent\'s message in a webhook\'s chain', 'hook-messaged', () => f.store.createRun({ threadId: 'hook-messaged', source: 'mcp', outcome: { sentByAgent: true, agentChain: `chain:${webhookRun.runId}` } }), undefined],
      // From another computer's agent: its chain does not start here, so nothing says a webhook did not start it.
      ['an agent\'s message from another computer', 'from-afar', () => f.store.createRun({ threadId: 'from-afar', source: 'mcp', outcome: { sentByAgent: true } }), undefined],
      ['an agent\'s message naming another computer\'s chain', 'afar-chain', () => f.store.createRun({ threadId: 'afar-chain', source: 'mcp', outcome: { sentByAgent: true, agentChain: 'remote:nod_laptop:abc' } }), undefined],
      ['an integration', 'integration', () => f.store.createRun({ threadId: 'integration', source: 'integration' }), undefined],
      ['a steer follow-up', 'steer', () => f.store.createRun({ threadId: 'steer', source: 'steer-followup' }), undefined]
    ]
    for (const [what, threadId, make, backend] of rows) {
      const run = make()
      expect(bind(threadId, run.runId, run.source)?.execution.source, what).toBe(backend)
    }
  })

  it('a webhook\'s restriction carries through its tree: its subagent, and a message that subagent sends, get no browser', async () => {
    fx = delegationFixture()
    const services = profileServices(fx)
    const bind = (threadId: string, runId: string, source: string) => mainBrowserBinding(services, { threadId, turnId: `turn:${runId}`, runId, source, mode: 'agent' })
    const sent = await fx.engine.dispatch({ kind: 'send', threadId: 'hooked', clientRequestId: 'schedule:job-1:webhook:delivery-1', source: 'schedule' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    const hooked = started(fx, sent.runId)
    expect(bind('hooked', hooked.runId, 'schedule')).toBeUndefined()
    const child = await fx.delegate(hooked.runId, 'call-h')
    started(fx, child.childRunId)
    expect(bind(child.childThreadId, child.childRunId, 'delegation')).toBeUndefined()
    // The subagent's message carries the webhook run's chain (`RunEngine` gives a subagent its parent's chain).
    const chain = fx.engine.getRun(child.childRunId)!.outcome?.agentChain
    expect(chain).toBe(`chain:${hooked.runId}`)
    const message = fx.store.createRun({ threadId: 'elsewhere', source: 'mcp', outcome: { sentByAgent: true, agentChain: chain } })
    expect(bind('elsewhere', message.runId, 'mcp')).toBeUndefined()

    // The same tree from a timed occurrence has the browser throughout.
    const timedSent = await fx.engine.dispatch({ kind: 'send', threadId: 'timed', clientRequestId: 'schedule:job-1:2026-11-30T09:00:00.000Z', source: 'schedule' })
    if (timedSent.status !== 'accepted') throw new Error('send rejected')
    const timed = started(fx, timedSent.runId)
    const grantId = bind('timed', timed.runId, 'schedule')!.execution.browserGrant!.grantId
    const timedChild = await fx.delegate(timed.runId, 'call-t')
    started(fx, timedChild.childRunId)
    expect(bind(timedChild.childThreadId, timedChild.childRunId, 'delegation')?.execution).toMatchObject({ source: 'schedule', browserGrant: { grantId } })
  })

  it('a grant survives a restart: a subagent that starts after it re-roots the grant from the stored run chain, on the root\'s backend', async () => {
    fx = delegationFixture()
    const before = profileServices(fx)
    const root = await fx.runningRun('root')
    expect(mainBrowserBinding(before, { threadId: 'root', turnId: 't-root', runId: root.runId, source: 'gui', mode: 'agent' })).toBeDefined()
    const child = await fx.delegate(root.runId, 'call-1')
    started(fx, child.childRunId)

    // A restart: the profile's grants are new and hold nothing.
    const after = profileServices(fx)
    const childBinding = mainBrowserBinding(after, { threadId: child.childThreadId, turnId: 't-child', runId: child.childRunId, source: 'delegation', mode: 'agent' })
    expect(childBinding?.execution).toMatchObject({ source: 'gui', browserGrant: { rootThreadId: 'root', lease: true } })
    // Its own subagent joins the grant it re-rooted.
    const grandchild = await fx.delegate(child.childRunId, 'call-2')
    expect(mainBrowserBinding(after, { threadId: grandchild.childThreadId, turnId: 't-gc', runId: grandchild.childRunId, source: 'delegation', mode: 'agent' })?.execution.browserGrant?.grantId)
      .toBe(childBinding!.execution.browserGrant!.grantId)

    // A webhook's tree is not re-rooted after a restart either.
    const sent = await fx.engine.dispatch({ kind: 'send', threadId: 'hooked', clientRequestId: 'schedule:job-1:webhook:delivery-1', source: 'schedule' })
    if (sent.status !== 'accepted') throw new Error('send rejected')
    const hookedChild = await fx.delegate(started(fx, sent.runId).runId, 'call-h')
    expect(mainBrowserBinding(profileServices(fx), { threadId: hookedChild.childThreadId, turnId: 't-h', runId: hookedChild.childRunId, source: 'delegation', mode: 'agent' })).toBeUndefined()
  })

  it('the grant ends with its tree: a later resume joins nothing, and the person\'s next run roots a new grant', async () => {
    fx = delegationFixture()
    const services = profileServices(fx)
    const bind = (threadId: string, runId: string, source: string) => mainBrowserBinding(services, { threadId, turnId: `turn:${runId}`, runId, source, mode: 'agent' })
    const root = await fx.runningRun('root')
    const first = bind('root', root.runId, 'gui')!.execution.browserGrant!.grantId
    fx.finish(root.runId)

    const late = fx.store.createRun({ threadId: 'other', source: 'resume', outcome: { continuationOf: root.runId } })
    expect(bind('other', late.runId, 'resume')).toBeUndefined()

    const next = await fx.runningRun('root')
    const second = bind('root', next.runId, 'gui')!.execution.browserGrant!.grantId
    expect(second).not.toBe(first)
  })

  it('a tree rooted from the command line gives its subagents the managed browser', async () => {
    fx = delegationFixture()
    const services = profileServices(fx)
    const root = await sendRun(fx, 'root', 'cli')
    expect(mainBrowserBinding(services, { threadId: 'root', turnId: 't-root', runId: root.runId, source: 'cli', mode: 'agent' })?.execution.source).toBe('cli')
    const child = await fx.delegate(root.runId, 'call-1')
    expect(mainBrowserBinding(services, { threadId: child.childThreadId, turnId: 't-child', runId: child.childRunId, source: 'delegation', mode: 'agent' })?.execution.source).toBe('cli')
  })

  it('a person\'s run at the window right after a command-line run on the same thread drives the in-app browser', async () => {
    fx = delegationFixture()
    const services = profileServices(fx)
    const bind = (runId: string, source: string) => mainBrowserBinding(services, { threadId: 'root', turnId: `turn:${runId}`, runId, source, mode: 'agent' })
    const cli = await sendRun(fx, 'root', 'cli')
    expect(bind(cli.runId, 'cli')?.execution.source).toBe('cli')
    fx.finish(cli.runId)
    const gui = await sendRun(fx, 'root', 'gui')
    expect(bind(gui.runId, 'gui')?.execution.source).toBe('gui')
    const child = await fx.delegate(gui.runId, 'call-1')
    expect(mainBrowserBinding(services, { threadId: child.childThreadId, turnId: 't-child', runId: child.childRunId, source: 'delegation', mode: 'agent' })?.execution.source).toBe('gui')
  })
})

describe('a person on another computer gets the browser they can watch', () => {
  /** A person's send at the window (`gui`), from another computer when `from` names it (the routed send's `sentFrom`). */
  async function personRun(f: DelegationFixture, threadId: string, from?: string) {
    const sent = await f.engine.dispatch({ kind: 'send', threadId, clientRequestId: `send:${threadId}:${randomUUID()}`, source: 'gui', ...(from ? { sentFrom: from } : {}) } as never)
    if (sent.status !== 'accepted') throw new Error(`send rejected: ${JSON.stringify(sent)}`)
    return started(f, sent.runId)
  }

  it('a send from another computer drives the managed browser, and so do its subagents, after a restart too', async () => {
    fx = delegationFixture()
    const services = profileServices(fx)
    const root = await personRun(fx, 'root', 'nod_studio')
    const binding = mainBrowserBinding(services, { threadId: 'root', turnId: 't-root', runId: root.runId, source: 'gui', fromAnotherComputer: true, mode: 'agent' })
    // Not the owner's in-app tab, which nobody on the other computer can see.
    expect(binding?.execution).toMatchObject({ source: 'cli', browserGrant: { rootThreadId: 'root', lease: true } })
    const child = await fx.delegate(root.runId, 'call-1')
    started(fx, child.childRunId)
    expect(mainBrowserBinding(services, { threadId: child.childThreadId, turnId: 't-child', runId: child.childRunId, source: 'delegation', mode: 'agent' })?.execution.source).toBe('cli')
    // After a restart the stored run says where it was sent from.
    const after = profileServices(fx)
    expect(mainBrowserBinding(after, { threadId: child.childThreadId, turnId: 't-child-2', runId: child.childRunId, source: 'delegation', mode: 'agent' })?.execution)
      .toMatchObject({ source: 'cli', browserGrant: { rootThreadId: 'root' } })
  })

  it('the browser follows the person who wrote last: the window after another computer gets the in-app tab, and back', async () => {
    fx = delegationFixture()
    const services = profileServices(fx)
    const bind = (runId: string, fromAnotherComputer: boolean) => mainBrowserBinding(services, { threadId: 'root', turnId: `turn:${runId}`, runId, source: 'gui', fromAnotherComputer, mode: 'agent' })?.execution.source
    const remote = await personRun(fx, 'root', 'nod_studio')
    expect(bind(remote.runId, true)).toBe('cli')
    fx.finish(remote.runId)
    const local = await personRun(fx, 'root')
    const grant = mainBrowserBinding(services, { threadId: 'root', turnId: `turn:${local.runId}`, runId: local.runId, source: 'gui', mode: 'agent' })!.execution
    expect(grant.source).toBe('gui')
    // Its subagent still works, so the window's tree lives on when a send from another computer joins it: that takes the
    // tree back to the managed browser, for the subagent's next turn too.
    const child = await fx.delegate(local.runId, 'call-1')
    started(fx, child.childRunId)
    fx.finish(local.runId)
    const again = await personRun(fx, 'root', 'nod_studio')
    const joined = mainBrowserBinding(services, { threadId: 'root', turnId: `turn:${again.runId}`, runId: again.runId, source: 'gui', fromAnotherComputer: true, mode: 'agent' })!.execution
    expect(joined).toMatchObject({ source: 'cli', browserGrant: { grantId: grant.browserGrant!.grantId } })
    expect(mainBrowserBinding(services, { threadId: child.childThreadId, turnId: 't-child', runId: child.childRunId, source: 'delegation', mode: 'agent' })?.execution.source).toBe('cli')
  })
})

describe('in-app tabs under a grant', () => {
  async function browserService() {
    const root = makeBrowserCommandTempRoot()
    const artifacts = new BrowserArtifactService({ profileId: PROFILE, profileRoot: root, workerArtifactRoot: join(root, 'browser', 'worker-artifacts') })
    const service = new MmsBrowserService({ profileId: PROFILE, profileRoot: root, workerArtifactRoot: join(root, 'browser', 'worker-artifacts'), artifacts,
      installationBrowserRoot: join(root, 'browser-binaries'), threadExists: () => true })
    const owner = { connectionId: 'conn_1', profileId: PROFILE, profileEpoch: 1 }
    const registrations: Array<ReturnType<MmsBrowserService['registerAttachment']>> = []
    cleanups.push(async () => {
      for (const registration of registrations) service.unregisterAttachment(registration, owner)
      await service.dispose()
      await artifacts.dispose()
      removeBrowserCommandTempRoot(root)
    })
    const register = (uiTabId: string, threadId?: string) => registrations.push(service.registerAttachment({ registrationId: randomUUID(), registrationEpoch: 1,
      closureToken: randomBytes(32).toString('base64url'), uiTabId, ...(threadId ? { threadId } : {}) }, owner))
    return { service, register }
  }

  const execution = (threadId: string, lease = true): ExecutionContext => ({
    profileId: PROFILE, threadId, turnId: `turn-${threadId}`, actor: { kind: 'main' }, policySnapshotId: 'policy', source: 'gui',
    cancellationId: `cancel-${threadId}`, browserGrant: { grantId: 'grant-1', rootThreadId: 'root', lease }
  })

  it('only the root may take a free tab; a subagent waits for a tab of its own and then drives it', async () => {
    const { service, register } = await browserService()
    register('free_tab')
    // The subagent asks first and still leaves the free tab to the root.
    expect(service.targetFor(execution('child'))).toBeUndefined()
    expect(service.targetFor(execution('root'))).toEqual({ backend: 'electron-attached', uiTabId: 'free_tab' })

    const opening = service.requestAccess(execution('child'))
    await vi.waitFor(() => expect(service.tabRequestState().tabRequests.map((request) => request.threadId)).toEqual(['child']))
    register('child_tab', 'child')
    await expect(opening).resolves.toBeDefined()
    expect(service.targetFor(execution('child'))).toEqual({ backend: 'electron-attached', uiTabId: 'child_tab' })
  })

  it('a run with no tree grant (an editor try-run, a workflow the app started) never takes a free tab: it waits for its own', async () => {
    const { service, register } = await browserService()
    register('free_tab')
    const tryRun: ExecutionContext = { ...execution('try_run'), browserGrant: undefined }
    expect(service.targetFor(tryRun)).toBeUndefined()
    const opening = service.requestAccess(tryRun)
    await vi.waitFor(() => expect(service.tabRequestState().tabRequests.map((request) => request.threadId)).toEqual(['try_run']))
    register('try_run_tab', 'try_run')
    await expect(opening).resolves.toBeDefined()
    expect(service.targetFor(tryRun)).toEqual({ backend: 'electron-attached', uiTabId: 'try_run_tab' })
    // The free tab is still there for the root of a person's tree.
    expect(service.targetFor(execution('root'))).toEqual({ backend: 'electron-attached', uiTabId: 'free_tab' })
  })

  it('a run with no tree grant never inherits the shared tab a person\'s run on its thread borrowed', async () => {
    const { service, register } = await browserService()
    register('free_tab')
    expect(service.targetFor(execution('root'))).toEqual({ backend: 'electron-attached', uiTabId: 'free_tab' })
    const tryRun: ExecutionContext = { ...execution('root'), browserGrant: undefined }
    expect(service.targetFor(tryRun)).toBeUndefined()
    // A tab of its own thread is the one it gets.
    register('root_tab', 'root')
    expect(service.targetFor(tryRun)).toEqual({ backend: 'electron-attached', uiTabId: 'root_tab' })
  })

  it('a reader gets no tab of its own and is told so at once', async () => {
    const { service, register } = await browserService()
    register('free_tab')
    await expect(service.requestAccess(execution('reader', false))).rejects.toMatchObject({ code: 'setup_required', message: expect.stringContaining('only reads pages') })
    expect(service.tabRequestState().tabRequests).toEqual([])
  })
})

describe('a tab has one driver', () => {
  const policy = (effects: ExecutionPolicySnapshot['allowedEffects']): ExecutionPolicySnapshot => ({
    id: `policy-${effects.join('-')}`, profileId: PROFILE, version: 1,
    allowedTools: ['browser_open', 'browser_tabs', 'browser_observe'], allowedCapabilities: ['browser.session', 'browser.observe'],
    allowedEffects: effects, approvalEffects: [], maxToolCalls: 40, maxElapsedMs: 60_000, maxArtifactBytes: 10_000_000
  })
  const context = (threadId: string, effects: ExecutionPolicySnapshot['allowedEffects'] = ['read', 'external']) => {
    const current = policy(effects)
    return {
      execution: { profileId: PROFILE, threadId, turnId: `turn-${threadId}`, runId: `run-${threadId}`, actor: { kind: 'main' as const }, policySnapshotId: current.id, source: 'cli' as const, cancellationId: `cancel-${threadId}` },
      policy: current, vision: false
    }
  }

  async function dispatcher() {
    const profileRoot = await mkdtemp(join(tmpdir(), 'mousse-tree-tabs-'))
    cleanups.push(() => rm(profileRoot, { recursive: true, force: true }))
    const broker = {
      call: async (request: { id: string; method: string; profileId: string; params: Record<string, unknown> }) => ({
        version: 1 as const, id: request.id, ok: true as const,
        result: request.method === 'session.open'
          ? { session: { id: 'session-1', profileId: request.profileId, threadId: request.params.threadId, runId: request.params.runId, persistent: false, backend: 'managed-chromium',
              browserVersion: 'fixture', generation: 1, lifecycle: 'ready', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } }
          : { tabs: [] }
      })
    }
    const manager = new BrowserSessionManager({ profileId: PROFILE, profileRoot, broker })
    return new BrowserToolDispatcher({ sessions: manager })
  }

  it('another agent driving the session is refused browser_busy, naming the owner', async () => {
    const tools = await dispatcher()
    const opened = await tools.invoke('browser_open', {}, context('parent'))
    expect(opened.ok).toBe(true)
    const taken = await tools.invoke('browser_tabs', { sessionId: 'session-1', operation: 'new' }, context('child'))
    expect(taken).toMatchObject({ ok: false, error: { code: 'browser_busy', message: expect.stringContaining('(thread parent)') } })
  })

  it('listing tabs only reads; opening one acts', async () => {
    const tools = await dispatcher()
    expect((await tools.invoke('browser_open', {}, context('parent'))).ok).toBe(true)
    const reads = context('parent', ['read'])
    expect((await tools.invoke('browser_tabs', { sessionId: 'session-1' }, reads)).ok).toBe(true)
    expect(await tools.invoke('browser_tabs', { sessionId: 'session-1', operation: 'new' }, reads)).toMatchObject({ ok: false, error: { code: 'policy_denied' } })
  })
})

describe('what a turn that only reads pages may call', () => {
  it('a read-only turn lists tabs and observes; opening a tab is refused for lacking browser.act', async () => {
    fx = delegationFixture()
    const run = await fx.runningRun('thread-a')
    const dispatched: string[] = []
    const port: BrowserRuntimePort = {
      resolveTarget: () => ({ backend: 'managed-chromium' }),
      requestAccess: vi.fn(async () => 'already-allowed' as const),
      dispatch: async (_context, name) => {
        dispatched.push(name)
        return { tabs: [] } as unknown as BrowserToolOutput
      }
    }
    const fake = fakeAppToolHost({ browserRuntime: () => port })
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
    const policy = new ExecutionPolicyService().snapshot(PROFILE, {
      allowedTools: [...BROWSER_AUTOMATION_TOOLS], allowedCapabilities: ['browser.session', 'browser.observe'], allowedEffects: ['read', 'external'],
      maxToolCalls: 100, maxElapsedMs: 60_000
    })
    turns.register(appTurn({
      threadId: 'thread-a', runId: run.runId, mode: 'reviewer', modeFacts: { readOnly: true, agent: false, build: false },
      browser: { mode: 'structured', vision: false, policy,
        execution: { profileId: PROFILE, threadId: 'thread-a', turnId: run.runId, runId: run.runId, actor: { kind: 'main' }, policySnapshotId: policy.id, source: 'gui', cancellationId: run.runId } }
    }))
    const ctx = () => request({ threadId: 'thread-a', runId: run.runId })

    expect((await registry.call('browser_tabs', { sessionId: 'session-1' }, ctx())).isError).toBeFalsy()
    expect((await registry.call('browser_observe', { sessionId: 'session-1' }, ctx())).isError).toBeFalsy()
    const opened = refusalOf(await registry.call('browser_tabs', { sessionId: 'session-1', operation: 'new' }, ctx()))
    expect(opened?.refused).toMatchObject({ code: 'lacks_capability', lacks: 'browser.act' })
    expect(refusalOf(await registry.call('browser_open', {}, ctx()))?.refused).toMatchObject({ code: 'lacks_capability', lacks: 'browser.act' })
    expect(dispatched).toEqual(['browser_tabs', 'browser_observe'])
  })
})
