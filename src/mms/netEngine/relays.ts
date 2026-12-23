import { NetError } from '../../shared/net/errors'
import {
  RELAY_REASON_TEXT,
  type NetEngineDeviceRelay,
  type NetEngineRelay,
  type NetEngineRelays
} from '../../shared/netEngine/local'
import { helperCode } from './helper/appChannel'
import type { HelperDevice } from './helperDevices'

/**
 * This computer's own relays as the app reads them from its helper (`relay.list`, `relay.state`; Phase 3 §B.9, §B.11).
 * The relays of a device are among its routes (`helperDevices.ts`).
 */

/** What the app knows of relays from the helper running now. */
export interface RelayView {
  available: boolean
  /** Own relays, by id, in the helper's order. */
  relays: Map<string, NetEngineRelay>
}

const STATES = new Set<NetEngineRelay['state']>(['registered', 'connecting', 'retrying', 'refused'])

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

/**
 * What one device's row says about relays beside its routes, or undefined when there is nothing to say: that the relays
 * it named ran out, and that this computer's own have no room for it.
 */
export function deviceRelay(view: RelayView | undefined, device: HelperDevice | undefined, now: number): NetEngineDeviceRelay | undefined {
  const stale = device?.peer?.manifestEnds !== undefined && device.peer.manifestEnds <= now
  const limit = device?.grants[0]?.relay === 'limit'
  if (!stale && !limit) return undefined
  // The limit as this computer's relays name it (`callers_max`), the largest when they differ.
  const maxes = [...(view?.relays.values() ?? [])].flatMap(({ callersMax }) => (callersMax === undefined ? [] : [callersMax]))
  return {
    ...(stale ? { stale: true } : {}),
    ...(limit ? { limit: maxes.length ? { callersMax: Math.max(...maxes) } : {} } : {})
  }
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
