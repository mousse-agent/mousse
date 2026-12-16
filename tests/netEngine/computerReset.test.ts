/**
 * The computer reset (`net.computer.reset`) with networking on: a new computer id and a new network key, through the key-replacement
 * path. Every live connection goes, the pairings made with the old key are retired (`key_replaced`), and the paired
 * computer meets an endpoint it doesn't know, so the next pairing is a real ceremony on both sides: a plain "pair it
 * again" makes fresh rows there, and the new id proves on them. Two real engines over the fake helper fabric.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, expect, it, vi } from 'vitest'
import { ComputerResetUnfinished } from '../../src/mms/identity/computer'
import { EngineComputers } from '../../src/mms/netEngine/computers'
import type { EnginePeerStore } from '../../src/mms/netEngine/store'
import type { ComputerId } from '../../src/shared/ref'
import { Fabric, approveAll, eventually, rowFor, type Computer } from './checks/harness'

const fabric = new Fabric()
afterAll(() => fabric.close(), 120_000)

let made = 0
/** A computer with a LAN address of its own, as a 1.1 or later helper needs to be dialled. */
function computer(name: string): Promise<Computer> {
  const identity = Buffer.from(`endpoint-${name}`).toString('hex')
  fabric.network.routes.set(identity, [`tcp://192.168.64.${++made}:47100`])
  fabric.network.ports.set(identity, 47100)
  return fabric.computer(name)
}

const peersOf = (on: Computer) => (on.mms.netEngine as unknown as { started: { peers: EnginePeerStore } }).started.peers
const endpointFolder = (on: Computer) => join(on.mms.netEngine.profileDir, 'net-engine', 'endpoint')

/**
 * `on`'s endpoint as a real helper leaves it (its identity record), and from now on a start with no endpoint makes the
 * new identity `next`, routed like the first, as `init` does with a new key.
 */
function newKeyOnNextStart(on: Computer, next: string): void {
  const write = (key: string) => {
    mkdirSync(endpointFolder(on), { recursive: true })
    writeFileSync(join(endpointFolder(on), 'identity.json'), JSON.stringify({ public_key: key, storage: 'os-keystore' }))
  }
  write(on.endpoint)
  fabric.network.routes.set(next, [`tcp://192.168.64.${++made}:47100`])
  fabric.network.ports.set(next, 47100)
  on.mms.netEngine.launcher = async () => {
    if (!existsSync(join(endpointFolder(on), 'identity.json'))) write(next)
    // The helper runs the key its endpoint holds, as the real one does.
    const key = String(JSON.parse(readFileSync(join(endpointFolder(on), 'identity.json'), 'utf8')).public_key)
    const fake = fabric.network.helper(key)
    return {
      pipe: fake.pipe,
      exited: new Promise((resolve) => fake.pipe.onClose(() => resolve({ code: 0, signal: null, stderr: '' }))),
      kill: () => fake.kill()
    }
  }
}

it('gives this computer a new network key: its pairings are retired, and the next pairing is a real one on both sides', async () => {
  const owner = await computer('reset-owner'),
    caller = await computer('reset-caller')
  const first = await fabric.pair(owner, caller)
  const ownerPeers = peersOf(owner)
  await eventually(() => expect(new EngineComputers(ownerPeers).computerOf(first.callerOnOwner)).toMatch(/^cmp_/))
  const next = Buffer.from('endpoint-reset-caller-new').toString('hex')
  newKeyOnNextStart(caller, next)

  const fresh = (await caller.dispatch('net.computer.reset', {}, true)).computer as ComputerId
  // A new key: the caller's pairing of the old one is retired; the owner meets an endpoint it never paired with.
  await eventually(() => expect(peersOf(caller).get(first.ownerOnCaller)?.state).toBe('key_replaced'))
  await eventually(() => expect(caller.mms.netEngine.status().identity).toBe(next))

  // A plain "pair it again": a real ceremony on both sides, fresh rows, and the new id proves on the owner's.
  caller.endpoint = next
  const again = await fabric.pair(owner, caller)
  expect(again.callerOnOwner).not.toBe(first.callerOnOwner)
  await eventually(() => expect(new EngineComputers(ownerPeers).computerOf(again.callerOnOwner)).toBe(fresh))
  expect(rowFor(owner, caller)?.localId).toBe(again.callerOnOwner)
  const self = (await owner.dispatch('net.status', {}, true)).computer as ComputerId
  expect(new EngineComputers(ownerPeers).resolve({ computer: fresh, id: 'thread-1' }, { self, online: () => true })).toEqual({
    outcome: 'pairing',
    pairing: again.callerOnOwner
  })
}, 180_000)

