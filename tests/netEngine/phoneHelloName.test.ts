/**
 * A phone says its name in each `hello`. Its row takes that name in place of one nobody picked: the "Phone" a phone
 * app paired as before it sent its model, or the platform an account phone was let in under ("Android arm64"). A
 * name of the phone's own stays, and a hello that says only a default never replaces a real name. Two real engines
 * over the fake fabric; the joiner's hello says it is a phone, as `devicesPhone` makes one.
 */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { EngineAccount } from '../../src/mms/netEngine/account'
import { EnginePairing } from '../../src/mms/netEngine/pairing'
import type { NodeId } from '../../src/shared/net'
import type { EnginePeerStore } from '../../src/mms/netEngine/store'
import { Fabric, approveAll, eventually, rowFor, type Computer } from './checks/harness'

let made = 0
const peersOf = (on: Computer) => (on.mms.netEngine as unknown as { started: { peers: EnginePeerStore } }).started.peers

describe('a phone’s row takes the name its hello says', () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 120_000)
  afterEach(() => void vi.restoreAllMocks())

  function computer(name: string): Promise<Computer> {
    const identity = Buffer.from(`endpoint-${name}`).toString('hex')
    fabric.network.routes.set(identity, [`tcp://192.168.62.${++made}:47100`])
    fabric.network.ports.set(identity, 47100)
    return fabric.computer(name)
  }

  /** Every hello from here says it is a phone named `said`. */
  function helloAs(said: () => string): void {
    vi.spyOn(EngineClient.prototype, 'hello').mockImplementation(async function (this: EngineClient) {
      const reply = await (this as unknown as { exchange: (...args: unknown[]) => Promise<{ header: Record<string, unknown> }> }).exchange(
        'mousse.hello',
        { t: 'hello', proto: 1, name: said(), deviceKind: 'phone', features: ['one-way', 'access-ask'] },
        [],
        { deadlineMs: 10_000, until: 'hello', keepOpen: true }
      )
      return { name: String(reply.header.name ?? ''), features: [] }
    })
  }

  /** The owner and a phone paired one way; then the phone's row on the owner is named `rowName`. */
  async function phoneRow(tag: string, rowName: string, said: { name: string }) {
    helloAs(() => said.name)
    const owner = await computer(`${tag}-owner`),
      phone = await computer(`${tag}-phone`)
    const invite = await owner.dispatch('netEngine.invite', {}, true)
    const stop = approveAll(owner)
    let host: NodeId
    try {
      host = ((await phone.dispatch('netEngine.join', { ticket: invite.uri, back: false }, true)) as { node: NodeId }).node
    } finally {
      stop()
    }
    await fabric.connect(phone, host)
    const node = rowFor(owner, phone)!.localId
    peersOf(owner).update(node, { name: rowName })
    return { owner, phone, host, node }
  }

  /** The phone connects again, so the owner hears a new hello. */
  async function helloAgain(phone: Computer, host: NodeId): Promise<void> {
    await fabric.restartHelper(phone)
    await fabric.connect(phone, host)
  }

  it.each([
    ['a paired phone saved as "Phone"', 'Phone', undefined, 'Pixel 8', 'Pixel 8'],
    ['an account phone under its platform', 'Android arm64', 'Android arm64', 'Pixel 8', 'Pixel 8'],
    ['an account phone under the helper\'s "Mousse app"', 'Mousse app', 'Android arm64', 'Pixel 8', 'Pixel 8'],
    ['a phone under a name of its own', 'Work phone', 'Android arm64', 'Pixel 8', 'Work phone'],
    ['an account phone whose older app still says "Phone"', 'Android arm64', 'Android arm64', 'Phone', 'Android arm64'],
    ['a phone the account lists under another platform', 'Android arm64', 'iOS arm64', 'Pixel 8', 'Android arm64']
  ])('%s', async (_case, rowName, platform, said, shown) => {
    if (platform) vi.spyOn(EngineAccount.prototype, 'platformOf').mockReturnValue(platform)
    const named = vi.spyOn(EnginePairing.prototype, 'named')
    const hello = { name: 'Phone' }
    const { owner, phone, host, node } = await phoneRow(`n${++made}`, rowName, hello)
    hello.name = said
    const heard = named.mock.calls.length
    await helloAgain(phone, host)
    await eventually(() => expect(named.mock.calls.slice(heard).some(([, name]) => name === said)).toBe(true))
    expect(peersOf(owner).get(node)?.name).toBe(shown)
  }, 120_000)
})
