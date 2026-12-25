/** Whose speech requests this computer may pass on to the computer that runs speech for it, by what the real services say of the device. */
import { afterAll, expect, it } from 'vitest'
import type { EnginePeerStore } from '../../src/mms/netEngine/store'
import { Fabric, eventually, type Computer } from './checks/harness'

const fabric = new Fabric()
afterAll(() => fabric.close(), 120_000)

it('takes only a phone of mine for a phone, never my other computer, so a request is passed on once at most', async () => {
  const [studio, desk] = [await fabric.computer('speech-asked'), await fabric.computer('speech-asker')]
  const { callerOnOwner, ownerOnCaller } = await fabric.pair(studio, desk)
  /** Who the window of Studio is told is asking, when Desk asks for the speech settings. */
  const asker = async () => {
    const answer = desk.dispatch('speech.remote.call', { node: ownerOnCaller, method: 'speech.options', params: { kind: 'readAloud' } }, true)
    answer.catch(() => undefined)
    const [{ id }] = await eventually(async () => {
      const { jobs } = await studio.dispatch('speech.host.wait', {}, true)
      expect(jobs).toHaveLength(1)
      return jobs
    }) as Array<{ id: string }>
    const { job } = await studio.dispatch('speech.host.take', { id }, true)
    await studio.dispatch('speech.host.finish', { id, result: { ok: true } }, true)
    await answer
    return job.from
  }
  expect(await asker()).toEqual({ node: callerOnOwner, computer: true, owner: true })

  peersOf(studio).update(callerOnOwner, { deviceKind: 'phone' })
  expect(await asker()).toEqual({ node: callerOnOwner, computer: false, owner: true })

  // Somebody else's work never leaves, their phone's either.
  await studio.dispatch('people.place', { device: callerOnOwner, whose: { name: 'Sam', level: 'full' } }, true)
  expect(await asker()).toEqual({ node: callerOnOwner, computer: true })
}, 120_000)

const peersOf = (computer: Computer): EnginePeerStore =>
  (computer.mms.netEngine as unknown as { started: { peers: EnginePeerStore } }).started.peers
