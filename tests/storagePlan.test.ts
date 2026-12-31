import { describe, expect, it } from 'vitest'
import { CacheTotal, planCleanup, TRY_AGAIN_MS, type PlanEntry, type WorktreeFacts } from '../src/mms/lifecycle/storagePlan'
import type { WorktreeOwner, WorktreeRecord } from '../src/mms/worktree/WorktreeList'
import { STORAGE_POLICY_DEFAULTS, type StoragePolicy } from '../src/shared/storage'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const GB = 1024 ** 3
const NOW = Date.parse('2026-12-31T12:00:00.000Z')

const policy = (worktrees: Partial<StoragePolicy['worktrees']> = {}): StoragePolicy => ({ ...STORAGE_POLICY_DEFAULTS, worktrees: { ...STORAGE_POLICY_DEFAULTS.worktrees, ...worktrees } })

/** A worktree unused for `unused`, whose rebuildable folders hold `cacheGb`. */
function worktree(id: string, unused: number, cacheGb = 0, change: { owner?: Partial<WorktreeOwner>; record?: Partial<WorktreeRecord>; facts?: Partial<WorktreeFacts> | null } & Pick<PlanEntry, 'busy' | 'ended'> = {}): PlanEntry {
  const owner = { kind: 'thread', profileId: 'p', threadId: id, ...change.owner } as WorktreeOwner
  const record: WorktreeRecord = { schemaVersion: 1, id, path: `/w/${id}`, repositoryId: 'r', branch: 'b', owner, lastUsedAt: new Date(NOW - 400 * DAY).toISOString(), keepReady: false, state: { kind: 'live' }, ...change.record }
  const facts: WorktreeFacts = { lookedAt: NOW, usedAt: NOW - unused, content: 'c', contentAt: NOW - unused, bytes: GB, measuredAt: NOW, cache: { folders: cacheGb ? ['node_modules'] : [], bytes: cacheGb * GB }, ...change.facts }
  return { record, ...(change.facts === null ? {} : { facts }), ...(change.busy ? { busy: change.busy } : {}), ...(change.ended ? { ended: change.ended } : {}) }
}
const acts = (entries: PlanEntry[], rules = policy()) => Object.fromEntries(planCleanup(entries, rules, NOW).map(({ record, decision }) => [record.id, decision.act]))
const one = (entry: PlanEntry, rules = policy()) => planCleanup([entry], rules, NOW)[0]!.decision

describe('what is saved and removed', () => {
  it.each([
    ['a thread just under 14 days', worktree('a', 14 * DAY - 1), policy(), 'keep'],
    ['a thread at 14 days', worktree('a', 14 * DAY), policy(), 'remove'],
    ['a subagent just under a day', worktree('a', DAY - 1, 0, { owner: { kind: 'subagent', parentThreadId: 'p' } as never }), policy(), 'keep'],
    ['a subagent at a day', worktree('a', DAY, 0, { owner: { kind: 'subagent', parentThreadId: 'p' } as never }), policy(), 'remove'],
    ['a thread with the rule off', worktree('a', 400 * DAY), policy({ removeDays: null }), 'keep'],
    ['a thread Mousse used since the look', worktree('a', 20 * DAY, 0, { record: { lastUsedAt: new Date(NOW - DAY).toISOString() } }), policy(), 'keep'],
    ['one kept ready', worktree('a', 400 * DAY, 0, { record: { keepReady: true } }), policy(), 'keep'],
    ['one never looked at', worktree('a', 400 * DAY, 0, { facts: null }), policy(), 'keep'],
    ['a running dispatch', worktree('a', 400 * DAY, 0, { owner: { kind: 'dispatch', jobId: 'j' } as never }), policy(), 'keep'],
    ['an ended dispatch, just used and with the rules off', worktree('a', 0, 0, { ended: 'Its dispatch ended', owner: { kind: 'dispatch', jobId: 'j' } as never }), policy({ removeDays: null }), 'remove'],
    ['a folder the person brought back', worktree('a', 400 * DAY, 0, { owner: { kind: 'folder', name: 'x' } as never }), policy(), 'keep']
  ])('%s', (_name, entry, rules, act) => {
    const decision = one(entry, rules)
    expect(decision.act).toBe(act)
    expect(decision.reason).toBeTruthy()
  })

  it('says why a due one stays, and trims one a save cannot hold', () => {
    expect(one(worktree('a', 20 * DAY, 1, { busy: 'A terminal is open in this worktree' }))).toEqual({ act: 'keep', held: 'in-use', reason: 'A terminal is open in this worktree' })
    expect(one(worktree('a', 20 * DAY, 1, { facts: { kept: 'Its drive is not connected' } }))).toEqual({ act: 'keep', held: 'in-use', reason: 'Its drive is not connected' })
    expect(one(worktree('a', 20 * DAY, 1, { facts: { cannotSave: 'Has a merge in progress' } }))).toEqual({ act: 'trim', held: 'cannot-save', reason: 'Has a merge in progress' })
    expect(one(worktree('a', 20 * DAY, 0, { facts: { cannotSave: 'Has a merge in progress' } }))).toEqual({ act: 'keep', held: 'cannot-save', reason: 'Has a merge in progress' })
  })

  it('says when one goes, and why one that should have gone did not', () => {
    expect(one(worktree('a', 11.5 * DAY)).reason).toBe('Saved and removed in 3 days unless used')
    expect(one(worktree('a', 13.5 * DAY)).reason).toBe('Saved and removed in 1 day unless used')
    expect(one(worktree('a', 16 * DAY)).reason).toBe('Unused for 16 days; saved and removed soon')
    expect(one(worktree('a', 16 * DAY, 0, { facts: { refused: { at: NOW - HOUR, reason: 'Files in this worktree are in use' } } })).reason).toBe('Not removed yet: Files in this worktree are in use')
    expect(one(worktree('a', 16 * DAY, 0, { facts: null })).reason).toBe('Not checked yet')
  })
})

