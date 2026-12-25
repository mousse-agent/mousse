import type { NetStatus, NodeCapability, NodeId } from '../../shared/net'
import type { BridgeNodeConnection, BridgeNodePolicy, NetAddonRecords, SshRecordView } from '../../shared/net/local'
import type { PlatformRequestMethod } from '../../shared/platform'
import type { ComputerStatus } from '../../shared/netEngine/computerStatus'
import type { AccessThere } from '../../shared/netEngine/deviceAccess'
import type { TransportManifest } from '../../mms/net/contracts'
import { formatAgo } from './formatAgo'
import { serviceFailureLine } from './errorText'
import { channelForVersion, type SelfUpdateReport } from '../../shared/updates'
import { compareVersions, isDevBuild } from '../../shared/net/version'
import { rolloutTargets, type RolloutRow } from '../../shared/updateRollout'

/** One route this computer knows for a device and how its last attempt went. */
export interface DeviceRouteHealth {
  route: { transport: string; address: string; priority: number }
  state: 'unknown' | 'ok' | 'failing'
  lastError?: string
  lastOkAt?: number
}

export interface Device {
  alternateRoute?: true
  node: NodeId
  name: string
  /** Its name on the roster or pairing, when a nickname given on this computer shows in `name` instead. */
  realName?: string
  caps: NodeCapability[]
  keyEpoch: number
  expiresAt: number
  /**
   * What the authority recorded for the device. `unknown` is a device it never recorded a kind
   * for; it is not treated as a computer. Absent from a daemon that predates the field.
   */
  kind?: 'computer' | 'phone' | 'unknown'
  self: boolean
  revoked: boolean
  state: 'connecting' | 'open' | 'closed'
  /**
   * Everything below is absent from a daemon that predates it, and a newer client must read each
   * field as optional.
   */
  version?: string
  platform?: string
  arch?: string
  /** How the device is connected right now; only while it is online. */
  route?: { transport?: string; address?: string; direction: 'in' | 'out' }
  routes?: DeviceRouteHealth[]
  /** Why the last attempt to reach the device failed. */
  error?: string
  lastSeenAt?: number
  /**
   * A computer of the new networking: its one status, as the row carried it. The computers store keeps the newest one
   * it has (row or push) and derives `state` and `lastSeenAt` from it.
   */
  computerStatus?: ComputerStatus
  /** A computer of the new networking: what this computer may do there (`netEngine.status`). */
  there?: AccessThere
  /** True for a device on an older version, including one too old to report its version. */
  olderThanThis?: boolean
  /** True for a device on a newer version than this computer. */
  newerThanThis?: boolean
  /** On another update channel (nightly or stable) than this computer, so neither is simply behind. */
  otherChannel?: boolean
  /** Its update channel and whether it updates itself; absent from a computer that does not say. */
  update?: SelfUpdateReport
  /** A route over SSH this device advertises and this computer has not approved yet. */
  sshOffer?: { endpoint: string }
  /** What this computer lets the device do here. Absent from a daemon that predates it. */
  policy?: BridgeNodePolicy
  /** Whether the device is connected here. Absent from a daemon that predates it, where every device is. */
  connection?: BridgeNodeConnection
  /** This computer holds the device's routes, so Connect can reach it. */
  routeHeld?: boolean
  /** The device keeps the list: it signs every device's pass and its renewals. Absent from a daemon that predates it. */
  keeper?: boolean
  /** An engine pairing (the new networking), not one of the old networking's devices. */
  source?: 'engine'
}

/** The device is connected here (a daemon from before the record connects every device). */
export function connectedHere(device: Pick<Device, 'connection'>): boolean {
  return device.connection === undefined || device.connection === 'connected'
}
/**
 * How a device that is not connected here gets connected from its row: Connect when this computer holds its routes,
 * otherwise a link from it. Undefined for a connected device.
 */
export function connectStep(device: Pick<Device, 'connection' | 'routeHeld' | 'name'>): { connect: true } | { hint: string } | undefined {
  // A held device is connected with Allow, which also sets what it may do here.
  if (connectedHere(device) || device.connection === 'held') return undefined
  return device.routeHeld ? { connect: true } : { hint: `Paste a link from ${device.name}` }
}

/** The capability that lets a computer work on this one's threads is stored as `settings`. */
export const WORKS_ON_THREADS: NodeCapability = 'settings'

/**
 * Why a join failed, with the one thing to do next. The daemon names the reason and the other
 * computer in the error's details; a daemon from before them sends only the code.
 */
