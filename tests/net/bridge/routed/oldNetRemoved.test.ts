/**
 * A device removed from the account on another computer (a lost laptop), over two daemons linked by the older
 * networking: it may do nothing here from then on, so what it has going ends. This file goes with that networking.
 *
 * Inputs: the list that comes without the device, one that can't be read, one that came while no daemon ran, and a
 * removal whose clean-up a stop cut short.
 */
import { dirname } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../../../src/mms/MousseMainService'
import { endsOf } from '../../../../src/mms/access/revokeDevice'
import { allow, modesOf } from '../../../access/modes'
import { withWork } from '../../../access/theirWork'
import { linkedOverOldNet } from './oldNetFixture'
import { cleanupAll, cleanups } from './routerFixture'

afterEach(cleanupAll, 60_000)

/** Stops `mms` and starts Mousse again on the same data. */
async function restarted(mms: MousseMainService): Promise<MousseMainService> {
  // `<home>/profiles/<id>`
  const homeDir = dirname(dirname(mms.getProfileHomeDir()))
  const threads = mms.threads.listAllThreads().map((thread) => thread.id)
  await mms.stop()
  const again = await MousseMainService.create({ homeDir, repoRoot: homeDir, headless: true })
  cleanups.push(() => again.stop())
  expect(again.threads.listAllThreads().map((thread) => thread.id)).toEqual(threads)
  await again.start()
  return again
}

it('removed on another computer, what it has going here ends, and its next call is refused', async () => {
  const { owner, caller, node, callerNode: laptop } = await linkedOverOldNet()
  const work = await withWork(owner, laptop)
  owner.net.runtime().identity.revoke(laptop)
  expect(modesOf(owner).has(laptop)).toBe(false)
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
  expect(modesOf(owner).of(laptop).level).toBe('full')
}, 90_000)

it('removed while no daemon ran here, it may do nothing from the next start on', async () => {
  const { owner, callerNode: laptop } = await linkedOverOldNet()
  const work = await withWork(owner, laptop)
  const devices = modesOf(owner)
  const kept = vi.spyOn(devices, 'forget').mockImplementation(() => undefined)
  owner.net.runtime().identity.revoke(laptop)
  expect(kept).toHaveBeenCalled()
  allow(devices, laptop, 'full')
  work.finish()
  const again = await restarted(owner)
  await vi.waitFor(() => expect(modesOf(again).has(laptop)).toBe(false), { timeout: 15_000 })
  await work.ended(again)
}, 90_000)

it('removed just before a stop, with nothing ended yet, what it had going ends at the next start', async () => {
  const { owner, callerNode: laptop } = await linkedOverOldNet()
  const work = await withWork(owner, laptop)
  vi.spyOn(owner.net.runtime().access, 'revokeDevice').mockResolvedValue()
  owner.net.runtime().identity.revoke(laptop)
  expect(modesOf(owner).has(laptop)).toBe(false)
  expect(endsOf(owner, [laptop])).toMatchObject({ goals: 1, schedules: 1 })
  work.finish()
  const again = await restarted(owner)
  await work.ended(again)
}, 90_000)
