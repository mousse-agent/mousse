/**
 * The LAN front's mDNS: the record the helper used to advertise itself, answered from this service, and browses that
 * read other hosts' records back to `ip:port`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { gather, makeFrontMdns, records, resolved, SERVICE, type Link } from '../../src/mms/netEngine/helper/frontMdns'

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
})
