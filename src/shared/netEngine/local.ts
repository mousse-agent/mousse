import type { AccessPresetFields, AccessPresetId } from '../net/accessPresets'
import type { DeviceAccess } from './deviceAccess'
import { parseIpv4, parseIpv6, parseRoute, type RouteClass, type TicketDestination } from './routes'

/**
 * The daemon methods a Mousse window calls for the new networking (Phase 1a): the switch, the devices and their
 * pairing. They are local only: a window of this computer calls them, and no paired computer can (they are not on
 * `ENGINE_OWNER_METHODS`).
 */
export const NET_ENGINE_LOCAL_METHODS = [
  'netEngine.status',
  'netEngine.enable',
  'netEngine.disable',
  'netEngine.invite',
  'netEngine.invite.cancel',
  'netEngine.approve',
  'netEngine.join',
  'netEngine.join.code',
  'netEngine.retry',
  'netEngine.route.choose',
  // Which ways one device may use to reach this computer (its grant's ways)
  'netEngine.remove',
  'netEngine.address.add',
  'netEngine.plus.signIn',
  'netEngine.plus.cancel',
  'netEngine.plus.code',
  'netEngine.plus.refresh',
  'netEngine.plus.signOut',
  // The Mousse ID picture: the default pictures Plus offers, and choosing one of them
  'netEngine.plus.pictures',
  'netEngine.plus.setPicture',
  // An own photo as the picture, and the username (whether a name is free, and taking it)
  'netEngine.plus.setPhoto',
  'netEngine.plus.checkUsername',
  'netEngine.plus.setUsername',
  'netEngine.removeEverywhere.plan',
  'netEngine.removeEverywhere.answer',
  'netEngine.loginStart',
  // "Work on threads", the safety switch, while v1 networking is off (its Devices group has it otherwise)
  'netEngine.workOnThreads',
  'netEngine.plusAddress',
  // Phase 1b: routes (§1.3, §1.5, §4.3)
  'netEngine.route.remove',
  // One whole way to a device (Same network, Tailscale, relay, …) on or off, in both directions at once
  'netEngine.way.set',
  'netEngine.ended.dismiss',
  'netEngine.accessNotice.dismiss',
  'netEngine.address.use',
  'netEngine.join.preview',
  'netEngine.routes.config',
  'netEngine.routes.removeTunnel',
  'netEngine.routes.test',
  'netEngine.cloudflare.connect',
  'netEngine.cloudflare.stop',
  'netEngine.cloudflare.forget',
  // The pairing flow (protocol 1.2): which ways can make a code, and a link read and tried before Connect
  'netEngine.routes.available',
  'netEngine.join.check',
  'netEngine.join.probe',
  'netEngine.join.probe.cancel',
  // Phase 1b: Add over SSH (§3.4)
  'netEngine.ssh.resolve',
  'netEngine.ssh.probe',
  'netEngine.ssh.trust',
  'netEngine.ssh.profiles',
  'netEngine.ssh.connect',
  // Phase 3: relays (§B.9, §B.11)
  'netEngine.relay.enroll',
  'netEngine.relay.remove',
  'netEngine.relay.rotate',
  'netEngine.relay.allow',
  'netEngine.relay.disallow',
  'netEngine.relay.dismiss',
  // What this computer may do on another one: ask its owner for a level, take that back, or lower it here. What
  // another one may do here: answer what it asks for, or set it (letting it in first when it was only used)
  'netEngine.access.ask',
  'netEngine.access.cancel',
  'netEngine.access.lower',
  'netEngine.access.answer',
  'netEngine.access.let',
  // A device cut off for its version: a window asks to be the one that shows its notice (pair-with-IP design §5)
  'netEngine.versionNotice.claim',
  // A phone joined the Plus account: a window asks to be the one that shows its notice
  'netEngine.accountPhoneNotice.claim',
  // A phone on the Plus account waiting for Allow: Allow (with its level), Not now or Block; Allow… on a waiting
  // phone's row opens its card again
  'netEngine.account.answer',
  'netEngine.account.reopen',
  // Unblock on a blocked phone's row: it waits for Allow again
  'netEngine.account.unblock',
  // "Accept phone approvals from your other computers" (account trust §16), on or off
  'netEngine.account.acceptShared',
  // This computer's network key was replaced: Dismiss on its one notice
  'netEngine.keyNotice.dismiss',
  // Pair with IP, joiner side (pair-with-IP design §4): an address and a code typed here, its Cancel, and the
  // outcome dropped once the dialog has shown it. The host's side is `netEngine.invite {kind: "direct"}`, and
  // `netEngine.invite.code` gives a reopened dialog the code of the invitation it shows (never in the status).
  'netEngine.invite.code',
  'netEngine.join.direct',
  'netEngine.join.direct.cancel',
  'netEngine.join.direct.dismiss'
] as const
export type NetEngineLocalMethod = (typeof NET_ENGINE_LOCAL_METHODS)[number]

/** A Send link this computer shows (§5.1): the code to read out and the tries left, until it ends. */
export interface NetEngineLinkInvite {
  invitation: string
  code: string
  attemptsLeft: number
  expiresAt?: number
  /** Why it ended: `used`, `attempts_exhausted`, `expired`, `cancelled`. */
  ended?: string
  /** The pairing it made, once the other computer was let in. */
  node?: string
}

/** A Send link join running here (§5.3): whether it waits for the code, and the tries left. */
export interface NetEngineLinkJoin {
  invitation: string
  node?: string
  needsCode: boolean
  attemptsLeft?: number
  /** The last code typed did not work. */
  wrong?: boolean
}

/**
 * A Pair with IP invitation this computer shows (pair-with-IP design §4): the address and the code to read out, the
 * tries left and when it expires, until it ends or is cancelled.
 */
export interface NetEngineDirectInvite {
  invitation: string
  way: 'lan' | 'tailnet'
  /** `host:port`, the way's first address. */
  address: string
  /** The way's other addresses. */
  addresses: string[]
  /**
   * This computer's name, as the other computer may type it instead of the IP address (with the same port): given by
   * networking that reads one, lowercased; never `localhost`.
   */
  hostName?: string
  /** `XXXX-XXXX-XXXX`: only in the reply that made it (or `netEngine.invite.code`), never in the status or logs. */
  code?: string
  attemptsLeft: number
  /** Seconds since 1970. */
  expiresAt?: number
  /** Why it ended (`used`, `attempts_exhausted`, `invitation_invalid`, `cancelled`, …). */
  ended?: string
  /** The device it let in, once enrolled: its name, and its row once it has one. */
  enrolled?: { name: string; node?: string }
}

