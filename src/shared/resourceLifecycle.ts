/** Versioned lifecycle authority. Paths and inventories are never caller-issued capabilities. */
export const RESOURCE_LIFECYCLE_VERSION = 1 as const

/** A delete the app stopped waiting for: the service may still finish it. */
export const DELETE_TOO_LONG = 'The delete did not finish in time. It may still finish; if the thread is still in Archived, delete it again.'
export const RETENTION_CLAIM_KINDS = [
  'current-result', 'undo', 'redo', 'recall', 'conversation-attachment',
  'pending-integration', 'conflict', 'recovery', 'trash-restore', 'user-pin'
] as const
export type RetentionClaimKind = typeof RETENTION_CLAIM_KINDS[number]
export type LifecycleState = 'active' | 'draining' | 'trash-moving' | 'trashed' | 'restore-moving' | 'blocked' | 'purge-started' | 'purged'
export type LifecycleOperationKind = 'trash' | 'restore'
export type LifecycleOperationPhase = 'fenced' | 'drained' | 'move-prepared' | 'moved' | 'indexed' | 'completed' | 'rejected' | 'purge-started'
export interface LifecycleOperationResult {
  operationId: string
  kind: LifecycleOperationKind
  generation: number
  location: string
  state: 'active' | 'trashed'
  completedAt: string
}

export interface ResourceSource {
  /** Source record, not a cached inventory, authorizes this association. */
  id: string
  path: string
  digest: string
  status: 'verified' | 'unknown'
  reason?: string
}
export interface RetentionClaim {
  schemaVersion: 1
  kind: RetentionClaimKind
  sourceId: string
  ownerTaskId: string
  /** A source-record condition, not an arbitrary permanent system pin. */
  condition: string
}
export interface LifecycleResource {
  id: string
  kind: 'task-data' | 'worktree' | 'git-ref' | 'agent-session' | 'artifact' | 'workflow-record' | 'invocation-thread' | 'runtime' | 'unknown'
  identity: string
  ownerTaskId: string
  repositoryId?: string
  materialization: 'present' | 'absent' | 'unknown'
  /** Source associations alone do not prove that physical deletion is safe. */
  ownership?: 'source-associated' | 'verified' | 'unknown'
  sourceIds: string[]
  claims: RetentionClaim[]
}
export interface ResourceInventorySnapshot {
  schemaVersion: 1
  profileId: string
  taskId: string
  generation: number
  observedAt: string
  sources: ResourceSource[]
  resources: LifecycleResource[]
  /** Ambiguity blocks mutations; an empty list never authorizes physical cleanup. */
  blockers: string[]
}
export interface LifecycleOperation {
  id: string
  kind: LifecycleOperationKind
  expectedGeneration: number
  phase: LifecycleOperationPhase
  from: string
  to: string
  startedAt: string
  completedAt?: string
  error?: string
  inventory?: ResourceInventorySnapshot
  runner?: { pid: number; processInstanceId: string; token: string }
  result?: LifecycleOperationResult
  /**
   * A trash that is a step of a delete keeping the thread's work, or a restore that puts it back: its inventory does
   * not verify the thread's worktrees, which stay where they are, so one that can't be checked never stops it.
   */
  keepWork?: true
  /** The thread is fenced in its managed folder while its conversation is deleted. */
  chatOnly?: true
}
export interface TaskLifecycleRecord {
  schemaVersion: 1
  minimumWriterVersion: 1
  profileId: string
  taskId: string
  generation: number
  state: LifecycleState
  originalLocation: string
  location: string
  parentTaskId?: string
  /** Inherited history is staged while the run store still has to accept and publish the fork. */
  pendingFork?: true
  /** Independent retention severs execution ownership after the original parent is purged. */
  formerParentTaskId?: string
  /** Historical paths remain fenced after moves; IDs are never recycled. */
  locations: string[]
  operations: LifecycleOperation[]
  /** An in-place delete fence. Folder-move writers only read operations. */
  chatDelete?: LifecycleOperation
  /** Terminal in-place operations, kept for exact request replays. */
  chatDeleteHistory?: LifecycleOperation[]
  /** Purge removed the conversation and left the work records for Storage Cleanup. */
  conversationDeleted?: true
  createdAt: string
  updatedAt: string
  trashedAt?: string
  blockedReason?: string
  purge?: LifecyclePurgeProgress
  cleanupOwner?: { pid: number; processInstanceId: string; token: string }
}

/** The newest operation across folder moves and in-place chat deletion. */
export function currentLifecycleOperation(record: TaskLifecycleRecord): LifecycleOperation | undefined {
  const move = record.operations.at(-1)
  const chat = record.chatDelete
  if (!move) return chat
  if (!chat || chat.expectedGeneration < move.expectedGeneration) return move
  // A folder move clears chatDelete before appending its operation. At the same generation, the chat fence came last.
  return chat
}

/** Where Mousse keeps files a restore or an abort set aside before writing over them. */
export const PRESERVED_REFS = 'refs/mousse/preserved/'

/** The thread journal's operation type for an expiry of those files (`expirePreservedFiles`). */
export const PRESERVED_EXPIRY_OPERATION = 'preserved-files-expired'

/**
 * Journal operation types of a copy kept before an action removed files (`keepCopy`): Discard, worktree cleanup, Abort,
 * a restore that would write over bytes Git converts (`restore-keep`: line endings, an encoding or a filter), and a
 * Publish that would write over such bytes in the person's checkout (`publish-keep`), and a Revert of hunks or files
 * (`git-revert`, whose record also names what it left so it can be restored).
 */
