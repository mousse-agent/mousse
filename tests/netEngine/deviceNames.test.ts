/**
 * A device goes by the name it gives itself, never by the system text Mousse Plus lists for it ("Windows x64",
 * "Android arm64"). It says its name in each `hello`, both ways round: as the caller, and as the one that answers.
 * Two real engines over the fake fabric.
 */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { EnginePairing } from '../../src/mms/netEngine/pairing'
import type { EnginePeerStore } from '../../src/mms/netEngine/store'
import type { NodeId } from '../../src/shared/net'
import { isStandIn, kindName, shownName } from '../../src/shared/netEngine/deviceNames'
import { accountQuestion } from '../../src/renderer/components/netEngine/accountPhones'
import { Fabric, approveAll, eventually, rowFor, type Computer } from './checks/harness'

describe('a name nobody gave', () => {
  it.each([
    ['Windows x64', false, 'Windows PC'],
    ['macOS arm64', false, 'Mac'],
    ['Linux x64', false, 'Linux computer'],
    ['Android arm64', true, 'Android phone'],
    ['iOS arm64', true, 'iPhone'],
    ['Mousse app', true, 'Phone'],
    // Names of their own, though they start like a system.
    ['Linux tower', false, 'Linux tower'],
    ['Windows', false, 'Windows PC'],
    ['LAPTOP-HIEROJK7', false, 'LAPTOP-HIEROJK7'],
    ['Mac mini', false, 'Mac mini']
  ])('%s', (name, phone, shown) => expect(shownName(name, phone)).toBe(shown))

  it('is one a real name replaces', () => {
    for (const name of ['Windows x64', 'Android arm64', 'Windows PC', 'Phone', 'Mousse app']) expect(isStandIn(name)).toBe(true)
    for (const name of ['Pixel 8', 'studio', 'Mac mini', '']) expect(isStandIn(name)).toBe(false)
    for (const odd of ['__proto__', 'constructor', '', 'plan 9']) expect(kindName(odd, true)).toBe('Phone')
  })

  it('is not asked about as if it were a name', () => {
    expect(accountQuestion({ name: 'Android phone', platform: 'Android arm64' })).toBe('Let this Android phone use this computer?')
    expect(accountQuestion({ name: 'Pixel 8', platform: 'Android arm64' })).toBe('Let Pixel 8 (Android) use this computer?')
  })
})

describe('a row takes the name its device says in hello', () => {
  const fabric = new Fabric()
  let made = 0
  afterAll(() => fabric.close(), 120_000)
  afterEach(() => void vi.restoreAllMocks())
  const peersOf = (on: Computer) => (on.mms.netEngine as unknown as { started: { peers: EnginePeerStore } }).started.peers

  function computer(name: string): Promise<Computer> {
    const identity = Buffer.from(`endpoint-${name}`).toString('hex')
    fabric.network.routes.set(identity, [`tcp://192.168.63.${++made}:47100`])
    fabric.network.ports.set(identity, 47100)
    return fabric.computer(name)
  }

  /** The owner, and a device that joined it one way and says `said.name` in each hello. */
  async function joined(tag: string, said: { name: string }) {
    const real = EngineClient.prototype.hello
    vi.spyOn(EngineClient.prototype, 'hello').mockImplementation(function (this: EngineClient, _name, deadline) {
      return real.call(this, said.name, deadline)
    })
    const owner = await computer(`${tag}-owner`),
      device = await computer(`${tag}-device`)
    const invite = await owner.dispatch('netEngine.invite', { way: 'lan' }, true)
    const stop = approveAll(owner)
    let host: NodeId
    try {
      host = ((await device.dispatch('netEngine.join', { ticket: invite.uri }, true)) as { node: NodeId }).node
    } finally {
      stop()
    }
    await fabric.connect(device, host)
    return { owner, device, host, node: rowFor(owner, device)!.localId }
  }

  /** The device connects again; resolves once the owner heard it say `name` this time, for its row `node`. */
  async function helloAgain(device: Computer, host: NodeId, node: NodeId, name: string): Promise<void> {
    // One spy for the whole test, which would count what was heard the time before.
    const named = vi.spyOn(EnginePairing.prototype, 'named').mockClear()
    await fabric.restartHelper(device)
    await fabric.connect(device, host)
    await eventually(() => expect(named.mock.calls.some(([row, said]) => row === node && said === name)).toBe(true))
    // It says its name twice as it connects. The second one may come after this, and would count for the next time.
    await fabric.settledConnection(device, host)
  }

  it('as the caller: a stand-in gives way to a real name, and a real name stays', async () => {
    const said = { name: 'Phone' }
    const { owner, device, host, node } = await joined('caller', said)
    const nameNow = () => peersOf(owner).get(node)?.name
    const says = async (rowName: string, name: string) => {
      peersOf(owner).update(node, { name: rowName })
      said.name = name
      await helloAgain(device, host, node, name)
      return nameNow()
    }
    expect(await says('Android arm64', 'Pixel 8')).toBe('Pixel 8')
    expect(await says('Phone', 'Pixel 8')).toBe('Pixel 8')
    expect(await says('Work phone', 'Pixel 8')).toBe('Work phone')
    // An older phone app says "Phone": that names nothing.
    expect(await says('Android phone', 'Phone')).toBe('Android phone')
  }, 120_000)

  it('as the one that answers: a computer only called from here is named too', async () => {
    const { owner, device, host } = await joined('answers', { name: 'device' })
    const real = peersOf(device).get(host)!.name
    expect(isStandIn(real)).toBe(false)
    peersOf(device).update(host, { name: 'Windows PC' })
    await fabric.restartHelper(device)
    await fabric.connect(device, host)
    await eventually(() => expect(peersOf(device).get(host)?.name).toBe(real))
    expect(owner).toBeTruthy()
  }, 120_000)
})