/** The caller's computer key file is lost while the app is stopped; the next start reads its identity afresh. */
async function loseComputerKey(on: Computer) {
  const services = await on.mms.getProfileServices(on.mms.getInstallationHost()!.getDefaultProfileId())
  const before = services.computer.id()!
  rmSync(join(on.mms.netEngine.profileDir, 'computer-identity', 'key.json'))
  // A new process reads the key again; this one forgets what it read.
  ;(services.computer as unknown as { current?: unknown }).current = undefined
  return { services, before }
}

it('a lost computer key is replaced on the next start together with the network key, never one without the other (R1, R3)', async () => {
  const owner = await computer('lost-key-owner'),
    caller = await computer('lost-key-caller')
  const first = await fabric.pair(owner, caller)
  const next = Buffer.from('endpoint-lost-key-caller-new').toString('hex')
  newKeyOnNextStart(caller, next)
  await caller.mms.netEngine.stop()
  const { services, before } = await loseComputerKey(caller)
  // A profile from before any record of which id its endpoint serves (R1).
  rmSync(join(caller.mms.netEngine.profileDir, 'net-engine', 'endpoint-computer.json'), { force: true })
  await caller.mms.netEngine.enable()
  await caller.mms.netEngine.startHelper()
  await eventually(() => expect(caller.mms.netEngine.status().identity).toBe(next), 60_000)
  const fresh = services.computer.id()!
  expect(fresh).not.toBe(before)
  await eventually(() => expect(peersOf(caller).get(first.ownerOnCaller)?.state).toBe('key_replaced'))
  // Pairing again is a real ceremony, and the new id proves on the owner's new row.
  caller.endpoint = next
  const again = await fabric.pair(owner, caller)
  await eventually(() => expect(new EngineComputers(peersOf(owner)).computerOf(again.callerOnOwner)).toBe(fresh))
}, 180_000)

it('a lost computer key whose endpoint can’t be set aside is not replaced: the id stays missing and the old endpoint runs, until a start can (R3)', async () => {
  const caller = await computer('lost-key-blocked')
  const next = Buffer.from('endpoint-lost-key-blocked-new').toString('hex')
  newKeyOnNextStart(caller, next)
  await caller.mms.netEngine.stop()
  const { services, before } = await loseComputerKey(caller)
  // The key-replacement record can't be written: a folder stands where it goes.
  const record = join(caller.mms.netEngine.profileDir, 'net-engine', 'recovery.json')
  mkdirSync(record, { recursive: true })
  await caller.mms.netEngine.enable()
  await caller.mms.netEngine.startHelper()
  await eventually(() => expect(caller.mms.netEngine.status().helper.state).toBe('running'))
  expect(caller.mms.netEngine.status().identity).toBe(caller.endpoint)
  expect(services.computer.id()).toBeNull()
  expect(services.computer.load()).toMatchObject({ state: 'missing', recorded: before })
  // The next start can: both change together.
  rmSync(record, { recursive: true, force: true })
  await fabric.restartEngine(caller)
  await eventually(() => expect(caller.mms.netEngine.status().identity).toBe(next), 60_000)
  expect(services.computer.id()).toMatch(/^cmp_/)
  expect(services.computer.id()).not.toBe(before)
}, 180_000)

