/**
 * The LAN front's mDNS: the record the helper used to advertise itself, answered from this service, and browses that
 * read other hosts' records back to `ip:port`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  eligibleLinks,
  gather,
  IFF_NOARP,
  IFF_POINTOPOINT,
  makeFrontMdns,
  records,
  resolved,
  SERVICE,
  type Link
} from '../../src/mms/netEngine/helper/frontMdns'

const ADDRESSES = { v4: ['192.168.1.9'], v6: ['2001:db8::9'] }
const HOME: Link = { name: 'eth0', v4: '192.168.1.9', netmask: '255.255.255.0', addresses: ADDRESSES }
const LAB: Link = { name: 'eth1', v4: '10.0.0.9', netmask: '255.255.0.0', addresses: { v4: ['10.0.0.9'], v6: [] } }
const FROM_HOME = { address: '192.168.1.30', port: 5353 }

class FakeMdns {
  readonly sent: Array<{ answers: any[]; additionals?: any[] }> = []
  readonly queries: unknown[] = []
  destroyed = false
  private handlers: Record<string, Array<(...args: any[]) => void>> = {}
  on(event: string, listener: (...args: any[]) => void): void {
    ;(this.handlers[event] ??= []).push(listener)
  }
  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.handlers[event] ?? []) listener(...args)
  }
  query(query: unknown): void {
    this.queries.push(query)
  }
  respond(response: { answers: any[]; additionals?: any[] }): void {
    this.sent.push(response)
  }
  destroy(): void {
    this.destroyed = true
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('the advertised record', () => {
  it('reads back to this host’s addresses on its port', () => {
    const seen = { srv: new Map(), hosts: new Map() }
    const { answers, additionals } = records('mousse-abcdefghijkl', 4000, 120, ADDRESSES)
    gather({ answers, additionals }, seen)
    expect(resolved(seen)).toEqual(['192.168.1.9:4000', '[2001:db8::9]:4000'])
  })

  it('caches passive responses received outside browse, drops ttl=0 goodbyes, and expires stale records', async () => {
    vi.useFakeTimers()
    const sockets = new Map<string, FakeMdns>()
    const mdns = makeFrontMdns(
      () => undefined,
      (link) => {
        const fake = new FakeMdns()
        sockets.set(link.name, fake)
        return fake
      },
      () => [HOME]
    )
    const socket = sockets.get('eth0')!
    // Unsolicited announcement arrives before any browse starts.
    socket.emit('response', records('mousse-abcdefghijkl', 46603, 60, { v4: ['192.168.1.9'], v6: [] }))
    const first = mdns.browse(100)
    await vi.advanceTimersByTimeAsync(100)
    expect(await first).toEqual(['192.168.1.9:46603'])

    // Expiry removes the cached entry.
    await vi.advanceTimersByTimeAsync(60_000)
    const expired = mdns.browse(100)
    await vi.advanceTimersByTimeAsync(100)
    expect(await expired).toEqual([])

    // A fresh announcement is cached again, and a ttl=0 goodbye removes it immediately.
    socket.emit('response', records('mousse-abcdefghijkl', 46603, 60, { v4: ['192.168.1.9'], v6: [] }))
    socket.emit('response', records('mousse-abcdefghijkl', 46603, 0, { v4: ['192.168.1.9'], v6: [] }))
    const afterGoodbye = mdns.browse(100)
    await vi.advanceTimersByTimeAsync(100)
    expect(await afterGoodbye).toEqual([])
    mdns.close()
  })

  it('names nothing but the service, a random name and v=1', () => {
    const { answers, additionals } = records('mousse-abcdefghijkl', 4000, 120, ADDRESSES)
    expect(answers).toEqual([
      expect.objectContaining({
        name: SERVICE,
        type: 'PTR',
        data: `mousse-abcdefghijkl.${SERVICE}`
      })
    ])
    expect(additionals.find((r) => r.type === 'TXT')?.data).toEqual(['v=1'])
  })
})

describe('sends the network refuses', () => {
  /** A socket whose every send fails with `code`, as macOS fails one without local network access. */
  class RefusingMdns extends FakeMdns {
    constructor(private readonly code: string) {
      super()
    }
    override respond(
      response: { answers: any[]; additionals?: any[] },
      cb?: (error?: Error) => void
    ): void {
      super.respond(response)
      cb?.(Object.assign(new Error(`send ${this.code}`), { code: this.code }))
    }
    override query(query: unknown, cb?: (error?: Error) => void): void {
      super.query(query)
      cb?.(Object.assign(new Error(`send ${this.code}`), { code: this.code }))
    }
  }

  it('are logged once per network and code, with no address, announces and browses alike', async () => {
    const lines: string[] = []
    const home = new RefusingMdns('EHOSTUNREACH')
    const lab = new FakeMdns()
    const mdns = makeFrontMdns(
      (line) => lines.push(line),
      (link) => (link.name === HOME.name ? home : lab),
      () => [HOME, LAB]
    )
    mdns.advertise({ name: 'mousse-abcdefghijkl', port: 4000 })
    home.emit('query', { questions: [{ name: SERVICE, type: 'PTR' }] }, FROM_HOME)
    await mdns.browse(10)
    expect(lines).toEqual([
      'LAN front: mDNS on eth0 could not send (EHOSTUNREACH); other devices may not find this computer there'
    ])
    expect(lines.join('\n')).not.toContain(HOME.v4)
    mdns.close()
  })

  it('a browse that is refused is logged even when announces go out', async () => {
    const lines: string[] = []
    class QueryRefusing extends FakeMdns {
      override query(query: unknown, cb?: (error?: Error) => void): void {
        super.query(query)
        cb?.(Object.assign(new Error('send EHOSTUNREACH'), { code: 'EHOSTUNREACH' }))
      }
    }
    const fake = new QueryRefusing()
    const mdns = makeFrontMdns((line) => lines.push(line), () => fake, () => [HOME])
    mdns.advertise({ name: 'mousse-abcdefghijkl', port: 4000 })
    expect(lines).toEqual([])
    await mdns.browse(1)
    expect(lines).toEqual([
      'LAN front: mDNS on eth0 could not send (EHOSTUNREACH); other devices may not find this computer there'
    ])
    mdns.close()
  })

  it('a late callback of a socket whose network went and came back neither logs nor hides the new socket’s failure', () => {
    /** Holds each send's callback until the test calls it. */
    class Deferred extends FakeMdns {
      readonly pending: Array<(error?: Error) => void> = []
      override respond(response: { answers: any[]; additionals?: any[] }, cb?: (error?: Error) => void): void {
        super.respond(response)
        if (cb) this.pending.push(cb)
      }
    }
    const refused = () => Object.assign(new Error('send ENETUNREACH'), { code: 'ENETUNREACH' })
    const lines: string[] = []
    const made: Deferred[] = []
    let links = [HOME]
    vi.useFakeTimers()
    const mdns = makeFrontMdns(
      (line) => lines.push(line),
      () => {
        const fake = new Deferred()
        made.push(fake)
        return fake
      },
      () => links
    )
    mdns.advertise({ name: 'mousse-abcdefghijkl', port: 4000 })
    const [old] = made
    const oldAnnounce = old!.pending[0]!
    links = []
    vi.advanceTimersByTime(60_000)
    links = [HOME]
    vi.advanceTimersByTime(60_000)
    expect(made).toHaveLength(2)
    // The removed socket's send fails only now: dropped.
    oldAnnounce(refused())
    expect(lines).toEqual([])
    // The new socket's first failure is logged, once.
    for (const cb of made[1]!.pending) cb(refused())
    made[1]!.pending[0]!(refused())
    expect(lines).toEqual([
      'LAN front: mDNS on eth0 could not send (ENETUNREACH); other devices may not find this computer there'
    ])
    mdns.close()
  })

  it('are logged again once the network came back after it went', () => {
    const lines: string[] = []
    let links = [HOME]
    vi.useFakeTimers()
    const mdns = makeFrontMdns(
      (line) => lines.push(line),
      () => new RefusingMdns('ENETUNREACH'),
      () => links
    )
    mdns.advertise({ name: 'mousse-abcdefghijkl', port: 4000 })
    expect(lines).toHaveLength(1)
    links = []
    vi.advanceTimersByTime(60_000)
    links = [HOME]
    vi.advanceTimersByTime(60_000)
    expect(lines).toHaveLength(2)
    mdns.close()
  })

  it('reports send failures and recovery via onSendStatus', () => {
    class SwitchableMdns extends FakeMdns {
      code?: string
      override respond(response: { answers: any[]; additionals?: any[] }, cb?: (error?: Error) => void): void {
        super.respond(response)
        cb?.(this.code ? Object.assign(new Error(`send ${this.code}`), { code: this.code }) : undefined)
      }
    }
    const events: Array<{ link: string; ok: boolean; code?: string }> = []
    const socket = new SwitchableMdns()
    socket.code = 'EHOSTUNREACH'
    const mdns = makeFrontMdns(() => undefined, () => socket, () => [HOME], (event) => events.push(event))
    mdns.advertise({ name: 'mousse-abcdefghijkl', port: 4000 })
    socket.code = undefined
    mdns.advertise({ name: 'mousse-abcdefghijkl', port: 4001 })
    expect(events).toEqual([
      { link: 'eth0', ok: false, code: 'EHOSTUNREACH' },
      { link: 'eth0', ok: true }
    ])
    mdns.close()
  })
})

