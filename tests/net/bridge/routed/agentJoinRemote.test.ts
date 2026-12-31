/**
 * Work an agent here sends a thread on another computer that is writing a reply (docs/run-engine/SPEC.md §15.1): it goes
 * into that reply, by that computer's own checks, as between two threads of one computer
 * (`tests/run/agentJoinRunning.test.ts`). Two real daemons linked by Bridge; the caller's agent calls `thread_send`
 * through the app-tool registry, and the owner's turns read what is offered them until the test releases them.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdapterHost, TurnControl, TurnInput, TurnResult, TurnSink } from '../../../../src/mms/harness/adapter'
import type { PlannedSettleNotice } from '../../../../src/mms/orchestrator/settleNotices'
import type { AppToolHost } from '../../../../src/mms/run/mcp/appTools'
import { testHarness } from '../../../../src/mms/run/testkit/harness'
import { ROUTED_AGENT_JOIN_KEY, ROUTED_AGENT_JOIN_SINCE } from '../../../../src/shared/bridge/routed'
import { startersOf } from '../../../../src/shared/access'
import type { PermissionMode } from '../../../../src/shared/permissionMode'
import { qualifyId } from '../../../../src/shared/threadRef'
import { dispatchMethod } from '../../../../src/mms/protocol/handlers'
import { allow, modesOf } from '../../../access/modes'
import { appToolRegistry, appTurn } from '../../../run/appToolsFixture'
import { pauseChainsAt, TEST_CHAIN_PAUSE } from '../../../run/chainFixture'
import { PI, piAdapter, ScriptedAdapter, waitFor } from '../../../run/phase6Fixture'
import { cleanupAll, cleanups, linked } from './routerFixture'

type Loose = Record<string, any>
/** A window of the owner's own. */
const localConnection = { id: 'owner-window', clientType: 'gui', isGui: true, isAlive: () => true }
let t: Awaited<ReturnType<typeof linked>>
let repo: string
let owner: ReadingAdapter
let seq = 0
let delivered: Array<{ threadId: string; text: string }> = []

/** The owner's provider: a turn whose prompt is `held…` reads what is offered it while it runs, until released. */
class ReadingAdapter extends ScriptedAdapter {
  readonly prompts: Array<{ runId: string; prompt: string }> = []
  readonly read: Array<{ runId: string; text: string }> = []
  private readonly releases: Array<() => void> = []

  release(): void {
    for (const done of this.releases.splice(0)) done()
  }

  override async startTurn(input: TurnInput, sink: TurnSink, ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    this.prompts.push({ runId: input.runId, prompt: input.prompt })
    const unregister = ctl.delivery.register({
      offer: (batch) => {
        this.read.push({ runId: input.runId, text: batch.text })
        ctl.delivery.consumed(batch.token)
      }
    })
    if (input.prompt.startsWith('held')) await new Promise<void>((resolve) => this.releases.push(resolve))
    unregister()
    return super.startTurn(input, sink, ctl, host)
  }
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim()
const folder = (): string => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'remote-join-')))
  cleanups.push(() => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  return path
}
const callerOrch = (): Loose => t.caller.orchestrator as unknown as Loose

beforeAll(async () => {
  t = await linked({ startDaemons: true })
  const path = folder()
  git(path, 'init', '-q')
  git(path, 'commit', '-q', '--allow-empty', '-m', 'root')
  const remote = `https://example.com/acme/${Math.random().toString(36).slice(2)}.git`
  git(path, 'remote', 'add', 'origin', remote)
  repo = path
  const copy = folder()
  git(copy, 'clone', '-q', path, '.')
  git(copy, 'remote', 'set-url', 'origin', remote)
  t.owner.projects.openProject(copy)
  t.owner.settings.set({ provider: PI })
}, 120_000)
afterAll(async () => {
  owner?.release()
  await cleanupAll()
})
beforeEach(() => {
  const pi = piAdapter(() => 'answer')
  owner = new ReadingAdapter(pi.driver, pi.capabilities, () => 'Built with it.')
  t.owner.orchestrator.setHarness(testHarness({ adapters: [owner], profileHome: t.owner.getProfileHomeDir() }))
  delivered = []
  vi.spyOn(callerOrch(), 'executeTurn').mockResolvedValue({ message: '', actions: [] })
  const queue = callerOrch().queueSettleNotice.bind(t.caller.orchestrator)
  vi.spyOn(callerOrch(), 'queueSettleNotice').mockImplementation(((threadId: string, notice: PlannedSettleNotice, held: boolean) => {
    delivered.push({ threadId, text: notice.text })
    return queue(threadId, notice, held)
  }) as never)
})
afterEach(() => {
  owner.release()
  vi.restoreAllMocks()
})

