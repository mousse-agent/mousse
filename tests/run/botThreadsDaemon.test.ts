/**
 * "Use your threads" in the service: a real `OrchestratorService`, Run Engine and effect worker over a temporary
 * profile, with a scripted provider. What a thread a bot starts is (in the bot's granted mode, launched by its chat thread, never
 * on the bot's own model), how its messages read and which mode they run in, and every way the service itself refuses a
 * bot's thread that may not start, message or stop threads, whatever let the call get this far. The tools' side (lanes,
 * the listing, who the bot may reach, what it reads) is in botThreadTools.test.ts.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BOT_MESSAGE_PREFIX, McpToolError, type AgentCreatedThread } from '../../src/mms/run/mcp/appTools'
import { OWNER_ASK_REQUEST_PREFIX } from '../../src/mms/bots/ownerAsks'
import { readAgentThreadReceipt } from '../../src/mms/orchestrator/agentThreadIntent'
import type { PermissionMode } from '../../src/shared/permissionMode'
import { permissionModeAllows } from '../../src/shared/permissionMode'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import type { RunSettings } from '../../src/shared/settings'
import { BOT_THREAD_ACT_TOOLS, BOT_THREAD_READ_TOOLS, BOT_THREADS_PERMISSION, botStarterManifest } from '../../src/shared/bots/personal/manifest'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import { botManifestDigest, compileBotThread } from '../../src/mms/bots/grants/compile'
import { ThreadWorkspaceManager } from '../../src/mms/workspace/ThreadWorkspaceManager'
import { resolveRepositoryIdentity } from '../../src/mms/git/RepositoryIdentity'
import { defaultThreadWorktreePath } from '../../src/mms/worktree/worktreeLayout'
import type { BotAuthority } from '../../src/shared/bots/personal/authority'
import type { AgentActor } from '../../src/mms/run/types'
import { rootedInWebhook, runEngineTreeFacts } from '../../src/mms/run/webhookProvenance'
import { appToolRegistry, appTurn, fakeAppToolHost } from './appToolsFixture'
import { PI, phase6Daemon, piAdapter, waitFor, type Phase6Daemon, type Script } from './phase6Fixture'

vi.setConfig({ testTimeout: 60_000 })

/** The bot's look, which its messages carry. */
const ALPHA_LOOK = { colour: 'teal', accessory: 'crown', eyes: 'heart' }

