import { NetError } from '../../shared/net/errors'
import {
  RELAY_REASON_TEXT,
  type NetEngineDeviceRelay,
  type NetEngineRelay,
  type NetEngineRelayKind,
  type NetEngineRelays
} from '../../shared/netEngine/local'
import { mousseRelayHost, parseRelayDestination } from '../../shared/netEngine/routes'
import { helperCode } from './helper/appChannel'

/**
 * Relays as the app reads them from its helper (Phase 3 §B.5, §B.9, §B.11): this computer's own relays
 * (`relay.list`, `relay.state`), what each pairing's relays need from the owner (`peers.list[].relay`), and which
 * pairings are past this computer's relay limit (`grants.list[].relay`).
 */

/** One pairing's relays, as `peers.list` says. */
export interface PeerRelayView {
  /**
   * `relay` is the relay's id (hex, from its key) as the device's relay info lists it: the device chose it, so it
   * names nothing here (`relayKind`).
   */
  routes: Array<{ destination: string; approved: boolean; source?: string; relay?: string }>
  /** Its manifest's expiry (seconds since 1970) and whether the helper read it stale. */
  manifest?: { expiresAt: number; stale: boolean }
}

/** What the app knows of relays from the helper running now. */
export interface RelayView {
  available: boolean
  /** Own relays, by id, in the helper's order. */
  relays: Map<string, NetEngineRelay>
  /** Each pairing's relays, by its identity. */
  peers: Map<string, PeerRelayView>
  /** Each caller's relay entry at this host (`listed`, `limit`, `no_key`), by identity. */
  grants: Map<string, string>
}

const STATES = new Set<NetEngineRelay['state']>(['registered', 'connecting', 'retrying', 'refused'])
/** Where an approval of a relay route came from; any other source is not the owner's to take back here. */
const SOURCES = new Set(['ticket', 'owner', 'manifest'])

const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

/** A `RelayInfo` (`relay.list`, `relay.enroll`, `relay.state`) as the status shows it; `now` dates `retry_ms`. */
export function readRelayInfo(value: unknown, now: number): NetEngineRelay | undefined {
  if (!value || typeof value !== 'object') return undefined
  const info = value as Record<string, unknown>
  if (typeof info.id !== 'string' || typeof info.endpoint !== 'string') return undefined
  const state = STATES.has(info.state as NetEngineRelay['state'])
    ? (info.state as NetEngineRelay['state'])
    : 'connecting'
  const retryMs = num(info.retry_ms)
  const until = num(info.rotating_until)
  const chainUntil = num(info.chain_full_until)
  return {
    id: info.id,
    endpoint: info.endpoint,
    state,
    ...(typeof info.reason === 'string' && state !== 'registered' ? { reason: info.reason } : {}),
    ...(state === 'retrying' && retryMs !== undefined ? { retryAt: now + retryMs } : {}),
    callers: num(info.callers) ?? 0,
    // Account phones waiting for Allow, listed so they can reach this computer once allowed (mousse-net de787d3).
    ...(num(info.callers_waiting) ? { callersWaiting: num(info.callers_waiting) } : {}),
    // The helper names its own limit; none is assumed here.
    ...(num(info.callers_max) !== undefined ? { callersMax: num(info.callers_max) } : {}),
    ...(until !== undefined && until * 1000 > now ? { rotatingUntil: until * 1000 } : {}),
    // `relay.rotate` answers before the relay takes the new key; `rotating_until` comes with a later `relay.state`.
    ...(info.new_key_pending === true ? { newKeyPending: true } : {}),
    ...(info.new_key_pending === true && info.cancelling === true ? { cancelling: true } : {}),
    // The relay holds as many keys as it allows: no new key until the oldest leaves (`chain_full_until`).
    ...(info.chain_full === true && (chainUntil === undefined || chainUntil * 1000 > now)
      ? { chainFull: true, ...(chainUntil !== undefined ? { chainFullUntil: chainUntil * 1000 } : {}) }
      : {})
  }
}

