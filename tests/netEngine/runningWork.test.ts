/**
 * Somebody put below Full here, or a device removed, while threads it started still run here, between two real profile
 * services paired over the fake network. Below Full, its turns end at once and what it left in a queue never starts; what
 * a thread handed on to a subagent is part of it, and what this computer's own person runs goes on. Removing a device
 * asked for with `running: 'ask'` is refused with those threads first; the person's answer, about exactly those threads,
 * then stops them.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { testHarness } from '../../src/mms/run/testkit/harness'
import { give } from '../access/modes'
import { qualifyId } from '../../src/shared/threadRef'
import type { NodeId } from '../../src/shared/net'
import { PI } from '../run/phase6Fixture'
import { ScriptedPi } from '../run/subagentWorld'
import { Fabric, type Computer } from './checks/harness'

describe('a device whose threads run here', () => {
  const fabric = new Fabric()
  let owner: Computer, laptop: Computer, node: NodeId, host: NodeId
  /** Lets each held turn end, by its run. */
  const held = new Map<string, () => void>()

  const pair = async () => {
    ;({ callerOnOwner: node, ownerOnCaller: host } = await fabric.pair(owner, laptop))
    await fabric.connect(laptop, host)
  }
  beforeAll(async () => {
    owner = await fabric.computer('running-owner')
    laptop = await fabric.computer('running-laptop'.padEnd(23, '-'))
    await pair()
    // Turns run here for real, at a scripted provider: one that is told to hands its work to a subagent and ends.
    await owner.mms.start()
    owner.mms.settings.set({ provider: PI })
    const provider = new ScriptedPi(async ({ prompt, runId }, delegation) => {
      if (prompt === 'Hand it on.') {
        await delegation!.delegateTask({ prompt: 'Go.', title: 'Helper', workspace: 'shared', role: 'research' } as never, { toolCallId: 'hand-on' })
        return 'Handed on.'
      }
      return new Promise((resolve) => held.set(runId, () => resolve('Done.')))
    })
    owner.mms.orchestrator.setHarness(testHarness({ adapters: [provider], profileHome: owner.mms.getProfileHomeDir() }))
  }, 120_000)
  afterAll(async () => {
    for (const end of held.values()) end()
    await fabric.close()
  }, 60_000)
  beforeEach(async () => {
    if (!owner.mms.netEngine.serving(node)) await pair()
    give(owner, node, 'full')
  }, 60_000)

  const remove = (fields: Record<string, unknown> = {}) => owner.dispatch('netEngine.remove', { node, ...fields }, true)
  /** What `act` is refused with when it asks: how many threads, which ones, and the only one's name. */
  const asked = async (act: (fields: Record<string, unknown>) => Promise<unknown>, running: unknown = 'ask') => {
    const refusal = await act({ running }).then(() => undefined, (error: { code: string; details: { count: number; runs: string; name?: string } }) => error)
    expect(refusal).toMatchObject({ code: 'work_running' })
    return refusal!.details
  }
  /** Asked, and answered with yes. */
  const answer = async (act: (fields: Record<string, unknown>) => Promise<unknown>) =>
    act({ running: { runs: (await asked(act)).runs } })
  const status = (runId: string) => owner.mms.runEngine.getRun(runId)!.status
  const ends = async (runId: string, as: string) => {
    held.get(runId)!()
    await vi.waitFor(() => expect(status(runId)).toBe(as), { timeout: 15_000 })
  }
  const thread = (name: string) => {
    const { id } = owner.mms.threads.createThread(name, undefined, undefined, { started: true })
    owner.mms.threads.updateThreadMeta(id, { permissionMode: 'full' })
    return id
  }
  let sent = 0
  /** A person writes in a thread here: on the laptop, or on this computer itself. */
  const send = (threadId: string, { from = laptop, content = 'Go.' } = {}) =>
    from.dispatch('orchestrator.send', {
      threadId: from === laptop ? qualifyId(host, threadId) : threadId, content, mode: 'agent', clientRequestId: `sent-${++sent}`
    })
  /** The next turn `start` makes begin here, or why it didn't. */
  const begins = (start: () => unknown) => {
    const before = new Set(held.keys())
    const refused = Promise.resolve(start()).then(() => new Promise<never>(() => undefined))
    const begun = vi.waitFor(() => {
      const started = [...held.keys()].find((id) => !before.has(id))
      expect(started).toBeDefined()
      return started!
    }, { timeout: 15_000 })
    return Promise.race([begun, refused])
  }

  it.each(['read', 'off'] as const)('%s ends what it runs at once, and leaves what was started on this computer', async (level) => {
    const mine = await begins(() => send(thread('My own'), { from: owner }))
    const one = await begins(() => send(thread('One')))
    const two = await begins(() => send(thread('Two')))
    const change = { device: node, level }
    // Seen beforehand, with nothing changed by it.
    expect(await owner.dispatch('deviceAccess.ends', change, true)).toEqual({ turns: 2, messages: 0, goals: 0, schedules: 0, terminals: 0 })
    expect([status(one), status(two)]).toEqual(['running', 'running'])
    await owner.dispatch('deviceAccess.set', change, true)
    await ends(one, 'interrupted')
    await ends(two, 'interrupted')
    expect(status(mine)).toBe('running')
    await ends(mine, 'completed')
  }, 60_000)

  it('counts what its thread handed to a subagent as that thread, and stops it', async () => {
    const lead = thread('Lead')
    const helper = await begins(() => send(lead, { content: 'Hand it on.' }))
    await vi.waitFor(() => expect(owner.mms.runEngine.getActiveRun(lead)).toBeFalsy(), { timeout: 15_000 })
    expect(owner.mms.runEngine.getRun(helper)!.threadId).not.toBe(lead)
    expect(await owner.dispatch('deviceAccess.ends', { device: node, level: 'read' }, true)).toMatchObject({ turns: 1 })
    give(owner, node, 'read')
    await ends(helper, 'interrupted')
    // Nor does the end of its subagent wake it.
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    expect(turnsOf(lead)).toEqual([])
  }, 60_000)

  /** A thread that runs a message of the laptop and has another one of it waiting. */
  const withQueue = async () => {
    const threadId = thread('Queue')
    const runId = await begins(() => send(threadId))
    await send(threadId)
    await vi.waitFor(() => expect(owner.mms.orchestrator.listQueue(threadId)).toHaveLength(1))
    return { threadId, runId }
  }
  const turnsOf = (threadId: string) => [...held.keys()].filter((id) => owner.mms.runEngine.getRun(id)!.threadId === threadId)

  it('a message it left in the queue never starts once it is below Full, also when it has Full again', async () => {
    const { threadId, runId } = await withQueue()
    give(owner, node, 'read')
    expect(owner.mms.orchestrator.listQueue(threadId)).toEqual([])
    await ends(runId, 'interrupted')

    // Also one still waiting there when its turn comes, as after a restart.
    give(owner, node, 'full')
    const late = await withQueue()
    const { orchestrator, runEngine } = owner.mms
    const mayStart = vi.spyOn(runEngine.store, 'mayStart').mockImplementation((starter) => starter === 'local')
    try {
      await ends(late.runId, 'completed')
      await vi.waitFor(() => expect(orchestrator.listQueue(late.threadId)).toEqual([]), { timeout: 15_000 })
      // The person here goes on in that thread as always.
      const mine = await begins(() => send(late.threadId, { from: owner }))
      expect(turnsOf(late.threadId)).toEqual([late.runId, mine])
      await ends(mine, 'completed')
    } finally {
      mayStart.mockRestore()
    }
  }, 60_000)

  it('removing the device asks first, then stops them', async () => {
    const { threadId, runId } = await withQueue()
    expect(await asked(remove)).toMatchObject({ count: 1, name: 'Queue' })
    expect(owner.mms.netEngine.status().devices).toHaveLength(1)
    expect(status(runId)).toBe('running')

    await answer(remove)
    expect(owner.mms.netEngine.status().devices).toEqual([])
    // Nor does what it left waiting start.
    expect(owner.mms.orchestrator.listQueue(threadId)).toEqual([])
    await ends(runId, 'interrupted')
    expect(turnsOf(threadId)).toEqual([runId])
  }, 90_000)

  it('asks again about a thread that began while the device was taken off the other computers', async () => {
    const first = await begins(() => send(thread('First')))
    const { runs } = await asked(remove)
    fabric.network.plus.set(owner.endpoint, { answers: { 'removal.confirm': { removals: [] } } })
    const release = owner.fake!.hold('removal.confirm')
    const everywhere = (fields: Record<string, unknown>) => remove({ ...fields, hosts: [{ host: 'office', grant: 4 }] })
    const again = asked(everywhere, { runs })
    await vi.waitFor(() => expect(owner.fake!.held('removal.confirm')).toBe(1))
    const second = await begins(() => send(thread('Second')))
    release()
    const { count, runs: both } = await again
    expect(count).toBe(2)
    expect(owner.mms.netEngine.status().devices).toHaveLength(1)
    for (const runId of [first, second]) expect(status(runId)).toBe('running')
    await everywhere({ running: { runs: both } })
    expect(owner.mms.netEngine.status().devices).toEqual([])
    for (const runId of [first, second]) await ends(runId, 'interrupted')
  }, 90_000)
})