describe('a bot\'s threads in the service ("use your threads")', () => {
  let previousHome: string | undefined
  const homes: string[] = []
  const daemons: Phase6Daemon[] = []
  afterEach(async () => {
    for (const daemon of daemons.splice(0).reverse()) await daemon.stop().catch(() => undefined)
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  })

  /**
   * A daemon with a configurable profile default, a project, and a bot "alpha" whose chat thread holds a turn with `held` thread
   * tools (a chat turn its owner's message started holds them all). `owner`: what the bot's records say of the turn (its
   * owner's message started it, from a device held to `limit`); null, a turn no message of the owner's started.
   */
  const world = (options: { held?: readonly string[]; role?: 'activation' | 'context'; owner?: { limit?: PermissionMode } | null; device?: { node?: string; limit: PermissionMode; readOnly?: true }; defaultMode?: PermissionMode; script?: Script; runs?: Partial<RunSettings> } = {}) => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-bot-threads-'))
    previousHome ??= process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    homes.push(home)
    const pi = piAdapter((input) => options.script ? options.script(input) : `done: ${input.prompt.length}`)
    const d = phase6Daemon(home, [pi], options.runs ? { runs: options.runs } : {})
    daemons.push(d)
    d.settings.permissions = { ...d.settings.permissions, defaultMode: options.defaultMode ?? 'ask' }
    mkdirSync(join(home, 'project'))
    const project = d.projects.openProject(join(home, 'project'))
    const chat = d.store.createThread('alpha', project.id)
    // The bot's own model, which a thread it starts must never take.
    d.orch.setThreadModelOverride(chat.id, PI)
    const held = new Set(options.held ?? [...BOT_THREAD_READ_TOOLS, ...BOT_THREAD_ACT_TOOLS])
    // A run of a chat turn (activation): the same turn goes on in a new run after a wall or a restart.
    let actor: AgentActor = { kind: 'agent', threadId: chat.id, runId: '', toolCallId: 'call-1' }
    let activationId = ''
    let runs = 0
    const turnRun = (activation: string, runId = `run:bot-chat:${++runs}`) => {
      d.orch.appToolTurns.register(appTurn({ threadId: chat.id, runId, bot: { activationId: activation, appTools: held } as unknown as BotAuthority }))
      activationId = activation
      actor = { kind: 'agent', threadId: chat.id, runId, toolCallId: `call-${runs}` }
    }
    turnRun('act-1')
    d.orch.setBotThreads({
      roleOf: (threadId) => (threadId === chat.id ? options.role ?? 'activation' : undefined),
      botOf: (threadId) => (threadId === chat.id ? { botId: 'b1', name: 'alpha', look: ALPHA_LOOK } : undefined),
      ownerTurn: () => (options.owner === null ? undefined : options.owner ?? {}),
      ownerDevice: () => (options.device ? { botId: 'b1', ...options.device } : undefined)
    })
    const orch = d.orch as unknown as {
      createThreadAsAgent(input: Record<string, unknown>, options: Record<string, unknown>): Promise<AgentCreatedThread>
      sendToThreadAsAgent(threadId: string, input: { content: string; mode?: 'agent' }, options: Record<string, unknown>): Promise<{ runId: string }>
      stopRunAsAgent(threadId: string, runId: string, options: Record<string, unknown>): Promise<unknown>
      setThreadArchivedAsAgent(threadId: string, archived: boolean, options: Record<string, unknown>): Promise<unknown>
      setThreadHiddenAsAgent(threadId: string, hidden: boolean, options: Record<string, unknown>): { hidden: boolean; changed: boolean }
      showAgentAction(threadId: string, actor: AgentActor, summary: string, options?: { notice?: boolean }): void
      questions: { requestAnswers(questions: unknown, threadId: string, options: unknown): Promise<unknown>; listPendingForThread(threadId: string): unknown[] }
    }
    // A bot's requests name its chat turn, as the thread tools make them (`botRequestPrefix`).
    const create = (key: string, extra: Record<string, unknown> = {}) =>
      orch.createThreadAsAgent({ projectId: project.id, title: 'Fix login', workspace: 'project', firstMessage: 'Look at the login page.', mode: 'agent', ...extra }, { clientRequestId: `thread_create:${chat.id}:${activationId}:${key}`, actor, accessLevel: 'lineage' })
    const send = (threadId: string, key: string) => orch.sendToThreadAsAgent(threadId, { content: 'Please also check the signup page.', mode: 'agent' }, { clientRequestId: `thread_send:${chat.id}:${activationId}:${key}`, actor })
    const stop = (threadId: string, runId: string, key: string) => orch.stopRunAsAgent(threadId, runId, { clientRequestId: `thread_interrupt:${chat.id}:${key}`, actor })
    const archive = (threadId: string, archived = true) => orch.setThreadArchivedAsAgent(threadId, archived, { actor })
    const hide = (threadId: string, hidden = true) => orch.setThreadHiddenAsAgent(threadId, hidden, { actor })
    const runMode = (runId: string) => d.engine.bindingForRun(runId)?.policy.permissionMode
    const settled = (runId: string) => waitFor(() => ['completed', 'failed', 'cancelled', 'interrupted'].includes(d.engine.getRun(runId)?.status ?? ''), `run ${runId}`)
    return { home, d, pi, project, chat, get actor() { return actor }, orch, create, send, stop, archive, hide, runMode, settled, turnRun }
  }

  it.each([
    { defaultMode: 'accept_edits', limit: undefined, mode: 'full' },
    { defaultMode: 'ask', limit: 'accept_edits', mode: 'accept_edits' },
    { defaultMode: 'full', limit: 'ask', mode: 'ask' }
  ] as const)('a thread inherits $mode with profile default $defaultMode and owner limit $limit', async ({ defaultMode, limit, mode }) => {
    const w = world({ defaultMode, owner: { limit } })
    const made = await w.create('c1')
    expect(made).toMatchObject({ title: 'Fix login', permissionMode: mode, model: null, replayed: false, firstMessage: { sent: true } })
    const stored = w.d.store.getThread(made.threadId)!
    expect(stored).toMatchObject({ projectId: w.project.id, permissionMode: mode, createdByThreadId: w.chat.id })
    // It keeps the bot's name, so it still says who started it after the bot is renamed or deleted.
    expect(stored.startedByBot).toEqual({ botId: 'b1', name: 'alpha' })
    expect(stored.modelOverride).toBeUndefined()
    expect(w.d.store.listAllThreads().map((thread) => thread.id)).toContain(made.threadId)
    const first = made.firstMessage as { runId: string }
    await w.settled(first.runId)
    expect(w.runMode(first.runId)).toBe(mode)
    const message = w.d.orch.getMessages(made.threadId).find((entry) => entry.role === 'user')!
    expect(message.content.startsWith(`${BOT_MESSAGE_PREFIX} "alpha".`)).toBe(true)
    expect(message.content).toContain('Look at the login page.')
    // Its first message, sent from the launch's stored intent, carries the bot's face as any of its messages does.
    expect(message.origin).toMatchObject({ kind: 'agent', bot: { id: 'b1', name: 'alpha', look: ALPHA_LOOK } })
    // The transcript row names the bot, never "an agent in" its chat thread.
    w.orch.showAgentAction(made.threadId, w.actor, 'started this thread')
    expect(w.d.orch.getMessages(made.threadId).filter((entry) => entry.role === 'system').map((entry) => entry.content)).toContain('By alpha, your bot: started this thread')
    // A model it names is the thread's (a model alone is on the default entry, never the bot's own).
    const named = await w.create('c2', { title: 'Named', model: PI.model, firstMessage: undefined, mode: undefined })
    expect(named.model).toMatchObject({ model: PI.model })
  })

  it.each([
    { limit: undefined, answer: undefined, result: 'Command ran' },
    { limit: 'accept_edits', answer: 'allow', result: 'Command ran' },
    { limit: 'accept_edits', answer: 'reject', result: 'Command skipped' }
  ] as const)('completes a worker command under $limit with owner decision $answer', async ({ limit, answer, result }) => {
    const w = world({ defaultMode: 'accept_edits', owner: { limit }, script: async (input) => {
      if (permissionModeAllows(input.permissionMode ?? 'ask', 'command')) return 'Command ran'
      const decision = await w.d.questions.requestAnswers([{
        id: 'permission', prompt: 'Allow Pi to run this command?\nnpm test',
        options: [{ id: 'allow', label: 'Allow once' }, { id: 'reject', label: 'Reject' }]
      }], input.threadId, { signal: input.signal, approval: {
        action: 'command', permissionKey: 'pi:bash',
        options: [{ id: 'allow', decision: 'allow', scope: 'once' }, { id: 'reject', decision: 'reject' }]
      } })
      return decision.permission === 'allow' ? 'Command ran' : 'Command skipped'
    } })
    const asked = vi.fn()
    w.d.questions.on('pending', asked)
    const made = await w.create('worker-command')
    if (answer) {
      await waitFor(() => asked.mock.calls.length > 0, 'owner approval')
      const [request] = w.d.questions.listPendingForThread(made.threadId)
      const ctx: HandlerContext = {
        mms: { questions: w.d.questions, orchestrator: w.d.orch, threads: w.d.store } as HandlerContext['mms'],
        connection: { id: 'owner-window', clientType: 'gui', capabilities: new Set() },
        globalSequence: () => 0
      }
      await expect(dispatchMethod(ctx, 'orchestrator.answerQuestions', {
        threadId: made.threadId, requestId: request!.requestId, answers: { permission: answer }
      })).resolves.toMatchObject({ ok: true })
      expect(w.d.engine.approvals.get(request!.requestId)).toMatchObject({ answeredBy: { kind: 'user', via: 'gui' } })
    }
    await w.settled((made.firstMessage as { runId: string }).runId)
    expect(w.d.orch.getMessages(made.threadId).findLast((message) => message.role === 'assistant')?.content).toBe(result)
    expect(asked).toHaveBeenCalledTimes(answer ? 1 : 0)
  })

  it('reuses a saved ask launch and its first message across runs without widening its device limit', async () => {
    const w = world({ defaultMode: 'full' })
    const key = `${OWNER_ASK_REQUEST_PREFIX}ask-example:1`
    let assigned = true
    w.d.orch.setBotThreads({
      roleOf: (id) => id === w.chat.id ? 'activation' : undefined,
      botOf: () => ({ botId: 'b1', name: 'alpha' }),
      ownerTurn: () => ({}),
      ownerAskLaunchAllowed: (bot, _activation, request) => assigned && bot === 'b1' && request === key,
      ownerAskLaunchLimit: () => 'ask'
    })
    const create = () => w.orch.createThreadAsAgent({
      projectId: w.project.id, title: 'Saved job', workspace: 'project', firstMessage: 'One first message.'
    }, { clientRequestId: key, actor: w.actor })
    const made = await create()
    w.turnRun('act-recovered')
    const again = await create()
    const first = made.firstMessage as { runId: string }
    expect(again).toMatchObject({ threadId: made.threadId, permissionMode: 'ask', replayed: true, firstMessage: { sent: true, runId: first.runId } })
    await w.settled(first.runId)
    expect(w.d.orch.getMessages(made.threadId).filter((row) => row.role === 'user')).toHaveLength(1)
    assigned = false
    await expect(create()).rejects.toThrow('not assigned')
  })

  describe('a thread it starts in No project (projectId null), from a saved ask', () => {
    /** A world whose bot launches saved ask `ask`, with the service's own planning and receipt. */
    const saved = (ask: string) => {
      const w = world({ defaultMode: 'full' })
      const key = `${OWNER_ASK_REQUEST_PREFIX}${ask}:1`
      w.d.orch.setBotThreads({
        roleOf: (id) => id === w.chat.id ? 'activation' : undefined,
        botOf: () => ({ botId: 'b1', name: 'alpha' }),
        ownerTurn: () => ({}),
        ownerAskLaunchAllowed: (bot, _activation, request) => bot === 'b1' && request === key
      })
      const create = (projectId: string | null = null) => w.orch.createThreadAsAgent({ projectId, title: 'Tidy notes', workspace: 'project', firstMessage: 'Tidy my notes.' }, { clientRequestId: key, actor: w.actor })
      const firstMessages = (threadId: string) => w.d.orch.getMessages(threadId).filter((row) => row.role === 'user')
      return { w, key, create, firstMessages }
    }

    it('cut off before its marker, is discarded at boot and made again once under the same id by the retry', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { w, key, create, firstMessages } = saved('ask-np-crash')
      const real = w.d.engine.store.appendEvent.bind(w.d.engine.store)
      let armed = true
      const marker = vi.spyOn(w.d.engine.store, 'appendEvent').mockImplementation((input) => {
        if (armed && input.type === 'agent.action' && (input.payload as { action?: string }).action === 'created_thread') {
          armed = false
          throw new Error('crash before the marker')
        }
        return real(input)
      })
      await expect(create()).rejects.toThrow('crash before the marker')
      marker.mockRestore()
      const id = readAgentThreadReceipt(w.d.engine.store.getReceipt(key))!.intent.threadId
      expect(w.d.store.getThread(id)).toBeDefined()
      // Boot: the half-made standalone thread is read from its stored launch and discarded, never listed.
      ;(w.d.orch as unknown as { recoverAgentThreadCreations(): void }).recoverAgentThreadCreations()
      expect(w.d.store.getThread(id)).toBeUndefined()
      w.turnRun('act-after-boot')
      const made = await create()
      expect(made).toMatchObject({ threadId: id, projectId: null, replayed: false, firstMessage: { sent: true } })
      expect(w.d.store.getThread(id)?.projectId).toBeUndefined()
      await w.settled((made.firstMessage as { runId: string }).runId)
      expect(firstMessages(id)).toHaveLength(1)
    })

    it('an unknown project ID is refused with no effect, before anything is recorded or made', async () => {
      const { w, key, create } = saved('ask-unknown')
      const before = w.d.store.listAllThreads().length
      const refused = await create('no-such-project').catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(McpToolError)
      expect(refused).toMatchObject({ code: 'mousse_conflict', details: { noEffect: true }, message: expect.stringMatching(/Project no-such-project was not found\. Use a project ID from thread_list, or projectId null for No project/) })
      expect(w.d.engine.store.getReceipt(key)).toBeNull()
      expect(w.d.store.listAllThreads()).toHaveLength(before)
    })
  })

  it('uses the new device ceiling if it changes while a saved launch checks its project', async () => {
    const w = world({ defaultMode: 'full' })
    const key = `${OWNER_ASK_REQUEST_PREFIX}ask-ceiling:1`
    const sendKey = `${OWNER_ASK_REQUEST_PREFIX}ask-send:1`
    let limit: PermissionMode = 'full'
    w.d.orch.setBotThreads({
      roleOf: (id) => id === w.chat.id ? 'activation' : undefined,
      botOf: () => ({ botId: 'b1', name: 'alpha' }),
      ownerTurn: () => ({ limit }),
      ownerAskLaunchAllowed: (_bot, _activation, request) => request === key || request === sendKey
    })
    const probe = vi.spyOn(w.d.orch as unknown as { projectGitBacked(project: string): Promise<boolean> }, 'projectGitBacked')
      .mockImplementation(async () => {
        limit = 'ask'
        return false
      })
    try {
      const made = await w.orch.createThreadAsAgent({ projectId: w.project.id, title: 'Saved job', workspace: 'project' }, { clientRequestId: key, actor: w.actor })
      expect(made.permissionMode).toBe('ask')
      const full = w.d.store.createThread('Full thread', w.project.id)
      w.d.store.updateThreadMeta(full.id, { permissionMode: 'full' })
      const send = () => w.orch.sendToThreadAsAgent(full.id, { content: 'Start work.' }, { clientRequestId: sendKey, actor: w.actor })
      await expect(send()).rejects.toMatchObject({ details: { conflict: 'device_limit', noEffect: true } })

      limit = 'full'
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const realSend = w.d.orch.send.bind(w.d.orch)
      const paused = vi.spyOn(w.d.orch, 'send').mockImplementationOnce(async (...args) => {
        entered.resolve()
        await release.promise
        return realSend(...args)
      })
      try {
        const first = send()
        await entered.promise
        limit = 'ask'
        const repeated = send().catch((error: unknown) => error)
        release.resolve()
        await w.settled((await first).runId)
        const refused = await repeated
        expect(refused).toMatchObject({ code: 'device_limit' })
        expect(refused).not.toHaveProperty('details.noEffect')
        expect(w.d.orch.getMessages(full.id).filter((row) => row.role === 'user')).toHaveLength(1)
      } finally {
        release.resolve()
        paused.mockRestore()
      }
    } finally {
      probe.mockRestore()
    }
  })

  // A bot's thread that may not start, message, stop or archive threads, whatever let the call get this far.
  const refusals: Array<[string, Parameters<typeof world>[0], (() => void) | undefined, RegExp]> = [
    ['a turn that may only read threads (the bot\'s first message, another bot\'s message)', { held: BOT_THREAD_READ_TOOLS }, undefined, /only in its own turns/],
    ['a turn that holds none of them', { held: [] }, undefined, /only in its own turns/],
    ['a consult\'s thread', { role: 'context' }, undefined, /only in its own turns/],
    ['a turn its records say may not act on threads', { owner: null }, undefined, /only in its own turns/]
  ]
  it.each(refusals)('%s starts, messages, stops and archives nothing', async (_name, options) => {
    const w = world(options)
    const target = w.d.store.createThread('Target', w.project.id)
    const before = w.d.store.listAllThreads().length
    for (const attempt of [() => w.create('r1'), () => w.send(target.id, 'r2'), () => w.stop(target.id, 'run-x', 'r3'), () => w.archive(target.id)]) {
      const error = await attempt().then(() => undefined, (failure: unknown) => failure)
      expect(error).toBeInstanceOf(McpToolError)
      expect((error as McpToolError).code).toBe('mousse_scope_denied')
    }
    expect(w.d.store.listAllThreads()).toHaveLength(before)
    expect(w.d.store.getThread(target.id)!.archivedAt).toBeUndefined()
    expect(w.pi.turns).toHaveLength(0)
  })

  // Bot/thread parity: what a thread's agent steers, queues and answers with, the bot does as itself, in the thread's own
  // mode (or its owner's device's), and only with "use your threads" held by its turn.
  const service = (w: ReturnType<typeof world>) => w.d.orch as unknown as {
    queueCommandAsAgent(threadId: string, command: Record<string, unknown>, options: Record<string, unknown>): { replayed: boolean; item?: { content: string; permissionMode?: PermissionMode; origin?: { kind: string; threadId?: string } } }
    queueSnapshot(threadId: string): { revision: string; items: Array<{ content: string; permissionMode?: PermissionMode; origin?: { kind: string; threadId?: string } }> }
    steerRunAsAgent(threadId: string, runId: string, text: string, options: Record<string, unknown>): Promise<{ status: string; reason?: string }>
    answerApprovalAsAgent(threadId: string, requestId: string, answers: Record<string, string>, options: Record<string, unknown>): { ok: boolean; reason?: string }
    scheduledCreatorLimits(caller: { threadId: string; runId: string }): { permissionCeiling: PermissionMode; heldTo?: Record<string, unknown> }
  }

  it('it queues a message in a thread as the bot, in the thread\'s own mode, and steers as itself; a turn that may only read does neither', async () => {
    const w = world()
    const target = w.d.store.createThread('Target', w.project.id)
    const s = service(w)
    // The item as queued (an idle thread takes it at once).
    const { item } = s.queueCommandAsAgent(target.id, { op: 'enqueue', content: 'Then run the tests.', mode: 'agent', expectedRevision: s.queueSnapshot(target.id).revision }, { clientRequestId: `queue_enqueue:${w.chat.id}:q1`, actor: w.actor })
    // Labelled as the bot's words, from its chat thread, with no mode narrower than the thread's own (Full access stands for it).
    expect(item!.content.startsWith(`${BOT_MESSAGE_PREFIX} "alpha".`)).toBe(true)
    expect(item).toMatchObject({ permissionMode: 'full', origin: { kind: 'agent', threadId: w.chat.id } })
    // A steer goes through to the engine as the bot's (no `bot_thread` refusal): here there is no such run to steer.
    const steered = await s.steerRunAsAgent(target.id, 'run-none', 'Use staging.', { clientRequestId: `thread_steer:${w.chat.id}:s1`, actor: w.actor })
    expect(steered.reason).not.toBe('bot_thread')
    // A steer, or a message that joins the running turn, never settles a question waiting on the owner.
    const waiting = w.d.store.createThread('Waiting', w.project.id)
    void w.orch.questions.requestAnswers([{ id: 'q', prompt: 'Which?', options: [{ id: 'a', label: 'A' }] }], waiting.id, {})
    for (const tool of ['thread_steer', 'thread_send'])
      expect(await s.steerRunAsAgent(waiting.id, 'run-none', 'Use staging.', { clientRequestId: `${tool}:${w.chat.id}:w1`, actor: w.actor, tool })).toEqual({ status: 'rejected', reason: 'questions_pending' })
    expect(w.orch.questions.listPendingForThread(waiting.id)).toHaveLength(1)
    // Its scheduled jobs run in Full access, or no wider than its owner's device; a turn that may not act gets Ask.
    expect(s.scheduledCreatorLimits({ threadId: w.chat.id, runId: w.actor.runId })).toEqual({ permissionCeiling: 'full' })

    const reader = world({ held: BOT_THREAD_READ_TOOLS })
    const other = reader.d.store.createThread('Target', reader.project.id)
    const r = service(reader)
    expect(() => r.queueCommandAsAgent(other.id, { op: 'enqueue', content: 'x', mode: 'agent', expectedRevision: r.queueSnapshot(other.id).revision }, { clientRequestId: `queue_enqueue:${reader.chat.id}:q1`, actor: reader.actor })).toThrow(/only in its own turns/)
    await expect(r.steerRunAsAgent(other.id, 'run-none', 'x', { clientRequestId: `thread_steer:${reader.chat.id}:s1`, actor: reader.actor })).rejects.toThrow(/only in its own turns/)
    // An approval waiting there stays the owner's: this turn may not answer it.
    void reader.orch.questions.requestAnswers([{ id: 'permission', prompt: 'Run it?', options: [{ id: 'allow', label: 'Allow once' }, { id: 'reject', label: 'Reject' }] }], other.id, { approval: { action: 'edit', permissionKey: 'mousse:integrate', options: [{ id: 'allow', decision: 'allow', scope: 'once' }, { id: 'reject', decision: 'reject' }] } })
    const pending = (reader.orch.questions.listPendingForThread(other.id) as Array<{ requestId: string }>)[0]!.requestId
    expect(() => r.answerApprovalAsAgent(other.id, pending, { permission: 'allow' }, { clientRequestId: `approval_respond:${reader.chat.id}:a1`, actor: reader.actor })).toThrow(/only in its own turns/)
    expect(reader.orch.questions.listPendingForThread(other.id)).toHaveLength(1)
    expect(r.queueSnapshot(other.id).items).toHaveLength(0)
  })

  it('the runs its messages start, sent or queued, remember the bot\'s run that sent them, so they are a webhook\'s when that run is', async () => {
    const w = world()
    const made = await w.create('c1')
    const sent = await w.send(made.threadId, 's1')
    const s = service(w)
    s.queueCommandAsAgent(made.threadId, { op: 'enqueue', content: 'Then run the tests.', mode: 'agent', expectedRevision: s.queueSnapshot(made.threadId).revision }, { clientRequestId: `queue_enqueue:${w.chat.id}:q1`, actor: w.actor })
    await waitFor(() => w.d.engine.store.listRuns(made.threadId).filter((run) => run.status === 'completed').length === 3, 'three runs')
    const runs = w.d.engine.store.listRuns(made.threadId).map((run) => run.runId)
    expect(runs).toEqual(expect.arrayContaining([(made.firstMessage as { runId: string }).runId, sent.runId]))
    const started = (webhook: boolean | undefined) => {
      const facts = runEngineTreeFacts(w.d.engine, (runId) => (runId === w.actor.runId ? webhook : undefined))
      // The bot's run is the bots' to know: this service has only its id.
      return runs.map((runId) => rootedInWebhook({ ...facts, run: (id) => (id === w.actor.runId ? { threadId: w.chat.id, source: 'bot', status: 'running' } : facts.run(id)) }, runId))
    }
    expect(started(true)).toEqual([true, true, true])
    expect(started(false)).toEqual([false, false, false])
    expect(started(undefined)).toEqual([true, true, true])
  })

  it('the jobs it makes from a turn its owner\'s other device started run no wider than that device, and from a turn that may not act, in Ask', async () => {
    const limited = world({ owner: { limit: 'accept_edits' } })
    expect(service(limited).scheduledCreatorLimits({ threadId: limited.chat.id, runId: limited.actor.runId })).toEqual({ permissionCeiling: 'accept_edits' })
    // The device is kept on the job, so each run is held to it then too (`ScheduledJobService`, ScheduledJobHeldTo).
    const phone = world({ owner: { limit: 'accept_edits' }, device: { node: 'n_phone', limit: 'accept_edits' } })
    expect(service(phone).scheduledCreatorLimits({ threadId: phone.chat.id, runId: phone.actor.runId })).toEqual({ permissionCeiling: 'accept_edits', heldTo: { botId: 'b1', node: 'n_phone', limit: 'accept_edits' } })
    const notOwner = world({ owner: null })
    expect(service(notOwner).scheduledCreatorLimits({ threadId: notOwner.chat.id, runId: notOwner.actor.runId })).toEqual({ permissionCeiling: 'ask' })
  })

  it('a turn that is not the bot\'s registered one starts nothing', async () => {
    const w = world()
    const stranger = { ...w.actor, runId: 'run:not-registered' }
    await expect(w.orch.createThreadAsAgent({ projectId: w.project.id, title: 'X', workspace: 'project' }, { clientRequestId: 'x1', actor: stranger, accessLevel: 'manage' })).rejects.toBeInstanceOf(McpToolError)
    expect(w.d.store.listAllThreads().filter((thread) => thread.createdByThreadId === w.chat.id)).toEqual([])
  })

  it('a saved ask\'s work that joins a running turn is held to the limit the ask was saved with', async () => {
    let release!: () => void
    const held = new Promise<string>((resolve) => { release = () => resolve('done late') })
    const w = world({ defaultMode: 'full', script: (input) => (input.prompt.includes('Work on this.') ? held : 'done') })
    const key = `${OWNER_ASK_REQUEST_PREFIX}ask-join:2`
    w.d.orch.setBotThreads({
      roleOf: (id) => id === w.chat.id ? 'activation' : undefined,
      botOf: () => ({ botId: 'b1', name: 'alpha' }),
      ownerTurn: () => ({}),
      ownerAskLaunchAllowed: (bot, _activation, request) => bot === 'b1' && request === key,
      ownerAskLaunchLimit: () => 'ask'
    })
    const s = service(w) as ReturnType<typeof service> & { steerRunAsAgent(threadId: string, runId: string, text: string, options: Record<string, unknown>): Promise<{ status: string }> }
    const target = w.d.store.createThread('Busy', w.project.id)
    const owner = await w.d.orch.send('Work on this.', false, { threadId: target.id, clientRequestId: 'owner-busy', awaitMode: 'ack' })
    await waitFor(() => w.d.engine.getRun(owner.runId!)?.status === 'running', 'the owner\'s turn running')
    expect(await s.steerRunAsAgent(target.id, owner.runId!, 'Also this.', { clientRequestId: key, actor: w.actor, asOwner: true, joinOnly: true })).toMatchObject({ status: 'ceiling_exceeded', callerMode: 'ask' })
    release()
    await w.settled(owner.runId!)
  })

  it('a note from a turn held to a device\'s limit may not direct a thread that runs wider', () => {
    const limited = world({ owner: { limit: 'ask' } })
    const direct = (w: ReturnType<typeof world>, threadId: string) => (w.d.orch as unknown as { assertBotMayDirect(threadId: string, actor: unknown): void }).assertBotMayDirect(threadId, w.actor)
    const wide = limited.d.store.createThread('Full', limited.project.id)
    limited.d.store.updateThreadMeta(wide.id, { permissionMode: 'full' })
    expect(() => direct(limited, wide.id)).toThrow(expect.objectContaining({ code: 'device_limit' }))
    const narrow = limited.d.store.createThread('Ask', limited.project.id)
    limited.d.store.updateThreadMeta(narrow.id, { permissionMode: 'ask' })
    expect(() => direct(limited, narrow.id)).not.toThrow()
  })

  it('when "use your threads" goes, its messages still waiting in a queue are withdrawn with a line in the thread, and never run', async () => {
    let busy = ''
    let release!: () => void
    const held = new Promise<string>((resolve) => { release = () => resolve('done late') })
    const w = world({ script: (input) => (input.threadId === busy && !input.prompt.includes('Please also check') ? held : 'done') })
    const target = w.d.store.createThread('Busy', w.project.id)
    w.d.store.updateThreadMeta(target.id, { permissionMode: 'full' })
    busy = target.id
    const owner = await w.d.orch.send('Work on this.', false, { threadId: target.id, clientRequestId: 'owner-busy', awaitMode: 'ack' })
    await waitFor(() => w.d.engine.getRun(owner.runId!)?.status === 'running', 'the owner\'s turn running')
    // A thread its message already ran in: nothing waits there, and the withdrawal never reads its queue.
    const done = w.d.store.createThread('Done', w.project.id)
    await w.settled((await w.send(done.id, 'd1')).runId)
    const queued = await w.send(target.id, 'q1')
    expect(queued).toMatchObject({ queued: true })
    const queues = vi.spyOn(w.d.orch as unknown as { mutateQueue: (threadId: string, change: unknown) => unknown }, 'mutateQueue')
    expect(w.d.orch.withdrawBotThreadMessages({ threadIds: [w.chat.id], name: 'alpha' })).toBe(1)
    expect(queues.mock.calls.map(([threadId]) => threadId)).toEqual([target.id])
    queues.mockRestore()
    // Shown in the thread as Mousse's own line (a `warning` row is drawn; Mousse's other system rows are not).
    expect(w.d.orch.getMessages(target.id).filter((entry) => entry.role === 'system' && entry.kind === 'warning').map((entry) => entry.content))
      .toContain('Withdrawn: a message from alpha, your bot, that had not started. It no longer has "Use your threads".')
    release()
    await w.settled(owner.runId!)
    await w.settled(queued.runId)
    expect(w.d.engine.getRun(queued.runId)!.status).toBe('cancelled')
    // Only the owner's turn ran there; nothing more is withdrawn.
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(w.pi.turns.filter((turn) => turn.threadId === target.id)).toHaveLength(1)
    expect(w.d.orch.withdrawBotThreadMessages({ threadIds: [w.chat.id], name: 'alpha' })).toBe(0)
  })

  /**
   * A Git project whose new worktrees wait on `gate` and then fail (something already at the worktree's place), and the
   * real `thread_create` tool under a bot chat turn that holds "use your threads", with the bot's ledger (`jobs`).
   */
  const gitWorld = async (jobs: Record<string, unknown>) => {
    const w = world()
    const repo = join(w.home, 'repo')
    mkdirSync(repo)
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' })
    git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.test')
    writeFileSync(join(repo, 'README'), 'base\n'); git('add', '.'); git('commit', '-qm', 'base')
    const project = w.d.projects.openProject(repo)
    const started = await w.d.engine.dispatch({ kind: 'send', starter: 'local', threadId: w.chat.id, clientRequestId: 'bot-chat', source: 'gui' })
    if (started.status !== 'accepted') throw new Error('the bot chat run was refused')
    w.d.engine.markStarting(started.runId)
    w.d.engine.markRunning(started.runId)
    const starter = botStarterManifest()
    const grant = { ...starter, appTools: [...starter.appTools, BOT_THREADS_PERMISSION] }
    const scratch = join(w.home, 'bots', 'scratch', 'act-1')
    mkdirSync(scratch, { recursive: true })
    const compiled = compileBotThread({
      grant, digest: botManifestDigest(grant), thread: {}, scratch, profileHome: w.home,
      nativeNames: (tools) => ({ ok: true, names: [...tools] }), remaining: { deadlineMs: 60_000 },
      botTools: { escalate: true, consult: false, memory: true, threads: 'all' }
    })
    if (!compiled.ok) throw new Error(compiled.error.message)
    const authority = createBotAuthority({
      activationId: 'act-1', role: 'activation', permissions: compiled.permissions, waiting: () => false,
      counters: { charge: () => ({ ok: true, count: 1 }) }, time: { deadline: () => 0, signal: new AbortController().signal }, spend: null
    })
    w.d.orch.appToolTurns.register(appTurn({ threadId: w.chat.id, runId: started.runId, bot: authority }))
    const activation = { botId: 'b1', activationId: 'act-1', lane: 'chat', memoryLane: 'chat', role: 'home' }
    w.d.orch.setBotAppTools({ bots: { host: { activationOf: (id: string) => (id === w.chat.id ? activation : undefined), jobs } } as never, memory: { activationOf: () => undefined } as never })
    const gate = Promise.withResolvers<void>()
    const key = resolveRepositoryIdentity(repo).key
    const provision = ThreadWorkspaceManager.prototype.provision
    vi.spyOn(ThreadWorkspaceManager.prototype, 'provision').mockImplementation(async function (this: ThreadWorkspaceManager, ...args) {
      await gate.promise
      const place = defaultThreadWorktreePath(w.home, key, args[0], args[1])
      mkdirSync(join(place, '..'), { recursive: true })
      writeFileSync(place, 'in the way\n')
      return provision.apply(this, args)
    })
    const { request } = appToolRegistry(w.d.engine, fakeAppToolHost().host)
    const create = async (key: string) => {
      const response = await w.d.orch.mcpToolRegistry().call('thread_create', {
        kind: 'thread', projectId: project.id, title: 'Fix login', workspace: 'new_worktree', message: 'Look at the login page.', clientRequestId: key
      }, request({ threadId: w.chat.id, runId: started.runId }))
      expect(response.isError, response.text).toBeFalsy()
      return JSON.parse(response.text) as Record<string, any>
    }
    const done = () => {
      vi.restoreAllMocks()
      w.d.engine.markTerminal(started.runId, 'completed')
    }
    return { w, gate, create, done }
  }
})
