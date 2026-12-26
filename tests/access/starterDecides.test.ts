/**
 * Whoever started a piece of work decides what it may do (docs/plans/access-by-person.md, "Who started it"), over real
 * profile services paired on the fake network: Sam's laptop and the owner's phone reach the PC with Full, and the PC
 * reaches the owner's Mac.
 *
 * Inputs: who started it (Sam, the phone, a person at the PC), how a turn of theirs begins (a message, a subagent, a
 * goal, a schedule, a note, a wake-up, a wait for its turn over a restart), what its agent asks of the Mac (every way
 * out an agent has), and what each has going when Sam is Off.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import type { BotStore } from '../../src/mms/bots/store/BotStore'
import type { AppToolHost } from '../../src/mms/run/mcp/appTools'
import { postNote } from '../../src/mms/run/mcp/appTools/threadNotes'
import { testHarness } from '../../src/mms/run/testkit/harness'
import { endsOf } from '../../src/mms/access/revokePerson'
import type { Starter } from '../../src/shared/accessByPerson'
import type { NodeId } from '../../src/shared/net'
import { PROJECT_SHELL_AGENT_ID } from '../../src/shared/types'
import { qualifyId } from '../../src/shared/threadRef'
import { Fabric, type Computer } from '../netEngine/checks/harness'
import { appToolRegistry, appTurn, refusalOf } from '../run/appToolsFixture'
import { PI } from '../run/phase6Fixture'
import { ScriptedPi } from '../run/subagentWorld'
import { give, letGo, own, peopleOf } from './people'

type Asked = Record<string, string>
/** The end of the refusal, with the way on. */
const REFUSED = 'Refused: '
const NOTHING = { turns: 0, messages: 0, goals: 0, schedules: 0, terminals: 0 }
const STAYS = 'Start this from a thread on laptop computer.'

