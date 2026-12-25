/**
 * A thread's permission mode is chosen before its first turn and stays (docs/plans/access-by-person.md, section 5).
 * Inputs: each mode on each kind of agent; the profile default changed after a thread started; a model without the
 * mode, on create, first message, fork and model change; the one-time write for threads from before, run twice.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProviderCapabilities } from '../../src/mms/harness/adapter'
import { ANTIGRAVITY_CAPS } from '../../src/mms/harness/drivers/antigravity'
import { CLAUDE_CODE_CAPS } from '../../src/mms/harness/drivers/claudeCode'
import { CODEX_CAPS, CODEX_PERMISSION_LIMITS } from '../../src/mms/harness/drivers/codex'
import { CURSOR_CAPS } from '../../src/mms/harness/drivers/cursor'
import { OPENCODE_CAPS } from '../../src/mms/harness/drivers/opencode'
import { PI_RPC_CAPS } from '../../src/mms/harness/drivers/pi/engines/rpc'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import { adapterDriver, withBuiltInAgents } from '../../src/mms/run/testkit/harness'
import type { HarnessCaps } from '../../src/shared/harness/types'
import { PERMISSION_MODES, permissionModeSettled, type PermissionLimits, type PermissionMode } from '../../src/shared/permissionMode'
import type { ModelOverride, ProviderDriverKind } from '../../src/shared/providerInstances'
import type { Thread } from '../../src/shared/types'
import { PI_TEST_CAPABILITIES } from '../support/piStub'
import { phase6Daemon, PI, ScriptedAdapter, type Phase6Daemon } from './phase6Fixture'

interface Agent { kind: ProviderDriverKind; caps: HarnessCaps; limits?: PermissionLimits; model: ModelOverride; modes: PermissionMode[] }

const on = (instanceId: string): ModelOverride => ({ instanceId, llmProvider: instanceId === 'claude' ? 'claude-subscription' : instanceId, model: 'm' })
const AGENTS: Agent[] = [
  { kind: 'claude', caps: { ...CLAUDE_CODE_CAPS, autoPermissionMode: true }, model: on('claude'), modes: ['ask', 'accept_edits', 'auto', 'full'] },
  { kind: 'codex', caps: CODEX_CAPS, limits: CODEX_PERMISSION_LIMITS, model: on('codex'), modes: ['ask', 'full'] },
  { kind: 'antigravity', caps: ANTIGRAVITY_CAPS, model: on('antigravity'), modes: ['ask', 'accept_edits', 'full'] },
  { kind: 'opencode', caps: OPENCODE_CAPS, model: on('opencode'), modes: ['ask', 'accept_edits', 'full'] },
  { kind: 'cursor', caps: CURSOR_CAPS, model: on('cursor'), modes: ['full'] },
  { kind: 'pi', caps: PI_RPC_CAPS, model: PI, modes: ['ask', 'accept_edits', 'full'] }
]
const agent = (kind: ProviderDriverKind) => AGENTS.find((entry) => entry.kind === kind)!

let home: string | undefined
let daemon: Phase6Daemon | undefined
afterEach(async () => {
  await daemon?.shutdown()
  daemon = undefined
  vi.unstubAllEnvs()
  if (home) rmSync(home, { recursive: true, force: true })
})

function world(limitsIn?: (folder?: string) => PermissionLimits | undefined) {
  const root = home = mkdtempSync(join(tmpdir(), 'mousse-thread-modes-'))
  vi.stubEnv('MOUSSE_HOME', root)
  const instances = withBuiltInAgents()
  for (const driver of ['cursor', 'opencode'] as const) instances.setEntry(driver, { driver, enabled: true })
  const d = daemon = phase6Daemon(root, [], {
    instances,
    drivers: AGENTS.map(({ kind, caps, limits }) => {
      const { contextUsage: _derived, ...own } = caps
      const adapter = new ScriptedAdapter(kind, { ...PI_TEST_CAPABILITIES, containment: caps.containment } as ProviderCapabilities, () => 'Done')
      return adapterDriver(adapter, { ...own, runtime: { permissionLimits: (folder) => limits ?? limitsIn?.(folder) } })
    })
  })
  // The first message saved is what ends a thread's choice, as in the profile.
  d.orch.setPersistCallback((id) => { if (id) d.store.mutateThreadData(id, () => ({ messages: d.orch.getMessagesForPersistence(id) })) })
  const ctx = {
    mms: {
      threads: d.store, projects: d.projects, orchestrator: d.orch, runEngine: d.engine, harness: d.orch['harness'], providerInstances: instances,
      settings: { get: () => d.settings, set: () => d.settings }, lineEditStats: { record: () => undefined }
    },
    connection: { id: 'window', clientType: 'gui' }, globalSequence: () => 0
  } as unknown as HandlerContext
  const call = <T>(method: string, params: Record<string, unknown>) => dispatchMethod(ctx, method, params) as Promise<T>
  const create = async (params: Record<string, unknown>) => (await call<{ thread: Thread }>('threads.create', { name: 'New Chat', ...params })).thread
  const mode = (threadId: string) => d.store.getThread(threadId)?.permissionMode
  /** Sends a message and returns the mode its turn ran in. */
  const ranIn = async (threadId: string, expected?: PermissionMode) => {
    await call('orchestrator.send', { threadId, content: 'Go', ...(expected ? { expect: { permissionMode: expected } } : {}) })
    return d.engine.bindingForRun(d.engine.listRuns(threadId).at(-1)!.runId)?.policy.permissionMode
  }
  return { d, call, create, mode, ranIn, root }
}

