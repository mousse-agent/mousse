/**
 * A workflow's step that waits for a person, as the card in its thread: the real workflow engine and coordinator, thread
 * questions, thread activity and RPC handlers, with a scripted agent. The run keeps the request; each row checks that
 * the card says what the run says, whoever answers and wherever.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleApprovalCommand } from '../../src/cli/interactive/approvals'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import { MmsWorkflowCoordinator } from '../../src/mms/platform/MmsWorkflowCoordinator'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import { ThreadRuntimeManager } from '../../src/mms/runtime/ThreadRuntimeManager'
import { PtyManager } from '../../src/mms/terminals/PtyManager'
import { WorkflowRegistry } from '../../src/mms/workflows/registry/WorkflowRegistry'
import type { BoundedJsonSchema, WorkflowNode } from '../../src/shared/workflows'
import { CLAUDE, phase6Daemon, ScriptedAdapter, waitFor, type Phase6Daemon } from './phase6Fixture'

vi.setConfig({ testTimeout: 60_000 })

const PROFILE = randomUUID()
const OPEN: WorkflowNode = { id: 'open-invoices', type: 'browser-session', version: 1, config: { url: 'https://invoices.example/list?token=private' } }
const APPROVE: WorkflowNode = { id: 'send', type: 'approval', version: 1, config: { action: 'Send the invoices' } }
const ask = (answerSchema?: BoundedJsonSchema): WorkflowNode => ({ id: 'which', type: 'ask-user', version: 1, config: { prompt: 'Which month?', ...(answerSchema ? { answerSchema } : {}) } })

type Edge = [from: string, port: string, to: string]
/** A step the scripted browser never holds up (`held.step`). */
const quick = (id: string): WorkflowNode => ({ ...OPEN, id, config: { url: 'https://quick.example/' } })

/** `step` in a graph of its own, as the steps that hold others take it. */
const body = (step: WorkflowNode, port = 'success') => ({
  entryNodeId: step.id,
  nodes: [step, { id: `${step.id}-end`, type: 'end', version: 1, config: {}, inputs: { result: { ref: 'node', nodeId: step.id, pointer: '' } } }],
  edges: (step.type === 'approval' ? ['approved', 'denied'] : [port]).map((port) => ({ from: step.id, port, to: `${step.id}-end` }))
})
const TWICE = { maxIterations: 2, maxDurationMs: 60_000 }
const FAILS = { entryNodeId: 'stop', nodes: [{ id: 'stop', type: 'fail', version: 1, config: { message: 'No invoices' } }], edges: [] }
/** Every kind of step that holds others: the port it goes on from, and its config around a graph. */
const HOLDERS = {
  parallel: ['success', (graph: unknown) => ({ branches: [{ id: 'one', subgraph: graph }] })],
  'for-each': ['completed', (graph: unknown) => ({ ...TWICE, items: { literal: ['May', 'June'] }, subgraph: graph })],
  'bounded-repeat': ['completed', (graph: unknown) => ({ ...TWICE, subgraph: graph })],
  'try-catch': ['success', (graph: unknown) => ({ try: graph, catch: body(quick('caught')) })],
  finally: ['next', (graph: unknown) => ({ body: graph })]
} as const

