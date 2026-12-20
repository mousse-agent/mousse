/**
 * The relay trust rule (`relayTrust`) and relay names (`relayKind`): which relay a paired device offers is used
 * without asking, and which asks first. Inputs listed as the table's rows:
 * - whose the relay is: one of this computer's own relays (by address), Mousse's hosted relay (a mousse.work host,
 *   a destination its own inbound session came through), allowed for another paired device, offered by a device on
 *   the owner's Mousse ID account, or none of these;
 * - a device's relay info listing a trusted relay's id (this computer's own, the hosted relay's) beside an address
 *   of its choosing: the id is the device's word, so it trusts nothing;
 * - the owner's answer: none, Not now / Stop using (dismissed) for this device, or for another device only;
 * - the route already allowed.
 */
import { describe, expect, it } from 'vitest'
import { deviceRelay, dismissKey, relayKind, relayTrust, type RelayKnown, type RelayView } from '../../src/mms/netEngine/relays'

const MAC = 'aa'.repeat(32)
const PHONE = 'bb'.repeat(32)
const LAPTOP = 'cc'.repeat(32)
const OWN_ID = '11'.repeat(32)
const HOSTED_ID = '22'.repeat(32)
const OTHER_ID = '33'.repeat(32)
const OWN = 'relay://203.0.113.9:8443'
const OWN_BY_NAME = 'relay://avarme.example:8443'
const HOSTED = 'relay://r1.relay.mousse.example:443'
const STRANGER = 'relay://198.51.100.7:443'

type Route = { destination: string; approved: boolean; source?: string; relay?: string }

function view(peers: Record<string, Route[]>): RelayView {
  return {
    available: true,
    relays: new Map([[OWN_ID, { id: OWN_ID, endpoint: '203.0.113.9:8443', state: 'registered', callers: 1 }]]),
    peers: new Map(Object.entries(peers).map(([identity, routes]) => [identity, { routes }])),
    grants: new Map()
  }
}

const known = (extra: Partial<RelayKnown> = {}): RelayKnown => ({
  hostedIds: new Set([HOSTED_ID]),
  mousseDestinations: new Set(),
  ...extra
})

