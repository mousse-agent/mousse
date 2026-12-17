/**
 * A subagent (helper) takes its parent's browser session and hands it back (`browser_tabs` take / hand_back), through the
 * profile browser service and the tool dispatch a turn uses (`dispatchBrowserTool`, with a runtime port wired as
 * `MousseMainService` wires it).
 *
 * Inputs, as rows below:
 * - who calls: the helper; its parent; a second helper of the same parent; another thread's subagent; a thread that is
 *   no subagent; a read-only helper (no tab lease); a helper of a bot's home thread.
 * - how a hold ends: hand_back; the helper's run completes, fails, or is stopped.
 * - the browser: the managed browser (fake worker; real Chromium for the person's take-over), the in-app tab (fake window).
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserArtifactService } from '../src/mms/browser/BrowserArtifactService'
import { BrowserBroker } from '../src/mms/browser/BrowserBroker'
import { MmsBrowserService, type MmsBrowserServiceOptions } from '../src/mms/browser/MmsBrowserService'
import { BrowserAutomationError } from '../src/mms/browser/automation/BrowserSessionManager'
import { createAllowHttpPolicy } from '../src/mms/browser/defaultPorts'
import { ExecutionPolicyService } from '../src/mms/execution/ExecutionPolicyService'
import { snapshotBrowserExecutionBinding } from '../src/mms/orchestrator/browser/binding'
import { dispatchBrowserTool } from '../src/mms/orchestrator/browser/dispatch'
import { browserToolCapability } from '../src/mms/orchestrator/browser/tools'
import { BROWSER_AUTOMATION_TOOLS } from '../src/shared/browser/automation'
import type { BrowserRuntimePort } from '../src/shared/browser/runtime'
import type { BrowserObservation, BrowserSessionRecord } from '../src/shared/browser/types'
import type { ExecutionSource } from '../src/shared/execution/types'
import { makeBrowserCommandTempRoot, removeBrowserCommandTempRoot } from './fixtures/agent-platform/browser-command-transport/ownedTemp'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()
const PROFILE = '55555555-5555-4555-8555-555555555555'
const PARENT = 'parent-thread'
const HELPER = 'helper-thread'
const SIBLING = 'sibling-helper'
const STRANGER = 'strangers-helper'
const LONER = 'loner-thread'
const BOT_HOME = 'bot-home'
const BOT_HELPER = 'bot-helper'
/** Each subagent's parent and title (`MmsBrowserServiceOptions.helperParent`); every other thread is none. */
const LINEAGE: Record<string, { parentThreadId: string; title: string }> = {
  [HELPER]: { parentThreadId: PARENT, title: 'Captcha solver' },
  [SIBLING]: { parentThreadId: PARENT, title: 'Second helper' },
  [STRANGER]: { parentThreadId: LONER, title: 'Someone else\'s helper' },
  [BOT_HELPER]: { parentThreadId: BOT_HOME, title: 'Bot helper' }
}
const HELD = /^browser_busy: Your helper "Captcha solver" \(thread helper-thread\) is using this browser session\./

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()!() })

const tools = [...BROWSER_AUTOMATION_TOOLS]
const actPolicy = new ExecutionPolicyService().snapshot(PROFILE, { allowedTools: [...tools], allowedCapabilities: [...new Set(tools.map(browserToolCapability))], allowedEffects: ['read', 'external'], maxToolCalls: 500, maxElapsedMs: 600_000 })
const readPolicy = new ExecutionPolicyService().snapshot(PROFILE, { allowedTools: [...tools], allowedCapabilities: [...new Set(tools.map(browserToolCapability))], allowedEffects: ['read'], maxToolCalls: 500, maxElapsedMs: 600_000 })

