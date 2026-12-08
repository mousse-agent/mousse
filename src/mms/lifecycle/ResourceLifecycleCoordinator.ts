import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { atomicWriteJsonSync, fsyncDirectorySync } from '../data/AtomicFs'
import { isOwnerLive, PROCESS_INSTANCE_ID } from '../queue/processLiveness'
import { pathsEqual } from '../profiles/pathSafety'
import { currentLifecycleOperation } from '../../shared/resourceLifecycle'
import type { LifecycleOperation, LifecycleOperationKind, LifecycleOperationPhase, ResourceInventorySnapshot, TaskLifecycleRecord } from '../../shared/resourceLifecycle'
import { ResourceLifecycleError, ResourceLifecycleStore, validateResourceInventory } from './ResourceLifecycleStore'
import { buildResourceInventory } from './ResourceInventory'
import { ResourcePurgeService } from './ResourcePurgeService'
import { renameFolder } from './renameFolder'
import { withMovingUndoClaims } from './threadUndoClaims'

/** `keepWork`: a trash that is a step of a delete keeping the thread's work (`LifecycleOperation.keepWork`). */
export interface LifecycleRequest { taskId: string; operationId: string; expectedGeneration?: number; keepWork?: boolean; chatOnly?: boolean }
export interface ResourceLifecycleHooks {
  /** Atomic with installing the fence. Reject active work before affecting its writes. */
  /**
   * `keepWork`: the trash or purge keeps the thread's worktrees, branches and Git refs (a person's delete). Without it
   * the work may be removed (an expiry), so work in the same repository counts too.
   */
  assertCanTrash?(record: TaskLifecycleRecord, options?: { keepWork?: boolean }): void
  /** No stable/task/repository lock is held across this await. Never replay model/tool work. */
  drain(record: TaskLifecycleRecord): Promise<void | ResourceInventorySnapshot>
  inventory?(record: TaskLifecycleRecord): Promise<ResourceInventorySnapshot> | ResourceInventorySnapshot
  /** Acquire/prove execution+data+queue quiescence, then RELEASE every movable lock before returning. */
  settleMutationOwnership(record: TaskLifecycleRecord): Promise<void>
  /** Idempotent index/cache projection. Durable location authority is already updated. */
  projectIndex(record: TaskLifecycleRecord): Promise<void> | void
  projectPurged?(record: TaskLifecycleRecord): Promise<void> | void
  configurationChanged?(): void
  /**
   * Called before a thread's folder is moved or removed. Stops background disk measurement (it holds
   * handles that make Windows refuse a rename) until the returned function is called.
   */
  quiesceDisk?(): Promise<() => void>
  quiesceThreadStorage?(location: string): void
  /** The trashed thread's own expiry has passed (`Thread.expiresAt`); see `ResourcePurgeService.purge`. */
  expired?(record: TaskLifecycleRecord): boolean
  /** Fault injection / observability after durable boundaries, never used to authorize a move. */
  onPhase?(record: TaskLifecycleRecord, phase: LifecycleOperationPhase): Promise<void> | void
  /**
   * Run on every pass of a permanent delete, the first and each resumed one, before anything is removed: what the
   * deleted threads hold outside their folders (snapshot stores) is let go. It must be safe to run again; a failure
   * stops the pass, and the purge stays started and resumes later.
   */
  beforePurgeRemoval?(record: TaskLifecycleRecord): Promise<void> | void
}

const running = new Set<string>()
const LOCATION_MARKER = '.lifecycle-location.json'
const MOVABLE_LOCKS = ['execution.lease', 'queue.mut.lock', 'thread-data.mut.lock']

/** Phase 1 only: reversible metadata moves. No resource deletion, ref updates or Git maintenance. */
export class ResourceLifecycleCoordinator {
  readonly cleanup: ResourcePurgeService
  constructor(readonly store: ResourceLifecycleStore, private readonly hooks: ResourceLifecycleHooks) {
    this.cleanup = new ResourcePurgeService(store, { assertIdle: (taskId, options) => hooks.assertCanTrash?.(store.require(taskId), options), projectPurged: (record) => hooks.projectPurged?.(record), onBoundary: (record) => hooks.onPhase?.(record, 'purge-started'), beforeRemoval: (record) => hooks.beforePurgeRemoval?.(record), configurationChanged: hooks.configurationChanged, quiesceDisk: hooks.quiesceDisk, quiesceThreadStorage: hooks.quiesceThreadStorage, expired: (record) => hooks.expired?.(record) === true })
  }

