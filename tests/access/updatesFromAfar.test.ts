/**
 * A computer's devices updated from another computer with Full there (`devices.update`), through both routers and over a
 * real pairing, up to the device's own keeper of update requests; only the app that would install is played here. Which
 * computer may, that it gets no version to name, that nobody updates itself that way, and what the asking one is told.
 */
import { writeFileSync } from 'node:fs'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DevicesHost } from '../../src/mms/bridge/routed/devicesHost'
import type { StatusGate } from '../../src/mms/netEngine/gatedCalls'
import { DomainRpcError } from '../../src/mms/protocol/domainRegistry'
import { remoteUpdatesFor } from '../../src/mms/updates/remoteUpdates'
import { selfUpdateReportPath } from '../../src/mms/updates/selfUpdateReport'
import type { RemoteDevicesView } from '../../src/shared/bridge/remoteDevices'
import type { NodeId } from '../../src/shared/net'
import { REMOTE_UPDATE_LIMITS, type RemoteUpdateStatus } from '../../src/shared/remoteUpdates'
import { codeOf, eventually, type Computer } from '../netEngine/checks/harness'
import { computer, device as linkOf, fabricOf, peersOf } from '../netEngine/linkStateKit'
import { give } from './modes'

const KEPT = '0.2.9'
const OLDER = '0.3.0'
/** What the computer whose page it is runs. */
const CURRENT = '0.3.1'

const fabric = fabricOf()
let mac: Computer, pc: Computer, desk: Computer
/** What `pc` and `desk` are on `mac`, and what `mac` is on each of them. */
let pcThere: NodeId, deskThere: NodeId, macHere: NodeId, macOnDesk: NodeId
const before = process.env.MOUSSE_VERSION

/** Mousse is open on `on` and takes update requests, or was closed. The kept version needs one that installs itself. */
const hubOf = (on: Computer) => remoteUpdatesFor(on.home)
const opens = (on: Computer) => {
  writeFileSync(selfUpdateReportPath(on.home), JSON.stringify({ channel: 'stable', self: true, rollback: KEPT }))
  hubOf(on).attachFallback('app')
}
/** `mac` hears what `node` runs, which is the older version. */
const heard = async (node: NodeId) => {
  process.env.MOUSSE_VERSION = OLDER
  await mac.mms.netEngine.updateThere({ node, step: 'version' })
  process.env.MOUSSE_VERSION = CURRENT
}

beforeAll(async () => {
  mac = await computer(fabric, 'updates-mac')
  pc = await computer(fabric, 'updates-pc')
  desk = await computer(fabric, 'updates-desk')
  ;({ callerOnOwner: pcThere, ownerOnCaller: macHere } = await fabric.pair(mac, pc))
  ;({ callerOnOwner: deskThere, ownerOnCaller: macOnDesk } = await fabric.pair(mac, desk))
  await fabric.connect(pc, macHere)
  await fabric.connect(mac, deskThere)
  await fabric.connect(mac, pcThere)
}, 60_000)
afterAll(async () => {
  if (before === undefined) delete process.env.MOUSSE_VERSION
  else process.env.MOUSSE_VERSION = before
  await fabric.close()
}, 60_000)
beforeEach(async () => {
  give(mac, pcThere, 'full')
  give(desk, macOnDesk, 'full')
  for (const each of [desk, pc]) opens(each)
  await eventually(() => expect(linkOf(mac, deskThere)?.access.there).toMatchObject({ kind: 'level', level: 'full' }))
  for (const node of [deskThere, pcThere]) await heard(node)
})
afterEach(() => {
  vi.restoreAllMocks()
  for (const each of [desk, pc]) {
    const job = hubOf(each).current()
    if (job) hubOf(each).cancelHere(job.id)
    hubOf(each).detach('app')
  }
})

const host = () => new DevicesHost(mac.mms)
const step = (params: Record<string, unknown>) => pc.dispatch('devices.update', { node: macHere, device: deskThere, ...params }, true) as Promise<RemoteUpdateStatus>
const statusOf = (job?: string) => pc.dispatch('devices.updateStatus', { node: macHere, device: deskThere, ...(job ? { job } : {}) }, true) as Promise<RemoteUpdateStatus>
const outcome = (work: Promise<unknown>) =>
  work.then((answer) => (answer as RemoteUpdateStatus).error ?? 'done', (error: { details?: { reason?: string } }) => error.details?.reason ?? codeOf(error))
const deviceRow = async (node: NodeId) =>
  ((await pc.dispatch('devices.read', { node: macHere }, true)) as RemoteDevicesView).devices.find(({ device }) => device === node)!
