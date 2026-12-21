/** Storage cleanup rules (`<profile>/lifecycle/storage-policy.json`). `null` turns a rule off. */
export interface StoragePolicy {
  schemaVersion: 1
  worktrees: {
    /**
     * Days a thread's or workflow agent's worktree is unused before it is saved and removed (`worktreeSave.ts`); it comes
     * back when the thread is used.
     */
    removeDays: number | null
    /** Days a thread's worktree is unused before its dependency folders are trimmed (`dependencyTrim.ts`). */
    trimDays: number | null
    /** Days a subagent's worktree is unused before it is trimmed, and then saved and removed. */
    subagentDays: number | null
    /**
     * When a drive holding worktrees has less than this many GB free, the least recently used worktrees on it are trimmed
     * until it has more (`StorageCleanupService.lowDiskPhase`). Trimming only; nothing is saved or removed early.
     */
    lowDiskFreeGb: number | null
  }
}

export const STORAGE_POLICY_MAX_DAYS = 3650

/** What the trim rules are when a saved policy does not name them: a policy saved before they existed reads these. */
export const STORAGE_TRIM_DEFAULTS = { trimDays: 3, subagentDays: 1 } as const

/** Days before an unused worktree is saved and removed, when the policy does not say otherwise. */
export const STORAGE_REMOVE_DAYS_DEFAULT = 14

/** GB free below which a worktree drive gets its least recently used worktrees trimmed, when the policy does not say. */
export const STORAGE_LOW_DISK_GB_DEFAULT = 10

/**
 * A profile with no saved policy saves and removes worktrees unused for 14 days (they come back on use) and trims
 * dependency folders of unused worktrees. Each rule can be changed in Settings → Storage.
 */
export const STORAGE_POLICY_DEFAULTS: StoragePolicy = {
  schemaVersion: 1,
  worktrees: { removeDays: STORAGE_REMOVE_DAYS_DEFAULT, ...STORAGE_TRIM_DEFAULTS, lowDiskFreeGb: STORAGE_LOW_DISK_GB_DEFAULT }
}

/** True when a trim rule is on. */
export function storagePolicyTrims(policy: StoragePolicy): boolean {
  return policy.worktrees.trimDays !== null || policy.worktrees.subagentDays !== null
}

/** True when a rule saves and removes unused worktrees (`removeDays`, or `subagentDays` for subagents). */
export function storagePolicySavesWorktrees(policy: StoragePolicy): boolean {
  return policy.worktrees.removeDays !== null || policy.worktrees.subagentDays !== null
}

/** True when a rule that removes worktrees is on. */
export function storagePolicyRemoves(policy: StoragePolicy): boolean {
  return storagePolicySavesWorktrees(policy)
}

/** True when any cleanup rule, including trimming and the low disk rule, would act on a run. */
export function storagePolicyHasRule(policy: StoragePolicy): boolean {
  return storagePolicyRemoves(policy) || storagePolicyTrims(policy) || policy.worktrees.lowDiskFreeGb !== null
}

export type StorageCleanupRule =
  | 'worktree-deleted'
  /** An unused worktree saved (`refs/mousse/saved/<record>`) and removed; it comes back when its thread is used. */
  | 'worktree-unused'
  /**
   * Rules that are gone, named by reports written before: an inactive or merged worktree moved to the trash, and a
   * browser capture deleted.
   */
  | 'worktree-inactive'
  | 'worktree-merged'
  /** Dependency folders deleted from an unused worktree, which stays where it is. */
  | 'worktree-trim'
  | 'worktree-orphan'
  | 'dispatch-worktree'
  | 'browser-capture'
  | 'trash'

export interface StorageCleanupItem {
  rule: StorageCleanupRule
  /** What a confirmed plan names this item by (`worktree:<record>`, `worktree-trim:<record>`). */
  key?: string
  threadId?: string
  projectId?: string
  label: string
  /** Space recovered when `removed`; space the item holds otherwise. */
  bytes: number
  /** The measurement was estimated (logical size) or cut short. */
  bytesApproximate?: true
  /** The measurement was cut short and counted allocated space only, so the real figure is at least this. */
  bytesLowerBound?: true
  files?: number
  outcome: 'removed' | 'kept' | 'failed'
  reason: string
}

export interface StorageCleanupReport {
  startedAt: string
  completedAt: string
  trigger: 'schedule' | 'manual'
  bytesRecovered: number
  /** Some removed item was estimated or cut short, so `bytesRecovered` is not exact. */
  bytesApproximate: boolean
  /** `bytesRecovered` is a proven lower bound: every approximate removed item was cut short, none estimated. */
  bytesLowerBound?: boolean
  counts: { removed: number; kept: number; failed: number }
  items: StorageCleanupItem[]
  omittedCount: number
}

export const REPORT_ENTRY_LIMIT = 200

/** How long a plan can be confirmed. After that the person checks again. */
export const STORAGE_PLAN_TTL_MS = 10 * 60_000

/**
 * What the person confirmed: the time of the dry run, the policy it used, and exactly which items it
 * would remove. A run given this token removes only items that are in it and still eligible.
 */
