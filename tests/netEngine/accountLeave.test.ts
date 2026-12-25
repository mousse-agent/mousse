/**
 * Remove of a device of this owner's Mousse ID: the server takes it off that first, then what is left here ends, what
 * was paired by hand too, and nothing links the two again. When the server does not, nothing changes. Two engines, each
 * with the account's list as its helper applies it.
 */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { eventually as waitFor, rowFor, type Computer } from './checks/harness'
import { Account, computer, crashOnce, device, fabricOf, peersOf, sleep, stored } from './linkStateKit'

vi.hoisted(() => {
  Object.assign(process.env, { MOUSSE_NET_ENGINE_PAIRING_RETRY_MS: '150', MOUSSE_NET_ENGINE_TELL_REMOVED_MS: '200' })
})

const eventually = (check: () => void) => waitFor(check, 10_000)
const LEAVE = 'account.device.remove'

describe('Remove of a device of the Mousse ID', { timeout: 60_000 }, () => {
  const fabric = fabricOf()
  fabric.network.features!.push('account-computers')
  const accounts: Account[] = []
  afterEach(() => accounts.splice(0).forEach((account) => account.end()))
  afterAll(() => fabric.close(), 60_000)

  const nodeOf = (on: Computer, other: Computer) => rowFor(on, other)!.localId
  const listed = (on: Computer) => on.mms.netEngine.status().devices.map(({ node }) => node)
  const letIn = (on: Computer) => fabric.network.grantsAt(on.endpoint).map(({ caller }) => caller)
  const asked = (on: Computer) => on.fake!.requests.filter(({ op }) => op === LEAVE).length
  const remove = (on: Computer, node: string) => on.dispatch('netEngine.remove', { node }, true)
  const opens = (from: Computer, on: Computer) => from.dispatch('projects.open', { node: nodeOf(from, on), path: fabric.folder() })

  /** Both computers are on the Mousse ID, paired by hand before that or not. */
  async function linked(name: string, byHand: boolean) {
    const desk = await computer(fabric, `${name}-desk`), attic = await computer(fabric, `${name}-attic`)
    if (byHand) await fabric.pair(desk, attic)
    const account = new Account(fabric.network, [desk, attic])
    accounts.push(account)
    await eventually(() => {
      for (const [on, other] of [[desk, attic], [attic, desk]] as const)
        expect(rowFor(on, other)).toMatchObject(byHand ? { state: 'connected' } : { state: 'connected', source: 'account' })
    })
    if (byHand) await eventually(() => expect(device(desk, nodeOf(desk, attic))?.onAccount).toBe(true))
    return { desk, attic, account }
  }

  /** `on` neither lists `other` nor lets it in or calls it, and stays so: also after a restart, and with new lists. */
  async function staysGone(on: Computer, other: Computer) {
    const gone = () => {
      expect(listed(on)).toEqual([])
      expect(letIn(on)).not.toContain(other.endpoint)
      expect(fabric.network.peersOf(on.endpoint)).not.toContain(other.endpoint)
    }
    await eventually(gone)
    await fabric.restartEngine(on)
    accounts.at(-1)!.answers()
    on.fake!.emit({ ev: 'account' })
    await sleep(500)
    gone()
  }

  it.each([
    ['linked by it alone', false],
    ['also paired by hand', true]
  ])('takes a computer off it, %s, and nothing links the two again', async (_, byHand) => {
    const { desk, attic } = await linked(byHand ? 'both' : 'only', byHand)
    await remove(desk, nodeOf(desk, attic))
    expect(fabric.network.takenOff).toContain(attic.endpoint)
    await eventually(() => {
      expect(listed(attic)).toEqual([])
      expect(letIn(attic)).not.toContain(desk.endpoint)
    })
    await staysGone(desk, attic)
  })

  it.each([
    ['linked by it alone', false],
    ['also paired by hand', true]
  ])('says why and changes nothing when the server can’t be reached, %s', async (_, byHand) => {
    const { desk, attic } = await linked(byHand ? 'away-both' : 'away-only', byHand)
    const node = nodeOf(desk, attic)
    await desk.dispatch('bridge.policy', { node, blocked: false, terminal: true }, true)
    const before = stored(desk, node)
    desk.fake!.refuse(LEAVE, 'unreachable')
    await expect(remove(desk, node)).rejects.toMatchObject({ message: expect.stringMatching(/ is still here: this computer can't reach your Mousse ID now\. Try again when it is online\.$/) })
    // Its name may come in meanwhile.
    expect(stored(desk, node)).toEqual({ ...before, name: expect.any(String) })
    expect(letIn(desk)).toContain(attic.endpoint)
    await eventually(() => expect(attic.mms.netEngine.online(nodeOf(attic, desk))).toBe(true))
    expect(await opens(attic, desk)).toBeTruthy()
    // The next start has nothing to go on with.
    await fabric.restartEngine(desk)
    accounts.at(-1)!.answers()
    await sleep(300)
    expect(listed(desk)).toEqual([node])
  })

  it.each([
    ['before the server answered', 'no'],
    ['right after the server took it off', 'yes']
  ])('ends what was paired by hand at the next start when this computer stops %s', async (_, answered) => {
    const { desk, attic, account } = await linked(`cut-${answered}`, true)
    const node = nodeOf(desk, attic)
    if (answered === 'yes') {
      const hit = crashOnce(desk, 'left-account')
      void remove(desk, node).catch(() => undefined)
      await eventually(() => expect(hit()).toBe(true))
      expect(letIn(desk)).toContain(attic.endpoint)
    } else {
      desk.fake!.hold(LEAVE)
      void remove(desk, node).catch(() => undefined)
      await eventually(() => expect(desk.fake!.held(LEAVE)).toBe(1))
      expect(stored(desk, node)).toMatchObject({ state: 'connected', leaving: 'asking' })
    }
    fabric.network.listUnread.add(desk.endpoint)
    await fabric.restartEngine(desk)
    // What was paired by hand is over before the server is reached.
    await eventually(() => expect(letIn(desk)).not.toContain(attic.endpoint))
    await expect(opens(attic, desk)).rejects.toBeDefined()
    account.answers()
    fabric.network.listUnread.delete(desk.endpoint)
    await eventually(() => expect(fabric.network.takenOff).toContain(attic.endpoint))
    await staysGone(desk, attic)
  })

  it.each([
    ['linked by it alone', false],
    ['also paired by hand', true]
  ])('refuses a Remove that another computer asks for, and changes nothing, %s', async (_, byHand) => {
    const { desk, attic } = await linked(byHand ? 'other-both' : 'other-only', byHand)
    const node = nodeOf(desk, attic)
    const before = stored(desk, node)
    // Ending only the pairing made by hand would tell that person it is gone, and the Mousse ID links it again.
    await expect(desk.mms.netEngine.removeDevice(node)).rejects.toMatchObject({ details: { reason: 'managed_by_account' } })
    expect(asked(desk)).toBe(0)
    expect(stored(desk, node)).toEqual({ ...before, name: expect.any(String) })
    expect(listed(desk)).toEqual([node])
  })

  it('removes a computer that is on no Mousse ID with nobody asked but the helper', async () => {
    const desk = await computer(fabric, 'hand-desk'), attic = await computer(fabric, 'hand-attic')
    await fabric.pair(desk, attic)
    desk.fake!.refuse(LEAVE, 'no_list')
    await remove(desk, nodeOf(desk, attic))
    expect(fabric.network.takenOff).not.toContain(attic.endpoint)
    expect(listed(desk)).toEqual([])
    expect(letIn(desk)).toEqual([])
  })
})
