import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { StorageWorktreeRow } from '../../shared/storage'
import { atomicWriteJsonAsync } from '../data/AtomicFs'
import type { WorktreeFacts } from './storagePlan'

/** What storage cleanup freed on one day (UTC). */
interface FreedDay { day: string; trimmed: { count: number; bytes: number }; removed: { count: number; bytes: number } }

/** A folder Mousse did not make, as the page shows it, and when its size was measured. */
export interface FolderFacts { row: StorageWorktreeRow; path: string; measuredAt: number }

interface Stored {
  schemaVersion: 1
  /** When cleanup last looked at every worktree. */
  checkedAt?: number
  worktrees: Record<string, WorktreeFacts>
  folders: FolderFacts[]
  freed: FreedDay[]
}

const FREED_DAYS = 30
const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10)

/**
 * What the last look at each worktree found, in `<lifecycle>/storage-cleanup/worktrees.json`, held in memory: the Storage
 * page and the decisions read it, and only a cleanup run or a row's action writes it. It is what cleanup knows, never
 * what allows a delete: a file that is lost or damaged is an empty one, and the next run looks again.
 */
export class StorageFacts {
  private state: Stored = { schemaVersion: 1, worktrees: {}, folders: [], freed: [] }
  private loading?: Promise<void>
  private readonly path: string

  constructor(lifecycleRoot: string) {
    this.path = join(lifecycleRoot, 'storage-cleanup', 'worktrees.json')
  }

  ready(): Promise<void> {
    this.loading ??= readFile(this.path, 'utf8').then((text) => {
      const value = JSON.parse(text) as Partial<Stored>
      if (value.schemaVersion === 1 && value.worktrees && Array.isArray(value.folders) && Array.isArray(value.freed)) this.state = value as Stored
    }).catch(() => undefined)
    return this.loading
  }

  get checkedAt(): number | undefined { return this.state.checkedAt }
  get folders(): readonly FolderFacts[] { return this.state.folders }
  get(id: string): WorktreeFacts | undefined { return this.state.worktrees[id] }
  set(id: string, facts: WorktreeFacts): void { this.state.worktrees[id] = facts }
  /** A person asks for a run: one that could not go a while ago is tried again now. */
  tryAll(): void { for (const facts of Object.values(this.state.worktrees)) facts.refused = undefined }
  setFolders(folders: FolderFacts[]): void { this.state.folders = folders }

  /** Every worktree was looked at: what is known of those no longer on the list goes. */
  checked(ids: ReadonlySet<string>, at: number): void {
    for (const id of Object.keys(this.state.worktrees)) if (!ids.has(id)) delete this.state.worktrees[id]
    this.state.checkedAt = at
  }

  addFreed(kind: 'trimmed' | 'removed', bytes: number, at: number): void {
    const day = dayOf(at)
    let entry = this.state.freed.find((one) => one.day === day)
    if (!entry) this.state.freed.push((entry = { day, trimmed: { count: 0, bytes: 0 }, removed: { count: 0, bytes: 0 } }))
    entry[kind].count += 1
    entry[kind].bytes += bytes
    this.state.freed = this.state.freed.filter((one) => one.day > dayOf(at - FREED_DAYS * 86_400_000))
  }

  /** What was freed in the last 30 days. */
  freed(now: number): Pick<FreedDay, 'trimmed' | 'removed'> {
    const since = dayOf(now - FREED_DAYS * 86_400_000)
    const total = { trimmed: { count: 0, bytes: 0 }, removed: { count: 0, bytes: 0 } }
    for (const entry of this.state.freed) {
      if (entry.day <= since) continue
      for (const kind of ['trimmed', 'removed'] as const) { total[kind].count += entry[kind].count; total[kind].bytes += entry[kind].bytes }
    }
    return total
  }

  /** Writes what is held. A write that fails costs only a look after the next restart. */
  async save(): Promise<void> {
    await atomicWriteJsonAsync(this.path, this.state).catch((error: unknown) => {
      console.warn('[storage] what cleanup found could not be written', { error: error instanceof Error ? error.message : String(error) })
    })
  }
}
