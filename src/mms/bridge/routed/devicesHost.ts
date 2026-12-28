import { createHash } from 'node:crypto'
import { isGivenAccess } from '../../../shared/access'
import type { NodeId } from '../../../shared/net'
import { LINK_FIELDS, namesWay, UPDATE_STEPS, WAY_STEPS, type AskAnswer, type AskThere, type RemoteAsk, type RemoteDevice, type RemoteDevicesView, type RemoteLink, type UpdateChange, type WayChange, type WayStep } from '../../../shared/bridge/remoteDevices'
import { askNode, engineAsks, type DeviceAsk } from '../../../shared/netEngine/asks'
import { levelThere } from '../../../shared/netEngine/deviceAccess'
import { deviceLinks, linkState } from '../../../shared/netEngine/deviceState'
import { groupedId, isDeviceWay, type DeviceWay, type NetEngineDevice, type NetEngineStatus } from '../../../shared/netEngine/local'
import { pairWays, triedOver, type PairWay, type RemoteWay } from '../../../shared/netEngine/pairWays'
import type { SelfUpdateReport } from '../../../shared/updates'
import { isFinishedPhase, isReleaseVersion, type RemoteUpdateStatus } from '../../../shared/remoteUpdates'
import { asRefusal } from '../../access/DeviceAccessHost'
import { mousseVersion } from '../../appVersion'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { helperCode } from '../../netEngine/helper/appChannel'
import { shortDeviceId } from '../../netEngine/pairing'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { UpdateThereParams } from '../../updates/askUpdate'
import { withRealName } from '../deviceNicknames'
import type { PeerRow } from '../peers'
import { pairingsOf } from './deviceRuns'

/**
 * How this computer is connected to each of its devices (`devices.read`), for another computer that shows this one's
 * Devices page, its ways changed from there (`devices.way`), the requests that wait here answered (`devices.answer`), and
 * its devices updated (`devices.update`).
 * Who may ask is the gate's, as for `deviceAccess.*`; it is asked again here after the wait, and right before a change.
 */
export class DevicesHost {
  /** What the last try of each way that stands by found (`ways`). */
  private settled = new Map<string, PairWay>()
  /** The last update asked for from afar, by the computer that asked and the device: only that one goes on from there. */
  private readonly updates = new Map<string, string>()

  constructor(private readonly services: MmsProfileServices) {}

  async read(caller: NodeId): Promise<RemoteDevicesView> {
    const devices = await this.devices()
    // Looked up after the wait: a device that lost Full in between reads nothing.
    const full = this.services.deviceAccess.mayChange(caller)
    const own = this.ownOf(caller)
    return {
      now: Date.now(),
      about: { version: mousseVersion(), platform: process.platform },
      devices: full ? devices.map((device) => (own(device.device) ? { ...device, caller: true as const } : device)) : [],
      asks: full ? this.asks(caller).map(({ told }) => told) : []
    }
  }

  /**
   * One change of the ways to a device, asked from another computer with Full here. It cuts no device off from afar: the
   * last way stays on, as does every way of the computer that asks. A way turned off comes back from there all the same.
   */
  async change(caller: NodeId, asked: Record<string, unknown>): Promise<{ ok: true }> {
    const { device, do: step, way } = parseWay(asked)
    const ask = (): void => void this.services.deviceAccess.requireFull(caller)
    ask()
    const status = this.engine()
    const found = status?.devices.find(({ node }) => node === device)
    if (!found) throw refused('not_found', 'That device is no longer on this computer.')
    try {
      await this.step(caller, found, status, step, way, ask)
    } catch (error) {
      // A way that was not reached leaves the connection as it is. The helper's own words can name an address: only its
      // code is told.
      const code = helperCode(error)
      if (code && (step === 'use' || step === 'automatic')) throw refused(code, code)
      throw code ? error : asRefusal(error)
    }
    return { ok: true }
  }

