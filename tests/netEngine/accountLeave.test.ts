/**
 * Remove of a device of this owner's Mousse ID: the server takes it off that first, then what is left here ends, what
 * was paired by hand too, and nothing links the two again. When the server refuses, nothing changes; without an answer
 * the Remove goes on until there is one. Two engines, each with the account's list as its helper applies it.
 */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { eventually as waitFor, rowFor, type Computer } from './checks/harness'
import { EngineHelper } from '../../src/mms/netEngine/helper/connections'
import { give, modeHere } from '../access/modes'
import { Account, computer, crashOnce, device, fabricOf, peersOf, sleep, stored } from './linkStateKit'

vi.hoisted(() => {
  Object.assign(process.env, {
    MOUSSE_NET_ENGINE_PAIRING_RETRY_MS: '150', MOUSSE_NET_ENGINE_TELL_REMOVED_MS: '1000',
    // One check presses Remove while the helper is down, so it is down for longer than a look takes (50 ms).
    MOUSSE_NET_ENGINE_HELPER_RESTART_FIRST_MS: '500'
  })
})

const eventually = (check: () => void) => waitFor(check, 10_000)
const LEAVE = 'account.device.remove'

describe('Remove of a device of the Mousse ID', { timeout: 60_000 }, () => {
  const fabric = fabricOf()
  fabric.network.features!.push('account-computers')
  const accounts: Account[] = []
  afterEach(() => {
    accounts.splice(0).forEach((account) => account.end())
    vi.restoreAllMocks()
  })
  afterAll(() => fabric.close(), 60_000)

  const nodeOf = (on: Computer, other: Computer) => rowFor(on, other)!.localId
  const listed = (on: Computer) => on.mms.netEngine.status().devices.map(({ node }) => node)
  const letIn = (on: Computer) => fabric.network.grantsAt(on.endpoint).map(({ caller }) => caller)
  const asked = (on: Computer) => on.fake!.requests.filter(({ op }) => op === LEAVE).length
  /** `on` holds a finished pairing with `other`, also beside one that is still being removed. */
  const pairedNow = (on: Computer, other: Computer) => peersOf(on).all().some((row) => row.endpoint === other.endpoint && row.state === 'connected')
  const remove = (on: Computer, node: string) => on.dispatch('netEngine.remove', { node }, true)
  const opens = (from: Computer, node: string) => from.dispatch('projects.open', { node, path: fabric.folder() })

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

  /**
   * What `on` keeps of `node`. A computer says where it can be reached only to one that may do something there. One paired
   * by hand may, and hears it just after they connect, so that is waited for. One linked by the Mousse ID alone starts Off.
   */
  async function kept(on: Computer, node: Parameters<typeof stored>[1], byHand: boolean) {
    if (byHand) await eventually(() => expect(stored(on, node)).toHaveProperty('reach'))
    return stored(on, node)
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
  ])('says why and changes nothing when the server refuses, %s', async (_, byHand) => {
    const { desk, attic } = await linked(byHand ? 'no-both' : 'no-only', byHand)
    const node = nodeOf(desk, attic)
    give(desk, node, 'full')
    const before = await kept(desk, node, byHand)
    const answer = desk.fake!.hold(LEAVE)
    const pressed = remove(desk, node)
    void pressed.catch(() => undefined)
    await eventually(() => expect(desk.fake!.held(LEAVE)).toBe(1))
    // It is served nothing from the press on, and keeps its mode.
    await expect(opens(attic, nodeOf(attic, desk))).rejects.toBeDefined()
    expect(modeHere(desk, node as never)).toMatchObject({ level: 'full' })
    desk.fake!.refuse(LEAVE, 'rate_limited')
    answer()
    await expect(pressed).rejects.toMatchObject({ message: expect.stringMatching(/ is still here: too many devices left your Mousse ID in the last hour\. Try again later\.$/) })
    // Its name may come in meanwhile.
    expect(stored(desk, node)).toEqual({ ...before, name: expect.any(String) })
    expect(letIn(desk)).toContain(attic.endpoint)
    await eventually(() => expect(attic.mms.netEngine.online(nodeOf(attic, desk))).toBe(true))
    expect(await opens(attic, nodeOf(attic, desk))).toBeTruthy()
    // The next start has nothing to go on with.
    await fabric.restartEngine(desk)
    accounts.at(-1)!.answers()
    await sleep(300)
    expect(listed(desk)).toEqual([node])
  })

  it.each([
    ['linked by it alone', false],
    ['also paired by hand', true]
  ])('goes on until the server has answered, also when it takes the computer off later than that, %s', async (_, byHand) => {
    const { desk, attic } = await linked(byHand ? 'late-both' : 'late-only', byHand)
    const node = nodeOf(desk, attic), deskThere = nodeOf(attic, desk)
    give(desk, node, 'full')
    desk.fake!.answer(LEAVE, () => ({ error: 'unreachable', reason: 'no answer in time' }))
    await remove(desk, node)
    expect(device(desk, node)?.state).toBe('removing')
    await expect(opens(attic, deskThere)).rejects.toBeDefined()

    fabric.network.takeOff(desk.fake!, attic.endpoint)
    await sleep(300)
    expect(device(desk, node)?.state).toBe('removing')
    desk.fake!.answer(LEAVE, () => fabric.network.takeOff(desk.fake!, attic.endpoint))
    await staysGone(desk, attic)
  })

  it('goes on when taking it off the other computers fails, and says that after', async () => {
    const { desk, attic } = await linked('also', true)
    const node = nodeOf(desk, attic), deskThere = nodeOf(attic, desk)
    give(desk, node, 'full')
    desk.fake!.answer('removal.confirm', () => ({ error: 'forbidden', reason: 'refused by the test' }))
    await expect(desk.dispatch('netEngine.remove', { node, hosts: [{ host: 'f'.repeat(64), grant: 4 }] }, true)).rejects.toBeDefined()
    expect(listed(desk)).toEqual([])
    await expect(opens(attic, deskThere)).rejects.toBeDefined()
    await staysGone(desk, attic)
  })

  it('drops a computer that signed out while the server refused to take it off', async () => {
    const { desk, attic, account } = await linked('meanwhile', false)
    const answer = desk.fake!.hold(LEAVE)
    const pressed = remove(desk, nodeOf(desk, attic))
    void pressed.catch(() => undefined)
    await eventually(() => expect(desk.fake!.held(LEAVE)).toBe(1))
    account.signOut(attic)
    desk.fake!.emit({ ev: 'account' })
    await sleep(500)
    desk.fake!.refuse(LEAVE, 'rate_limited')
    answer()
    await expect(pressed).rejects.toBeDefined()
    await eventually(() => expect(rowFor(desk, attic)?.state).toBe('ended'))
  })

  it('still owes the other computer to hear of it when Remove is pressed again', async () => {
    const { desk, attic } = await linked('twice', true)
    const node = nodeOf(desk, attic)
    desk.fake!.answer(LEAVE, () => ({ error: 'unreachable', reason: 'no answer in time' }))
    await fabric.away(attic)
    await remove(desk, node)
    expect(stored(desk, node)).toMatchObject({ state: 'removing', telling: expect.anything() })
    await remove(desk, node)
    expect(stored(desk, node)).toMatchObject({ state: 'removing', telling: expect.anything() })
  })

  it('links two computers again that were each removed on the other at once', async () => {
    const { desk, attic, account } = await linked('both-press', true)
    const node = nodeOf(desk, attic)
    const answer = desk.fake!.hold(LEAVE)
    void remove(desk, node).catch(() => undefined)
    await eventually(() => expect(desk.fake!.held(LEAVE)).toBe(1))
    await remove(attic, nodeOf(attic, desk))
    await eventually(() => expect(stored(desk, node)?.state).not.toBe('connected'))
    desk.fake!.refuse(LEAVE, 'forbidden')
    answer()
    await eventually(() => expect(stored(desk, node)?.state).toBe('ended'))
    expect(stored(desk, node)?.leaving).toBeUndefined()

    account.signIn(desk, attic)
    await eventually(() => {
      for (const [on, other] of [[desk, attic], [attic, desk]] as const) expect(rowFor(on, other)).toMatchObject({ state: 'connected', source: 'account' })
    })
  })

  it('ends on both when each took the other one off at the same moment, with nothing left that keeps them apart', async () => {
    const { desk, attic, account } = await linked('crossed', true)
    // Neither can call the other later to tell it of its Remove.
    for (const on of [desk, attic]) on.fake!.hold('dial')
    const release = [desk, attic].map((on) => on.fake!.hold(LEAVE))
    const pressed = [remove(desk, nodeOf(desk, attic)), remove(attic, nodeOf(attic, desk))]
    await eventually(() => expect([desk, attic].map((on) => on.fake!.held(LEAVE))).toEqual([1, 1]))
    // The server took the desk off first.
    desk.fake!.refuse(LEAVE, 'not_linked')
    for (const go of release) go()
    await Promise.all(pressed)
    await eventually(() => {
      expect([listed(desk), listed(attic)]).toEqual([[], []])
      // The helper links no computer it holds a record of.
      expect([desk, attic].flatMap((on) => fabric.network.peersOf(on.endpoint))).toEqual([])
    })

    account.signIn(desk, attic)
    await eventually(() => {
      for (const [on, other] of [[desk, attic], [attic, desk]] as const) expect(rowFor(on, other)).toMatchObject({ state: 'connected', source: 'account' })
    })
  })

  it('goes on when this computer is off the Mousse ID by now and the other one says nothing', async () => {
    const { desk, attic } = await linked('signed-off', true)
    desk.fake!.refuse(LEAVE, 'not_linked')
    await remove(desk, nodeOf(desk, attic))
    await eventually(() => expect(listed(desk)).toEqual([]))
  })

  it('leaves a computer that signs in again Off here', async () => {
    const { desk, attic, account } = await linked('again', false)
    const node = nodeOf(desk, attic)
    give(desk, node, 'full')
    await remove(desk, node)
    await eventually(() => expect(listed(desk)).toEqual([]))
    account.signIn(attic)
    // Each has a row of its own for the other.
    await eventually(() => {
      for (const [on, other] of [[desk, attic], [attic, desk]] as const) expect(rowFor(on, other)).toMatchObject({ state: 'connected', source: 'account' })
    })
    expect(modeHere(desk, nodeOf(desk, attic) as never)).toMatchObject({ level: 'off' })
    await expect(opens(attic, nodeOf(attic, desk))).rejects.toBeDefined()
  })

  it.each([
    ['before the server answered', 'no'],
    ['right after the server took it off', 'yes']
  ])('ends what was paired by hand at the next start when this computer stops %s', async (_, answered) => {
    const { desk, attic, account } = await linked(`cut-${answered}`, true)
    const node = nodeOf(desk, attic), deskThere = nodeOf(attic, desk)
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
    await expect(opens(attic, deskThere)).rejects.toBeDefined()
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
    const before = await kept(desk, node, byHand)
    // Ending only the pairing made by hand would tell that person it is gone, and the Mousse ID links it again.
    await expect(desk.mms.netEngine.removeDevice(node)).rejects.toMatchObject({ details: { reason: 'managed_by_account' } })
    expect(asked(desk)).toBe(0)
    expect(stored(desk, node)).toEqual({ ...before, name: expect.any(String) })
    expect(listed(desk)).toEqual([node])
  })

  it('goes the same way by the list of modes, and is refused there from another computer with Full', async () => {
    const { desk, attic } = await linked('modes', true)
    const node = nodeOf(desk, attic), deskThere = nodeOf(attic, desk)
    give(desk, node, 'full')
    give(attic, deskThere, 'full')
    // The attic asks the desk for it: only the desk's owner, at the desk, takes a device off the Mousse ID.
    await expect(attic.dispatch('deviceAccess.remove', { node: deskThere, device: node, confirmed: true }, true)).rejects.toMatchObject({ details: { reason: 'managed_by_account' } })
    expect(asked(desk)).toBe(0)
    expect(listed(desk)).toEqual([node])

    await desk.dispatch('deviceAccess.remove', { device: node }, true)
    expect(fabric.network.takenOff).toContain(attic.endpoint)
    await staysGone(desk, attic)
  })

  it.each([
    ['is on the Mousse ID, and nothing links the two', true, true],
    ['is on the Mousse ID, and the helper was down at the press', true, false],
    ['is on no Mousse ID', false, true]
  ])('ends a pairing made by hand before the list was read, and asks once it is, when that computer %s', async (_, onId, up) => {
    const name = `unread-${onId}-${up}`
    const desk = await computer(fabric, `${name}-desk`), attic = await computer(fabric, `${name}-attic`)
    await fabric.pair(desk, attic)
    const node = nodeOf(desk, attic), deskThere = nodeOf(attic, desk)
    give(desk, node, 'full')
    fabric.network.listUnread.add(desk.endpoint)
    if (!up) {
      desk.fake!.kill()
      await eventually(() => expect(desk.mms.netEngine.status().identity).toBeUndefined())
    }
    await remove(desk, node)
    // Nobody knows yet whether it is on the Mousse ID, so nothing says it is removed.
    expect(device(desk, node)?.state).toBe('removing')
    await eventually(() => expect(letIn(desk)).toEqual([]))
    await expect(opens(attic, deskThere)).rejects.toBeDefined()

    if (onId) accounts.push(new Account(fabric.network, [desk, attic]))
    fabric.network.listUnread.delete(desk.endpoint)
    await eventually(() => expect(listed(desk)).toEqual([]))
    expect(fabric.network.takenOff.has(attic.endpoint)).toBe(onId)
    if (onId) await staysGone(desk, attic)
  })

  it.each([
    ['before the list was read', false, false],
    ['with the answer lost', true, false],
    ['before the list was read, and joined from here', false, true]
  ])('stops asking once the device is paired again, removed %s', async (_, onId, joins) => {
    const name = `repaired-${onId}-${joins}`
    const { desk, attic } = onId ? await linked(name, true) : { desk: await computer(fabric, `${name}-desk`), attic: await computer(fabric, `${name}-attic`) }
    if (onId) desk.fake!.answer(LEAVE, () => ({ error: 'unreachable', reason: 'no answer in time' }))
    else {
      await fabric.pair(desk, attic)
      fabric.network.listUnread.add(desk.endpoint)
    }
    const old = nodeOf(desk, attic)
    await remove(desk, old)
    expect(device(desk, old)?.state).toBe('removing')
    // Seen as it is sent: one that was sent before may still arrive after the two paired again.
    let askedAfter = 0
    const send = EngineHelper.prototype.request
    vi.spyOn(EngineHelper.prototype, 'request').mockImplementation(function (this: EngineHelper, ...args) {
      if (args[0] === LEAVE && args[1]?.identity === attic.endpoint && pairedNow(desk, attic)) askedAfter++
      return send.apply(this, args)
    })
    const paired = joins ? fabric.pair(attic, desk) : fabric.pair(desk, attic)
    void paired.catch(() => undefined)
    await eventually(() => expect(pairedNow(desk, attic)).toBe(true))
    // What was asked before that is answered by now: the helper answers in order.
    await desk.mms.netEngine.helperRequest('grants.list', {})

    // The server can be asked from here on.
    if (onId) desk.fake!.answer(LEAVE, () => fabric.network.takeOff(desk.fake!, attic.endpoint))
    else accounts.push(new Account(fabric.network, [desk, attic]))
    fabric.network.listUnread.delete(desk.endpoint)
    await eventually(() => expect(stored(desk, old)?.state).not.toBe('removing'))
    await sleep(500)
    await paired
    expect(listed(desk)).toHaveLength(1)
    expect(await opens(attic, nodeOf(attic, desk))).toBeTruthy()
    expect(askedAfter).toBe(0)
    expect(fabric.network.takenOff.has(attic.endpoint)).toBe(false)
  })

  it('leaves a pairing made while the server was still to answer, though it takes the device off the Mousse ID', async () => {
    const { desk, attic } = await linked('asked-before', true)
    const old = nodeOf(desk, attic)
    desk.fake!.answer(LEAVE, () => ({ error: 'unreachable', reason: 'no answer in time' }))
    await remove(desk, old)
    expect(device(desk, old)?.state).toBe('removing')
    // The next request is on its way when the two pair again.
    const arrives = desk.fake!.hold(LEAVE)
    await eventually(() => expect(desk.fake!.held(LEAVE)).toBe(1))
    const paired = fabric.pair(desk, attic)
    void paired.catch(() => undefined)
    await eventually(() => expect(pairedNow(desk, attic)).toBe(true))
    desk.fake!.answer(LEAVE, () => fabric.network.takeOff(desk.fake!, attic.endpoint))
    arrives()
    await eventually(() => expect(fabric.network.takenOff.has(attic.endpoint)).toBe(true))
    await eventually(() => expect(stored(desk, old)?.state).not.toBe('removing'))
    await paired
    await sleep(500)
    expect(listed(desk)).toHaveLength(1)
    expect(device(desk, nodeOf(desk, attic))?.state).toBe('connected')
    expect(await opens(attic, nodeOf(attic, desk))).toBeTruthy()
    // A Remove of the new pairing still ends it.
    await remove(desk, nodeOf(desk, attic))
    await staysGone(desk, attic)
  })

  it.each([
    ['key_changed', true],
    ['unsupported', true],
    ['error', false]
  ])('ends the Remove of a device nothing says the Mousse ID links when no list will come: %s', async (state, ends) => {
    const desk = await computer(fabric, `never-${state}-desk`), attic = await computer(fabric, `never-${state}-attic`)
    await fabric.pair(desk, attic)
    fabric.network.listUnread.add(desk.endpoint)
    desk.fake!.answer('account.status', () => ({ state }))
    const node = nodeOf(desk, attic)
    await remove(desk, node)
    await sleep(500)
    expect(listed(desk)).toEqual(ends ? [] : [node])
    expect(letIn(desk)).toEqual([])
    fabric.network.listUnread.delete(desk.endpoint)
    await eventually(() => expect(listed(desk)).toEqual([]))
  })
})