describe('the limit for rebuildable folders', () => {
  it('trims nothing at the limit, and over it the longest unused until a fifth is free again', () => {
    expect(acts([worktree('a', 5 * DAY, 4), worktree('b', 3 * DAY, 3), worktree('c', 2 * DAY, 3)])).toEqual({ a: 'keep', b: 'keep', c: 'keep' })
    // 11 GB: without `a` 7 GB are left, under 8.
    expect(acts([worktree('c', 2 * DAY, 4), worktree('a', 5 * DAY, 4), worktree('b', 3 * DAY, 3)])).toEqual({ a: 'trim', b: 'keep', c: 'keep' })
    // 12 GB: without `a` 9 GB are left, over 8, so `b` goes too.
    expect(acts([worktree('c', 2 * DAY, 6), worktree('a', 5 * DAY, 3), worktree('b', 3 * DAY, 3)])).toEqual({ a: 'trim', b: 'trim', c: 'keep' })
  })

  it('takes one used in the last 12 hours only until the limit holds, and never one used in the last hour', () => {
    // 12 GB: `a` leaves 9, over 8, but `b` was used 5 hours ago and the limit holds.
    expect(acts([worktree('a', 5 * DAY, 3), worktree('b', 5 * HOUR, 3), worktree('c', 2 * HOUR, 6)])).toEqual({ a: 'trim', b: 'keep', c: 'keep' })
    expect(acts([worktree('b', 5 * HOUR, 6), worktree('c', 2 * HOUR, 6)])).toEqual({ b: 'trim', c: 'keep' })
    expect(acts([worktree('b', HOUR - 1, 30), worktree('c', HOUR, 1)])).toEqual({ b: 'keep', c: 'trim' })
  })

  it('counts what cannot be trimmed, passes it over, and does not count what is removed anyway', () => {
    const held = (id: string, change: Parameters<typeof worktree>[3]) => worktree(id, 5 * DAY, 9, change)
    for (const change of [{ busy: 'x' }, { record: { keepReady: true } }, { facts: { kept: 'Locked in Git' } }]) expect(acts([held('a', change), worktree('b', 2 * DAY, 2)])).toEqual({ a: 'keep', b: 'trim' })
    expect(acts([worktree('gone', 20 * DAY, 9), worktree('b', 2 * DAY, 9)])).toEqual({ gone: 'remove', b: 'keep' })
  })

  it('takes others while one that could not be trimmed is let be, and says why it is still there', () => {
    const refused = (ago: number) => worktree('a', 5 * DAY, 6, { facts: { refused: { at: NOW - ago, reason: 'Files in node_modules are in use' } } })
    const plan = planCleanup([refused(HOUR), worktree('b', 3 * DAY, 6)], policy(), NOW)
    expect(plan.map(({ decision }) => decision)).toEqual([{ act: 'keep', reason: 'Not trimmed yet: Files in node_modules are in use' }, expect.objectContaining({ act: 'trim' })])
    expect(acts([refused(TRY_AGAIN_MS), worktree('b', 3 * DAY, 6)])).toEqual({ a: 'trim', b: 'keep' })
    // One that is due and cannot be saved waits the same.
    const cannotSave = (ago: number) => worktree('a', 20 * DAY, 6, { facts: { cannotSave: 'A merge is in progress', refused: { at: NOW - ago, reason: 'x' } } })
    expect([acts([cannotSave(HOUR)]), acts([cannotSave(TRY_AGAIN_MS)])]).toEqual([{ a: 'keep' }, { a: 'trim' }])
  })

  it('once the removals are done, counts what is still there and trims it like any other', () => {
    const due = (change: Parameters<typeof worktree>[3] = {}) => worktree('due', 20 * DAY, 6, change), refused = { facts: { refused: { at: NOW - HOUR, reason: 'x' } } }
    const after = (entry: PlanEntry) => Object.fromEntries(planCleanup([entry, worktree('b', 2 * DAY, 6)], policy(), NOW, { began: false }).map(({ record, decision }) => [record.id, decision.act]))
    expect([acts([due(), worktree('b', 2 * DAY, 6)]), after(due())]).toEqual([{ due: 'remove', b: 'keep' }, { due: 'trim', b: 'keep' }])
    // What was refused a while ago stays now too, so the page already says that `b` goes for it.
    expect([acts([due(refused), worktree('b', 2 * DAY, 6)]), after(due(refused))]).toEqual([{ due: 'remove', b: 'trim' }, { due: 'remove', b: 'trim' }])
    expect(after(due({ busy: 'x' }))).toEqual({ due: 'keep', b: 'trim' })
    // 9 GB left, under the limit: a run that trimmed for it goes on until a fifth is free.
    const left = [worktree('a', 3 * DAY, 3), worktree('b', 2 * DAY, 6)]
    expect([false, true].map((began) => planCleanup(left, policy(), NOW, { began }).map(({ decision }) => decision.act))).toEqual([['keep', 'keep'], ['trim', 'keep']])
  })

  it('counts what several share once, until the last of them goes', () => {
    const sharing = (id: string, unused: number, cacheGb: number, ...sets: string[]) => worktree(id, unused, cacheGb, { facts: { cache: { folders: ['node_modules'], bytes: cacheGb * GB, shared: sets.map((set) => ({ id: set, bytes: 7 * GB })) } } })
    // 1 + 1 + 1 + 7 GB is the limit; 1 GB more is over it, and `a` and `b` leave the 7 GB to `c`.
    expect(acts([sharing('a', 5 * DAY, 1, 's'), sharing('b', 4 * DAY, 1, 's'), sharing('c', 3 * DAY, 1, 's')])).toEqual({ a: 'keep', b: 'keep', c: 'keep' })
    expect(acts([sharing('a', 5 * DAY, 1, 's'), sharing('b', 4 * DAY, 1, 's'), sharing('c', 3 * DAY, 2, 's')])).toEqual({ a: 'trim', b: 'trim', c: 'trim' })
    expect(acts([sharing('a', 5 * DAY, 0, 's'), sharing('b', 4 * DAY, 0, 's'), sharing('c', 3 * DAY, 0, 't'), worktree('d', 2 * DAY, 1)])).toEqual({ a: 'trim', b: 'trim', c: 'keep', d: 'keep' })
    // One in use keeps what it shares, whatever goes.
    expect(acts([sharing('a', 5 * DAY, 1, 's'), { ...sharing('b', 4 * DAY, 4, 's'), busy: 'x' }, worktree('c', 3 * DAY, 1)])).toEqual({ a: 'trim', b: 'keep', c: 'trim' })
    const total = new CacheTotal([sharing('a', DAY, 1, 's'), sharing('b', DAY, 2, 's', 't')])
    expect([total.bytes, total.freedBy(sharing('a', DAY, 1, 's')), total.freedBy(sharing('b', DAY, 2, 's', 't'))].map((bytes) => bytes / GB)).toEqual([17, 1, 9])
  })

  it('does nothing when it is off, whatever they hold', () => {
    expect(acts([worktree('a', 5 * DAY, 500)], policy({ cacheGb: null }))).toEqual({ a: 'keep' })
  })
})