export interface StorageCleanupPlanToken {
  issuedAt: number
  expiresAt: number
  policyDigest: string
  keys: string[]
}

/** One line of a dry run: what a run would do with an item right now, and why. Nothing has been changed. */
export interface StorageCleanupPlanItem {
  rule: StorageCleanupRule
  /** What a confirmed plan names this item by; only a removal has one. */
  key?: string
  threadId?: string
  projectId?: string
  label: string
  action: 'remove' | 'keep'
  reason: string
  /** Space a removal would free (0 for a kept item), measured the way a run measures it. */
  bytes: number
  bytesApproximate?: true
  bytesLowerBound?: true
}

// ---- Disk usage ----

/** What a measured folder holds. `other` is everything under Mousse's data that is not one of the four named kinds. */
export type StorageUsageKind = 'threads' | 'worktrees' | 'browser' | 'logs' | 'other'

export const STORAGE_USAGE_KINDS: readonly StorageUsageKind[] = ['threads', 'worktrees', 'browser', 'logs', 'other']

export const STORAGE_USAGE_KIND_LABELS: Record<StorageUsageKind, string> = {
  threads: 'Threads',
  worktrees: 'Worktrees',
  browser: 'Browser data',
  logs: 'Logs',
  other: 'Other'
}

/**
 * A named part of a kind, shown under it in the kind view: the browser's cache and its site data, and the parts of
 * Other. A reader that does not know a part counts the entry under its kind as before.
 */
export type StorageUsagePart = 'cache' | 'site-data' | 'tools' | 'bot-files' | 'run-database' | 'search-index'

export const STORAGE_USAGE_PARTS: readonly StorageUsagePart[] = ['cache', 'site-data', 'tools', 'bot-files', 'run-database', 'search-index']

export const STORAGE_USAGE_PART_LABELS: Record<StorageUsagePart, string> = {
  cache: 'Cache',
  'site-data': 'Sign-ins and site data',
  tools: "Agent tools' data",
  'bot-files': 'Files bots saved',
  'run-database': 'Run history',
  'search-index': 'Search index'
}

/**
 * Space held for one project and thread. Subagents count under their root thread. An entry with no
 * `threadId` is not attributed to a live thread (logs, trash, unclaimed worktrees); with no `projectId`
 * it is not attributed to a project. Nothing here is a path.
 */
export interface StorageUsageEntry {
  kind: StorageUsageKind
  /** Which part of its kind (`StorageUsagePart`); absent for the rest of the kind. */
  part?: StorageUsagePart
  projectId?: string
  threadId?: string
  bytes: number
  files: number
  /** The figure is not exact: logical size on Windows, or some entries could not be read. */
  estimated?: true
  /** The measurement was cut short, so the figure is a lower bound. */
  partial?: true
}

export interface StorageUsageSnapshot {
  /** The oldest measurement behind any entry (ISO time). */
  measuredAt: string
  /** How long the latest scan took. */
  durationMs: number
  /** Some entry is missing, from an older scan, or was cut short. Older and newer numbers are never presented as one fresh scan. */
  partial: boolean
  /** Per-thread detail was folded into project or kind totals to keep the answer small. */
  condensed?: true
  entries: StorageUsageEntry[]
  /** Display names for the ids used by `entries`, nothing else. */
  names: { projects: Record<string, string>; threads: Record<string, string> }
}

export interface UsageMachine { node: string; name: string }
export type MachineUsageEntry = StorageUsageEntry & { machine: UsageMachine }
export type UsageGroupBy = 'project' | 'kind' | 'thread'
export interface UsageNames { projects: Record<string, string>; threads: Record<string, string> }

export interface UsageGroup {
  /** Unique within one view; machine-qualified except in the kind view. */
  key: string
  label: string
  /** Absent in the kind view, which sums across machines. */
  machine?: UsageMachine
  id?: string
  kind?: StorageUsageKind
  bytes: number
  share: number
}

export const USAGE_THREAD_LIMIT = 10
const OTHER_ID = '\u0000other'

/**
 * Groups usage rows for the chart and table. The kind view sums across machines; the project and
 * thread views keep one row per machine, so identical ids on two machines stay separate. The thread
 * view lists the biggest ten and folds the rest, and anything not attributed, into "Other" per
 * machine. `names` maps a machine's `node` to the names its snapshot carried.
 */
