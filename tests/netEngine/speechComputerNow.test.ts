/** The computer chosen to run speech, after its pairing ends and after it is paired again (which gives it a new id). */
import { afterAll, describe, expect, it } from 'vitest'
import { Fabric, eventually, type Computer } from './checks/harness'

describe('a computer chosen for speech', () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 120_000)

  const computer = (name: string, port: number): Promise<Computer> => {
    const identity = Buffer.from(`endpoint-${name}`).toString('hex')
    fabric.network.routes.set(identity, [`tcp://192.168.77.${port % 100}:${port}`])
    fabric.network.ports.set(identity, port)
    return fabric.computer(name)
  }

  it('is known to be gone once its pairing is removed, not while networking is off, and is found again under its new id', async () => {
    const [desk, studio, laptop] = [await computer('speech-desk', 47101), await computer('speech-studio', 47102), await computer('speech-laptop', 47103)]
    const where = async (saved: { node: string; device?: string }) => (await desk.dispatch('speech.remote.where', { computers: [saved] }, true)).computers[0]
    const { ownerOnCaller: node, callerOnOwner } = await fabric.pair(studio, desk)
    const { device } = await eventually(async () => {
      const found = await where({ node })
      expect(found).toEqual({ node, now: node, device: expect.stringMatching(/^cmp_/) })
      return found
    })

    await desk.dispatch('netEngine.disable', {}, true)
    expect((await where({ node })).now).toBe(node)
    await desk.dispatch('netEngine.enable', {}, true)

    await desk.dispatch('netEngine.remove', { node }, true)
    await studio.dispatch('netEngine.remove', { node: callerOnOwner }, true)
    await eventually(async () => expect((await where({ node, device })).now).toBeNull())
    const said = await desk.dispatch('speech.remote.call', { node, method: 'speech.warm', params: { kind: 'dictation' } }, true).then(() => undefined, (error: Error) => error)
    expect(said).toMatchObject({ code: 'unknown_computer', message: expect.stringContaining('Settings, Speech') })
    expect(said!.message).not.toMatch(/thread/i)

    // Another computer is not it.
    await fabric.pair(laptop, desk)
    expect((await where({ node, device })).now).toBeNull()

    const { ownerOnCaller: again } = await fabric.pair(studio, desk)
    expect(again).not.toBe(node)
    await eventually(async () => expect((await where({ node, device })).now).toBe(again))
  }, 120_000)
})