export function joinErrorWords(error: { code?: unknown; details?: unknown; message?: unknown }): string {
  const details = (error.details ?? {}) as { reason?: unknown; label?: unknown }
  const other = typeof details.label === 'string' ? details.label : 'the other computer'
  switch (details.reason) {
    case 'unreachable':
      return `Couldn’t reach ${other}. Check that it’s on and that both computers are on the same network or tailnet, then try again.`
    case 'clock':
      return `The clocks on this computer and ${other} are too far apart. Set both to the correct time, then try again.`
    case 'cancelled':
      return `This connection was cancelled on ${other}. Start again with a new link from ${other}.`
    case 'join_unfinished':
      return `Couldn’t finish connecting to ${other}. Retry, or give up and start again.`
  }
  switch (error.code) {
    case 'invite_invalid':
      return 'This link isn’t valid or has expired. Make a new one on the other computer.'
    case 'keystore_locked':
      return 'The system keychain refused to protect this computer’s keys. Set a passphrase to continue.'
    case 'conflict':
      return 'This computer is already set up with its own devices, so it can’t join another set.'
  }
  return serviceFailureLine(error) ?? String(error.message ?? error.code ?? 'The connection failed.')
}

/** Whether the device holds the signed grant to work on threads. */
export function worksOnThreads(device: Pick<Device, 'caps'>): boolean {
  return device.caps.includes(WORKS_ON_THREADS)
}

/** The phone API is all a phone gets; computer limits do not apply to it. */
export function isComputer(device: Pick<Device, 'kind'>): boolean {
  return device.kind !== 'phone'
}

/**
 * The other computers whose providers Settings → Providers can manage: computers of the user's list, not revoked, that work on
 * threads with this one (the `settings` grant the routed calls need).
 */
export function providerComputers(devices: readonly Device[]): Array<{ node: string; name: string; online: boolean }> {
  return devices
    .filter((device) => !device.self && !device.revoked && isComputer(device) && worksOnThreads(device))
    .map((device) => ({ node: device.node, name: device.name, online: device.state === 'open' }))
}

const ROUTE_LABELS: Record<string, string> = {
  direct: 'direct connection',
  tailscale: 'Tailscale',
  cloudflared: 'Cloudflare tunnel',
  relay: 'relay',
  ssh: 'SSH',
  memory: 'this computer'
}

/** "SSH", "Tailscale", …; an add-on this build does not know keeps its own name. */
export function routeLabel(transport: string | undefined): string {
  if (!transport) return 'unknown route'
  return ROUTE_LABELS[transport] ?? transport
}

/** "last seen 2h ago"; empty when this computer has never seen the device. */
export function lastSeenLabel(lastSeenAt: number | undefined, now: number): string {
  if (lastSeenAt === undefined) return ''
  const ago = formatAgo(lastSeenAt, now)
  return ago ? `last seen ${ago}` : ''
}

const INCOMPATIBLE = new Set(['incompatible_peer', 'unsupported_version'])

export function isIncompatible(device: Pick<Device, 'state' | 'error'>): boolean {
  return device.state !== 'open' && !!device.error && INCOMPATIBLE.has(device.error)
}

/**
 * "Behind" or "Newer" for a computer whose Mousse differs from this computer's, or its channel ("Nightly", "Stable")
 * when it follows another one, with the details for its tooltip: both versions, its channel, and whether it updates
 * itself. Undefined when they match or either is unknown.
 */
export function versionTag(
  device: Pick<Device, 'name' | 'version' | 'olderThanThis' | 'newerThanThis' | 'otherChannel' | 'update'>,
  current?: string,
  /** The computer it is set beside. */
  here = 'this computer'
): { label: 'Behind' | 'Newer' | 'Nightly' | 'Stable'; detail: string } | undefined {
  const label = device.otherChannel
    ? (device.update?.channel ?? (device.version ? channelForVersion(device.version) : undefined)) === 'nightly'
      ? 'Nightly'
      : 'Stable'
    : device.olderThanThis
      ? 'Behind'
      : device.newerThanThis
        ? 'Newer'
        : undefined
  if (!label) return undefined
  const runs = device.version
    ? `${device.name} runs ${device.version}${device.update ? ` (${device.update.channel})` : ''}`
    : `${device.name} runs a Mousse too old to say its version`
  const beside = current ? `, ${here} ${current}` : ''
  const update = device.update
  const how = !update
    ? ''
    : update.self
      ? ' It updates itself.'
      : ` It can't update itself${update.reason ? `: ${update.reason.replace(/\.$/, '')}` : ''}.`
  return { label, detail: `${runs}${beside}.${how}` }
}

/** The user's other computers that are online now and run an older Mousse than this one, each once. */
export function computersBehind(devices: readonly Device[], target?: string): Device[] {
  const seen = new Set<string>()
  return devices.filter((device) => {
    if (device.self || device.revoked || device.kind === 'phone' || device.state !== 'open' || device.otherChannel) return false
    if (!isBehind(device, target)) return false
    if (seen.has(device.node)) return false
    seen.add(device.node)
    return true
  })
}

