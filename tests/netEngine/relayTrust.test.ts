/**
 * The relay trust rule (`relayTrust`) and a device's relay row (`deviceRelay`), by whose relay the helper says each
 * route is (§7 `relay_kind`). Inputs listed as the table's rows:
 * - the helper's kind: `mousse` (a fleet relay, named by its opaque key), `own`, or `other`;
 * - whether the offering device is on the owner's Mousse ID account;
 * - the owner's answer: none, Not now / Stop using (dismissed) for this device, or for another device only;
 * - the route already allowed.
 */
import { describe, expect, it } from 'vitest'
import { deviceRelay, dismissKey, readPeerRelays, relayTrust, type RelayView } from '../../src/mms/netEngine/relays'
import type { NetEngineRelayKind } from '../../src/shared/netEngine/local'

const MAC = 'aa'.repeat(32)
const PHONE = 'bb'.repeat(32)
const LAPTOP = 'cc'.repeat(32)
const OWN = 'relay://203.0.113.9:8443'
const MOUSSE = `mousse-relay:${'22'.repeat(32)}`
const STRANGER = 'relay://198.51.100.7:443'

type Route = { destination: string; approved: boolean; source?: string; kind: NetEngineRelayKind }

function view(peers: Record<string, Route[]>): RelayView {
  return {
    available: true,
    relays: new Map(),
    peers: new Map(Object.entries(peers).map(([identity, routes]) => [identity, { routes }])),
    grants: new Map()
  }
}

describe('the relay trust rule', () => {
  const rows: Array<{
    name: string
    route: Route
    others?: Record<string, Route[]>
    dismissed?: string[]
    account?: string[]
    trust: ReturnType<typeof relayTrust>
  }> = [
    // Only a Plus computer's managed relay is automatic: every other relay waits for Add route.
    { name: 'Mousse relay from a device on the account', route: { destination: MOUSSE, approved: false, kind: 'mousse' }, account: [MAC], trust: 'mousse' },
    { name: 'Mousse relay on a pairing that is not Plus', route: { destination: MOUSSE, approved: false, kind: 'mousse' }, trust: undefined },
    { name: 'own relay', route: { destination: OWN, approved: false, kind: 'own' }, account: [MAC], trust: undefined },
    { name: 'other relay from a device on the account', route: { destination: STRANGER, approved: false, kind: 'other' }, account: [MAC], trust: undefined },
    {
      name: 'allowed for another device',
      route: { destination: STRANGER, approved: false, kind: 'other' },
      others: { [LAPTOP]: [{ destination: STRANGER, approved: true, source: 'manifest', kind: 'other' }] },
      trust: undefined
    },
    { name: 'already allowed', route: { destination: MOUSSE, approved: true, source: 'manifest', kind: 'mousse' }, account: [MAC], trust: undefined },
    // The owner's answer stands over every reason.
    {
      name: 'Mousse relay, after Not now for this device',
      route: { destination: MOUSSE, approved: false, kind: 'mousse' },
      account: [MAC],
      dismissed: [dismissKey(MAC, MOUSSE)],
      trust: undefined
    },
    {
      name: 'Mousse relay, dismissed for another device only',
      route: { destination: MOUSSE, approved: false, kind: 'mousse' },
      account: [MAC],
      dismissed: [dismissKey(LAPTOP, MOUSSE)],
      trust: 'mousse'
    }
  ]

  it.each(rows)('$name', (row) => {
    const relays = view({ [MAC]: [row.route], ...row.others })
    expect(
      relayTrust(relays, MAC.toUpperCase(), row.route, {
        dismissed: new Set(row.dismissed ?? []),
        fromAccount: (identity) => (row.account ?? []).includes(identity.toLowerCase())
      })
    ).toBe(row.trust)
  })
})

describe('a device’s relay row', () => {
  it('asks only about relays that are not being allowed without asking, and names each relay as the helper does', () => {
    const relays = view({
      [PHONE]: [
        { destination: STRANGER, approved: false, kind: 'other' },
        { destination: MOUSSE, approved: false, kind: 'mousse' },
        { destination: OWN, approved: true, source: 'manifest', kind: 'own' }
      ]
    })
    const row = deviceRelay(relays, PHONE, Date.now(), new Set(), 3, { skip: (destination) => destination === MOUSSE })
    expect(row).toEqual({ offered: [STRANGER], allowed: [OWN], kinds: { [STRANGER]: 'other', [OWN]: 'own' } })
  })

  it('builds a Mousse relay from the helper’s opaque key and region only: no address reaches the window', () => {
    const peers = readPeerRelays({
      peers: [
        {
          identity: PHONE.toUpperCase(),
          relay: {
            routes: [
              { destination: MOUSSE.toUpperCase().replace('MOUSSE-RELAY', 'mousse-relay'), relay_kind: 'mousse', region: 'eu', approved: false },
              { destination: STRANGER, relay_kind: 'other', approved: false },
              // Neither a relay address nor a Mousse relay key: dropped.
              { destination: 'mousse-relay:not-an-id', relay_kind: 'mousse', approved: false },
              { destination: 'relay://203.0.113.5:443', relay_kind: 'bogus', approved: false }
            ]
          }
        }
      ]
    })
    expect(peers.get(PHONE)?.routes).toEqual([
      { destination: MOUSSE, approved: false, kind: 'mousse' },
      { destination: STRANGER, approved: false, kind: 'other' },
      // A word the desktop does not know is `other`, never Mousse's or own.
      { destination: 'relay://203.0.113.5:443', approved: false, kind: 'other' }
    ])
    const row = deviceRelay({ ...view({}), peers }, PHONE, Date.now())
    expect(row).toEqual({ offered: [MOUSSE, STRANGER, 'relay://203.0.113.5:443'], kinds: { [MOUSSE]: 'mousse', [STRANGER]: 'other', 'relay://203.0.113.5:443': 'other' } })
    expect(JSON.stringify(row)).not.toMatch(/mousse\.work|region/)
  })

  it('keeps an automatically approved Mousse relay without an approval source, while still hiding an own relay without one', () => {
    const peers = readPeerRelays({
      peers: [
        {
          identity: MAC.toUpperCase(),
          relay: {
            routes: [
              { destination: MOUSSE, relay_kind: 'mousse', from: 'manifest', approved: true, source: null },
              { destination: OWN, relay_kind: 'own', from: 'manifest', approved: true, source: null },
              { destination: STRANGER, relay_kind: 'other', from: 'manifest', approved: true, source: null }
            ]
          }
        }
      ]
    })
    const row = deviceRelay({ ...view({}), peers }, MAC, Date.now())
    expect(row).toEqual({ allowed: [MOUSSE], kinds: { [MOUSSE]: 'mousse' } })
  })
})
