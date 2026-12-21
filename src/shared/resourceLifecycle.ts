/** Versioned lifecycle authority. Paths and inventories are never caller-issued capabilities. */
export const RESOURCE_LIFECYCLE_VERSION = 1 as const

/** A delete the app stopped waiting for: the service may still finish it. */
export const DELETE_TOO_LONG = 'The delete did not finish in time. It may still finish; if the thread is still in Archived, delete it again.'
/**
 * Where a thread is. `deleting`: a delete was decided for it (`ThreadDeleter`): its folder is moved aside, and its data
 * is deleted in the background or at the next start, whatever stopped it. `purged`: it is gone, and its id is never used
 * again. `trashed`: in the trash an older version kept, from where it goes back to Archived. The other states are steps
 * of a move into or out of the trash.
 */
export type LifecycleState = 'active' | 'deleting' | 'draining' | 'trash-moving' | 'trashed' | 'restore-moving' | 'purged'
export type LifecycleOperationKind = 'trash' | 'restore'
export type LifecycleOperationPhase = 'fenced' | 'drained' | 'move-prepared' | 'moved' | 'indexed' | 'completed' | 'rejected'
export interface LifecycleOperationResult {
  operationId: string
  kind: LifecycleOperationKind
  generation: number
  location: string
  state: 'active' | 'trashed'
  completedAt: string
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
  runner?: { pid: number; processInstanceId: string; token: string }
  result?: LifecycleOperationResult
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
  /** Historical paths remain fenced after moves; IDs are never recycled. */
  locations: string[]
  operations: LifecycleOperation[]
  createdAt: string
  updatedAt: string
  trashedAt?: string
  blockedReason?: string
}

/** The record's newest move into or out of the trash. */
export function currentLifecycleOperation(record: TaskLifecycleRecord): LifecycleOperation | undefined {
  return record.operations.at(-1)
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

export interface TrashRetentionPolicy { schemaVersion: 1; graceDays: number; automaticPurge: boolean }
export interface LifecycleAdmission {
  profileId: string
  taskId: string
  generation: number
  location: string
  ancestors?: Array<{ taskId: string; generation: number }>
}
