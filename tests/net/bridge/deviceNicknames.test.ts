/**
 * A name given a device on this computer only (Settings → Devices, `bridge nickname`): kept in the profile, it shows in
 * place of the device's own name in every list this computer reads (`bridge.nodes`, the computers whose threads and
 * bots are listed, one device's name), while the list served to another computer keeps the device's own name.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DeviceNicknames } from '../../../src/mms/bridge/deviceNicknames'
import { PeerDirectory, type EngineDirectoryPort, type PeerRow } from '../../../src/mms/bridge/peers'
import { deviceLabelOf } from '../../../src/mms/bridge/routed/deviceName'
import { devicesHostPorts } from '../../../src/mms/bridge/routed/devicesHost'
import { registerNetMethods } from '../../../src/mms/net/registerMethods'
import { DomainHandlerRegistry } from '../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../src/mms/protocol/handlers'
import { newId, type NodeId } from '../../../src/shared/net'

const SELF = newId('node') as NodeId
const DESK = newId('node') as NodeId
const LAPTOP = newId('node') as NodeId
const PAIRED = newId('node') as NodeId

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function profileDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-nicknames-'))
  dirs.push(dir)
  return dir
}

const delegation = (subject: NodeId, name: string) => ({ payload: { subject, keyEpoch: 1, issuedAt: 1, name, caps: ['read', 'settings'] } })
const identity = (names: Record<string, string>) => ({
  self: () => ({ user: 'user', node: SELF }),
  pinnedRootKey: () => 'root',
  roster: () => ({ payload: { nodes: Object.entries(names).map(([node, name]) => delegation(node as NodeId, name)), revoked: [] } }),
  verifySigned: (signed: { payload: unknown }) => signed.payload
})

/** v1 lists this computer, Desk and Laptop (both connected); the engine one pairing, Paired. */
function directory(nicknames: DeviceNicknames) {
  const runtime = {
    identity: identity({ [SELF]: 'This one', [DESK]: 'Desk', [LAPTOP]: 'Laptop' }),
    connections: { connected: () => true },
    policy: { get: () => ({ blocked: false }) },
    enrollment: { nodeKind: () => 'computer' }
  }
  const row = (node: NodeId, name: string, self = false) => ({ node, name, self, caps: ['read'] }) as unknown as PeerRow
  const engine = {
    on: () => true,
    settled: () => true,
    rows: () => [row(PAIRED, 'Paired')],
    isEngine: (node: NodeId) => node === PAIRED,
    name: (node: NodeId) => (node === PAIRED ? 'Paired' : undefined),
    accepted: () => true,
    computerStatus: () => ({ kind: 'online' })
  }
  return new PeerDirectory({
    net: {
      featureEnabled: () => true,
      runtime: () => runtime,
      nodesView: async () => ({ nodes: [row(SELF, 'This one', true), row(DESK, 'Desk'), row(LAPTOP, 'Laptop')] })
    } as never,
    engine: () => engine as unknown as EngineDirectoryPort,
    nicknames
  })
}

/** The window's local IPC: `bridge.nickname` and `bridge.nodes` as the Devices page and the CLI call them. */
function ipc(peers: PeerDirectory, nicknames: DeviceNicknames) {
  const registry = new DomainHandlerRegistry()
  registerNetMethods(
    registry,
    () => ({ request: () => { throw new Error('not reached') } }),
    () => ({ peers, nicknames, engine: { isEngine: () => false, setPolicy: () => undefined, updateThere: async () => undefined } })
  )
  const context = {
    connection: { id: 'local-owner', binding: { profileId: 'p', epoch: 1 }, capabilities: new Set(['net.v1']) }
  } as unknown as HandlerContext
  return (method: string, params: Record<string, unknown> = {}) => registry.dispatch(context, method as never, { profileId: 'p', ...params })
}

