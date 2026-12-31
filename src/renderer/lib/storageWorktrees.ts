import { STORAGE_WORKTREE_GROUPS, formatBytes, type StorageLastCheck, type StorageWorktreeGroup, type StorageWorktreeList, type StorageWorktreeRow } from '../../shared/storage'
import { formatAgo } from './formatAgo'

/** The heading of each state on the Storage page's worktree list. */
export const WORKTREE_GROUP_TITLES: Record<StorageWorktreeGroup, string> = {
  live: 'In use or recent',
  due: 'Due for cleanup',
  trimmed: 'Trimmed',
  saved: 'Saved',
  lost: 'Lost',
  'cannot-save': "Can't save",
  unclaimed: 'Not made by Mousse'
}

export interface WorktreeGroupView {
  group: StorageWorktreeGroup
  title: string
  rows: StorageWorktreeRow[]
}

const lastUsed = (row: StorageWorktreeRow): number => (row.lastUsedAt ? Date.parse(row.lastUsedAt) : 0) || 0

/**
 * The list in its states' order, empty states left out. Rows holding space come largest first; saved and lost rows,
 * which hold none, most recently used first.
 */
export function groupWorktreeRows(rows: readonly StorageWorktreeRow[]): WorktreeGroupView[] {
  return STORAGE_WORKTREE_GROUPS.flatMap((group) => {
    const members = rows.filter((row) => row.group === group)
      .sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0) || lastUsed(b) - lastUsed(a) || a.label.localeCompare(b.label))
    return members.length ? [{ group, title: WORKTREE_GROUP_TITLES[group], rows: members }] : []
  })
}

/** "1.2 GB", or "about 1.2 GB" when part of it was estimated; empty when not measured. */
export function rowSize(row: Pick<StorageWorktreeRow, 'bytes' | 'bytesApproximate'>): string {
  if (row.bytes === undefined) return ''
  return row.bytesApproximate ? `about ${formatBytes(row.bytes)}` : formatBytes(row.bytes)
}

/**
 * The row's one line under its name: why it is in its state, its size and when it was last used. A folder Mousse did
 * not make says what it is, its branch and Git status, and when it last changed.
 */
export function rowDetail(row: StorageWorktreeRow, now: number): string {
  const when = row.lastUsedAt ? formatAgo(Date.parse(row.lastUsedAt), now) : ''
  if (row.group === 'unclaimed') {
    return [row.branch ? `${row.reason} on ${row.branch}` : row.reason, row.gitStatus, rowSize(row), when && `changed ${when}`].filter(Boolean).join(' · ')
  }
  return [row.reason, rowSize(row), when && `used ${when}`].filter(Boolean).join(' · ')
}

/** What deleting the folders would free: what is left of saved and lost worktrees is in Git, not in a folder. */
export function totalLine(list: Pick<StorageWorktreeList, 'rows' | 'totalBytes' | 'cacheBytes'>): string {
  const onDisk = list.rows.filter((row) => row.group !== 'saved' && row.group !== 'lost')
  const folders = `${onDisk.length} ${onDisk.length === 1 ? 'folder' : 'folders'}`
  const unmeasured = onDisk.filter((row) => row.bytes === undefined).length
  if (unmeasured && unmeasured === onDisk.length) return `${folders}, not measured yet.`
  return `${unmeasured ? 'At least ' : ''}${formatBytes(list.totalBytes)} in ${folders}, ${formatBytes(list.cacheBytes)} of it dependencies and builds.`
}

/** "Checked 21 Dec, 10:02. Last 30 days: trimmed 2 (310 MB), removed 1 (1.2 GB)." */
export function lastCheckLine(check: StorageLastCheck | undefined): string {
  if (!check) return 'Cleanup has not run yet.'
  const at = new Date(check.at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  const part = (count: number, bytes: number) => count ? `${count} (${formatBytes(bytes)})` : '0'
  return `Checked ${at}. Last 30 days: trimmed ${part(check.trimmed.count, check.trimmed.bytes)}, removed ${part(check.removed.count, check.removed.bytes)}.`
}
