/**
 * A grant's role follows its device's level (pairing flow §8): only Full control is `owner` at the helper, so only a
 * Full control device gets this computer's device list and may remove another device here. The level stays the
 * truth: Allow and Send link make the grant at the level picked, a change of level moves the role in the same step,
 * and each start moves a role left behind (a stop between the two, or an `owner` grant an older build made).
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import { EnginePairing } from '../../src/mms/netEngine/pairing'
import { accessPreset, type AccessPresetId } from '../../src/shared/net/accessPresets'
import { Fabric, REAL_HELPER, connectedBothWays, eventually, rowFor, type Computer } from './checks/harness'

vi.hoisted(() => {
  process.env.MOUSSE_NET_ENGINE_ROLE_RETRY_MS = '400'
})

/** The role and revision of the grant `caller` holds on `host`, as `host`'s helper lists it. */
async function grantOf(host: Computer, caller: Computer): Promise<{ grant: number; role: string; revision: number }> {
  const answer = await host.engine.request('grants.list')
  const found = (answer.grants as Array<Record<string, unknown>>).find((one) => one.identity === caller.endpoint)
  if (!found) throw new Error(`${caller.name} holds no grant on ${host.name}`)
  return {
    grant: Number(found.grant),
    role: typeof found.role === 'string' ? found.role : 'owner',
    revision: typeof found.revision === 'number' ? found.revision : 1
  }
}

let made = 0

/** A new computer; on the fake network it answers on its own address. */
function computer(fabric: Fabric, name: string): Promise<Computer> {
  if (!REAL_HELPER) {
    const identity = Buffer.from(`endpoint-${name}`).toString('hex')
    fabric.network.routes.set(identity, [`tcp://192.168.64.${++made}:47100`])
    fabric.network.ports.set(identity, 47100)
  }
  return fabric.computer(name)
}

/** `host`'s window changes `node`'s level, as the level picker does. */
const setLevel = (host: Computer, node: NodeId, level: AccessPresetId) =>
  host.dispatch('bridge.policy', { node, ...accessPreset(level).fields }, true)

/** `caller` joins `host` both ways; `host`'s window says Allow at `level`. Answers `caller`'s row on `host`. */
async function pairAt(host: Computer, caller: Computer, level: AccessPresetId): Promise<NodeId> {
  const invite = await host.dispatch('netEngine.invite', { way: 'lan' }, true)
  const access = accessPreset(level).fields
  const answered = new Set<string>()
  const timer = setInterval(() => {
    for (const approval of host.mms.netEngine.status().approvals)
      if (!answered.has(approval.request)) {
        answered.add(approval.request)
        void host
          .dispatch('netEngine.approve', { request: approval.request, yes: true, access }, true)
          .catch(() => undefined)
      }
  }, 25)
  try {
    await caller.dispatch('netEngine.join', { ticket: invite.uri }, true)
  } finally {
    clearInterval(timer)
  }
  return connectedBothWays(host, caller)
}

/** Each pairing's latest recovery (run after every helper hello, not awaited by the start), to wait for. */
const recoveries = new WeakMap<EnginePairing, Promise<void>>()
const recover = EnginePairing.prototype.recover
vi.spyOn(EnginePairing.prototype, 'recover').mockImplementation(function (this: EnginePairing) {
  const run = recover.call(this)
  recoveries.set(this, run)
  return run
})

/**
 * Remove on all my hosts, with the real helper: a host sends its device list only to an owner and applies only an
 * owner's signed removal. A View and chat device gets no list; a Full control device gets one and its removal
 * applies. Each device learns its role from the host's hello after the reconnect an edit causes: narrowed, it no
 * longer lists the host; made Full control, it does.
 */