describe('a device nickname', () => {
  it('is kept in the profile, read again by a new start, and cleared back to nothing', () => {
    const dir = profileDir()
    new DeviceNicknames(dir).set(DESK, '  Work\u0007 desk  ')
    new DeviceNicknames(dir).set('self', 'Home PC')
    const again = new DeviceNicknames(dir)
    expect(again.get(DESK)).toBe('Work desk')
    expect(again.get('self')).toBe('Home PC')
    again.set(DESK, '')
    expect(new DeviceNicknames(dir).view()).toEqual({ self: 'Home PC', nodes: {} })
    expect(() => again.set('not-a-node' as NodeId, 'x')).toThrow()
  })

  it('shows in every list this computer reads, with the real name kept beside it in bridge.nodes', async () => {
    const nicknames = new DeviceNicknames(profileDir())
    const peers = directory(nicknames)
    const call = ipc(peers, nicknames)
    await call('bridge.nickname', { node: DESK, name: 'Work desk' })
    await call('bridge.nickname', { node: PAIRED, name: 'Server' })
    await call('bridge.nickname', { node: 'self', name: 'Home PC' })

    const { nodes } = (await call('bridge.nodes')) as { nodes: PeerRow[] }
    expect(nodes.map((row) => [row.name, row.realName])).toEqual([
      ['Home PC', 'This one'],
      ['Work desk', 'Desk'],
      ['Laptop', undefined],
      ['Server', 'Paired']
    ])
    expect(peers.computers()?.map((ref) => ref.name)).toEqual(['Work desk', 'Laptop', 'Server'])
    expect(peers.botComputers()?.computers.map((ref) => ref.name)).toEqual(['Work desk', 'Laptop', 'Server'])
    expect([peers.name(DESK), peers.name(PAIRED), peers.realName(DESK)]).toEqual(['Work desk', 'Server', 'Desk'])
    expect(await call('bridge.nicknames')).toEqual({ self: 'Home PC', nodes: { [DESK]: 'Work desk', [PAIRED]: 'Server' } })

    // Cleared: back to its own name everywhere.
    await call('bridge.nickname', { node: DESK, name: null })
    expect(peers.name(DESK)).toBe('Desk')
    expect(((await call('bridge.nodes')) as { nodes: PeerRow[] }).nodes[1]).not.toHaveProperty('realName')
  })

  it('given to this computer by its own id, is kept as its own name, where every list looks for it', async () => {
    const nicknames = new DeviceNicknames(profileDir())
    const peers = directory(nicknames)
    await ipc(peers, nicknames)('bridge.nickname', { node: SELF, name: 'Home PC' })
    expect(nicknames.view()).toEqual({ self: 'Home PC', nodes: {} })
    expect(((await peers.nodes()).nodes[0] as PeerRow).name).toBe('Home PC')
    // Two devices called Desk, this one by its nickname: each is told apart by its id.
    nicknames.set('self', 'Desk')
    const roster = identity({ [SELF]: 'This one', [DESK]: 'Desk' })
    expect(deviceLabelOf(roster, DESK, (other) => peers.nicknameOf(other))).toBe(`Desk (${DESK.slice(-4)})`)
  })

  it('never saves over a file of names it could not read', () => {
    const dir = profileDir()
    const file = join(dir, 'device-nicknames.json')
    writeFileSync(file, '{ not json')
    expect(() => new DeviceNicknames(dir).set(DESK, 'Work desk')).toThrow()
    expect(readFileSync(file, 'utf8')).toBe('{ not json')
  })

  it('is refused for something that is not a device id', async () => {
    const nicknames = new DeviceNicknames(profileDir())
    await expect(ipc(directory(nicknames), nicknames)('bridge.nickname', { node: 'desk', name: 'x' })).rejects.toThrow()
  })

  it('counts for telling two devices of one name apart', () => {
    const nicknames = new DeviceNicknames(profileDir())
    const roster = identity({ [SELF]: 'This one', [DESK]: 'Mac', [LAPTOP]: 'Mac' })
    const label = (node: NodeId) => deviceLabelOf(roster, node, (other) => nicknames.get(other))
    // Two Macs on the roster: each gets the end of its id.
    expect(label(DESK)).toBe(`Mac (${DESK.slice(-4)})`)
    // One renamed here: both are told apart by name alone.
    nicknames.set(LAPTOP, 'Travel Mac')
    expect([label(DESK), label(LAPTOP)]).toEqual(['Mac', 'Travel Mac'])
    // A nickname that matches another device's own name is told apart again.
    nicknames.set(LAPTOP, 'This one')
    expect(label(LAPTOP)).toBe(`This one (${LAPTOP.slice(-4)})`)
  })

  it('stays on this computer: the device list another computer reads has each device under its own name', async () => {
    const nicknames = new DeviceNicknames(profileDir())
    nicknames.set(DESK, 'Work desk')
    nicknames.set(PAIRED, 'Server')
    const peers = directory(nicknames)
    const ports = devicesHostPorts(
      {
        peers,
        netEngine: { on: () => true, status: () => ({ devices: [{ node: PAIRED, name: 'Server', realName: 'Paired' }] }) }
      } as never,
      {} as never
    )
    expect((await ports.rows()).map((row) => row.name)).toEqual(['This one', 'Desk', 'Laptop', 'Paired'])
    expect(ports.engineDevices().map((device) => [device.name, device.realName])).toEqual([['Paired', undefined]])
  })
})
