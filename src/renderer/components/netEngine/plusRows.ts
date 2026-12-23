import type { NetEnginePlus, NetEngineStatus } from '../../../shared/netEngine/local'

/** A host as the user knows it: its name here, else the start of its id. */
export const hostLabel = (item: { host: string; hostName?: string }): string =>
  item.hostName || item.host.slice(0, 8)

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

/** At this share of an allowance used, it turns amber. */
export const USAGE_WARN_SHARE = 0.8

/** One of the Mousse relay's monthly allowances, and how much of it is used. */
export interface PlusUse {
  id: 'interactive' | 'bulk'
  name: string
  used: number
  total: number
  /** 0 to 1. */
  share: number
}

/**
 * How much of each of the Mousse relay's allowances is used. They can't pay for each other, so they are never added up.
 * Empty without an allowance.
 */
export function plusUse(plus: NetEnginePlus): PlusUse[] {
  return (
    [
      { id: 'interactive', name: 'Threads and typing' },
      { id: 'bulk', name: 'File copies' }
    ] as const
  ).flatMap((item): PlusUse[] => {
    const pool = plus[item.id]
    if (!pool?.allowance) return []
    const total = pool.allowance
    // A reported use first; what is available is the fallback when Plus sends none.
    const used = Math.min(total, Math.max(0, pool.used ?? total - (pool.available ?? total)))
    return [{ ...item, used, total, share: used / total }]
  })
}

/** The allowance that runs out first. */
export const closestUse = (use: readonly PlusUse[]): PlusUse | undefined =>
  use.length ? use.reduce((a, b) => (b.share > a.share ? b : a)) : undefined

/** "6%". Never 0% for a little, nor 100% while some is left. */
export const percentUsed = (share: number): string =>
  share > 0 && share < 0.01 ? '<1%' : `${share < 1 ? Math.min(99, Math.round(share * 100)) : 100}%`

/** "Starts again on 1 Jan.", when Plus said when. */
export const usageReset = (plus: NetEnginePlus): string | undefined =>
  plus.usageResetsAt ? `Starts again on ${shortDate(plus.usageResetsAt)}.` : undefined

/** A device of the Mousse ID, as its list names it. */
export interface PlusDevice {
  id: string
  name: string
  phone: boolean
  /** Connected with this computer now; undefined where this computer doesn't know it as a device. */
  online?: boolean
}

/** The other devices of the Mousse ID: what the account lists, joined with what this computer is linked to. */
export function plusDevices(status: NetEngineStatus): PlusDevice[] {
  const linked = status.devices.filter((device) => device.fromAccount || device.automaticComputer)
  const known = linked.map((device): PlusDevice => ({ id: device.node, name: device.name, phone: device.deviceKind === 'phone', online: device.online }))
  const ids = new Set(linked.map((device) => device.shortId.toLowerCase()))
  const names = new Set(known.map((device) => device.name))
  // A computer of the account this one isn't linked to. Only one that sent no id is told apart by its name: two can have the same.
  const others = (status.account?.computers ?? [])
    .filter((computer) => (computer.device ? !ids.has(computer.device.toLowerCase()) : !names.has(computer.name)))
    .map((computer): PlusDevice => ({ id: computer.endpoint, name: computer.name, phone: false }))
  return [...known, ...others].sort((a, b) => Number(a.phone) - Number(b.phone))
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