  /**
   * The answer to one request that waits here, given on another computer with Full here. A yes counts on this computer
   * alone, and a no to one that has its yes already ends its invitation, as Cancel does on the page here.
   */
  async answer(caller: NodeId, asked: Record<string, unknown>): Promise<{ ok: true }> {
    const { request, access } = parseAnswer(asked)
    const ask = (): void => void this.services.deviceAccess.requireFull(caller)
    ask()
    const { netEngine } = this.services
    const yes = !!access
    const found = this.asks(caller).find(({ told }) => told.request === request)?.open
    if (!found || (found.letting && yes)) throw refused('no_request', ENDED)
    try {
      if (found.letting) await netEngine.pairing().cancelInvite(found.invitation!)
      else if (found.kind === 'invite') {
        await netEngine.tellName()
        ask()
        await netEngine.pairing().approve(found.request, yes, access)
      } else if (found.kind === 'account') {
        await netEngine.plus.account.answer(found.request, yes ? 'allow' : 'block', access)
      } else await netEngine.access().answer(found.node as NodeId, found.request, yes, access, ask)
    } catch (error) {
      const code = helperCode(error)
      if (code === 'no_request' || code === 'stale') throw refused(code, ENDED)
      throw code ? error : asRefusal(error)
    }
    return { ok: true }
  }

  /** This computer asks one of its devices for more there, or takes that back. That device decides, as when it is asked here. */
  ask(caller: NodeId, asked: Record<string, unknown>): { ok: true } {
    const { device, level } = parseAsk(asked)
    this.services.deviceAccess.requireFull(caller)
    const { netEngine } = this.services
    try {
      netEngine.refuseCutOff(device as NodeId)
      if (level) netEngine.access().request(device as NodeId, level)
      else netEngine.access().cancel(device as NodeId)
    } catch (error) {
      throw asRefusal(error)
    }
    return { ok: true }
  }

  /**
   * A device brought to the version this computer runs, or back to the one it kept, a step at a time as on the page here:
   * it gets ready there, then `install` starts the countdown on it. The device holds this computer to Full there, as always.
   */
  async update(caller: NodeId, asked: Record<string, unknown>): Promise<RemoteUpdateStatus> {
    const { device, do: step, job, runningTurns } = parseUpdate(asked)
    const node = device as NodeId
    this.services.deviceAccess.requireFull(caller)
    if (step === 'install' || step === 'cancel') return this.goOn(caller, { node, step, job, ...(step === 'install' ? { runningTurns } : {}) })
    if (this.ownOf(caller)(node)) throw refused('own_update', 'The computer you are using is updated on that computer itself.')
    const found = (await this.devices()).find((item) => item.device === node)
    const version = found && versionFor(found, step)
    if (!version) throw refused('no_update', 'That can’t be done from here now.')
    const status = await this.askDevice(caller, { node, step: 'prepare', version, ...(step === 'back' ? { rollback: true } : {}) })
    if (!isFinishedPhase(status.phase)) this.updates.set(`${caller} ${node}`, status.job)
    // Lost while the device was asked: `endUpdates` ran before the request was known here.
    if (!this.services.deviceAccess.mayChange(caller)) this.endUpdates(caller)
    return status
  }

  /** How far the update `job` is, or without one the device asked again what it runs, which `read` then tells. */
  async updateStatus(caller: NodeId, { device, job }: Record<string, unknown>): Promise<RemoteUpdateStatus | { ok: true }> {
    const node = String(device) as NodeId
    if (typeof job === 'string') return this.goOn(caller, { node, step: 'status', job })
    await this.askDevice(caller, { node, step: 'version' })
    return { ok: true }
  }

  /** `caller` lost Full here: what it asked a device to install ends, while that still counts down or waits there. */
  endUpdates(caller: NodeId): void {
    for (const [asked, job] of this.updates) {
      const [by, node] = asked.split(' ') as [NodeId, NodeId]
      if (by !== caller) continue
      this.updates.delete(asked)
      void this.services.updateThere({ node, step: 'cancel', job }).catch(() => undefined)
    }
  }

  /** A step of an update that `caller` asked for itself. */
  private async goOn(caller: NodeId, params: UpdateThereParams): Promise<RemoteUpdateStatus> {
    const asked = `${caller} ${params.node}`
    const job = params.job!
    if (this.updates.get(asked) !== job) return { job, phase: 'failed', error: 'unknown_job', runningTurns: 0 }
    const status = await this.askDevice(caller, params)
    // One the device doesn't know may be a service that just started again: how it ended is still to be heard.
    if (isFinishedPhase(status.phase) && status.error !== 'unknown_job' && this.updates.get(asked) === job) this.updates.delete(asked)
    return status
  }