/** The runtime port a turn's browser tools use, wired as `MousseMainService` wires it. */
function runtimeOf(service: MmsBrowserService): BrowserRuntimePort {
  return {
    requestAccess: (execution, signal) => service.requestAccess(execution, signal),
    resolveTarget: (execution) => service.runtimeTarget(execution),
    borrowedTarget: (execution, name, args) => service.borrowedTarget(execution, name, args),
    dispatch: async (context, name, args) => {
      const result = await service.dispatch(context, name, args)
      if (!result.ok) throw new BrowserAutomationError(result.error)
      return result.value
    }
  }
}

/** One agent's call as the model sees the answer: a thread of a person-started tree, with a tab lease unless `reader`. */
function caller(service: MmsBrowserService, source: ExecutionSource) {
  const port = runtimeOf(service)
  return async (threadId: string, name: string, args: Record<string, unknown>, options: { reader?: boolean; turn?: string } = {}) => {
    const policy = options.reader ? readPolicy : actPolicy
    const turnId = options.turn ?? `turn-${threadId}`
    const binding = snapshotBrowserExecutionBinding({ mode: 'structured', vision: false, policy,
      execution: { profileId: PROFILE, threadId, turnId, actor: { kind: 'main' }, source, policySnapshotId: policy.id, cancellationId: turnId,
        browserGrant: { grantId: 'grant-1', rootThreadId: PARENT, lease: !options.reader } } })
    const answer = await dispatchBrowserTool({ port, binding, name, args })
    let json: Record<string, unknown> = {}
    try { json = JSON.parse(answer.text) as Record<string, unknown> } catch { json = {} }
    return { isError: answer.isError, text: answer.text, json }
  }
}

function serviceOptions(root: string, artifacts: BrowserArtifactService): MmsBrowserServiceOptions {
  return {
    profileId: PROFILE, profileRoot: root, workerArtifactRoot: join(root, 'browser', 'worker-artifacts'), artifacts,
    installationBrowserRoot: join(root, 'browser-binaries'), threadExists: () => true,
    isBotHomeThread: (threadId) => threadId === BOT_HOME,
    helperParent: (threadId) => LINEAGE[threadId],
    tabWait: { pollMs: 1, timeoutMs: 400 }
  }
}

/** A worker's answer to `method` for the fake backends: sessions, tab lists and observations of the session asked. */
function answer(method: string, params: Record<string, unknown>, backend: BrowserSessionRecord['backend'], serial: () => number): unknown {
  const now = new Date().toISOString()
  if (method === 'session.open') {
    return { session: { id: `session_${serial()}`, profileId: PROFILE, threadId: params.threadId, runId: params.runId, backend, persistent: false, browserVersion: 'fixture',
      generation: 1, lifecycle: 'agent-controlled', controlLeaseId: 'lease_1', createdAt: now, updatedAt: now } }
  }
  if (method === 'observe') return { sessionId: params.sessionId, tabId: 'tab_1', generation: 1, observationId: `obs_${serial()}`, capturedAt: now, url: 'https://example.com/', title: 'Example', elements: [] }
  if (method.startsWith('tabs.')) return { tabs: [{ id: 'tab_1', title: 'Example', url: 'https://example.com/' }] }
  return { ok: true }
}

/** The profile browser service over a fake managed worker that records each call's method and session. */
function managedFixture() {
  const root = makeBrowserCommandTempRoot()
  const calls: Array<{ method: string; sessionId?: unknown }> = []
  let n = 0
  const broker = {
    call: async (request: { id: string; method: string; profileId: string; params: Record<string, unknown> }) => {
      calls.push({ method: request.method, sessionId: request.params.sessionId })
      return { version: 1 as const, id: request.id, ok: true as const, result: answer(request.method, request.params, 'managed-chromium', () => ++n) }
    }
  }
  const artifacts = new BrowserArtifactService({ profileId: PROFILE, profileRoot: root, workerArtifactRoot: join(root, 'browser', 'worker-artifacts') })
  const service = new MmsBrowserService({ ...serviceOptions(root, artifacts), createManagedBackend: () => broker as never })
  cleanups.push(async () => { await service.dispose(); await artifacts.dispose(); removeBrowserCommandTempRoot(root) })
  return { service, call: caller(service, 'cli'), calls }
}