/** An agent here in `mode`, and a thread it launched there in which a reply runs in `reply`, started from here or by the person there. */
async function working({ mode = 'accept_edits', reply = 'accept_edits', startedThere = false }: { mode?: PermissionMode; reply?: PermissionMode; startedThere?: boolean } = {}) {
  const project = t.caller.projects.openProject(repo)
  const thread = t.caller.threads.createThread(`Launcher ${++seq}`, project.id, project.path, { permissionMode: mode } as never)
  const run = await t.caller.runEngine.dispatch({ kind: 'send', starter: 'local', threadId: thread.id, clientRequestId: `join-launcher-${seq}`, source: 'gui' })
  if (run.status !== 'accepted') throw new Error('launcher run not accepted')
  t.caller.runEngine.markStarting(run.runId)
  t.caller.runEngine.markRunning(run.runId)
  const real = t.caller.orchestrator.runPermissionMode.bind(t.caller.orchestrator)
  vi.spyOn(t.caller.orchestrator, 'runPermissionMode').mockImplementation((id) => (id === run.runId ? mode : real(id)))
  const { registry, turns, request } = appToolRegistry(t.caller.runEngine, callerOrch().mcpToolHost() as AppToolHost)
  turns.register(appTurn({ threadId: thread.id, runId: run.runId }))
  const tool = async (name: string, args: Record<string, unknown>): Promise<Loose> => {
    const out = await registry.call(name, args, request({ threadId: thread.id, runId: run.runId }))
    if (out.isError) throw new Error(out.text)
    return JSON.parse(out.text) as Loose
  }
  await tool('thread_create', { kind: 'thread', computer: t.node, title: `Worker ${seq}`, clientRequestId: `join-launch-${seq}` })
  const far = t.caller.runEngine.remoteLaunches.listForLauncher(thread.id).at(-1)!.remoteThreadId!
  // The reply there, in the thread's mode.
  t.owner.threads.updateThreadMeta(far, { permissionMode: reply })
  const sent = await t.owner.orchestrator.send(`held ${seq}`, false, { threadId: far, starter: startedThere ? 'local' : t.callerNode, clientRequestId: `join-reply-${seq}`, awaitMode: 'ack' })
  await waitFor(() => owner.prompts.some((turn) => turn.runId === sent.runId) && Boolean(t.owner.runEngine.bindingForRun(sent.runId!)), 'the reply there')
  const calls = t.watchCalls()
  return {
    thread, far, tool, reply: sent.runId!, actor: { threadId: thread.id, runId: run.runId },
    send: (args: Loose) => tool('thread_send', { threadId: qualifyId(t.node, far), ...args }),
    /** The parameters of each message that computer was sent. */
    sends: () => calls.mock.calls.filter(([, method]) => method === 'orchestrator.send').map((call) => call[2] as Loose),
    notices: () => delivered.filter((entry) => entry.threadId === thread.id)
  }
}

/** What still waits there goes, so nothing of this test runs in the next one's turns. */
const emptyQueue = (threadId: string): void => {
  for (const item of t.owner.orchestrator.listQueue(threadId)) t.owner.orchestrator.removeQueuedItem(threadId, item.id)
}

/** The message ran there as the next turn, in `mode`, and never went into the reply. */
async function ranNext(w: Awaited<ReturnType<typeof working>>, sent: Loose, mode: PermissionMode) {
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(owner.read).toEqual([])
  owner.release()
  await waitFor(() => t.owner.runEngine.getRun(sent.runId)?.status === 'completed', 'the message\'s own turn')
  expect(owner.read).toEqual([])
  expect(owner.prompts.map((turn) => turn.runId)).toEqual([w.reply, sent.runId])
  expect(t.owner.runEngine.bindingForRun(sent.runId)!.policy.permissionMode).toBe(mode)
}

