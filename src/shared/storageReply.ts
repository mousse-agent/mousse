import {
  STORAGE_CACHE_GB_DEFAULT,
  STORAGE_POLICY_MAX_DAYS,
  STORAGE_LOW_DISK_GB_DEFAULT,
  STORAGE_REMOVE_DAYS_DEFAULT,
  STORAGE_SUBAGENT_DAYS_DEFAULT,
  STORAGE_USAGE_KINDS,
  STORAGE_USAGE_PARTS,
  STORAGE_WORKTREE_ACTIONS,
  STORAGE_WORKTREE_GROUPS,
  type SpareWorktrees,
  type StorageLastCheck,
  type StoragePolicy,
  type StorageUsageEntry,
  type StorageUsagePart,
  type StorageUsageSnapshot,
  type StorageWorktreeAction,
  type StorageWorktreeGroup,
  type StorageWorktreeList,
  type StorageWorktreeRow
} from './storage'

/**
 * Checks for replies the Storage page draws. A reply from another machine, an older daemon or a damaged
 * file is untrusted: each parser returns a clean copy or throws `StorageReplyError`, so nothing malformed
 * reaches the screen and a bad figure is never shown as a real one.
 */
export class StorageReplyError extends Error {
  constructor(what: string) {
    super(`Storage reply is not valid: ${what}`)
    this.name = 'StorageReplyError'
  }
}

const MAX_ROWS = 20_000
const MAX_TEXT = 2_000

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const own = (record: Record<string, unknown>, key: string): unknown => Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined

function record(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new StorageReplyError(`${what} is not an object`)
  return value
}

function count(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new StorageReplyError(`${what} is not a count`)
  return value
}

function text(value: unknown, what: string, optional = false, minLength = 0): string | undefined {
  if (value === undefined && optional) return undefined
  if (typeof value !== 'string' || value.length > MAX_TEXT || value.length < minLength) throw new StorageReplyError(`${what} is not text`)
  return value
}

function time(value: unknown, what: string): string {
  const raw = text(value, what)!
  if (!Number.isFinite(Date.parse(raw))) throw new StorageReplyError(`${what} is not a time`)
  return raw
}

function flag(value: unknown, what: string): true | undefined {
  if (value === undefined) return undefined
  if (value !== true) throw new StorageReplyError(`${what} is not a flag`)
  return true
}

function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value) || value.length > MAX_ROWS) throw new StorageReplyError(`${what} is not a list`)
  return value
}

function names(value: unknown, what: string): Record<string, string> {
  const source = record(value, what)
  const keys = Object.keys(source)
  if (keys.length > MAX_ROWS) throw new StorageReplyError(`${what} is too long`)
  // A null-prototype copy: an id such as `__proto__` stays an ordinary key.
  const copy: Record<string, string> = Object.create(null)
  for (const key of keys) copy[key] = text(own(source, key), `${what} name`)!
  return copy
}

/** The usage snapshot from `storage.usage`, local or from another machine. */
export function parseUsageSnapshot(value: unknown): StorageUsageSnapshot {
  const raw = record(value, 'usage')
  const entries: StorageUsageEntry[] = list(raw.entries, 'usage entries').map((item) => {
    const entry = record(item, 'usage entry')
    const kind = entry.kind
    if (typeof kind !== 'string' || !STORAGE_USAGE_KINDS.includes(kind as never)) throw new StorageReplyError('usage kind is unknown')
    const projectId = text(entry.projectId, 'project id', true, 1)
    const threadId = text(entry.threadId, 'thread id', true, 1)
    const estimated = flag(entry.estimated, 'estimated')
    const partial = flag(entry.partial, 'partial')
    // A part this version does not know counts under its kind, as an older version reads it.
    const part = typeof entry.part === 'string' && STORAGE_USAGE_PARTS.includes(entry.part as never) ? entry.part as StorageUsagePart : undefined
    return {
      kind: kind as StorageUsageEntry['kind'],
      ...(part ? { part } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      bytes: count(entry.bytes, 'usage bytes'),
      files: count(entry.files, 'usage files'),
      ...(estimated ? { estimated } : {}),
      ...(partial ? { partial } : {})
    }
  })
  if (typeof raw.partial !== 'boolean') throw new StorageReplyError('usage partial is not a flag')
  const condensed = flag(raw.condensed, 'condensed')
  const usageNames = record(raw.names, 'usage names')
  // Only a reply with no figures may leave out when they were measured.
  const unmeasured = raw.measuredAt === undefined && !entries.length
  return {
    ...(unmeasured ? {} : { measuredAt: time(raw.measuredAt, 'measuredAt') }),
    durationMs: count(raw.durationMs, 'durationMs'),
    partial: raw.partial,
    ...(condensed ? { condensed } : {}),
    entries,
    names: { projects: names(usageNames.projects, 'project names'), threads: names(usageNames.threads, 'thread names') }
  }
}

function worktreeRow(value: unknown): StorageWorktreeRow {
  const row = record(value, 'worktree row')
  if (typeof row.group !== 'string' || !STORAGE_WORKTREE_GROUPS.includes(row.group as StorageWorktreeGroup)) throw new StorageReplyError('worktree group is unknown')
  const actions = list(row.actions, 'worktree actions').map((action) => {
    if (typeof action !== 'string' || !STORAGE_WORKTREE_ACTIONS.includes(action as StorageWorktreeAction)) throw new StorageReplyError('worktree action is unknown')
    return action as StorageWorktreeAction
  })
  const optionalText = (key: string, minLength = 0): Record<string, string> => {
    const value = text(row[key], key, true, minLength)
    return value === undefined ? {} : { [key]: value }
  }
  const lastUsedAt = row.lastUsedAt === undefined ? undefined : time(row.lastUsedAt, 'lastUsedAt')
  return {
    id: text(row.id, 'worktree id', false, 1)!,
    group: row.group as StorageWorktreeGroup,
    label: text(row.label, 'label')!,
    ...optionalText('threadId', 1), ...optionalText('projectId', 1),
    ...(row.bytes !== undefined ? { bytes: count(row.bytes, 'worktree bytes') } : {}),
    ...(flag(row.bytesApproximate, 'bytesApproximate') ? { bytesApproximate: true as const } : {}),
    ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
    reason: text(row.reason, 'reason')!,
    ...(row.keepReady !== undefined ? { keepReady: bool(row.keepReady, 'keepReady') } : {}),
    actions,
    ...optionalText('branch'), ...optionalText('gitStatus'), ...optionalText('removeLoses'), ...optionalText('confirm', 1)
  }
}

function lastCheck(value: unknown): StorageLastCheck {
  const raw = record(value, 'last check')
  const tally = (input: unknown, what: string) => { const entry = record(input, what); return { count: count(entry.count, `${what} count`), bytes: count(entry.bytes, `${what} bytes`) } }
  return { at: time(raw.at, 'last check time'), trimmed: tally(raw.trimmed, 'trimmed'), removed: tally(raw.removed, 'removed') }
}

/** The Storage page's list of worktrees, from `storage.worktrees`, `storage.cleanup.run` and a row's action. */
export function parseWorktreeList(value: unknown): StorageWorktreeList {
  const raw = record(record(value, 'worktree list reply').list, 'worktree list')
  if (typeof raw.running !== 'boolean') throw new StorageReplyError('running is not a flag')
  return {
    rows: list(raw.rows, 'worktree rows').map(worktreeRow),
    totalBytes: count(raw.totalBytes, 'totalBytes'),
    cacheBytes: count(raw.cacheBytes, 'cacheBytes'),
    ...(raw.lastCheck !== undefined ? { lastCheck: lastCheck(raw.lastCheck) } : {}),
    running: raw.running
  }
}

function days(value: unknown, what: string): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > STORAGE_POLICY_MAX_DAYS) throw new StorageReplyError(`${what} is not a number of days`)
  return value
}

