/**
 * A change another computer asked for (Settings → Devices of this computer, from there) is checked again at the save
 * itself, after `EngineRoles.change` waited for the helper: a caller that lost Full control, or a row the owner
 * changed meanwhile, saves nothing, and a role the change already narrowed goes back to the level that stays. The
 * helper's answer is held so the owner's change lands inside that wait.
 */
import { describe, expect, it } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import { accessPreset } from '../../src/shared/net/accessPresets'
import { EngineRoles, type EngineLevel } from '../../src/mms/netEngine/roles'

const NODE = 'nod_laptop' as NodeId
const FULL: EngineLevel = { blocked: false, ...accessPreset('full').fields }
const WORK: EngineLevel = { blocked: false, ...accessPreset('work').fields }

/** One device holding grant 7 at a helper with roles, whose `grants.list` answers only when released. */
function setup(level: EngineLevel, role: string) {
  let held: (() => void) | undefined
  const roleSets: string[] = []
  const stops: NodeId[] = []
  let current = { ...level }
  let grantRole = role
  let revision = 1
  const helper = {
    has: (feature: string) => feature === 'grant-roles',
    request: async (op: string, params?: Record<string, unknown>) => {
      if (op === 'grants.list') {
        if (!held) await new Promise<void>((resolve) => (held = resolve))
        return { grants: [{ grant: 7, role: grantRole, revision }] }
      }
      if (op === 'grant.set_role') {
        grantRole = String(params!.role)
        revision++
        roleSets.push(grantRole)
        return {}
      }
      throw new Error(`unexpected ${op}`)
    }
  }
  const roles = new EngineRoles({
    peers: { serving: () => ({ grant: '7', endpoint: 'e' }), all: () => [] } as never,
    helper: () => helper as never,
    level: () => current,
    stopServing: (node) => stops.push(node),
    changed: () => undefined
  })
  return {
    roles,
    roleSets,
    stops,
    role: () => grantRole,
    set: (next: EngineLevel) => (current = { ...next }),
    level: () => current,
    /** Resolves once the change is waiting for the helper's `grants.list`. */
    asked: async () => {
      while (!held) await new Promise((resolve) => setTimeout(resolve, 0))
    },
    /** Lets the held `grants.list` answer, and every later one at once. */
    release: () => held!()
  }
}

/** The host's check: the row it saw, as a revision of the level. */
const sameRow = (t: ReturnType<typeof setup>, seen: EngineLevel) => () => {
  if (JSON.stringify(t.level()) !== JSON.stringify(seen)) throw Object.assign(new Error('changed there'), { code: 'changed_there' })
}

describe('a change from another computer, checked at the save', () => {
  it('saves nothing when the row changed while the helper was answering, and puts a narrowed role back', async () => {
    const t = setup(FULL, 'owner')
    let saved = false
    const change = t.roles.change(NODE, WORK, () => (saved = true), sameRow(t, FULL))
    // The owner changes the same row here while the helper has not answered yet.
    await t.asked()
    t.set({ ...FULL, bots: 'off' } as EngineLevel)
    t.release()
    await expect(change).rejects.toMatchObject({ code: 'changed_there' })
    expect(saved).toBe(false)
    // The narrowing moved the role first; refused, the role follows the level that stays again.
    await t.roles.follow(NODE)
    expect(t.roleSets).toEqual(['work', 'owner'])
    expect(t.role()).toBe('owner')
  })

  it('saves nothing when the caller lost Full control during the wait of a widening', async () => {
    const t = setup(WORK, 'work')
    let saved = false
    let allowed = true
    const check = () => {
      if (!allowed) throw Object.assign(new Error('Full control needed'), { code: 'forbidden' })
    }
    const change = t.roles.change(NODE, FULL, () => (saved = true), check)
    await t.asked()
    allowed = false
    t.release()
    await expect(change).rejects.toMatchObject({ code: 'forbidden' })
    expect(saved).toBe(false)
    expect(t.roleSets).toEqual([])
  })

  it('saves a block before the helper answers anything, then narrows the role to view; its end gives the role back', async () => {
    const t = setup(FULL, 'owner')
    const block = t.roles.change(NODE, { ...FULL, blocked: true }, () => t.set({ ...FULL, blocked: true }))
    await t.asked()
    expect(t.level()).toEqual({ ...FULL, blocked: true })
    expect(t.role()).toBe('owner')
    t.release()
    await expect(block).resolves.toBe(true)
    expect(t.stops).toEqual([NODE])
    expect(t.role()).toBe('view')
    await expect(t.roles.change(NODE, FULL, () => t.set(FULL))).resolves.toBe(true)
    expect(t.role()).toBe('owner')
  })

  it("saves the caller's own cut first and moves its role only on the next turn, after its answer", async () => {
    const t = setup(FULL, 'owner')
    let saved = false
    const change = t.roles.change(NODE, WORK, () => {
      saved = true
      t.set(WORK)
    }, undefined, true)
    await t.asked()
    t.release()
    await expect(change).resolves.toBe(false)
    expect(saved).toBe(true)
    // Nothing of the device's was ended before the call that asked had its answer.
    expect(t.stops).toEqual([])
    expect(t.role()).toBe('owner')
    await new Promise((resolve) => setTimeout(resolve, 0))
    await t.roles.follow(NODE)
    expect(t.stops).toEqual([NODE])
    expect(t.role()).toBe('work')
  })
})