describe('work an agent sends a thread that is writing a reply on another computer', () => {
  it('joins the reply there once, labelled as the agent\'s, and notify tells of that reply once', async () => {
    const w = await working()
    const args = { content: 'also check the tests', notify: true, clientRequestId: `join-${seq}` }
    const sent = await w.send(args)
    expect(sent).toMatchObject({ delivery: 'presented', queued: false, joinedRunId: w.reply })
    expect(sent).not.toHaveProperty('notJoined')
    expect(w.sends()[0]).toMatchObject({ [ROUTED_AGENT_JOIN_KEY]: true })
    await waitFor(() => owner.read.length === 1, 'the message in the reply')
    expect(owner.read[0]).toEqual({ runId: w.reply, text: expect.stringMatching(/^\[Message from an agent in thread "Launcher[\s\S]*also check the tests/) })
    expect(await w.send(args)).toMatchObject({ runId: sent.runId, joinedRunId: w.reply })
    expect(w.notices()).toEqual([])
    owner.release()
    await waitFor(() => w.notices().length === 1, 'the notice')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(w.notices()).toHaveLength(1)
    expect(w.notices()[0]!.text).toContain('Built with it.')
    expect(owner.read).toHaveLength(1)
    expect(owner.prompts).toHaveLength(1)
  }, 60_000)

  it('gives no work to a thread there in a looser mode: that computer refuses the message, the note and the queued one', async () => {
    const w = await working({ mode: 'ask', reply: 'accept_edits' })
    for (const args of [{ content: 'do more' }, { content: 'do more', queue: true }, { content: 'use v2', intent: 'note', runId: w.reply }])
      await expect(w.send(args)).rejects.toThrow('That thread may do more than this one.')
    expect(t.owner.runEngine.queue.list(w.far)).toEqual([])
    expect(t.owner.runEngine.listRuns(w.far).map((run) => run.runId)).toEqual([w.reply])
    owner.release()
  }, 60_000)

  it('joins a reply started there too, which came from both computers from then on', async () => {
    const w = await working({ startedThere: true })
    expect(t.owner.runEngine.store.starterOf(w.reply)).toBe('local')
    expect(await w.send({ content: 'do more' })).toMatchObject({ delivery: 'presented', joinedRunId: w.reply })
    expect(startersOf(t.owner.runEngine.store.starterOf(w.reply)).sort()).toEqual(['local', t.callerNode].sort())
    owner.release()
  }, 60_000)

  it('never joins a reply nobody can say the devices of: work runs as a turn of its own, a note is refused', async () => {
    const w = await working()
    t.owner.runEngine.store.db.statement("UPDATE runs SET starter = 'unknown' WHERE run_id = ?").run(w.reply)
    const sent = await w.send({ content: 'do more' })
    expect(sent).toMatchObject({ delivery: 'queued', notJoined: 'other_starter' })
    await expect(w.send({ content: 'use v2', intent: 'note', runId: w.reply })).rejects.toThrow()
    await ranNext(w, sent, 'accept_edits')
  }, 60_000)

  it('a computer from before this is sent the message as always, and it waits there', async () => {
    const w = await working()
    const client = t.client()
    const versions = client.versions.bind(client)
    vi.spyOn(client, 'versions').mockImplementation(async (node, session) => ({ ...(await versions(node, session)), 'orchestrator.send': ROUTED_AGENT_JOIN_SINCE - 1 }))
    const sent = await w.send({ content: 'do more' })
    expect(sent).toMatchObject({ delivery: 'queued', notJoined: 'computer_outdated' })
    expect(w.sends()).toHaveLength(1)
    expect(w.sends()[0]).not.toHaveProperty(ROUTED_AGENT_JOIN_KEY)
    await ranNext(w, sent, 'accept_edits')
  }, 60_000)

  it('a repeat gives the same reason once that computer was updated', async () => {
    const w = await working()
    const client = t.client()
    const versions = client.versions.bind(client)
    const older = vi.spyOn(client, 'versions').mockImplementation(async (node, session) => ({ ...(await versions(node, session)), 'orchestrator.send': ROUTED_AGENT_JOIN_SINCE - 1 }))
    const args = { content: 'do more', clientRequestId: `updated-${seq}` }
    const sent = await w.send(args)
    older.mockRestore()
    expect(await w.send(args)).toMatchObject({ runId: sent.runId, delivery: 'queued', notJoined: 'computer_outdated' })
    expect(w.sends()[1]).toMatchObject({ [ROUTED_AGENT_JOIN_KEY]: true })
    await ranNext(w, sent, 'accept_edits')
  }, 60_000)

  describe('a note to it', () => {
    const steer = (w: Awaited<ReturnType<typeof working>>, runId?: string) => {
      const host = callerOrch().mcpToolHost() as AppToolHost
      const reach = host.remoteThreads!.reach({ threadId: w.thread.id, runId: w.actor.runId }, qualifyId(t.node, w.far)) as Loose
      expect(reach).toMatchObject({ ok: true })
      return host.remoteThreads!.steer(reach as never, runId, 'use v2', { clientRequestId: `note-${seq}`, actor: w.actor })
    }

    it('that names no run goes into the one that is active there', async () => {
      const w = await working()
      expect(await steer(w)).toEqual({ status: 'accepted', runId: w.reply })
      await waitFor(() => owner.read.length === 1, 'the note in the reply')
      expect(owner.read[0]).toMatchObject({ runId: w.reply, text: expect.stringContaining('use v2') })
    }, 60_000)

    it('is refused once the reply has finished its answer: it never becomes new work', async () => {
      const w = await working()
      vi.spyOn(t.owner.orchestrator as unknown as Loose, 'turnInputClosed').mockReturnValue(true)
      await expect(w.send({ content: 'use v2', intent: 'note', runId: w.reply })).rejects.toThrow('already finished its answer')
      owner.release()
      await waitFor(() => t.owner.runEngine.getRun(w.reply)?.status === 'completed', 'the reply')
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(owner.read).toEqual([])
      expect(owner.prompts).toHaveLength(1)
    }, 60_000)
  })

  it('held there at the pause limit: once Continue puts it into the reply, a repeat says so', async () => {
    const w = await working()
    pauseChainsAt(t.owner.runEngine)
    cleanups.push(() => pauseChainsAt(t.owner.runEngine, 0))
    const store = t.caller.runEngine.store
    const real = store.getRun.bind(store)
    vi.spyOn(store, 'getRun').mockImplementation((runId) => {
      const run = real(runId)
      return run && runId === w.actor.runId ? { ...run, outcome: { ...run.outcome, agentHops: TEST_CHAIN_PAUSE } } : run
    })
    const args = { content: 'use v2', clientRequestId: `held-${seq}` }
    expect(await w.send(args)).toMatchObject({ status: 'held' })
    const card = t.owner.orchestrator.getTurnState(w.far).chainHold!
    expect(await t.owner.orchestrator.answerChainHold(w.far, card.chainId, 'continue', { holdId: card.holdId })).toMatchObject({ sent: 1 })
    expect(await w.send(args)).toMatchObject({ delivery: 'presented', joinedRunId: w.reply })
  }, 60_000)

  it('queue: true waits there for a turn of its own', async () => {
    const w = await working()
    const sent = await w.send({ content: 'separate work', queue: true })
    expect(sent).toMatchObject({ delivery: 'queued' })
    expect(sent).not.toHaveProperty('notJoined')
    expect(w.sends()[0]).not.toHaveProperty(ROUTED_AGENT_JOIN_KEY)
    await ranNext(w, sent, 'accept_edits')
  }, 60_000)

  it('what a webhook started waits there for a turn of its own', async () => {
    const w = await working()
    vi.spyOn(callerOrch(), 'webhookRooted').mockReturnValue(true)
    const sent = await w.send({ content: 'do more' })
    expect(w.sends()[0]).toMatchObject({ agent: { webhookRooted: true } })
    expect(sent).toMatchObject({ delivery: 'queued', notJoined: 'started_by_webhook' })
    await ranNext(w, sent, 'accept_edits')
  }, 60_000)

  it('while the thread there waits on a question, a message waits behind it and a note is refused: neither settles it', async () => {
    const w = await working()
    vi.spyOn(t.owner.orchestrator as unknown as Loose, 'awaitsAnswer').mockImplementation(((id: string) => id === w.far) as never)
    await expect(w.send({ content: 'use v2', intent: 'note', runId: w.reply })).rejects.toThrow('questions_pending')
    const sent = await w.send({ content: 'do more' })
    expect(sent).toMatchObject({ delivery: 'queued', notJoined: 'questions_pending' })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(owner.read).toEqual([])
    emptyQueue(w.far)
  }, 60_000)

  it.each<[string, boolean, string[]]>([
    ['goes before what the person there queued, and queue: true waits at the back', false, ['agent one', 'agent two', 'person one', 'agent last', 'person two']],
    ['on a computer from before this waits at the back, as always', true, ['person one', 'agent last', 'person two', 'agent one', 'agent two']]
  ])('one that cannot join %s', async (_what, older, order) => {
    const w = await working()
    if (older) {
      const client = t.client()
      const versions = client.versions.bind(client)
      vi.spyOn(client, 'versions').mockImplementation(async (node, session) => ({ ...(await versions(node, session)), 'orchestrator.send': ROUTED_AGENT_JOIN_SINCE - 1 }))
    }
    vi.spyOn(t.owner.orchestrator as unknown as Loose, 'awaitsAnswer').mockImplementation(((id: string) => id === w.far) as never)
    const person = (content: string) => t.owner.orchestrator.send(content, false, { threadId: w.far, clientRequestId: `${content} ${seq}`, forceQueue: true, awaitMode: 'ack' })
    await person('person one')
    await w.send({ content: 'agent last', queue: true })
    await person('person two')
    const sent = await w.send({ content: 'agent one' })
    expect(sent.note.includes('first in the thread\'s queue')).toBe(!older)
    await w.send({ content: 'agent two' })
    expect(t.owner.orchestrator.listQueue(w.far).map((item) => /(agent|person) (one|two|last)/.exec(item.content)![0])).toEqual(order)
    emptyQueue(w.far)
  }, 60_000)
})

describe('who sent the messages of a thread on another computer (`threads.senders`)', () => {
  it('names the device each came from, for a message that joined a reply too', async () => {
    const far = t.owner.threads.createThread('Two devices').id
    const asked = { threadId: t.qualified(far) }
    const here = async () => ((await t.dispatch('threads.senders', asked)) as Loose).senders
    const there = async () =>
      ((await dispatchMethod({ mms: t.owner, connection: localConnection, globalSequence: () => 0 } as never, 'threads.senders', { threadId: far })) as Loose).senders
    const idOf = (content: string): string => t.owner.orchestrator.getOrCreateSession(far).messages.find((message) => message.content === content)!.id

    const first = (await t.owner.orchestrator.send(`held ${++seq} there`, false, { threadId: far, source: 'gui', starter: 'local', localSender: true, clientRequestId: `senders-${seq}`, awaitMode: 'ack' })).runId!
    await waitFor(() => owner.prompts.length === 1 && Boolean(t.owner.runEngine.bindingForRun(first)), 'the reply there')
    await t.dispatch('orchestrator.steer', { ...asked, text: 'joined from here', clientRequestId: `senders-steer-${seq}` })
    t.owner.orchestrator.steerThreadOrEnqueue(far, 'joined there', { source: 'gui', starter: 'local', localSender: true })
    await waitFor(() => owner.read.length === 2, 'both messages in the reply')
    // One that waits says it as well, also once somebody there edited it.
    await t.dispatch('orchestrator.send', { ...asked, content: 'waits', forceQueue: true, clientRequestId: `senders-wait-${seq}` })
    const waits = t.owner.orchestrator.listQueue(far)[0]!.id
    expect((await there())[waits]).toEqual({ device: 'caller computer' })
    expect((await here())[waits]).toBeUndefined()
    t.owner.orchestrator.editQueuedItem(far, waits, { content: 'edited there' }, { source: 'gui', starter: 'local', localSender: true })
    expect((await there())[waits]).toEqual({ device: 'caller computer' })
    emptyQueue(far)
    owner.release()
    await waitFor(() => t.owner.runEngine.getRun(first)?.status === 'completed', 'the end of the reply')
    const second = ((await t.dispatch('orchestrator.send', { ...asked, content: 'sent from here', clientRequestId: `senders-send-${seq}` })) as Loose).runId as string
    await waitFor(() => t.owner.runEngine.getRun(second)?.status === 'completed', 'the turn sent from here')

    const mine = idOf('joined from here')
    const said = await there()
    expect(said).toMatchObject({ [mine]: { device: 'caller computer' }, [second]: { device: 'caller computer' } })
    for (const id of [first, idOf('joined there')]) expect(said).not.toHaveProperty([id])
    expect(await here()).toEqual({})
    try {
      t.may('read')
      expect(await t.refused(here())).toMatchObject({ code: 'computer_forbidden', details: { reason: 'read_only', node: t.node } })
    } finally {
      allow(modesOf(t.owner), t.callerNode, 'full')
    }
  }, 60_000)
})