  /** Asks the device, with Full asked again right before. Its own words, in an error or for a failure, can name a path or an address: they stay here. */
  private async askDevice(caller: NodeId, params: UpdateThereParams): Promise<RemoteUpdateStatus> {
    const ask = (): void => void this.services.deviceAccess.requireFull(caller)
    try {
      const { detail: _detail, ...status } = (await this.services.updateThere(params, ask)) as RemoteUpdateStatus
      return status
    } catch {
      ask()
      throw refused('no_answer', 'That device didn’t answer.')
    }
  }

  /** Tells the computer that asks by any of its pairings. One of the older network, whose key isn't known here, could be any of them. */
  private ownOf(caller: NodeId): (node: string) => boolean {
    if (this.services.netEngine.endpointOf(caller) === undefined) return () => true
    const own = new Set<string | undefined>(pairingsOf(this.services, caller))
    for (const { holder, refused } of this.engine()?.computerConflicts ?? []) if (own.has(holder) || own.has(refused)) own.add(holder).add(refused)
    return (node) => own.has(node)
  }

  /**
   * The requests that wait here, each with what `caller` is told of it: never one of its own, which it can't answer, so
   * none at all to one whose key isn't known here (the older network).
   */
  private asks(caller?: NodeId): Array<{ open: DeviceAsk; told: RemoteAsk }> {
    const { netEngine } = this.services
    const asks = engineAsks(this.engine())
    if (!asks.length || caller === undefined) return asks.map((open) => ({ open, told: askOf(open) }))
    const key = netEngine.endpointOf(caller)
    const keyOf = ({ kind, node, identity }: DeviceAsk) => (kind === 'access' ? netEngine.endpointOf(node as NodeId) : identity)
    return key ? asks.filter((open) => keyOf(open) !== key).map((open) => ({ open, told: askOf(open) })) : []
  }

  private async step(caller: NodeId, found: NetEngineDevice, status: NetEngineStatus | undefined, step: WayStep, way: DeviceWay | undefined, ask: () => void): Promise<void> {
    const { netEngine } = this.services
    const node = found.node as NodeId
    const { name } = withRealName(found)
    switch (step) {
      case 'off':
        if (pairingsOf(this.services, node).includes(caller)) throw refused('own_ways', 'A way to the computer you are using is turned off on that computer itself.')
        return netEngine.setWay(node, way!, false, false, ask)
      case 'on':
        return netEngine.setWay(node, way!, true, false, ask)
      case 'automatic':
        return netEngine.chooseRoute(node, 'automatic')
      case 'use': {
        const key = pairWays(found, status).find((item) => item.way === way)?.key
        if (!key) throw refused('no_route', `There is no such way to ${name} to choose.`)
        return netEngine.chooseRoute(node, key)
      }
      case 'retry':
        // Going on with a pairing, its code or its SSH sign-in, or with a removal, is for whoever sits there.
        if (['pairing', 'removing'].includes(linkState(found).kind)) throw refused('not_paired', `Finish pairing with ${name} on that computer first.`)
        return netEngine.retry(node)
    }
  }

