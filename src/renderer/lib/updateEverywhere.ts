import { compareVersions, isDevBuild } from '../../shared/net/version'
import type { NetEngineStatus } from '../../shared/netEngine/local'
import { rolloutTargets, SELF_NODE, type RolloutRow } from '../../shared/updateRollout'
import { NO_DESKTOP_APP_REASON } from '../../shared/updates'
import { computerUpdateWay } from '../components/netEngine/computerUpdate'
import { engineSides } from '../components/netEngine/engineRows'
import type { Device } from './netDevices'

/**
 * The update list's computers: this one and each paired computer, with the version it runs, how it gets the version
 * this computer updates to, or why it can't. Update everywhere's confirmation shows the same rows. Which computers
 * Update everywhere really updates is the service's plan (`updates.rollout.get`); the reasons for the others come from
 * `computerUpdateWay`, as on their rows in Settings → Devices.
 */
export interface ComputerUpdateRow {
  /** The computer's node, or `SELF_NODE`. */
  node: string
  /** Its name as shown: with "(WSL)" or its platform when another listed computer has the same name. */
  name: string
  /** The version it runs. */
  from?: string
  /**
   * - `up-to-date`: it already runs the version.
   * - `available`: Update everywhere updates it from here.
   * - `blocked`: it can't be updated from here; `how` says why. It never lights the update button.
   */
  state: ComputerUpdateState
  /** How it updates, or why it can't, in a few words. */
  how: string
  /** What Update everywhere does there, or its short reason for skipping. */
  plan: string
  /** The full reason, for the tooltip. */
  detail?: string
}

export type ComputerUpdateState = 'up-to-date' | 'available' | 'blocked'

export interface ComputerUpdateInput {
  /** The devices as `bridge.nodes` lists them. */
  devices: readonly Device[]
  /** Nodes paired one way that only use this computer: this one can't ask them anything. */
  oneWay: ReadonlySet<string>
  /** The service's rows for a rollout to `target`, once read. */
  plan?: readonly RolloutRow[]
  /** The version this computer runs. */
  current?: string
  /** The version Update everywhere brings every computer to. */
  target?: string
  /** This computer's platform (`process.platform`), when its own device does not say it. */
  platform?: string
}

const SELF_HOW = 'Downloads, then restarts'
const WAYS: Record<'request' | 'ssh', { how: string; plan: string }> = {
  request: { how: 'Updates from here', plan: 'Preparing' },
  ssh: { how: 'Updates over SSH', plan: 'Over SSH' }
}

/** The full reason stays on the row's tooltip. */
function shortSkipReason(reason: string): string {
  switch (reason.replace(/\.$/, '')) {
    case NO_DESKTOP_APP_REASON.slice(0, -1): return 'CLI updates manually'
    case 'Offline': return 'Offline'
    case "Mousse isn't open there": return 'Mousse closed'
    case 'Too old to update from here': return 'Too old'
    case 'Paired one way': return 'One-way pairing'
    case 'Other update channel': return 'Other channel'
    case 'Development build': return 'Development build'
    case 'Updates on macOS need a signed build': return 'Unsigned build'
    default: return 'Update manually'
  }
}

const below = (version: string | undefined, target: string | undefined): boolean =>
  !!version && !!target && !isDevBuild(version) && !isDevBuild(target) && compareVersions(version, target) === -1

