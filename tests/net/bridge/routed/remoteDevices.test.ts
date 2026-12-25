/**
 * Settings → Devices of another computer, over two real daemons linked by Bridge. The owner decides from its own row
 * for the caller: Full control changes its devices, anything else only reads them; a change that ends the caller's
 * own Full control there needs `confirmed`; a change made against an older revision is refused with the current row;
 * an agent's call is refused; the read carries nothing but what the page shows. The access switch works for each kind of
 * device: one with a pairing, one the Mousse ID links, and one the owner uses and never let in.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { accessPreset, type AccessPresetId } from '../../../../src/shared/net/accessPresets'
import { ROUTED_AGENT_KEY, ROUTED_METHODS } from '../../../../src/shared/bridge/routed'
import type { RemoteDevicesReceipt, RemoteDevicesView } from '../../../../src/shared/bridge/remoteDevices'
import type { BotsForDeviceView } from '../../../../src/shared/bots/personal/deviceAccess'
import type { NodeId } from '../../../../src/shared/net'
import { approveAll, eventually, rowFor } from '../../../netEngine/checks/harness'
import { cleanupAll, holdTurn, linked } from './routerFixture'

let t: Awaited<ReturnType<typeof linked>>
beforeAll(async () => {
  t = await linked({ startDaemons: true, features: ['account-computers', 'invite-way', 'route-readiness', 'grant-add-connected'] })
}, 120_000)
afterAll(cleanupAll)

/** What the owner lets the caller do, set on the owner as its own Devices page would. */
const level = (id: AccessPresetId) => t.policy({ ...accessPreset(id).fields })
const stored = () => t.owner.net.runtime().policy.get(t.callerNode)
const read = () => t.dispatch('devices.read', { node: t.node }) as Promise<RemoteDevicesView>
const callerRow = async () => (await read()).devices.find((row) => row.caller)!
const write = (method: string, params: Record<string, unknown>) =>
  t.dispatch(method, { node: t.node, ...params }) as Promise<RemoteDevicesReceipt>

beforeEach(async () => {
  await level('full')
  await t.workOnThreads(true)
})