describe('the starter decides', () => {
  const fabric = new Fabric()
  let pc: Computer, mac: Computer, laptop: Computer, handset: Computer
  /** What each is called: on the PC, and the PC and the Mac by those that reach them. */
  let sam: NodeId, phone: NodeId, pcOnLaptop: NodeId, pcOnHandset: NodeId, macOnPc: NodeId, pcOnMac: NodeId
  let macThread: string, macRun: string
  /** What each turn's agent was told when it tried every way to the Mac, by its thread; and the turns kept open, by run. */
  const asked = new Map<string, Asked>()
  const held = new Map<string, () => void>()
  const goals: string[] = []
  /** The PC's first daemon is gone. */
  let stopped = false
  let calls = 0

  /** Every way an agent has to another computer, tried in its live turn. */
  async function tryEveryWay(mms: MousseMainService, threadId: string, runId: string): Promise<Asked> {
    const host = (mms.orchestrator as unknown as { mcpToolHost(): AppToolHost }).mcpToolHost()
    const { registry, turns, request } = appToolRegistry(mms.runEngine, host)
    turns.register(appTurn({ threadId, runId }))
    const far = qualifyId(macOnPc, macThread)
    const ways: Record<string, [tool: string, args: Record<string, unknown>]> = {
      list: ['thread_list', { computer: macOnPc }],
      read: ['thread_read', { threadId: far, view: 'messages' }],
      send: ['thread_send', { threadId: far, content: 'Do this.', clientRequestId: `send-${++calls}` }],
      stop: ['thread_stop', { threadId: far, runId: macRun, clientRequestId: `stop-${calls}` }],
      thread: ['thread_create', { kind: 'thread', computer: macOnPc, title: `Thread ${calls}`, message: 'Wait.', clientRequestId: `thread-${calls}` }],
      subagent: ['thread_create', { kind: 'subagent', computer: macOnPc, title: `Helper ${calls}`, message: 'Go.', workspace: 'shared', clientRequestId: `sub-${calls}` }]
    }
    const told: Asked = {}
    for (const [way, [tool, args]] of Object.entries(ways)) {
      const out = await registry.call(tool, args, request({ threadId, runId }))
      const refusal = refusalOf(out)
      told[way] = refusal ? `${REFUSED}${refusal.message}` : out.text
    }
    return told
  }

  /** The PC's agent: it hands work on when told to, waits when told to, and else tries every way to the Mac. */
  const harnessOf = (mms: () => MousseMainService) => testHarness({
    adapters: [new ScriptedPi(async ({ prompt, threadId, runId }, delegation) => {
      if (prompt.includes('Wait.')) return new Promise<string>((resolve) => held.set(runId, () => resolve('Done.')))
      if (prompt.includes('Hand it on.')) {
        await delegation!.delegateTask({ prompt: 'Go.', title: 'Helper', workspace: 'shared', role: 'research' } as never, { toolCallId: 'hand-on' })
        return 'Handed on.'
      }
      if (!asked.has(threadId)) asked.set(threadId, await tryEveryWay(mms(), threadId, runId))
      return 'Tried.'
    })],
    profileHome: mms().getProfileHomeDir()
  })

  beforeAll(async () => {
    ;[pc, mac, laptop, handset] = [await fabric.computer('pc'), await fabric.computer('mac'), await fabric.computer('laptop'), await fabric.computer('handset')]
    ;({ callerOnOwner: sam, ownerOnCaller: pcOnLaptop } = await fabric.pair(pc, laptop))
    ;({ callerOnOwner: phone, ownerOnCaller: pcOnHandset } = await fabric.pair(pc, handset))
    ;({ callerOnOwner: pcOnMac, ownerOnCaller: macOnPc } = await fabric.pair(mac, pc))
    await fabric.connect(laptop, pcOnLaptop)
    await fabric.connect(handset, pcOnHandset)
    await fabric.connect(pc, macOnPc)
    give(pc, sam, 'full')
    own(pc, phone)
    own(mac, pcOnMac)
    await Promise.all([letGo(pc, sam), letGo(pc, phone), letGo(mac, pcOnMac)])
    await pc.mms.start()
    pc.mms.settings.set({ provider: PI })
    pc.mms.orchestrator.setHarness(harnessOf(() => pc.mms))
    await mac.mms.start()
    mac.mms.settings.set({ provider: PI })
    mac.mms.orchestrator.setHarness(testHarness({ adapters: [new ScriptedPi(async ({ prompt, runId }) => (prompt.includes('Wait.') ? new Promise<string>((resolve) => held.set(`mac:${runId}`, () => resolve('Done.'))) : 'Done.'))], profileHome: mac.mms.getProfileHomeDir() }))
    macThread = mac.mms.threads.createThread('On the Mac').id
    macRun = (await mac.mms.orchestrator.send('Wait.', false, { threadId: macThread, source: 'gui', starter: 'local', awaitMode: 'ack' })).runId!
  }, 180_000)
  afterAll(async () => {
    for (const end of held.values()) end()
    await fabric.close()
  }, 60_000)

  // Every turn ends before the next test: only a few run at once.
  afterEach(async () => {
    if (stopped) return
    for (const threadId of goals.splice(0)) pc.mms.orchestrator.goals.stopped(threadId)
    await vi.waitFor(() => {
      for (const [runId, end] of held) if (runId !== `mac:${macRun}`) end()
      expect(pc.mms.runEngine.store.listNonTerminalRuns().filter((run) => run.status === 'running')).toEqual([])
    }, { timeout: 15_000 })
  }, 20_000)

  const thread = (name: string) => {
    const { id } = pc.mms.threads.createThread(name)
    pc.mms.threads.updateThreadMeta(id, { permissionMode: 'full' })
    return id
  }
  const send = (threadId: string, content: string, starter: Starter) =>
    pc.mms.orchestrator.send(content, false, { threadId, source: 'gui', starter, awaitMode: 'ack' })
  const status = (runId: string) => pc.mms.runEngine.getRun(runId)!.status
  /** A turn of `starter`'s that stays open, and lets go. */
  const open = async (threadId: string, starter: Starter) => {
    const { runId } = await send(threadId, 'Wait.', starter)
    await vi.waitFor(() => expect(held.has(runId!)).toBe(true), { timeout: 15_000 })
    return runId!
  }
  const note = (threadId: string, starter: Starter) =>
    postNote(pc.mms.runEngine, `note-${++calls}`, { kind: 'agent_note', senderThreadId: 'sender', senderRunId: 'run', senderTitle: null, senderAccess: 'agent', from: 'sibling', text: 'Look.', attention: 'needed' } as never, threadId, starter)
  /** A bot with a reminder of Sam's and one of the owner's, due in an hour, and what became of each. */
  const reminders = async (name: string) => {
    const bots = pc.mms.personalBots!
    const { bot } = await bots.service.create({ look: { colour: 'teal', accessory: 'cap' }, name, description: 'Helps.', clientRequestId: `make-${name}` })
    const { store } = bots as unknown as { store: BotStore }
    const ids = ([sam, 'local'] as const).map((starter) => {
      const id = `rem_${randomUUID()}`
      store.insertReminder({ id, botId: bot.id, dueAt: new Date(Date.now() + 3_600_000).toISOString(), text: 'Water the plants.', work: null, replyTo: null, createdAt: new Date().toISOString(), starter })
      return id
    })
    return () => ids.map((id) => store.reminder(id)!.status)
  }
  const lastRun = (threadId: string) => pc.mms.runEngine.listRuns(threadId, { limit: 1 })[0]!

  /** How a turn of `starter`'s begins. Each answers with the thread whose agent then tries. */
  const BEGINNINGS: Array<[how: string, begin: (starter: Starter) => Promise<string>]> = [
    ['a message', async (starter) => {
      const threadId = thread('Message')
      // Sam's comes from the laptop's own window, over the wire.
      if (starter === sam) await laptop.dispatch('orchestrator.send', { threadId: qualifyId(pcOnLaptop, threadId), content: 'Go.', mode: 'agent', clientRequestId: `wire-${++calls}` })
      else await send(threadId, 'Go.', starter)
      return threadId
    }],
    ['a subagent', async (starter) => {
      const lead = thread('Lead')
      await send(lead, 'Hand it on.', starter)
      return vi.waitFor(() => {
        const child = pc.mms.runEngine.delegations.listChildThreads(lead)[0]
        expect(child).toBeDefined()
        return child!.threadId
      }, { timeout: 15_000 })
    }],
    ['a goal', async (starter) => {
      const threadId = thread('Goal')
      pc.mms.orchestrator.threadGoal(threadId, 'set', starter, 'Ship it')
      goals.push(threadId)
      return threadId
    }],
    ['a schedule', async (starter) => {
      const threadId = thread('Schedule')
      const job = pc.mms.scheduled.createJob({ name: 'Report', prompt: 'Go.', schedule: { kind: 'manual' }, threadId, starter })
      pc.mms.scheduled.triggerJob(job.id, starter)
      await (pc.mms.scheduled as unknown as { tick(): Promise<void> }).tick()
      return threadId
    }],
    ['a note', async (starter) => {
      const threadId = thread('Note')
      note(threadId, starter)
      return threadId
    }],
    ['a wake-up', async (starter) => {
      const threadId = thread('Wake-up')
      const setByRun = await open(threadId, starter)
      await pc.mms.threadWakes.add(threadId, { brief: 'Go on.', setByRun, dueAt: new Date(Date.now() + 1_000).toISOString() })
      held.get(setByRun)!()
      return threadId
    }]
  ]
  const told = async (threadId: string): Promise<Asked> => {
    await vi.waitFor(() => expect(asked.has(threadId)).toBe(true), { timeout: 30_000 })
    return asked.get(threadId)!
  }
  const onMac = () => ({ threads: mac.mms.threads.listAllThreads().length, runs: mac.mms.runEngine.listRuns(macThread).length, waiting: mac.mms.orchestrator.listQueue(macThread).length })
  const staysHere = (answers: Asked) => {
    for (const [way, message] of Object.entries(answers)) expect(message, way).toContain(STAYS)
  }

  it.each(BEGINNINGS)('Sam reaches nothing on the Mac from %s on the PC, by any way', async (_how, begin) => {
    const before = onMac()
    staysHere(await told(await begin(sam)))
    expect(onMac()).toEqual(before)
  }, 90_000)

  it.each(BEGINNINGS)('the owner and their phone do from %s', async (_how, begin) => {
    for (const starter of ['local', phone] as const) {
      const before = onMac()
      const answers = await told(await begin(starter))
      // What runs on the Mac is its own person's: it is asked, and says so.
      const { stop, ...rest } = answers
      expect(stop).not.toContain(STAYS)
      expect(Object.values(rest).filter((message) => message.startsWith(REFUSED))).toEqual([])
      expect(onMac().threads).toBeGreaterThan(before.threads)
    }
  }, 120_000)

  it('Sam’s Stop, and a bot Sam writes to, stay here too', async () => {
    await expect(pc.mms.otherComputersBots!(sam).send(macOnPc, 'bot', {} as never)).rejects.toMatchObject({ code: 'stays_here' })
    // A thread the owner's agent started on the Mac: Sam may stop the one here, not the one there.
    const launcher = thread('Launcher')
    await send(launcher, 'Go.', 'local')
    await told(launcher)
    await vi.waitFor(() => expect(TERMINAL).toContain(lastRun(launcher).status), { timeout: 30_000 })
    const reached = vi.spyOn(mac.mms.orchestrator, 'stopThread')
    await pc.mms.orchestrator.stopThread(launcher, 'user', { starter: sam })
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(reached.mock.calls).toEqual([])
    await pc.mms.orchestrator.stopThread(launcher, 'user', { starter: 'local' })
    await vi.waitFor(() => expect(reached).toHaveBeenCalled(), { timeout: 15_000 })
    reached.mockRestore()
  }, 60_000)

  it('two starters never share a turn, and the owner’s phone is no other one', async () => {
    const threadId = thread('Shared')
    const mine = await open(threadId, 'local')
    await laptop.dispatch('orchestrator.send', { threadId: qualifyId(pcOnLaptop, threadId), content: 'Wait.', mode: 'agent', clientRequestId: `wire-${++calls}` })
    note(threadId, sam)
    note(threadId, phone)
    // The phone's goes into the running turn; Sam's waits, though it was there first.
    await vi.waitFor(() => expect(pc.mms.runEngine.inbox.listPending(threadId).map((row) => row.starter)).toEqual([sam]), { timeout: 10_000 })
    held.get(mine)!()
    await vi.waitFor(() => {
      for (const { runId } of pc.mms.runEngine.listRuns(threadId)) held.get(runId)?.()
      expect(pc.mms.runEngine.inbox.listPending(threadId)).toEqual([])
      expect(pc.mms.runEngine.store.listNonTerminalRunsOf([threadId])).toEqual([])
    }, { timeout: 30_000 })
    const runs = pc.mms.runEngine.listRuns(threadId)
    expect(runs.find((run) => run.source === 'gui' && run.runId !== mine)?.starter).toBe(sam)
    // Sam's note was read in a turn of Sam's own, by itself or with the message that waited there.
    const [taken] = pc.mms.runEngine.store.db.statement(`SELECT coalesce((SELECT r.starter FROM effects e JOIN runs r ON r.run_id = e.run_id WHERE e.effect_id = i.delivered_by),
      (SELECT json_extract(q.payload, '$.starter') FROM queue_messages q WHERE 'queue:' || q.message_id = i.delivered_by)) AS starter FROM inbox i WHERE i.thread_id = ? AND i.starter = ?`).all(threadId, sam)
    expect(taken!.starter).toBe(sam)
  }, 90_000)

  it('nothing Sam steers, and nobody’s Send now, puts Sam’s words into the owner’s turn: each gets a turn of its own', async () => {
    const threadId = thread('Steered')
    const [mine, other] = [await open(threadId, 'local'), await open(thread('Helper'), 'local')]
    const far = qualifyId(pcOnLaptop, threadId)
    const from = (method: string, params: Record<string, unknown>) => laptop.dispatch(method, { threadId: far, clientRequestId: `wire-${++calls}`, ...params })
    await from('orchestrator.steer', { text: 'Steered into the run.', runId: mine })
    await from('orchestrator.steer', { text: 'Steered into the thread.' })
    await from('orchestrator.send', { content: 'For the owner to send now.', mode: 'agent' })
    await from('orchestrator.send', { content: 'For an agent to send now.', mode: 'agent' })
    const waiting = () => pc.mms.orchestrator.listQueue(threadId)
    const find = (words: string) => waiting().find((item) => item.content.includes(words))!
    await vi.waitFor(() => expect(waiting()).toHaveLength(4), { timeout: 10_000 })

    expect(pc.mms.orchestrator.promoteQueueItem(threadId, find('the owner').id)).toEqual({ ok: true })
    const host = (pc.mms.orchestrator as unknown as { mcpToolHost(): AppToolHost }).mcpToolHost()
    const { registry, turns, request } = appToolRegistry(pc.mms.runEngine, host)
    const caller = { threadId: pc.mms.runEngine.getRun(other)!.threadId, runId: other }
    turns.register(appTurn(caller))
    const { revision } = JSON.parse((await registry.call('queue_list', { threadId }, request(caller))).text) as { revision: string }
    const told = refusalOf(await registry.call('queue_update', { op: 'send_now', threadId, itemId: find('an agent').id, expectedRevision: revision, expectedRunId: mine, clientRequestId: `now-${++calls}` }, request(caller)))
    expect(told?.message).toContain('Somebody else started run')

    expect(waiting().map((item) => [item.intent, item.starter])).toEqual(Array(4).fill(['normal', sam]))
    held.get(mine)!()
    await vi.waitFor(() => {
      expect(waiting()).toEqual([])
      expect(pc.mms.runEngine.store.listNonTerminalRunsOf([threadId])).toEqual([])
    }, { timeout: 40_000 })
    expect(pc.mms.runEngine.listRuns(threadId).filter((run) => run.status === 'completed').map((run) => run.starter).sort()).toEqual(['local', sam, sam, sam, sam])
  }, 90_000)

  it('no longer Full, Sam’s turns end too, with a bot’s schedules they made and what their turns left running', async () => {
    const { orchestrator, scheduled } = pc.mms
    const [theirs, mine, both] = ['Sam’s own', 'My own', 'Of both'].map(thread) as [string, string, string]
    const [ends, stays] = [await open(theirs, sam), await open(mine, 'local')]
    const ended = vi.fn(async () => 'stopped' as const)
    ;(orchestrator as unknown as { harness: { stopBackgroundTask: unknown } }).harness.stopBackgroundTask = ended
    const task = (id: string) => ({ id, kind: 'shell', description: id, stoppable: true }) as never
    orchestrator.setProviderBackgroundTasks(theirs, [task('sam’s')])
    orchestrator.setProviderBackgroundTasks(mine, [task('mine')])
    // Nobody can say whose this one is.
    await send(both, 'Wait.', sam).then(({ runId }) => vi.waitFor(() => { expect(held.has(runId!)).toBe(true); held.get(runId!)!() }, { timeout: 15_000 }))
    await vi.waitFor(() => expect(TERMINAL).toContain(lastRun(both).status), { timeout: 15_000 })
    orchestrator.setProviderBackgroundTasks(both, [task('whose')])
    const { bot } = await pc.mms.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name: 'Alpha', description: 'Helps.', clientRequestId: 'make-alpha' })
    const [samJob, myJob] = ([sam, 'local'] as const).map((starter) =>
      pc.mms.botSchedules!.add(bot.id, { when: { kind: 'interval', minutes: 60 }, prompt: 'Look around.' }, 'owner', { starter }).jobId) as [string, string]
    const said = await reminders('Beta')

    give(pc, sam, 'read')
    expect(said()).toEqual(['cancelled', 'waiting'])
    held.get(ends)!()
    await vi.waitFor(() => expect(status(ends)).toBe('interrupted'), { timeout: 15_000 })
    expect(status(stays)).toBe('running')
    expect([samJob, myJob].map((id) => scheduled.getJob(id)?.enabled)).toEqual([false, true])
    expect(ended.mock.calls).toEqual([[theirs, 'sam’s']])
    give(pc, sam, 'full')
    await letGo(pc, sam)
    expect(said()).toEqual(['cancelled', 'waiting'])
  }, 90_000)

  it('Off, what Sam has going ends, and nobody else’s does', async () => {
    const shared = thread('Shared by both')
    const theirs = await open(shared, sam)
    const kept = await open(thread('Mine'), 'local')
    const { orchestrator, scheduled, threads, threadWakes, runEngine } = pc.mms
    const queued = await send(shared, 'Wait.', sam)
    const next = await send(shared, 'Wait.', 'local')
    expect([queued.queued, next.queued]).toEqual([true, true])
    const both: Record<string, string> = { [sam]: thread('Sam’s goal'), local: thread('My goal') }
    for (const [starter, threadId] of Object.entries(both)) {
      orchestrator.threadGoal(threadId, 'set', starter as Starter, 'Wait.')
      goals.push(threadId)
      await vi.waitFor(() => expect(held.has(lastRun(threadId)?.runId)).toBe(true), { timeout: 15_000 })
    }
    const job = (starter: Starter) => scheduled.createJob({ name: 'Report', prompt: 'Go.', schedule: { kind: 'interval', minutes: 60 }, threadId: shared, starter } as never).id
    const later = new Date(Date.now() + 3_600_000).toISOString()
    // One each is paused until later, when it would go on by itself.
    const jobs = { sam: job(sam), samLater: job(sam), mine: job('local'), mineLater: job('local') }
    for (const id of [jobs.samLater, jobs.mineLater]) scheduled.pauseJob(id, undefined, later)
    await threadWakes.add(shared, { brief: 'Sam’s', setByRun: theirs, dueAt: later })
    await threadWakes.add(shared, { brief: 'Mine', setByRun: kept, dueAt: later })
    // A shell each, and what each device made an "Always" rule of.
    const shells = fabric.shells(pc)
    const project = pc.mms.projects.openProject(fabric.folder())
    const folder = threads.createThread('Folder', project.id, project.path).id
    for (const [from, node] of [[laptop, pcOnLaptop], [handset, pcOnHandset]] as const)
      await from.dispatch('pty.create', { threadId: qualifyId(node, folder), agentId: `${PROJECT_SHELL_AGENT_ID}:tab-${node}` })
    const rules = vi.spyOn(orchestrator, 'clearApprovalRulesMadeBy')

    // What the page says it would stop is what stops, and none of it is the owner's.
    const going = { turns: 2, messages: 1, goals: 1, schedules: 2, terminals: 1 }
    expect(await pc.mms.people.handle(undefined, 'people.ends', { change: { person: peopleOf(pc.mms).personOf(sam as NodeId).id, level: 'off' } })).toEqual(going)
    expect(await pc.mms.people.handle(undefined, 'people.ends', { change: { person: peopleOf(pc.mms).personOf(sam as NodeId).id, level: 'full' } })).toEqual(NOTHING)
    const said = await reminders('Gamma')
    give(pc, sam, 'off')
    expect(said()).toEqual(['cancelled', 'waiting'])
    // This agent notices a stop only when it answers.
    for (const runId of [theirs, lastRun(both[sam]!).runId]) held.get(runId)!()
    await vi.waitFor(() => expect(status(theirs)).toBe('interrupted'), { timeout: 15_000 })
    expect(status(queued.runId!)).toBe('cancelled')
    expect(threads.getThread(both[sam]!)?.goal?.state).toBe('stopped')
    await vi.waitFor(() => expect(lastRun(both[sam]!).status).toBe('interrupted'), { timeout: 15_000 })
    for (const id of [jobs.sam, jobs.samLater]) {
      expect(scheduled.getJob(id)).toMatchObject({ enabled: false, pausedReason: `${peopleOf(pc.mms).personOf(sam as NodeId).name} no longer has Full here` })
      expect(scheduled.getJob(id)?.resumeAt).toBeUndefined()
    }
    expect(threadWakes.list(shared).map((wake) => wake.brief)).toEqual(['Mine'])

    await vi.waitFor(() => expect(endsOf(pc.mms, [sam as NodeId])).toEqual(NOTHING), { timeout: 15_000 })
    expect(shells.map((shell) => shell.pty.killed)).toEqual([true, false])
    expect(new Set(rules.mock.calls.map(([node]) => node))).toEqual(new Set([sam]))

    expect(status(kept)).toBe('running')
    expect(threads.getThread(both.local!)?.goal?.state).toBe('working')
    expect(scheduled.getJob(jobs.mine)?.enabled).toBe(true)
    expect(scheduled.getJob(jobs.mineLater)?.resumeAt).toBe(later)
    // The owner's message waited behind Sam's turn, in the same thread: it runs next, unheld.
    await vi.waitFor(() => expect(held.has(next.runId!)).toBe(true), { timeout: 15_000 })
    expect(runEngine.getRun(next.runId!)!.starter).toBe('local')

    // Nothing of Sam's starts any more, however it was left.
    const late = await send(thread('Too late'), 'Go.', sam)
    await vi.waitFor(() => expect(status(late.runId!)).toBe('cancelled'), { timeout: 15_000 })
    give(pc, sam, 'full')
    await letGo(pc, sam)
    for (const end of held.values()) end()
  }, 120_000)

  // Last: it ends the PC's daemon and starts the next one on the same profile.
  it('a message that waited over a restart still stays here if it is Sam’s, and leaves if it is the owner’s', async () => {
    const waiting = { [sam]: thread('Sam waits'), local: thread('I wait') }
    const drain = vi.spyOn(pc.mms.orchestrator as unknown as { scheduleQueueDrain(): void }, 'scheduleQueueDrain').mockImplementation(() => undefined)
    for (const [starter, threadId] of Object.entries(waiting)) pc.mms.orchestrator.enqueueForThread(threadId, { content: 'Go.' }, { starter: starter as Starter, source: 'gui' })
    pc.mms.threads.flushStandaloneIndex()
    const { launcher } = pc.mms.netEngine
    drain.mockRestore()
    await pc.mms.stop()
    stopped = true
    asked.clear()

    const again = await MousseMainService.create({ homeDir: pc.home, repoRoot: pc.home, headless: true })
    again.netEngine.launcher = launcher
    await again.netEngine.enable()
    await again.netEngine.startHelper()
    await fabric.connect({ ...pc, mms: again }, macOnPc)
    await again.start()
    again.orchestrator.setHarness(harnessOf(() => again))
    try {
      staysHere(await told(waiting[sam]!))
      expect((await told(waiting.local!)).send).not.toContain(REFUSED)
    } finally {
      await again.stop()
    }
  }, 180_000)
})

const TERMINAL = ['completed', 'failed', 'interrupted', 'cancelled']
