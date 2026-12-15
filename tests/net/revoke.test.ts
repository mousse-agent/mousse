import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { NetService } from '../../src/mms/net/NetService'
import { listedDevices, type Device } from '../../src/renderer/lib/netDevices'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function service(): { net: NetService; path: string } {
  const path = mkdtempSync(join(tmpdir(), 'net-revoke-')),
    net = new NetService({ profileDir: path })
  cleanups.push(
    () => rmSync(path, { recursive: true, force: true }),
    () => net.shutdown()
  )
  return { net, path }
}

it('revoking a device closes its connection and refuses it again', async () => {
  const a = service(),
    b = service()
  await a.net.request('net.init', { name: 'authority', listen: true, port: 0 })
  await a.net.request('net.protect', { passphrase: 'test-authority-protection' })
  const invite = (await a.net.request('bridge.invite', {})) as { invite: string }
  const joined = (await b.net.request('bridge.join', {
    invite: invite.invite,
    name: 'phone'
  })) as { node: string; authority: string }
  await vi.waitFor(
    () => expect(a.net.status().peers).toContainEqual({ node: joined.node, state: 'open' }),
    { timeout: 5000 }
  )

  await a.net.request('bridge.revoke', { node: joined.node })

  await vi.waitFor(() => {
    expect(a.net.status().peers.some((peer) => peer.state === 'open')).toBe(false)
    expect(b.net.status().peers.some((peer) => peer.state === 'open')).toBe(false)
  })
  // The phone's supervisor gives up: a fatal 'revoked' blocks it instead of scheduling a retry.
  await vi.waitFor(
    () => expect(b.net.status().peers).toContainEqual({ node: joined.authority, state: 'closed' }),
    { timeout: 5000 }
  )
  // The open session told the revoked device before closing.
  expect(b.net.runtime().identity.roster()).toEqual(a.net.runtime().identity.roster())
  const { nodes } = (await a.net.request('bridge.nodes', {})) as { nodes: Device[] }
  // Published rosters may leave out revoked delegations, so the device is gone or marked revoked.
  expect(nodes.find((node) => node.node === joined.node)?.revoked ?? true).toBe(true)
})

it('leaves revoked devices out of My devices', () => {
  const device = (node: string, revoked: boolean): Device => ({
    node: node as Device['node'],
    name: node,
    caps: [],
    keyEpoch: 1,
    expiresAt: 0,
    self: node === 'self',
    revoked,
    state: 'closed'
  })
  expect(
    listedDevices([device('self', false), device('phone', true), device('laptop', false)]).map(
      (row) => row.node
    )
  ).toEqual(['self', 'laptop'])
})
