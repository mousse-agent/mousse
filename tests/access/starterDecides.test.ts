/**
 * The devices a piece of work came from decide what it may do on another computer (docs/plans/access-by-device.md,
 * section 2), over real profile services paired on the fake network. A laptop, a guest's laptop and a phone have Full on
 * the PC, and the PC has Full on the Mac. The Mac knows the laptop too, with each mode in turn, and never heard of the
 * guest.
 *
 * Inputs: which device started it, how a turn of its begins (a message, a subagent, a goal, a schedule, a note, a
 * wake-up, a wait for its turn over a restart), what its agent asks of the Mac (every way out an agent has), a turn that
 * several devices wrote in, and what each has going when the laptop is lowered.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../src/mms/MousseMainService'
import type { BotStore } from '../../src/mms/bots/store/BotStore'
import type { AppToolHost } from '../../src/mms/run/mcp/appTools'
import { postNote } from '../../src/mms/run/mcp/appTools/threadNotes'
import { testHarness } from '../../src/mms/run/testkit/harness'
import { endsOf } from '../../src/mms/access/revokeDevice'
import { ACCESS_VERSION, commonStarter, type AccessChange, type Starter } from '../../src/shared/access'
import type { NodeId } from '../../src/shared/net'
import { PROJECT_SHELL_AGENT_ID } from '../../src/shared/types'
import { qualifyId } from '../../src/shared/threadRef'
import { Fabric, type Computer } from '../netEngine/checks/harness'
import { appToolRegistry, appTurn, refusalOf } from '../run/appToolsFixture'
import { PI } from '../run/phase6Fixture'
import { ScriptedPi } from '../run/subagentWorld'
import { peersOf } from '../netEngine/linkStateKit'
import { give } from './modes'

type Asked = Record<string, string>
/** The end of the refusal, with the way on. */
const REFUSED = 'Refused: '
const NOTHING = { turns: 0, messages: 0, goals: 0, schedules: 0, terminals: 0 }
/** What the Mac says when a device the work came from may do less there than the PC. */
const CAME = 'This work also came from a device that may not do that'
/** What this computer says of work that may not leave it. */
const STAYS = /so it stays (?:on this computer|here)\. .*Nothing was sent\./

/** Reads what is written into its turn at once. */
class Listening extends ScriptedPi {
  override async startTurn(...[input, sink, ctl, host]: Parameters<ScriptedPi['startTurn']>): ReturnType<ScriptedPi['startTurn']> {
    const { delivery } = ctl
    const unregister = delivery.register({ offer: ({ token }) => delivery.consumed(token) })
    return super.startTurn(input, sink, ctl, host).finally(unregister)
  }
}

