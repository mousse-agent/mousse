import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { atomicWriteJsonSync, fsyncDirectorySync } from '../data/AtomicFs'
import { stopReadAhead } from '../data/ThreadJournal'
import { isOwnerLive, PROCESS_INSTANCE_ID } from '../queue/processLiveness'
import { isExecutionLeaseHeld } from '../queue/ThreadExecutionLease'
import { pathsEqual } from '../profiles/pathSafety'
import { currentLifecycleOperation } from '../../shared/resourceLifecycle'
import type { LifecycleOperation, LifecycleOperationKind, LifecycleOperationPhase, TaskLifecycleRecord } from '../../shared/resourceLifecycle'
import { ResourceLifecycleError, ResourceLifecycleStore } from './ResourceLifecycleStore'
import { renameFolder } from './renameFolder'

export interface LifecycleRequest { taskId: string; operationId: string; expectedGeneration?: number }
export interface ResourceLifecycleHooks {
  /** Atomic with installing the fence. Reject active work before affecting its writes. */
  assertCanTrash?(record: TaskLifecycleRecord): void
  /** No stable/task/repository lock is held across this await. Never replay model/tool work. */
  drain(record: TaskLifecycleRecord): Promise<void>
  /** Acquire/prove execution+data+queue quiescence, then RELEASE every movable lock before returning. */
  settleMutationOwnership(record: TaskLifecycleRecord): Promise<void>
  /** Idempotent index/cache projection. Durable location authority is already updated. */
  projectIndex(record: TaskLifecycleRecord): Promise<void> | void
  /**
   * Called before a thread's folder is moved. Stops background disk measurement (it holds handles that make Windows
   * refuse a rename) until the returned function is called.
   */
  quiesceDisk?(): Promise<() => void>
  /** Fault injection / observability after durable boundaries, never used to authorize a move. */
  onPhase?(record: TaskLifecycleRecord, phase: LifecycleOperationPhase): Promise<void> | void
}

const running = new Set<string>()
const LOCATION_MARKER = '.lifecycle-location.json'

/**
 * Moves a thread's folder into the trash (the first step of its delete: `ThreadDeleter`) and back out of it, behind a
 * fence no writer passes, with a marker in the folder so a move a stop cut short finishes at the next start. It deletes
 * nothing.
 */
export class ResourceLifecycleCoordinator {
  constructor(readonly store: ResourceLifecycleStore, private readonly hooks: ResourceLifecycleHooks) {}

  trash(request: LifecycleRequest): Promise<TaskLifecycleRecord> { return this.run('trash', request) }
  restore(request: LifecycleRequest): Promise<TaskLifecycleRecord> { return this.run('restore', request) }
  getOperationResult(taskId: string, operationId: string) {
    return this.findOperation(this.store.require(taskId), operationId)?.result
  }

  private findOperation(record: TaskLifecycleRecord, id: string): LifecycleOperation | undefined {
    return record.operations.find((operation) => operation.id === id)
  }

  async recover(taskId: string): Promise<TaskLifecycleRecord> {
    const record = this.store.require(taskId)
    const operation = currentLifecycleOperation(record)
    if (!operation || ['completed', 'rejected'].includes(operation.phase)) return record
    return this.run(operation.kind, { taskId, operationId: operation.id, expectedGeneration: operation.expectedGeneration })
  }
  /** `skip`: tasks left exactly as they are this time (a delete that could not be set to keep the work). */
  async recoverAll(skip: ReadonlySet<string> = new Set()): Promise<Array<{ taskId: string; record?: TaskLifecycleRecord; error?: string }>> {
    const results: Array<{ taskId: string; record?: TaskLifecycleRecord; error?: string }> = []
    for (const record of this.store.list()) {
      if (skip.has(record.taskId)) { results.push({ taskId: record.taskId, record, error: 'Left pending until the next start' }); continue }
      try { results.push({ taskId: record.taskId, record: await this.recover(record.taskId) }) }
      catch (error) { results.push({ taskId: record.taskId, error: (error as Error).message }) }
    }
    return results
  }