function bool(value: unknown, what: string): boolean {
  if (typeof value !== 'boolean') throw new StorageReplyError(`${what} is not a flag`)
  return value
}

/** The stored cleanup rules, as `storage.policy` and `storage.configure` return them. */
/**
 * `removeDays`, or for a policy saved before it existed, what its rules said: the days of "Remove worktrees inactive
 * for", or the default when only "Remove merged worktrees" was on, or off when neither was.
 */
function removeDaysOf(worktrees: Record<string, unknown>): number | null {
  if (worktrees.removeDays !== undefined) return days(worktrees.removeDays, 'removeDays')
  const inactive = days(worktrees.inactiveDays, 'inactiveDays')
  const merged = bool(worktrees.removeMerged, 'removeMerged')
  return inactive ?? (merged ? STORAGE_REMOVE_DAYS_DEFAULT : null)
}

export function parseStoragePolicy(value: unknown): StoragePolicy {
  const raw = record(value, 'policy')
  // A newer daemon's policy has fields this page does not know; saving it back as version 1 would drop them.
  if (raw.schemaVersion !== 1) throw new StorageReplyError('policy version is not supported')
  const worktrees = record(raw.worktrees, 'worktree rules')
  return {
    schemaVersion: 1,
    worktrees: {
      removeDays: removeDaysOf(worktrees),
      // A policy saved before a rule existed has it on at its default.
      subagentDays: worktrees.subagentDays === undefined ? STORAGE_SUBAGENT_DAYS_DEFAULT : days(worktrees.subagentDays, 'subagentDays'),
      // Trimming went by days unused (`trimDays`) before it had a limit: who turned it off still has it off.
      cacheGb: worktrees.cacheGb !== undefined ? days(worktrees.cacheGb, 'cacheGb') : worktrees.trimDays === null ? null : STORAGE_CACHE_GB_DEFAULT,
      lowDiskFreeGb: worktrees.lowDiskFreeGb === undefined ? STORAGE_LOW_DISK_GB_DEFAULT : days(worktrees.lowDiskFreeGb, 'lowDiskFreeGb')
    }
  }
}

export interface StoragePolicyReply {
  policy: StoragePolicy
}

/** The reply of `storage.spareWorktrees` and of the two changes to them. */
export function parseSpareWorktrees(value: unknown): SpareWorktrees {
  const raw = record(value, 'spare worktrees')
  if (!Array.isArray(raw.spares) || raw.spares.length > MAX_ROWS) throw new StorageReplyError('spare worktrees are not a list')
  return {
    on: bool(raw.on, 'on'),
    spares: raw.spares.map((entry) => {
      const spare = record(entry, 'spare worktree')
      return { id: text(spare.id, 'id', false, 1)!, label: text(spare.label, 'label')!, bytes: count(spare.bytes, 'bytes'), ...(spare.tooLarge === true ? { tooLarge: true as const } : {}) }
    })
  }
}

/** The reply of `storage.policy`: the stored cleanup rules. */
export function parseStoragePolicyReply(value: unknown): StoragePolicyReply {
  return { policy: parseStoragePolicy(record(value, 'storage policy').policy) }
}