/** `relay.list`'s answer. */
export function readRelayList(answer: Record<string, unknown>, now: number): Map<string, NetEngineRelay> {
  const out = new Map<string, NetEngineRelay>()
  for (const item of Array.isArray(answer.relays) ? answer.relays : []) {
    const relay = readRelayInfo(item, now)
    if (relay) out.set(relay.id, relay)
  }
  return out
}

/** `peers.list[].relay` of each pairing, by identity. */
export function readPeerRelays(answer: Record<string, unknown> | undefined): Map<string, PeerRelayView> {
  const out = new Map<string, PeerRelayView>()
  for (const peer of Array.isArray(answer?.peers) ? answer.peers : []) {
    if (!peer || typeof peer.identity !== 'string' || !peer.relay || typeof peer.relay !== 'object')
      continue
    const relay = peer.relay as Record<string, unknown>
    const routes: PeerRelayView['routes'] = []
    for (const route of Array.isArray(relay.routes) ? relay.routes : []) {
      if (!route || typeof route.destination !== 'string') continue
      const destination = parseRelayDestination(route.destination)?.destination
      if (!destination || routes.some((item) => item.destination === destination)) continue
      routes.push({
        destination,
        approved: route.approved === true,
        ...(typeof route.source === 'string' ? { source: route.source } : {}),
        ...(typeof route.relay === 'string' && route.relay ? { relay: route.relay.toLowerCase() } : {})
      })
    }
    const manifest = relay.manifest as Record<string, unknown> | null | undefined
    const expiresAt = num(manifest?.expires_at)
    out.set(peer.identity.toLowerCase(), {
      routes,
      ...(manifest && expiresAt !== undefined
        ? { manifest: { expiresAt, stale: manifest.stale === true } }
        : {})
    })
  }
  return out
}

/** `grants.list[].relay` of each caller, by identity: `limit` wins over the others. */
export function readGrantRelays(answer: Record<string, unknown> | undefined): Map<string, string> {
  const out = new Map<string, string>()
  for (const grant of Array.isArray(answer?.grants) ? answer.grants : []) {
    if (!grant || typeof grant.identity !== 'string' || typeof grant.relay !== 'string') continue
    const identity = grant.identity.toLowerCase()
    if (out.get(identity) !== 'limit') out.set(identity, grant.relay)
  }
  return out
}

/** The key of one pairing's relay destination in the dismissed set (`Not now`, `Stop using relay`). */
export const dismissKey = (identity: string, destination: string): string =>
  `${identity.toLowerCase()} ${destination}`

/**
 * What this computer knows of Mousse's hosted relays beyond its pairings' relay info: the ids its helper's hosted
 * relay events name (`plus.relay`; they name a relay only on a connection whose key the helper checked), and the
 * destinations its own inbound relay sessions came through that are not its own relays (the helper takes inbound
 * relay sessions only on its own relays and its hosted relay).
 */
export interface RelayKnown {
  hostedIds: ReadonlySet<string>
  mousseDestinations: ReadonlySet<string>
}

const NOTHING_KNOWN: RelayKnown = { hostedIds: new Set(), mousseDestinations: new Set() }

/** An own relay's destination, `relay://host:port`, from the `host:port` `relay.list` names. */
const ownDestination = (relay: NetEngineRelay): string | undefined =>
  parseRelayDestination(`relay://${relay.endpoint}`)?.destination

/**
 * Whose relay `destination` is: `own`, one of this computer's own relays (its address as this computer added it);
 * `mousse`, a Mousse hosted relay (a `mousse.work` host, or an address this computer's own inbound relay session came
 * through); undefined, neither as far as this computer knows.
 *
 * Only addresses decide, never a relay id from a paired device's relay info: a device chooses the id and the address
 * it lists beside it, so an id would let it name any address "your relay" or "the Mousse relay". `pinnedId` is the
 * relay id of a connection this computer's helper made through the relay, whose key it checked: that one may name it.
 */
