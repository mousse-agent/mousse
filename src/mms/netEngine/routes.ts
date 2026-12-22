import { GRANT_WAYS, isNetEngineWay, type GrantWay, type NetEngineJoinHint } from '../../shared/netEngine/local'
import {
  automaticRoute,
  isLoopbackIp,
  isMousseRelayKey,
  parseRoute,
  routeClass,
  ticketDestinations
} from '../../shared/netEngine/routes'
import { packagedBuild } from './limits'
import type { EnginePeerRow } from './store'

/** 1a's limit on the routes a pairback carries, and on each one's length (1b §1.3 keeps it). */
export const PAIRBACK_MAX_ROUTES = 8
export const PAIRBACK_MAX_ROUTE_BYTES = 255

/**
 * Whether a `tcp://` route is an address in a private range, as the helper reads one (design §5.3, 1b §1.2): 10/8,
 * 172.16/12, 192.168/16, 169.254/16 or fc00::/7 outside the tailnet range, an IPv4-mapped address as its IPv4.
 * Loopback, tailnet (100.64/10) and public addresses are not; nor is a name.
 */
export function privateRoute(route: string): boolean {
  return automaticRoute(route)
}

/**
 * The classes checks give loopback ports (`MOUSSE_NET_TEST_CLASS_MAP`, which the debug helper reads too):
 * `<port>=<class>` entries separated by commas, plus an optional `*=<class>` for every port the map leaves out.
 * Unmapped loopback counts as `lan`.
 */
export function testClassMap(env: NodeJS.ProcessEnv = process.env): Map<number | '*', string> {
  const map = new Map<number | '*', string>()
  for (const entry of (env.MOUSSE_NET_TEST_CLASS_MAP ?? '').split(',')) {
    const match = /^\s*(\d{1,5}|\*)\s*=\s*(lan|tailnet|public)\s*$/.exec(entry)
    if (match) map.set(match[1] === '*' ? '*' : Number(match[1]), match[2]!)
  }
  return map
}

/** The class the check's map gives loopback `port`, if any. */
function mappedClass(port: number | undefined): string | undefined {
  if (port === undefined) return undefined
  const map = testClassMap()
  return map.get(port) ?? map.get('*')
}

/** The class a check maps a loopback route's port to, in an unpackaged build (`tailnet` or `public`). */
export function loopbackClass(route: string): 'tailnet' | 'public' | undefined {
  if (packagedBuild() || automaticRoute(route) || !automaticRoute(route, true)) return undefined
  const cls = mappedClass(parseRoute(route)?.port)
  return cls === 'tailnet' || cls === 'public' ? cls : undefined
}

/**
 * 1a's automatic rule as this build's helper applies it (1b §1.3): private-range `tcp` literals, and loopback too
 * in an unpackaged build, whose debug helper dials it so checks run on one computer, except on a port the checks
 * map to another class.
 */
export function automatic(route: string): boolean {
  if (automaticRoute(route)) return true
  if (packagedBuild() || !automaticRoute(route, true)) return false
  const cls = mappedClass(parseRoute(route)?.port)
  return cls === undefined || cls === 'lan'
}

/**
 * What Connect approves (§1.3): every dialable hint of the ticket outside the private ranges, as the join's
 * `approved`. Loopback hints of an unpackaged build count too, whatever class the checks map them to; approving an
 * automatic hint changes nothing. A relay hint is approved as its destination, `relay://host:port` (Phase 3
 * §B.11, source `ticket`).
 */
export function approvedHints(hints: readonly string[]): string[] {
  return ticketDestinations(hints, !packagedBuild())
    .filter((hint) => !privateRoute(hint.route))
    .map((hint) => hint.destination ?? hint.route)
}

/**
 * The routes a joiner's pairback carries (§1.3): its advertised routes under the automatic rule, then those the
 * owner ticked under "Also share", within the route count and size limits.
 */
export function pairbackRoutes(info: Record<string, unknown>, share: readonly string[]): string[] {
  const advertised = Array.isArray(info.routes)
    ? info.routes.filter((route): route is string => typeof route === 'string')
    : []
  const out: string[] = []
  const push = (route: string) => {
    if (!out.includes(route) && route.length <= PAIRBACK_MAX_ROUTE_BYTES) out.push(route)
  }
  for (const route of advertised) if (automatic(route)) push(route)
  for (const route of share) {
    const parsed = parseRoute(route)
    if (parsed && (parsed.kind === 'tcp' || parsed.kind === 'wss')) push(route)
  }
  return out.slice(0, PAIRBACK_MAX_ROUTES)
}

