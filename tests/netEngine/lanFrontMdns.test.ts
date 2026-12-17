/**
 * The LAN front's mDNS: the record the helper used to advertise itself, answered from this service, and browses that
 * read other hosts' records back to `ip:port`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { gather, records, resolved, SERVICE } from '../../src/mms/netEngine/helper/frontMdns'

const ADDRESSES = { v4: ['192.168.1.9'], v6: ['2001:db8::9'] }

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