export const KEEP_COPY_OPERATIONS = ['git-discard', 'worktree-cleanup', 'git-abort', 'restore-keep', 'publish-keep', 'git-revert'] as const
export type KeepCopyOperation = (typeof KEEP_COPY_OPERATIONS)[number]

/**
 * Operations that settle themselves and change no file before they are settled: an expiry of kept files only records
 * which refs went, and a keep removes nothing before its copy is recorded. Receipt release fences only the receipt
 * it reserves and resumes through the retention sweep. These operations leave foreground work available.
 */
export function settlesItself(operationType: string): boolean {
  return operationType === 'undo-ref-release' || operationType === PRESERVED_EXPIRY_OPERATION || (KEEP_COPY_OPERATIONS as readonly string[]).includes(operationType)
}

/** Whether a purge item is files a restore or an abort kept (a `refs/mousse/preserved/` ref), which may be the only copy of a file. */
export function isKeptFilesItem(item: Pick<LifecyclePurgeItem, 'kind' | 'identity'>): boolean {
  return item.kind === 'ref' && item.identity.startsWith(PRESERVED_REFS)
}

export interface LifecyclePurgeItem {
  id: string
  kind: 'worktree' | 'ref' | 'path' | 'scheduled-row'
  identity: string
  ownerTaskId: string
  commonDir?: string
  expectedValue?: string
  manifestPath?: string
  content?: Array<{ path: string; kind: 'file' | 'directory' | 'link'; digest: string; bytes: number; mode: number }>
  rootIdentity?: { dev: number; ino: number; birthtimeMs: number }
  discardRequired?: boolean
  discardState?: 'pending' | 'cleared'
  branch?: string
  /** The proven thread branch's worktree and reflog version, frozen before the worktree is removed. */
  branchProvenance?: { worktreePath: string; reflogVersion: string }
  /** Legacy flag used to parse older purge ledgers. It does not authorize deletion. */
  recordedBranch?: boolean
  /** Why a pending item was kept on execution. Kept outside the frozen preview digest. */
  retainedReason?: string
  sourcePath?: string
  rowId?: string
  indexDigest?: string
  status: 'pending' | 'removed' | 'retained'
  reason?: string
}
export interface LifecyclePurgePreview {
  schemaVersion: 1
  taskId: string
  generation: number
  digest: string
  items: LifecyclePurgeItem[]
  ownedTaskIds: string[]
  blockers: string[]
  /** Kept, with why. `unverifiedOwner` is the thread whose checkout can't be verified and whose records name it. */
  retained: Array<{ identity: string; reason: string; unverifiedOwner?: string }>
  exclusiveBytes: number
  /** A preview of a delete that keeps the thread's work; signed with the rest, so it authorizes only such a purge. */
  keepWork?: true
  /** An exact plan that removes only the conversation, including one fenced in an older trash folder. */
  chatOnly?: true
}

/**
 * A lifecycle record as a reply carries it: without each purge item's `rootIdentity`. That is the folder's device and
 * file id (`ino`), which the purge compares with the disk before it removes anything and no caller reads. A file id
 * can be larger than 2^53 (on NTFS it is 64 bits), which the network's strict JSON refuses, so it never leaves the
 * record on this computer. The stored record keeps it.
 */
export function lifecycleForReply(record: TaskLifecycleRecord): TaskLifecycleRecord {
  if (!record.purge) return record
  const items = record.purge.items.map((item) => {
    const { rootIdentity: _kept, ...rest } = item
    return rest
  })
  return { ...record, purge: { ...record.purge, items } }
}

/**
 * Why the thread can't be deleted yet: something of it is kept back because another thread, whose worktree can't be
 * checked, may still use it (`retained` entries with `unverifiedOwner`). Deleting the thread then would leave what is
 * kept with no thread to own it, and nothing in the app could delete it later; so the thread stays in the trash, owning
 * it, until that worktree can be checked again. One line per such thread.
 */
export function unverifiedHolds(preview: Pick<LifecyclePurgePreview, 'retained'>): string[] {
  return [...new Set(preview.retained.filter((item) => item.unverifiedOwner).map((item) => item.reason))]
    .map((reason) => `${reason} What this thread may share with it stays in the trash with this thread until Mousse can check that worktree again.`)
}
export interface LifecyclePurgeProgress extends LifecyclePurgePreview {
  operationId: string
  startedAt: string
  completedAt?: string
  error?: string
  discardAuthorized: boolean
  /** Worktree item IDs with a committed intent to move to their manifest's deterministic trash path. */
  worktreeMoves?: string[]
  /** Repository-wide Undo release reservations were settled before deleting thread data. */
  receiptReleasesSettled?: true
  /** The thread's expiry deleted it (`Thread.expiresAt`), not a person: it is never listed in Recently deleted. */
  expired?: true
  /**
   * A delete that kept the thread's work (`ResourcePurgeService.purge`'s `keepWork`): its worktrees, branches and Git refs
   * (`keptOnDelete`) stay where they are, and its snapshots are not released.
   */
  keptWork?: true
}

/** What deleting a thread leaves in place: its worktrees (with their branches and uncommitted files) and its Git refs. */
export function keptOnDelete(item: Pick<LifecyclePurgeItem, 'kind'>): boolean {
  return item.kind === 'worktree' || item.kind === 'ref'
}
export interface TrashRetentionPolicy { schemaVersion: 1; graceDays: number; automaticPurge: boolean }
export interface LifecycleAdmission {
  profileId: string
  taskId: string
  generation: number
  location: string
  ancestors?: Array<{ taskId: string; generation: number }>
}
