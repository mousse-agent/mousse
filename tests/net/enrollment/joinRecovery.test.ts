import { afterEach, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NetService } from '../../../src/mms/net/NetService'
import { systemClock } from '../../../src/mms/net/clock'
import type { Clock } from '../../../src/mms/net/contracts'
import { NetError, type NodeId } from '../../../src/shared/net'

/**
 * What a computer is left with after a join fails, by where it failed:
 * - never sent (no request left the durable boundary): dropped at once, also after a restart
 * - sent, answer lost: kept for Retry (same node, also after a restart and after the link expired) or Give up
 * - sent, refused by the other computer: dropped, with the reason
 */
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Both computers share one clock, moved forward to let a link expire without a clock gap between them. */
const shift = { ms: 0 }
const clock: Clock = { ...systemClock, now: () => Date.now() + shift.ms }
afterEach(() => {
  shift.ms = 0
})

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'mousse-join-recovery-'))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}
function service(path: string): NetService {
  const net = new NetService({ profileDir: path, clock })
  cleanups.push(() => net.shutdown())
  return net
}
async function authority(name = 'Studio Mac') {
  const path = directory(),
    net = service(path)
  await net.request('net.init', { name, listen: true, port: 0 })
  await net.request('net.protect', { passphrase: 'test authority protection' })
  return { path, net }
}
async function invitation(net: NetService): Promise<{ invite: string; inviteId: string }> {
  return (await net.request('bridge.invite', {})) as { invite: string; inviteId: string }
}
const asides = (path: string) => readdirSync(path).filter((entry) => entry.startsWith('net.'))
const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error('expected a rejection')
    },
    (error: NetError) => error
  )
/** The joiner never sees the other computer's answer once, though the other computer committed it. */
function loseNextAnswer(net: NetService): void {
  const enrollment = net.runtime().enrollment,
    accept = enrollment.acceptNodeJoin.bind(enrollment)
  let lost = false
  enrollment.acceptNodeJoin = (...args) => {
    if (lost) return accept(...args)
    lost = true
    throw new NetError('peer_offline')
  }
}

it('a join that never sent its request leaves nothing: Networking on and a new join work, also after a restart', async () => {
  const a = await authority()
  const dead = await invitation(a.net)
  // The listener named in the link stops, so the dial is refused and no request leaves the joiner.
  await a.net.request('net.transport.configure', { id: 'direct', enabled: false })
  const path = directory(),
    net = service(path)
  const error = await rejection(net.request('bridge.join', { invite: dead.invite, name: 'Laptop' }))
  expect(error).toMatchObject({ code: 'route_unreachable', details: { reason: 'unreachable', label: 'Studio Mac' } })
  expect(net.status().unfinishedJoin).toBeUndefined()
  expect(existsSync(join(path, 'net', 'keys.json'))).toBe(false)
  expect(asides(path)).toHaveLength(1)
  await net.shutdown()

  const restarted = service(path)
  await restarted.start()
  expect(restarted.status().unfinishedJoin).toBeUndefined()
  // A fresh link from the same computer joins.
  await a.net.request('net.transport.configure', { id: 'direct', enabled: true, settings: { host: '127.0.0.1', port: 0 } })
  const good = await invitation(a.net)
  const joined = (await restarted.request('bridge.join', { invite: good.invite, name: 'Laptop' })) as { connected: boolean }
  expect(joined.connected).toBe(true)
  expect(restarted.status().self?.isAuthority).toBe(false)
}, 30_000)

it('a join whose answer was lost is kept, refuses other starts, and Retry collects the same result after a restart and after the link expired', async () => {
  const a = await authority()
  const link = await invitation(a.net)
  const path = directory(),
    first = service(path)
  loseNextAnswer(first)
  const lost = await rejection(first.request('bridge.join', { invite: link.invite, name: 'Laptop' }))
  expect(lost.code).toBe('outcome_uncertain')
  expect(lost.details).toEqual({ reason: 'join_unfinished', label: 'Studio Mac' })
  // The other computer admitted it; this computer still holds the keys and claims it sent.
  const admitted = a.net.runtime().enrollment.consumedInvite(link.inviteId as never)
  expect(admitted?.name).toBe('Laptop')
  expect(first.status().unfinishedJoin).toMatchObject({ name: 'Studio Mac' })
  // Neither Networking on nor another link replaces it.
  const init = await rejection(first.request('net.init', { name: 'Laptop' }))
  expect(init).toMatchObject({ code: 'conflict', details: { reason: 'join_unfinished', label: 'Studio Mac' } })
  const other = await invitation(a.net)
  const replaced = await rejection(first.request('bridge.join', { invite: other.invite, name: 'Laptop' }))
  expect(replaced).toMatchObject({ code: 'conflict', details: { reason: 'join_unfinished' } })
  await first.shutdown()

  const restarted = service(path)
  await restarted.start()
  expect(restarted.status().unfinishedJoin).toMatchObject({ name: 'Studio Mac' })
  // The link has expired on both computers; the consumed result is still collected.
  shift.ms = 11 * 60_000
  const joined = (await restarted.request('net.join.retry', {})) as { node: NodeId; connected: boolean }
  expect(joined.node).toBe(admitted!.node)
  expect(joined.connected).toBe(true)
  expect(restarted.status()).toMatchObject({ self: { node: admitted!.node }, enabled: true })
  expect(restarted.status().unfinishedJoin).toBeUndefined()
}, 30_000)