/** This computer first, then the ones Update everywhere updates, the skipped ones, and the ones already current. */
export function computerUpdateRows(input: ComputerUpdateInput): ComputerUpdateRow[] {
  const { devices, oneWay, plan, current, target } = input
  const planned = new Map((plan ?? []).map((row) => [row.node, row]))
  const targets = new Set(rolloutTargets(plan ?? []).map((row) => row.node))

  const ownPlan = planned.get(SELF_NODE)
  const self: ComputerUpdateRow =
    ownPlan?.via === 'manual'
      ? { node: SELF_NODE, name: 'This computer', from: current, state: 'blocked', how: ownPlan.error ?? 'Update it by hand', plan: shortSkipReason(ownPlan.error ?? 'Update it by hand') }
      : ownPlan || below(current, target)
        ? { node: SELF_NODE, name: 'This computer', from: current, state: 'available', how: SELF_HOW, plan: 'Restarts last' }
        : { node: SELF_NODE, name: 'This computer', from: current, state: 'up-to-date', how: 'Up to date', plan: 'Up to date' }

  const rows: ComputerUpdateRow[] = []
  const seen = new Set<string>()
  for (const device of devices) {
    if (device.self || device.revoked || device.kind === 'phone' || seen.has(device.node)) continue
    seen.add(device.node)
    const base = { node: device.node, name: device.name, ...(device.version ? { from: device.version } : {}) }
    const row = planned.get(device.node)
    const way = computerUpdateWay(device, { name: device.name, current, canAsk: !oneWay.has(device.node) })
    if (row && targets.has(row.node) && (row.via === 'request' || row.via === 'ssh')) {
      rows.push({ ...base, state: 'available', ...WAYS[row.via] })
      continue
    }
    if (row?.phase === 'offline') {
      rows.push({ ...base, state: 'blocked', how: 'Offline', plan: 'Offline' })
      continue
    }
    if (row) {
      const reason = way?.kind === 'there' ? way.reason : (row.error ?? 'Update it there')
      const skipReason = row.error === NO_DESKTOP_APP_REASON ? row.error : reason
      rows.push({ ...base, state: 'blocked', how: reason, plan: shortSkipReason(skipReason), detail: way?.kind === 'there' ? way.hint : row.error })
      continue
    }
    if (way?.kind === 'request' || way?.kind === 'ssh') {
      // Before the plan is read: the way its Devices row offers.
      rows.push({ ...base, state: plan ? 'blocked' : 'available', ...WAYS[way.kind], ...(plan ? { plan: 'Update manually' } : {}) })
      continue
    }
    if (way?.kind === 'there') {
      rows.push({ ...base, state: 'blocked', how: way.reason, plan: shortSkipReason(way.reason), detail: way.hint })
      continue
    }
    if (device.otherChannel) {
      rows.push({ ...base, state: 'blocked', how: 'Other update channel', plan: 'Other channel' })
      continue
    }
    if (device.version && isDevBuild(device.version)) {
      rows.push({ ...base, state: 'blocked', how: 'Development build', plan: 'Development build' })
      continue
    }
    if (device.version && target && !below(device.version, target)) {
      rows.push({ ...base, state: 'up-to-date', how: 'Up to date', plan: 'Up to date' })
      continue
    }
    // Never said its version: one that only uses this computer says nothing to it.
    if (oneWay.has(device.node)) rows.push({ ...base, state: 'blocked', how: 'Paired one way', plan: 'One-way pairing' })
  }
  // A computer the plan has and the list does not (yet): as the plan says.
  for (const row of plan ?? []) {
    if (row.node === SELF_NODE || seen.has(row.node)) continue
    seen.add(row.node)
    const base = { node: row.node, name: row.name, ...(row.from ? { from: row.from } : {}) }
    if (targets.has(row.node) && (row.via === 'request' || row.via === 'ssh')) rows.push({ ...base, state: 'available', ...WAYS[row.via] })
    else {
      const reason = row.error ?? 'Update it there'
      rows.push({ ...base, state: 'blocked', how: reason, plan: shortSkipReason(reason) })
    }
  }
  const rank = (row: ComputerUpdateRow): number => (row.state === 'available' ? 0 : row.state === 'up-to-date' ? 2 : 1)
  const sorted = rows.map((row, index) => ({ row, index })).sort((a, b) => rank(a.row) - rank(b.row) || a.index - b.index).map(({ row }) => row)
  return [self, ...withShownNames(sorted, devices, input.platform)]
}

const PLATFORM_WORDS: Readonly<Record<string, string>> = { darwin: 'Mac', win32: 'Windows', linux: 'Linux' }