const waiting = () => hubOf(desk).current()
/** Asked for from `pc`, and downloaded on `desk`. */
const ready = async (what: 'update' | 'back' = 'update') => {
  const { job } = await step({ do: what })
  hubOf(desk).progress('app', job, { phase: 'ready' })
  expect(waiting()?.phase).toBe('ready')
  return job
}

describe('a device of another computer', () => {
  it('is updated to the version that computer runs, after the countdown on it', async () => {
    expect(await deviceRow(deskThere)).toMatchObject({ version: OLDER, olderThanThis: true, update: { requests: true, rollback: KEPT } })
    const job = await ready()
    // Asked by the computer it is a device of, for that one's version.
    expect(waiting()).toMatchObject({ version: CURRENT, from: expect.stringContaining('updates-mac') })
    expect(waiting()?.rollback).toBeUndefined()
    expect(await statusOf(job)).toMatchObject({ job, phase: 'ready', runningTurns: 0 })
    const asked = Date.now()
    expect(await step({ do: 'install', job, runningTurns: 0 })).toMatchObject({ phase: 'countdown' })
    expect(waiting()!.installAt! - asked).toBeGreaterThanOrEqual(REMOTE_UPDATE_LIMITS.countdownMs)
    expect(hubOf(desk).begin('app', job)).toMatchObject({ go: false, wait: true })
    expect(mac.mms.net.runtime().audit.has(pcThere, 'devices.update')).toBe(true)
    // Cancel there ends it, and the page hears so.
    hubOf(desk).cancelHere(job)
    expect(await statusOf(job)).toMatchObject({ phase: 'cancelled' })
  }, 60_000)

  it('goes back to the version it kept, from there and on that computer’s own page', async () => {
    const job = await ready('back')
    expect(waiting()).toMatchObject({ version: KEPT, rollback: true })
    expect(await step({ do: 'cancel', job })).toMatchObject({ phase: 'cancelled' })
    expect(waiting()).toBeNull()
    expect(await outcome(mac.dispatch('net.update.there', { node: deskThere, step: 'prepare', version: KEPT, rollback: true }, true))).toBe('done')
    expect(waiting()).toMatchObject({ version: KEPT, rollback: true })
  }, 60_000)

  it('offers no way back while its desktop app is open, which can’t put a version back', async () => {
    hubOf(desk).attach('desktop')
    await heard(deskThere)
    const own = async () => (await mac.mms.peers.nodes()).nodes.find(({ node }) => node === deskThere)?.update
    expect(await own()).toEqual({ channel: 'stable', self: true, requests: true })
    expect((await deviceRow(deskThere)).update).toEqual({ channel: 'stable', self: true, requests: true })
    expect(await outcome(step({ do: 'back' }))).toBe('no_update')
    // Closed again: the service installs, and keeps the version.
    hubOf(desk).detach('desktop')
    await heard(deskThere)
    expect((await deviceRow(deskThere)).update?.rollback).toBe(KEPT)
  }, 60_000)

  it('is never told a version from afar', async () => {
    const prepare = vi.spyOn(hubOf(desk), 'prepare')
    for (const more of [{ version: KEPT }, { version: CURRENT }, { rollback: true }, { job: 'x' }, { runningTurns: 0 }, { do: 'prepare' }, { do: 'install' }, { do: 'install', job: 'x' }])
      expect(await outcome(step({ do: 'update', ...more })), JSON.stringify(more)).not.toBe('done')
    // Past the router, the same.
    await expect(host().update(pcThere, { device: deskThere, do: 'update', version: KEPT })).rejects.toMatchObject({ details: { reason: 'bad_update' } })
    expect(prepare).not.toHaveBeenCalled()
  }, 60_000)

  it('is updated by a computer with Full alone, asked again right before each step is sent', async () => {
    const job = await ready()
    const change = vi.spyOn(DevicesHost.prototype, 'update')
    for (const level of ['read', 'off'] as const) {
      give(mac, pcThere, level)
      // What it had asked for ended with its Full (below).
      expect(await outcome(step({ do: 'update' })), level).not.toBe('done')
      expect(await outcome(statusOf()), level).not.toBe('done')
    }
    expect(change).not.toHaveBeenCalled()
    await expect(host().update(pcThere, { device: deskThere, do: 'update' })).rejects.toMatchObject({ details: { reason: 'read_only' } })
    await expect(host().update(pcThere, { device: deskThere, do: 'install', job, runningTurns: 0 })).rejects.toMatchObject({ details: { reason: 'read_only' } })
    await expect(host().updateStatus(pcThere, { device: deskThere })).rejects.toMatchObject({ details: { reason: 'read_only' } })
    await eventually(() => expect(waiting()).toBeNull())
  }, 60_000)

  it.each<[string, () => void, () => void, object]>([
    ['loses Full', () => give(mac, pcThere, 'read'), () => undefined, { details: { reason: 'read_only' } }],
    ['is being removed', () => peersOf(mac).update(pcThere, { leaving: 'asking' }), () => peersOf(mac).update(pcThere, { leaving: null }), { code: 'rate_limited' }]
  ])('gets no step from a computer that %s while the step waits for its connection', async (_how, change, undo, refusal) => {
    const hub = hubOf(desk)
    const asks = mac.mms.netEngine as unknown as { gate(): StatusGate }
    const gate = asks.gate()
    const whileItWaits = (then: () => void) =>
      vi.spyOn(asks, 'gate').mockReturnValue({ ...gate, explain: (error) => error, reach: async (node) => {
        const client = await gate.reach(node)
        then()
        return client
      } })
    const prepare = vi.spyOn(hub, 'prepare'), install = vi.spyOn(hub, 'install')
    const page = host()
    whileItWaits(change)
    await expect(page.update(pcThere, { device: deskThere, do: 'update' })).rejects.toMatchObject(refusal)
    expect(prepare).not.toHaveBeenCalled()
    undo()
    give(mac, pcThere, 'full')
    whileItWaits(() => undefined)
    const { job } = await page.update(pcThere, { device: deskThere, do: 'update' })
    hub.progress('app', job, { phase: 'ready' })
    whileItWaits(change)
    await expect(page.update(pcThere, { device: deskThere, do: 'install', job, runningTurns: 0 })).rejects.toMatchObject(refusal)
    expect(install).not.toHaveBeenCalled()
    undo()
  }, 60_000)

  it('is updated by no phone', async () => {
    const rows = mac.mms.netEngine.rows()
    vi.spyOn(mac.mms.netEngine, 'rows').mockReturnValue(rows.map((row) => (row.node === pcThere ? { ...row, kind: 'phone' } : row)))
    const change = vi.spyOn(DevicesHost.prototype, 'update')
    expect(await outcome(step({ do: 'update' }))).not.toBe('done')
    expect(change).not.toHaveBeenCalled()
    await expect(host().update(pcThere, { device: deskThere, do: 'update' })).rejects.toMatchObject({ details: { reason: 'read_only' } })
    expect(waiting()).toBeNull()
  }, 60_000)

  it('keeps its version when the computer that asked loses Full while it counts down', async () => {
    const job = await ready()
    await step({ do: 'install', job, runningTurns: 0 })
    expect(waiting()?.phase).toBe('countdown')
    give(mac, pcThere, 'read')
    await eventually(() => expect(hubOf(desk).status(job).phase).toBe('cancelled'))
  }, 60_000)

  it('drops the request when the computer that asked loses Full while it is still being asked', async () => {
    const { netEngine } = mac.mms
    const send = netEngine.updateThere.bind(netEngine)
    vi.spyOn(netEngine, 'updateThere').mockImplementationOnce(async (...asked) => {
      const answer = await send(...asked)
      give(mac, pcThere, 'read')
      return answer
    })
    const { job } = await host().update(pcThere, { device: deskThere, do: 'update' })
    await eventually(() => expect(hubOf(desk).status(job).phase).toBe('cancelled'))
  }, 60_000)

  it('says why its install failed, also after it did not know the request while it started again', async () => {
    const job = await ready()
    vi.spyOn(mac.mms.netEngine, 'updateThere').mockResolvedValueOnce({ job, phase: 'failed', error: 'unknown_job', runningTurns: 0 })
    expect(await statusOf(job)).toMatchObject({ error: 'unknown_job' })
    hubOf(desk).cancelHere(job, 'install_failed')
    expect(await statusOf(job)).toMatchObject({ phase: 'failed', error: 'install_failed' })
  }, 60_000)

  it('is installed or stopped only by the computer that asked for it', async () => {
    const job = await ready()
    give(mac, deskThere, 'full')
    const { devices } = (mac.mms.bridge as unknown as { routes: { devices: DevicesHost } }).routes
    for (const more of [{ do: 'install', runningTurns: 0 }, { do: 'cancel' }])
      expect(await devices.update(deskThere, { device: deskThere, job, ...more })).toMatchObject({ error: 'unknown_job' })
    expect(await devices.updateStatus(deskThere, { device: deskThere, job })).toMatchObject({ error: 'unknown_job' })
    // Nor one that somebody on that computer itself asked for.
    expect(await outcome(step({ do: 'cancel', job: 'another' }))).toBe('unknown_job')
    expect(waiting()?.phase).toBe('ready')
  }, 60_000)
})

