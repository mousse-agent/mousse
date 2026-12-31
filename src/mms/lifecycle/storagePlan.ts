import type { StoragePolicy } from '../../shared/storage'
import type { WorktreeRecord } from '../worktree/WorktreeList'
import type { LinkedSet, SharedSet } from './sharedCaches'

/**
 * What storage cleanup does with each worktree, decided in this one place from what the last look at it found. A
 * scheduled run, "Clean up now" and the Storage page all read these decisions, so the page never promises something the
 * cleanup does not do. Nothing here reads the disk or Git, and every worktree gets an answer with its reason.
 *
 * A decision only says what is due. Before anything is deleted, the run repeats the checks under the thread's lease.
 */

const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS
const GB = 1024 ** 3
/** Nothing used within the last hour is trimmed, however full the drive or the limit is. */
export const TRIM_MIN_UNUSED_MS = HOUR_MS
/**
 * Once over the limit, worktrees unused this long are trimmed until the rebuildable folders hold a fifth less than it, so
 * that the next build does not trim again. Fresher ones are likely to be used again and go only until the limit holds.
 */
const ROOM_FROM_UNUSED_MS = 12 * HOUR_MS
const ROOM = 0.8
/** What could not be trimmed or removed is let be for this long, and the others go meanwhile. */
export const TRY_AGAIN_MS = 6 * HOUR_MS
/** A removal on the schedule waits until a look at least this much earlier saw the same files. */
export const SETTLE_MS = HOUR_MS / 2

/** What the last look at a worktree found (`StorageCleanupService.look`), kept over restarts. */
export interface WorktreeFacts {
  lookedAt: number
  /** When its files, commits or rebuildable folders last changed; the record's own stamp comes on top ({@link lastUse}). */
  usedAt: number
  /** The files and commit it held (`WorktreeLook.content`), and when a look first saw exactly those. */
  content: string
  contentAt: number
  /** Why cleanup may not touch the folder, whatever its age: locked in Git, on a drive that is not there, … */
  kept?: string
  /** What deleting the folder frees besides `cache`, and when both were measured. */
  bytes?: number
  approximate?: true
  measuredAt?: number
  /** The folders a build or an install makes again, and what deleting them frees. */
  cache?: {
    folders: string[]
    bytes: number
    /** The folders a quick look found (`checkTrimFolders`, not `deep`): while they stay the same, `folders` stands. */
    listed?: string[]
    /** Their files with names elsewhere, and those of them only other worktrees' `cache` holds too, as the last run found (`sharedCaches`). */
    linked?: LinkedSet[]
    shared?: SharedSet[]
  }
  /** Why a save cannot hold it. Looked at once it is due to be removed. */
  cannotSave?: string
  /** The ignored folders a confirmed Remove leaves out of the save, and what that confirmation names (`removeTarget`). */
  leaveOut?: { folders: string[]; confirm: string }
  /** The last time it was due and could not be trimmed or removed. */
  refused?: { at: number; reason: string }
}

export interface PlanEntry {
  record: WorktreeRecord
  facts?: WorktreeFacts
  /** Why something uses it now. */
  busy?: string
  /** Why it is saved and removed at once whatever the settings: its thread was deleted, or its dispatch ended. */
  ended?: string
}

export interface WorktreeDecision {
  /** What the next run does with it. */
  act: 'remove' | 'trim' | 'keep'
  /** It is due to be removed, and `reason` is what keeps it. */
  held?: 'in-use' | 'cannot-save'
  reason: string
}

/** When the worktree was last used, by Mousse's own stamp or by what its content says. */
export function lastUse({ record, facts }: Pick<PlanEntry, 'record' | 'facts'>): number {
  return Math.max(Date.parse(record.lastUsedAt) || 0, facts?.usedAt ?? 0)
}

/** The days a worktree may be unused before it is saved and removed; null when it never is. */
export function removeAfterDays({ record, ended }: Pick<PlanEntry, 'record' | 'ended'>, policy: StoragePolicy): number | null {
  if (ended) return 0
  if (record.owner.kind === 'dispatch' || record.owner.kind === 'folder') return null
  return record.owner.kind === 'subagent' ? policy.worktrees.subagentDays : policy.worktrees.removeDays
}

/** Whether the worktree has been unused for as long as its rule says. */
export function dueForRemoval(entry: PlanEntry, policy: StoragePolicy, now: number): boolean {
  const after = removeAfterDays(entry, policy)
  return after !== null && !entry.record.keepReady && now - lastUse(entry) >= after * DAY_MS
}

/** Whether the worktree may be trimmed when space is wanted: it has something to trim, and nothing uses it or did in the last hour. */
export function trimmable(entry: PlanEntry, now: number): boolean {
  const { record, facts, busy, ended } = entry
  return Boolean(facts?.cache?.bytes || facts?.cache?.shared?.length) && !facts!.kept && !busy && !ended && !record.keepReady &&
    record.owner.kind !== 'dispatch' && record.owner.kind !== 'folder' && now - lastUse(entry) >= TRIM_MIN_UNUSED_MS
}

