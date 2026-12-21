import type {
  NetEnginePlus,
  NetEngineRemoval
} from '../../../shared/netEngine/local'
import { formatBytes } from '../../../shared/storage'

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
    case 'revoked':
      return 'Mousse ID removed this computer. Sign in to link it again.'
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

/**
 * The signed-in card's state word, by Plus's state: green "Connected" only when Plus answers and the hosted relay is
 * live; "Limited" when Plus answers but no hosted relay registration is live; "Offline since …" when Plus has not
 * answered. Undefined while not signed in.
 */
export function plusStateWord(plus: NetEnginePlus): { text: string; ok: boolean; detail?: string } | undefined {
  switch (plus.state) {
    case 'connected':
      return { text: 'Connected', ok: true }
    case 'degraded':
      return {
        text: 'Limited',
        ok: false,
        detail: "Mousse ID answers, but this computer isn't registered on a Mousse relay right now. It keeps trying."
      }
    case 'offline':
      return {
        text: `Offline since ${new Date(plus.since * 1000).toLocaleString()}`,
        ok: false,
        detail: "Mousse ID can't be reached. Showing what was last known."
      }
    default:
      return undefined
  }
}

/** At this share of an allowance used, its line turns amber. */
export const USAGE_WARN_SHARE = 0.8

/**
 * The Mousse relay's one line: what is left this month of the allowance closer to running out, "3.2 GB of 5 GB
 * left · resets 1 Jan". Copies (bulk) and Typing (interactive) are separate pools that can't pay for each other, so
 * they are never added up; the one with the smaller share left shows, named only when it is Typing, and one used up
 * says so. Nothing used shows the whole allowance. No time: a block's lifetime is not a limit. Undefined without an
 * allowance.
 */
export function mousseRelayLine(plus: NetEnginePlus): { line: string; warn: boolean } | undefined {
  const pools = [
    { name: 'Copies', pool: plus.bulk },
    { name: 'Typing', pool: plus.interactive }
  ].flatMap(({ name, pool }) => {
    if (!pool?.allowance) return []
    // A reported use first; what is available is the fallback when Plus sends none.
    const left = Math.max(0, pool.used !== undefined ? pool.allowance - pool.used : (pool.available ?? pool.allowance))
    return [{ name, left, total: pool.allowance, share: left / pool.allowance }]
  })
  if (!pools.length) return undefined
  // Copies first, so it shows when both have the same share left.
  const low = pools.reduce((a, b) => (b.share < a.share ? b : a))
  const reset = plus.usageResetsAt ? ` · resets ${shortDate(plus.usageResetsAt)}` : ''
  const words =
    low.left === 0
      ? `${low.name} used up`
      : `${low.name === 'Typing' ? 'Typing: ' : ''}${formatBytes(low.left)} of ${formatBytes(low.total)} left`
  return { line: `${words}${reset}`, warn: low.total - low.left >= low.total * USAGE_WARN_SHARE }
}

/**
 * The status lines under Plus: an allowance used up and the paused-copies line. Lines only; nothing here asks the
 * user anything (design I.3).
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
  return out
}
