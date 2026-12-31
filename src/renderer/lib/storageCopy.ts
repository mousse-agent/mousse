/**
 * The words next to each cleanup rule. A rule row shows its title, one short line and its control; what it
 * deletes and never deletes is in the tooltip. Kept in one place so the page and its tests read the same text.
 */
export type StorageRuleId = 'trim' | 'subagents' | 'remove' | 'lowDisk'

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
    title: 'Trim unused dependencies over',
    line: 'The worktree stays; the next build installs them again.',
    deletes: 'node_modules, build output and other folders an install or a build makes again, once those of all worktrees together take more than this: from the worktrees unused longest first, and only where Git ignores all of the folder and nothing is using the worktree.',
    never: 'tracked files, other ignored files, or anything through a link or on another drive.',
    note: 'Files they share with folders elsewhere do not count, because deleting them frees nothing.'
  },
  subagents: {
    title: 'Subagent worktrees',
    line: 'Saved and removed after this long unused.',
    deletes: 'the folder of a subagent’s worktree unused this long, after saving its files. It comes back if the subagent is used again.'
  },
  remove: {
    title: 'Remove unused worktrees after',
    line: 'Saved first; it comes back when you use the thread.',
    deletes: 'the folder of a worktree unused this long, after saving its changes, untracked files, staged state and small ignored files in Git. It comes back, with those files, the next time you use the thread.',
    never: 'a branch, or a worktree that is in use, has a merge or rebase in progress, or holds another repository.'
  },
  lowDisk: {
    title: 'When a worktree drive has less than',
    line: 'Trim the least recently used worktrees until it has more free.',
    deletes: 'the same folders as trimming, from the worktrees on that drive used longest ago, one at a time until the drive has this much free. Only worktrees unused for an hour and not in use.',
    never: 'a worktree’s own files: nothing is saved or removed early.'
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

/** The words of the Cleanup list on the Storage page. */
export const CLEANUP_COPY = {
  noRule: 'Turn on a cleanup rule to use this.',
  empty: 'No worktrees yet.',
  stillRunning: 'Cleanup is still running. The list updates when it finishes.',
  forgetTitle: 'Forget this saved work?',
  forget: 'Its saved files are deleted for good and cannot be restored. Branches and commits stay.',
  removeTitle: 'Remove this folder?'
}

/** Settings → Storage → Disk usage → Files in threads: removing those of archived threads. */
export const ARCHIVED_FILES_COPY = {
  action: 'Remove from archived threads…',
  title: 'Remove files from archived threads?',
  body: (size: string) => `${size} is deleted for good. The messages stay.`
}

/** Settings → Storage → Spare worktrees. */
export const SPARE_COPY = {
  title: 'Spare worktrees',
  switch: 'Keep a spare worktree for each project',
  line: "A new thread's worktree is ready sooner. Turning this off deletes every spare worktree.",
  tooltip: 'Only for projects that got a new worktree in the last 7 days. A spare worktree takes at most 1 GB, and all of them on one drive at most 2 GB. None is made unless 20 GB stay free, and all on a drive are deleted when it has less than 10 GB free.',
  tooLarge: 'Too large for a spare'
}

/** Settings → Storage → Extra folders to trim. */
export const EXTRA_TRIM_COPY = {
  title: 'Extra folders to trim',
  line: "Folder names trimmed in this project's worktrees, when Git ignores the whole folder.",
  placeholder: 'coverage, .cache',
  invalid: 'Enter up to 16 folder names, separated by commas, without slashes.'
}

/** Where each kind's size is cleaned up, for "selecting a kind jumps to that kind's cleanup rule". */
export const KIND_POLICY_GROUP: Record<'threads' | 'worktrees' | 'browser' | 'logs' | 'other', string | undefined> = {
  threads: undefined,
  worktrees: 'storage-worktrees',
  browser: undefined,
  logs: undefined,
  other: undefined
}

/** Shown where a thread's workspace is described when a cleanup rule removed its checkout. Empty for an unreadable time. */
export function retiredWorktreeNote(at: string): string {
  const time = Date.parse(at)
  if (!Number.isFinite(time)) return ''
  return `Worktree removed by cleanup on ${new Date(time).toLocaleDateString()}; it is restored when you use the thread`
}