describe('eligibleLinks', () => {
  const v4 = (address: string, netmask = '255.255.255.0', internal = false) => ({
    address,
    netmask,
    family: 'IPv4' as const,
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/24`
  })

  it('keeps real LAN interfaces and skips tunnels, wg*, /32 links, point-to-point/NOARP flags, and 100.64.0.0/10', () => {
    const links = eligibleLinks(
      {
        lo0: [v4('127.0.0.1', '255.0.0.0', true)],
        en1: [v4('192.168.0.59')],
        utun2: [v4('100.89.27.27', '255.255.255.255')],
        utun3: [v4('192.168.99.2')],
        ppp0: [v4('10.8.0.2')],
        tun0: [v4('10.9.0.2')],
        tap0: [v4('10.10.0.2')],
        wg0: [v4('10.200.0.2')],
        ipsec0: [v4('10.30.0.2')],
        awdl0: [v4('169.254.1.2')],
        llw0: [v4('169.254.2.2')],
        slash32: [v4('192.168.88.2', '255.255.255.255')],
        p2pFlag: [v4('192.168.77.2')],
        noArpFlag: [v4('192.168.66.2')],
        cgnatLow: [v4('100.64.0.1', '255.192.0.0')],
        cgnatHigh: [v4('100.127.255.254', '255.192.0.0')],
        belowCgnat: [v4('100.63.255.254')],
        aboveCgnat: [v4('100.128.0.1')]
      },
      (name) => {
        if (name === 'p2pFlag') return IFF_POINTOPOINT
        if (name === 'noArpFlag') return IFF_NOARP
        return 0
      }
    )
    expect(links.map((link) => link.name)).toEqual(['en1', 'belowCgnat', 'aboveCgnat'])
  })
})