it('a reset while the helper is still making its endpoint (no identity.json yet) sets that endpoint aside too (R5)', async () => {
  const caller = await computer('reset-half-made')
  newKeyOnNextStart(caller, Buffer.from('endpoint-reset-half-made-new').toString('hex'))
  await caller.mms.netEngine.stop()
  const engine = join(caller.mms.netEngine.profileDir, 'net-engine')
  // What a helper leaves mid-init: the folder, and no identity yet.
  rmSync(join(endpointFolder(caller), 'identity.json'))
  writeFileSync(join(endpointFolder(caller), 'half-made'), '')
  await caller.dispatch('net.computer.reset', {}, true)
  expect(existsSync(join(endpointFolder(caller), 'half-made'))).toBe(false)
  expect(readdirSync(engine).some((name) => name.startsWith('endpoint.reset-'))).toBe(true)
}, 120_000)

it('a reset while the helper is still starting waits for it, and the next start changes nothing more (R5)', async () => {
  const caller = await computer('reset-while-starting')
  const next = Buffer.from('endpoint-reset-while-starting-new').toString('hex')
  newKeyOnNextStart(caller, next)
  await caller.mms.netEngine.stop()
  await caller.mms.netEngine.enable()
  const starting = caller.mms.netEngine.startHelper()
  const reset = caller.dispatch('net.computer.reset', {}, true)
  await Promise.all([starting, reset])
  await eventually(() => expect(caller.mms.netEngine.status().identity).toBe(next), 60_000)
  const services = await caller.mms.getProfileServices(caller.mms.getInstallationHost()!.getDefaultProfileId())
  const id = services.computer.id()
  await fabric.restartEngine(caller)
  await eventually(() => expect(caller.mms.netEngine.status().helper.state).toBe('running'))
  expect(caller.mms.netEngine.status().identity).toBe(next)
  expect(services.computer.id()).toBe(id)
}, 180_000)

it('an endpoint made under the computer id in use stays at the next start', async () => {
  const caller = await computer('same-key-caller')
  newKeyOnNextStart(caller, Buffer.from('endpoint-same-key-caller-new').toString('hex'))
  await fabric.restartEngine(caller)
  await eventually(() => expect(caller.mms.netEngine.status().helper.state).toBe('running'))
  expect(caller.mms.netEngine.status().identity).toBe(caller.endpoint)
}, 120_000)

it('a join answered "already paired" changes nothing on either side', async () => {
  const owner = await computer('already-owner'),
    caller = await computer('already-caller')
  const first = await fabric.pair(owner, caller)
  const before = { owner: rowFor(owner, caller)!, caller: rowFor(caller, owner)! }
  // The caller holds a live grant on the owner: a join of a fresh invitation is let in on it, with no enrollment.
  const invite = await owner.dispatch('netEngine.invite', {}, true)
  const stopApproving = approveAll(owner)
  try {
    await caller.dispatch('netEngine.join', { ticket: invite.uri }, true)
  } finally {
    stopApproving()
  }
  const after = { owner: rowFor(owner, caller)!, caller: rowFor(caller, owner)! }
  expect(after.owner.localId).toBe(first.callerOnOwner)
  expect(after.caller.localId).toBe(first.ownerOnCaller)
  expect(after.owner).toMatchObject({ grant: before.owner.grant, ownEnrollment: before.owner.ownEnrollment, state: 'connected' })
  expect(after.caller).toMatchObject({ grant: before.caller.grant, ownEnrollment: before.caller.ownEnrollment, state: 'connected' })
  expect(peersOf(caller).all().filter((row) => row.endpoint === owner.endpoint)).toHaveLength(1)
  expect(peersOf(owner).all().filter((row) => row.endpoint === caller.endpoint)).toHaveLength(1)
}, 120_000)

it('R6: when the network key can’t be set aside, the reset fails as a whole: both keys stay and networking runs again', async () => {
  const caller = await computer('reset-fail-aside')
  await caller.dispatch('netEngine.enable', {}, true).catch(() => undefined)
  newKeyOnNextStart(caller, Buffer.from('endpoint-reset-fail-aside-new').toString('hex'))
  const before = (await caller.dispatch('net.status', {}, true)).computer as string
  // The key-replacement record can't be written: a folder stands where it goes (on every platform).
  const record = join(caller.mms.netEngine.profileDir, 'net-engine', 'recovery.json')
  mkdirSync(record, { recursive: true })
  try {
    await expect(caller.dispatch('net.computer.reset', {}, true)).rejects.toMatchObject({ code: 'identity_unsaved' })
  } finally {
    rmSync(record, { recursive: true, force: true })
  }
  expect((await caller.dispatch('net.status', {}, true)).computer).toBe(before)
  expect(JSON.parse(readFileSync(join(endpointFolder(caller), 'identity.json'), 'utf8')).public_key).toBe(caller.endpoint)
  await eventually(() => expect(caller.mms.netEngine.status().helper.state).toBe('running'))
}, 120_000)

