/**
 * A phone on the Plus account holds a grant the account made, and the helper makes it a new one each time it lets the
 * phone in again (a helper start, a fresh account list). The computer serves a caller only on the grant its row
 * holds, so the row takes the new grant: on the phone's next connection, and at the account's list. Two real engines
 * over the fake fabric; the phone is a computer whose grant the account holds, as `repairReview` makes one.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { EnginePairing } from '../../src/mms/netEngine/pairing'
import { Fabric, eventually, rowFor, type Computer } from './checks/harness'

let made = 0

describe('a phone on the Plus account let in again under a new grant', () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 120_000)

  function computer(name: string): Promise<Computer> {
    const identity = Buffer.from(`endpoint-${name}`).toString('hex')
    fabric.network.routes.set(identity, [`tcp://192.168.66.${++made}:47100`])
    fabric.network.ports.set(identity, 47100)
    return fabric.computer(name)
  }

  /**
   * The owner and a phone whose grant there the account holds; then the helper lets it in again as `grant`, at the
   * role it held (a role edit would close its connections, which is not what this checks).
   */
  async function letInAgain(name: string, grant: number) {
    const owner = await computer(`${name}-owner`),
      phone = await computer(`${name}-phone`)
    const { ownerOnCaller } = await fabric.pair(owner, phone)
    const held = fabric.network.grantsAt(owner.endpoint).find((item) => item.caller === phone.endpoint)!
    fabric.network.accountGrants.add(String(held.grant))
    fabric.network.accountGrants.add(String(grant))
    fabric.network.grant(owner.endpoint, phone.endpoint, grant, held.role)
    return { owner, phone, ownerOnCaller }
  }

  it('is served on its next connection, not refused as forbidden', async () => {
    const { owner, phone, ownerOnCaller } = await letInAgain('next-conn', 9301)
    // Its connections come up again on the new grant.
    await fabric.restartHelper(phone)
    await eventually(() => expect(rowFor(owner, phone)!.grant).toBe('9301'))
    await fabric.connect(phone, ownerOnCaller)
    const project = await eventually(() => phone.dispatch('projects.open', { node: ownerOnCaller, path: fabric.folder() }))
    expect((project.project ?? project).id).toBeTruthy()
  }, 120_000)

  it('reached only through the Mousse relay, it is served and keeps getting answers past ten seconds', async () => {
    const { owner, phone, ownerOnCaller } = await letInAgain('relay', 9304)
    // From here the phone reaches the computer only through the Mousse relay, as an account phone does.
    fabric.network.relayed.set(owner.endpoint, 'relay://relay-eu1.mousse.work:443')
    await fabric.restartHelper(phone)
    await eventually(() => expect(rowFor(owner, phone)!.grant).toBe('9304'))
    await eventually(() => expect(phone.mms.netEngine.online(ownerOnCaller)).toBe(true), 30_000)
    const node = rowFor(owner, phone)!.localId
    expect(owner.mms.netEngine.status().devices.find((row) => row.node === node)?.route).toBe('relay')
    // Answers keep coming for more than ten seconds: nothing refuses or closes the session after its hello.
    const path = fabric.folder()
    const until = Date.now() + 12_000
    while (Date.now() < until) {
      const project = await phone.dispatch('projects.open', { node: ownerOnCaller, path })
      expect((project.project ?? project).id).toBeTruthy()
      await new Promise((resolve) => setTimeout(resolve, 2_000))
    }
    expect(phone.mms.netEngine.online(ownerOnCaller)).toBe(true)
  }, 120_000)

  it('a connection whose wait ends with its row replaced is attached again under the new row', async () => {
    const owner = await computer('replaced-owner'),
      phone = await computer('replaced-phone')
    const { ownerOnCaller } = await fabric.pair(owner, phone)
    const old = rowFor(owner, phone)!
    const held = fabric.network.grantsAt(owner.endpoint).find((item) => item.caller === phone.endpoint)!
    // A grant of this computer's own (no account's) that no row holds: the reconciliation the connection waits for
    // replaces the pairing with a new row for it, as a re-pairing does.
    fabric.network.grant(owner.endpoint, phone.endpoint, 9303, held.role)
    await fabric.restartHelper(phone)
    await eventually(() => expect(rowFor(owner, phone)).toMatchObject({ grant: '9303' }))
    expect(rowFor(owner, phone)!.localId).not.toBe(old.localId)
    // On the connection its restarted helper brought up, not a new dial.
    await eventually(() => expect(phone.mms.netEngine.online(ownerOnCaller)).toBe(true), 30_000)
    const project = await eventually(() => phone.dispatch('projects.open', { node: ownerOnCaller, path: fabric.folder() }))
    expect((project.project ?? project).id).toBeTruthy()
  }, 120_000)

  it('takes the new grant when the account list arrives, before the phone connects again', async () => {
    const { owner, phone } = await letInAgain('list', 9302)
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => expect(rowFor(owner, phone)!.grant).toBe('9302'))
  }, 120_000)
})

describe('reconcileSoon', () => {
  /** A pairing whose helper answers each `grants.list` only when the test says. */
  function waitingPairing() {
    const lists: Array<() => void> = []
    const pairing = new EnginePairing({
      peers: { all: () => [] },
      helper: () => ({
        request: (op: string) =>
          op === 'grants.list'
            ? new Promise((resolve) => lists.push(() => resolve({ grants: [] })))
            : Promise.reject(new Error(op))
      }),
      changed: () => undefined
    } as never)
    return { pairing, lists }
  }

  it('asked while one runs (an account list during a connection\'s), reads the grants once more after it', async () => {
    const { pairing, lists } = waitingPairing()
    const first = pairing.reconcileSoon()
    // Two asks while the first read waits: one more read, not two, and the first ask settles after it.
    void pairing.reconcileSoon()
    void pairing.reconcileSoon()
    expect(lists).toHaveLength(1)
    lists[0]!()
    await eventually(() => expect(lists).toHaveLength(2))
    lists[1]!()
    await first
    expect(lists).toHaveLength(2)
    // Settled: the next ask reads again.
    void pairing.reconcileSoon()
    expect(lists).toHaveLength(3)
    lists[2]!()
  })
})
