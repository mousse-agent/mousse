import { afterAll, describe, expect, it } from 'vitest'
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

  it('serves a connection after the account projects its explicit grant', async () => {
    const { owner, phone, ownerOnCaller } = await letInAgain('next-conn', 9301)
    const release = owner.fake!.hold('grants.list')
    owner.fake!.emit({ ev: 'account' })
    try {
      await fabric.restartHelper(phone)
      await eventually(() => expect(owner.fake!.requests.some((request) => request.op === 'grants.list')).toBe(true))
      expect(rowFor(owner, phone)!.grant).not.toBe('9301')
    } finally {
      release()
    }
    await eventually(() => expect(rowFor(owner, phone)!.grant).toBe('9301'))
    await fabric.connect(phone, ownerOnCaller)
    const project = await eventually(() => phone.dispatch('projects.open', { node: ownerOnCaller, path: fabric.folder() }))
    expect((project.project ?? project).id).toBeTruthy()
  }, 120_000)

  it('reached only through the Mousse relay, it is served and keeps getting answers past ten seconds', async () => {
    const { owner, phone, ownerOnCaller } = await letInAgain('relay', 9304)
    // From here the phone reaches the computer only through the Mousse relay, as an account phone does.
    fabric.network.relayed.set(owner.endpoint, 'relay://relay-eu1.mousse.work:443')
    owner.fake!.emit({ ev: 'account' })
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
    // The pairing event publishes the replacement before its connection is served.
    fabric.network.grant(owner.endpoint, phone.endpoint, 9303, held.role)
    owner.fake!.emit({ ev: 'enrolled', identity: phone.endpoint, grant: 9303, name: 'Phone' })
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