it('R6: when the new computer key can’t be made, the network key is put back as it was', async () => {
  const caller = await computer('reset-fail-key')
  newKeyOnNextStart(caller, Buffer.from('endpoint-reset-fail-key-new').toString('hex'))
  const services = await caller.mms.getProfileServices(caller.mms.getInstallationHost()!.getDefaultProfileId())
  const before = services.computer.id()
  const reset = vi.spyOn(services.computer, 'reset').mockImplementationOnce(() => {
    throw new Error('database is locked')
  })
  try {
    await expect(caller.dispatch('net.computer.reset', {}, true)).rejects.toMatchObject({ code: 'identity_unsaved' })
  } finally {
    reset.mockRestore()
  }
  expect(services.computer.id()).toBe(before)
  expect(JSON.parse(readFileSync(join(endpointFolder(caller), 'identity.json'), 'utf8')).public_key).toBe(caller.endpoint)
  expect(existsSync(join(caller.mms.netEngine.profileDir, 'net-engine', 'recovery.json'))).toBe(false)
  await eventually(() => expect(caller.mms.netEngine.status().helper.state).toBe('running'))
  expect(caller.mms.netEngine.status().identity).toBe(caller.endpoint)
}, 120_000)

it('a reset whose new id is recorded but whose key did not move in keeps the old network key aside', async () => {
  const caller = await computer('reset-unfinished')
  const next = Buffer.from('endpoint-reset-unfinished-new').toString('hex')
  newKeyOnNextStart(caller, next)
  const services = await caller.mms.getProfileServices(caller.mms.getInstallationHost()!.getDefaultProfileId())
  const reset = vi.spyOn(services.computer, 'reset').mockImplementationOnce(() => {
    throw new ComputerResetUnfinished('cmp_new' as ComputerId, { cause: new Error('EPERM') })
  })
  try {
    await expect(caller.dispatch('net.computer.reset', {}, true)).rejects.toMatchObject({ code: 'identity_unsaved' })
  } finally {
    reset.mockRestore()
  }
  // The new id is committed: it never meets the old network key again.
  await eventually(() => expect(caller.mms.netEngine.status().identity).toBe(next))
  expect(JSON.parse(readFileSync(join(endpointFolder(caller), 'identity.json'), 'utf8')).public_key).toBe(next)
}, 120_000)

it('two resets at once make one new computer', async () => {
  const caller = await computer('reset-twice')
  newKeyOnNextStart(caller, Buffer.from('endpoint-reset-twice-new').toString('hex'))
  const services = await caller.mms.getProfileServices(caller.mms.getInstallationHost()!.getDefaultProfileId())
  const reset = vi.spyOn(services.computer, 'reset')
  try {
    const [first, second] = await Promise.all([
      caller.dispatch('net.computer.reset', {}, true),
      caller.dispatch('net.computer.reset', {}, true)
    ])
    expect(second.computer).toBe(first.computer)
    expect(reset).toHaveBeenCalledTimes(1)
  } finally {
    reset.mockRestore()
  }
}, 120_000)

it('R8: says what the reset leaves with the old key from the endpoint’s settings, with networking off', async () => {
  const caller = await computer('reset-loses')
  newKeyOnNextStart(caller, Buffer.from('endpoint-reset-loses-new').toString('hex'))
  writeFileSync(join(endpointFolder(caller), 'plus.json'), JSON.stringify({ endpoint_id: 'ep-1' }))
  writeFileSync(join(endpointFolder(caller), 'relays.json'), JSON.stringify({ relays: [{ link: 'relay' }] }))
  await caller.mms.netEngine.stop()
  expect(caller.mms.netEngine.status()).toMatchObject({ on: false, resetLoses: { plus: true, relays: true } })
}, 120_000)