export function groupUsage(rows: readonly MachineUsageEntry[], by: UsageGroupBy, names: Readonly<Record<string, UsageNames>> = {}): UsageGroup[] {
  const groups = new Map<string, UsageGroup>()
  const add = (group: Omit<UsageGroup, 'share' | 'bytes'>, bytes: number): void => {
    const existing = groups.get(group.key)
    if (existing) existing.bytes += bytes
    else groups.set(group.key, { ...group, bytes, share: 0 })
  }
  for (const row of rows) {
    if (row.bytes <= 0) continue
    const machine = row.machine
    if (by === 'kind') {
      // Logs are one of Other's parts (`usageParts`), so the chart keeps a few readable kinds.
      const kind = row.kind === 'logs' ? 'other' : row.kind
      add({ key: kind, label: STORAGE_USAGE_KIND_LABELS[kind], kind }, row.bytes)
    } else if (by === 'project') {
      const id = row.projectId
      add({ key: `${machine.node}:${id ?? OTHER_ID}`, label: id ? names[machine.node]?.projects[id] || 'Unnamed project' : 'Other', machine, ...(id ? { id } : {}) }, row.bytes)
    } else {
      const id = row.threadId
      add({ key: `${machine.node}:${id ?? OTHER_ID}`, label: id ? names[machine.node]?.threads[id] || 'Unnamed thread' : 'Other', machine, ...(id ? { id } : {}) }, row.bytes)
    }
  }
  let list = [...groups.values()]
  if (by === 'thread') {
    const named = list.filter((group) => group.id).sort((a, b) => b.bytes - a.bytes)
    const keep = new Set(named.slice(0, USAGE_THREAD_LIMIT).map((group) => group.key))
    const folded = new Map<string, UsageGroup>()
    for (const group of list) {
      if (keep.has(group.key)) continue
      const key = `${group.machine!.node}:${OTHER_ID}`
      const into = folded.get(key)
      if (into) into.bytes += group.bytes
      else folded.set(key, { key, label: 'Other', machine: group.machine, bytes: group.bytes, share: 0 })
    }
    list = [...list.filter((group) => keep.has(group.key)), ...folded.values()]
  }
  const total = list.reduce((sum, group) => sum + group.bytes, 0)
  for (const group of list) group.share = total > 0 ? group.bytes / total : 0
  const isOther = (group: UsageGroup): number => (by !== 'kind' && !group.id ? 1 : group.kind === 'other' ? 1 : 0)
  return list.sort((a, b) => isOther(a) - isOther(b) || b.bytes - a.bytes || a.label.localeCompare(b.label))
}

/** One part of a kind in the kind view, as a row under it. */
export interface UsagePartRow {
  key: string
  label: string
  part?: StorageUsagePart | 'logs'
  bytes: number
  /** Of the whole total, as the kind's own share is. */
  share: number
}

const PART_ORDER: Record<string, readonly (StorageUsagePart | 'logs')[]> = {
  browser: ['cache', 'site-data'],
  other: ['tools', 'bot-files', 'run-database', 'search-index', 'logs']
}
const REST_LABEL: Record<string, string> = { browser: 'Other browser data', other: 'Everything else' }

/**
 * The parts of a kind in the kind view, biggest first, with the rest of the kind last: the browser's cache and its
 * site data; Other's agent tools' data, files bots saved, run history, search index, logs and everything else. Empty
 * for a kind with no parts, or whose rows name none (a reply from an older version).
 */
export function usageParts(rows: readonly MachineUsageEntry[], kind: StorageUsageKind): UsagePartRow[] {
  const order = PART_ORDER[kind]
  if (!order) return []
  const total = rows.reduce((sum, row) => sum + Math.max(0, row.bytes), 0)
  const sums = new Map<string, number>()
  let named = false
  for (const row of rows) {
    if (row.bytes <= 0) continue
    const part = row.kind === 'logs' && kind === 'other' ? 'logs' : row.kind === kind ? row.part ?? 'rest' : undefined
    if (!part) continue
    if (part !== 'rest') named = true
    sums.set(part, (sums.get(part) ?? 0) + row.bytes)
  }
  if (!named) return []
  const parts: UsagePartRow[] = []
  for (const part of order) {
    const bytes = sums.get(part)
    if (bytes) parts.push({ key: `${kind}:${part}`, label: part === 'logs' ? 'Logs' : STORAGE_USAGE_PART_LABELS[part], part, bytes, share: total > 0 ? bytes / total : 0 })
  }
  parts.sort((a, b) => b.bytes - a.bytes)
  const rest = sums.get('rest')
  if (rest) parts.push({ key: `${kind}:rest`, label: REST_LABEL[kind]!, bytes: rest, share: total > 0 ? rest / total : 0 })
  return parts
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

/** One plain sentence for the last-run summary. An approximate figure says so. */
export function summarizeCleanupReport(report: StorageCleanupReport): string {
  const { removed, kept, failed } = report.counts
  if (removed + kept + failed === 0) return 'Nothing needed cleanup.'
  const counts = `Removed ${removed}, kept ${kept}, failed ${failed}.`
  if (removed === 0 || report.bytesRecovered === 0) return `${counts} No space recovered.`
  const size = formatBytes(report.bytesRecovered)
  if (report.bytesLowerBound) return `${counts} At least ${size} recovered.`
  if (report.bytesApproximate) return `${counts} About ${size} recovered.`
  return `${counts} ${size} recovered.`
}

/**
 * Settings → Storage → Worktree folder: where new worktrees go. `folder` null is Mousse's own folder (`defaultFolder`).
 * `previous` are folders chosen before that still hold worktrees, which stay where they are. `connected` is false when
 * the folder is not there, which is how a drive that is not connected looks.
 */
export interface WorktreeFolderStatus {
  folder: string | null
  defaultFolder: string
  connected: boolean
  previous: Array<{ folder: string; connected: boolean }>
}