describe('the relay trust rule', () => {
  const rows: Array<{
    name: string
    route: Route
    others?: Record<string, Route[]>
    known?: Partial<RelayKnown>
    dismissed?: string[]
    account?: string[]
    trust: ReturnType<typeof relayTrust>
  }> = [
    // Only a Plus computer's managed relay is automatic: every other relay waits for Add route.
    { name: 'own relay, same address', route: { destination: OWN, approved: false }, trust: undefined },
    {
      name: 'Mousse relay on a pairing that is not Plus',
      route: { destination: HOSTED, approved: false, relay: OTHER_ID },
      known: { hostedIds: new Set(), mousseDestinations: new Set([HOSTED]) },
      trust: undefined
    },
    {
      name: 'another address beside this computer’s own relay id',
      route: { destination: OWN_BY_NAME, approved: false, relay: OWN_ID },
      trust: undefined
    },
    {
      name: 'another address beside the hosted relay id',
      route: { destination: HOSTED, approved: false, relay: HOSTED_ID },
      trust: undefined
    },
    {
      name: 'Mousse relay, by a destination an inbound session came through',
      route: { destination: HOSTED, approved: false, relay: OTHER_ID },
      known: { hostedIds: new Set(), mousseDestinations: new Set([HOSTED]) },
      account: [MAC],
      trust: 'mousse'
    },
    {
      name: 'an address another device lists beside the hosted relay id',
      route: { destination: HOSTED, approved: false },
      others: { [LAPTOP]: [{ destination: HOSTED, approved: false, relay: HOSTED_ID }] },
      trust: undefined
    },
    {
      name: 'Mousse relay, by its mousse.work name, with no id heard',
      route: { destination: 'relay://relay-eu1.mousse.work:443', approved: false, relay: OTHER_ID },
      known: { hostedIds: new Set() },
      account: [MAC],
      trust: 'mousse'
    },
    {
      name: 'a name that only looks like mousse.work',
      route: { destination: 'relay://relay.notmousse.work:443', approved: false, relay: OTHER_ID },
      trust: undefined
    },
    {
      name: 'allowed for another device',
      route: { destination: STRANGER, approved: false, relay: OTHER_ID },
      others: { [LAPTOP]: [{ destination: STRANGER, approved: true, source: 'manifest', relay: OTHER_ID }] },
      trust: undefined
    },
    {
      name: 'offered, not allowed, for another device',
      route: { destination: STRANGER, approved: false, relay: OTHER_ID },
      others: { [LAPTOP]: [{ destination: STRANGER, approved: false, relay: OTHER_ID }] },
      trust: undefined
    },
    {
      name: 'offered by a device on the owner’s account',
      route: { destination: STRANGER, approved: false, relay: OTHER_ID },
      account: [MAC],
      trust: undefined
    },
    { name: 'never trusted here', route: { destination: STRANGER, approved: false, relay: OTHER_ID }, trust: undefined },
    { name: 'already allowed', route: { destination: OWN, approved: true, source: 'manifest' }, trust: undefined },
    // The owner's answer stands over every reason.
    {
      name: 'own relay, after Not now or Stop using for this device',
      route: { destination: OWN, approved: false, relay: OWN_ID },
      dismissed: [dismissKey(MAC, OWN)],
      trust: undefined
    },
    {
      name: 'Mousse relay, after Not now for this device',
      route: { destination: HOSTED, approved: false, relay: HOSTED_ID },
      known: { mousseDestinations: new Set([HOSTED]) },
      dismissed: [dismissKey(MAC, HOSTED)],
      trust: undefined
    },
    {
      name: 'allowed for another device, after Not now for this one',
      route: { destination: STRANGER, approved: false },
      others: { [LAPTOP]: [{ destination: STRANGER, approved: true, source: 'owner' }] },
      dismissed: [dismissKey(MAC, STRANGER)],
      trust: undefined
    },
    {
      name: 'account device, after Not now for this device',
      route: { destination: STRANGER, approved: false },
      account: [MAC],
      dismissed: [dismissKey(MAC, STRANGER)],
      trust: undefined
    },
    {
      name: 'own relay, dismissed for another device only',
      route: { destination: OWN, approved: false },
      dismissed: [dismissKey(LAPTOP, OWN)],
      trust: undefined
    }
  ]

  it.each(rows)('$name', (row) => {
    const relays = view({ [MAC]: [row.route], ...row.others })
    expect(
      relayTrust(relays, MAC.toUpperCase(), row.route, {
        known: known(row.known),
        dismissed: new Set(row.dismissed ?? []),
        fromAccount: (identity) => (row.account ?? []).includes(identity.toLowerCase())
      })
    ).toBe(row.trust)
  })

  it('names nothing as Mousse’s or own without knowing so', () => {
    expect(relayKind(undefined, undefined, STRANGER)).toBeUndefined()
    expect(relayKind(view({}), known(), STRANGER)).toBeUndefined()
  })

  it('names a relay by the id of a connection whose key the helper checked', () => {
    expect(relayKind(view({}), known(), OWN_BY_NAME, OWN_ID)).toBe('own')
    expect(relayKind(view({}), known(), HOSTED, HOSTED_ID)).toBe('mousse')
    expect(relayKind(view({}), known(), STRANGER, OTHER_ID)).toBeUndefined()
  })
})

describe('a device’s relay row', () => {
  it('asks only about relays that are not being allowed without asking, and names each relay it shows', () => {
    const relays = view({
      [PHONE]: [
        { destination: STRANGER, approved: false, relay: OTHER_ID },
        { destination: HOSTED, approved: false, relay: HOSTED_ID },
        { destination: OWN, approved: true, source: 'manifest', relay: OWN_ID }
      ]
    })
    const row = deviceRelay(relays, PHONE, Date.now(), new Set(), 3, {
      known: known(),
      skip: (destination) => destination === HOSTED
    })
    expect(row).toEqual({ offered: [STRANGER], allowed: [OWN], kinds: { [OWN]: 'own' } })
  })
})
