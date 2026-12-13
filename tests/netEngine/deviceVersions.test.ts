/**
 * Every device says which Mousse it runs when it connects (its `hello`), so the computer it connects to knows it even
 * when it never asks (`net.info`): a computer paired one way, and a phone, which answers no requests.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import type { NodeId } from '../../src/shared/net'
import { Fabric, approveAll, eventually, rowFor, type Computer } from './checks/harness'

const ALL_FEATURES = ['invite-way', 'route-readiness', 'join-probe', 'grant-revoke-local', 'grant-roles', 'grant-add-connected']

let made = 0
let savedVersion: string | undefined
beforeEach(() => {
  savedVersion = process.env.MOUSSE_VERSION
  process.env.MOUSSE_VERSION = '0.1.4'
})
afterEach(() => {
  if (savedVersion === undefined) delete process.env.MOUSSE_VERSION
  else process.env.MOUSSE_VERSION = savedVersion
})

function computer(fabric: Fabric, name: string): Promise<Computer> {
  const identity = Buffer.from(`endpoint-${name}`).toString('hex')
  fabric.network.routes.set(identity, [`tcp://192.168.63.${++made}:47100`])
  fabric.network.ports.set(identity, 47100)
  return fabric.computer(name)
}

async function joinOneWay(owner: Computer, caller: Computer) {
  const invite = await owner.dispatch('netEngine.invite', {}, true)
  const stop = approveAll(owner)
  try {
    return (await caller.dispatch('netEngine.join', { ticket: invite.uri, back: false }, true)) as { node: NodeId }
  } finally {
    stop()
  }
}

/** The owner's `bridge.nodes` row for `node`: what Settings → Devices lists. */
async function listed(owner: Computer, node: NodeId) {
  return (await owner.mms.peers.nodes()).nodes.find((row) => row.node === node)
}

/** The caller's app says it is a phone in its hello, with what it says of itself (`about`), or nothing. */
function phoneHello(about: Record<string, unknown>) {
  return vi.spyOn(EngineClient.prototype, 'hello').mockImplementation(async function (this: EngineClient, name) {
    const reply = await (this as unknown as { exchange: (...args: unknown[]) => Promise<{ header: Record<string, unknown> }> }).exchange(
      'mousse.hello',
      { t: 'hello', proto: 1, name, deviceKind: 'phone', features: ['one-way', 'access-ask'], ...about },
      [],
      { deadlineMs: 10_000, until: 'hello', keepOpen: true }
    )
    return { name: String(reply.header.name ?? ''), features: [] }
  })
}

describe('what each device runs', () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = [...ALL_FEATURES]
  afterAll(() => fabric.close(), 60_000)

  it('a computer paired one way, which this one never asks, still says its version and platform', async () => {
    const owner = await computer(fabric, 'version-owner'),
      caller = await computer(fabric, 'version-caller')
    await joinOneWay(owner, caller)
    const node = rowFor(owner, caller)!.localId
    await eventually(async () => expect(await listed(owner, node)).toMatchObject({ version: '0.1.4', platform: process.platform }))
    // Agents read the same (`computer_list`, `bot_list`, a bot message's sender).
    expect(owner.mms.peers.about(node)).toEqual({ version: '0.1.4', platform: process.platform })
  }, 60_000)

  it('a computer paired both ways keeps the version its hello said when asking it (net.info) fails', async () => {
    const owner = await computer(fabric, 'version-both-owner'),
      caller = await computer(fabric, 'version-both-caller')
    const rpc = EngineClient.prototype.rpc
    const failing = vi.spyOn(EngineClient.prototype, 'rpc').mockImplementation(function (this: EngineClient, method, ...rest) {
      if (method === 'net.info') return Promise.reject(new Error('deadline_exceeded'))
      return rpc.call(this, method, ...rest)
    } as typeof rpc)
    try {
      const invite = await owner.dispatch('netEngine.invite', {}, true)
      const stop = approveAll(owner)
      try {
        await caller.dispatch('netEngine.join', { ticket: invite.uri, back: true }, true)
      } finally {
        stop()
      }
      const node = rowFor(owner, caller)!.localId
      // Both ways: the owner asks the caller too, and that fails; what the caller's hello said stays.
      await eventually(() => expect(failing.mock.calls.some(([method]) => method === 'net.info')).toBe(true))
      await eventually(async () => expect(await listed(owner, node)).toMatchObject({ version: '0.1.4', platform: process.platform }))
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(await listed(owner, node)).toMatchObject({ version: '0.1.4' })
    } finally {
      failing.mockRestore()
    }
  }, 60_000)

  it('a phone says its own app version, never compared with this computer\'s; one that says none has no version', async () => {
    const owner = await computer(fabric, 'version-phone-owner')
    const phone = await computer(fabric, 'version-phone')
    const hello = phoneHello({ version: '0.4.8', platform: 'android' })
    try {
      const { node: host } = await joinOneWay(owner, phone)
      await fabric.connect(phone, host)
      const node = rowFor(owner, phone)!.localId
      await eventually(async () => expect(await listed(owner, node)).toMatchObject({ kind: 'phone', version: '0.4.8', platform: 'android' }))
      // 0.4.8 is the phone app's number, not the desktop's: neither newer nor behind.
      expect(await listed(owner, node)).toMatchObject({ olderThanThis: false, newerThanThis: false })
      expect((await listed(owner, node))?.otherChannel).toBeUndefined()
    } finally {
      hello.mockRestore()
    }
    const older = await computer(fabric, 'version-old-phone')
    const oldHello = phoneHello({})
    try {
      const { node: host } = await joinOneWay(owner, older)
      await fabric.connect(older, host)
      const node = rowFor(owner, older)!.localId
      await eventually(async () => expect(await listed(owner, node)).toMatchObject({ kind: 'phone' }))
      expect((await listed(owner, node))?.version).toBeUndefined()
      expect(owner.mms.peers.about(node)).toBeUndefined()
    } finally {
      oldHello.mockRestore()
    }
  }, 90_000)
})
