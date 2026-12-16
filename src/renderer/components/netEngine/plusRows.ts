import type {
  NetEnginePlus,
  NetEnginePlusPool,
  NetEngineRelayClass,
  NetEngineRemoval
} from '../../../shared/netEngine/local'
import { formatBytes } from '../../../shared/storage'
import { formatDurationShort } from '../../utils/responseTimeline'

/** A host as the user knows it: its name here, else the start of its id. */
export const hostLabel = (item: { host: string; hostName?: string }): string =>
  item.hostName || item.host.slice(0, 8)

/** One removal's state, as design D.3 words it. */
export function removalText(item: NetEngineRemoval): { line: string; warn?: boolean } {
  const host = hostLabel(item)
  switch (item.state) {
    case 'done':
      if (item.result === 'applied') return { line: 'Removed' }
      // A newer pairing of the device stays on that host: it still has access there.
      if (item.result === 'stale') return { line: 'Already replaced by a newer pairing', warn: true }
      return { line: 'Refused', warn: true }
    case 'sent':
      return { line: 'Waiting (sent)' }
    case 'delivered':
      return { line: 'Delivered, not confirmed' }
    case 'quota':
      return { line: `Waiting for ${host} to collect its mail` }
    case 'expired':
      return { line: `Couldn't remove from ${host}; remove it there`, warn: true }
    default:
      return { line: `Waits until this device reaches ${host}` }
  }
}

/**
 * The title over one removed device's per-host states: removed only once every host removed it, a warning once a
 * host did not, and removing while any host has yet to answer.
 */
export function removalTitle(name: string, items: NetEngineRemoval[]): { line: string; warn?: boolean } {
  if (items.some((item) => removalText(item).warn)) return { line: `${name} not removed on every host`, warn: true }
  if (items.every((item) => item.state === 'done')) return { line: `${name} removed on my hosts` }
  return { line: `Removing ${name} on my hosts` }
}

/** How the last sign-in ended, when it did not end signed in. */
export function linkResultText(result: string | undefined): string | undefined {
  switch (result) {
    case 'denied':
      return 'Sign-in was declined.'
    case 'expired':
      return 'The code expired. Sign in again.'
    case 'gone':
      return 'Sign-in ended. Sign in again.'
    default:
      return undefined
  }
}

/** The id Plus gives the free plan. Every other plan id is a paid Plus plan. */
export const FREE_PLAN_ID = 'free'

/** A paid plan as the account row says it, by the subscription's state. */
const PAID_PLAN_TEXT: Record<string, string> = {
  active: 'Plus',
  past_due: 'Plus · payment due',
  cancelled: 'Plus · cancelled'
}

const shortDate = (secs: number): string =>
  new Date(secs * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })

/**
 * "Free", "Plus · renews 3 Dec". `plan` is the subscription's state and `planId` the plan: the free plan is always
 * `active` with a monthly period end, so only `planId` tells it from Plus. Without a plan id the row claims no plan.
 */
export function planLine(plus: NetEnginePlus): string {
  if (plus.planId === FREE_PLAN_ID || plus.plan === 'none') return 'Free'
  const paid = plus.planId ? PAID_PLAN_TEXT[plus.plan ?? ''] : undefined
  if (!paid) return 'Signed in'
  const parts = [paid]
  if (plus.periodEndsAt && plus.plan === 'active') parts.push(`renews ${shortDate(plus.periodEndsAt)}`)
  return parts.join(' · ')
}

/** At this share of an allowance used, its line turns amber. */
export const USAGE_WARN_SHARE = 0.8

/** What is used of one allowance: "120 MB of 1 GB used" (`warn` from 80%), or what is left when Plus sends no use. */
export function poolLine(
  pool: NetEnginePlusPool | undefined
): { line: string; warn: boolean } | undefined {
  if (!pool) return undefined
  // Only a reported use counts: what is available also leaves out bytes held for transfers under way.
  if (pool.allowance && pool.used !== undefined)
    return {
      line: `${formatBytes(pool.used)} of ${formatBytes(pool.allowance)} used`,
      warn: pool.used >= pool.allowance * USAGE_WARN_SHARE
    }
  if (pool.available === undefined) return undefined
  const left = formatBytes(pool.available)
  return { line: pool.allowance ? `${left} of ${formatBytes(pool.allowance)} left` : `${left} left`, warn: false }
}

/** "Allowance resets 1 Jan": when the allowances start again. */
export function resetLine(plus: NetEnginePlus): string | undefined {
  return plus.usageResetsAt ? `Allowance resets ${shortDate(plus.usageResetsAt)}` : undefined
}

/** One class on the Plus relay: "about 2h left", "paused", "used up". */
export function relayClassLine(cls: NetEngineRelayClass | undefined): string | undefined {
  if (!cls) return undefined
  if (cls.state === 'paused') return 'paused'
  if (cls.state === 'unfunded') return 'used up'
  return cls.lastsSecs !== undefined
    ? `about ${formatDurationShort(cls.lastsSecs * 1000)} left`
    : `${formatBytes(cls.bytesLeft)} left`
}

/**
 * The status lines under Plus: an allowance used up, the paused-copies line, and the outage line. Lines only;
 * nothing here asks the user anything (design I.3).
 */
export function plusNotices(plus: NetEnginePlus): Array<{ line: string; detail?: string }> {
  const out: Array<{ line: string; detail?: string }> = []
  const relay = plus.relay
  const interactive = relay?.interactive
  const bulk = relay?.bulk
  if (interactive?.refillError === 'balance_empty' || (plus.interactive?.debt ?? 0) > 0)
    out.push({
      line: 'Typing allowance used up for this period.',
      detail:
        'Typing over the Mousse relay waits until the allowance resets. The local network and your own addresses still work.'
    })
  if (bulk?.refillError === 'allowance_used')
    out.push({
      line: 'Copy allowance used up for this period.',
      detail:
        'Copies over the Mousse relay wait until the allowance resets. The local network still works.'
    })
  if (bulk?.state === 'paused')
    out.push({
      line: 'Copies over the Mousse relay are paused.',
      detail:
        'They resume on their own when more data is available, or finish over the local network.'
    })
  if (plus.unreachableSince)
    out.push({
      line: "Mousse ID can't be reached. Showing what was last known.",
      detail: `Since ${new Date(plus.unreachableSince * 1000).toLocaleString()}`
    })
  return out
}
