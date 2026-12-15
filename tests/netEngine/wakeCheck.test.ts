/**
 * After a wake (resume, unlock, a network change) each computer that looks online is checked: a link dead on the other
 * side is dropped and dialled again at once, and one that answers still catches up (lists read again, the threads in
 * view checked against their owner), with the computer marked as catching up meanwhile.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import { eventually, Fabric } from './checks/harness'

describe('the wake check', () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 60_000)

  it('catches up through a link that answers, drops and redials one that does not, and checks each computer once', async () => {
    const laptop = await fabric.computer('laptop')
    const pc = await fabric.computer('pc')
    const { callerOnOwner: pcOnLaptop, ownerOnCaller: laptopOnPc } = await fabric.pair(laptop, pc)
    await fabric.connect(pc, laptopOnPc)
    await fabric.connect(laptop, pcOnLaptop)
    await eventually(() => expect(laptop.mms.netEngine.computerStatus(pcOnLaptop)?.kind).toBe('online'))

    const engine = laptop.mms.netEngine
    const bridge = (laptop.mms as unknown as {
      bridge: { peerCatchUp(node: NodeId): Promise<void>; lists: { catchUp(node: NodeId): void }; router: { recheck(node: NodeId): Promise<void> } }
    }).bridge
    const caughtUp = vi.spyOn(bridge, 'peerCatchUp')
    const listsAgain = vi.spyOn(bridge.lists, 'catchUp')
    const rechecked = vi.spyOn(bridge.router, 'recheck')
    const marks: Array<number | undefined> = []
    engine.statuses.onChange((node, status) => {
      if (node === pcOnLaptop) marks.push(status?.catchingUpSince)
    })

    // It answers: the catch-up runs anyway, and the mark comes and goes.
    expect(engine.wake().checked).toBe(1)
    // Unlock and a network change right after resume check nobody again.
    expect(engine.wake().checked).toBe(0)
    await eventually(() => expect(caughtUp).toHaveBeenCalledWith(pcOnLaptop))
    await eventually(() => expect(listsAgain).toHaveBeenCalledWith(pcOnLaptop))
    expect(rechecked).toHaveBeenCalledWith(pcOnLaptop)
    await eventually(() => expect(engine.computerStatus(pcOnLaptop)?.catchingUpSince).toBeUndefined())
    expect(marks.some((since) => since !== undefined)).toBe(true)
    expect(engine.computerStatus(pcOnLaptop)?.kind).toBe('online')

    // The PC lost the link while the laptop slept: nothing crosses, yet the laptop's link still looks up.
    caughtUp.mockClear()
    const dialled = vi.spyOn(engine, 'dial')
    fabric.network.tap = () => 'drop'
    ;(engine as unknown as { wakeChecks: Map<NodeId, number> }).wakeChecks.clear()
    expect(engine.wake().checked).toBe(1)
    await eventually(() => expect(dialled).toHaveBeenCalledWith(pcOnLaptop), 10_000)
    expect(caughtUp).not.toHaveBeenCalled()
    expect(engine.computerStatus(pcOnLaptop)?.kind).not.toBe('online')

    // The PC is back: the dial brings the link up, and the usual catch-up runs.
    fabric.network.tap = undefined
    await engine.dial(pcOnLaptop)
    await eventually(() => expect(engine.computerStatus(pcOnLaptop)?.kind).toBe('online'), 10_000)
  }, 60_000)

  it('never marks a computer that was offline before the wake', async () => {
    const laptop = await fabric.computer('laptop2')
    const pc = await fabric.computer('pc2')
    const { callerOnOwner: pcOnLaptop } = await fabric.pair(laptop, pc)
    fabric.network.cut(laptop.endpoint, pc.endpoint)
    await eventually(() => expect(laptop.mms.netEngine.computerStatus(pcOnLaptop)?.kind).not.toBe('online'))
    expect(laptop.mms.netEngine.wake().checked).toBe(0)
    expect(laptop.mms.netEngine.computerStatus(pcOnLaptop)?.catchingUpSince).toBeUndefined()
  }, 60_000)
})
