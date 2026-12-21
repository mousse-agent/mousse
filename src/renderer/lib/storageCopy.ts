import type { StorageCleanupRule } from '../../shared/storage'

/**
 * The words next to each cleanup rule. A rule row shows its title, one short line and its control; what it
 * deletes and never deletes is in the tooltip. Kept in one place so the page and its tests read the same text.
 */
export type StorageRuleId = 'trim' | 'subagents' | 'remove' | 'captures'

export interface StorageRuleCopy {
  title: string
  /** The one short line under the title. */
  line?: string
  /** Completes "Deletes …". */
  deletes: string
  /** Completes "Never deletes …". Worktree rules leave it out: the Worktrees group says it once. */
  never?: string
  /** One more sentence where the rule's wording could be misread. */
  note?: string
}

export const STORAGE_RULE_COPY: Record<StorageRuleId, StorageRuleCopy> = {
  trim: {
    title: 'Trim dependency folders of unused worktrees',
    line: 'The worktree stays; the next build installs them again.',
    deletes: 'node_modules, and out, dist, build or target next to their package.json or Cargo.toml, when Git ignores all of the folder and nothing is using the worktree.',
    never: 'tracked files, other ignored files, or anything through a link or on another drive.'
  },
  subagents: {
    title: 'Subagent worktrees',
    line: 'Trimmed, then saved and removed, after this long unused.',
    deletes: 'a subagent’s dependency folders once its worktree has been unused this long, then the worktree folder itself after saving its files. It comes back if the subagent is used again.'
  },
  remove: {
    title: 'Remove unused worktrees after',
    line: 'Saved first; it comes back when you use the thread.',
    deletes: 'the folder of a worktree unused this long, after saving its changes, untracked files, staged state and small ignored files in Git. It comes back, with those files, the next time you use the thread.',
    never: 'a branch, or a worktree that is in use, has a merge or rebase in progress, or holds another repository.'
  },
  captures: {
    title: 'Delete saved browser captures after',
    line: 'Only captures no conversation uses.',
    deletes: 'screenshots the browser saved in closed sessions that no conversation uses. Older capture links will no longer open.',
    never: 'a screenshot attached to a conversation, a download, or anything from a session that is still open.',
    note: 'A download saved by an older version with a .png name can look like a capture and may be deleted.'
  }
}

/** The tooltip on a rule row: everything the rule deletes and keeps. */
export function ruleTooltip(rule: StorageRuleId): string {
  const copy = STORAGE_RULE_COPY[rule]
  return [`Deletes ${copy.deletes}`, copy.never && `Never deletes ${copy.never}`, copy.note].filter(Boolean).join(' ')
}

/** The Worktrees group's one-line note: what no worktree rule ever removes. */
export const WORKTREE_GROUP_DESCRIPTION = 'A removed worktree is saved first and comes back, with its files, when you use its thread.'

/** Its tooltip: what counts as a local file, and how to remove such a worktree. */
export const WORKTREE_GROUP_TOOLTIP = 'Before a worktree is removed, its uncommitted and untracked files, its staged state and small ignored files (such as .env) are saved in Git, and dependency folders are trimmed. A worktree in use in any profile is kept, and so is one with a merge or rebase in progress, conflicts, another repository inside it, or more ignored files than can be saved. Branches are never deleted.'

export const CLEANUP_COPY = {
  idle: 'Runs the rules below now. Nothing is deleted until you confirm what would be removed.',
  noRule: 'Turn on a cleanup rule to use this.',
  trashWarning: 'Threads removed from the trash cannot be restored.',
  dispatchWarning: 'A dispatch worktree is deleted for good, with its ignored files.',
  worktreeNote: 'A removed worktree is restored the next time you use its thread.',
  onlyListed: 'Only the items listed here are removed. Anything else that becomes eligible waits for the next run.',
  expired: 'This check is out of date. Check again to see what would be removed now.'
}

/** Short names for the report and the dry run: which rule acted. */
export const STORAGE_RULE_LABELS: Record<StorageCleanupRule, string> = {
  'worktree-deleted': 'Deleted thread',
  'worktree-unused': 'Saved worktree',
  'worktree-inactive': 'Inactive worktree',
  'worktree-merged': 'Merged worktree',
  'worktree-trim': 'Dependency folders',
  'worktree-orphan': 'Unused worktree',
  'dispatch-worktree': 'Dispatch worktree',
  'browser-capture': 'Browser capture',
  trash: 'Trash'
}

/** The name of the rule in front of an item. A kept worktree is just a worktree: the rule that looked at it did not act. */
export function ruleLabel(rule: StorageCleanupRule, outcome: 'removed' | 'kept' | 'failed' | 'keep' | 'remove'): string {
  if ((rule === 'worktree-unused' || rule === 'worktree-inactive' || rule === 'worktree-merged' || rule === 'worktree-trim') && (outcome === 'kept' || outcome === 'keep')) return 'Worktree'
  return STORAGE_RULE_LABELS[rule]
}

/** Where each kind's size is cleaned up, for "selecting a kind jumps to that kind's cleanup rule". */
export const KIND_POLICY_GROUP: Record<'threads' | 'worktrees' | 'browser' | 'logs' | 'other', string | undefined> = {
  threads: undefined,
  worktrees: 'storage-worktrees',
  browser: 'storage-browser',
  logs: undefined,
  other: undefined
}

/** Shown where a thread's workspace is described when a cleanup rule removed its checkout. Empty for an unreadable time. */
export function retiredWorktreeNote(at: string): string {
  const time = Date.parse(at)
  if (!Number.isFinite(time)) return ''
  return `Worktree removed by cleanup on ${new Date(time).toLocaleDateString()}; it is restored when you use the thread`
}

/** The notice for a profile that was already in use when the recommended rules arrived. */
export const RECOMMENDED_COPY = {
  title: 'Recommended cleanup rules',
  body: 'Off for now; only worktrees of deleted threads are removed.',
  rules: {
    remove: 'Remove unused worktrees after 14 days',
    captures: 'Delete saved browser captures after 30 days'
  }
}