/**
 * An invitation this computer made that is still open (Active invites): a code-free link, used with Allow, or a Pair
 * with IP code. It stays open after its dialog closes, until it is used, expires or is revoked. Never with its link
 * or code: Copy asks `netEngine.invite.code` for them.
 */
export interface NetEngineInvite {
  invitation: string
  /** `link`: a code-free pairing link (QR code and link); `ip`: a Pair with IP code. */
  kind: 'link' | 'ip'
  /** The one way it carries, when it names one. */
  way?: NetEngineWay
  /** Seconds since 1970. */
  expiresAt?: number
  /** A Pair with IP code: the tries left. */
  attemptsLeft?: number
}

/** Where a Pair with IP join is (`join.progress`). */
export type NetEngineDirectStep = 'connecting' | 'checking_code' | 'awaiting_approval' | 'reconnecting'

/**
 * A Pair with IP join run from here (pair-with-IP design §4): the address typed (never the code), its step, this
 * computer's short device id for the other computer's Allow, and how it ended.
 */
export interface NetEngineDirectJoin {
  /** This computer's own id for it (a join the helper resumed at startup has one too). */
  join: string
  /** The helper's flow, once it said; Cancel names it. */
  flow?: string
  /** The address typed; absent for a join the helper resumed at startup. */
  address?: string
  step?: NetEngineDirectStep
  /** This computer's short device id, as the other computer's Allow shows it. */
  shortId?: string
  /** It paired: the row it made. */
  done?: { node: string; name: string }
  /** How it ended otherwise: the helper's error code, and the tries left when it names them. */
  error?: string
  attemptsLeft?: number
  /** Cancel was tapped and the helper has not answered it yet. */
  cancelling?: boolean
}

/** The Pair with IP code's alphabet (Crockford base32; pair-with-IP design §1.1). */
export const DIRECT_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/**
 * A typed Pair with IP code as the helper reads it (§1.1 "Entry"): spaces and dashes dropped, letters uppercased, O
 * read as 0 and I, L as 1. The 12 characters in three groups (`K7QM-2XPA-9RTE`), or undefined when it isn't one.
 */
export function directCode(typed: string): string | undefined {
  let code = ''
  for (const char of typed.replace(/[ -]/g, '').toUpperCase()) {
    const read = char === 'O' ? '0' : char === 'I' || char === 'L' ? '1' : char
    if (!DIRECT_CODE_ALPHABET.includes(read)) return undefined
    code += read
  }
  return code.length === 12 ? `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}` : undefined
}

/** A typed or shown Pair with IP host that is a computer name, not an IPv4 or IPv6 address. */
export const isDirectName = (host: string): boolean => !!host && !parseIpv4(host) && !host.includes(':')

/** `host:port` (an IPv6 address in brackets) split for showing: the host without brackets, and the port. */
export function splitDirectAddress(address: string): { host: string; port: string } {
  const v6 = /^\[([^\]]+)\]:(\d+)$/.exec(address)
  if (v6) return { host: v6[1]!, port: v6[2]! }
  const at = address.lastIndexOf(':')
  return at > 0 ? { host: address.slice(0, at), port: address.slice(at + 1) } : { host: address, port: '' }
}

/** The longest Pair with IP address: a 253-byte name, `:` and a five-digit port. */
export const DIRECT_ADDRESS_MAX = 253 + 1 + 5

/**
 * A typed Pair with IP address as the helper reads it before dialling (wire 10.9, "Before dialing"), or undefined for
 * one it refuses as `bad_address`: the route grammar's `<name>:<port>`, `<IPv4>:<port>` or `[<IPv6>]:<port>` (10.2.1)
 * with spaces around it dropped, and neither an IPv4-mapped IPv6 address nor a name whose every label is a number
 * (decimal, or `0x` and hex digits or nothing), which a resolver may read as an IPv4 address. Checked against the
 * helper's own cases (tests/netEngine/fixtures/direct-address.json).
 */
export function parseDirectAddress(text: string): { host: string; port: number; name: boolean } | undefined {
  const inner = text.replace(/^ +| +$/g, '')
  // Only spaces are dropped; the route reader would drop any white space.
  if (inner !== inner.trim()) return undefined
  const route = parseRoute(`tcp://${inner}`)
  if (!route) return undefined
  if (route.literal) {
    const v6 = route.host.includes(':') ? parseIpv6(route.host) : undefined
    if (v6 && v6.subarray(0, 10).every((byte) => byte === 0) && v6[10] === 0xff && v6[11] === 0xff) return undefined
    return { host: route.host, port: route.port, name: false }
  }
  if (route.host.split('.').every((label) => /^(?:0x[0-9a-f]*|[0-9]+)$/.test(label))) return undefined
  return { host: route.host, port: route.port, name: true }
}

/**
 * What Pair with IP's joiner typed, as `join.direct` takes it (`host:port`, an IPv6 address in brackets), or the first
 * thing to fix. The computer field takes a name, an IPv4 address, or an IPv6 address with or without
 * brackets; a port typed after it (`192.168.1.20:47100`) is used when the Port field is empty. An address the helper
 * would refuse as `bad_address` is never returned.
 */