/**
 * Names that two listed computers share, told apart (display only). A Linux computer named like a Windows one (this
 * computer or another) is a separate Mousse in WSL on that PC: "Name (WSL)", and the Windows one keeps its name. Any
 * other shared name adds the platform in plain words ("Name (Mac)"), when the platforms differ.
 */
function withShownNames(rows: ComputerUpdateRow[], devices: readonly Device[], ownPlatform?: string): ComputerUpdateRow[] {
  const platformOf = new Map<string, string | undefined>(devices.map((device) => [device.node, device.platform]))
  const own = devices.find((device) => device.self)
  const named = [
    ...(own ? [{ node: SELF_NODE, name: own.name, platform: own.platform ?? ownPlatform }] : []),
    ...rows.map((row) => ({ node: row.node, name: row.name, platform: platformOf.get(row.node) }))
  ]
  const key = (name: string): string => name.trim().toLowerCase()
  return rows.map((row) => {
    const platform = platformOf.get(row.node)
    const others = named.filter((item) => item.node !== row.node && key(item.name) !== '' && key(item.name) === key(row.name))
    if (!others.length || !platform) return row
    if (platform === 'linux' && others.some((item) => item.platform === 'win32')) return { ...row, name: `${row.name} (WSL)` }
    if (platform === 'win32' && others.some((item) => item.platform === 'linux')) return row
    const word = PLATFORM_WORDS[platform]
    return word && others.some((item) => item.platform !== platform) ? { ...row, name: `${row.name} (${word})` } : row
  })
}

/** Computers of the update list that run the same version, under one line with that version. */
export interface ComputerVersionGroup {
  /** The version they run; none when they never said it. */
  version?: string
  /** They already run the version Update everywhere brings. */
  current: boolean
  rows: ComputerUpdateRow[]
}

/**
 * The update list's computers grouped by the version they run: the up-to-date ones first, then the others newest
 * version first, those that never said their version last. Rows keep their order inside a group (this computer first).
 */
export function groupByVersion(rows: readonly ComputerUpdateRow[]): ComputerVersionGroup[] {
  const groups = new Map<string, ComputerVersionGroup>()
  for (const row of rows) {
    const current = row.state === 'up-to-date'
    const key = `${current ? 'c' : 'o'}:${row.from ?? ''}`
    const group = groups.get(key) ?? { ...(row.from ? { version: row.from } : {}), current, rows: [] }
    group.rows.push(row)
    groups.set(key, group)
  }
  const newest = (a?: string, b?: string): number => {
    if (!a || !b) return a ? -1 : b ? 1 : 0
    const dev = Number(isDevBuild(a)) - Number(isDevBuild(b))
    return dev || (compareVersions(b, a) ?? 0)
  }
  return [...groups.values()].sort((a, b) => Number(b.current) - Number(a.current) || newest(a.version, b.version))
}

/** The nodes paired one way that only use this computer, from `netEngine.status`. */
export function oneWayNodes(status: Pick<NetEngineStatus, 'devices'> | undefined): Set<string> {
  return new Set((status?.devices ?? []).filter((device) => !engineSides(device).includes('out')).map((device) => device.node))
}

/**
 * The computers using this one right now, whose connections drop while it restarts: engine pairings that use this
 * computer and are connected, and connected devices of the older networking (paired both ways).
 */
export function computersUsingThis(devices: readonly Device[], status: Pick<NetEngineStatus, 'devices'> | undefined): Array<{ node: string; name: string }> {
  const engine = new Map((status?.devices ?? []).map((device) => [device.node, device]))
  const seen = new Set<string>()
  const out: Array<{ node: string; name: string }> = []
  for (const device of devices) {
    if (device.self || device.revoked || seen.has(device.node)) continue
    const paired = engine.get(device.node)
    const using = paired
      ? paired.state === 'connected' && engineSides(paired).includes('in')
      : device.source !== 'engine' && device.state === 'open' && device.connection === 'connected'
    if (!using) continue
    seen.add(device.node)
    out.push({ node: device.node, name: device.name })
  }
  return out
}
