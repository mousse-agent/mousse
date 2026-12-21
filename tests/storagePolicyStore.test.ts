import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STORAGE_POLICY_DEFAULTS, STORAGE_POLICY_EXISTING_INSTALL, type StoragePolicy } from '../src/shared/storage'
import { ResourceLifecycleStore } from '../src/mms/lifecycle/ResourceLifecycleStore'
import { StoragePolicyStore } from '../src/mms/lifecycle/StoragePolicyStore'
import { StorageSweepClock, STORAGE_CLOCK_BACKWARD_TOLERANCE_MS } from '../src/mms/lifecycle/sweepClock'
import { ResourcePurgeService } from '../src/mms/lifecycle/ResourcePurgeService'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture(onConfigured?: () => void) {
  const root = mkdtempSync(join(tmpdir(), 'mousse-storage-policy-')); roots.push(root)
  const store = new ResourceLifecycleStore({ profileId: 'test', profileHome: join(root, 'profile') })
  const clockState = { now: 1_700_000_000_000 }
  const clock = new StorageSweepClock(store.root, () => clockState.now); clock.start()
  return { root, store, clock, clockState, policy: new StoragePolicyStore(store, clock, onConfigured) }
}
const valid = (worktrees: Partial<StoragePolicy['worktrees']> = {}, captureDays: number | null = 30): StoragePolicy => ({
  schemaVersion: 1,
  worktrees: { removeDays: 14, trimDays: 3, subagentDays: 1, ...worktrees },
  browser: { captureDays }
})