export function directAddress(computer: string, portText: string): { address: string } | { error: string } {
  let host = computer.trim()
  let port = portText.trim()
  const inline = /^(\[[^\]]*\]|[^:]*):(\d*)$/.exec(host)
  if (inline) {
    host = inline[1]!
    if (!port) port = inline[2]!
  }
  if (!host) return { error: 'Type its computer name or IP address.' }
  if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`
  // The computer is read first, with a stand-in port, so its fix is asked for before the port's.
  const read = parseDirectAddress(`${host}:1`)
  if (!read) return { error: 'That isn’t a computer name or IP address.' }
  if (!port) return { error: 'Type its port.' }
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) return { error: 'The port is a number from 1 to 65535.' }
  return { address: `${host}:${port}` }
}

/** A short device id (16 hex digits) in groups of four, as both computers show it. */
export const groupedId = (id: string): string => id.replace(/(.{4})(?=.)/g, '$1 ')

/**
 * The default of the engine limit `scanIntervalMs` (`MOUSSE_NET_ENGINE_SCAN_INTERVAL_MS`). A window uses the value in
 * the daemon's status; this only until the status arrives.
 */
export const DEFAULT_SCAN_INTERVAL_MS = 200

/**
 * The SSH refusals that park a pairing (1b §1.4): the helper's `dial.failed` carries one in `why` with `retry_ms`
 * null, and no login is tried again on its own (repeated denied logins trip fail2ban and `ufw limit`).
 */
export const NET_ENGINE_SSH_PARKED = ['auth_denied', 'host_key_changed', 'host_key_unknown'] as const
export type NetEngineSshParked = (typeof NET_ENGINE_SSH_PARKED)[number]

export const isSshParked = (why: unknown): why is NetEngineSshParked =>
  (NET_ENGINE_SSH_PARKED as readonly unknown[]).includes(why)

/** Where one paired computer is, as its row in Settings → Devices reads (design §5.2). */
export type NetEngineDeviceState =
  /** Both directions work. */
  | 'connected'
  /** The ceremony has not finished (`consented`, `joined`, `granted`, `awaiting_pairback`). */
  | 'finishing'
  /**
   * Paired, and one direction is up while the other is not, yet or again. Once that has held for `rowStuckMs`,
   * `unreachable` names the direction that is down.
   */
  | 'connecting'
  /** Paired, and no connection is up just now. */
  | 'offline'
  /** Removal is under way. */
  | 'removing'

/**
 * How the other side ended a pairing: `removed_there`, it removed this computer; `signed_out_there`, it left the
 * Mousse ID account that linked the two.
 */
export type NetEngineEndedWhy = 'removed_there' | 'signed_out_there'

/**
 * How a pairing this computer asked for ended before there was one: `declined`, the other side said no; `link_over`,
 * its link can't be used any more; `not_reached`, no way of the link led there.
 */
export type NetEngineUnpairedWhy = 'declined' | 'link_over' | 'not_reached'

/**
 * A device that left the list without this owner removing it: its own side ended the pairing (pairing with it again
 * brings its settings back), or the pairing this computer asked for never came about.
 */
export interface NetEngineEnded {
  /** The id it had, and gets again: what `netEngine.ended.dismiss` takes. */
  node: string
  name: string
  /** When this computer heard of it, ms since 1970. */
  at: number
  why: NetEngineEndedWhy | NetEngineUnpairedWhy
}

export interface NetEngineDevice {
  /** Only supplied for pairings that proved the same computer key. */
  routePolicy?: import('../net/local').BridgeNodePolicy
  deviceKind?: 'phone'
  /**
   * Let in from this computer's Mousse ID account, not paired: Remove is not offered (the helper refuses it,
   * `managed_by_account`); it is removed from the account in the dashboard.
   */
  fromAccount?: true
  /** A two-way link authorized by the current Mousse ID account. */
  automaticComputer?: true
  /** Paired by hand and on the Mousse ID too: Remove ends the pairing made by hand, and the account's link stays. */
  onAccount?: true
  phoneInvitation?: string
  /** This computer's id for the pairing (what the picker and `bridge.policy` use). */
  node: string
  /** Stable identity of the device across pairing incarnations. */
  deviceId?: string
  name: string
  /** Its own name, when a nickname given on this computer shows in `name` instead. */
  realName?: string
  /** Its ID (`NetEngineStatus.me.device` there), to tell two computers of one name apart. */
  shortId: string
  state: NetEngineDeviceState
  /** Whether a connection to it is up and ready for calls. */
  online: boolean
  /** It removed this computer: only pairing again (or Remove) helps. Kept across restarts. */
  notAccepted?: boolean
  /** What it could do here before it was paired again, while it may do less now and its owner has not read so. */
  hadAccess?: AccessPresetFields
  /** Paired with this computer's old network key, which was lost and replaced: it must be paired again. */
  keyReplaced?: boolean
  /** Pairing has been finishing for longer than it should (`rowStuckMs`): Retry and Remove are offered. */
  stuck?: boolean
  /**
   * One direction has been down for `rowStuckMs` while the other works: `in`, it cannot reach this computer;
   * `out`, this computer cannot reach it.
   */
  unreachable?: 'in' | 'out'
  /** Its last connection attempt failed on a certificate outside its validity window (either clock may be wrong). */
  certificateWindow?: boolean
  /** Why its threads and projects cannot be read now (an error code such as `conflict`), while they cannot. */
  listsError?: string
  /**
   * Its SSH login failed in a way only the owner can fix (§1.4): nothing logs in again until the owner checks it
   * and presses Retry.
   */
  sshParked?: NetEngineSshParked
  /** Addresses added for it by hand (routes of any owner kind); none means it is found on the local network. */
  addresses?: string[]
  /**
   * The pairing ticket's tailnet, internet and tunnel hints the person approved at Connect, as routes: dialled after
   * the same network, so they show as fallbacks. Not the ones under `addresses`.
   */
  approvedAddresses?: string[]
  /**
   * The class of the route its connection runs over now (`conn.up.route`), while one is up; `relay` through one,
   * `quic` on a Direct QUIC path punched from a relayed session.
   */
  route?: RouteClass | 'relay' | 'quic'
  /**
   * While connected through a relay other than a Mousse relay: its `host:port` (for details and tooltips; rows name
   * it by `viaKind`).
   */
  via?: string
  /** While connected through a relay: whose relay it is, as the helper says. */
  viaKind?: NetEngineRelayKind
  /** While connected through a relay: its destination as its row is keyed (a Mousse relay's opaque key). */
  viaDestination?: string
  /**
   * How the connection in use carries its bytes (`conn.up.route.kind`): `tcp` (TLS over TCP), `ws` (a WebSocket
   * tunnel), `ssh`, `relay` (a WebSocket over TCP to the relay) or `quic` (Direct QUIC over UDP).
   */
  transport?: NetEngineTransport
  /** The connection in use was dialled by the other computer; this computer's calls ride it too. */
  dialledThere?: boolean
  /** The exact address this computer dialled for the connection in use, when the helper names it (`conn.up.route.address`). */
  routeAddress?: string
  /** The connection's last measured round trip, in ms (helper feature `direct-status`). */
  rttMs?: number
  /**
   * While on a relay this computer dialled: why its last tries to move to a direct path did not, newest first, one
   * per kind (helper feature `direct-status`).
   */
  directMisses?: NetEngineDirectMiss[]
  /** Keys match the selectable route rows. Absence means this pairing cannot initiate a route. */
  routeChoice?: {
    preferred?: string
    /** `refused`: it failed because the other computer doesn't let this one in over that way (`route_not_allowed`). */
    checks: Array<{
      key: string
      ms?: number
      failed?: boolean
      busy?: boolean
      standby?: boolean
      notFound?: boolean
      refused?: boolean
    }>
  }
  /** Routes it offered in pairback that need the owner's Use before they are dialled (§1.3 suggestions). */
  offered?: string[]
  /** How it last said it can be reached: addresses among `addresses` that nobody typed, and the ways it turned off. */
  reach?: import('../net/local').BridgeReach
  /** Its SSH route as the owner typed it (`user@host` or an alias), when one was set up for it over SSH. */
  ssh?: string
  /** The address the helper dials that SSH route by (`ssh://mousse-<route id>`), as `routeAddress` names it. */
  sshRoute?: string
  /** It was added over SSH (§3.4): one way only, until a Send link adds the other direction. */
  source?: 'ssh'
  /**
   * A pairing with one direction only (added over SSH, or paired one way): `out`, this computer uses it; `in`, it
   * uses this computer. Unset: both ways.
   */
  direction?: 'out' | 'in'
  /** The ways turned off for it on this computer (`netEngine.way.set`), which can be turned on again. */
  waysOff?: DeviceWay[]
  /**
   * How it may reach this computer, while it holds a grant here (it uses this computer): kept apart from the routes
   * this computer dials it on (`addresses`, `routeChoice`, `route`).
   */
  inbound?: NetEngineInbound
  /** A Send link it consented to did not finish (no code confirmed, or the outcome was lost): Retry or Remove. */
  unfinished?: boolean
  /** That link is still valid, so Retry may ask for the code again. */
  linkValid?: boolean
  /** Its relays (Phase 3), when anything about them needs showing. */
  relay?: NetEngineDeviceRelay
  /** What each of the two computers may do on the other, and what this one asked for: the whole of it. */
  access: DeviceAccess
  /** Its last connection was refused for version: one of the two computers needs a Mousse update. */
  needsUpdate?: NetEngineNeedsUpdate
}

