/**
 * The target's side of Settings → Devices from another computer, around the waits a real save has: the rules run again
 * inside the owner operation at the save (a row changed there meanwhile is `changed_there`, a caller that lost Full
 * control meanwhile is refused, and nothing is saved); only a paired computer in the target's own records is let in;
 * an engine Remove that started and stopped stays on the page, `removing`, until Remove again finishes it; and the
 * revision the lists carry moves with every fact the page shows. The ports are the owner functions, stubbed; the
 * routed path over two daemons is `remoteDevices.test.ts`.
 */
import { describe, expect, it } from 'vitest'
import type { NodeId } from '../../../../src/shared/net'
import type { BridgeNodePolicy } from '../../../../src/shared/net/local'
import { accessPreset } from '../../../../src/shared/net/accessPresets'
import { DevicesHost, type DevicesHostPorts } from '../../../../src/mms/bridge/routed/devicesHost'
import type { PeerRow } from '../../../../src/mms/bridge/peers'
import type { NetEngineDevice } from '../../../../src/shared/netEngine/local'

const CALLER = 'nod_pc' as NodeId
const LAPTOP = 'nod_laptop' as NodeId
const PHONE = 'nod_phone' as NodeId
const FULL: BridgeNodePolicy = { blocked: false, ...accessPreset('full').fields, bots: 'full' }

const peer = (node: NodeId, kind = 'computer'): PeerRow =>
  ({ node, name: node, caps: [], kind, policy: FULL, self: false, keeper: false, connection: 'connected', routeHeld: false, revoked: false, state: 'open' }) as PeerRow

function setup() {
  const policies = new Map<string, BridgeNodePolicy>([
    [CALLER, { ...FULL }],
    [LAPTOP, { ...FULL }],
    [PHONE, { ...FULL }]
  ])
  let rows = [peer(CALLER), peer(LAPTOP), peer(PHONE, 'phone')]
  let engine: NetEngineDevice[] = []
  let gate: Promise<void> | undefined
  let siblings: NodeId[] = []
  const saves: Array<{ device: NodeId; change: unknown }> = []
  const ports: DevicesHostPorts = {
    policy: { get: (node) => ({ node, ...policies.get(node)! }) as never, list: () => [] },
    workOnThreads: () => true,
    rows: async () => rows,
    engineDevices: () => engine,
    isComputer: (node) => node !== PHONE && policies.has(node),
    // As the owner operation does: wait (for the helper, for an earlier change), then the check, then the save.
    setPolicy: async (device, change, check) => {
      await gate
      check()
      saves.push({ device, change })
      policies.set(device, { ...policies.get(device)!, ...(change as object) })
    },
    letIn: async () => undefined,
    pairings: (node) => (siblings.includes(node) ? siblings : [node]),
    remove: async (device) => {
      engine = [{ node: device, name: 'Laptop', state: 'removing', online: false, direction: 'both' } as unknown as NetEngineDevice]
      rows = rows.filter((row) => row.node !== device)
      return { finished: false }
    },
    setWorkOnThreads: () => undefined,
    changed: () => undefined
  }
  let open!: () => void
  return {
    host: new DevicesHost(ports),
    policies,
    saves,
    hold: () => (gate = new Promise<void>((resolve) => (open = resolve))),
    release: () => open(),
    setRows: (next: PeerRow[]) => (rows = next),
    pairedTwice: (nodes: NodeId[]) => (siblings = nodes),
    setEngine: (next: NetEngineDevice[]) => (engine = next)
  }
}

const laptopOf = async (t: ReturnType<typeof setup>) => (await t.host.read(CALLER)).devices.find((row) => row.device === LAPTOP)!