  private async run(kind: LifecycleOperationKind, request: LifecycleRequest): Promise<TaskLifecycleRecord> {
    if (!request.operationId || request.operationId.length > 256 || /[\x00-\x1f]/.test(request.operationId)) throw new ResourceLifecycleError('ambiguous', 'Invalid lifecycle operation identity')
    const token = randomUUID()
    let claimed = false
    let terminalReplay = false
    this.store.update(request.taskId, (record) => {
      if (record.pendingFork) throw new ResourceLifecycleError('unavailable', 'Fork acceptance is pending')
      const old = this.findOperation(record, request.operationId)
      if (old) {
        if (old.kind !== kind || (request.expectedGeneration !== undefined && request.expectedGeneration !== old.expectedGeneration)) throw new ResourceLifecycleError('stale', 'Lifecycle operation identity was reused with different input')
        if (old.phase === 'rejected') throw new ResourceLifecycleError('unavailable', 'Lifecycle operation was rejected; submit a new operation')
        if (old.phase === 'completed') { terminalReplay = true; return }
        if (old !== currentLifecycleOperation(record)) throw new ResourceLifecycleError('stale', 'Lifecycle operation is no longer current')
        if (old.runner && (running.has(old.runner.token) || isOwnerLive(old.runner))) throw new ResourceLifecycleError('busy', 'Lifecycle operation is already running')
      } else {
        if (request.expectedGeneration !== undefined && request.expectedGeneration !== record.generation) throw new ResourceLifecycleError('stale', 'Task lifecycle generation changed')
        // A thread a delete was decided for (`deleting`) keeps that state through its move: a stop anywhere leaves it a delete.
        const from = kind === 'trash' ? ['active', 'deleting'] : ['trashed']
        if (!from.includes(record.state)) throw new ResourceLifecycleError('unavailable', `Cannot ${kind} a ${record.state} task`)
        if (kind === 'trash') this.hooks.assertCanTrash?.(record)
        const to = kind === 'restore'
          ? record.originalLocation
          : join(this.store.profileHome, 'trash', 'threads', `${record.taskId}-${createHash('sha256').update(request.operationId).digest('hex').slice(0, 20)}`)
        const operation: LifecycleOperation = { id: request.operationId, kind, expectedGeneration: record.generation, phase: 'fenced', from: record.location, to, startedAt: new Date().toISOString() }
        record.operations.push(operation)
        if (!record.locations.some((path) => pathsEqual(path, to))) record.locations.push(to)
        if (record.state !== 'deleting') record.state = kind === 'trash' ? 'draining' : 'restore-moving'
      }
      const operation = currentLifecycleOperation(record)!
      operation.runner = { pid: process.pid, processInstanceId: PROCESS_INSTANCE_ID, token }
      delete operation.error
      delete record.blockedReason
      claimed = true
    })
    if (terminalReplay) return this.store.require(request.taskId)
    const resumeDisk = await this.hooks.quiesceDisk?.()
    running.add(token)
    try {
      let record = this.store.require(request.taskId)
      let operation = currentLifecycleOperation(record)!
      if (operation.phase === 'fenced') {
        await this.hooks.onPhase?.(record, 'fenced')
        try {
          if (kind === 'trash') await this.store.withDrainWrites(request.taskId, request.operationId, () => this.hooks.drain(record))
          record = this.advance(request.taskId, token, 'drained')
        } catch (error) {
          // No move has been attempted: rejecting a busy operation must not strand an admitted writer.
          this.store.update(request.taskId, (current) => {
            this.assertRunner(current, token)
            const active = currentLifecycleOperation(current)!
            active.phase = 'rejected'; active.error = (error as Error).message; active.completedAt = new Date().toISOString()
            if (current.state !== 'deleting') current.state = kind === 'trash' ? 'active' : 'trashed'
          })
          throw error
        }
        await this.hooks.onPhase?.(record, 'drained')
        operation = currentLifecycleOperation(record)!
      }
      if (operation.phase === 'drained' || operation.phase === 'move-prepared') {
        if (existsSync(operation.from)) await this.store.withMutationSettlement(request.taskId, request.operationId, () => this.hooks.settleMutationOwnership(this.store.require(request.taskId)))
        if (operation.phase === 'drained') {
          record = this.store.update(request.taskId, (current) => {
            this.assertRunner(current, token)
            const active = currentLifecycleOperation(current)!
            this.verifyMoveSource(current, active)
            this.assertUnheld(active.from)
            this.store.withMutationSettlement(request.taskId, request.operationId, () => atomicWriteJsonSync(join(active.from, LOCATION_MARKER), this.marker(current, active)))
            active.phase = 'move-prepared'
            if (current.state !== 'deleting') current.state = kind === 'trash' ? 'trash-moving' : 'restore-moving'
          })
          await this.hooks.onPhase?.(record, 'move-prepared')
        }
        let applyingMove = false
        const apply = () => {
          applyingMove = true
          return this.store.update(request.taskId, (current) => {
            this.assertRunner(current, token)
            const active = currentLifecycleOperation(current)!
            const source = existsSync(active.from), target = existsSync(active.to)
            if (source === target)
              throw new ResourceLifecycleError('ambiguous', 'Lifecycle move has both or neither source and destination')
            const actual = source ? active.from : active.to
            this.store.assertTaskIdentity(actual, current.taskId)
            this.assertMarker(current, active, actual)
            this.assertUnheld(actual)
            if (source) this.moveTaskFolder(active.from, active.to)
            // This update can be recovered from the exact marker if the process exits after rename.
            current.location = active.to
            current.generation = active.expectedGeneration + 1
            active.phase = 'moved'
          })
        }
        // Right before the move, with nothing between that lets another read start.
        await stopReadAhead(operation.from)
        record = await Promise.resolve().then(apply).catch((error: unknown) => {
          if (kind === 'restore' && !applyingMove) this.store.update(request.taskId, (current) => {
            this.assertRunner(current, token)
            const active = currentLifecycleOperation(current)!
            if (active.phase !== 'move-prepared') return
            const source = existsSync(active.from), target = existsSync(active.to)
            if (source === target) return
            if (target) {
              // A previous attempt moved the folder but did not publish it. Revalidate its exact marker before moving it back.
              this.store.assertTaskIdentity(active.to, current.taskId)
              this.assertMarker(current, active, active.to)
              this.assertUnheld(active.to)
              this.moveTaskFolder(active.to, active.from)
            }
            active.phase = 'rejected'
            active.error = (error as Error).message
            active.completedAt = new Date().toISOString()
            current.state = 'trashed'
          })
          throw error
        })
        await this.hooks.onPhase?.(record, 'moved')
        operation = currentLifecycleOperation(record)!
      }
      if (operation.phase === 'moved') {
        // Projection must not expose execution: admission remains fenced until completion.
        await this.store.withProjectionWrites(request.taskId, request.operationId, () => this.hooks.projectIndex(record))
        record = this.advance(request.taskId, token, 'indexed')
        await this.hooks.onPhase?.(record, 'indexed')
        operation = currentLifecycleOperation(record)!
      }
      if (operation.phase === 'indexed') {
        record = this.advance(request.taskId, token, 'completed', (current) => {
          if (current.state !== 'deleting') current.state = kind === 'trash' ? 'trashed' : 'active'
          currentLifecycleOperation(current)!.completedAt = new Date().toISOString()
          if (kind === 'trash') current.trashedAt = currentLifecycleOperation(current)!.completedAt
          const operation = currentLifecycleOperation(current)!
          operation.result = { operationId: operation.id, kind: operation.kind, generation: current.generation, location: current.location, state: kind === 'trash' ? 'trashed' : 'active', completedAt: operation.completedAt! }
        })
        await this.hooks.onPhase?.(record, 'completed')
      }
      return record
    } catch (error) {
      if (claimed) this.store.update(request.taskId, (record) => {
        this.assertRunner(record, token)
        const operation = currentLifecycleOperation(record)!
        if (!['completed', 'rejected'].includes(operation.phase)) { operation.error = (error as Error).message; record.blockedReason = operation.error }
      })
      throw error
    } finally {
      running.delete(token)
      resumeDisk?.()
      if (claimed) this.store.update(request.taskId, (record) => {
        if (currentLifecycleOperation(record)?.runner?.token === token) delete currentLifecycleOperation(record)!.runner
      })
    }
  }