/**
 * The ways a device may use to reach this computer (`grants.list[].ways`), and the way it came in on now. Only the
 * helper enforces them: a connection that arrives another way is refused (`route_not_allowed`).
 */
export interface NetEngineInbound {
  /** Its grant's ways, in `GRANT_WAYS` order; empty once its last one was turned off. Undefined until the helper has listed them. */
  ways?: GrantWay[]
  /** The way of the connection it dialled to this computer, while one is up. */
  route?: GrantWay
}

/**
 * A device cut off for its version (pair-with-IP design §5): `there`, it runs the older Mousse; `here`, this computer
 * does. It clears once a connection with it agrees a version. `told` once its one notice was shown.
 */
export interface NetEngineNeedsUpdate {
  who: 'there' | 'here'
  /** When the refusal was recorded, ms since 1970. */
  since: number
  told?: true
}

/**
 * Another computer asks this owner for `level` here (`netEngine.access.answer {node, request, yes, access?, running?}`):
 * one that does nothing here yet, or one that wants more. Its owner may give another level.
 */
export interface NetEngineAccessAsk {
  node: string
  request: string
  name: string
  level: AccessPresetId
}

/**
 * Whose a relay is, as the helper says (§7 `kind`): `own`, one of this computer's configured relays ("your relay");
 * `mousse`, a relay of this account's Plus fleet ("Mousse relay"), named only by its opaque key; `other`, anything else.
 */
export type NetEngineRelayKind = 'mousse' | 'own' | 'other'

/** What a device's row shows about relays (Phase 3 §B.5, §B.11). */
export interface NetEngineDeviceRelay {
  /**
   * Relay destinations it can be reached through that wait for Allow (`relay://host:port`, or a Mousse relay's
   * `mousse-relay:<id>` key): relays this computer has never trusted. A Mousse relay a device on the owner's Mousse ID
   * account offers is allowed without asking.
   */
  offered?: string[]
  /** Relay destinations allowed for it (by a ticket, the owner or Allow) that can be taken back. */
  allowed?: string[]
  /** Whose each offered or allowed relay is, by destination, as the helper says. */
  kinds?: Record<string, NetEngineRelayKind>
  /** The relay info it sent (its manifest) has expired: its routes are tried last until it sends new info. */
  stale?: boolean
  /**
   * It is past this computer's relay limit (a relay lists its first `callersMax` callers): it can't reach this
   * computer through one. `callersMax` as this computer's relays name it, when one does.
   */
  limit?: { callersMax?: number }
}

/** One of this computer's own relays (Phase 3 §B.9), as Settings → Reach lists it. */
export interface NetEngineRelay {
  /** The relay's id, hex. */
  id: string
  /** `host:port`. */
  endpoint: string
  state: 'registered' | 'connecting' | 'retrying' | 'refused'
  /** Why the last registration ended, while retrying or refused (`relay_unreachable`, …). */
  reason?: string
  /** When the next registration starts, ms since 1970, while retrying. */
  retryAt?: number
  /**
   * Callers the relay lets through (granted here), and the most it lists (as the helper says; absent when it says
   * none). Phones on the Mousse ID account waiting for Allow are listed too (`callersWaiting`) and count toward the
   * most.
   */
  callers: number
  callersWaiting?: number
  callersMax?: number
  /** While a new relay key is taking over: when the old one stops, ms since 1970. */
  rotatingUntil?: number
  /** A new relay key is asked for and the relay has not taken it yet. */
  newKeyPending?: boolean
  /** That new key is being cancelled (`relay.rotate {cancel}`). */
  cancelling?: boolean
  /** The relay holds as many keys as it allows: New relay key waits until `chainFullUntil` (ms since 1970). */
  chainFull?: boolean
  chainFullUntil?: number
}

/** What a relay error word (`relay.enroll`'s refusal, a registration's end) means, as Settings says it. */
export const RELAY_REASON_TEXT: Readonly<Record<string, string>> = Object.freeze({
  bad_link: "That isn't a relay link.",
  already: 'This relay is already added.',
  unavailable: "Relays can't run on this computer.",
  relay_unreachable: "Couldn't reach the relay.",
  relay_refused: "Couldn't reach the relay.",
  relay_key: "The relay's key doesn't match the link.",
  relay_tls: "Couldn't connect securely to the relay.",
  relay_timeout: "The relay didn't answer.",
  relay_protocol: 'The relay answered something unexpected.',
  relay_not_authorized: 'This link was used already, or has expired.',
  relay_removed: 'The relay no longer lists this computer.',
  relay_replaced: 'Another registration took this one’s place.',
  relay_stopping: 'The relay is restarting.',
  relay_limit: 'The relay is full.',
  relay_closed: 'The relay closed the connection.',
  store_failed: "Couldn't save the relay.",
  no_relay: 'That relay was removed.',
  not_registered: "The relay isn't connected; try again once it is.",
  rotating: 'A new key is already on its way.',
  not_rotating: 'No new key is on its way.',
  chain_full: 'Too many key changes. Try again later.'
})