  trash(request: LifecycleRequest): Promise<TaskLifecycleRecord> { return this.run('trash', request) }
  restore(request: LifecycleRequest): Promise<TaskLifecycleRecord> { return this.run('restore', request) }
  purge(input: Parameters<ResourcePurgeService['purge']>[0] | string): Promise<TaskLifecycleRecord> {
    if (typeof input === 'string') throw new ResourceLifecycleError('unsupported', 'Permanent purge is unavailable without an exact reviewed inventory')
    return this.cleanup.purge(input)
  }
  getOperationResult(taskId: string, operationId: string) {
    return this.findOperation(this.store.require(taskId), operationId)?.result
  }

  private findOperation(record: TaskLifecycleRecord, id: string): LifecycleOperation | undefined {
    if (record.chatDelete?.id === id) return record.chatDelete
    return record.operations.find((operation) => operation.id === id)
      ?? record.chatDeleteHistory?.find((operation) => operation.id === id)
  }

  async recover(taskId: string): Promise<TaskLifecycleRecord> {
    const record = this.store.require(taskId)
    if (record.state === 'purge-started' && record.purge) return this.purge({ taskId, operationId: record.purge.operationId })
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
        if (old.kind !== kind || (request.chatOnly === true && !old.chatOnly) || (request.expectedGeneration !== undefined && request.expectedGeneration !== old.expectedGeneration)) throw new ResourceLifecycleError('stale', 'Lifecycle operation identity was reused with different input')
        if (old.phase === 'rejected') throw new ResourceLifecycleError('unavailable', 'Lifecycle operation was rejected; submit a new operation')
        if (old.phase === 'completed') { terminalReplay = true; return }
        if (old !== currentLifecycleOperation(record)) throw new ResourceLifecycleError('stale', 'Lifecycle operation is no longer current')
        if (old.runner && (running.has(old.runner.token) || isOwnerLive(old.runner))) throw new ResourceLifecycleError('busy', 'Lifecycle operation is already running')
      } else {
        if (record.cleanupOwner && isOwnerLive(record.cleanupOwner)) throw new ResourceLifecycleError('busy', 'Task storage cleanup is running')
        if (request.expectedGeneration !== undefined && request.expectedGeneration !== record.generation) throw new ResourceLifecycleError('stale', 'Task lifecycle generation changed')
        if (record.state !== (kind === 'trash' ? 'active' : 'trashed')) throw new ResourceLifecycleError('unavailable', `Cannot ${kind} a ${record.state} task`)
        if (kind === 'trash') this.hooks.assertCanTrash?.(record, { keepWork: request.keepWork === true })
        const lastTrash = currentLifecycleOperation(record)?.kind === 'trash' ? currentLifecycleOperation(record) : record.operations.filter((item) => item.kind === 'trash').at(-1)
        const chatOnly = kind === 'trash' ? request.chatOnly === true : lastTrash?.chatOnly === true
        const to = kind === 'restore' || chatOnly
          ? record.originalLocation
          : join(this.store.profileHome, 'trash', 'threads', `${record.taskId}-${createHash('sha256').update(request.operationId).digest('hex').slice(0, 20)}`)
        const keepWork = chatOnly || (kind === 'trash' ? request.keepWork === true : lastTrash?.keepWork === true)
        const operation: LifecycleOperation = { id: request.operationId, kind, expectedGeneration: record.generation, phase: 'fenced', from: record.location, to, startedAt: new Date().toISOString(), ...(keepWork ? { keepWork: true } : {}) }
        if (record.chatDelete) {
          (record.chatDeleteHistory ??= []).push(record.chatDelete)
          delete record.chatDelete
        }
        if (chatOnly) record.chatDelete = { ...operation, chatOnly: true }
        else record.operations.push(operation)
        if (!record.locations.some((path) => pathsEqual(path, to))) record.locations.push(to)
        record.state = kind === 'trash' ? 'draining' : 'restore-moving'
      }
      const operation = currentLifecycleOperation(record)!
      operation.runner = { pid: process.pid, processInstanceId: PROCESS_INSTANCE_ID, token }
      delete operation.error
      delete record.blockedReason
      claimed = true
    })
    if (terminalReplay) return this.store.require(request.taskId)
    // A chat delete's trash moves nothing (its folder stays where it is), so no other thread's database or the disk
    // measurement needs to let go of anything; its purge quiesces what it removes.
    const movesNothing = kind === 'trash' && currentLifecycleOperation(this.store.require(request.taskId))?.chatOnly === true
    const resumeDisk = movesNothing ? undefined : await this.hooks.quiesceDisk?.()
    running.add(token)
    try {
      let record = this.store.require(request.taskId)
      let operation = currentLifecycleOperation(record)!
      if (operation.phase === 'fenced') {
        await this.hooks.onPhase?.(record, 'fenced')
        try {
          const drained = kind === 'trash' ? await this.store.withDrainWrites(request.taskId, request.operationId, () => this.hooks.drain(record)) : undefined
          const inventory = drained ?? await (this.hooks.inventory?.(record) ?? buildResourceInventory(this.store, record, { keepWork: operation.keepWork === true, threadLocal: operation.chatOnly === true }))
          validateResourceInventory(inventory)
          if (inventory.profileId !== record.profileId || inventory.taskId !== record.taskId || inventory.generation !== record.generation) throw new ResourceLifecycleError('stale', 'Inventory has a different lifecycle owner or generation')
          if (inventory.blockers.length || inventory.sources.some((source) => source.status !== 'verified')) throw new ResourceLifecycleError('ambiguous', `Resource ownership is not established: ${inventory.blockers.join('; ') || 'unknown source'}`)
          record = this.advance(request.taskId, token, 'drained', (current) => { currentLifecycleOperation(current)!.inventory = inventory })
        } catch (error) {
          // No move has been attempted: rejecting a busy operation must not strand an admitted writer.
          this.store.update(request.taskId, (current) => {
            this.assertRunner(current, token)
            const active = currentLifecycleOperation(current)!
            active.phase = 'rejected'; active.error = (error as Error).message; active.completedAt = new Date().toISOString()
            current.state = kind === 'trash' ? 'active' : 'trashed'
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
            this.assertNoMovableLocks(active.from)
            this.store.withMutationSettlement(request.taskId, request.operationId, () => atomicWriteJsonSync(join(active.from, LOCATION_MARKER), this.marker(current, active)))
            active.phase = 'move-prepared'
            current.state = kind === 'trash' ? 'trash-moving' : 'restore-moving'
          })
          await this.hooks.onPhase?.(record, 'move-prepared')
        }
        const moveLocation = existsSync(operation.from) ? operation.from : operation.to
        let applyingMove = false
        const apply = () => {
          applyingMove = true
          return this.store.update(request.taskId, (current) => {
            this.assertRunner(current, token)
            const active = currentLifecycleOperation(current)!
            const source = existsSync(active.from), target = existsSync(active.to)
            if (active.chatOnly && (!source || !pathsEqual(active.from, active.to)))
              throw new ResourceLifecycleError('ambiguous', 'Conversation directory changed')
            if (!active.chatOnly && source === target)
              throw new ResourceLifecycleError('ambiguous', 'Lifecycle move has both or neither source and destination')
            const actual = source ? active.from : active.to
            this.store.assertTaskIdentity(actual, current.taskId)
            this.assertMarker(current, active, actual)
            this.assertNoMovableLocks(actual)
            if (source && !active.chatOnly) this.moveTaskFolder(active.from, active.to)
            // This update can be recovered from the exact marker if the process exits after rename.
            current.location = active.to
            current.generation = active.expectedGeneration + 1
            active.phase = 'moved'
          })
        }
        // A chat delete leaves every Undo source at its existing location, so no repository lease is needed.
        record = await (operation.chatOnly ? Promise.resolve().then(apply) : withMovingUndoClaims(moveLocation, apply, kind === 'restore')).catch((error: unknown) => {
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
              this.assertNoMovableLocks(active.to)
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
          current.state = kind === 'trash' ? 'trashed' : 'active'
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
    const destinationValid = operation.chatOnly ? pathsEqual(operation.from, operation.to) : !existsSync(operation.to)
    if (!pathsEqual(record.location, operation.from) || !existsSync(operation.from) || !destinationValid) throw new ResourceLifecycleError('ambiguous', 'Lifecycle source or destination changed')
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
  private assertNoMovableLocks(location: string): void {
    if (MOVABLE_LOCKS.some((name) => existsSync(join(location, name)))) throw new ResourceLifecycleError('busy', 'Task execution/data/queue ownership is not settled')
  }
}