const MISSING = { code: 'permission_mode_unenforceable' }

describe('each mode on each kind of agent', () => {
  it.each(AGENTS)('$kind has $modes', async ({ model, modes, kind }) => {
    const w = world()
    for (const permissionMode of PERMISSION_MODES) {
      const threads = w.d.store.listAllThreads().length
      if (modes.includes(permissionMode)) {
        const thread = await w.create({ model, permissionMode })
        expect(await w.ranIn(thread.id), `${kind} in ${permissionMode}`).toBe(permissionMode)
        expect(w.mode(thread.id)).toBe(permissionMode)
      } else {
        await expect(w.create({ model, permissionMode })).rejects.toMatchObject({ ...MISSING, message: expect.stringContaining(' has no ') })
        expect(w.d.store.listAllThreads()).toHaveLength(threads)
      }
    }
  }, 60_000)
})

describe('a mode nobody picked', () => {
  it('is the profile default, written when the first turn starts; a default changed later changes no started thread', async () => {
    const w = world()
    w.d.settings.permissions = { ...w.d.settings.permissions, defaultMode: 'accept_edits' }
    const thread = await w.create({ model: agent('claude').model })
    const waiting = await w.create({ model: agent('claude').model })
    expect(w.mode(thread.id)).toBeUndefined()
    expect(await w.ranIn(thread.id)).toBe('accept_edits')
    expect(w.mode(thread.id)).toBe('accept_edits')

    w.d.settings.permissions = { ...w.d.settings.permissions, defaultMode: 'full' }
    expect(await w.ranIn(thread.id)).toBe('accept_edits')
    expect(w.mode(thread.id)).toBe('accept_edits')
    // One that hadn't started takes the default as it is then.
    expect(await w.ranIn(waiting.id)).toBe('full')
  })

  it('becomes the nearest stricter one the model has, and the thread is written with it', async () => {
    const w = world()
    w.d.settings.permissions = { ...w.d.settings.permissions, defaultMode: 'accept_edits' }
    const thread = await w.create({ model: agent('codex').model })
    expect(await w.ranIn(thread.id)).toBe('ask')
    expect(w.mode(thread.id)).toBe('ask')
  })
})