/** This computer's own relays, when its helper has relays. */
export interface NetEngineRelays {
  /** False when relays can't run here (no keystore). */
  available: boolean
  list: NetEngineRelay[]
}

/** A computer asking to join this one, waiting for this computer's window to answer (§5.1 step 3). */
/** A device asking on an invitation (a code, a Send link, Pair with IP). */
export interface NetEngineInviteApproval {
  request: string
  invitation: string
  /** The name it gave ("<computer> (<profile>)"). */
  name: string
  /** The start of its endpoint id. */
  device: string
  /** Its endpoint id, when the helper names it. */
  identity?: string
  /** What it may do here already, or could when it was last paired: an Allow that picks nothing keeps that. */
  access?: AccessPresetFields
  /** `direct`: a Pair with IP request, one per (invitation, device), sent again whenever it changes. */
  kind?: 'direct'
  /** A Pair with IP request: whether the device is connected now, or away (it reconnects by itself). */
  state?: 'connected' | 'away'
  /** A Pair with IP request: `allowed` once the owner tapped Allow and the device has not come back yet. */
  decision?: 'pending' | 'allowed'
  /** A Pair with IP request: the end of its Allow window, seconds since 1970. */
  answerBy?: number
}

/**
 * A phone on this computer's Mousse Plus account waiting for Allow here (account trust §15): the helper's `approval`
 * event of kind `account`. `request` is `account-<identity>-<endpoint>`, one per sign-in of the phone.
 */
export interface NetEngineAccountApproval {
  kind: 'account'
  request: string
  /** The phone's identity (hex). */
  identity: string
  /** Its short device id, which the phone shows too. */
  device: string
  /** What the helper calls it (its platform, or "Mousse app"). */
  name: string
  /** `android`, `ios` or what the app said. */
  platform: string
  /** The membership it signed in with (hex). */
  endpoint: string
  /** Since when it waits, seconds since 1970. */
  since: number
  /** Opened again with Allow… (ms since 1970): a window shows it again even if it closed it before. */
  opened?: number
}

/** A request for Allow on this computer: a device on an invitation, or a phone on the Plus account. */
export type NetEngineApproval = NetEngineInviteApproval | NetEngineAccountApproval

/** Whether `approval` is a device asking on an invitation. */
export const isInviteApproval = (approval: NetEngineApproval): approval is NetEngineInviteApproval =>
  approval.kind !== 'account'

/**
 * What the helper lists in its `hello` (pairing flow §1): only what depends on how it runs. Everything else of protocol
 * 1.2 is always there.
 */
export const ENGINE_FEATURES = [
  // The app's service owns every LAN-facing socket and mDNS; the helper listens on loopback only (`serve --front`).
  'front',
  // Account trust: client apps on this computer's Mousse Plus account (`account.status`, `account.devices`).
  'account-access',
  // One Allow for chosen computers (account trust §16): `approval.answer {computers}`, `account.devices` labels,
  // `account.label`, `account.accept_shared`, and `approval.ended {by}` for a phone another computer allowed.
  'account-shared-allow',
  'account-computers'
] as const
export type EngineFeature = (typeof ENGINE_FEATURES)[number]

/** How a connection carries its bytes, by the kind of its route. */
export type NetEngineTransport = 'tcp' | 'ws' | 'ssh' | 'relay' | 'quic'

/** Why a relayed connection is still relayed (`path.direct`). */
export interface NetEngineDirectMiss {
  /** `direct`: the host's own routes (LAN, Tailscale, internet); `quic`: a punched Direct QUIC path. */
  kind: 'direct' | 'quic'
  /** The helper's short code: `slower`, `timeout`, `unreachable`, `pin_mismatch`, `no_answer`, `no_path`, … */
  why: string
  /** The helper's words, for a tooltip. */
  reason?: string
  /** With `slower`: the direct path's and the relay's round trips. */
  directMs?: number
  relayMs?: number
  /**
   * The route that came up (`slower`, `silent`): its class (`lan`, `tailnet`, `public`, …) and exact address. A search
   * where nothing came up names none: it is about no one route.
   */
  routeClass?: string
  routeAddress?: string
  /** The relayed helper connection it was about. */
  conn?: number
  /** When it was heard, ms since the epoch. */
  at: number
}

/** How another device connects to this computer, as an invitation picks it (`invite.create {way}`). */
export const NET_ENGINE_WAYS = ['lan', 'tailnet', 'public', 'tunnel', 'relay'] as const
export type NetEngineWay = (typeof NET_ENGINE_WAYS)[number]
export const isNetEngineWay = (value: unknown): value is NetEngineWay =>
  (NET_ENGINE_WAYS as readonly unknown[]).includes(value)

/**
 * The ways a grant may let its device reach this computer (`grants.list[].ways`, `grant.set_ways`), in the helper's
 * order. `quic` is punched through a relay connection, so it works only with `relay`.
 */
export const GRANT_WAYS = ['lan', 'tailnet', 'public', 'quic', 'tunnel', 'ssh', 'relay'] as const
export type GrantWay = (typeof GRANT_WAYS)[number]

/**
 * A way between this computer and one device, as its Devices page lists it. Direct QUIC is not one: it is punched
 * through a relay connection, so it belongs to `relay`.
 */
export const DEVICE_WAYS = ['lan', 'tailnet', 'public', 'tunnel', 'ssh', 'relay'] as const
export type DeviceWay = (typeof DEVICE_WAYS)[number]
export const isDeviceWay = (value: unknown): value is DeviceWay => (DEVICE_WAYS as readonly unknown[]).includes(value)

/** `ways` read as a grant's ways: known ones only, each once, in `GRANT_WAYS` order; undefined when none is left. */
export function grantWays(ways: unknown): GrantWay[] | undefined {
  if (!Array.isArray(ways)) return undefined
  const listed = GRANT_WAYS.filter((way) => ways.includes(way))
  return listed.length ? listed : undefined
}

