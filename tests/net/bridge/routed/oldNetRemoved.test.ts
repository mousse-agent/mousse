/**
 * A device removed from the account on another computer (a lost laptop), over two daemons linked by the older
 * networking: it is nobody's here from then on, so what it has going ends. This file goes with that networking.
 *
 * Inputs: the list that comes without the device, one that can't be read, and one that came while no daemon ran.
 */
import { afterEach, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../../../src/mms/MousseMainService'
import { ME } from '../../../../src/shared/accessByPerson'
import { mine, peopleOf } from '../../../access/people'
import { withWork } from '../../../access/theirWork'
import { linkedOverOldNet } from './oldNetFixture'
import { cleanupAll, cleanups } from './routerFixture'

afterEach(cleanupAll, 60_000)

it('removed on another computer, what it has going here ends, and its next call is refused', async () => {
  const { owner, caller, node, callerNode: laptop } = await linkedOverOldNet()
  const work = await withWork(owner, laptop)
  owner.net.runtime().identity.revoke(laptop)
  expect(peopleOf(owner).known(laptop)).toBe(false)
  expect([owner.net.access.mayStart(laptop), owner.net.access.mayLeave(laptop)]).toEqual([false, false])
  work.finish()
  await work.ended()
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
  const { owner, callerNode: laptop } = await linkedOverOldNet()
  const work = await withWork(owner, laptop)
  const people = peopleOf(owner)
  const kept = vi.spyOn(people, 'forget').mockImplementation(() => undefined)
  owner.net.runtime().identity.revoke(laptop)
  expect(kept).toHaveBeenCalled()
  mine(people, laptop)
  work.finish()
  const homeDir = owner.homeDir
  await owner.stop()
  const again = await MousseMainService.create({ homeDir, repoRoot: homeDir, headless: true })
  cleanups.push(() => again.stop())
  await again.start()
  await vi.waitFor(() => expect(peopleOf(again).known(laptop)).toBe(false), { timeout: 15_000 })
  await work.ended(again)
}, 90_000)