describe('the devices it came from decide', () => {
  const fabric = new Fabric()
  let pc: Computer, mac: Computer, laptop: Computer, stranger: Computer, handset: Computer
  /** What each is on the PC, and on the Mac; and the PC and the Mac by those that reach them. */
  let lap: NodeId, guest: NodeId, phone: NodeId, lapOnMac: NodeId, pcOnMac: NodeId, pcOnLaptop: NodeId, pcOnHandset: NodeId, macOnPc: NodeId
  let macThread: string, macRun: string
  /** What each turn's agent was told when it tried every way to the Mac, by its thread; and the turns kept open, by run. */
  const asked = new Map<string, Asked>()
  const held = new Map<string, () => void>()
  const goals: string[] = []
  /** The PC's first daemon is gone. */
  let stopped = false
  let calls = 0
  /** A turn queued behind the last ones starts once those end, and must not wait then: nobody lets it go any more. */
  let closing = false
  const letGo = (key: string): Promise<string> => new Promise((resolve) => (closing ? resolve('Done.') : held.set(key, () => resolve('Done.'))))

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
    adapters: [new Listening(async ({ prompt, threadId, runId }, delegation) => {
      if (prompt.includes('Wait.')) return letGo(runId)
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
    ;[pc, mac, laptop, stranger, handset] = [await fabric.computer('pc'), await fabric.computer('mac'), await fabric.computer('laptop'), await fabric.computer('stranger'), await fabric.computer('handset')]
    ;({ callerOnOwner: lap, ownerOnCaller: pcOnLaptop } = await fabric.pair(pc, laptop))
    ;({ callerOnOwner: guest } = await fabric.pair(pc, stranger))
    ;({ callerOnOwner: phone, ownerOnCaller: pcOnHandset } = await fabric.pair(pc, handset))
    ;({ callerOnOwner: pcOnMac, ownerOnCaller: macOnPc } = await fabric.pair(mac, pc))
    ;({ callerOnOwner: lapOnMac } = await fabric.pair(mac, laptop))
    await fabric.connect(laptop, pcOnLaptop)
    await fabric.connect(handset, pcOnHandset)
    await fabric.connect(pc, macOnPc)
    for (const node of [lap, guest, phone]) give(pc, node, 'full')
    peersOf(pc).update(phone, { deviceKind: 'phone' })
    for (const node of [pcOnMac, lapOnMac]) give(mac, node, 'full')
    await pc.mms.start()
    pc.mms.settings.set({ provider: PI })
    pc.mms.orchestrator.setHarness(harnessOf(() => pc.mms))
    await mac.mms.start()
    mac.mms.settings.set({ provider: PI })
    mac.mms.orchestrator.setHarness(testHarness({ adapters: [new ScriptedPi(async ({ prompt, runId }) => (prompt.includes('Wait.') ? letGo(`mac:${runId}`) : 'Done.'))], profileHome: mac.mms.getProfileHomeDir() }))
    macThread = mac.mms.threads.createThread('On the Mac').id
    macRun = (await mac.mms.orchestrator.send('Wait.', false, { threadId: macThread, source: 'gui', starter: 'local', awaitMode: 'ack' })).runId!
  }, 180_000)
  afterAll(async () => {
    closing = true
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
    const { id } = pc.mms.threads.createThread(name, undefined, undefined, { started: true })
    pc.mms.threads.updateThreadMeta(id, { permissionMode: 'full' })
    return id
  }
  const send = (threadId: string, content: string, starter: Starter) =>
    pc.mms.orchestrator.send(content, false, { threadId, source: 'gui', starter, awaitMode: 'ack' })
  const status = (runId: string) => pc.mms.runEngine.getRun(runId)!.status
  /** A turn of `starter`'s that stays open until it is let go. */
  const open = async (threadId: string, starter: Starter) => {
    const { runId } = await send(threadId, 'Wait.', starter)
    await vi.waitFor(() => expect(held.has(runId!)).toBe(true), { timeout: 15_000 })
    return runId!
  }
  const note = (threadId: string, starter: Starter) =>
    postNote(pc.mms.runEngine, `note-${++calls}`, { kind: 'agent_note', senderThreadId: 'sender', senderRunId: 'run', senderTitle: null, senderAccess: 'agent', from: 'sibling', text: 'Look.', attention: 'needed' } as never, threadId, starter)
  /** A bot with a reminder made on the laptop and one made here, due in an hour, and what became of each. */
  const reminders = async (name: string) => {
    const bots = pc.mms.personalBots!
    const { bot } = await bots.service.create({ look: { colour: 'teal', accessory: 'cap' }, name, description: 'Helps.', clientRequestId: `make-${name}` })
    const { store } = bots as unknown as { store: BotStore }
    const ids = ([lap, 'local'] as const).map((starter) => {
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
      // The laptop's comes from its own window, over the wire.
      if (starter === lap) await laptop.dispatch('orchestrator.send', { threadId: qualifyId(pcOnLaptop, threadId), content: 'Go.', mode: 'agent', clientRequestId: `wire-${++calls}` })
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
    for (const [way, message] of Object.entries(answers)) expect(message, way).toMatch(STAYS)
  }
  /** Whose work the Mac took the last turn in `macThread`, or in a thread made there since `before`, for. */
  const takenAs = () => mac.mms.runEngine.listRuns(macThread, { limit: 1 })[0]!.starter

  it.each(BEGINNINGS)('%s from the laptop: the Mac is told of both, and lets it do what the laptop may there', async (_how, begin) => {
    const before = onMac()
    const answers = await told(await begin(lap))
    // The turn that runs on the Mac was started there: it is asked, and answers for itself.
    const { stop, ...rest } = answers
    expect(stop).not.toContain('Nothing was sent.')
    expect(Object.values(rest).filter((message) => message.startsWith(REFUSED))).toEqual([])
    expect(onMac().threads).toBeGreaterThan(before.threads)
    const made = mac.mms.runEngine.store.db.statement('SELECT DISTINCT starter FROM runs WHERE starter != ?').all('local').map((row) => row.starter)
    expect(made).toContain(commonStarter([pcOnMac, lapOnMac]))
  }, 120_000)

  it.each(BEGINNINGS)('%s from the laptop reaches nothing on the Mac while the laptop is Off there', async (_how, begin) => {
    give(mac, lapOnMac, 'off')
    try {
      const before = onMac()
      const answers = await told(await begin(lap))
      for (const [way, message] of Object.entries(answers)) expect(message, way).toContain(CAME)
      expect(onMac()).toEqual(before)
    } finally {
      give(mac, lapOnMac, 'full')
    }
  }, 90_000)

  it('Read-only on the Mac: it reads there what the laptop may, and changes nothing', async () => {
    const { mms } = mac
    const project = mms.projects.openProject(fabric.folder()).id
    const inIt = mms.threads.createThread('In the project', project, undefined, { started: true }).id
    try {
      give(mac, lapOnMac, 'read')
      const before = onMac()
      const { read, ...changes } = await told(await BEGINNINGS[0]![1](lap))
      expect(read).not.toContain(REFUSED)
      // Listing asks what runs there too, which a reader isn't told.
      for (const [way, message] of Object.entries(changes)) expect(message, way).toContain(CAME)
      const { computers } = pc.mms.workExit!.forStarter(lap)
      const threads = async () => ((await computers.call(macOnPc, 'threads.list', {})) as { threads: Array<{ name: string }> }).threads.map(({ name }) => name)
      expect(await threads()).toEqual(expect.arrayContaining(['On the Mac', 'In the project']))

      // One project of all: no other thread is there for it, by its name or its id.
      give(mac, lapOnMac, 'read', [project])
      expect(await threads()).toEqual(['In the project'])
      const hidden = await told(await BEGINNINGS[0]![1](lap))
      expect(hidden.read).toMatch(/^Refused: /)
      expect(hidden.read).not.toContain('On the Mac')
      expect(onMac()).toEqual(before)
      expect(mms.runEngine.listRuns(inIt)).toEqual([])
    } finally {
      give(mac, lapOnMac, 'full')
    }
  }, 90_000)

  it.each(BEGINNINGS)('%s from a device the Mac doesn’t know is refused there, whatever the PC may do', async (_how, begin) => {
    const before = onMac()
    const answers = await told(await begin(guest))
    for (const [way, message] of Object.entries(answers)) expect(message, way).toContain(CAME)
    expect(onMac()).toEqual(before)
  }, 90_000)

  it('a Mac with a Mousse from before this is sent nothing that another device had a part in', async () => {
    const { client } = (pc.mms.bridge as unknown as { router: { client: object } }).router
    // What it said of itself is asked for again.
    const asksAgain = () => Object.assign(client, { infoCache: new WeakMap() })
    const info = mac.mms.net.runtime().rpc.methodInfo('net.info')!
    const handle = info.handle.bind(info)
    const older = vi.spyOn(info, 'handle').mockImplementation(async (...asked) => ({ ...((await handle(...asked)) as object), access: ACCESS_VERSION - 1 }))
    asksAgain()
    try {
      const before = onMac()
      for (const [way, message] of Object.entries(await told(await BEGINNINGS[0]![1](lap)))) expect(message, way).toMatch(/^Refused: |"code":"computer_outdated"/)
      expect(onMac()).toEqual(before)
      expect((await told(await BEGINNINGS[0]![1]('local'))).send).not.toContain(REFUSED)
    } finally {
      older.mockRestore()
      asksAgain()
    }
  }, 90_000)

  it('work nobody can say the origin of stays on the PC', async () => {
    const before = onMac()
    const threadId = thread('Unknown')
    const { runId } = await send(threadId, 'Wait.', 'local')
    await vi.waitFor(() => expect(held.has(runId!)).toBe(true), { timeout: 15_000 })
    pc.mms.runEngine.store.db.statement("UPDATE runs SET starter = 'unknown' WHERE run_id = ?").run(runId!)
    staysHere(await tryEveryWay(pc.mms, threadId, runId!))
    expect(onMac()).toEqual(before)
  }, 60_000)

  it.each(BEGINNINGS)('%s here or on a phone with Full is the PC’s own, and names nobody', async (_how, begin) => {
    // What the laptop may do on the Mac makes no difference.
    give(mac, lapOnMac, 'off')
    try {
      for (const starter of ['local', phone] as const) {
        const before = onMac()
        const { stop, ...rest } = await told(await begin(starter))
        expect(stop).not.toContain(CAME)
        expect(Object.values(rest).filter((message) => message.startsWith(REFUSED))).toEqual([])
        expect(onMac().threads).toBeGreaterThan(before.threads)
        expect(takenAs()).toBe(pcOnMac)
      }
    } finally {
      give(mac, lapOnMac, 'full')
    }
  }, 120_000)

  it('a Stop goes as far as the laptop may', async () => {
    const launcher = thread('Launcher')
    await send(launcher, 'Go.', 'local')
    await told(launcher)
    await vi.waitFor(() => expect(TERMINAL).toContain(lastRun(launcher).status), { timeout: 30_000 })
    const reached = vi.spyOn(mac.mms.orchestrator, 'stopThread')
    give(mac, lapOnMac, 'read')
    // The thread here is stopped, and what it started on the Mac isn't.
    await pc.mms.orchestrator.stopThread(launcher, 'user', { starter: lap })
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(reached.mock.calls).toEqual([])
    give(mac, lapOnMac, 'full')
    await pc.mms.orchestrator.stopThread(launcher, 'user', { starter: lap })
    await vi.waitFor(() => expect(reached).toHaveBeenCalled(), { timeout: 15_000 })
    reached.mockRestore()
  }, 60_000)

  it('several devices may write in a running turn, and from then on it goes only as far as every one of them may', async () => {
    const threadId = thread('Of several')
    const run = await open(threadId, 'local')
    const starter = () => pc.mms.runEngine.getRun(run)!.starter
    const steer = (from: Starter, text: string) => pc.mms.orchestrator.steerRun(run, text, `steer-${++calls}`, threadId, undefined, { starter: from })
    give(mac, lapOnMac, 'off')
    try {
      // The phone is the PC's remote control.
      await steer(phone, 'From the phone.')
      await vi.waitFor(() => expect(pc.mms.orchestrator.listQueue(threadId)).toEqual([]), { timeout: 10_000 })
      expect(starter()).toBe(commonStarter(['local', phone]))
      expect((await tryEveryWay(pc.mms, threadId, run)).read).not.toContain(REFUSED)
      // The laptop's window writes into it over the wire.
      await laptop.dispatch('orchestrator.steer', { threadId: qualifyId(pcOnLaptop, threadId), text: 'From the laptop.', runId: run, clientRequestId: `wire-${++calls}` })
      await vi.waitFor(() => expect(starter()).toBe(commonStarter(['local', phone, lap])), { timeout: 10_000 })
      const before = onMac()
      for (const [way, message] of Object.entries(await tryEveryWay(pc.mms, threadId, run))) expect(message, way).toContain(CAME)
      expect(onMac()).toEqual(before)
      give(mac, lapOnMac, 'full')
      expect((await tryEveryWay(pc.mms, threadId, run)).send).not.toContain(REFUSED)
      expect(takenAs()).toBe(commonStarter([pcOnMac, lapOnMac]))
      // One more device, which the Mac doesn't know: nothing of it leaves any more.
      await steer(guest, 'From the guest.')
      await vi.waitFor(() => expect(starter()).toBe(commonStarter(['local', phone, lap, guest])), { timeout: 10_000 })
      for (const [way, message] of Object.entries(await tryEveryWay(pc.mms, threadId, run))) expect(message, way).toContain(CAME)
      // Lowered here, a device's words are in it still: this computer's turn goes on, and stays here.
      give(pc, guest, 'read')
      staysHere(await tryEveryWay(pc.mms, threadId, run))
      expect(status(run)).toBe('running')
    } finally {
      give(pc, guest, 'full')
      give(mac, lapOnMac, 'full')
    }
  }, 90_000)

  it('an agent’s note joins a turn only of the same devices, so nobody but a person widens one', async () => {
    const threadId = thread('Notes')
    const mine = await open(threadId, 'local')
    note(threadId, lap)
    note(threadId, phone)
    // The phone's goes into the running turn; the laptop's waits, though it was there first.
    await vi.waitFor(() => expect(pc.mms.runEngine.inbox.listPending(threadId).map((row) => row.starter)).toEqual([lap]), { timeout: 10_000 })
    expect(pc.mms.runEngine.getRun(mine)!.starter).toBe(commonStarter(['local', phone]))
    held.get(mine)!()
    await vi.waitFor(() => {
      for (const { runId } of pc.mms.runEngine.listRuns(threadId)) held.get(runId)?.()
      expect(pc.mms.runEngine.inbox.listPending(threadId)).toEqual([])
      expect(pc.mms.runEngine.store.listNonTerminalRunsOf([threadId])).toEqual([])
    }, { timeout: 30_000 })
    // It was read in a turn of the laptop's own.
    const [taken] = pc.mms.runEngine.store.db.statement(`SELECT coalesce((SELECT r.starter FROM effects e JOIN runs r ON r.run_id = e.run_id WHERE e.effect_id = i.delivered_by),
      (SELECT json_extract(q.payload, '$.starter') FROM queue_messages q WHERE 'queue:' || q.message_id = i.delivered_by)) AS starter FROM inbox i WHERE i.thread_id = ? AND i.starter = ?`).all(threadId, lap)
    expect(taken!.starter).toBe(lap)
  }, 90_000)

  it('no longer Full on the PC, the laptop’s turns end too, with a bot’s schedules it made and what its turns left running', async () => {
    const { orchestrator, scheduled } = pc.mms
    const [theirs, mine, both] = ['The laptop’s', 'My own', 'Of both'].map(thread) as [string, string, string]
    const [ends, stays] = [await open(theirs, lap), await open(mine, 'local')]
    const ended = vi.fn(async () => 'stopped' as const)
    ;(orchestrator as unknown as { harness: { stopBackgroundTask: unknown } }).harness.stopBackgroundTask = ended
    const task = (id: string) => ({ id, kind: 'shell', description: id, stoppable: true }) as never
    orchestrator.setProviderBackgroundTasks(theirs, [task('its')])
    orchestrator.setProviderBackgroundTasks(mine, [task('mine')])
    // Nobody can say which turn left this one.
    await send(both, 'Wait.', lap).then(({ runId }) => vi.waitFor(() => { expect(held.has(runId!)).toBe(true); held.get(runId!)!() }, { timeout: 15_000 }))
    await vi.waitFor(() => expect(TERMINAL).toContain(lastRun(both).status), { timeout: 15_000 })
    orchestrator.setProviderBackgroundTasks(both, [task('unclear')])
    const { bot } = await pc.mms.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name: 'Alpha', description: 'Helps.', clientRequestId: 'make-alpha' })
    const [lapJob, myJob] = ([lap, 'local'] as const).map((starter) =>
      pc.mms.botSchedules!.add(bot.id, { when: { kind: 'interval', minutes: 60 }, prompt: 'Look around.' }, 'owner', { starter }).jobId) as [string, string]
    const said = await reminders('Beta')

    give(pc, lap, 'read')
    expect(said()).toEqual(['cancelled', 'waiting'])
    held.get(ends)!()
    await vi.waitFor(() => expect(status(ends)).toBe('interrupted'), { timeout: 15_000 })
    expect(status(stays)).toBe('running')
    expect([lapJob, myJob].map((id) => scheduled.getJob(id)?.enabled)).toEqual([false, true])
    expect(ended.mock.calls).toEqual([[theirs, 'its']])
    give(pc, lap, 'full')
    expect(said()).toEqual(['cancelled', 'waiting'])
  }, 90_000)

  it('Off on the PC, what the laptop has going there ends, and nothing else does', async () => {
    const shared = thread('Shared by both')
    const theirs = await open(shared, lap)
    const kept = await open(thread('Mine'), 'local')
    const { orchestrator, scheduled, threads, threadWakes, runEngine } = pc.mms
    const queued = await send(shared, 'Wait.', lap)
    const next = await send(shared, 'Wait.', 'local')
    expect([queued.queued, next.queued]).toEqual([true, true])
    const both: Record<string, string> = { [lap]: thread('Its goal'), local: thread('My goal') }
    for (const [starter, threadId] of Object.entries(both)) {
      orchestrator.threadGoal(threadId, 'set', starter as Starter, 'Wait.')
      goals.push(threadId)
      await vi.waitFor(() => expect(held.has(lastRun(threadId)?.runId)).toBe(true), { timeout: 15_000 })
    }
    const job = (starter: Starter) => scheduled.createJob({ name: 'Report', prompt: 'Go.', schedule: { kind: 'interval', minutes: 60 }, threadId: shared, starter } as never).id
    const later = new Date(Date.now() + 3_600_000).toISOString()
    // One each is paused until later, when it would go on by itself.
    const jobs = { its: job(lap), itsLater: job(lap), mine: job('local'), mineLater: job('local') }
    for (const id of [jobs.itsLater, jobs.mineLater]) scheduled.pauseJob(id, undefined, later)
    await threadWakes.add(shared, { brief: 'Its', setByRun: theirs, dueAt: later })
    await threadWakes.add(shared, { brief: 'Mine', setByRun: kept, dueAt: later })
    // A shell each, and the "Always" rules made on each.
    const shells = fabric.shells(pc)
    const project = pc.mms.projects.openProject(fabric.folder())
    const folder = threads.createThread('Folder', project.id, project.path).id
    for (const [from, node] of [[laptop, pcOnLaptop], [handset, pcOnHandset]] as const)
      await from.dispatch('pty.create', { threadId: qualifyId(node, folder), agentId: `${PROJECT_SHELL_AGENT_ID}:tab-${node}` })
    const rules = vi.spyOn(orchestrator, 'clearApprovalRulesMadeBy')

    // What the page says it would stop is what stops, and none of it is this computer's own.
    const going = { turns: 2, messages: 1, goals: 1, schedules: 2, terminals: 1 }
    const ends = (change: AccessChange) => pc.mms.deviceAccess.handle(undefined, 'deviceAccess.ends', change)
    expect(await ends({ device: lap, level: 'off' })).toEqual(going)
    expect(await ends({ device: lap, level: 'full' })).toEqual(NOTHING)
    const said = await reminders('Gamma')
    give(pc, lap, 'off')
    expect(said()).toEqual(['cancelled', 'waiting'])
    // This agent notices a stop only when it answers.
    for (const runId of [theirs, lastRun(both[lap]!).runId]) held.get(runId)!()
    await vi.waitFor(() => expect(status(theirs)).toBe('interrupted'), { timeout: 15_000 })
    expect(status(queued.runId!)).toBe('cancelled')
    expect(threads.getThread(both[lap]!)?.goal?.state).toBe('stopped')
    await vi.waitFor(() => expect(lastRun(both[lap]!).status).toBe('interrupted'), { timeout: 15_000 })
    for (const id of [jobs.its, jobs.itsLater]) {
      expect(scheduled.getJob(id)).toMatchObject({ enabled: false, pausedReason: 'The device it was made on no longer has Full here' })
      expect(scheduled.getJob(id)?.resumeAt).toBeUndefined()
    }
    expect(threadWakes.list(shared).map((wake) => wake.brief)).toEqual(['Mine'])

    await vi.waitFor(() => expect(endsOf(pc.mms, [lap])).toEqual(NOTHING), { timeout: 15_000 })
    expect(shells.map((shell) => shell.pty.killed)).toEqual([true, false])
    expect(new Set(rules.mock.calls.map(([node]) => node))).toEqual(new Set([lap]))

    expect(status(kept)).toBe('running')
    expect(threads.getThread(both.local!)?.goal?.state).toBe('working')
    expect(scheduled.getJob(jobs.mine)?.enabled).toBe(true)
    expect(scheduled.getJob(jobs.mineLater)?.resumeAt).toBe(later)
    // This computer's message waited behind the laptop's turn, in the same thread: it runs next, unheld.
    await vi.waitFor(() => expect(held.has(next.runId!)).toBe(true), { timeout: 15_000 })
    expect(runEngine.getRun(next.runId!)!.starter).toBe('local')

    // Nothing of the laptop's starts any more, however it was left.
    const late = await send(thread('Too late'), 'Go.', lap)
    await vi.waitFor(() => expect(status(late.runId!)).toBe('cancelled'), { timeout: 15_000 })
    give(pc, lap, 'full')
    for (const end of held.values()) end()
  }, 120_000)

  // Last: it ends the PC's daemon and starts the next one on the same profile.
  it('a message that waited over a restart still goes only as far as the device it came from', async () => {
    give(mac, lapOnMac, 'off')
    const waiting = { [lap]: thread('Its waits'), local: thread('Mine waits') }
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
      expect((await told(waiting[lap]!)).send).toContain(CAME)
      expect((await told(waiting.local!)).send).not.toContain(REFUSED)
    } finally {
      await again.stop()
    }
  }, 180_000)
})

const TERMINAL = ['completed', 'failed', 'interrupted', 'cancelled']