/** Whether this computer can make a code for one way now (`routes.available`, pairing flow §3). */
export interface NetEngineWayReadiness {
  way: NetEngineWay
  state: 'ready' | 'off' | 'unavailable'
  /** Why it is not ready (`disabled`, `no_interface`, `not_configured`, `paused`, …); undefined when ready. */
  reason?: string
  /** What a code of this way alone would carry now. */
  routes: string[]
}

/** One hint of a link, as this computer reads it before Connect (`join.check`, pairing flow §4). */
export interface NetEngineJoinHint {
  route: string
  way: NetEngineWay | null
  eligibility: 'automatic' | 'approval_required' | 'skip'
  reason?: string
  /** Advice only: whether this computer has an address of that kind. */
  local: 'interface_present' | 'no_matching_interface' | 'unknown'
}

/** What `netEngine.join.check` answers: what the link names, with nothing dialled. */
export interface NetEngineJoinCheck {
  /** 1: shown in person (QR); 2: sent as a link with a code. */
  kind: number
  name?: string
  /** The short device id of the computer in the link (16 hex digits), to compare with its screen. */
  device?: string
  /** An in-person link not confirmed yet: Connect pairs only once the person says its device id matches. */
  needsConfirm?: boolean
  /**
   * The id as the helper read it off the ticket (`host_device`). A pasted in-person link is joined only once a check
   * gave it, with that id confirmed.
   */
  hostDevice?: string
  hints: NetEngineJoinHint[]
}

/** What `netEngine.join.probe` answers: whether the computer in the link answered from here. */
export type NetEngineJoinProbe =
  | { reachable: true; route: string; ms?: number }
  | { reachable: null; reason: string }
  | { reachable: false; reason: string }

/** One class of the Plus relay (typing, or copies) as the helper's blocks stand. */
export interface NetEngineRelayClass {
  /** `funded`: blocks are held; `paused`: its refill failed or is late (copies only); `unfunded`: none held. */
  state: 'funded' | 'paused' | 'unfunded'
  bytesLeft: number
  /** How long the held blocks last at the recent rate, or until they expire; also through a Plus outage. */
  lastsSecs?: number
  /** Why the last refill failed (`allowance_used`, `balance_empty`, ...). */
  refillError?: string
}

/** A Plus balance (bytes). */
export interface NetEnginePlusPool {
  allowance?: number
  /** Used this period, in bytes. */
  used?: number
  available?: number
  debt?: number
}

/**
 * Mousse Plus's state as the helper says it (§7 `plus.status.state`, event `plus.state`): `unlinked`; `linking`
 * (waiting for the person to finish in the browser); `connected` (Plus answers and, where hosted relays apply, a
 * hosted relay registration is live); `degraded` (Plus answers but no hosted relay registration is live); `offline`
 * (Plus has not answered since `since`, Unix seconds).
 */
export type PlusState =
  | { state: 'unlinked' }
  | { state: 'linking' }
  | { state: 'connected' }
  | { state: 'degraded' }
  | { state: 'offline'; since: number }

/** Whether this computer is signed in to Plus, whether Plus answers now or not. */
export const plusLinked = (plus: PlusState | undefined): boolean =>
  plus?.state === 'connected' || plus?.state === 'degraded' || plus?.state === 'offline'

/** The Mousse ID profile: the username and picture the account chose. */
export interface NetEnginePlusProfile {
  username?: string
  /** The picture: one of the default swirls or an uploaded photo, as Plus serves it. Only an `https:` address is kept. */
  avatarUrl?: string
  /** Plus's revision of the profile; a newer one replaces an older one. */
  revision: number
}

/**
 * What choosing a picture that is not offered (any more) reads as: Plus no longer has it, or the daemon read no list
 * since it or its helper started. The picker reads the list again once when it sees this.
 */
export const PICTURE_NOT_OFFERED = "That picture isn't offered any more. Pick another."

/** The longest side of a photo the window sends as the picture; Plus keeps 256 by 256 pixels of it. */
export const PLUS_PHOTO_SIDE = 512

/** The most base64 text a photo may be when the window sends it (a photo of `PLUS_PHOTO_SIDE` is far below it). */
export const PLUS_PHOTO_MAX_TEXT = 2_000_000

/** The Mousse ID account as the next start shows it before the service answers (`WarmStartView`): its name and picture. */
export type ShownPlusAccount = Pick<NetEnginePlus, 'configured' | 'profile'> & { state: 'connected' }

/** The helper states in which it may still say who is signed in. */
const HELPER_MAY_SAY: ReadonlySet<string> = new Set(['off', 'starting', 'restarting', 'running'])

/**
 * What `status` says of this computer's Mousse ID: the signed-in account, null when signed out (or this computer has
 * none), or undefined while it is not known: networking is on, and its helper has not said yet.
 */
export function shownPlusAccount(status: NetEngineStatus | undefined): ShownPlusAccount | null | undefined {
  if (!status) return undefined
  const plus = status.on ? status.plus : undefined
  if (plus) return plus.configured && plusLinked(plus) ? { configured: true, state: 'connected', ...(plus.profile ? { profile: plus.profile } : {}) } : null
  return status.enabled && !status.plusOff && HELPER_MAY_SAY.has(status.helper?.state ?? '') ? undefined : null
}

/** Whether a username is free (`netEngine.plus.checkUsername`); when it is not, why, and a free one near it. */
export interface NetEnginePlusUsernameCheck {
  available: boolean
  reason?: 'invalid' | 'reserved' | 'taken'
  suggestion?: string
}

/** What Plus takes as a username: 3 to 24 of `a-z 0-9 _ . -`, a letter first, no two of `_ . -` in a row. */
export const PLUS_USERNAME = /^(?=.{3,24}$)[a-z](?:[a-z0-9]|[_.-](?![_.-]))*$/

export const PLUS_USERNAME_INVALID =
  'Use 3 to 24 letters, numbers, or single . _ - between them, starting with a letter.'
export const PLUS_USERNAME_RESERVED = "That username isn't available."
export const PLUS_USERNAME_TAKEN = 'That username is taken.'

/** One of the default pictures Plus offers (`plus.profile.defaults`): its id and where Plus serves it. */
export interface NetEnginePlusPicture {
  id: string
  url: string
}