describe('a helper takes its parent\'s session and hands it back (managed browser)', () => {
  it('drives the parent\'s newest session; the parent is told its helper has it; hand_back gives it back at once', async () => {
    const { service, call, calls } = managedFixture()
    const opened = await call(PARENT, 'browser_open', { url: 'https://example.com/' })
    expect(opened.isError, opened.text).toBe(false)
    const sessionId = (opened.json.session as BrowserSessionRecord).id

    const taken = await call(HELPER, 'browser_tabs', { operation: 'take' })
    expect(taken.isError, taken.text).toBe(false)
    expect(taken.json.session).toMatchObject({ id: sessionId, threadId: PARENT })
    const seen = await call(HELPER, 'browser_observe', { sessionId })
    expect(seen.isError, seen.text).toBe(false)
    expect((seen.json.observation as BrowserObservation).sessionId).toBe(sessionId)
    expect(calls.filter((entry) => entry.method === 'session.open')).toHaveLength(1)

    // The parent's steps on it do not run while the helper has it: each says who has it.
    const before = calls.length
    for (const [name, args] of [['browser_observe', { sessionId }], ['browser_tabs', { sessionId, operation: 'new' }], ['browser_tabs', { sessionId }]] as const) {
      const refused = await call(PARENT, name, args)
      expect(refused.isError, name).toBe(true)
      expect(refused.text, name).toMatch(HELD)
    }
    expect(calls.length).toBe(before)

    const back = await call(HELPER, 'browser_tabs', { operation: 'hand_back' })
    expect(back.isError, back.text).toBe(false)
    expect(back.json.handedBack).toEqual([sessionId])
    expect((await call(PARENT, 'browser_observe', { sessionId })).isError).toBe(false)
    // The helper has it no longer: another agent's session, as before.
    expect((await call(HELPER, 'browser_observe', { sessionId })).text).toMatch(/^browser_busy: This browser session is driven by another agent \(thread parent-thread\)/)
  })

  it('a helper names the session it takes, and switches to one of its tabs', async () => {
    const { call, calls } = managedFixture()
    const first = ((await call(PARENT, 'browser_open', { url: 'https://example.com/a' })).json.session as BrowserSessionRecord).id
    await call(PARENT, 'browser_open', { url: 'https://example.com/b' })
    const taken = await call(HELPER, 'browser_tabs', { operation: 'take', sessionId: first })
    expect(taken.isError, taken.text).toBe(false)
    expect(taken.json).toMatchObject({ session: { id: first }, tabs: [{ id: 'tab_1' }] })
    expect((await call(HELPER, 'browser_tabs', { operation: 'switch', sessionId: first, tabId: 'tab_1' })).isError).toBe(false)
    expect(calls).toContainEqual({ method: 'tabs.switch', sessionId: first })
  })

  // How a hold ends without hand_back: the helper's run ends, whatever its end (`MmsBrowserService.runEnded`, told for every run).
  it.each([
    ['completes', {}],
    ['fails', {}],
    ['is stopped', { stopped: true }]
  ] as const)('the session goes back by itself when the helper\'s run %s', async (_end, options) => {
    const { service, call } = managedFixture()
    const sessionId = ((await call(PARENT, 'browser_open', {})).json.session as BrowserSessionRecord).id
    expect((await call(HELPER, 'browser_tabs', { operation: 'take' })).isError).toBe(false)
    expect((await call(PARENT, 'browser_observe', { sessionId })).text).toMatch(HELD)
    await service.runEnded('run-helper', HELPER, options)
    expect((await call(PARENT, 'browser_observe', { sessionId })).isError).toBe(false)
    expect((await call(HELPER, 'browser_observe', { sessionId })).isError).toBe(true)
  })

  it('another thread\'s run ending gives nothing back', async () => {
    const { service, call } = managedFixture()
    const sessionId = ((await call(PARENT, 'browser_open', {})).json.session as BrowserSessionRecord).id
    await call(HELPER, 'browser_tabs', { operation: 'take' })
    await service.runEnded('run-parent', PARENT)
    await service.runEnded('run-sibling', SIBLING, { stopped: true })
    expect((await call(PARENT, 'browser_observe', { sessionId })).text).toMatch(HELD)
    expect((await call(HELPER, 'browser_observe', { sessionId })).isError).toBe(false)
  })

  // Who may take the parent's session. Rows: [who, thread, how it asks, what it hears].
  it.each([
    ['another thread\'s subagent, naming it', STRANGER, { sessionId: 'named' }, /^policy_denied: Session session_\d+ is not your parent thread's/],
    ['another thread\'s subagent, naming none', STRANGER, {}, /^session_closed: Your parent thread \(loner-thread\) has no open browser session\./],
    ['a thread that is no subagent', LONER, {}, /^invalid_action: This thread is not a subagent/],
    ['the parent itself', PARENT, {}, /^invalid_action: This thread is not a subagent/],
    ['a helper of a bot\'s home thread', BOT_HELPER, {}, /^policy_denied: Your parent is a bot: its browser stays with the bot\./]
  ] as const)('%s cannot take it', async (_who, threadId, ask, heard) => {
    const { call } = managedFixture()
    const sessionId = ((await call(PARENT, 'browser_open', {})).json.session as BrowserSessionRecord).id
    const taken = await call(threadId, 'browser_tabs', { operation: 'take', ...('sessionId' in ask ? { sessionId } : {}) })
    expect(taken.isError).toBe(true)
    expect(taken.text).toMatch(heard)
    // The parent still has it.
    expect((await call(PARENT, 'browser_observe', { sessionId })).isError).toBe(false)
  })

  it('a read-only helper (no tab lease) cannot take it; a second helper cannot while the first holds it', async () => {
    const { call } = managedFixture()
    const sessionId = ((await call(PARENT, 'browser_open', {})).json.session as BrowserSessionRecord).id
    const reader = await call(HELPER, 'browser_tabs', { operation: 'take' }, { reader: true })
    expect(reader.isError).toBe(true)
    expect(reader.text).toMatch(/denied by execution policy/)
    expect((await call(PARENT, 'browser_observe', { sessionId })).isError).toBe(false)

    expect((await call(HELPER, 'browser_tabs', { operation: 'take' })).isError).toBe(false)
    const second = await call(SIBLING, 'browser_tabs', { operation: 'take', sessionId })
    expect(second.text).toMatch(/^browser_busy: Another helper, "Captcha solver" \(thread helper-thread\), is using this session\./)
    expect((await call(SIBLING, 'browser_observe', { sessionId })).text).toMatch(/^browser_busy: This browser session is driven by another agent/)
  })
})

describe('a helper takes its parent\'s in-app tab', () => {
  /** The profile browser service with a fake window: tabs register, and each command the window gets is recorded. */
  function inAppFixture() {
    const root = makeBrowserCommandTempRoot()
    const commands: Array<{ method: string; sessionId?: unknown; uiTabId?: unknown; threadId?: unknown }> = []
    let n = 0
    let refuse: { code: string; message: string } | undefined
    const router = {
      dispatch: async (input: { request: { id: string; method: string; params: Record<string, unknown> } }) => {
        const { request } = input
        commands.push({ method: request.method, sessionId: request.params.sessionId, uiTabId: request.params.uiTabId, threadId: request.params.threadId })
        const response = refuse && request.method === 'act'
          ? { version: 1 as const, id: request.id, ok: false as const, error: refuse }
          : { version: 1 as const, id: request.id, ok: true as const, result: answer(request.method, request.params, 'electron-attached', () => ++n) }
        return { status: 'completed' as const, dispatched: true as const, response }
      }
    }
    const artifacts = new BrowserArtifactService({ profileId: PROFILE, profileRoot: root, workerArtifactRoot: join(root, 'browser', 'worker-artifacts') })
    const service = new MmsBrowserService({ ...serviceOptions(root, artifacts), commandRouter: router as never })
    const owner = { connectionId: 'conn_1', profileId: PROFILE, profileEpoch: 1 }
    const registered: Array<{ registrationId: string; registrationEpoch: number }> = []
    const register = (uiTabId: string, threadId: string) => registered.push(service.registerAttachment({ registrationId: randomUUID(), registrationEpoch: 1,
      closureToken: randomBytes(32).toString('base64url'), uiTabId, threadId }, owner))
    cleanups.push(async () => {
      for (const registration of registered) service.unregisterAttachment(registration, owner)
      await service.dispose(); await artifacts.dispose(); removeBrowserCommandTempRoot(root)
    })
    const select = (uiTabId: string, threadId: string) => service.selectAttachment({ uiTabId, threadId }, owner)
    return { service, call: caller(service, 'gui'), commands, register, select, refuseActs: (error: typeof refuse) => { refuse = error } }
  }

  it('the parent opens none of its in-app tabs while the helper holds its session, not only the tab the session began on', async () => {
    const { call, commands, register, select } = inAppFixture()
    register('parent_tab', PARENT)
    const sessionId = ((await call(PARENT, 'browser_open', {})).json.session as BrowserSessionRecord).id
    expect((await call(HELPER, 'browser_tabs', { operation: 'take', sessionId })).isError).toBe(false)
    // The person shows the parent another of its tabs (the lent session may have moved there too).
    register('parent_tab_2', PARENT)
    select('parent_tab_2', PARENT)
    const before = commands.length
    const opened = await call(PARENT, 'browser_open', { url: 'https://example.com/other' })
    expect(opened.text).toMatch(HELD)
    expect(commands.length).toBe(before)
  })

  it('drives it through the same tab session, asks the window for no tab of its own, and the parent cannot open it meanwhile', async () => {
    const { service, call, commands, register, refuseActs } = inAppFixture()
    register('parent_tab', PARENT)
    const opened = await call(PARENT, 'browser_open', {})
    expect(opened.isError, opened.text).toBe(false)
    const sessionId = (opened.json.session as BrowserSessionRecord).id

    const taken = await call(HELPER, 'browser_tabs', { operation: 'take' })
    expect(taken.isError, taken.text).toBe(false)
    expect(service.tabRequestState().tabRequests).toEqual([])
    const seen = await call(HELPER, 'browser_observe', { sessionId })
    expect(seen.isError, seen.text).toBe(false)
    const acted = await call(HELPER, 'browser_act', { sessionId, tabId: 'tab_1', generation: 1, observationId: (seen.json.observation as BrowserObservation).observationId,
      controlLeaseId: 'lease_1', action: { type: 'click', target: { kind: 'ref', ref: 'el_1' } } })
    expect(acted.isError, acted.text).toBe(false)
    // Every step went to the parent's session on the parent's tab, through the window's one adapter for it.
    expect(commands.filter((command) => command.method !== 'session.open').every((command) => command.sessionId === sessionId)).toBe(true)
    expect(commands.filter((command) => command.method === 'session.open')).toEqual([{ method: 'session.open', sessionId: undefined, uiTabId: 'parent_tab', threadId: PARENT }])

    // The parent opening its tab again would reach the helper's session: refused before the window hears of it.
    const before = commands.length
    const reopened = await call(PARENT, 'browser_open', { url: 'https://example.com/other' })
    expect(reopened.text).toMatch(HELD)
    expect((await call(PARENT, 'browser_observe', { sessionId })).text).toMatch(HELD)
    expect(commands.length).toBe(before)

    // The person's take-over and input are the window's, per tab: the helper's step meets them as any agent's does.
    refuseActs({ code: 'human_controlled', message: 'The person holds this tab; wait until they resume the agent' })
    const refused = await call(HELPER, 'browser_act', { sessionId, tabId: 'tab_1', generation: 1, observationId: 'obs_x', controlLeaseId: 'lease_1', action: { type: 'click', target: { kind: 'ref', ref: 'el_1' } } })
    expect(refused.text).toMatch(/^human_controlled: The person holds this tab/)
    refuseActs(undefined)

    await call(HELPER, 'browser_tabs', { operation: 'hand_back', sessionId })
    expect((await call(PARENT, 'browser_open', {})).isError).toBe(false)
    expect(commands.filter((command) => command.method === 'session.open')).toHaveLength(2)
  })
})

describe.skipIf(!chrome.ok)('the person wins over a helper on the parent\'s managed browser (real Chromium)', () => {
  it('while the person holds the parent\'s browser, the helper acts on nothing; once given back it fills the page, hands it back, and the parent carries on', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-helper-tab-'))
    const workerArtifactRoot = join(root, 'worker-artifacts')
    await mkdir(workerArtifactRoot)
    const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
    await broker.start()
    const artifacts = new BrowserArtifactService({ profileId: PROFILE, profileRoot: root, workerArtifactRoot })
    const service = new MmsBrowserService({ ...serviceOptions(root, artifacts), workerArtifactRoot, installationBrowserRoot: MANAGED_BROWSER_ROOT,
      createManagedBackend: () => broker, views: { computerName: 'Test computer', personWaitMs: 300 } })
    const site = await startFixtureSite()
    cleanups.push(async () => { await service.dispose(); await broker.close(); await site.close(); await rm(root, { force: true, recursive: true }) })
    const call = caller(service, 'cli')

    const opened = await call(PARENT, 'browser_open', { url: `${site.origin}/form.html` })
    expect(opened.isError, opened.text).toBe(false)
    const sessionId = (opened.json.session as BrowserSessionRecord).id
    expect((await call(HELPER, 'browser_tabs', { operation: 'take' })).isError).toBe(false)
    const fill = async () => {
      const seen = (await call(HELPER, 'browser_observe', { sessionId })).json as { observation: BrowserObservation; session: BrowserSessionRecord }
      const name = seen.observation.elements.find((element) => element.name === 'Name')!
      return call(HELPER, 'browser_act', { sessionId, tabId: seen.observation.tabId, generation: seen.observation.generation, observationId: seen.observation.observationId,
        controlLeaseId: seen.session.controlLeaseId, action: { type: 'fill', target: { kind: 'ref', ref: name.ref }, text: 'from the helper' } })
    }

    // The person takes over the parent's browser from its view: the helper's action waits for them, then is refused.
    const { hold } = await service.views.hold(PARENT, 'view_1', { op: 'take' }, 'c1')
    expect(hold).toBeDefined()
    const refused = await fill()
    expect(refused.isError).toBe(true)
    expect(refused.text).toMatch(/^human_controlled: The user is using this browser now\./)

    await service.views.hold(PARENT, 'view_1', { op: 'release', holdId: hold!.id }, 'c1')
    const filled = await fill()
    expect(filled.isError, filled.text).toBe(false)
    expect((await call(HELPER, 'browser_tabs', { operation: 'hand_back' })).isError).toBe(false)
    // The parent carries on where the helper left the page: it saves what the helper typed.
    const seen = (await call(PARENT, 'browser_observe', { sessionId })).json as { observation: BrowserObservation; session: BrowserSessionRecord }
    const save = seen.observation.elements.find((element) => element.name === 'Save')!
    const saved = await call(PARENT, 'browser_act', { sessionId, tabId: seen.observation.tabId, generation: seen.observation.generation, observationId: seen.observation.observationId,
      controlLeaseId: seen.session.controlLeaseId, action: { type: 'click', target: { kind: 'ref', ref: save.ref } } })
    expect(saved.isError, saved.text).toBe(false)
    await expect.poll(async () => JSON.stringify(((await call(PARENT, 'browser_observe', { sessionId })).json as { observation: BrowserObservation }).observation.elements), { timeout: 5_000 })
      .toContain('saved:from the helper')
  }, 90_000)
})