describe('the computer that asks', () => {
  it('is not updated that way, by any pairing it could be', async () => {
    const prepare = vi.spyOn(hubOf(pc), 'prepare')
    expect(await deviceRow(pcThere)).toMatchObject({ caller: true, olderThanThis: true, update: { requests: true } })
    expect((await deviceRow(deskThere)).caller).toBeUndefined()
    for (const what of ['update', 'back']) expect(await outcome(step({ device: pcThere, do: what })), what).toBe('own_update')
    // The same computer paired a second time with another key, and one of the older network, whose key isn't known.
    const status = mac.mms.netEngine.status()
    vi.spyOn(mac.mms.netEngine, 'status').mockReturnValue({ ...status, computerConflicts: [{ computer: 'c', name: 'PC', holder: pcThere, refused: deskThere, at: 1 }] })
    expect(await outcome(step({ do: 'update' }))).toBe('own_update')
    vi.restoreAllMocks()
    vi.spyOn(mac.mms.netEngine, 'endpointOf').mockReturnValue(undefined)
    expect(await outcome(step({ do: 'update' }))).toBe('own_update')
    expect((await deviceRow(deskThere)).caller).toBe(true)
    expect(prepare).not.toHaveBeenCalled()
    expect(waiting()).toBeNull()
  }, 60_000)

  it('hears no words of the device, which can name a folder or an address', async () => {
    const words = '/home/somebody/mousse can’t be written, tcp://192.168.1.20:47100'
    const { job } = await step({ do: 'update' })
    hubOf(desk).progress('app', job, { phase: 'failed', error: 'install_failed', detail: words })
    const failed = await statusOf(job)
    expect(failed).toMatchObject({ phase: 'failed', error: 'install_failed' })
    expect(JSON.stringify(failed)).not.toContain('somebody')
    vi.spyOn(mac.mms.netEngine, 'updateThere').mockRejectedValue(new DomainRpcError('computer_offline', words))
    const error = await step({ do: 'update' }).catch((caught: Error) => caught)
    expect(error).toBeInstanceOf(Error)
    expect(JSON.stringify([error, (error as Error).message])).not.toMatch(/somebody|192\.168/)
    // Nor why one can't update itself.
    vi.restoreAllMocks()
    hubOf(desk).detach('app')
    writeFileSync(selfUpdateReportPath(desk.home), JSON.stringify({ channel: 'stable', self: false, reason: words }))
    await heard(deskThere)
    expect((await deviceRow(deskThere)).update).toEqual({ channel: 'stable', self: false })
  }, 60_000)
})