/** Mousse Plus as this computer's helper sees it (Phase 4, M16). */
export type NetEnginePlus = PlusState & {
  /** This build has a Plus address. */
  configured: boolean
  /**
   * Sign-in in progress: the code to type on the Plus website, and where; or, with `browserUrl`, the page that
   * finishes it in the browser and hands the code back (a newer Plus), where the user types no code.
   */
  link?: { userCode: string; verifyUrl: string; expiresAt: number; browserUrl?: string }
  /** The account email the last sign-in through the browser joined, when Plus named it. */
  linkedAccount?: string
  /**
   * The Mousse ID profile (`plus.status` `profile` and the `plus.profile` event). Absent with a Plus or helper that has
   * no profiles, or before the first read; the window then shows the default picture and no username.
   */
  profile?: NetEnginePlusProfile
  /** Plus refused the last code handed back for this sign-in (`plus.link` `code_rejected`). */
  codeRejected?: boolean
  /**
   * How the last sign-in ended: `approved`, `denied`, `expired`, `gone` (start again), `unlinked`, or `revoked` (Plus
   * had removed this computer).
   */
  linkResult?: string
  /** The subscription's state: `active`, `past_due`, `cancelled` or `none`. The free plan is always `active`. */
  plan?: string
  /** Which plan the account is on: `free`, or the id of a paid Plus plan. */
  planId?: string
  periodEndsAt?: number
  /** When the allowances start again (Unix seconds). */
  usageResetsAt?: number
  bulk?: NetEnginePlusPool
  interactive?: NetEnginePlusPool
  /** The Plus relay's held blocks, per class, while this computer is registered on one. */
  relay?: { interactive?: NetEngineRelayClass; bulk?: NetEngineRelayClass }
  /** A connection with a paired device runs through a Mousse relay now: only then does Settings show `relay`. */
  relayInUse?: boolean
  /** The Plus website the dashboard links open (its origin): the configured one, else the default. */
  dashboard?: string
}

/**
 * A client app (a phone) on this computer's Mousse Plus account, as the helper's last verified list named it
 * (`account.devices`, kind `client`).
 */
export interface NetEngineAccountPhone {
  deviceId?: string
  /** The app's identity (hex). */
  id: string
  /** What the row calls it: from the platform until the app labels itself. */
  name: string
  /** `android`, `ios` or what the app said; empty when it said nothing. */
  platform: string
  /** When it was last connected here (ms since 1970); absent while the helper does not say. */
  lastSeenAt?: number
  /** It joined the account while this daemon ran (not on the first read after start). */
  joinedAt?: number
  /** Waiting for Allow here: its request, to open the card again after Not now. */
  waiting?: string
  /** Blocked on this computer, as the helper says (`account.devices` member `blocked`; not reported before it does). */
  blocked?: true
}

/** Account trust as the helper sees it (`account.status`). */
export interface NetEngineAccount {
  /** `off`, `signed_out`, `unsupported`, `active`, `key_changed`, `error`, or a newer word. */
  state: string
  phones: NetEngineAccountPhone[]
  /**
   * The account's other computers, for "Also allow on" on a phone's card (account trust §16). Only while the helper
   * has `account-shared-allow` and the list names one.
   */
  computers?: NetEngineAccountComputer[]
  /** "Accept phone approvals from your other computers": absent while the helper does not say (an older helper). */
  acceptShared?: boolean
  /** Notices about phones a window shows once (`netEngine.accountPhoneNotice.claim` with the notice's id). */
  notices?: NetEngineAccountNotice[]
}

/** Another computer on this computer's Mousse ID account (`account.devices`, kind `computer`). */
export interface NetEngineAccountComputer {
  /** Its membership (hex): what `approval.answer`'s `computers` names. */
  endpoint: string
  /** The name it gave itself (`account.label`), else its platform's (`Mac`, `Windows PC`, `Linux computer`). */
  name: string
  /** Its short device id. */
  device: string
}

/**
 * Something about a phone that happened away from its card: `allowed_by`, another computer of the account allowed it
 * here (`by` names that computer when it set a name); `shared_failed`, an Allow here could not reach the computers
 * ticked under "Also allow on", so they still ask.
 */
export interface NetEngineAccountNotice {
  /** `allowed-<request>` or `shared-<request>`. */
  id: string
  kind: 'allowed_by' | 'shared_failed' | 'shared_sent'
  /** The phone's name. */
  name: string
  by?: string
  at: number
}

/**
 * The Plus address the helper starts with, as Labs → Advanced shows it: `setting`, saved for this profile; and
 * `environment`, `MOUSSE_NET_PLUS_URL` in the service's environment, which wins over the setting while it is set.
 * Neither: the built-in address.
 */
export interface NetEnginePlusAddress {
  setting?: string
  environment?: string
}

/** One removal sent from this computer for one host ("Remove on all my hosts", design D.3). */
export interface NetEngineRemoval {
  id: string
  /** The host's endpoint id, and its name here when this computer knows it. */
  host: string
  hostName?: string
  /** The removed device's endpoint id and name. */
  removed: string
  name: string
  grant: number
  /** `waiting`, `sent`, `quota`, `delivered`, `done` or `expired`. */
  state: string
  /** With `done`: `applied`, `stale` or `refused`. */
  result?: string
}

/** A host that learned the removed device later: the user is asked again (design D.1). */
export interface NetEngineRemovalAsk {
  identity: string
  name: string
  host: string
  hostName?: string
  grant: number
}

/** One host in "Remove on all my hosts": the grant id its last list named for the device, or none. */
export interface NetEngineRemovalHost {
  host: string
  name: string
  grant: number | null
}

/** This computer's own routes (§1.5): what its helper listens on and advertises. */
export interface NetEngineReach {
  lan: boolean
  tailnet: boolean
  /** Port forwards, as `tcp://<public host>:<port>` routes. */
  public: string[]
  /** The LAN address the router forwards to, when port forwarding without LAN. */
  forwardTo?: string
  /** Tunnel URLs, as `wss://…/mousse-net/1` routes. */
  tunnels: string[]
  /** The kept TCP port. */
  port?: number
  /** The loopback port a tunnel client forwards to, when the helper has opened it. */
  wsPort?: number
  /** Addresses the helper could not bind yet (it retries them). */
  unbound?: string[]
}

