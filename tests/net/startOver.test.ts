import { afterEach, expect, it } from 'vitest'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NetService } from '../../src/mms/net/NetService'
import { systemClock } from '../../src/mms/net/clock'
import type { Clock } from '../../src/mms/net/contracts'
import type { NetError, NodeId, NetStatus } from '../../src/shared/net'
import type { NetStartOverCheck } from '../../src/shared/net/local'

/**
 * Start over sets this computer's network folder aside so it can join or start other devices. It is
 * allowed when this computer was removed, when no other device holds an unexpired pass in its list,
 * or when its own pass lapsed past renewal; refused while other devices still rely on its list.
 */
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  shift.ms = 0
})

/** Every computer shares one clock, moved forward to let passes lapse. */
const shift = { ms: 0 }
const clock: Clock = { ...systemClock, now: () => Date.now() + shift.ms }

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'mousse-start-over-'))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}
function service(path: string): NetService {
  const net = new NetService({ profileDir: path, clock })
  cleanups.push(() => net.shutdown())
  return net
}
async function computer(name: string) {
  const path = directory(),
    net = service(path)
  await net.request('net.init', { name, listen: true, port: 0 })
  await net.request('net.protect', { passphrase: 'start over protection' })
  return { path, net }
}
/** A keeper and a member that joined it with a link. */
async function pair() {
  const keeper = await computer('Studio Mac')
  const path = directory(),
    member = service(path)
  const link = (await keeper.net.request('bridge.invite', {})) as { invite: string }
  const joined = (await member.request('bridge.join', { invite: link.invite, name: 'Laptop' })) as { node: NodeId }
  return { keeper, member: { path, net: member, node: joined.node } }
}
const check = (net: NetService) => net.request('net.startOver.check', {}) as Promise<NetStartOverCheck>
const asides = (path: string) => readdirSync(path).filter((entry) => entry.startsWith('net.start-over-'))
const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error('expected a rejection')
    },
    (error: NetError) => error
  )

it('a computer with no other devices starts over, keeps the old folder and the rest of the profile, and starts afresh after a restart', async () => {
  const solo = await computer('Studio Mac')
  const before = solo.net.status().self!
  // Bot device choices live outside the network folder, so starting over never widens them.
  mkdirSync(join(solo.path, 'bots'))
  writeFileSync(join(solo.path, 'bots', 'device-access.json'), '{"bots":{}}')

  expect(await check(solo.net)).toEqual({ allowed: 'alone', keeper: true })
  const status = (await solo.net.request('net.startOver', {})) as NetStatus
  expect(status).toMatchObject({ enabled: false })
  expect(status.self).toBeUndefined()
  expect(asides(solo.path)).toHaveLength(1)
  expect(existsSync(join(solo.path, asides(solo.path)[0], 'keys.json'))).toBe(true)
  expect(readFileSync(join(solo.path, 'bots', 'device-access.json'), 'utf8')).toBe('{"bots":{}}')

  // Stopped before a new identity: the next start is a fresh computer.
  await solo.net.shutdown()
  const restarted = service(solo.path)
  await restarted.start()
  expect(restarted.status().self).toBeUndefined()
  const fresh = (await restarted.request('net.init', { name: 'Studio Mac' })) as NetStatus
  expect(fresh.self).toMatchObject({ isAuthority: true })
  expect(fresh.self!.node).not.toBe(before.node)
  expect(fresh.self!.user).not.toBe(before.user)
}, 30_000)

it('is refused while other devices hold a pass in the list, naming them, on the keeper and on the member', async () => {
  const { keeper, member } = await pair()
  expect(await check(keeper.net)).toEqual({ refused: 'live_devices', keeper: true, live: ['Laptop'] })
  expect(await check(member.net)).toEqual({ refused: 'live_devices', keeper: false, live: ['Studio Mac'] })
  const refused = await rejection(keeper.net.request('net.startOver', {}))
  expect(refused).toMatchObject({ code: 'conflict', details: { reason: 'live_devices' } })
  expect(asides(keeper.path)).toEqual([])
  expect(keeper.net.status().self?.isAuthority).toBe(true)
}, 30_000)

it('a join queued after Start over joins as a fresh computer', async () => {
  const solo = await computer('Laptop'),
    other = await computer('Studio Mac')
  const link = (await other.net.request('bridge.invite', {})) as { invite: string }
  const starting = solo.net.request('net.startOver', {}),
    joining = solo.net.request('bridge.join', { invite: link.invite, name: 'Laptop' }) as Promise<{ node: NodeId }>
  await starting
  const joined = await joining
  expect(solo.net.status().self).toMatchObject({ node: joined.node, isAuthority: false })
  expect(asides(solo.path)).toHaveLength(1)
}, 30_000)

it.runIf(process.platform === 'win32')(
  'a folder Windows will not move, with a file in it held open, keeps the identity loaded and says so',
  async () => {
    const solo = await computer('Studio Mac')
    const before = solo.net.status().self!
    const held = openSync(join(solo.path, 'net', 'keys.json'), 'r')
    cleanups.push(() => closeSync(held))
    const failed = await rejection(solo.net.request('net.startOver', {}))
    expect(failed.code).toBe('internal')
    expect(asides(solo.path)).toEqual([])
    // Loaded again from the same folder; keys protected by a passphrase wait to be unlocked again.
    expect(solo.net.status().self).toMatchObject({ node: before.node, user: before.user })
  },
  30_000
)