export function relayKind(
  view: RelayView | undefined,
  known: RelayKnown = NOTHING_KNOWN,
  destination: string,
  pinnedId?: string
): NetEngineRelayKind | undefined {
  const id = pinnedId?.toLowerCase()
  for (const relay of view?.relays.values() ?? [])
    if ((id && relay.id.toLowerCase() === id) || ownDestination(relay) === destination) return 'own'
  if (id && known.hostedIds.has(id)) return 'mousse'
  if (known.mousseDestinations.has(destination) || mousseRelayHost(destination)) return 'mousse'
  return undefined
}

/** Why an offered relay route is allowed without asking the owner. */
export type RelayTrust = NetEngineRelayKind | 'known' | 'account'

/**
 * The relay trust rule: a relay route `identity` offers is allowed without asking when it is one of this computer's
 * own relays, a Mousse hosted relay, a relay already allowed for another paired device, or offered by a device on
 * the owner's Mousse ID account (`fromAccount`). Never for a route the owner said Not now to or stopped using
 * (`dismissed`), nor one already allowed. Undefined: the owner is asked.
 */
export function relayTrust(
  view: RelayView | undefined,
  identity: string,
  route: PeerRelayView['routes'][number],
  options: { known?: RelayKnown; dismissed?: ReadonlySet<string>; fromAccount?: (identity: string) => boolean } = {}
): RelayTrust | undefined {
  const key = identity.toLowerCase()
  if (!view || route.approved || options.dismissed?.has(dismissKey(key, route.destination))) return undefined
  const kind = relayKind(view, options.known, route.destination)
  if (kind) return kind
  for (const [other, peer] of view.peers)
    if (other !== key && peer.routes.some((item) => item.approved && item.destination === route.destination))
      return 'known'
  return options.fromAccount?.(identity) ? 'account' : undefined
}

/**
 * What one pairing's row shows about relays, or undefined when nothing needs showing. `dismissed` holds the
 * destinations the owner said Not now to or stopped using (`dismissKey`): they are not asked about again. At most
 * `offersShown` are asked about at once; the rest wait their turn. `skip` names offered destinations that are being
 * allowed without asking (`relayTrust`): they are not asked about. `known` names the relays it can.
 */
export function deviceRelay(
  view: RelayView | undefined,
  identity: string,
  now: number,
  dismissed: ReadonlySet<string> = new Set(),
  offersShown = Number.POSITIVE_INFINITY,
  options: { known?: RelayKnown; skip?: (destination: string) => boolean } = {}
): NetEngineDeviceRelay | undefined {
  if (!view) return undefined
  const key = identity.toLowerCase()
  const peer = view.peers.get(key)
  const offered = (
    peer?.routes
      .filter(
        (route) =>
          !route.approved && !dismissed.has(dismissKey(key, route.destination)) && !options.skip?.(route.destination)
      )
      .map((route) => route.destination) ?? []
  ).slice(0, offersShown)
  // Approved through a source of this pairing's own; one approved as this computer's own relay has none.
  const allowed =
    peer?.routes
      .filter((route) => route.approved && route.source && SOURCES.has(route.source))
      .map((route) => route.destination) ?? []
  const stale = !!peer?.manifest && (peer.manifest.stale || peer.manifest.expiresAt * 1000 <= now)
  const limit = view.grants.get(key) === 'limit'
  if (!offered.length && !allowed.length && !stale && !limit) return undefined
  // The limit as this computer's relays name it (`callers_max`), the largest when they differ.
  const maxes = [...view.relays.values()].flatMap((relay) =>
    relay.callersMax === undefined ? [] : [relay.callersMax]
  )
  const kinds: Record<string, NetEngineRelayKind> = {}
  for (const destination of [...offered, ...allowed]) {
    const kind = relayKind(view, options.known, destination)
    if (kind) kinds[destination] = kind
  }
  return {
    ...(offered.length ? { offered } : {}),
    ...(allowed.length ? { allowed } : {}),
    ...(Object.keys(kinds).length ? { kinds } : {}),
    ...(stale ? { stale: true } : {}),
    ...(limit ? { limit: maxes.length ? { callersMax: Math.max(...maxes) } : {} } : {})
  }
}