describe('Settings → Devices of another computer', () => {
  it('reads its devices with the caller marked, and nothing the page does not show', async () => {
    const view = await read()
    expect(view.level).toBe('full')
    expect(view.workOnThreads.on).toBe(true)
    const row = view.devices.find((entry) => entry.caller)!
    expect(row.device).toBe(t.callerNode)
    expect(row.policy.terminal).toBe(true)
    // The two are linked over this computer's own network: that is said, and no address of either.
    expect(row).toMatchObject({ link: { state: 'connected', shortId: expect.any(String) }, ways: expect.arrayContaining([expect.objectContaining({ way: 'lan', state: 'live' })]) })
    expect(JSON.stringify(view)).not.toMatch(/tcp:|127\.0\.0\.1|192\.168|endpoint/)
    expect(Object.keys(view).sort()).toEqual(['about', 'bots', 'devices', 'level', 'now', 'v', 'workOnThreads'])
    // No device of the owner is listed by its own entry: the owner itself is not on its own page.
    expect(view.devices.some((entry) => entry.device === t.node)).toBe(false)
  }, 60_000)

  it('shows a caller below Full control read-only, and refuses its changes without touching anything', async () => {
    await level('work')
    expect((await read()).level).toBe('read')
    const before = stored()
    const row = await callerRow()
    const refused = await t.refused(write('devices.policy', { device: row.device, change: { terminal: false }, revision: row.revision }))
    expect(JSON.stringify(refused)).toContain('full_control_needed')
    const blocked = await t.refused(write('devices.workOnThreads', { enabled: false, revision: (await read()).workOnThreads.revision, confirmed: true }))
    expect(JSON.stringify(blocked)).toContain('full_control_needed')
    expect(stored()).toEqual(before)
    expect(t.owner.net.nodePolicyConfig().workOnThreads).not.toBe(false)
  }, 60_000)

  it('refuses a change that ends its own Full control unless a person confirmed it', async () => {
    const row = await callerRow()
    const cut = await t.refused(write('devices.policy', { device: row.device, change: { terminal: false }, revision: row.revision }))
    expect(cut.code).toBe('needs_confirm')
    expect(stored().terminal).toBe(true)
    const off = await t.refused(write('devices.workOnThreads', { enabled: false, revision: (await read()).workOnThreads.revision }))
    expect(off.code).toBe('needs_confirm')
    expect(t.owner.net.nodePolicyConfig().workOnThreads).not.toBe(false)

    // Confirmed, it applies, and the call that made it still gets its receipt, though it no longer has Full control there.
    const receipt = await write('devices.policy', { device: row.device, change: { terminal: false }, revision: row.revision, confirmed: true })
    expect(receipt).toMatchObject({ applied: true, cut: true, device: { device: row.device, policy: { terminal: false } } })
    expect(stored().terminal).toBe(false)
    expect((await read()).level).toBe('read')
  }, 60_000)

  it('answers a confirmed "Let my other devices work here" off with its receipt, then shares nothing', async () => {
    const revision = (await read()).workOnThreads.revision
    const receipt = await write('devices.workOnThreads', { enabled: false, revision, confirmed: true })
    expect(receipt).toMatchObject({ applied: true, cut: true, workOnThreads: { on: false } })
    expect(t.owner.net.nodePolicyConfig().workOnThreads).toBe(false)
    expect(JSON.stringify(await t.refused(read()))).toContain('forbidden')
  }, 60_000)

  it('refuses a change made against an older revision, with the row as it is now', async () => {
    await level('work')
    const row = await callerRow()
    // Changed on the owner meanwhile.
    await level('full')
    const refused = await t.refused(write('devices.policy', { device: row.device, change: { agentReach: 'all' }, revision: row.revision }))
    expect(refused.code).toBe('changed_there')
    expect(stored()).toMatchObject(accessPreset('full').fields)
    // Read again, the page shows what is stored there now.
    expect((await callerRow()).policy).toMatchObject(accessPreset('full').fields)
  }, 60_000)

  it('asks before it leaves a thread the device started here beyond its new access, and names none to the other computer', async () => {
    const thread = t.thread('Private plans')
    t.owner.threads.updateThreadMeta(thread.id, { permissionMode: 'full' })
    const turn = holdTurn(t.owner, 'Done.')
    void t.dispatch('orchestrator.send', { threadId: t.qualified(thread.id), content: 'Go.', mode: 'agent', clientRequestId: 'running-1' }).catch(() => undefined)
    const runId = await turn.entered
    const lower = { device: t.callerNode, change: accessPreset('work').fields, confirmed: true }
    const asked = await t.refused(write('devices.policy', { ...lower, revision: (await callerRow()).revision, running: 'ask' }))
    expect(asked).toMatchObject({ code: 'work_running', details: { count: 1, runs: expect.any(String) } })
    const finish = { then: 'finish', runs: (asked.details as { runs: string }).runs }
    expect(JSON.stringify(asked)).not.toContain('Private plans')
    expect(stored()).toMatchObject(accessPreset('full').fields)
    const off = { device: t.callerNode, blocked: true, confirmed: true, revision: (await callerRow()).revision }
    expect((await t.refused(write('devices.block', { ...off, running: finish }))).code).toBe('bad_request')
    expect((await t.refused(write('devices.block', { ...off, running: 'ask' }))).code).toBe('work_running')
    expect((await t.refused(write('devices.remove', { device: t.callerNode, confirmed: true, revision: off.revision, running: 'ask' }))).code).toBe('work_running')
    // An answer to a question about other threads is asked again.
    expect((await t.refused(write('devices.policy', { ...lower, revision: off.revision, running: { ...finish, runs: '' } }))).code).toBe('work_running')

    const receipt = await write('devices.policy', { ...lower, revision: (await callerRow()).revision, running: finish })
    expect(receipt).toMatchObject({ applied: true, device: { policy: { maxPermissionMode: 'accept_edits' } } })
    expect(t.owner.runEngine.getRun(runId)!.status).toBe('running')
    turn.release()
    await vi.waitFor(() => expect(t.owner.runEngine.getRun(runId)!.status).toBe('completed'), { timeout: 15_000 })
  }, 60_000)

  const listed = async (device: NodeId) => (await read()).devices.find((row) => row.device === device)!
  const saved = (device: NodeId) => t.owner.net.runtime().policy.saved(device)

  it("changes and turns off a computer the owner's Mousse ID links", async () => {
    const laptop = await t.computer('laptop')
    t.fabric.network.accountGrants.add('9401')
    t.fabric.network.computerBindings.set('9401', 'a'.repeat(64))
    t.fabric.network.grant(t.ownerComputer.endpoint, laptop.endpoint, 9401, 'work')
    t.ownerComputer.fake!.emit({ ev: 'account' })
    await eventually(() => expect(rowFor(t.ownerComputer, laptop)?.computerBinding).toBe('a'.repeat(64)))
    const device = rowFor(t.ownerComputer, laptop)!.localId
    // Linked by the account, it does nothing there until its owner lets it.
    expect(saved(device).blocked).toBe(true)

    await write('devices.block', { device, blocked: false, revision: (await listed(device)).revision })
    expect(saved(device).blocked).toBe(false)
    await write('devices.policy', { device, change: accessPreset('view').fields, revision: (await listed(device)).revision })
    expect(saved(device)).toMatchObject(accessPreset('view').fields)
    await write('devices.block', { device, blocked: true, revision: (await listed(device)).revision })
    expect(saved(device).blocked).toBe(true)
  }, 60_000)

  /** A computer the owner uses and never let in, connected. */
  async function onlyUsed(name: string) {
    const other = await t.computer(name)
    const invite = await other.dispatch('netEngine.invite', { way: 'lan' }, true)
    const stop = approveAll(other)
    const { node: device } = (await t.ownerComputer.dispatch('netEngine.join', { ticket: invite.uri, back: false }, true).finally(stop)) as { node: NodeId }
    await t.fabric.connect(t.ownerComputer, device)
    await eventually(() =>
      expect(t.owner.netEngine.status().devices.find((row) => row.node === device)?.access.here).toEqual({ level: 'none', change: 'now' })
    )
    return { other, device, holds: () => t.fabric.network.holds(t.ownerComputer.endpoint, other.endpoint) }
  }
  const work = accessPreset('work').fields

  it('lets in a device the owner only used, at the access named, and records who did', async () => {
    const { device, holds } = await onlyUsed('studio')
    const row = await listed(device)
    expect(row.link?.direction).toBe('out')
    expect(holds()).toBe(false)

    await level('work')
    expect(JSON.stringify(await t.refused(write('devices.let', { device, access: work, revision: row.revision })))).toContain('full_control_needed')
    expect(holds()).toBe(false)

    await level('full')
    const receipt = await write('devices.let', { device, access: accessPreset('view').fields, revision: row.revision })
    expect(receipt).toMatchObject({ applied: true, device: { device, link: { access: { here: { level: 'view' } } }, policy: accessPreset('view').fields } })
    expect(holds()).toBe(true)
    expect(saved(device)).toMatchObject({ ...accessPreset('view').fields, blocked: false })
    expect(t.owner.net.runtime().audit.has(t.callerNode, 'devices.let')).toBe(true)

    // It lets in and does nothing else: the access of one already in, the caller's own too, is not its to set.
    for (const each of [await listed(device), await callerRow()])
      expect((await t.refused(write('devices.let', { device: each.device, access: work, revision: each.revision }))).code).toBe('changed_there')
    expect(saved(device)).toMatchObject(accessPreset('view').fields)
    expect(stored()).toMatchObject(accessPreset('full').fields)
  }, 60_000)

  it("gives a device the owner's bots, of the ones the caller reaches there, and never tells of another", async () => {
    const bots = t.owner.personalBots!
    vi.spyOn(bots, 'enqueueChat').mockResolvedValue(undefined as never)
    const make = async (name: string, nodes: NodeId[]) =>
      (await bots.service.create({ look: { colour: 'teal', accessory: 'cap' }, name, description: name, clientRequestId: `devices-${name}`, access: { mode: 'chosen', nodes } })).bot.id
    const { device } = await onlyUsed('desk')
    await write('devices.let', { device, access: work, revision: (await listed(device)).revision })
    const shared = await make('Shared', [t.callerNode])
    const kept = await make('Kept', [device])

    const view = await read()
    expect(view.bots).toEqual([{ botId: shared, name: 'Shared', look: expect.objectContaining({ colour: 'teal' }) }])
    expect(JSON.stringify(view)).not.toContain(kept)
    const { bots: given } = await listed(device)
    expect(given!.on).toEqual([])

    const receipt = await write('devices.bots', { device, botIds: [shared], revision: given!.revision })
    expect(receipt).toMatchObject({ applied: true, device: { device, bots: { on: [shared] } } })
    const here = (await t.ownerComputer.dispatch('bots.forDevice.get', { node: device }, true)) as BotsForDeviceView
    expect(here.bots.filter((bot) => bot.on).map((bot) => bot.botId).sort()).toEqual([shared, kept].sort())
    expect(t.owner.net.runtime().audit.has(t.callerNode, 'devices.bots')).toBe(true)
    expect((await t.refused(write('devices.bots', { device, botIds: [shared, kept], revision: receipt.device!.bots!.revision }))).code).toBe('bot_not_found')

    // All off is every bot there, also the one the caller is never told of.
    const none = await write('devices.bots', { device, botIds: [], revision: receipt.device!.bots!.revision })
    expect(none).toMatchObject({ applied: true, device: { bots: { on: [] } } })
    const after = (await t.ownerComputer.dispatch('bots.forDevice.get', { node: device }, true)) as BotsForDeviceView
    expect(after.bots.filter((bot) => bot.on)).toEqual([])

    // Below Full control the gate refuses it, before the page's own rules are asked.
    await level('work')
    const reached = vi.spyOn(t.insideOwner.routes.devices, 'write')
    const { access } = t.owner.net.runtime()
    const gate = vi.spyOn(access, 'gate')
    expect(JSON.stringify(await t.refused(write('devices.bots', { device, botIds: [], revision: receipt.device!.bots!.revision })))).toContain('full_control_needed')
    expect(gate).toHaveBeenCalledWith(t.callerNode, 'routed.devices.bots', 'engine')
    expect(reached).not.toHaveBeenCalled()
    vi.restoreAllMocks()
  }, 60_000)

  it('lets nothing in for a caller that lost Full control while the owner was letting that device in itself', async () => {
    const { device, holds } = await onlyUsed('server')
    const { revision } = await listed(device)
    const asked = Promise.withResolvers<void>()
    const failing = Promise.withResolvers<void>()
    const helper = t.ownerComputer.engine
    const request = helper.request.bind(helper)
    const grants = vi.spyOn(helper, 'request').mockImplementation(async (op, ...rest) => {
      if (op !== 'grant.add_connected') return request(op, ...rest)
      asked.resolve()
      await failing.promise
      throw new Error('the helper went')
    })
    const lets = vi.spyOn(t.owner.netEngine.access(), 'let')
    const here = t.ownerComputer.dispatch('netEngine.access.let', { node: device, access: work }, true).catch(() => 'failed')
    await asked.promise
    // Asked at the owner itself: the caller's own daemon only says "may have happened" once it loses its access.
    const from = t.refused(t.insideOwner.routes.devices.write(t.callerNode, 'devices.let', { device, access: work, revision }))
    // It passed every check on its way and waits for the owner's own press; then the caller loses Full control.
    await eventually(() => expect(lets).toHaveBeenCalledTimes(2))
    await level('work')
    failing.resolve()
    expect(await here).toBe('failed')
    expect(JSON.stringify(await from)).toContain('full_control_needed')
    expect(grants.mock.calls.filter(([op]) => op === 'grant.add_connected')).toHaveLength(1)
    vi.restoreAllMocks()
    expect(holds()).toBe(false)
  }, 60_000)

  it("refuses an agent's call: the rows take no agent mark", () => {
    const method = t.insideOwner.routes.methodFor('devices.policy', ROUTED_METHODS['devices.policy']!)
    expect(() =>
      method.validate!({
        device: t.callerNode,
        change: { terminal: false },
        revision: 'x',
        [ROUTED_AGENT_KEY]: { thread: 't', run: 'r', title: 'Agent', hops: 1, mode: 'full', webhookRooted: false }
      })
    ).toThrow(/does not take agent/)
  })
})
