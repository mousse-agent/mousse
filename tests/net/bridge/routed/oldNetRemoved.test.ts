/**
 * A device removed from the account on another computer (a lost laptop), over two daemons linked by the older
 * networking: it is nobody's here from then on, so what it has going ends. This file goes with that networking.
 *
 * Inputs: the list that comes without the device, one that can't be read, and one that came while no daemon ran.
 */
import { afterEach, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../../../src/mms/MousseMainService'
import { endsOf } from '../../../../src/mms/access/revokePerson'
import { testHarness } from '../../../../src/mms/run/testkit/harness'
import { ME } from '../../../../src/shared/accessByPerson'
import { mine, peopleOf } from '../../../access/people'
import { PI } from '../../../run/phase6Fixture'
import { ScriptedPi } from '../../../run/subagentWorld'
import { linkedOverOldNet } from './oldNetFixture'
import { cleanupAll, cleanups } from './routerFixture'

const NOTHING = { turns: 0, messages: 0, goals: 0, schedules: 0, terminals: 0 }
afterEach(cleanupAll, 60_000)

/** Two computers, and what the caller, one of the owner's own, has going at the owner: a goal's turn, a schedule and a waiting message. */
async function withWork() {
  const t = await linkedOverOldNet()
  const { owner, callerNode: laptop } = t
  let finish = () => {}
  const turn = new Promise<string>((resolve) => { finish = () => resolve('Done.') })
  cleanups.push(finish)
  await owner.start()
  owner.settings.set({ provider: PI })
  owner.orchestrator.setHarness(testHarness({ adapters: [new ScriptedPi(() => turn)], profileHome: owner.getProfileHomeDir() }))
  const goal = owner.threads.createThread('Goal').id
  owner.orchestrator.threadGoal(goal, 'set', laptop, 'Wait.')
  await vi.waitFor(() => expect(owner.runEngine.listRuns(goal)[0]?.status).toBe('running'), { timeout: 15_000 })
  await owner.orchestrator.send('Wait.', false, { threadId: goal, source: 'gui', starter: laptop, forceQueue: true, awaitMode: 'ack' })
  owner.scheduled.createJob({ name: 'Report', prompt: 'Go.', schedule: { kind: 'interval', minutes: 60 }, threadId: goal, starter: laptop } as never)
  expect(endsOf(owner, [laptop])).toEqual({ turns: 1, messages: 1, goals: 1, schedules: 1, terminals: 0 })
  return { ...t, laptop, finish }
}

it('removed on another computer, what it has going here ends, and its next call is refused', async () => {
  const { owner, caller, node, laptop, finish } = await withWork()
  owner.net.runtime().identity.revoke(laptop)
  expect(peopleOf(owner).known(laptop)).toBe(false)
  expect([owner.net.access.mayStart(laptop), owner.net.access.mayLeave(laptop)]).toEqual([false, false])
  finish()
  await vi.waitFor(() => expect(endsOf(owner, [laptop])).toEqual(NOTHING), { timeout: 15_000 })
  await expect(caller.net.request('bridge.call', { node, method: 'threads.list', params: {} })).rejects.toBeDefined()
}, 90_000)

it('a list that can’t be read removes nobody', async () => {
  const { owner, callerNode: laptop } = await linkedOverOldNet()
  const { identity } = owner.net.runtime()
  vi.spyOn(identity, 'verifySigned').mockImplementation(() => { throw new Error('unreadable') })
  identity.revoke(laptop)
  expect(peopleOf(owner).personOf(laptop).id).toBe(ME)
}, 90_000)

it('removed while no daemon ran here, it is nobody’s at the next start', async () => {
  const { owner, laptop, finish } = await withWork()
  const people = peopleOf(owner)
  const kept = vi.spyOn(people, 'forget').mockImplementation(() => undefined)
  owner.net.runtime().identity.revoke(laptop)
  expect(kept).toHaveBeenCalled()
  mine(people, laptop)
  finish()
  const homeDir = owner.homeDir
  await owner.stop()
  const again = await MousseMainService.create({ homeDir, repoRoot: homeDir, headless: true })
  cleanups.push(() => again.stop())
  await again.start()
  await vi.waitFor(() => {
    expect(peopleOf(again).known(laptop)).toBe(false)
    expect(endsOf(again, [laptop])).toEqual(NOTHING)
  }, { timeout: 15_000 })
}, 90_000)