describe('a workflow step that waits for a person', () => {
  let home: string | undefined
  const previousHome = process.env.MOUSSE_HOME
  const daemons: Phase6Daemon[] = []
  const coordinators: MmsWorkflowCoordinator[] = []

  afterEach(async () => {
    vi.useRealTimers()
    for (const coordinator of coordinators.splice(0)) await coordinator.dispose()
    for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => undefined)
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  /** One service process over `home`, wired as the profile does (`MmsProfilePlatform`). */
  const boot = (pid: number) => {
    const adapter = new ScriptedAdapter('claude', CLAUDE_SUBSCRIPTION_CAPABILITIES, async () => { await held.turn; return 'Turn over.' })
    const held: { turn?: Promise<void>; step?: Promise<void> } = {}
    const d = phase6Daemon(home!, [adapter], { pid })
    daemons.push(d)
    const runtimes = new ThreadRuntimeManager()
    runtimes.attach({ threadStore: d.store, orchestrator: d.orch, ptyManager: new PtyManager(), questions: d.questions })
    const registry = new WorkflowRegistry({ profileId: PROFILE, profileRoot: home! })
    const errors: unknown[] = []
    const opened: unknown[] = []
    const flows = new MmsWorkflowCoordinator({
      profileId: PROFILE, profileRoot: home!, projects: d.projects, threads: d.store, registry,
      installationPolicy: async () => ({ allowedTools: ['workflow.node', 'workflow.approval', 'workflow.browser'], allowedCapabilities: ['browser.session', 'human.input', 'human.approval'], allowedEffects: ['pure', 'read', 'write', 'external', 'unknown'], approvalEffects: ['write', 'external', 'unknown'] }),
      adapters: { browser: { kind: 'browser', invoke: async (request) => { opened.push(request.nodeType); if (!String(request.config.url).includes('quick')) await held.step; return { outcome: 'succeeded', output: { tabId: 'tab-1' } } as never } } },
      onAsks: (runId, asks) => d.questions.showHeldAsks(runId, asks),
      onError: (_run, error) => errors.push(error)
    })
    coordinators.push(flows)
    return { d, adapter, runtimes, registry, flows, errors, opened, held }
  }

  const world = () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-workflow-ask-'))
    process.env.MOUSSE_HOME = home
    mkdirSync(join(home, 'project'))
    const w = boot(1)
    const project = w.d.projects.openProject(join(home, 'project'))
    const thread = w.d.store.createThread('Billing', project.id)
    w.d.orch.setThreadModelOverride(thread.id, CLAUDE)
    /** A workflow of `steps`, one after another; `parallel` puts them in one step, and `edges` joins them otherwise. */
    const publish = (steps: WorkflowNode[], name: string, options: { parallel?: boolean; edges?: Edge[] } = {}) => {
      const graph = options.parallel
        ? [{ id: 'both', type: 'parallel', version: 1, config: { branches: steps.map((step) => ({ id: step.id, subgraph: { entryNodeId: step.id, nodes: [step, { id: `${step.id}-end`, type: 'end', version: 1, config: {} }], edges: [{ from: step.id, port: 'success', to: `${step.id}-end` }] } })) } }]
        : steps
      const last = graph.at(-1)!
      const saved = w.registry.saveDraft({ bundle: { assets: [], manifest: {
        schemaVersion: 1, id: randomUUID(), name, slug: `invoices-${randomUUID().slice(0, 8)}`, inputSchema: { type: 'object' }, outputSchema: {}, entryNodeId: 'start',
        permissions: { capabilities: ['human.input', 'human.approval', 'browser.session'] },
        nodes: [{ id: 'start', type: 'start', version: 1, config: {} }, ...graph as WorkflowNode[], { id: 'end', type: 'end', version: 1, config: {}, inputs: { result: options.edges ? { ref: 'input', pointer: '' } : { ref: 'node', nodeId: last.id, pointer: '' } } }],
        edges: options.edges?.map(([from, port, to]) => ({ from, port, to })) ?? ['start', ...graph.map((step) => step.id)].flatMap((from, index) => {
          const to = graph[index]?.id ?? 'end', type = graph[index - 1]?.type
          return (index === 0 ? ['next'] : type === 'approval' ? ['approved', 'denied'] : ['success']).map((port) => ({ from, port, to }))
        })
      } } })
      return w.registry.publish({ definitionId: saved.definitionId, expectedDraftSemanticHash: saved.semanticHash, expectedHeadRevisionId: null })
    }
    const run = async (steps: WorkflowNode[], options: { threadId?: string | null; parallel?: boolean; edges?: Edge[] } = {}) => {
      const published = publish(steps, 'Monthly invoices', options)
      const threadId = options.threadId === null ? undefined : options.threadId ?? thread.id
      const { manifest } = await w.flows.start({ profileId: PROFILE, definitionId: published.definitionId, requestId: randomUUID(), input: {}, ...(threadId ? { threadId, projectId: project.id } : {}) }, { source: 'schedule', connectionId: 'c' })
      return manifest
    }
    const cards = (daemon = w.d, threadId = thread.id) => daemon.questions.listShownForThread(threadId)
    const card = async (daemon = w.d) => {
      await waitFor(() => cards(daemon).length > 0, 'the card')
      return cards(daemon)[0]!
    }
    const get = (runId: string, flows = w.flows) => flows.runtime.get(runId, { profileId: PROFILE })
    const ends = (runId: string, state: string, flows = w.flows) => vi.waitFor(async () => expect((await get(runId, flows)).manifest).toMatchObject({ state }), 10_000)
    const rpc = (method: string, params: unknown, daemon = w.d) => dispatchMethod({ mms: { questions: daemon.questions, orchestrator: daemon.orch, threads: daemon.store } } as unknown as HandlerContext, method as never, params)
    const answer = (requestId: string, value: string, daemon = w.d) => rpc('orchestrator.answerQuestions', { requestId, answers: { step: value } }, daemon)
    const dismiss = (requestId: string) => rpc('orchestrator.dismissQuestions', { requestId })
    return { ...w, thread, publish, run, cards, card, get, ends, rpc, answer, dismiss }
  }

  it('asks in plain words, waits on the person, and Allow lets the step run once', async () => {
    const w = world()
    const pending: unknown[] = []
    w.d.questions.on('pending', (event) => pending.push(event))
    const { runId } = await w.run([OPEN])
    const card = await w.card()
    expect(card).toEqual({ requestId: expect.stringMatching(/^wf_/), threadId: w.thread.id, wait: false, questions: [{
      id: 'step', prompt: 'Workflow “Monthly invoices” wants to open invoices.example in the browser (step open-invoices).',
      options: [{ id: 'allow', label: 'Allow' }, { id: 'refuse', label: 'Refuse' }], workflow: 'allow'
    }] })
    expect(w.d.questions.waitsForPerson(w.thread.id)).toBe(true)
    expect(w.runtimes.get(w.thread.id)!.activity).toBe('awaiting_input')
    expect(w.opened).toEqual([])
    // Only a person answers it; an agent is refused and the card stays.
    const agent = { kind: 'agent' as const, threadId: 'other', runId: 'r', permissionMode: 'full' as const }
    expect(w.d.questions.settle(card.requestId, { step: 'allow' }, agent)).toEqual({ ok: false, reason: 'person_only' })
    expect(w.d.questions.dismiss(card.requestId, agent)).toBe(false)
    expect(w.cards()).toHaveLength(1)
    // Two devices at once: one is taken.
    expect([await w.answer(card.requestId, 'allow'), await w.answer(card.requestId, 'refuse')]).toEqual([{ ok: true }, { ok: false }])
    expect(w.cards()).toEqual([])
    await w.ends(runId, 'succeeded')
    expect(w.opened).toEqual(['browser-session'])
    expect(w.runtimes.get(w.thread.id)!.activity).not.toBe('awaiting_input')
    expect(pending).toHaveLength(1)
    expect(w.errors).toEqual([])
  })

  it.each([
    ['Refuse', (w: ReturnType<typeof world>, id: string) => w.answer(id, 'refuse')],
    ['a dismissal', (w: ReturnType<typeof world>, id: string) => w.dismiss(id)]
  ])('%s ends the run without running the step', async (_how, refuse) => {
    const w = world()
    const { runId } = await w.run([OPEN])
    const { requestId } = await w.card()
    expect(await refuse(w, requestId)).toMatchObject({ ok: true })
    await w.ends(runId, 'failed')
    expect((await w.get(runId)).manifest.terminalError).toBe('approval denied')
    expect(w.opened).toEqual([])
    expect(w.cards()).toEqual([])
    expect(w.errors).toEqual([])
  })

  it('the CLI and the card answer one request: the card goes when the CLI allows it, though the step still runs', async () => {
    const w = world()
    let finish!: () => void
    w.held.step = new Promise((resolve) => { finish = resolve })
    const { runId } = await w.run([OPEN])
    const { requestId } = await w.card()
    const approvalId = (await w.get(runId)).pendingApprovalId!
    await w.flows.runtime.approve(runId, { profileId: PROFILE, deferExecution: true }, { approvalId, approved: true, actorId: 'cli' })
    await waitFor(() => w.opened.length === 1, 'the step')
    expect(w.cards()).toEqual([])
    expect(await w.answer(requestId, 'refuse')).toEqual({ ok: false })
    finish()
    await w.ends(runId, 'succeeded')
    // The other way round: once the card allowed it (here from the CLI's chat, which lists it too), the CLI's answer is refused.
    const second = await w.run([APPROVE])
    const card = await w.card()
    const id = (await w.get(second.runId)).pendingApprovalId!
    expect(card.questions[0]!.prompt).toBe('Workflow “Monthly invoices” wants to go on with: Send the invoices (step send).')
    expect(await handleApprovalCommand('/approve', { request: (method, params) => w.rpc(method, params) as never }, w.thread.id)).toBe('Answered: allow')
    await expect(w.flows.runtime.approve(second.runId, { profileId: PROFILE }, { approvalId: id, approved: false, actorId: 'cli' })).rejects.toThrow('already consumed')
    await w.ends(second.runId, 'succeeded')
  })

  it.each<[string, BoundedJsonSchema | undefined, string[], string, string | undefined, unknown]>([
    ['a list of choices', { enum: ['May', 'June'] }, ['May', 'June'], '1', 'July', 'June'],
    ['yes or no', { type: 'boolean' }, ['Yes', 'No'], '1', undefined, false],
    ['a number', { type: 'integer' }, [], '5', 'five', 5],
    ['any text', undefined, [], 'May', ' ', 'May'],
    ['a list', { type: 'array', items: { type: 'string' } }, [], '["May"]', 'May', ['May']]
  ])('a step that asks for %s takes the answer it needs, and keeps the card for one it can\'t use', async (_kind, schema, labels, value, wrong, result) => {
    const w = world()
    const { runId } = await w.run([ask(schema)])
    const { requestId, questions: [question] } = await w.card()
    expect(question).toMatchObject({ prompt: 'Workflow “Monthly invoices” asks (step which): Which month?', workflow: 'ask' })
    expect(question!.options.map((option) => option.label)).toEqual(labels)
    if (wrong !== undefined) {
      await expect(w.answer(requestId, wrong)).rejects.toMatchObject({ code: 'invalid_input', message: expect.not.stringContaining('Ajv') })
      expect(w.cards()).toHaveLength(1)
    }
    expect(await w.answer(requestId, value)).toEqual({ ok: true })
    await w.ends(runId, 'succeeded')
    expect((await w.get(runId)).result).toEqual(result)
    expect(w.cards()).toEqual([])
    expect(w.errors).toEqual([])
  })

  it('closing a question stops the workflow, and a run cancelled elsewhere takes its card with it', async () => {
    const w = world()
    const said = vi.spyOn(w.d.orch, 'recordQuestionResponseMessage')
    const stopped = await w.run([ask()])
    await w.dismiss((await w.card()).requestId)
    await w.ends(stopped.runId, 'cancelled')
    expect(w.cards()).toEqual([])
    // The conversation keeps it as the answer the person gave.
    expect(said).toHaveBeenLastCalledWith(w.thread.id, expect.stringMatching(/A: Stop workflow$/), [expect.objectContaining({ reply: 'Stop workflow' })])
    const { runId } = await w.run([OPEN])
    await w.card()
    await w.flows.runtime.cancel(runId, { profileId: PROFILE })
    expect(w.cards()).toEqual([])
    // A paused run asks nothing; it asks again once it goes on.
    const paused = await w.run([OPEN])
    await w.card()
    await w.flows.runtime.pause(paused.runId, { profileId: PROFILE })
    expect(w.cards()).toEqual([])
    await w.flows.runtime.resume(paused.runId, { profileId: PROFILE, deferExecution: true })
    await w.card()
  })

  it('a person who comes back days later, after a restart, can still allow the step', async () => {
    const w = world()
    const { runId } = await w.run([OPEN])
    const { requestId } = await w.card()
    await w.flows.dispose()
    await w.d.stop()
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3 * 86_400_000 })
    const after = boot(2)
    await after.flows.startRecovery()
    expect((await w.card(after.d)).requestId).toBe(requestId)
    expect(after.runtimes.get(w.thread.id)!.activity).toBe('awaiting_input')
    expect(await w.answer(requestId, 'allow', after.d)).toEqual({ ok: true })
    await w.ends(runId, 'succeeded', after.flows)
    expect(after.opened).toEqual(['browser-session'])
    expect(after.errors).toEqual([])
  })

  it('each step that waits has its own card, and one allowed while another runs goes on by itself', async () => {
    const w = world()
    let finish!: () => void
    w.held.step = new Promise((resolve) => { finish = resolve })
    const { runId } = await w.run([OPEN, { ...OPEN, id: 'open-two' }], { edges: [['start', 'next', 'open-invoices'], ['start', 'next', 'open-two'], ['open-invoices', 'success', 'open-two'], ['open-two', 'success', 'end']] })
    await waitFor(() => w.cards().length === 2, 'both cards')
    const [first, second] = w.cards()
    await w.answer(first!.requestId, 'allow')
    await waitFor(() => w.opened.length === 1, 'the first step')
    expect(w.cards().map((card) => card.requestId)).toEqual([second!.requestId])
    await w.answer(second!.requestId, 'allow')
    expect(w.cards()).toEqual([])
    // Longer than a decision waits for the running step to let go of the run.
    await new Promise((resolve) => setTimeout(resolve, 5_500))
    expect(w.opened).toHaveLength(1)
    expect(w.cards()).toEqual([])
    finish()
    await w.ends(runId, 'succeeded')
    expect(w.opened).toHaveLength(2)
    expect(w.errors).toEqual([])
  })

  it('a question that follows shows once, though a step beside it was allowed while the run was held', async () => {
    const w = world()
    let finish!: () => void
    w.held.step = new Promise((resolve) => { finish = resolve })
    await w.run([OPEN, quick('open-two'), ask()], { edges: [['start', 'next', 'open-invoices'], ['start', 'next', 'open-two'], ['open-invoices', 'success', 'which'], ['open-two', 'success', 'which'], ['which', 'success', 'end']] })
    await waitFor(() => w.cards().length === 2, 'both cards')
    const [first, second] = w.cards()
    await w.answer(first!.requestId, 'allow')
    await waitFor(() => w.opened.length === 1, 'the first step')
    await w.answer(second!.requestId, 'allow')
    const asked: string[] = []
    w.d.questions.on('pending', ({ questions }) => asked.push(questions[0]!.prompt))
    finish()
    await waitFor(() => w.opened.length === 2 && w.cards().length === 1, 'the question')
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(asked).toEqual(['Workflow “Monthly invoices” asks (step which): Which month?'])
    expect(w.cards()).toHaveLength(1)
    expect(w.errors).toEqual([])
  })

  it('an allowed step runs at once, though a step beside it waits for a time', async () => {
    const w = world()
    const { runId } = await w.run([{ id: 'later', type: 'delay', version: 1, config: { durationMs: 3_600_000 } }, OPEN], { edges: [['start', 'next', 'later'], ['start', 'next', 'open-invoices'], ['later', 'success', 'end'], ['open-invoices', 'success', 'end']] })
    await w.answer((await w.card()).requestId, 'allow')
    await w.ends(runId, 'succeeded')
    expect(w.opened).toHaveLength(1)
  })

  it('a run that ends takes back what its other steps still ask', async () => {
    const w = world()
    const { runId } = await w.run([OPEN, APPROVE], { edges: [['start', 'next', 'open-invoices'], ['start', 'next', 'send'], ['open-invoices', 'success', 'end'], ['send', 'approved', 'end'], ['send', 'denied', 'end']] })
    await waitFor(() => w.cards().length === 2, 'both cards')
    await w.answer(w.cards()[0]!.requestId, 'allow')
    await w.ends(runId, 'succeeded')
    expect(w.cards()).toEqual([])
    expect(w.flows.approvals.listOpen(PROFILE, runId)).toEqual([])
  })

  it('the branches of a parallel step each ask, and go on once each is decided', async () => {
    const w = world()
    const { runId } = await w.run([OPEN, { ...OPEN, id: 'open-two' }], { parallel: true })
    await waitFor(() => w.cards().length === 2, 'both cards')
    for (const { requestId } of w.cards()) expect(await w.answer(requestId, 'allow')).toEqual({ ok: true })
    await w.ends(runId, 'succeeded')
    expect(w.opened).toHaveLength(2)
    expect(w.errors).toEqual([])
  })

  it('a workflow another one runs asks for its own steps, in the same thread', async () => {
    const w = world()
    const child = w.publish([APPROVE], 'Send invoices')
    const { runId } = await w.run([{ id: 'child', type: 'subworkflow', version: 1, config: { workflow: { id: child.definitionId, revision: child.head!.revisionId } } }])
    const start = await w.card()
    expect(start.questions[0]!.prompt).toBe('Workflow “Monthly invoices” wants to run another workflow (step child).')
    await w.answer(start.requestId, 'allow')
    const asks = await w.card()
    expect(w.cards().map((card) => card.questions[0]!.prompt)).toEqual(['Workflow “Send invoices” wants to go on with: Send the invoices (step send).'])
    await w.answer(asks.requestId, 'allow')
    await w.ends(runId, 'succeeded')
    expect(w.cards()).toEqual([])
    expect(w.errors).toEqual([])
  })

  // `asked`: each of a loop's two rounds asks. The last three rows hold a step two deep.
  it.each<{ holders: Array<keyof typeof HOLDERS>; waits: 'workflow' | 'approval' | 'question'; asked: number }>([
    { holders: ['parallel'], waits: 'workflow', asked: 2 },
    { holders: ['for-each'], waits: 'workflow', asked: 4 },
    { holders: ['bounded-repeat'], waits: 'workflow', asked: 4 },
    { holders: ['try-catch'], waits: 'workflow', asked: 2 },
    { holders: ['finally'], waits: 'workflow', asked: 2 },
    { holders: ['try-catch', 'for-each'], waits: 'workflow', asked: 4 },
    { holders: ['try-catch', 'for-each'], waits: 'approval', asked: 2 },
    { holders: ['try-catch', 'for-each'], waits: 'question', asked: 2 }
  ])('goes on to its end after a $waits inside $holders waited', async ({ holders, waits, asked }) => {
    const w = world()
    const child = w.publish([APPROVE], 'Send invoices')
    let step: WorkflowNode = waits === 'approval' ? APPROVE : waits === 'question' ? ask()
      : { id: 'child', type: 'subworkflow', version: 1, config: { workflow: { id: child.definitionId, revision: child.head!.revisionId } } }
    let port = 'success'
    for (const type of [...holders].reverse()) {
      const [next, config] = HOLDERS[type]
      step = { id: `in-${type}`, type, version: 1, config: config(body(step, port)) }
      port = next
    }
    const { runId } = await w.run([step], { edges: [['start', 'next', step.id], [step.id, port, 'end']] })
    const seen = new Set<string>()
    for (let count = 1; count <= asked; count += 1) {
      await waitFor(() => w.cards().some((card) => !seen.has(card.requestId)), `request ${count}`)
      const card = w.cards().find((card) => !seen.has(card.requestId))!
      seen.add(card.requestId)
      await w.answer(card.requestId, waits === 'question' ? 'June' : 'allow')
    }
    await w.ends(runId, 'succeeded')
    expect(w.cards()).toEqual([])
    expect(w.errors).toEqual([])
  })

  it('a loop keeps the answers of its earlier rounds', async () => {
    const w = world()
    const loop: WorkflowNode = { id: 'months', type: 'for-each', version: 1, config: HOLDERS['for-each'][1](body(ask())) }
    const { runId } = await w.run([loop], { edges: [['start', 'next', 'months'], ['months', 'completed', 'end']] })
    const first = await w.card()
    await w.answer(first.requestId, 'one')
    await waitFor(() => w.cards().some((card) => card.requestId !== first.requestId), 'the second round')
    await w.answer(w.cards()[0]!.requestId, 'two')
    await w.ends(runId, 'succeeded')
    expect((await w.get(runId)).outputs.months).toEqual({ results: ['one', 'two'] })
  })

  it('a try that failed goes on after its catch waited', async () => {
    const w = world()
    const { runId } = await w.run([{ id: 'try', type: 'try-catch', version: 1, config: { try: FAILS, catch: body(ask()) } } as unknown as WorkflowNode], { edges: [['start', 'next', 'try'], ['try', 'success', 'end']] })
    await w.answer((await w.card()).requestId, 'June')
    await w.ends(runId, 'succeeded')
    expect((await w.get(runId)).outputs.try).toEqual('June')
  })

  it('a branch that failed still fails its parallel step after another branch waited', async () => {
    const w = world()
    const both = { id: 'both', type: 'parallel', version: 1, config: { branches: [{ id: 'one', subgraph: FAILS }, { id: 'two', subgraph: body(ask()) }] } } as unknown as WorkflowNode
    const { runId } = await w.run([both], { edges: [['start', 'next', 'both'], ['both', 'success', 'end']] })
    await w.answer((await w.card()).requestId, 'June')
    await w.ends(runId, 'failed')
  })

  it('a workflow another one runs goes on after each Allow, though a step of the other holds that one', async () => {
    const w = world()
    let finish!: () => void
    w.held.step = new Promise((resolve) => { finish = resolve })
    const child = w.publish([quick('one'), quick('two')], 'Send invoices')
    const { runId } = await w.run([{ id: 'child', type: 'subworkflow', version: 1, config: { workflow: { id: child.definitionId, revision: child.head!.revisionId } } }, OPEN], { edges: [['start', 'next', 'child'], ['start', 'next', 'open-invoices'], ['child', 'success', 'end'], ['open-invoices', 'success', 'end']] })
    await waitFor(() => w.cards().length === 2, 'both cards')
    for (const { requestId } of w.cards()) await w.answer(requestId, 'allow')
    for (const step of ['one', 'two']) {
      await waitFor(() => w.cards().some((card) => card.questions[0]!.prompt.includes(`(step ${step})`)), `the card of ${step}`)
      await w.answer(w.cards()[0]!.requestId, 'allow')
    }
    const childRun = (await w.flows.runtime.list({ profileId: PROFILE })).find((run) => run.parentRunId === runId)!
    await w.ends(childRun.runId, 'succeeded')
    finish()
    await w.ends(runId, 'succeeded')
    expect(w.errors).toEqual([])
  })

  it('a workflow that goes on to a question leaves one it runs at its long step', async () => {
    const w = world()
    let finish!: () => void
    const child = w.publish([OPEN], 'Send invoices')
    const { runId } = await w.run([{ id: 'child', type: 'subworkflow', version: 1, config: { workflow: { id: child.definitionId, revision: child.head!.revisionId } } }, quick('open-two'), ask()], { edges: [['start', 'next', 'child'], ['start', 'next', 'open-two'], ['open-two', 'success', 'which'], ['child', 'success', 'end'], ['which', 'success', 'end']] })
    await waitFor(() => w.cards().length === 2, 'both cards')
    const by = (text: string) => w.cards().find((card) => card.questions[0]!.prompt.includes(text))!
    await w.answer(by('(step child)').requestId, 'allow')
    await waitFor(() => Boolean(by('(step open-invoices)')), 'the card of the other workflow')
    w.held.step = new Promise((resolve) => { finish = resolve })
    await w.answer(by('(step open-invoices)').requestId, 'allow')
    await waitFor(() => w.opened.length === 1, 'the long step')
    await w.answer(by('(step open-two)').requestId, 'allow')
    // Longer than a run waits for another to let go.
    await new Promise((resolve) => setTimeout(resolve, 6_000))
    expect((await w.get(runId)).manifest.state).toBe('waiting-input')
    expect(by('Which month?')).toBeDefined()
    finish()
    await w.ends(runId, 'succeeded')
    expect(w.opened).toHaveLength(2)
    expect(w.errors).toEqual([])
  })

  it('a run started with no thread of its own asks in the thread made for it', async () => {
    const w = world()
    const { threadId } = await w.run([OPEN], { threadId: null })
    await waitFor(() => w.cards(w.d, threadId).length === 1, 'the card')
    expect(w.d.store.getThread(threadId)?.name).toBe('Workflow: Monthly invoices')
    expect(w.d.questions.listAllPending().map((entry) => entry.threadId)).toEqual([threadId])
  })

  it('a later turn of the thread shows as the work it is, and the card stays', async () => {
    const w = world()
    await w.run([OPEN])
    await w.card()
    let endTurn!: () => void
    w.held.turn = new Promise((resolve) => { endTurn = resolve })
    await w.d.orch.send('something else', false, { threadId: w.thread.id, clientRequestId: 'send-1', awaitMode: 'ack' })
    await waitFor(() => w.adapter.turns.length === 1, 'the turn')
    expect(w.runtimes.get(w.thread.id)!.activity).toBe('processing')
    endTurn()
    await waitFor(() => w.runtimes.get(w.thread.id)!.activity === 'awaiting_input', 'the wait to show again')
    expect(w.cards()).toHaveLength(1)
  })
})