describe('StoragePolicyStore', () => {
  it('saves a valid policy next to the trash policy and reads it back', () => {
    const f = fixture()
    expect(f.policy.configure(valid(), true)).toEqual(valid())
    expect(JSON.parse(readFileSync(join(f.store.root, 'storage-policy.json'), 'utf8'))).toEqual(valid())
    expect(new StoragePolicyStore(f.store, f.clock).policy()).toEqual(valid())
  })

  it.each([
    ['zero days', valid({ removeDays: 0 })],
    ['more than ten years', valid({ removeDays: 3651 })],
    ['a fraction', valid({ removeDays: 1.5 })],
    ['a string', valid({ removeDays: '30' as never })],
    ['negative capture days', valid({}, -1)],
    ['zero trim days', valid({ trimDays: 0 })],
    ['subagent days as text', valid({ subagentDays: '1' as never })],
    ['capture days over the bound', valid({}, 4000)],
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
    expect(f.policy.policy().worktrees).toEqual({ removeDays: null, trimDays: 3, subagentDays: 1 })
    expect(f.policy.configure(valid({ trimDays: null, subagentDays: 7 }), true).worktrees).toMatchObject({ trimDays: null, subagentDays: 7 })
    expect(new StoragePolicyStore(f.store, f.clock).policy().worktrees).toMatchObject({ trimDays: null, subagentDays: 7 })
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

  it('saving resets the storage clock and leaves the trash clock suspended', () => {
    const f = fixture()
    f.clockState.now -= STORAGE_CLOCK_BACKWARD_TOLERANCE_MS + 1; expect(f.clock.check().suspended).toBe(true)
    expect(existsSync(join(f.store.root, 'storage-clock.json'))).toBe(true)
    writeFileSync(join(f.store.root, 'trash-clock.json'), JSON.stringify({ highWater: 1, suspended: true }))
    f.policy.configure(valid(), true)
    expect(existsSync(join(f.store.root, 'storage-clock.json'))).toBe(false)
    expect(JSON.parse(readFileSync(join(f.store.root, 'trash-clock.json'), 'utf8'))).toEqual({ highWater: 1, suspended: true })
    expect(f.clock.check()).toMatchObject({ suspended: false })
    const purge = new ResourcePurgeService(f.store, { assertIdle() {}, projectPurged() {} })
    expect(purge.sweepStatus().suspended).toBe(true)
  })

  it('the trash row\'s own save resets the trash clock and does not touch the storage clock', () => {
    const f = fixture(); mkdirSync(f.store.root, { recursive: true })
    f.clockState.now -= HOUR_MS; expect(f.clock.check().suspended).toBe(true)
    writeFileSync(join(f.store.root, 'trash-clock.json'), JSON.stringify({ highWater: 1, suspended: true }))
    const purge = new ResourcePurgeService(f.store, { assertIdle() {}, projectPurged() {} })
    purge.configure({ schemaVersion: 1, graceDays: 30, automaticPurge: true }, true)
    expect(purge.sweepStatus().suspended).toBe(false)
    expect(existsSync(join(f.store.root, 'storage-clock.json'))).toBe(true)
  })
})

describe('StorageSweepClock', () => {
  it('peek answers like check without persisting a suspension or moving the sample', () => {
    const f = fixture()
    f.clockState.now -= HOUR_MS
    expect(f.clock.peek()).toMatchObject({ suspended: true })
    expect(existsSync(join(f.store.root, 'storage-clock.json'))).toBe(false)
    expect(f.clock.suspended()).toBe(false)
    expect(f.clock.check().suspended).toBe(true) // the real check still finds the jump
    expect(f.clock.peek()).toMatchObject({ suspended: true })
    f.clockState.now += 30 * HOUR_MS; f.clock.resume(); f.clockState.now += 2 * HOUR_MS
    expect(f.clock.peek()).toEqual({ suspended: false, forwardJumpMs: 2 * HOUR_MS })
  })

  it('treats a process that starts days later as normal and keeps a persisted suspension across a restart', () => {
    const f = fixture()
    f.clockState.now += 3 * 24 * HOUR_MS
    const restarted = new StorageSweepClock(f.store.root, () => f.clockState.now); restarted.start()
    expect(restarted.check()).toMatchObject({ suspended: false, forwardJumpMs: 0 })
    f.clockState.now -= HOUR_MS; expect(restarted.check().suspended).toBe(true)
    const again = new StorageSweepClock(f.store.root, () => f.clockState.now); again.start()
    expect(again.check().suspended).toBe(true)
  })
})

const HOUR_MS = 3_600_000

describe('first start after the recommended rules arrive', () => {
  it('gives a profile that was in use what it had before, saved, with a review pending', () => {
    const f = fixture()
    expect(f.policy.initialize(() => true)).toBe('existing')
    expect(f.policy.policy()).toEqual(STORAGE_POLICY_EXISTING_INSTALL)
    expect(JSON.parse(readFileSync(join(f.store.root, 'storage-policy.json'), 'utf8'))).toEqual(STORAGE_POLICY_EXISTING_INSTALL)
    // Trimming and removing unused worktrees are on: a removed worktree is saved and comes back on use. Captures wait.
    expect(STORAGE_POLICY_EXISTING_INSTALL.worktrees).toEqual({ removeDays: 14, trimDays: 3, subagentDays: 1 })
    expect(STORAGE_POLICY_EXISTING_INSTALL.browser.captureDays).toBeNull()
    expect(f.policy.reviewPending()).toBe(true)
  })

  it('is decided once: a later thread, a second call and a restart change nothing', () => {
    const f = fixture()
    let used = false
    expect(f.policy.initialize(() => used)).toBe('new'); used = true
    expect(f.policy.initialize(() => used)).toBe('present')
    expect(new StoragePolicyStore(f.store, f.clock).policy()).toEqual(STORAGE_POLICY_DEFAULTS)
    const existing = fixture(); existing.policy.initialize(() => true)
    expect(existing.policy.initialize(() => false)).toBe('present')
    expect(existing.policy.policy()).toEqual(STORAGE_POLICY_EXISTING_INSTALL)
  })

  it('never replaces a policy that was already saved', () => {
    const f = fixture(); f.policy.configure(valid({ removeDays: 45 }), true)
    expect(f.policy.initialize(() => true)).toBe('present')
    expect(f.policy.policy()).toEqual(valid({ removeDays: 45 })); expect(f.policy.reviewPending()).toBe(false)
  })

  it('ends the review when the person saves a policy or dismisses the notice, and only a person can dismiss', () => {
    const saved = fixture(); saved.policy.initialize(() => true)
    saved.policy.configure(valid(), true); expect(saved.policy.reviewPending()).toBe(false)
    const dismissed = fixture(); dismissed.policy.initialize(() => true)
    expect(() => dismissed.policy.dismissReview(false)).toThrow(); expect(dismissed.policy.reviewPending()).toBe(true)
    dismissed.policy.dismissReview(true); expect(dismissed.policy.reviewPending()).toBe(false)
    expect(dismissed.policy.policy()).toEqual(STORAGE_POLICY_EXISTING_INSTALL)
  })

  it('dismissing the notice does not lift a clock pause, which only saving a policy does', () => {
    const f = fixture(); f.policy.initialize(() => true)
    f.clockState.now -= 600_000; f.clock.check()
    expect(f.clock.suspended()).toBe(true)
    f.policy.dismissReview(true); expect(f.clock.suspended()).toBe(true)
    f.policy.configure(valid(), true); expect(f.clock.suspended()).toBe(false)
  })
})