describe('the first message of a chat made early', () => {
  it('chooses the mode; the next one cannot', async () => {
    const w = world()
    const thread = await w.create({ model: agent('claude').model, permissionMode: 'full' })
    expect(await w.ranIn(thread.id, 'ask')).toBe('ask')
    expect(w.mode(thread.id)).toBe('ask')
    await expect(w.ranIn(thread.id, 'full')).rejects.toMatchObject({ code: 'thread_settings_changed' })
    expect(w.mode(thread.id)).toBe('ask')
  })

  it('chooses it on a fork too, which has not run yet, whoever made it; an agent\'s message runs in the mode it was made in', async () => {
    const w = world()
    const thread = await w.create({ model: agent('claude').model, permissionMode: 'ask' })
    await w.ranIn(thread.id)
    const { threadId } = await w.call<{ threadId: string }>('thread.fork', { sourceThreadId: thread.id, atRunOrdinal: 'latest_stable', permissionMode: 'full' })
    expect(await w.ranIn(threadId, 'accept_edits')).toBe('accept_edits')
    expect(w.mode(threadId)).toBe('accept_edits')
    await expect(w.ranIn(threadId, 'full')).rejects.toMatchObject({ code: 'thread_settings_changed' })

    const byAgent = await w.d.engine.forkThread({ sourceThreadId: thread.id, clientRequestId: 'by-agent', startedBy: { threadId: thread.id } })
    // An agent's message names no mode (`expect` is a person's), so it runs in the fork's own, which is then fixed.
    await w.d.orch.send({ content: 'Go' }, false, { threadId: byAgent.threadId, starter: 'local', clientRequestId: 'first-by-agent', awaitMode: 'ack' })
    await vi.waitFor(() => expect(permissionModeSettled(w.d.store.getThread(byAgent.threadId)!)).toBe(true))
    expect(w.mode(byAgent.threadId)).toBe('ask')

    const second = await w.d.engine.forkThread({ sourceThreadId: thread.id, clientRequestId: 'by-agent-2', startedBy: { threadId: thread.id } })
    expect(await w.ranIn(second.threadId, 'full')).toBe('full')
  })

  it('has it from an agent\'s work on: nobody picks a looser one while that waits, and a changed default leaves it', async () => {
    const w = world()
    const asker = await w.create({ model: agent('claude').model, permissionMode: 'ask' })
    await w.ranIn(asker.id)
    const actor = { kind: 'agent' as const, threadId: asker.id, runId: w.d.engine.listRuns(asker.id).at(-1)!.runId, toolCallId: 'mcp:t' }
    const note = (threadId: string) => w.d.orch.mcpToolHost().admitAgentNote!(threadId, `note-${threadId}`, {
      kind: 'agent_note', senderThreadId: asker.id, senderRunId: actor.runId, senderTitle: null, senderAccess: 'agent', from: 'sibling', text: 'look at this', attention: 'needed'
    }, actor)
    w.d.settings.permissions = { ...w.d.settings.permissions, defaultMode: 'ask' }
    const fresh = await w.create({ model: agent('claude').model })
    const { threadId: fork } = await w.call<{ threadId: string }>('thread.fork', { sourceThreadId: asker.id, atRunOrdinal: 'latest_stable' })
    for (const threadId of [fresh.id, fork]) {
      note(threadId)
      expect(permissionModeSettled(w.d.store.getThread(threadId)!)).toBe(true)
      expect(w.mode(threadId)).toBe('ask')
      await expect(w.ranIn(threadId, 'full')).rejects.toMatchObject({ code: 'thread_settings_changed' })
    }
    w.d.settings.permissions = { ...w.d.settings.permissions, defaultMode: 'full' }
    expect(await w.ranIn(fresh.id)).toBe('ask')
    // Refused, it leaves the choice as it was.
    const looser = await w.create({ model: agent('claude').model, permissionMode: 'full' })
    expect(() => note(looser.id)).toThrow('That thread may do more than this one.')
    expect(await w.ranIn(looser.id, 'accept_edits')).toBe('accept_edits')
  })

  it('has one its model has in its project, when an agent\'s work fixes it', async () => {
    const w = world((folder) => (folder?.endsWith('no-auto') ? { unavailable: { auto: 'This project turns auto mode off' } } : undefined))
    mkdirSync(join(w.root, 'no-auto'))
    const project = w.d.projects.openProject(join(w.root, 'no-auto'))
    w.d.settings.permissions = { ...w.d.settings.permissions, defaultMode: 'auto' }
    const asker = await w.create({ model: agent('claude').model })
    expect(await w.ranIn(asker.id)).toBe('auto')
    const actor = { kind: 'agent' as const, threadId: asker.id, runId: w.d.engine.listRuns(asker.id).at(-1)!.runId, toolCallId: 'mcp:t' }
    const target = w.d.store.createThread('New Chat', project.id, undefined, { modelOverride: agent('claude').model })
    w.d.orch.mcpToolHost().admitAgentNote!(target.id, 'note', {
      kind: 'agent_note', senderThreadId: asker.id, senderRunId: actor.runId, senderTitle: null, senderAccess: 'agent', from: 'sibling', text: 'look at this', attention: 'needed'
    }, actor)
    expect(w.mode(target.id)).toBe('accept_edits')
    expect(await w.ranIn(target.id)).toBe('accept_edits')
  })

  it('has it from a slash workflow sent first, before the workflow is admitted', async () => {
    const w = world()
    w.d.settings.permissions = { ...w.d.settings.permissions, defaultMode: 'accept_edits' }
    const thread = await w.create({ model: agent('claude').model })
    const admittedIn: Array<PermissionMode | undefined> = []
    const workflowRun = { invocationId: 'i1', profileId: 'p', threadId: thread.id, definitionId: 'd', revisionId: 'r', runId: 'run-1', title: 'Review', state: 'running' as const }
    w.d.orch.setWorkflowChatExecutor({
      prepare: async (_thread: string, input: { content: string }) => ({ content: input.content, workflowInvocationId: 'i1' }),
      execute: async () => { admittedIn.push(w.mode(thread.id)); return workflowRun }
    } as never)
    await w.d.orch.send({ content: '/review', workflowInvocationId: 'i1' }, false, { threadId: thread.id, starter: 'local', clientRequestId: 'workflow' })
    expect(admittedIn).toEqual(['accept_edits'])
    w.d.settings.permissions = { ...w.d.settings.permissions, defaultMode: 'full' }
    expect(w.mode(thread.id)).toBe('accept_edits')
  })

  it('chooses it on an empty thread that is listed for its title, as /new and the command line make', async () => {
    const w = world()
    const thread = await w.create({ name: 'Plan the trip', model: agent('claude').model, permissionMode: 'ask' })
    const listed = () => w.d.store.getThread(thread.id)!
    // What a list read from disk does with it.
    expect(w.d.store.isThreadStarted(thread.id)).toBe(true)
    expect(listed().startedAt).toBeDefined()
    expect(permissionModeSettled(listed())).toBe(false)
    expect(await w.ranIn(thread.id, 'full')).toBe('full')
    expect(w.mode(thread.id)).toBe('full')
    expect(permissionModeSettled(listed())).toBe(true)
    await expect(w.ranIn(thread.id, 'ask')).rejects.toMatchObject({ code: 'thread_settings_changed' })
  })

  it('is refused in a mode the model lacks, and starts nothing', async () => {
    const w = world()
    const thread = await w.create({ model: agent('codex').model })
    await expect(w.ranIn(thread.id, 'accept_edits')).rejects.toMatchObject({ ...MISSING, message: expect.stringContaining('It has Ask before acting and Full access.') })
    expect(w.d.engine.listRuns(thread.id)).toEqual([])
    expect(w.mode(thread.id)).toBeUndefined()
  })
})