  /**
   * A digest of every fact `read` tells, but not of its times and round trips: those move all the time, and each move
   * would send the lists, and the page, to everyone who follows them.
   */
  async digest(): Promise<string> {
    const facts = JSON.stringify([await this.devices(), this.asks().map(({ told }) => told)], (key, held: unknown) => (TIMES.has(key) ? undefined : held))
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
        // On the Mousse ID, paired by hand too or not: only that computer's owner takes it off that.
        ...(device.fromAccount || device.automaticComputer || device.onAccount ? {} : { removable: true as const }),
        link: linkOf(device),
        ways: this.ways(device, status!, settled).map(({ address: _address, own: _own, key, ...way }): RemoteWay => ({ ...way, ...(key ? { pick: true as const } : {}) })),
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

const refused = (reason: string, text: string): DomainRpcError => new DomainRpcError('bad_request', text, { reason })

/** What `devices.way` asks for, checked field by field: a kind of way with a step that is about one, and nothing else. */
function parseWay({ device, do: step, way, ...rest }: Record<string, unknown>): WayChange {
  const known = WAY_STEPS.find((one) => one === step)
  if (typeof device !== 'string' || !known || Object.keys(rest).length || (namesWay(known) ? !isDeviceWay(way) : way !== undefined))
    throw refused('bad_way', 'A change of the ways names a device, what to do, and which way.')
  return { device, do: known, ...(isDeviceWay(way) ? { way } : {}) }
}

/** What `devices.update` asks for: a device and a step, with the request and the turns for a step that has them. Never a version. */
function parseUpdate({ device, do: step, job, runningTurns, ...rest }: Record<string, unknown>): UpdateChange {
  const known = UPDATE_STEPS.find((one) => one === step)
  const goesOn = known === 'install' || known === 'cancel'
  const fits = typeof job === (goesOn ? 'string' : 'undefined') && typeof runningTurns === (known === 'install' ? 'number' : 'undefined')
  if (typeof device !== 'string' || !known || !fits || Object.keys(rest).length) throw refused('bad_update', 'An update names a device and what to do.')
  return { device, do: known, job: job as string | undefined, runningTurns: runningTurns as number | undefined }
}

/**
 * The version a step puts on `device`, or undefined where the page here offers none: it is connected, it takes requests
 * now, and this computer isn't known to have less than Full there. One of the older network may be updated over SSH, so
 * that is this computer's own to start.
 */
function versionFor({ online, update, link, olderThanThis }: RemoteDevice, step: 'update' | 'back'): string | undefined {
  const level = link?.access.there && levelThere(link.access.there)
  if (!online || !update?.requests || !link || link.needsUpdate || (level && level !== 'full')) return undefined
  if (step === 'back') return update.rollback
  const version = mousseVersion()
  return olderThanThis && isReleaseVersion(version) ? version : undefined
}

const ENDED = 'That request has ended.'

/** What `devices.answer` asks for: a request, and with a yes the mode that was picked. */
function parseAnswer({ request, access, ...rest }: Record<string, unknown>): AskAnswer {
  if (typeof request !== 'string' || Object.keys(rest).length || (access !== undefined && !isGivenAccess(access)))
    throw refused('bad_answer', 'An answer names a request, and with a yes what the device may do.')
  return { request, ...(access ? { access } : {}) }
}

/** What `devices.ask` asks for: a device, and the level this computer wants there. */
function parseAsk({ device, level, ...rest }: Record<string, unknown>): AskThere {
  if (typeof device !== 'string' || Object.keys(rest).length || (level !== undefined && level !== 'read' && level !== 'full'))
    throw refused('bad_ask', 'A request names a device, and level read or full.')
  return { device, ...(level ? { level } : {}) }
}

/** The facts that move by themselves while nothing on the page changes. */
const TIMES: ReadonlySet<string> = new Set(['lastSeenAt', 'rttMs', 'ms', 'at'])

const updateOf = ({ channel, self, requests, rollback }: SelfUpdateReport): RemoteDevice['update'] => ({
  channel,
  self,
  ...(requests ? { requests } : {}),
  ...(rollback ? { rollback } : {})
})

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
  ...(row?.update ? { update: updateOf(row.update) } : {}),
  ...(row?.lastSeenAt === undefined ? {} : { lastSeenAt: row.lastSeenAt })
})

/**
 * A request as another computer hears of it, named fields only as for `linkOf`. Its id is another one once the device has
 * its yes, so a no to the question ends no invitation that was answered meanwhile.
 */
function askOf(ask: DeviceAsk): RemoteAsk {
  const { kind, name, profile, phone, platform, identity, wants, letting } = ask
  const request = createHash('sha256').update(`${ask.node}\n${ask.request}\n${!!letting}`).digest('hex').slice(0, 32)
  const shortId = ask.shortId ?? (identity && groupedId(shortDeviceId(identity)))
  return {
    kind,
    node: kind === 'access' ? ask.node : askNode(request),
    request,
    name,
    phone,
    ...(profile ? { profile } : {}),
    ...(platform ? { platform } : {}),
    ...(shortId ? { shortId } : {}),
    ...(wants ? { wants } : {}),
    ...(letting ? { letting } : {})
  }
}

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
