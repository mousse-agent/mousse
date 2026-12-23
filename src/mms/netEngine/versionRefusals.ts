import type { NetEngineNeedsUpdate } from '../../shared/netEngine/local'

/**
 * Version refusals as the app reads them from its helper (pair-with-IP design §5): a helper that lists
 * `version-refusals` puts each paired device's last refusal for version on its `peers.list` and `grants.list` rows,
 * as `version_refusal {peer_minor, local_minor, since}` or null. The first connection with the device that agrees a
 * version clears it.
 */

/**
 * One device's last refusal for version. `since` in ms since 1970. Without `peerMinor` the two speak another major
 * version: the connection ended before either said its minor one.
 */
export interface VersionRefusal {
  peerMinor?: number
  localMinor: number
  since: number
}

const minor = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined

/** One row's `version_refusal`, or undefined for null or anything that doesn't read. */
export function readVersionRefusal(value: unknown): VersionRefusal | undefined {
  if (!value || typeof value !== 'object') return undefined
  const refusal = value as Record<string, unknown>
  const peerMinor = minor(refusal.peer_minor)
  const localMinor = minor(refusal.local_minor)
  const since = typeof refusal.since === 'number' && Number.isFinite(refusal.since) ? refusal.since : undefined
  if (localMinor === undefined || since === undefined) return undefined
  if (peerMinor === undefined && refusal.peer_minor !== null && refusal.peer_minor !== undefined) return undefined
  return { ...(peerMinor === undefined ? {} : { peerMinor }), localMinor, since: since * 1000 }
}

/**
 * What a device's row shows for its refusal: the lower minor names the computer that has to update (`there`, the
 * device; `here`, this computer), and without one it may be either. `told` once its one notice was shown.
 */
export function needsUpdate(refusal: VersionRefusal | undefined, told: boolean): NetEngineNeedsUpdate | undefined {
  if (!refusal) return undefined
  return {
    who: refusal.peerMinor === undefined ? 'either' : refusal.localMinor < refusal.peerMinor ? 'here' : 'there',
    since: refusal.since,
    ...(told ? { told: true } : {})
  }
}
