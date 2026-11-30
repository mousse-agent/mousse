/**
 * The LAN front's mDNS: the record the helper used to advertise itself, answered from this service, and browses that
 * read other hosts' records back to `ip:port`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  eligibleLinks,
  gather,
  makeFrontMdns,
  onLink,
  records,
  resolved,
  SERVICE,
  type Link
} from '../../src/mms/netEngine/helper/frontMdns'

const ADDRESSES = { v4: ['192.168.1.9'], v6: ['2001:db8::9'] }
const HOME: Link = { name: 'eth0', v4: '192.168.1.9', netmask: '255.255.255.0', addresses: ADDRESSES }
const LAB: Link = {
  name: 'eth1',
  v4: '10.0.0.9',
  netmask: '255.255.0.0',
  addresses: { v4: ['10.0.0.9'], v6: [] }
}
const FROM_HOME = { address: '192.168.1.30', port: 5353 }
const FROM_LAB = { address: '10.0.4.4', port: 5353 }

afterEach(() => {
  vi.useRealTimers()
})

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

describe('the advertised record', () => {
  it('reads back to this host’s addresses on its port', () => {
    const seen = { srv: new Map(), hosts: new Map() }
    const { answers, additionals } = records('mousse-abcdefghijkl', 4000, 120, ADDRESSES)
    gather({ answers, additionals }, seen)
    expect(resolved(seen)).toEqual(['192.168.1.9:4000', '[2001:db8::9]:4000'])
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

  it('leaves out IPv6 link-local addresses a browse finds', () => {
    const seen = { srv: new Map(), hosts: new Map() }
    gather(
      {
        answers: [
          {
            name: `mousse-x.${SERVICE}`,
            type: 'SRV',
            data: { port: 4000, target: 'mousse-x.local' }
          },
          { name: 'mousse-x.local', type: 'AAAA', data: 'fe80::1' },
          { name: 'mousse-x.local', type: 'A', data: '10.0.0.4' }
        ]
      },
      seen
    )
    expect(resolved(seen)).toEqual(['10.0.0.4:4000'])
  })
})

describe('the responder', () => {
  it('answers a browse for the service only while it advertises, and says goodbye when it stops', () => {
    const fake = new FakeMdns()
    const mdns = makeFrontMdns(
      () => undefined,
      () => fake,
      () => [HOME]
    )
    const browse = { questions: [{ name: SERVICE, type: 'PTR' }] }
    fake.emit('query', browse, FROM_HOME)
    expect(fake.sent).toHaveLength(0)

    mdns.advertise({ name: 'mousse-abcdefghijkl', port: 4000 })
    const announced = fake.sent.length
    fake.emit('query', browse, FROM_HOME)
    expect(fake.sent).toHaveLength(announced + 1)
    fake.emit('query', { questions: [{ name: '_other._tcp.local', type: 'PTR' }] }, FROM_HOME)
    expect(fake.sent).toHaveLength(announced + 1)

    mdns.advertise(undefined)
    const goodbye = fake.sent.at(-1)!
    expect(goodbye.answers[0]).toMatchObject({ type: 'PTR', ttl: 0 })
    fake.emit('query', browse, FROM_HOME)
    expect(fake.sent.at(-1)).toBe(goodbye)
    mdns.close()
  })

  it('collects the answers a browse gets while it waits', async () => {
    const fake = new FakeMdns()
    const mdns = makeFrontMdns(
      () => undefined,
      () => fake,
      () => [HOME]
    )
    const found = mdns.browse(50)
    expect(fake.queries).toEqual([{ questions: [{ name: SERVICE, type: 'PTR' }] }])
    fake.emit(
      'response',
      records('mousse-mnopqrstuvwx', 4100, 120, { v4: ['192.168.1.20'], v6: [] })
    )
    await expect(found).resolves.toEqual(['192.168.1.20:4100'])
    mdns.close()
  })

  it('runs on every network: each asks and announces out of its own, and answers its own with its own addresses', () => {
    const sockets = new Map<string, FakeMdns>()
    const mdns = makeFrontMdns(
      () => undefined,
      (link) => {
        const fake = new FakeMdns()
        sockets.set(link.name, fake)
        return fake
      },
      () => [HOME, LAB]
    )
    const home = sockets.get('eth0')!
    const lab = sockets.get('eth1')!
    void mdns.browse(10)
    expect(home.queries).toHaveLength(1)
    expect(lab.queries).toHaveLength(1)

    mdns.advertise({ name: 'mousse-abcdefghijkl', port: 4000 })
    expect(home.sent).toHaveLength(1)
    expect(lab.sent).toHaveLength(1)
    const seen = { srv: new Map(), hosts: new Map() }
    gather(lab.sent[0]!, seen)
    expect(resolved(seen)).toEqual(['10.0.0.9:4000'])

    // A query from the lab network is answered there only.
    lab.emit('query', { questions: [{ name: SERVICE, type: 'PTR' }] }, FROM_LAB)
    home.emit('query', { questions: [{ name: SERVICE, type: 'PTR' }] }, FROM_LAB)
    expect(lab.sent).toHaveLength(2)
    expect(home.sent).toHaveLength(1)
    mdns.close()
  })

  it('starts on a network that appears and announces there at once; says goodbye on one that goes', () => {
    vi.useFakeTimers()
    let now: Link[] = [HOME]
    const sockets = new Map<string, FakeMdns>()
    const mdns = makeFrontMdns(
      () => undefined,
      (link) => {
        const fake = new FakeMdns()
        sockets.set(link.name, fake)
        return fake
      },
      () => now
    )
    mdns.advertise({ name: 'mousse-abcdefghijkl', port: 4000 })
    now = [LAB]
    vi.advanceTimersByTime(60_000)
    expect(sockets.get('eth1')!.sent).toHaveLength(1)
    expect(sockets.get('eth0')!.sent.at(-1)!.answers[0]).toMatchObject({ ttl: 0 })
    expect(sockets.get('eth0')!.destroyed).toBe(true)
    mdns.close()
  })
})

describe('networks', () => {
  it('lists each interface with an IPv4 address off loopback, with its own addresses', () => {
    const links = eligibleLinks({
      lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '', internal: true, cidr: null }],
      eth0: [
        { address: '192.168.1.9', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: null },
        { address: 'fe80::9', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '', internal: false, cidr: null, scopeid: 2 },
        { address: '2001:db8::9', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '', internal: false, cidr: null, scopeid: 0 }
      ],
      v6only: [{ address: '2001:db8::7', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '', internal: false, cidr: null, scopeid: 0 }]
    })
    expect(links).toEqual([HOME])
  })

  it.each([
    ['192.168.1.30', HOME, true],
    ['192.168.2.30', HOME, false],
    ['10.0.200.1', LAB, true],
    ['::ffff:10.0.200.1', LAB, true],
    [undefined, HOME, false],
    ['2001:db8::1', HOME, false]
  ])('a query from %s is on %s: %s', (from, link, on) => {
    expect(onLink(from, link)).toBe(on)
  })
})