describe.runIf(REAL_HELPER)('removals follow the role', () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 60_000)

  it("a View and chat device gets no device list; a Full control device's removal applies only while it is Full", async () => {
    const host = await computer(fabric, 'rm-host')
    const admin = await computer(fabric, 'rm-admin'),
      viewer = await computer(fabric, 'rm-viewer'),
      phone = await computer(fabric, 'rm-phone')
    const adminOnHost = await pairAt(host, admin, 'full')
    await pairAt(host, viewer, 'view')
    await pairAt(host, phone, 'work')
    const hostOnAdmin = rowFor(admin, host)!.localId,
      hostOnViewer = rowFor(viewer, host)!.localId
    await fabric.connect(admin, hostOnAdmin)
    await fabric.connect(viewer, hostOnViewer)

    const planned = async (on: Computer, removed: Computer) =>
      (
        (await on.engine.request('removal.plan', { identity: removed.endpoint })).hosts as Array<Record<string, unknown>>
      ).find((one) => one.host === host.endpoint)
    // The owner's list names each device's grant.
    const listed = (removed: Computer) =>
      eventually(async () => {
        const entry = await planned(admin, removed)
        expect(typeof entry?.grant).toBe('number')
        return entry!.grant as number
      }, 30_000)
    const phoneGrant = await listed(phone),
      viewerGrant = await listed(viewer)
    expect(phoneGrant).toBe((await grantOf(host, phone)).grant)
    expect(viewerGrant).toBe((await grantOf(host, viewer)).grant)
    // The viewer is not an owner of the host: nothing to plan, and its helper signs no removal for it.
    expect(await planned(viewer, phone)).toBeUndefined()
    await expect(
      viewer.engine.request('removal.confirm', {
        identity: phone.endpoint,
        name: 'phone',
        hosts: [{ host: host.endpoint, grant: phoneGrant }]
      })
    ).rejects.toThrow()

    const confirm = async (removed: Computer, grant: number) => {
      const answer = await admin.engine.request('removal.confirm', {
        identity: removed.endpoint,
        name: removed.name,
        hosts: [{ host: host.endpoint, grant }]
      })
      return String((answer.removals as Array<{ id: string; removed: string }>).find((one) => one.removed === removed.endpoint)!.id)
    }
    const result = (id: string) =>
      eventually(async () => {
        await fabric.connect(admin, hostOnAdmin)
        const removals = await admin.engine.request('removal.list')
        const item = (removals.removals as Array<Record<string, unknown>>).find((one) => one.id === id)
        expect(item?.state).toBe('done')
        return item!.result
      }, 60_000)

    // Narrowed: after the reconnect the edit causes, the admin no longer lists the host, its own helper signs no
    // removal for it, and the phone stays.
    await setLevel(host, adminOnHost, 'view')
    await eventually(async () => {
      await fabric.connect(admin, hostOnAdmin)
      expect(await planned(admin, phone)).toBeUndefined()
    }, 30_000)
    await expect(confirm(phone, phoneGrant)).rejects.toThrow(/did not make this device an owner/)
    expect((await grantOf(host, phone)).grant).toBe(phoneGrant)

    // The viewer made Full control: after its reconnect it lists the host. (The host's first list on that
    // connection arrives before the hello that says `owner`, so the grant is named from the host's next list.)
    const viewerOnHost = rowFor(host, viewer)!.localId
    await setLevel(host, viewerOnHost, 'full')
    await eventually(async () => {
      await fabric.connect(viewer, hostOnViewer)
      expect(await planned(viewer, phone)).toBeDefined()
    }, 30_000)

    // Full control again: the edit changes the host's list, which now names the phone's grant to the viewer too.
    await setLevel(host, adminOnHost, 'full')
    await eventually(async () => {
      await fabric.connect(admin, hostOnAdmin)
      expect(await planned(admin, viewer)).toBeDefined()
    }, 30_000)
    await eventually(async () => expect((await planned(viewer, phone))?.grant).toBe(phoneGrant), 30_000)
    // Its removal of the viewer applies and the viewer's grant is gone.
    expect(await result(await confirm(viewer, viewerGrant))).toBe('applied')
    await expect(grantOf(host, viewer)).rejects.toThrow(/holds no grant/)
  }, 240_000)
})