describe('an update that computer’s own page doesn’t offer', () => {
  it('isn’t made from afar either', async () => {
    const prepare = vi.spyOn(hubOf(desk), 'prepare')
    // It is on that version already: only going back is left.
    await mac.mms.netEngine.updateThere({ node: deskThere, step: 'version' })
    expect(await outcome(step({ do: 'update' }))).toBe('no_update')
    // Mousse was closed there.
    hubOf(desk).detach('app')
    await heard(deskThere)
    for (const what of ['update', 'back']) expect(await outcome(step({ do: what })), what).toBe('no_update')
    // It opened again: asked anew, the page says so.
    opens(desk)
    process.env.MOUSSE_VERSION = OLDER
    expect(await outcome(statusOf())).toBe('done')
    process.env.MOUSSE_VERSION = CURRENT
    expect((await deviceRow(deskThere)).update?.requests).toBe(true)
    // That computer has less than Full on it.
    give(desk, macOnDesk, 'read')
    await eventually(() => expect(linkOf(mac, deskThere)?.access.there).toMatchObject({ level: 'read' }))
    for (const what of ['update', 'back']) expect(await outcome(step({ do: what })), what).toBe('no_update')
    expect(prepare).not.toHaveBeenCalled()
  }, 60_000)

  it('of the older network, which that computer may have to make over SSH, is none', async () => {
    const { nodes } = await mac.mms.peers.nodes()
    const old = { ...nodes.find(({ node }) => node === deskThere)!, node: 'nod_0123456789abcdefghjkmnpqrs' as NodeId, source: undefined }
    vi.spyOn(mac.mms.peers, 'nodes').mockResolvedValue({ nodes: [...nodes, old] })
    expect(await deviceRow(old.node)).toMatchObject({ olderThanThis: true, update: { requests: true } })
    for (const what of ['update', 'back']) expect(await outcome(step({ device: old.node, do: what })), what).toBe('no_update')
  }, 60_000)
})
