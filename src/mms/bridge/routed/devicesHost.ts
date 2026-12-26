import { createHash } from 'node:crypto'
import type { NodeId } from '../../../shared/net'
import { LINK_FIELDS, type RemoteDevice, type RemoteDevicesView, type RemoteLink } from '../../../shared/bridge/remoteDevices'
import { deviceLinks } from '../../../shared/netEngine/deviceState'
import type { NetEngineDevice, NetEngineStatus } from '../../../shared/netEngine/local'
import { pairWays, triedOver, type PairWay, type RemoteWay } from '../../../shared/netEngine/pairWays'
import { mousseVersion } from '../../appVersion'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { withRealName } from '../deviceNicknames'
import type { PeerRow } from '../peers'

/**
 * How this computer is connected to each of its devices (`devices.read`), for another computer that shows this one's
 * Devices page. Who may ask is the gate's, as for `deviceAccess.list`; it is asked again here after the wait.
 */
export class DevicesHost {
  /** What the last try of each way that stands by found (`ways`). */
  private settled = new Map<string, PairWay>()

  constructor(private readonly services: MmsProfileServices) {}

  async read(caller: NodeId): Promise<RemoteDevicesView> {
    const devices = await this.devices()
    // Looked up after the wait: a device that lost Full in between reads nothing.
    const full = this.services.net.openedRuntime()?.devices.of(caller).level === 'full'
    return { now: Date.now(), about: { version: mousseVersion(), platform: process.platform }, devices: full ? devices : [] }
  }

  /**
   * A digest of every fact `read` tells, but not of its times and round trips: those move all the time, and each move
   * would send the lists, and the page, to everyone who follows them.
   */
  async digest(): Promise<string> {
    const facts = JSON.stringify(await this.devices(), (key, held: unknown) => (TIMES.has(key) ? undefined : held))
    return createHash('sha256').update(facts).digest('hex').slice(0, 16)
  }

  /** The devices of this computer's own Devices page: each pairing's device once, then the ones of the old networking. */
  private async devices(): Promise<RemoteDevice[]> {
    // Another computer reads these: each device under its own name, never a nickname given on this computer.
    const rows = (await this.services.peers.nodes()).nodes.map(withRealName)
    const status = this.engine()
    const paired = (status?.devices ?? []).map(withRealName)
    const known = new Set(paired.map((device) => device.node))
    // This computer keeps the old networking's list, so it can take a device off it.
    const keeps = rows.some((row) => row.self && row.keeper)
    const settled = new Map<string, PairWay>()
    const devices = [
      ...deviceLinks(paired).map(({ device, others }): RemoteDevice => ({
        ...rowOf(device.node, device.name, device.deviceKind === 'phone', device.online, rows.find((row) => row.node === device.node)),
        others: others.map((other) => other.node),
        // The Mousse ID brought it: it is unlinked from that.
        ...(device.fromAccount || device.automaticComputer ? {} : { removable: true as const }),
        link: linkOf(device),
        ways: this.ways(device, status!, settled).map(({ address: _address, own: _own, key: _key, ...way }): RemoteWay => way),
        tried: triedOver(device)
      })),
      ...rows
        .filter((row) => row.source !== 'engine' && !known.has(row.node) && !row.self && !row.revoked && row.connection !== 'held')
        .map((row): RemoteDevice => ({
          ...rowOf(row.node, row.name, row.kind === 'phone', row.state === 'open' && row.connection !== 'disconnected', row),
          others: [],
          ...(keeps ? { removable: true as const } : {})
        }))
    ]
    this.settled = settled
    return devices
  }

  /**
   * The ways to a device, as its page here lists them. Every way that stands by is tried again each minute: it says what
   * the last try found until the new one ends, or everyone who follows this page would read it again twice a minute.
   */
  private ways(device: NetEngineDevice, status: NetEngineStatus, settled: Map<string, PairWay>): PairWay[] {
    return pairWays(device, status).map((way) => {
      const id = `${device.node} ${way.way}`
      const shown = way.state === 'checking' ? (this.settled.get(id) ?? way) : way
      if (shown.state !== 'live' && shown.state !== 'checking') settled.set(id, shown)
      return shown
    })
  }

  private engine(): NetEngineStatus | undefined {
    const { netEngine } = this.services
    try {
      return netEngine.on() ? netEngine.status() : undefined
    } catch {
      return undefined
    }
  }
}

/** The facts that move by themselves while nothing on the page changes. */
const TIMES: ReadonlySet<string> = new Set(['lastSeenAt', 'rttMs', 'ms', 'at'])

/** What is told of any device: its name and its version. */
const rowOf = (node: string, name: string | undefined, phone: boolean, online: boolean, row: PeerRow | undefined): Omit<RemoteDevice, 'others'> => ({
  device: node,
  name: name || 'Another device',
  kind: phone ? 'phone' : 'computer',
  online,
  ...(row?.version ? { version: row.version } : {}),
  ...(row?.platform ? { platform: row.platform } : {}),
  ...(row?.olderThanThis ? { olderThanThis: true } : {}),
  ...(row?.newerThanThis ? { newerThanThis: true } : {}),
  ...(row?.otherChannel ? { otherChannel: true } : {}),
  ...(row?.update ? { update: { channel: row.update.channel, self: row.update.self } } : {}),
  ...(row?.lastSeenAt === undefined ? {} : { lastSeenAt: row.lastSeenAt })
})

/** A pairing as another computer hears of it: named fields only, so nothing new travels unless it is added here. */
function linkOf(device: NetEngineDevice): RemoteLink {
  const { needsUpdate, shortId, directMisses } = device
  return {
    ...(Object.fromEntries(LINK_FIELDS.flatMap((key) => (device[key] === undefined ? [] : [[key, device[key]]]))) as Pick<RemoteLink, (typeof LINK_FIELDS)[number]>),
    ...(needsUpdate ? { needsUpdate: { who: needsUpdate.who, since: needsUpdate.since } } : {}),
    ...(shortId ? { shortId } : {}),
    // By kind: which of the two was tried last is no news.
    ...(directMisses
      ? { directMisses: directMisses.map(({ kind, why, at }) => ({ kind, why, at })).sort((a, b) => a.kind.localeCompare(b.kind)) }
      : {})
  }
}
