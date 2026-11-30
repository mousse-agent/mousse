/**
 * The LAN front's mDNS: the record the helper used to advertise itself, answered from this service, and browses that
 * read other hosts' records back to `ip:port`.
 */
import { describe, expect, it } from 'vitest'
import {
  gather,
  makeFrontMdns,
  records,
  resolved,
  SERVICE
} from '../../src/mms/netEngine/helper/frontMdns'

const ADDRESSES = { v4: ['192.168.1.9'], v6: ['2001:db8::9'] }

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
      () => fake
    )
    const browse = { questions: [{ name: SERVICE, type: 'PTR' }] }
    fake.emit('query', browse)
    expect(fake.sent).toHaveLength(0)

    mdns.advertise({ name: 'mousse-abcdefghijkl', port: 4000 })
    const announced = fake.sent.length
    fake.emit('query', browse)
    expect(fake.sent).toHaveLength(announced + 1)
    fake.emit('query', { questions: [{ name: '_other._tcp.local', type: 'PTR' }] })
    expect(fake.sent).toHaveLength(announced + 1)

    mdns.advertise(undefined)
    const goodbye = fake.sent.at(-1)!
    expect(goodbye.answers[0]).toMatchObject({ type: 'PTR', ttl: 0 })
    fake.emit('query', browse)
    expect(fake.sent.at(-1)).toBe(goodbye)
  })

  it('collects the answers a browse gets while it waits', async () => {
    const fake = new FakeMdns()
    const mdns = makeFrontMdns(
      () => undefined,
      () => fake
    )
    const found = mdns.browse(50)
    expect(fake.queries).toEqual([{ questions: [{ name: SERVICE, type: 'PTR' }] }])
    fake.emit(
      'response',
      records('mousse-mnopqrstuvwx', 4100, 120, { v4: ['192.168.1.20'], v6: [] })
    )
    await expect(found).resolves.toEqual(['192.168.1.20:4100'])
  })
})