/**
 * The computers behind (`computersBehind`) that Update everywhere can update from here, as the service's plan decides
 * its targets: one whose app takes update requests now, or one the plan for `target` lists as a target (a machine this
 * computer installed over SSH). The others are updated on themselves; they show their reason in the update list but
 * never light the update button.
 */
export function computersToUpdate(devices: readonly Device[], target?: string, plan?: readonly RolloutRow[]): Device[] {
  const targets = new Set(rolloutTargets(plan ?? []).map((row) => row.node))
  return computersBehind(devices, target).filter((device) => device.update?.requests === true || targets.has(device.node))
}

/**
 * Behind the version this computer updates to (the one offered to it, or its own when it is up to date), not only
 * behind the version it runs now: a computer between the two is behind as well. One too old to report a version is
 * behind when it is behind this one; a development build never is.
 */
export function isBehind(device: Pick<Device, 'version' | 'olderThanThis'>, target?: string): boolean {
  if (!device.version || !target || isDevBuild(target)) return device.olderThanThis === true
  return !isDevBuild(device.version) && compareVersions(device.version, target) === -1
}

/**
 * This computer's device pass lapsed (it was away too long): its own connections fail with
 * `bad_delegation`, or another computer refuses it for that. It comes back by itself once the
 * computer that manages your devices renews it, so the page says "Reconnecting", not an error.
 */
export function passLapsed(status?: Pick<NetStatus, 'error' | 'peers'>): boolean {
  if (!status) return false
  return status.error === 'bad_delegation' || (status.peers ?? []).some((peer) => peer.error === 'bad_delegation')
}

/** A device that waits for Allow, and which side this computer is on: it made the link (`maker`) or joined through it. */
export interface HeldDevice {
  device: Device
  side: 'maker' | 'joiner'
}
export function heldDevices(devices: Device[]): HeldDevice[] {
  return devices
    .filter((device) => !device.self && !device.revoked && device.connection === 'held')
    // Only a computer that joined holds the one that keeps the list.
    .map((device) => ({ device, side: device.keeper ? 'joiner' as const : 'maker' as const }))
}

/** Hover text: the connection in use and every known route with its last result. */
export function routeDetails(device: Pick<Device, 'state' | 'route' | 'routes'>): string {
  const lines: string[] = []
  if (device.state === 'open' && device.route) {
    const how = device.route.direction === 'in' ? 'connected to this computer' : 'this computer connected'
    lines.push(`${routeLabel(device.route.transport)}: in use (${how})`)
  }
  for (const health of device.routes ?? []) {
    const inUse =
      device.state === 'open' && device.route?.direction === 'out' && device.route.transport === health.route.transport && device.route.address === health.route.address
    if (inUse) continue
    const result = health.state === 'failing' ? `failing${health.lastError ? ` · ${health.lastError}` : ''}` : health.state === 'ok' ? 'reachable' : 'not tried yet'
    lines.push(`${routeLabel(health.route.transport)}: ${result}`)
  }
  return lines.join('\n')
}

/** The remote machine record that set up or approved a device, if any. */
export function sshRecordFor(device: Device, records: SshRecordView[]): SshRecordView | undefined {
  return records.find((record) => record.node === device.node)
}

/** Devices shown under "My devices": a revoked device is gone from this user's devices. */
export function listedDevices(devices: Device[]): Device[] {
  return devices.filter((device) => !device.revoked)
}

/** `net.transport.list`: the add-ons, what their actions changed, and the saved settings. */
export interface AddonListing {
  manifests: TransportManifest[]
  records?: NetAddonRecords
  settings?: Record<string, unknown>
}

const asSettings = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

/** Tailscale settings without Serve: the saved ones, listening on the tailnet address again. */
export function bindSettings(saved: unknown): Record<string, unknown> {
  const { mode: _mode, servePort: _servePort, ...rest } = asSettings(saved)
  return rest
}

/** Core device state for the Devices screen. */
export async function readDevices() {
  const request = <T>(method: PlatformRequestMethod, params: unknown) =>
    window.mousse.platformRequest.request<T>(method, params)
  const current = await request<NetStatus>('net.status', {})
  // What an add-on changed outside Mousse stays listed while networking is off, so it can be undone.
  const list = () => request<AddonListing>('net.transport.list', {})
  const addons: AddonListing = current.enabled
    ? await list()
    : await list().catch((): AddonListing => ({ manifests: [], records: {}, settings: {} }))
  const nodes =
    current.enabled && current.self && current.keystore === 'unlocked'
      ? (await request<{ nodes: Device[] }>('bridge.nodes', {})).nodes
      : []
  // Remote machines set up over SSH; an older daemon without the methods has none.
  const ssh = await request<{ records: SshRecordView[] }>('net.ssh.list', {}).then((value) => value?.records ?? [], () => [])
  return { current, addons, nodes, ssh }
}