/** Whether the last try did not go, less than {@link TRY_AGAIN_MS} ago: the worktree is let be. */
export const letBe = (facts: WorktreeFacts | undefined, now: number): boolean => Boolean(facts?.refused) && now - facts!.refused!.at < TRY_AGAIN_MS

export const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`

function removal(entry: PlanEntry, policy: StoragePolicy, now: number): WorktreeDecision {
  const { record, facts, busy, ended } = entry
  const keep = (reason: string): WorktreeDecision => ({ act: 'keep', reason })
  if (record.keepReady) return keep('Kept ready: never trimmed or removed')
  if (record.owner.kind === 'dispatch' && !ended) return keep(busy ?? 'Used by a dispatch job')
  if (record.owner.kind === 'folder') return keep(busy ?? 'You brought it back; cleanup leaves it alone')
  if (!facts) return keep(busy ?? 'Not checked yet')
  const unused = now - lastUse(entry)
  if (!dueForRemoval(entry, policy, now)) {
    const after = removeAfterDays(entry, policy)
    return keep(busy ?? facts.kept ?? (after === null ? 'Not removed automatically' : `Saved and removed in ${plural(Math.ceil(after - unused / DAY_MS), 'day')} unless used`))
  }
  if (busy) return { act: 'keep', held: 'in-use', reason: busy }
  if (facts.kept) return { act: 'keep', held: 'in-use', reason: facts.kept }
  // What a save cannot hold stays, without the folders a removal would have deleted first.
  if (facts.cannotSave) return { act: trimmable(entry, now) && !letBe(facts, now) ? 'trim' : 'keep', held: 'cannot-save', reason: facts.cannotSave }
  if (facts.refused) return { act: 'remove', reason: `Not removed yet: ${facts.refused.reason}` }
  return { act: 'remove', reason: `${ended ?? `Unused for ${plural(Math.floor(unused / DAY_MS), 'day')}`}; saved and removed soon` }
}

/** What the rebuildable folders of worktrees hold together (`bytes`): each its own, and what several share, once, until the last of them goes. */
export class CacheTotal {
  bytes = 0
  private readonly holders = new Map<string, number>()

  constructor(entries: ReadonlyArray<Pick<PlanEntry, 'facts'>>) {
    for (const { facts } of entries) for (const { id } of facts?.cache?.shared ?? []) this.holders.set(id, (this.holders.get(id) ?? 0) + 1)
    const counted = new Set<string>()
    for (const { facts } of entries) {
      this.bytes += facts?.cache?.bytes ?? 0
      for (const { id, bytes } of facts?.cache?.shared ?? []) if (!counted.has(id)) { counted.add(id); this.bytes += bytes }
    }
  }

  /** What deleting the folders of this one frees now: its own, and what it is the last to hold. */
  freedBy({ facts }: Pick<PlanEntry, 'facts'>): number {
    return (facts?.cache?.shared ?? []).reduce((sum, { id, bytes }) => sum + (this.holders.get(id) === 1 ? bytes : 0), facts?.cache?.bytes ?? 0)
  }

  remove(entry: Pick<PlanEntry, 'facts'>): void {
    this.bytes -= this.freedBy(entry)
    for (const { id } of entry.facts?.cache?.shared ?? []) this.holders.set(id, this.holders.get(id)! - 1)
  }
}

/**
 * Decides every worktree of a profile (`entries`: its live and trimmed ones). Those due to be removed are taken first;
 * then, when what the others' rebuildable folders hold is over the limit, the longest unused are trimmed. In acting
 * order: the longest unused first. `trimming`: a run removed what it could, and what is still there, for whatever reason,
 * counts with its folders and may be trimmed like any other; it `began` once it trimmed one for the limit.
 */
export function planCleanup(entries: readonly PlanEntry[], policy: StoragePolicy, now: number, trimming?: { began: boolean }): Array<PlanEntry & { decision: WorktreeDecision }> {
  const plan = entries.map((entry) => ({ ...entry, decision: removal(entry, policy, now) })).sort((a, b) => lastUse(a) - lastUse(b))
  const { cacheGb } = policy.worktrees
  if (cacheGb === null) return plan
  const limit = cacheGb * GB
  const stays = ({ facts, decision }: typeof plan[number]): boolean => decision.act === 'keep' || decision.act === 'remove' && (trimming !== undefined || letBe(facts, now))
  const held = new CacheTotal(plan.filter(stays))
  if (held.bytes <= limit && !trimming?.began) return plan
  for (const entry of plan) {
    if (held.bytes <= (now - lastUse(entry) >= ROOM_FROM_UNUSED_MS ? limit * ROOM : limit)) break
    if (!stays(entry) || !trimmable(entry, now)) continue
    if (letBe(entry.facts, now)) {
      if (entry.decision.act === 'keep') entry.decision = { ...entry.decision, reason: `Not trimmed yet: ${entry.facts!.refused!.reason}` }
      continue
    }
    held.remove(entry)
    entry.decision = { act: 'trim', reason: `Trimmed next: rebuildable folders are over the ${cacheGb} GB limit` }
  }
  return plan
}
