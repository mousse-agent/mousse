import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STORAGE_POLICY_DEFAULTS, type StoragePolicy } from '../src/shared/storage'
import { ResourceLifecycleStore } from '../src/mms/lifecycle/ResourceLifecycleStore'
import { StoragePolicyStore } from '../src/mms/lifecycle/StoragePolicyStore'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture(onConfigured?: () => void) {
  const root = mkdtempSync(join(tmpdir(), 'mousse-storage-policy-')); roots.push(root)
  const store = new ResourceLifecycleStore({ profileId: 'test', profileHome: join(root, 'profile') })
  return { root, store, policy: new StoragePolicyStore(store, onConfigured) }
}
const valid = (worktrees: Partial<StoragePolicy['worktrees']> = {}): StoragePolicy => ({
  schemaVersion: 1,
  worktrees: { removeDays: 14, trimDays: 3, subagentDays: 1, lowDiskFreeGb: 10, ...worktrees }
})

describe('StoragePolicyStore', () => {
  it('saves a valid policy and reads it back; a profile that never saved one has the defaults', () => {
    const f = fixture()
    expect(f.policy.policy()).toEqual(STORAGE_POLICY_DEFAULTS)
    expect(f.policy.configure(valid(), true)).toEqual(valid())
    expect(JSON.parse(readFileSync(join(f.store.root, 'storage-policy.json'), 'utf8'))).toEqual(valid())
    expect(new StoragePolicyStore(f.store).policy()).toEqual(valid())
  })

  it.each([
    ['zero days', valid({ removeDays: 0 })],
    ['more than ten years', valid({ removeDays: 3651 })],
    ['a fraction', valid({ removeDays: 1.5 })],
    ['a string', valid({ removeDays: '30' as never })],
    ['zero trim days', valid({ trimDays: 0 })],
    ['subagent days as text', valid({ subagentDays: '1' as never })],
    ['a missing rule', { ...valid(), worktrees: {} } as never],
    ['an unknown schema', { ...valid(), schemaVersion: 2 } as never],
    ['nothing', undefined as never]
  ])('refuses %s', (_name, input) => {
    const f = fixture()
    expect(() => f.policy.configure(input, true)).toThrow(/Invalid storage policy/)
    expect(existsSync(join(f.store.root, 'storage-policy.json'))).toBe(false)
  })

  it('refuses a caller that is not a human-controlled settings action', () => {
    const f = fixture()
    expect(() => f.policy.configure(valid(), false)).toThrow(/human-controlled/)
    expect(existsSync(join(f.store.root, 'storage-policy.json'))).toBe(false)
  })

  it.each([
    ['inactive for 3 days', { inactiveDays: 3, removeMerged: true }, 3],
    ['only merged worktrees', { inactiveDays: null, removeMerged: true }, 14],
    ['neither rule', { inactiveDays: null, removeMerged: false }, null]
  ])('reads a policy saved before removeDays that removed %s as its removeDays', (_name, worktrees, removeDays) => {
    const f = fixture(); mkdirSync(f.store.root, { recursive: true })
    writeFileSync(join(f.store.root, 'storage-policy.json'), JSON.stringify({ schemaVersion: 1, worktrees, browser: { captureDays: null } }))
    expect(f.policy.policy().worktrees.removeDays).toBe(removeDays)
  })

  it('reads a policy saved before the trim rules existed with trimming on at its defaults, and keeps a trim rule turned off', () => {
    const f = fixture(); mkdirSync(f.store.root, { recursive: true })
    writeFileSync(join(f.store.root, 'storage-policy.json'), JSON.stringify({ schemaVersion: 1, worktrees: { inactiveDays: null, removeMerged: false }, browser: { captureDays: null } }))
    expect(f.policy.policy().worktrees).toEqual({ removeDays: null, trimDays: 3, subagentDays: 1, lowDiskFreeGb: 10 })
    expect(f.policy.configure(valid({ trimDays: null, subagentDays: 7 }), true).worktrees).toMatchObject({ trimDays: null, subagentDays: 7 })
    expect(new StoragePolicyStore(f.store).policy().worktrees).toMatchObject({ trimDays: null, subagentDays: 7 })
  })

  it('refuses an unreadable stored policy instead of guessing', () => {
    const f = fixture(); mkdirSync(f.store.root, { recursive: true })
    writeFileSync(join(f.store.root, 'storage-policy.json'), JSON.stringify({ schemaVersion: 1, worktrees: { removeDays: 'yes' } }))
    expect(() => f.policy.policy()).toThrow('Unknown storage policy')
  })

  it('changes its digest when a rule changes and not when nothing does', () => {
    const f = fixture()
    const defaults = f.policy.digest()
    f.policy.configure(valid({ removeDays: 45 }), true)
    const saved = f.policy.digest()
    expect(saved).not.toBe(defaults)
    f.policy.configure(valid({ removeDays: 45 }), true); expect(f.policy.digest()).toBe(saved)
    f.policy.configure(valid({ removeDays: 31 }), true); expect(f.policy.digest()).not.toBe(saved)
  })
})