describe('Settings → Devices from another computer, on the target', () => {
  it('refuses a row changed there while the save waited, and saves nothing', async () => {
    const t = setup()
    const row = await laptopOf(t)
    t.hold()
    const write = t.host.write(CALLER, 'devices.policy', { device: LAPTOP, change: { terminal: false }, revision: row.revision })
    // The owner's own page changes the same row during the wait.
    await new Promise((resolve) => setTimeout(resolve, 0))
    t.policies.set(LAPTOP, { ...t.policies.get(LAPTOP)!, editor: false })
    t.release()
    await expect(write).rejects.toMatchObject({ code: 'changed_there' })
    expect(t.saves).toEqual([])
    expect(t.policies.get(LAPTOP)).toMatchObject({ editor: false, terminal: true })
  })

  it('refuses a caller that lost Full control while the save waited', async () => {
    const t = setup()
    const row = await laptopOf(t)
    t.hold()
    const write = t.host.write(CALLER, 'devices.policy', { device: LAPTOP, change: { terminal: false }, revision: row.revision })
    await new Promise((resolve) => setTimeout(resolve, 0))
    t.policies.set(CALLER, { ...FULL, ...accessPreset('work').fields })
    t.release()
    await expect(write).rejects.toMatchObject({ details: { reason: 'full_control_needed' } })
    expect(t.saves).toEqual([])
  })

  it("asks before another pairing with the caller's own computer takes its Full control away", async () => {
    const t = setup()
    t.pairedTwice([CALLER, LAPTOP])
    const lower = { device: LAPTOP, change: { terminal: false }, revision: (await laptopOf(t)).revision }
    await expect(t.host.write(CALLER, 'devices.policy', lower)).rejects.toMatchObject({ code: 'needs_confirm' })
    expect(t.saves).toEqual([])
    await expect(t.host.write(CALLER, 'devices.policy', { ...lower, confirmed: true })).resolves.toMatchObject({ cut: true })
  })

  it('lets in only a paired computer of its own records: a phone gets neither the list nor a change', async () => {
    const t = setup()
    expect(t.host.level(PHONE)).toBe('none')
    expect(() => t.host.admit(PHONE)).toThrow(expect.objectContaining({ details: { reason: 'not_a_computer' } }))
    await expect(t.host.read(PHONE)).rejects.toMatchObject({ details: { reason: 'not_a_computer' } })
    const row = await laptopOf(t)
    await expect(t.host.write(PHONE, 'devices.policy', { device: LAPTOP, change: { terminal: false }, revision: row.revision })).rejects.toMatchObject({
      details: { reason: 'not_a_computer' }
    })
    expect(t.saves).toEqual([])
  })

  it('keeps a Remove that started and stopped on the page, removing, and Remove again names that row', async () => {
    const t = setup()
    const row = await laptopOf(t)
    const receipt = await t.host.write(CALLER, 'devices.remove', { device: LAPTOP, revision: row.revision })
    expect(receipt).toMatchObject({ applied: false, removing: true, device: { device: LAPTOP, removing: true } })
    const after = await laptopOf(t)
    expect(after).toMatchObject({ removing: true })
    // Another change of it waits for the removal; Remove again reaches the removal itself.
    await expect(t.host.write(CALLER, 'devices.block', { device: LAPTOP, blocked: true, revision: after.revision })).rejects.toMatchObject({
      code: 'removing'
    })
    await expect(t.host.write(CALLER, 'devices.remove', { device: LAPTOP, revision: after.revision })).resolves.toMatchObject({ removing: true })
  })

  it('moves the revision the lists carry with every fact the page shows', async () => {
    const t = setup()
    const revisions = [await t.host.digest()]
    const moved = async () => {
      revisions.push(await t.host.digest())
      expect(revisions.at(-1)).not.toBe(revisions.at(-2))
    }
    // A device of the older networking removed here (no policy change).
    t.setRows([peer(CALLER), peer(LAPTOP)])
    await moved()
    // An engine pairing's direction, then its removal.
    t.setEngine([{ node: LAPTOP, name: 'Laptop', state: 'paired', online: true, direction: 'in' } as unknown as NetEngineDevice])
    await moved()
    t.setEngine([{ node: LAPTOP, name: 'Laptop', state: 'removing', online: true, direction: 'in' } as unknown as NetEngineDevice])
    await moved()
    const laptop = await laptopOf(t)
    expect(laptop).toMatchObject({ direction: 'in', removing: true })
    expect(Object.keys(laptop)).not.toContain('route')
  })
})