describe('a started thread', () => {
  it('is not given a model without its mode, and forks onto it in a mode the model has', async () => {
    const w = world()
    const thread = await w.create({ model: agent('claude').model, permissionMode: 'accept_edits' })
    const codex = agent('codex').model
    // Before its first message the mode is still open, so any model goes.
    await w.call('threads.setModel', { threadId: thread.id, model: codex })
    await w.call('threads.setModel', { threadId: thread.id, model: agent('claude').model })
    await w.ranIn(thread.id)
    await expect(w.call('threads.setModel', { threadId: thread.id, model: codex })).rejects.toMatchObject(MISSING)
    expect(w.d.store.getThread(thread.id)?.modelOverride?.instanceId).toBe('claude')

    const fork = (params: Record<string, unknown>) => w.call<{ threadId: string }>('thread.fork', { sourceThreadId: thread.id, atRunOrdinal: 'latest_stable', ...params })
    const threads = w.d.store.listAllThreads().length
    await expect(fork({ model: codex })).rejects.toMatchObject(MISSING)
    await expect(fork({ model: codex, permissionMode: 'auto' })).rejects.toMatchObject(MISSING)
    expect(w.d.store.listAllThreads()).toHaveLength(threads)
    const forked = w.d.store.getThread((await fork({ model: codex, permissionMode: 'full' })).threadId)
    expect(forked).toMatchObject({ permissionMode: 'full', modelOverride: { instanceId: 'codex' } })
    expect(w.mode(thread.id)).toBe('accept_edits')
  })
})