/** Whether `destination` is one of the relay routes `identity`'s relay info offers here, approved or not. */
export function offeredBy(view: RelayView | undefined, identity: string, destination: string): boolean {
  return !!view?.peers.get(identity.toLowerCase())?.routes.some((route) => route.destination === destination)
}

/** When the next pairing's relay info goes stale (ms since 1970), after `now`. */
export function nextStale(view: RelayView | undefined, now: number): number | undefined {
  let next: number | undefined
  for (const peer of view?.peers.values() ?? []) {
    const at = peer.manifest ? peer.manifest.expiresAt * 1000 : undefined
    if (at !== undefined && at > now && (next === undefined || at < next)) next = at
  }
  return next
}

/** The own relays as the status shows them. */
export function relaysStatus(view: RelayView | undefined): NetEngineRelays | undefined {
  if (!view) return undefined
  return { available: view.available, list: [...view.relays.values()] }
}

/** The link `mousse-relay init` and `enroll` print: `mousse-relay://host:port/#<relay id>.<code>` (§B.9). */
export function relayLink(text: string): string | undefined {
  const value = text.trim()
  return /^mousse-relay:\/\/[^\s/#]+\/#[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{22}$/.test(value) ? value : undefined
}

/** The error code each refusal of a `relay.*` request becomes; its words are `RELAY_REASON_TEXT`'s. */
const RELAY_ERRORS: Record<string, NetError['code']> = {
  bad_link: 'bad_request',
  already: 'conflict',
  unavailable: 'bad_request',
  relay_unreachable: 'route_unreachable',
  relay_refused: 'route_unreachable',
  relay_key: 'forbidden',
  relay_tls: 'route_unreachable',
  relay_timeout: 'route_unreachable',
  relay_protocol: 'route_unreachable',
  relay_not_authorized: 'forbidden',
  store_failed: 'internal',
  no_relay: 'bad_request',
  not_registered: 'peer_offline',
  rotating: 'conflict',
  not_rotating: 'conflict',
  chain_full: 'conflict'
}

/** What Settings says for a relay refusal it has no words for: the helper's own reason never shows. */
export const RELAY_FAILED = "The relay request didn't go through."

/**
 * A helper's refusal of a relay request, as Settings says it (its code stays in `details.reason`). A code with no
 * words here gets one fixed line; an error that is not the helper's (the app's own `NetError`) passes as it is.
 */
export function relayError(error: unknown): unknown {
  const code = helperCode(error)
  if (!code) return error
  const known = RELAY_ERRORS[code]
  return known
    ? new NetError(known, RELAY_REASON_TEXT[code], { details: { reason: code } })
    : new NetError('internal', RELAY_FAILED, { details: { reason: code } })
}
/** How a Mousse relay's destination reaches the window: a key only this run's service resolves, never its address. */
export const HIDDEN_RELAY_PREFIX = 'mousse-relay:'

/**
 * One device's relay info as the window gets it: each destination `hide` names a key for (a Mousse relay's) is sent
 * as that key, so its address never leaves the main process. The keys match one another, so the window still pairs a
 * route with the connection in use.
 */
export function hideRelays(
  relay: NetEngineDeviceRelay | undefined,
  hide: (destination: string) => string | undefined
): NetEngineDeviceRelay | undefined {
  if (!relay) return relay
  const kinds: Record<string, NetEngineRelayKind> = {}
  for (const [destination, kind] of Object.entries(relay.kinds ?? {})) kinds[hide(destination) ?? destination] = kind
  // A hidden one is a Mousse relay, which is all the window may know of it.
  const shown = (destination: string): string => {
    const key = hide(destination)
    if (!key) return destination
    kinds[key] = 'mousse'
    return key
  }
  const offered = relay.offered?.map(shown)
  const allowed = relay.allowed?.map(shown)
  return {
    ...relay,
    ...(offered ? { offered } : {}),
    ...(allowed ? { allowed } : {}),
    ...(Object.keys(kinds).length ? { kinds } : {})
  }
}