/**
 * The ways the computer this one pairs back with may use to reach it (its grant's ways): the class of each route the
 * pairback offers, and the same network, where it finds this computer by itself. Relays are not pairback routes: the
 * helper offers this computer's relays to its peers itself (its relay info), which dial them, so `relay` comes with
 * them, and Direct QUIC, punched through a relay connection, only with a relay.
 */
export function pairbackWays(routes: readonly string[], relay: boolean): GrantWay[] {
  const ways = new Set<GrantWay>(['lan'])
  for (const route of routes) {
    const parsed = parseRoute(route)
    if (!parsed) continue
    const cls = automatic(route) ? 'lan' : (loopbackClass(route) ?? routeClass(parsed))
    if (cls !== 'forbidden') ways.add(cls)
  }
  if (relay) ways.add('relay').add('quic')
  return GRANT_WAYS.filter((way) => ways.has(way))
}

/**
 * Whether this computer offers a relay to its peers now, as its helper's `relay.list` says: one of its own relays (the
 * relay info lists each one set up, whatever its state), or a Mousse relay its account manages.
 */
export function offersRelay(list: Record<string, unknown> | undefined): boolean {
  const any = (value: unknown): boolean => Array.isArray(value) && value.length > 0
  return any(list?.relays) || any(list?.managed_relays)
}

/**
 * The host's reading of a pairback's routes (§1.3): those under the automatic rule go to `peer.add`; other `tcp`
 * and `wss` routes are held as suggestions ("Addresses <B> offered") until the owner taps Use; forbidden literals
 * are dropped. Plain `ws` and `ssh` are refused (undefined).
 */
export function splitPairback(
  routes: readonly string[]
): { automatic: string[]; offered: string[] } | undefined {
  const out = { automatic: [] as string[], offered: [] as string[] }
  for (const route of routes.slice(0, PAIRBACK_MAX_ROUTES)) {
    if (route.length > PAIRBACK_MAX_ROUTE_BYTES) continue
    const parsed = parseRoute(route)
    if (!parsed) continue
    if (parsed.kind === 'ws' || parsed.kind === 'ssh') return undefined
    if (automatic(route)) {
      out.automatic.push(route)
      continue
    }
    const loopback = parsed.literal && isLoopbackIp(parsed.host) && !packagedBuild()
    if (routeClass(parsed) === 'forbidden' && !loopback) continue
    out.offered.push(route)
  }
  return out
}

/**
 * `join.check`'s hints as the pairing window gets them. A Mousse relay hint (`relay_kind: "mousse"`) comes from the
 * helper as its opaque `mousse-relay:<id>` key, in `route` and `destination` alike; one that carries anything else is
 * dropped, so no hosted relay address reaches the window.
 */
export function readJoinHints(answer: Record<string, unknown>): NetEngineJoinHint[] {
  return (Array.isArray(answer.hints) ? answer.hints : []).flatMap((entry: unknown): NetEngineJoinHint[] => {
    if (!entry || typeof entry !== 'object') return []
    const hint = entry as Record<string, unknown>
    if (typeof hint.route !== 'string') return []
    if (
      hint.relay_kind === 'mousse' &&
      (!isMousseRelayKey(hint.route) || (hint.destination != null && hint.destination !== hint.route))
    )
      return []
    const eligibility =
      hint.eligibility === 'automatic' || hint.eligibility === 'approval_required' ? hint.eligibility : 'skip'
    const local =
      hint.local === 'interface_present' || hint.local === 'no_matching_interface' ? hint.local : 'unknown'
    return [
      {
        route: hint.route,
        way: isNetEngineWay(hint.way) ? hint.way : null,
        eligibility,
        ...(typeof hint.reason === 'string' && hint.reason ? { reason: hint.reason } : {}),
        local
      }
    ]
  })
}

/** An SSH route entry as `peer.addresses.set` takes it (§3.4 step 5). */
export interface SshRouteEntry {
  route_id: string
  selector: string
  shell: string
}

/**
 * The owner's routes as `peer.addresses.set` takes them: the addresses as text, then the row's SSH route as
 * `{route_id, selector, shell}` when it was added over SSH and that way is on.
 */
export function ownerRoutes(
  row: Pick<EnginePeerRow, 'ssh' | 'waysOff'>,
  addresses: readonly string[]
): Array<string | SshRouteEntry> {
  const ssh = row.waysOff?.ssh ? undefined : row.ssh
  return [
    ...addresses,
    ...(ssh?.routeId && ssh.selector
      ? [{ route_id: ssh.routeId, selector: ssh.selector, shell: ssh.shell ?? 'sh' }]
      : [])
  ]
}