describe('threads from before modes were written', () => {
  it('stop once what waited in a stricter mode than the thread\'s, saying why; results, and what was as loose, stay', async () => {
    const w = world()
    const thread = (permissionMode: PermissionMode) => {
      const { id } = w.d.store.createThread(`In ${permissionMode}`, undefined, undefined, { started: true })
      w.d.store.updateThreadMeta(id, { permissionMode, modelOverride: agent('claude').model })
      return id
    }
    const notes = (threadId: string) => w.d.orch.getMessages(threadId).filter((message) => message.role === 'system').map((message) => message.content)
    /** A waiting message as the queue file had it, with a mode of its own. */
    const waiting = (threadId: string, content: string, permissionMode?: PermissionMode, extra: Record<string, unknown> = {}) => {
      const { id } = w.d.orch.enqueueForThread(threadId, { content }, { starter: 'local', source: 'gui' })
      const { payload } = w.d.engine.store.db.statement('SELECT payload FROM queue_messages WHERE message_id = ?').get(id) as { payload: string }
      w.d.engine.store.db.statement('UPDATE queue_messages SET payload = ? WHERE message_id = ?').run(JSON.stringify({ ...JSON.parse(payload), ...(permissionMode ? { permissionMode } : {}), ...extra }), id)
      return id
    }
    const contents = (threadId: string) => w.d.engine.queue.list(threadId).map((item) => item.content)
    /** A turn that was bound in `permissionMode`; paused at a usage limit, or ended with a run a restart carries on. */
    const bound = async (threadId: string, permissionMode: PermissionMode, end: 'paused' | 'continued') => {
      const sent = await w.d.engine.dispatch({ kind: 'send', starter: 'local', threadId, clientRequestId: `bound-${threadId}`, source: 'gui' })
      if (sent.status !== 'accepted') throw new Error('not accepted')
      w.d.engine.markStarting(sent.runId)
      w.d.engine.markRunning(sent.runId)
      w.d.engine.recordExecutionBinding(sent.runId, {
        instanceId: 'claude', driver: 'claude', accountGeneration: 0, homeId: 'default', configRevision: 0, model: 'm',
        policy: { mode: 'default', origin: 'interactive', approvals: 'ask', permissionMode }
      })
      if (end === 'paused') {
        w.d.engine.pauseRun({ runId: sent.runId, pause: { reason: 'usage_limit', until: '2099-01-01T00:00:00.000Z', estimated: true, count: 1, autoResume: false } })
        return sent.runId
      }
      w.d.engine.markTerminal(sent.runId, 'interrupted')
      return w.d.engine.store.createRun({ starter: 'local', threadId, source: 'restart', outcome: { continuationOf: sent.runId } }).runId
    }
    const status = (runId: string) => w.d.engine.getRun(runId)!.status

    const full = thread('full')
    waiting(full, 'Look only', 'ask')
    waiting(full, 'Go on', 'full')
    waiting(full, 'Typed now')
    waiting(full, 'A result', 'ask', { inboxIds: ['i1'] })
    const same = thread('ask')
    waiting(same, 'Look only', 'ask')
    waiting(same, 'Held to more', 'full')
    const paused = [thread('full'), thread('ask')]
    const pausedRuns = [await bound(paused[0]!, 'accept_edits', 'paused'), await bound(paused[1]!, 'ask', 'paused')]
    const restarted = [thread('full'), thread('ask')]
    const restartedRuns = [await bound(restarted[0]!, 'ask', 'continued'), await bound(restarted[1]!, 'ask', 'continued')]

    expect(w.d.orch.writeExistingThreadModes(w.root)).not.toBeNull()
    // The words come back in the note, so nothing a person wrote is lost.
    expect(contents(full)).toEqual(['Go on', 'Typed now', 'A result'])
    expect(notes(full)).toEqual(['Not sent: this message was to run in Ask before acting, and this thread runs in Full access. Send it again if you still want it.\n\nLook only'])
    expect(contents(same)).toEqual(['Look only', 'Held to more'])
    expect(notes(same)).toEqual([])
    expect(pausedRuns.map(status)).toEqual(['cancelled', 'paused'])
    expect(restartedRuns.map(status)).toEqual(['cancelled', 'queued'])
    expect(notes(paused[0]!)).toEqual(['Stopped: this work ran in Auto-accept edits, and this thread runs in Full access. Send a message to carry on.'])
    expect(notes(restarted[0]!)).toEqual(['Stopped: this work ran in Ask before acting, and this thread runs in Full access. Send a message to carry on.'])
    expect([...notes(paused[1]!), ...notes(restarted[1]!)]).toEqual([])

    // Once: a second start looks at nothing.
    waiting(full, 'Later', 'ask')
    expect(w.d.orch.writeExistingThreadModes(w.root)).toBeNull()
    expect(contents(full)).toContain('Later')
  })

  it('get the mode they run in once: the default, what a parent held them to, what their model has; a second start writes nothing', () => {
    const w = world()
    w.d.settings.permissions = { ...w.d.settings.permissions, defaultMode: 'accept_edits' }
    const old = (name: string, meta: Partial<Thread> = {}) => {
      const { id } = w.d.store.createThread(name, undefined, undefined, { started: true })
      w.d.store.updateThreadMeta(id, { modelOverride: agent('claude').model, ...meta }, { touch: false })
      return id
    }
    const follows = old('Follows the default')
    const own = old('Own mode', { permissionMode: 'full' })
    const codex = old('On Codex', { modelOverride: agent('codex').model })
    const strict = old('Strict parent', { permissionMode: 'ask' })
    const child = old('Child', { permissionMode: 'full', lineage: { parentThreadId: strict, relationship: 'subagent' } as Thread['lineage'] })
    const elsewhere = old('On another computer', { runsOn: { node: 'n', computerName: 'Studio' } as unknown as Thread['runsOn'] })
    const empty = w.d.store.createThread('Empty').id
    const updated = w.d.store.getThread(follows)!.updatedAt

    expect(w.d.orch.writeExistingThreadModes(w.root)).toBe(3)
    const all = () => [follows, own, codex, strict, child, elsewhere, empty].map(w.mode)
    expect(all()).toEqual(['accept_edits', 'full', 'ask', 'ask', 'ask', undefined, undefined])
    expect(w.d.store.getThread(follows)!.updatedAt).toBe(updated)
    expect(existsSync(join(w.root, 'thread-modes-written'))).toBe(true)

    w.d.settings.permissions = { ...w.d.settings.permissions, defaultMode: 'full' }
    expect(w.d.orch.writeExistingThreadModes(w.root)).toBeNull()
    expect(all()).toEqual(['accept_edits', 'full', 'ask', 'ask', 'ask', undefined, undefined])
  })
})

it('no setter of a thread\'s mode is left', async () => {
  const w = world()
  const thread = await w.create({ permissionMode: 'ask' })
  await expect(w.call('threads.setPermissionMode', { threadId: thread.id, mode: 'full' })).rejects.toThrow()
  expect(w.mode(thread.id)).toBe('ask')
})
