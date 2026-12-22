/**
 * Lowering what a device may do here while threads it started still run here, between two real profile services paired
 * over the fake network. Asked for with `running: 'ask'`, as the Devices page does, the change is refused with those
 * threads and nothing is saved; the person's choice then either lets them end in the access they began with or stops
 * them. A thread this computer's own person runs, and a change that takes nothing from a running one, ask nothing. What
 * the device left in a queue starts in what it may do by then.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { accessPreset } from '../../src/shared/net/accessPresets'
import { qualifyId } from '../../src/shared/threadRef'
import type { NodeId } from '../../src/shared/net'
import { scriptTurns } from '../net/bridge/routed/routerFixture'
import { Fabric, type Computer } from './checks/harness'

describe('lowering a device while its threads run here', () => {
  const fabric = new Fabric()
  let owner: Computer, laptop: Computer, node: NodeId, host: NodeId
  /** Lets each held turn end, by its run. */
  const held = new Map<string, () => void>()

  beforeAll(async () => {
    owner = await fabric.computer('running-owner')
    laptop = await fabric.computer('running-laptop'.padEnd(23, '-'))
    ;({ callerOnOwner: node, ownerOnCaller: host } = await fabric.pair(owner, laptop))
    await fabric.connect(laptop, host)
    // Turns run here for real, at a scripted provider.
    await owner.mms.start()
    scriptTurns(owner.mms, ({ runId }) => new Promise((resolve) => held.set(runId, () => resolve('Done.'))))
  }, 120_000)
  afterAll(async () => {
    for (const end of held.values()) end()
    await fabric.close()
  }, 60_000)
  beforeEach(() => policy('full'))

  const change = (fields: Record<string, unknown>) => owner.dispatch('bridge.policy', { node, ...fields }, true)
  const policy = (id: 'view' | 'work' | 'full') => change({ blocked: false, ...accessPreset(id).fields })
  const stored = () => owner.mms.net.runtime().policy.saved(node)
  const status = (runId: string) => owner.mms.runEngine.getRun(runId)!.status
  const ends = (runId: string, as: string) => vi.waitFor(() => expect(status(runId)).toBe(as), { timeout: 15_000 })
  const thread = (name: string) => {
    const { id } = owner.mms.threads.createThread(name)
    owner.mms.orchestrator.setThreadPermissionMode(id, 'full')
    return id
  }
  let sent = 0
  /** A person writes in a thread here: on the laptop, or on this computer itself. */
  const send = (threadId: string, from = laptop) =>
    from.dispatch('orchestrator.send', {
      threadId: from === laptop ? qualifyId(host, threadId) : threadId, content: 'Go.', mode: 'agent', clientRequestId: `sent-${++sent}`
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
    for (const lower of [accessPreset('work').fields, accessPreset('view').fields, { maxPermissionMode: 'accept_edits' }, { work: false }, { blocked: true }])
      await expect(change({ ...lower, running: 'ask' })).rejects.toMatchObject({ code: 'work_running', details: { count: 1, name: 'Fix the login' } })
    expect(stored()).toEqual(before)

    await change({ ...accessPreset('work').fields, running: 'finish' })
    expect(stored()).toMatchObject(accessPreset('work').fields)
    expect(status(runId)).toBe('running')
    // It was let finish: only what would stop it is asked about again.
    await change({ work: false, running: 'ask' })
    await expect(change({ blocked: true, running: 'ask' })).rejects.toMatchObject({ code: 'work_running' })
    held.get(runId)!()
    await ends(runId, 'completed')
  }, 60_000)

  it('stops what the device runs, and leaves what this computer’s own person runs', async () => {
    const mine = await begins(() => send(thread('My own'), owner))
    // Only its own person's: nothing to ask.
    await change({ ...accessPreset('work').fields, running: 'ask' })
    await policy('full')

    const one = await begins(() => send(thread('One')))
    const two = await begins(() => send(thread('Two')))
    await expect(change({ ...accessPreset('work').fields, running: 'ask' })).rejects.toMatchObject({ code: 'work_running', details: { count: 2 } })
    await change({ ...accessPreset('work').fields, running: 'stop' })
    held.get(one)!()
    held.get(two)!()
    await ends(one, 'interrupted')
    await ends(two, 'interrupted')
    expect(stored()).toMatchObject(accessPreset('work').fields)
    expect(status(mine)).toBe('running')
    held.get(mine)!()
    await ends(mine, 'completed')
  }, 60_000)

  it('turning the device off stops them, and can’t let them finish', async () => {
    const runId = await begins(() => send(thread('Off')))
    await expect(change({ blocked: true, running: 'finish' })).rejects.toMatchObject({ code: 'bad_request' })
    expect(stored().blocked).toBe(false)
    await change({ blocked: true, running: 'stop' })
    held.get(runId)!()
    await ends(runId, 'interrupted')
  }, 60_000)

  it('a thread that stays within the new access is not asked about', async () => {
    const threadId = thread('Small')
    owner.mms.orchestrator.setThreadPermissionMode(threadId, 'accept_edits')
    const runId = await begins(() => send(threadId))
    await change({ ...accessPreset('work').fields, running: 'ask' })
    expect(stored()).toMatchObject(accessPreset('work').fields)
    held.get(runId)!()
    await ends(runId, 'completed')
  }, 60_000)

  it('a message it left in the queue starts in what it may do by then', async () => {
    const threadId = thread('Queue')
    const runId = await begins(() => send(threadId))
    await send(threadId)
    await vi.waitFor(() => expect(owner.mms.orchestrator.listQueue(threadId)).toHaveLength(1))
    await change({ ...accessPreset('work').fields, running: 'finish' })
    const next = await begins(() => held.get(runId)!())
    expect(owner.mms.orchestrator.runPermissionMode(next)).toBe('accept_edits')
    held.get(next)!()
    await ends(next, 'completed')
  }, 60_000)
})
