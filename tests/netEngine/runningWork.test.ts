/**
 * Lowering what a device may do here, or removing it, while threads it started still run here, between two real profile
 * services paired over the fake network. Asked for with `running: 'ask'`, as the Devices page does, the change is refused
 * with those threads and nothing is saved; the person's answer, about exactly those threads, then either lets them end in
 * the access they began with or stops them. What a thread handed on to a subagent is part of it. A thread this computer's
 * own person runs, and a change that takes nothing from a running one, ask nothing. What the device left in a queue
 * starts in what it may do by then, or not at all once it only views threads.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { testHarness } from '../../src/mms/run/testkit/harness'
import { accessPreset } from '../../src/shared/net/accessPresets'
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
    await policy('full')
  }, 60_000)

  type Then = 'finish' | 'stop'
  const change = (fields: Record<string, unknown>) => owner.dispatch('bridge.policy', { node, ...fields }, true)
  const remove = (fields: Record<string, unknown> = {}) => owner.dispatch('netEngine.remove', { node, ...fields }, true)
  const policy = (id: 'view' | 'work' | 'full') => change({ blocked: false, ...accessPreset(id).fields })
  /** What `act` is refused with when it asks: how many threads, which ones, and the only one's name. */
  const asked = async (act: (fields: Record<string, unknown>) => Promise<unknown>, running: unknown = 'ask') => {
    const refusal = await act({ running }).then(() => undefined, (error: { code: string; details: { count: number; runs: string; name?: string } }) => error)
    expect(refusal).toMatchObject({ code: 'work_running' })
    return refusal!.details
  }
  /** Asked, and answered with `then`. */
  const answer = async (act: (fields: Record<string, unknown>) => Promise<unknown>, then: Then) =>
    act({ running: { then, runs: (await asked(act)).runs } })
  const lower = (id: 'view' | 'work') => (fields: Record<string, unknown>) => change({ ...accessPreset(id).fields, ...fields })
  const off = (fields: Record<string, unknown>) => change({ blocked: true, ...fields })

  const stored = () => owner.mms.net.runtime().policy.saved(node)
  const status = (runId: string) => owner.mms.runEngine.getRun(runId)!.status
  const ends = async (runId: string, as: string) => {
    held.get(runId)!()
    await vi.waitFor(() => expect(status(runId)).toBe(as), { timeout: 15_000 })
  }
  const thread = (name: string) => {
    const { id } = owner.mms.threads.createThread(name)
    owner.mms.orchestrator.setThreadPermissionMode(id, 'full')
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

  it('asks with the thread’s name and changes nothing; then lets it finish in the access it began with', async () => {
    const runId = await begins(() => send(thread('Fix the login')))
    expect(owner.mms.orchestrator.runPermissionMode(runId)).toBe('full')
    const before = stored()
    for (const fields of [accessPreset('work').fields, accessPreset('view').fields, { maxPermissionMode: 'accept_edits' }, { work: false }, { blocked: true }])
      expect(await asked((running) => change({ ...fields, ...running }))).toMatchObject({ count: 1, name: 'Fix the login' })
    expect(stored()).toEqual(before)

    await answer(lower('work'), 'finish')
    expect(stored()).toMatchObject(accessPreset('work').fields)
    expect(status(runId)).toBe('running')
    // It was let finish: only what would stop it is asked about again.
    await change({ work: false, running: 'ask' })
    await asked(off)
    await ends(runId, 'completed')
  }, 60_000)

  it('stops what the device runs, and leaves what this computer’s own person runs', async () => {
    const mine = await begins(() => send(thread('My own'), { from: owner }))
    // Only its own person's: nothing to ask.
    await lower('work')({ running: 'ask' })
    await policy('full')

    const one = await begins(() => send(thread('One')))
    const two = await begins(() => send(thread('Two')))
    expect(await asked(lower('work'))).toMatchObject({ count: 2 })
    await answer(lower('work'), 'stop')
    await ends(one, 'interrupted')
    await ends(two, 'interrupted')
    expect(stored()).toMatchObject(accessPreset('work').fields)
    expect(status(mine)).toBe('running')
    await ends(mine, 'completed')
  }, 60_000)

  it.each(['finish', 'stop'] as const)('asks again when another thread began while the person was choosing %s', async (then) => {
    const one = await begins(() => send(thread('One')))
    const { runs } = await asked(lower('view'))
    const two = await begins(() => send(thread('Two')))
    const again = await asked(lower('view'), { then, runs })
    expect(again.count).toBe(2)
    expect(stored()).toMatchObject(accessPreset('full').fields)
    expect([status(one), status(two)]).toEqual(['running', 'running'])
    // One that ended by itself meanwhile needs no new answer.
    await ends(two, 'completed')
    await lower('view')({ running: { then, runs: again.runs } })
    expect(stored()).toMatchObject(accessPreset('view').fields)
    await ends(one, then === 'stop' ? 'interrupted' : 'completed')
  }, 60_000)

  it('counts what its thread handed to a subagent as that thread, and stops it', async () => {
    const lead = thread('Lead')
    const helper = await begins(() => send(lead, { content: 'Hand it on.' }))
    await vi.waitFor(() => expect(owner.mms.runEngine.getActiveRun(lead)).toBeFalsy(), { timeout: 15_000 })
    expect(owner.mms.runEngine.getRun(helper)!.threadId).not.toBe(lead)
    expect(await asked(lower('view'))).toMatchObject({ count: 1, name: 'Lead' })
    await answer(lower('view'), 'stop')
    await ends(helper, 'interrupted')
    // Nor does the end of its subagent wake it.
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    expect(turnsOf(lead)).toEqual([])
  }, 60_000)

  it('turning the device off stops them, and can’t let them finish', async () => {
    const runId = await begins(() => send(thread('Off')))
    const { runs } = await asked(off)
    await expect(off({ running: { then: 'finish', runs } })).rejects.toMatchObject({ code: 'bad_request' })
    expect(stored().blocked).toBe(false)
    await off({ running: { then: 'stop', runs } })
    await ends(runId, 'interrupted')
  }, 60_000)

  it('a thread that stays within the new access is not asked about', async () => {
    const threadId = thread('Small')
    owner.mms.orchestrator.setThreadPermissionMode(threadId, 'accept_edits')
    const runId = await begins(() => send(threadId))
    await lower('work')({ running: 'ask' })
    expect(stored()).toMatchObject(accessPreset('work').fields)
    await ends(runId, 'completed')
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

  it('a message it left in the queue starts in what it may do by then', async () => {
    const { runId } = await withQueue()
    await answer(lower('work'), 'finish')
    const next = await begins(() => held.get(runId)!())
    expect(owner.mms.orchestrator.runPermissionMode(next)).toBe('accept_edits')
    await ends(next, 'completed')
  }, 60_000)

  it('a message it left in the queue never starts once it only views threads', async () => {
    const { threadId, runId } = await withQueue()
    await answer(lower('view'), 'finish')
    expect(owner.mms.orchestrator.listQueue(threadId)).toEqual([])
    await ends(runId, 'completed')

    // Also one still waiting there when its turn comes, as after a restart.
    await policy('full')
    const late = await withQueue()
    const { orchestrator } = owner.mms
    const now = orchestrator.remoteSenderPolicy!
    orchestrator.remoteSenderPolicy = (sender) => ({ ...now(sender), work: false })
    try {
      await ends(late.runId, 'completed')
      await vi.waitFor(() => expect(orchestrator.listQueue(late.threadId)).toEqual([]), { timeout: 15_000 })
      // The person here goes on in that thread as always.
      const mine = await begins(() => send(late.threadId, { from: owner }))
      expect(turnsOf(late.threadId)).toEqual([late.runId, mine])
      await ends(mine, 'completed')
    } finally {
      orchestrator.remoteSenderPolicy = now
    }
  }, 60_000)

  it.each(['finish', 'stop'] as const)('removing the device asks first, then: %s', async (then) => {
    const { threadId, runId } = await withQueue()
    expect(await asked(remove)).toMatchObject({ count: 1, name: 'Queue' })
    expect(owner.mms.netEngine.status().devices).toHaveLength(1)
    expect(status(runId)).toBe('running')

    await answer(remove, then)
    expect(owner.mms.netEngine.status().devices).toEqual([])
    // Nothing it left waiting starts either way.
    expect(owner.mms.orchestrator.listQueue(threadId)).toEqual([])
    await ends(runId, then === 'stop' ? 'interrupted' : 'completed')
    expect(turnsOf(threadId)).toEqual([runId])
  }, 90_000)

  it('asks again about a thread that began while the device was taken off the other computers', async () => {
    const first = await begins(() => send(thread('First')))
    const { runs } = await asked(remove)
    fabric.network.plus.set(owner.endpoint, { answers: { 'removal.confirm': { removals: [] } } })
    const release = owner.fake!.hold('removal.confirm')
    const everywhere = (fields: Record<string, unknown>) => remove({ ...fields, hosts: [{ host: 'office', grant: 4 }] })
    const again = asked(everywhere, { then: 'stop', runs })
    await vi.waitFor(() => expect(owner.fake!.held('removal.confirm')).toBe(1))
    const second = await begins(() => send(thread('Second')))
    release()
    const { count, runs: both } = await again
    expect(count).toBe(2)
    expect(owner.mms.netEngine.status().devices).toHaveLength(1)
    for (const runId of [first, second]) expect(status(runId)).toBe('running')
    await everywhere({ running: { then: 'stop', runs: both } })
    expect(owner.mms.netEngine.status().devices).toEqual([])
    for (const runId of [first, second]) await ends(runId, 'interrupted')
  }, 90_000)

  it('no longer using the device asks nothing about what it runs here', async () => {
    const runId = await begins(() => send(thread('Stays')))
    await remove({ direction: 'out', running: 'ask' })
    expect(status(runId)).toBe('running')
    await ends(runId, 'completed')
    await remove()
  }, 60_000)
})
