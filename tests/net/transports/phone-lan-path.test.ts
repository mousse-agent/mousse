import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, connect, type Socket } from 'node:net'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { NetService } from '../../../src/mms/net/NetService'
import type { SyncSession } from '../../../src/mms/net/contracts'
import { openSecureChannel } from '../../../src/mms/net/link/secureChannel'
import { DirectTransport } from '../../../src/mms/net/transports/direct'
import {
  PHONE_ENDPOINTS_METHOD,
  PHONE_LAN_MAX_ADDRESSES,
  phoneLanAddresses
} from '../../../src/mms/net/transports/phoneLan'
import { newId } from '../../../src/shared/net'
import { allow } from '../../access/modes'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function profile(
  options: ConstructorParameters<typeof NetService>[0] extends infer T ? Partial<T> : never = {}
) {
  const path = mkdtempSync(join(tmpdir(), 'mousse-net-phone-lan-')),
    net = new NetService({ profileDir: path, ...options })
  cleanups.push(
    () => rmSync(path, { recursive: true, force: true }),
    () => net.shutdown()
  )
  return { path, net }
}

/** The computer and a phone of the same user. */
async function fixture(hostAddresses: () => ReadonlySet<string>) {
  const computer = profile({ phoneLan: { hostAddresses } })
  const phone = profile()
  await computer.net.request('net.init', { listen: true, port: 0 })
  await computer.net.request('net.protect', { passphrase: 'phone lan test protection' })
  const invite = (await computer.net.request('bridge.invite', {})) as { invite: string }
  await phone.net.request('bridge.join', { invite: invite.invite })
  const computerNode = computer.net.runtime().identity.self()!.node
  await vi.waitFor(() => expect(phone.net.session(computerNode).state()).toBe('open'), {
    timeout: 10_000
  })
  allow(computer.net.runtime().devices, phone.net.runtime().identity.self()!.node, 'full')
  return { computer, phone, computerNode }
}

/** Opens a full session from `from` to the computer over a raw byte stream. */
async function sessionOver(from: NetService, raw: Duplex, computer: NetService): Promise<SyncSession> {
  const transportKey = computer.runtime().keys.nodeKeys().transport
  const channel = await openSecureChannel(raw, {
    role: 'client',
    credentials: from.runtime().keys.tlsCredentials(),
    expectedPeerFingerprint: createHash('sha256')
      .update(Buffer.from(transportKey, 'base64url'))
      .digest('base64url'),
    deadlineMs: 5000
  })
  const session = (
    from as unknown as { makeSession(channel: unknown): SyncSession & { opened: Promise<void> } }
  ).makeSession(channel)
  cleanups.push(() => session.close())
  await session.opened
  return session
}

/** A connected loopback socket pair, handed to the computer as a session from another carrier. */
async function otherCarrierSession(phone: NetService, computer: NetService): Promise<SyncSession> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const accepted = new Promise<Socket>((resolve) => server.once('connection', resolve))
  const near = connect(port, '127.0.0.1')
  const far = await accepted
  server.close()
  cleanups.push(() => {
    near.destroy()
    far.destroy()
  })
  const inner = computer as unknown as {
    accept(raw: Duplex, deadline: number, carrier?: string): Promise<void>
    clock: { monotonic(): number }
  }
  void inner.accept(far, inner.clock.monotonic() + 10_000, 'relay').catch(() => {})
  return sessionOver(phone, near, computer)
}

const rpc = (session: SyncSession, method: string, params: unknown) =>
  session.rpc(method, params, { id: newId('rpc'), deadlineMs: 6000 }) as Promise<
    Record<string, unknown>
  >

// One address of every kind: only the private IPv4 ones may reach a phone.
const HOSTS = [
  '192.168.0.86',
  '10.1.2.3',
  '172.20.0.5',
  '100.100.1.2', // Tailscale
  'fd12:3456::1', // unique local: the LAN listener binds IPv4 only
  '2001:4860::8', // global IPv6
  '8.8.8.8',
  '127.0.0.1',
  '169.254.3.4'
]

const lanPort = (net: NetService) =>
  (net as unknown as { transport: { lanPort(): number } }).transport.lanPort()

/** A raw WebSocket to the computer's automatic LAN listener, as a phone on the same network opens it. */
async function lanSocket(computer: NetService) {
  const client = new DirectTransport()
  await client.provision()
  cleanups.push(() => client.teardown())
  return client.dial(
    {
      transport: 'direct',
      address: `ws://127.0.0.1:${lanPort(computer)}/mousse-net`,
      priority: -10
    },
    new AbortController().signal
  )
}

describe('LAN addresses for phones', () => {
  it('are the LAN listener on private IPv4 addresses only, at most eight', () => {
    expect(phoneLanAddresses(41234, HOSTS)).toEqual([
      'ws://10.1.2.3:41234/mousse-net',
      'ws://172.20.0.5:41234/mousse-net',
      'ws://192.168.0.86:41234/mousse-net'
    ])
    const many = Array.from({ length: 20 }, (_, index) => `192.168.1.${index + 1}`)
    expect(phoneLanAddresses(41234, many)).toHaveLength(PHONE_LAN_MAX_ADDRESSES)
    expect(phoneLanAddresses(0, HOSTS)).toEqual([])
  })
})

describe('the phone path over the LAN listener', () => {
  it('a phone of this account learns the LAN addresses over a LAN session only', async () => {
    const { computer, phone, computerNode } = await fixture(() => new Set(HOSTS))
    const port = lanPort(computer.net)
    expect(port).toBeGreaterThan(0)
    const lan = {
      v: 1,
      addresses: ['10.1.2.3', '172.20.0.5', '192.168.0.86'].map(
        (host) => `ws://${host}:${port}/mousse-net`
      )
    }
    // Another carrier tells it nothing.
    const other = await otherCarrierSession(phone.net, computer.net)
    expect(await rpc(other, PHONE_ENDPOINTS_METHOD, {})).toEqual({ endpoints: [] })

    // The same pinned TLS and signed hello, on the LAN listener: no relay is involved.
    const direct = await sessionOver(phone.net, await lanSocket(computer.net), computer.net)
    expect(direct.peer.node).toBe(computerNode)
    expect(direct.state()).toBe('open')
    expect(await rpc(direct, PHONE_ENDPOINTS_METHOD, {})).toEqual({ endpoints: [], lan })
  }, 40_000)

  it('refuses a device of another account on the LAN listener, and tells it nothing', async () => {
    const { computer } = await fixture(() => new Set(HOSTS))
    const stranger = profile()
    await stranger.net.request('net.init', {})
    const outcome = await sessionOver(
      stranger.net,
      await lanSocket(computer.net),
      computer.net
    ).then(
      async (session) => {
        const asked = await rpc(session, PHONE_ENDPOINTS_METHOD, {}).then(
          (answer) => answer,
          () => undefined
        )
        expect(asked?.lan).toBeUndefined()
        await vi.waitFor(() => expect(session.state()).toBe('closed'), { timeout: 5000 })
        return 'closed'
      },
      () => 'refused'
    )
    expect(['closed', 'refused']).toContain(outcome)
  }, 40_000)
})