  private moveTaskFolder(from: string, to: string): void {
    this.store.assertTaskLocation(to)
    mkdirSync(dirname(to), { recursive: true })
    renameFolder(from, to)
    fsyncDirectorySync(dirname(from))
    fsyncDirectorySync(dirname(to))
  }

  private advance(taskId: string, token: string, phase: LifecycleOperationPhase, fn?: (record: TaskLifecycleRecord) => void): TaskLifecycleRecord {
    return this.store.update(taskId, (record) => { this.assertRunner(record, token); currentLifecycleOperation(record)!.phase = phase; fn?.(record) })
  }
  private assertRunner(record: TaskLifecycleRecord, token: string): void {
    if (currentLifecycleOperation(record)?.runner?.token !== token) throw new ResourceLifecycleError('stale', 'Lifecycle operation ownership changed')
  }
  private verifyMoveSource(record: TaskLifecycleRecord, operation: LifecycleOperation): void {
    if (!pathsEqual(record.location, operation.from) || !existsSync(operation.from) || existsSync(operation.to)) throw new ResourceLifecycleError('ambiguous', 'Lifecycle source or destination changed')
    this.store.assertTaskIdentity(operation.from, record.taskId)
  }
  private marker(record: TaskLifecycleRecord, operation: LifecycleOperation) {
    return { schemaVersion: 1, profileId: record.profileId, taskId: record.taskId, operationId: operation.id, generation: operation.expectedGeneration, from: operation.from, to: operation.to }
  }
  private assertMarker(record: TaskLifecycleRecord, operation: LifecycleOperation, location: string): void {
    this.store.assertTaskLocation(join(location, LOCATION_MARKER))
    const actual = JSON.parse(readFileSync(join(location, LOCATION_MARKER), 'utf8')) as unknown
    if (JSON.stringify(actual) !== JSON.stringify(this.marker(record, operation))) throw new ResourceLifecycleError('ambiguous', 'Lifecycle move marker does not match the durable intent')
  }
  private assertUnheld(location: string): void {
    if (isExecutionLeaseHeld(location)) throw new ResourceLifecycleError('busy', 'Something still holds the thread')
  }
}