/** What a ticket asks before Connect (§1.3): where it will dial, and what this computer may also share. */
export interface NetEngineJoinPreview {
  /** The name the link gives the other computer, if any. */
  name?: string
  /** The short device id of the computer in the link (16 hex digits), as its own screen shows it. */
  device?: string
  /** 1: shown in person (QR); 2: sent as a link. */
  kind: number
  /** The invitation id (hex): a Send link join's code requests and status name it. */
  invitation?: string
  /** The ticket has expired by this computer's clock. */
  expired?: boolean
  /** The link is one this computer made. */
  own?: boolean
  /** Every hint this computer would dial, with its class; the non-automatic ones are what Connect approves. */
  destinations: TicketDestination[]
  /**
   * This computer's routes of the kinds the link reaches the other computer by (a tailnet address for a link over
   * Tailscale): with "Also let" the other computer reaches this one the same way, so pairback sends them unticked.
   * Absent from an older service.
   */
  sameWay?: Array<{ route: string; label: string; cls: RouteClass }>
  /** This computer's other tailnet and public routes and tunnels: pairback sends one only when ticked. */
  shareable: Array<{ route: string; label: string; cls: RouteClass }>
}

export interface NetEngineCloudflare {
  state: 'off' | 'preparing' | 'sign_in' | 'connecting' | 'connected' | 'reconnecting' | 'failed'
  hostname?: string
  canForget?: boolean
  loginUrl?: string
  message?: string
}

export type LanAccessState =
  | { state: 'ok' }
  | { state: 'blocked'; reason: 'local_network_denied'; interfaces: string[]; errno: string }

/**
 * What `lanAccess` blocked stands for: macOS refused what Mousse sent to look for devices on this network. It says
 * neither that connections fail (the helper makes those, and macOS judges it apart) nor that the setting is off (macOS
 * can also refuse while it is on).
 */
export const LOCAL_NETWORK_DENIED_SUMMARY = 'macOS stops Mousse from looking for devices on this network'
export const LOCAL_NETWORK_DENIED_DETAIL =
  'Devices here may not find each other by themselves, but may still connect. Check that Mousse is on under Local Network in System Settings. If it is, the block has another cause.'

/** Whether a device is connected over this network now, whichever side dialled. */
export const lanInUse = (status: Pick<NetEngineStatus, 'devices'>): boolean =>
  status.devices.some((device) => device.route === 'lan' || device.inbound?.route === 'lan')

export interface NetEngineStatus {
  /** The switch, as saved for this profile. */
  enabled: boolean
  /** The engine runs and serves this profile's pairings now. */
  on: boolean
  /** The helper process: `off`, `starting`, `running`, `restarting`, `not_in_build`, `mismatch`, `needs_glibc` or `failed`. */
  /** `step`, while `starting`: `launch` (the process starts) or `hello` (it says who it is). */
  helper: { state: string; text?: string; step?: 'launch' | 'hello' }
  /** Why networking is paused (a removal not saved yet), while it is. */
  paused?: string
  /** This endpoint's id, once its helper said hello. */
  identity?: string
  /** This computer as Add a device shows it: its name and short device id, for a person to compare. */
  me?: { name: string; device: string }
  devices: NetEngineDevice[]
  /**
   * One computer id proven from two endpoints at once (a copied profile): the newer pairing (`refused`) is not used for
   * it, and Devices says "Two computers say they are <name>".
   */
  /**
   * What stays with this computer's network key when the computer reset (`net.computer.reset`) replaces it, read from the endpoint's
   * saved settings, so it is known with networking off too: its Mousse Plus sign-in and its relays. Absent: neither.
   */
  resetLoses?: { plus: boolean; relays: boolean }
  computerConflicts?: Array<{ computer: string; name: string; holder?: string; refused: string; at: number }>
  /** Computers waiting for Yes or No. */
  approvals: NetEngineApproval[]
  /** Paired computers asking to use this one too (the other direction of a one-way pairing). */
  accessAsks?: NetEngineAccessAsk[]
  /** Every route this computer offers (`hello.routes`), in way order: its addresses, tunnels and relay hints. */
  routes?: string[]
  /** Another profile under this OS account has the new networking on too, so they can read each other's keys. */
  sharedAccount?: boolean
  /** How often Scan its code reads a camera frame for a pairing code (the engine limit `scanIntervalMs`). */
  scanIntervalMs?: number
  /** Mousse Plus, once the helper said. */
  plus?: NetEnginePlus
  /** Phones on this computer's Mousse Plus account, when the helper has account access or says a state other than off. */
  account?: NetEngineAccount
  /** The Plus address Labs → Advanced shows and sets (`netEngine.plusAddress {address}`). */
  plusAddress?: NetEnginePlusAddress
  /** Mousse ID is switched off in this build's environment (`MOUSSE_NET_ENGINE_PLUS=0`): no Sign in anywhere. */
  plusOff?: true
  /** "Remove on all my hosts": what was sent, and the questions waiting. */
  removals?: NetEngineRemoval[]
  removalAsks?: NetEngineRemovalAsk[]
  /**
   * `ask`: the start-at-login question waits for this window (design §10). Answered with `netEngine.loginStart
   * {start}`; asked once per installation, while the switch is on.
   */
  loginStart?: 'ask'
  /** Whether other computers may work on this computer's threads. */
  workOnThreads: boolean
  /** This computer's own routes, while its helper runs. */
  reach?: NetEngineReach
  cloudflare?: NetEngineCloudflare
  /** What the helper's `hello` lists of how it runs (`front`, account trust's). */
  features?: EngineFeature[]
  /** Send links this computer shows. */
  links?: NetEngineLinkInvite[]
  /** Send link joins running here. */
  joins?: NetEngineLinkJoin[]
  /** Pair with IP invitations this computer shows. */
  directs?: NetEngineDirectInvite[]
  /** Active invites: every open invitation this computer made, newest first, without its link or code. */
  invites?: NetEngineInvite[]
  /**
   * The code-free links that ended lately, with the helper's reason: `used`, `cancelled` (revoked), `expired`,
   * `pairing_declined` or another. A dialog still showing one says how it ended.
   */
  endedInvites?: Array<{ invitation: string; reason: string }>
  /** Devices that left the list by themselves and why, newest first, each until dismissed or paired again. */
  ended?: NetEngineEnded[]
  /** Pair with IP joins run from here, until the dialog that started one has shown how it ended. */
  directJoins?: NetEngineDirectJoin[]
  /** This computer's own relays, when its helper has relays (Phase 3). */
  relays?: NetEngineRelays
  /**
   * This computer's network key was lost and replaced (when, ms since 1970): its notice shows until dismissed. The
   * old endpoint's own relays and Mousse Plus sign-in went with it, when it had them.
   */
  keyReplaced?: { at: number; relays?: boolean; plus?: boolean }
  /** Structured local-network send health (macOS Local Network privacy denial), omitted while ok. */
  lanAccess?: LanAccessState
}

