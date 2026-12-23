import { randomUUID } from 'node:crypto'
import { lstat, readdir, readFile, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { atomicWriteJsonAsync } from '../data/AtomicFs'
import { getMousseHomeDir } from '../data/paths'
import { runReadOnlyGitAsync } from '../git/readOnlyGit'
import { canonicalPathSync, pathWithin } from '../lifecycle/canonicalPath'
import { chosenFolderHolding, folderConnectedReadOnly, worktreeRegistrationOf } from './worktreeLayout'

/**
 * The worktree list: one record for every worktree Mousse makes, for the whole installation, in
 * `<installation home>/worktree-list/<record id>.json`. A record names the worktree's path as it was made, its repository,
 * its branch, who it belongs to, when it was last used, whether the person keeps it ready, and one state.
 *
 * Every place that makes a worktree records it here as part of making it (`register`): a thread's or a subagent's
 * (`ThreadWorkspaceManager`, which pull request starts, drafts and forks go through too), a dispatch job's
 * (`WorktreeManager`) and a workflow agent's (`WorkflowWorkspace`). At start, the list is compared with the disk once
 * (`check`): worktrees an older version made whose folder is there are added from their thread's `workspace.json` and the
 * workflow agents' records, and a record whose folder has gone since becomes lost, unless the folder's drive is not there.
 *
 * Trimming, save then delete, bringing back and a thread's delete act on the list. A deleted thread's worktrees are handed
 * to it as the deleted thread's (`handToDeletedThread`); cleanup then saves and deletes them, and the saved work stays
 * until the person forgets it.
 *
 * One process owns an installation (the service), so the records are read once and kept in memory. A change is kept at
 * once and written to its file in the background (a temporary file, synced, then renamed; one write at a time per
 * record, in the order made), so a slow disk never holds up the service. Reads by id, path and owner are answered from
 * memory.
 */

/** The folder of the list inside the installation home. */
export const WORKTREE_LIST_FOLDER = 'worktree-list'

/** Who a worktree belongs to while its thread, subagent, dispatch job or workflow agent is there. */
export type LiveWorktreeOwner =
  | { kind: 'thread'; profileId: string; threadId: string }
  | { kind: 'subagent'; profileId: string; threadId: string; parentThreadId: string }
  /** `endedAt`: when the job ended; its worktree is then due at once (`endDispatch`). */
  | { kind: 'dispatch'; profileId: string; jobId: string; endedAt?: string }
  | { kind: 'workflow'; profileId: string; threadId: string; agentId: string }

/**
 * A worktree of a thread the person deleted: `threadId` and `name` are the deleted thread's (the one the person chose to
 * delete, also for its subagents' and workflow agents' worktrees), and `previous` is who it belonged to before.
 */
export interface DeletedThreadOwner { kind: 'deleted-thread'; profileId: string; threadId: string; name: string; previous: Exclude<LiveWorktreeOwner, { kind: 'dispatch' }> }

/**
 * A folder Mousse did not make that the person removed from Settings → Storage (`StorageCleanupService.removeFolder`): a
 * Git worktree is taken on the list so its work is saved before its folder goes. `threadId` is the record's own made-up
 * id (no thread is behind it) and `name` the folder's name.
 */
export interface FolderOwner { kind: 'folder'; profileId: string; threadId: string; name: string }

/** Who a worktree belongs to. */
export type WorktreeOwner = LiveWorktreeOwner | DeletedThreadOwner | FolderOwner

/**
 * A worktree's save (`worktreeSave.ts`): one commit under `refs/mousse/saved/<record id>` holding its files, on top of the
 * commit HEAD was on, with its staged state as a second parent. `branch` is the branch HEAD was on (empty: detached).
 */
export interface WorktreeSave { ref: string; commit: string; branch: string }

/**
 * A worktree's one state. `live`: its folder is there. `trimmed`: there, with its dependency and build folders deleted,
 * and not used since.
 * `sweeping`: saved, and its folder is being deleted against the save from `aside`, where it was renamed to. `saved`:
 * its folder is gone and Git no longer registers it; the save holds its files and brings it back when it is used. Both
 * name the repository's common folder, where the save is.
 * `lost`: its folder was deleted outside Mousse.
 */
export type WorktreeState =
  | { kind: 'live' }
  | { kind: 'trimmed'; at: string }
  | { kind: 'sweeping'; at: string; save: WorktreeSave; aside: string; commonDir: string }
  | { kind: 'saved'; at: string; save: WorktreeSave; commonDir: string }
  | { kind: 'lost'; at: string }

export interface WorktreeRecord {
  schemaVersion: 1
  id: string
  /** The worktree's folder, as it was made. */
  path: string
  /** The repository's key (`RepositoryIdentity.key`), the id Mousse files a repository's worktrees under. */
  repositoryId: string
  /** The branch Mousse made it on; empty for a detached worktree. */
  branch: string
  owner: WorktreeOwner
  /** When Mousse last handed the worktree out or got it back. {@link worktreeLastUsed} adds what Git and the files say. */
  lastUsedAt: string
  /** The person keeps it ready: it is never trimmed or removed. */
  keepReady: boolean
  state: WorktreeState
}

/** A worktree just made, as its maker records it. */
export interface WorktreeMade {
  path: string
  repositoryId: string
  branch: string
  owner: WorktreeOwner
}

/** What one {@link WorktreeList.check} found. */
export interface WorktreeCheckReport {
  /** Records after the check. */
  records: number
  /** Worktrees older versions made that got a record now. */
  adopted: number
  /** Worktrees older versions made whose folder was already gone: there is nothing on disk to manage, so no record. */
  goneBeforeAdoption: number
  /** Folders an older record names that Git does not register as a worktree of that repository: never Mousse's to claim. */
  notRegistered: number
  live: number
  trimmed: number
  lost: number
  /** Saved records, and records whose delete is under way: nothing on disk to compare until they are brought back. */
  saved: number
  sweeping: number
  /** Records left as they were because the folder's drive or folder root is not there, or it could not be read. */
  unchanged: number
  /** Records whose state changed (adopted ones not counted). */
  changed: number
  ms: number
}

/** A stamp this close to the one recorded is not written again: last-used times count in hours and days. */
const TOUCH_EVERY_MS = 60_000
/** How long the check runs before it lets other work in. */
const SLICE_MS = 8
/** At most this many changed files are looked at for a worktree's last change. */
const STATUS_FILE_LIMIT = 20_000

const fold = (path: string): string => {
  const resolved = resolve(path)
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved
}

const inside = (root: string, path: string): boolean => {
  const rel = relative(fold(root), fold(path))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** Yields to other work once a slice of {@link SLICE_MS} has run. */
function pacer(): () => Promise<void> {
  let sliceStart = performance.now()
  return async () => {
    if (performance.now() - sliceStart < SLICE_MS) return
    await new Promise<void>((settle) => setImmediate(settle))
    sliceStart = performance.now()
  }
}

const isoTime = (value: unknown): string | undefined =>
  typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value)).toISOString() : undefined

/** The key a record is found by its owner with: the thread it works for, the dispatch job, or the deleted thread. */
function ownerKey(owner: WorktreeOwner): string {
  if (owner.kind === 'dispatch') return `dispatch:${owner.profileId}:${owner.jobId}`
  if (owner.kind === 'deleted-thread') return `deleted:${owner.profileId}:${owner.threadId}`
  if (owner.kind === 'folder') return `folder:${owner.profileId}:${owner.threadId}`
  return `thread:${owner.profileId}:${owner.threadId}`
}

const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0

function validOwner(value: unknown): value is WorktreeOwner {
  const owner = value as Partial<Record<string, unknown>> | undefined
  if (!owner || !text(owner.profileId)) return false
  switch (owner.kind) {
    case 'thread': return text(owner.threadId)
    case 'subagent': return text(owner.threadId) && text(owner.parentThreadId)
    case 'dispatch': return text(owner.jobId) && (owner.endedAt === undefined || isoTime(owner.endedAt) !== undefined)
    case 'workflow': return text(owner.threadId) && text(owner.agentId)
    case 'deleted-thread': return text(owner.threadId) && typeof owner.name === 'string' && validOwner(owner.previous) && (owner.previous as WorktreeOwner).kind !== 'dispatch' && (owner.previous as WorktreeOwner).kind !== 'deleted-thread' && (owner.previous as WorktreeOwner).kind !== 'folder'
    case 'folder': return text(owner.threadId) && typeof owner.name === 'string'
    default: return false
  }
}

function validSave(value: unknown): value is WorktreeSave {
  const save = value as Partial<WorktreeSave> | undefined
  return Boolean(save) && text(save!.ref) && save!.ref!.startsWith('refs/mousse/saved/') && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(save!.commit ?? '') && typeof save!.branch === 'string'
}

function validState(value: unknown): value is WorktreeState {
  const state = value as Partial<Record<string, unknown>> | undefined
  if (state?.kind === 'live') return true
  if (isoTime(state?.at) === undefined) return false
  const commonDir = text(state!.commonDir) && isAbsolute(state!.commonDir)
  if (state!.kind === 'sweeping') return commonDir && validSave(state!.save) && text(state!.aside) && isAbsolute(state!.aside)
  if (state!.kind === 'saved') return commonDir && validSave(state!.save)
  return state!.kind === 'trimmed' || state!.kind === 'lost'
}

function validRecord(value: unknown, id: string): value is WorktreeRecord {
  const record = value as Partial<WorktreeRecord> | undefined
  return Boolean(record) && record!.schemaVersion === 1 && record!.id === id && text(record!.path) && isAbsolute(record!.path!) &&
    text(record!.repositoryId) && typeof record!.branch === 'string' && validOwner(record!.owner) &&
    isoTime(record!.lastUsedAt) !== undefined && typeof record!.keepReady === 'boolean' && validState(record!.state)
}

export class WorktreeList {
  readonly folder: string
  private readonly byId = new Map<string, WorktreeRecord>()
  private readonly byPath = new Map<string, string>()
  private readonly byOwner = new Map<string, Set<string>>()
  /** Each record's file write under way, the last one made. */
  private readonly writing = new Map<string, Promise<void>>()
  /** What each live profile says uses a worktree now (`addUseCheck`). */
  private readonly useChecks = new Map<string, (record: WorktreeRecord) => string | undefined>()
  private loading?: Promise<void>
  private startCheck?: Promise<WorktreeCheckReport>

  constructor(readonly home: string) {
    this.folder = join(home, WORKTREE_LIST_FOLDER)
  }

  /** Settles once the records are read from disk; every other method waits for it. */
  ready(): Promise<void> {
    this.loading ??= this.load()
    return this.loading
  }

  async list(): Promise<WorktreeRecord[]> {
    await this.ready()
    return [...this.byId.values()]
  }

  async get(id: string): Promise<WorktreeRecord | undefined> {
    await this.ready()
    return this.byId.get(id)
  }

  /** The record of the worktree at `path` (spelled as it was made; letter case ignored on Windows and macOS). */
  async atPath(path: string): Promise<WorktreeRecord | undefined> {
    await this.ready()
    const id = this.byPath.get(fold(path))
    return id ? this.byId.get(id) : undefined
  }

  /** The records of worktrees a thread owns: its own and its workflow agents'. A subagent owns its own under its id. */
  async ownedByThread(profileId: string, threadId: string): Promise<WorktreeRecord[]> {
    await this.ready()
    return [...this.byOwner.get(`thread:${profileId}:${threadId}`) ?? []].map((id) => this.byId.get(id)!).filter(Boolean)
  }

  /** The records of worktrees a deleted thread left (`handToDeletedThread`). */
  async ownedByDeletedThread(profileId: string, threadId: string): Promise<WorktreeRecord[]> {
    await this.ready()
    return [...this.byOwner.get(`deleted:${profileId}:${threadId}`) ?? []].map((id) => this.byId.get(id)!).filter(Boolean)
  }

  async ownedByDispatch(profileId: string, jobId: string): Promise<WorktreeRecord[]> {
    await this.ready()
    return [...this.byOwner.get(`dispatch:${profileId}:${jobId}`) ?? []].map((id) => this.byId.get(id)!).filter(Boolean)
  }

  /**
   * Records a worktree its maker just made: live, last used now. A record already at that path (a worktree made again
   * where it was, a restore) is brought up to date and keeps its id and its "Keep ready".
   */
  async register(made: WorktreeMade, now = Date.now()): Promise<WorktreeRecord> {
    await this.ready()
    const existing = this.byPath.get(fold(made.path))
    const previous = existing ? this.byId.get(existing) : undefined
    const record: WorktreeRecord = {
      schemaVersion: 1,
      id: previous?.id ?? randomUUID(),
      path: made.path,
      repositoryId: made.repositoryId,
      branch: made.branch,
      owner: made.owner,
      lastUsedAt: new Date(now).toISOString(),
      keepReady: previous?.keepReady ?? false,
      state: { kind: 'live' }
    }
    await this.write(record)
    return record
  }

  /** Stamps the worktree at `path` as used at `now` (Mousse handed it to a turn, or got it back). */
  async touch(path: string, now = Date.now()): Promise<void> {
    await this.ready()
    const id = this.byPath.get(fold(path))
    if (id) await this.stamp(id, now)
  }

  /** Stamps the worktrees a thread works in as its own (its worktree, or a subagent's own) as used at `now`. */
  async touchThread(profileId: string, threadId: string, now = Date.now()): Promise<void> {
    for (const record of await this.ownedByThread(profileId, threadId)) {
      if (record.owner.kind === 'thread' || record.owner.kind === 'subagent') await this.stamp(record.id, now)
    }
  }

  /**
   * Changes the record's state when it is still one of `from` (and the record is the same worktree): undefined when it
   * was not, so a change made meanwhile stands. Returns the record as written.
   */
  async changeState(id: string, from: ReadonlyArray<WorktreeState['kind']>, state: WorktreeState): Promise<WorktreeRecord | undefined> {
    await this.ready()
    let written: WorktreeRecord | undefined
    await this.update(id, (current) => from.includes(current.state.kind) ? (written = { ...current, state }) : undefined)
    return written
  }

  /**
   * Hands the worktrees of thread `threadId` (its own, a subagent's under the subagent's id, and its workflow agents') to
   * the deleted thread `deleted`, one write per record, whatever state each is in. A record already handed over stays as
   * it is. Returns the records handed over now.
   */
  async handToDeletedThread(profileId: string, threadId: string, deleted: { threadId: string; name: string }): Promise<WorktreeRecord[]> {
    const handed: WorktreeRecord[] = []
    for (const record of await this.ownedByThread(profileId, threadId)) {
      await this.update(record.id, (current) => {
        if (current.owner.kind === 'dispatch' || current.owner.kind === 'deleted-thread' || current.owner.kind === 'folder' || current.owner.profileId !== profileId || current.owner.threadId !== threadId) return undefined
        const next: WorktreeRecord = { ...current, owner: { kind: 'deleted-thread', profileId, threadId: deleted.threadId, name: deleted.name, previous: current.owner } }
        handed.push(next)
        return next
      })
    }
    return handed
  }

  /** The record as held now, without waiting: for a check that must not await (right before a rename). Undefined before the list is read. */
  peek(id: string): WorktreeRecord | undefined {
    return this.byId.get(id)
  }

  /** Marks the worktree "Keep ready" (never trimmed or removed), or clears it. */
  async setKeepReady(id: string, keepReady: boolean): Promise<WorktreeRecord | undefined> {
    await this.ready()
    await this.update(id, (current) => current.keepReady === keepReady ? undefined : { ...current, keepReady })
    return this.byId.get(id)
  }

  /**
   * The dispatch job `jobId` ended: its worktrees are due at once, and storage cleanup saves and deletes them, as it does a
   * deleted thread's (`StorageCleanupService.deletedPhase`). A record already marked keeps the time it was marked.
   */
  async endDispatch(profileId: string, jobId: string, now = Date.now()): Promise<WorktreeRecord[]> {
    const ended: WorktreeRecord[] = []
    for (const record of await this.ownedByDispatch(profileId, jobId)) {
      await this.update(record.id, (current) => {
        if (current.owner.kind !== 'dispatch' || current.owner.endedAt) return undefined
        const next: WorktreeRecord = { ...current, owner: { ...current.owner, endedAt: new Date(now).toISOString() } }
        ended.push(next)
        return next
      })
    }
    return ended
  }

  /**
   * Records as lost a worktree Mousse made that has no record and whose folder is gone while its drive and folder root
   * are there (one an older version retired, or a folder deleted by hand before the list): its thread brings it back
   * from its latest turn snapshot. Returns the record at the path, or undefined when the folder is there or out of reach
   * (rule 6), which records nothing.
   */
  async recordLost(made: WorktreeMade, now = Date.now()): Promise<WorktreeRecord | undefined> {
    await this.ready()
    const known = this.byPath.get(fold(made.path))
    if (known) return this.byId.get(known)
    const state = await new DiskView(this.home).stateOf(made.path, { kind: 'live' }, now)
    if (state?.kind !== 'lost') return undefined
    const raced = this.byPath.get(fold(made.path))
    if (raced) return this.byId.get(raced)
    const record: WorktreeRecord = { schemaVersion: 1, id: randomUUID(), path: made.path, repositoryId: made.repositoryId, branch: made.branch, owner: made.owner, lastUsedAt: new Date(now).toISOString(), keepReady: false, state }
    await this.write(record)
    return record
  }

  /**
   * Takes the record of a worktree off the list once it is gone with no work left to bring back: a worktree nobody
   * claimed whose save held nothing (`releaseUnusedWorktreeAsync`), or a save the person forgot on the Storage page.
   */
  async forget(id: string): Promise<void> {
    await this.ready()
    const record = this.byId.get(id)
    if (!record) return
    this.byId.delete(id)
    if (this.byPath.get(fold(record.path)) === id) this.byPath.delete(fold(record.path))
    this.byOwner.get(ownerKey(record.owner))?.delete(id)
    const file = join(this.folder, `${id}.json`)
    const removed = (this.writing.get(id) ?? Promise.resolve()).catch(() => undefined).then(() => rm(file, { force: true }))
    this.writing.set(id, removed)
    void removed.finally(() => { if (this.writing.get(id) === removed) this.writing.delete(id) }).catch(() => undefined)
    await removed
  }

  /**
   * One profile's way to tell whether a worktree is in use now (a turn, queued messages, an open question, a terminal, a
   * command, another thread working in it, a project folder inside it). The list is the installation's, so every live
   * profile adds one; the returned function takes it away when the profile closes.
   */
  addUseCheck(profileId: string, check: (record: WorktreeRecord) => string | undefined): () => void {
    this.useChecks.set(profileId, check)
    return () => { if (this.useChecks.get(profileId) === check) this.useChecks.delete(profileId) }
  }

  /** Why the worktree is in use now in any live profile, or undefined. A check that fails counts as in use. */
  inUse(record: WorktreeRecord): string | undefined {
    for (const check of this.useChecks.values()) {
      try { const reason = check(record); if (reason) return reason }
      catch (error) { return (error as Error).message }
    }
    return undefined
  }

  /** Why any live profile uses the folder at `path` that no record names (a folder Mousse did not make), or undefined. */
  pathInUse(path: string): string | undefined {
    return this.inUse({ schemaVersion: 1, id: '', path, repositoryId: '', branch: '', owner: { kind: 'folder', profileId: '', threadId: '', name: '' }, lastUsedAt: new Date(0).toISOString(), keepReady: false, state: { kind: 'live' } })
  }

  /**
   * Whether `folder` is in a worktree being deleted now. A delete says so on its record before it looks for what uses
   * the folder ({@link inUse}), so what starts there right after this answers is always seen by one or the other. The
   * folder it is moved to before its files go counts too.
   */
  leaving(folder: string): boolean {
    const at = canonicalPathSync(folder)
    return [...this.byId.values()].some(({ path, state }) => state.kind === 'sweeping' && [path, state.aside].some((root) => pathWithin(canonicalPathSync(root), at)))
  }

  /** The worktree at `path` is on `branch` now (Mousse renamed the branch it made). */
  async renameBranch(path: string, branch: string): Promise<void> {
    await this.ready()
    const id = this.byPath.get(fold(path))
    if (id) await this.update(id, (current) => current.branch === branch ? undefined : { ...current, branch })
  }

  /**
   * Compares every record with the disk once, a slice at a time so the service keeps answering. `adopt` first adds the
   * worktrees older versions made that have no record: every thread's and subagent's named by a `workspace.json` in any
   * profile, and every workflow agent's named by its record. Only those whose folder is there and registered by Git as a
   * worktree of that repository, or whose drive or folder root is not there (rule 6), get one: a folder already gone
   * leaves nothing to manage, and a folder Git does not register (one a provision found occupied and refused, say) is not
   * Mousse's. An unfinished provision is skipped. That reads each thread's folder once, so it runs at start; without it
   * the work follows the worktrees only.
   *
   * A record whose folder is there is live (a trimmed one stays trimmed). One whose folder is gone becomes lost, unless
   * its drive or its worktree folder root is not there: then it is left as it is.
   */
  async check(options: { adopt?: boolean; stopping?: () => boolean; now?: () => number } = {}): Promise<WorktreeCheckReport> {
    const started = performance.now()
    const stopping = options.stopping ?? (() => false)
    const now = options.now ?? Date.now
    await this.ready()
    const pace = pacer()
    const report: WorktreeCheckReport = { records: 0, adopted: 0, goneBeforeAdoption: 0, notRegistered: 0, live: 0, trimmed: 0, saved: 0, sweeping: 0, lost: 0, unchanged: 0, changed: 0, ms: 0 }
    const disk = new DiskView(this.home)
    const seen = new Set<string>()
    const count = (state: WorktreeState | undefined): void => { if (state) report[state.kind]++; else report.unchanged++ }
    if (options.adopt) {
      for await (const found of madeWorktrees(this.home, pace, stopping)) {
        if (stopping()) break
        const id = this.byPath.get(fold(found.path))
        const current = id ? this.byId.get(id) : undefined
        if (current) {
          // Kept current from the thread's own record: the branch a rename an older version made settled on.
          if (found.branch && current.branch !== found.branch && sameOwner(current.owner, found.owner)) {
            await this.update(current.id, (latest) => ({ ...latest, branch: found.branch })).catch(logWriteFailure)
          }
          continue
        }
        const state = await disk.stateOf(found.path, { kind: 'live' }, now())
        if (state?.kind === 'lost') { report.goneBeforeAdoption++; await pace(); continue }
        if (state && !await registeredWith(found.path, found.repositoryId)) { report.notRegistered++; await pace(); continue }
        const record: WorktreeRecord = {
          schemaVersion: 1,
          id: randomUUID(),
          path: found.path,
          repositoryId: found.repositoryId,
          branch: found.branch,
          owner: found.owner,
          lastUsedAt: found.lastUsedAt ?? new Date(now()).toISOString(),
          keepReady: false,
          // A folder whose drive is not there is taken as it was made; the next check that finds the drive decides.
          state: state ?? { kind: 'live' }
        }
        // The same path may have been registered while the disk was read.
        if (this.byPath.has(fold(found.path))) continue
        seen.add(record.id)
        await this.write(record).catch(logWriteFailure)
        report.adopted++
        count(state)
        await pace()
      }
    }
    for (const before of [...this.byId.values()]) {
      if (stopping()) break
      if (seen.has(before.id)) continue
      // A saved worktree has no folder to compare, and one being swept is finished by its profile (`finishSweeps`).
      if (before.state.kind === 'saved' || before.state.kind === 'sweeping') { report[before.state.kind]++; continue }
      const state = await disk.stateOf(before.path, before.state, now())
      count(state)
      // Written only when it changed, onto the record as it is now; one moved or changed state meanwhile is left as it is.
      if (state && state.kind !== before.state.kind) {
        const changed = this.update(before.id, (latest) => latest.path === before.path && latest.state.kind === before.state.kind ? { ...latest, state } : undefined)
        if (await changed.catch((error: unknown) => { logWriteFailure(error); return true })) report.changed++
      }
      await pace()
    }
    report.records = this.byId.size
    report.ms = Math.round(performance.now() - started)
    return report
  }

  /**
   * Compares one live or trimmed record with the disk now, as the start-up check does: a folder that is gone while its
   * drive and folder root are there makes it lost. Returns the record as it is after.
   */
  async observe(id: string, now = Date.now()): Promise<WorktreeRecord | undefined> {
    await this.ready()
    const before = this.byId.get(id)
    if (!before || (before.state.kind !== 'live' && before.state.kind !== 'trimmed')) return before
    const state = await new DiskView(this.home).stateOf(before.path, before.state, now)
    if (state?.kind === 'lost') await this.update(id, (latest) => latest.state.kind === before.state.kind && latest.path === before.path ? { ...latest, state } : undefined)
    return this.byId.get(id)
  }

  /** {@link check} with adoption, once for this list however many profiles start. */
  checkAtStart(options: { stopping?: () => boolean } = {}): Promise<WorktreeCheckReport> {
    this.startCheck ??= this.check({ adopt: true, ...options })
    return this.startCheck
  }

  /** A trimmed worktree that is used is live again: what works in it installs its packages and builds anew. */
  private async stamp(id: string, now: number): Promise<void> {
    await this.update(id, (latest) => {
      const lastUsedAt = new Date(now).toISOString()
      if (latest.state.kind === 'trimmed') return { ...latest, lastUsedAt, state: { kind: 'live' } }
      return now - Date.parse(latest.lastUsedAt) < TOUCH_EVERY_MS ? undefined : { ...latest, lastUsedAt }
    })
  }

  /**
   * Changes a record from what it holds now: `change` reads the current record and returns the next one (or undefined
   * to leave it), and the write follows with nothing awaited in between, so changes made meanwhile are never written over.
   */
  private async update(id: string, change: (current: WorktreeRecord) => WorktreeRecord | undefined): Promise<boolean> {
    const current = this.byId.get(id)
    const next = current && change(current)
    if (next) await this.write(next)
    return Boolean(next)
  }

  /**
   * Keeps the record at once, so whatever reads or changes it next sees it, then writes its file after any write of it
   * still under way. A write that fails is logged by the caller; the next change of the record, or the next start's
   * adoption, writes it again.
   */
  private write(record: WorktreeRecord): Promise<void> {
    this.keep(record)
    const file = join(this.folder, `${record.id}.json`)
    const written = (this.writing.get(record.id) ?? Promise.resolve()).catch(() => undefined).then(() => atomicWriteJsonAsync(file, record))
    this.writing.set(record.id, written)
    void written.finally(() => { if (this.writing.get(record.id) === written) this.writing.delete(record.id) }).catch(() => undefined)
    return written
  }

  private keep(record: WorktreeRecord): void {
    const previous = this.byId.get(record.id)
    if (previous) {
      if (this.byPath.get(fold(previous.path)) === previous.id) this.byPath.delete(fold(previous.path))
      this.byOwner.get(ownerKey(previous.owner))?.delete(previous.id)
    }
    // A path names one record: one made again at a path another record names takes the path over.
    const other = this.byPath.get(fold(record.path))
    if (other && other !== record.id) {
      const replaced = this.byId.get(other)
      this.byId.delete(other)
      if (replaced) this.byOwner.get(ownerKey(replaced.owner))?.delete(other)
    }
    this.byId.set(record.id, record)
    this.byPath.set(fold(record.path), record.id)
    const key = ownerKey(record.owner)
    let owned = this.byOwner.get(key)
    if (!owned) this.byOwner.set(key, (owned = new Set()))
    owned.add(record.id)
  }

  private async load(): Promise<void> {
    let names: string[] = []
    try { names = await readdir(this.folder) } catch { return }
    const pace = pacer()
    const records: WorktreeRecord[] = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -'.json'.length)
      try {
        const value = JSON.parse(await readFile(join(this.folder, name), 'utf8')) as unknown
        if (validRecord(value, id)) records.push(value)
        else console.warn('[worktrees] a worktree record could not be read; it is left as it is', { file: name })
      } catch { console.warn('[worktrees] a worktree record could not be read; it is left as it is', { file: name }) }
      await pace()
    }
    // Two records naming one path: the one used last stands in memory (both files stay).
    records.sort((a, b) => Date.parse(a.lastUsedAt) - Date.parse(b.lastUsedAt))
    for (const record of records) this.keep(record)
  }
}

/** A record the check could not write is logged; the check goes on. */
function logWriteFailure(error: unknown): void {
  console.warn('[worktrees] a worktree record could not be written', { error: error instanceof Error ? error.message : String(error) })
}

/** Whether Git registers the folder at `path` as a linked worktree of the repository `repositoryId` (read from its files). */
async function registeredWith(path: string, repositoryId: string): Promise<boolean> {
  const registration = await worktreeRegistrationOf(path)
  return !('problem' in registration) && registration.repositoryId === repositoryId
}

function sameOwner(a: WorktreeOwner, b: WorktreeOwner): boolean {
  return a.kind === b.kind && ownerKey(a) === ownerKey(b)
}

/**
 * What the disk says of a record's folder, for one check. Whether a chosen worktree folder is connected is asked once per
 * folder, only reading (`folderConnectedReadOnly`): nothing is made on an unplugged drive's empty mount point.
 */
class DiskView {
  private readonly connected = new Map<string, Promise<boolean>>()

  constructor(private readonly home: string) {}

  /** The state the record's folder shows, or undefined to leave the record as it is. */
  async stateOf(path: string, current: WorktreeState, now: number): Promise<WorktreeState | undefined> {
    const folder = chosenFolderHolding(path)
    if (folder) {
      let connected = this.connected.get(folder)
      if (!connected) this.connected.set(folder, (connected = folderConnectedReadOnly(folder)))
      if (!await connected) return undefined
    }
    let present: boolean
    try {
      present = (await lstat(path)).isDirectory()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined
      present = false
    }
    if (present) return current.kind === 'trimmed' ? current : { kind: 'live' }
    // Mousse's own folder is on the installation home's drive, and a connected chosen folder was checked above. A folder
    // no open profile names (a profile not started yet, an old layout) counts as on a drive that is there only while the
    // folder that holds the worktree is.
    if (!folder && !inside(this.home, path)) {
      const parent = await stat(dirname(path)).then((entry) => entry.isDirectory(), () => false)
      if (!parent) return undefined
    }
    return current.kind === 'lost' ? current : { kind: 'lost', at: new Date(now).toISOString() }
  }
}

/** A worktree an older version made, as its owner's record names it. */
interface MadeWorktree extends WorktreeMade { lastUsedAt?: string }

/** The installation's profiles: each one's id and folder. An installation from before profiles is its own one profile. */
async function profilesOf(home: string): Promise<Array<{ id: string; home: string }>> {
  try {
    const manifest = JSON.parse(await readFile(join(home, 'installation.json'), 'utf8')) as { profiles?: Array<{ id?: unknown; rootRelativePath?: unknown }> }
    const profiles: Array<{ id: string; home: string }> = []
    for (const entry of manifest.profiles ?? []) {
      if (!text(entry.id)) continue
      const root = resolve(home, text(entry.rootRelativePath) ? entry.rootRelativePath : join('profiles', entry.id))
      if (inside(home, root)) profiles.push({ id: entry.id, home: root })
    }
    return profiles
  } catch {
    const manifest = await readFile(join(home, 'lifecycle', 'manifest.json'), 'utf8').then((value) => JSON.parse(value) as { profileId?: unknown }, () => undefined)
    return [{ id: text(manifest?.profileId) ? manifest!.profileId : 'default', home }]
  }
}

/**
 * The profile a thread's folder belongs to: `<home>/profiles/<profile>/…`, or the installation's one profile when it is
 * from before profiles.
 */
export function profileIdOfThreadFolder(home: string, threadDirectory: string): string | undefined {
  const parts = relative(resolve(home), resolve(threadDirectory)).split(/[\\/]/)
  return parts[0] === 'profiles' && parts[1] && !parts.includes('..') ? parts[1] : undefined
}

/** The thread's or subagent's owner of the worktree its folder's `meta.json` describes. */
async function threadOwnerOf(threadDirectory: string, profileId: string, threadId: string): Promise<{ owner: WorktreeOwner; updatedAt?: string }> {
  try {
    const meta = JSON.parse(await readFile(join(threadDirectory, 'meta.json'), 'utf8')) as { lineage?: { relationship?: unknown; parentThreadId?: unknown }; updatedAt?: unknown }
    const updatedAt = isoTime(meta.updatedAt)
    if (meta.lineage?.relationship === 'subagent' && text(meta.lineage.parentThreadId)) {
      return { owner: { kind: 'subagent', profileId, threadId, parentThreadId: meta.lineage.parentThreadId }, ...(updatedAt ? { updatedAt } : {}) }
    }
    return { owner: { kind: 'thread', profileId, threadId }, ...(updatedAt ? { updatedAt } : {}) }
  } catch {
    return { owner: { kind: 'thread', profileId, threadId } }
  }
}

/** A thread's or subagent's worktree, as `ThreadWorkspaceManager` records it when it makes one. */
export async function threadWorktreeMade(input: { home: string; threadDirectory: string; threadId: string; path: string; repositoryId: string; branch: string }): Promise<WorktreeMade> {
  const profileId = profileIdOfThreadFolder(input.home, input.threadDirectory) ?? (await profilesOf(input.home))[0]?.id ?? 'default'
  const { owner } = await threadOwnerOf(input.threadDirectory, profileId, input.threadId)
  return { path: input.path, repositoryId: input.repositoryId, branch: input.branch, owner }
}

/**
 * Every worktree the installation's records say Mousse made: each thread's and subagent's `workspace.json` (found from
 * the profile's lifecycle records, wherever the thread's folder is now), and each workflow agent's record. Project-folder
 * threads have no worktree (`project-folder.json`), so none is found for them. Dispatch jobs keep theirs in the Net
 * database; they are not adopted.
 */
async function* madeWorktrees(home: string, pace: () => Promise<void>, stopping: () => boolean): AsyncGenerator<MadeWorktree> {
  for (const profile of await profilesOf(home)) {
    const tasks = join(profile.home, 'lifecycle', 'tasks')
    let names: string[] = []
    try { names = await readdir(tasks) } catch { /* A profile with no threads yet. */ }
    for (const name of names) {
      if (stopping()) return
      await pace()
      if (!name.endsWith('.json')) continue
      let location: string | undefined
      let threadId: string | undefined
      try {
        const task = JSON.parse(await readFile(join(tasks, name), 'utf8')) as { taskId?: unknown; location?: unknown }
        if (text(task.taskId) && text(task.location) && isAbsolute(task.location)) { location = task.location; threadId = task.taskId }
      } catch { continue }
      if (!location || !threadId) continue
      let workspace: { kind?: unknown; threadId?: unknown; worktreePath?: unknown; repositoryId?: unknown; branch?: unknown; lastVerifiedAt?: unknown; lifecycle?: unknown } | undefined
      try {
        workspace = JSON.parse(await readFile(join(location, 'workspace.json'), 'utf8')) as typeof workspace
      } catch { continue }
      // An unfinished provision may name a folder it found occupied and refused: its thread's next turn settles it.
      if (!workspace || workspace.kind !== undefined || workspace.lifecycle === 'provisioning' || !text(workspace.worktreePath) || !isAbsolute(workspace.worktreePath) || !text(workspace.repositoryId)) continue
      const { owner, updatedAt } = await threadOwnerOf(location, profile.id, text(workspace.threadId) ? workspace.threadId : threadId)
      const lastUsedAt = updatedAt ?? isoTime(workspace.lastVerifiedAt)
      yield { path: workspace.worktreePath, repositoryId: workspace.repositoryId, branch: typeof workspace.branch === 'string' ? workspace.branch : '', owner, ...(lastUsedAt ? { lastUsedAt } : {}) }
    }
    const workflows = join(profile.home, 'workflow-agent-bindings', 'workspaces')
    let records: string[] = []
    try { records = await readdir(workflows) } catch { /* No workflow agents. */ }
    for (const name of records) {
      if (stopping()) return
      await pace()
      if (!name.endsWith('.json')) continue
      try {
        const path = join(workflows, name)
        const record = JSON.parse(await readFile(path, 'utf8')) as { kind?: unknown; profileId?: unknown; threadId?: unknown; worktreePath?: unknown; repositoryId?: unknown; branch?: unknown; lifecycle?: unknown }
        if (record.kind !== 'git-worktree' || record.lifecycle !== 'ready' || !text(record.threadId) || !text(record.worktreePath) || !isAbsolute(record.worktreePath) || !text(record.repositoryId)) continue
        const written = (await stat(path)).mtime.toISOString()
        yield {
          path: record.worktreePath,
          repositoryId: record.repositoryId,
          branch: typeof record.branch === 'string' ? record.branch : '',
          owner: { kind: 'workflow', profileId: text(record.profileId) ? record.profileId : profile.id, threadId: record.threadId, agentId: basename(record.worktreePath) },
          lastUsedAt: written
        }
      } catch { /* An unreadable record is not adopted. */ }
    }
  }
}

/**
 * When the worktree was last used, as milliseconds since the epoch: the newest of the record's stamp (Mousse handed it
 * out or got it back), Git activity in it (its index or HEAD log changed, read from its own Git folder), and the newest
 * change among the files Git lists as changed or untracked. The check reads Git without taking its index lock, so it
 * never counts as activity itself. What cannot be read counts for nothing.
 */
export async function worktreeLastUsed(record: Pick<WorktreeRecord, 'path' | 'lastUsedAt'>): Promise<number> {
  let newest = Date.parse(record.lastUsedAt) || 0
  const changed = (time: number): void => { if (time > newest) newest = time }
  const registration = await worktreeRegistrationOf(record.path)
  if (!('problem' in registration)) {
    for (const file of [join(registration.adminDir, 'index'), join(registration.adminDir, 'logs', 'HEAD')]) {
      const entry = await stat(file).catch(() => undefined)
      if (entry) changed(entry.mtimeMs)
    }
  }
  let listing = ''
  try {
    const run = await runReadOnlyGitAsync(record.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'])
    if (run.status === 0) listing = run.stdout
  } catch { /* Git could not run there: no file counts. */ }
  const pace = pacer()
  let looked = 0
  for (const entry of listing.split('\0')) {
    // "XY path": the status letters, a space, then the path from the worktree's top.
    if (entry.length < 4 || looked++ >= STATUS_FILE_LIMIT) continue
    const file = await lstat(join(record.path, entry.slice(3))).catch(() => undefined)
    if (file) changed(file.mtimeMs)
    await pace()
  }
  return newest
}

const lists = new Map<string, WorktreeList>()

/** The installation's one worktree list (by its home), shared by every profile and every maker. */
export function worktreeListFor(home: string = getMousseHomeDir()): WorktreeList {
  const key = fold(home)
  let list = lists.get(key)
  if (!list) lists.set(key, (list = new WorktreeList(resolve(home))))
  return list
}

/** Records a worktree its maker just made. A record that cannot be written is logged; the start-up check adds it later. */
export async function recordWorktreeMade(home: string, made: WorktreeMade | (() => Promise<WorktreeMade>)): Promise<void> {
  try {
    await worktreeListFor(home).register(typeof made === 'function' ? await made() : made)
  } catch (error) {
    console.warn('[worktrees] a new worktree could not be added to the worktree list', { error: error instanceof Error ? error.message : String(error) })
  }
}

/** Stamps a worktree as used, in the background; a stamp that cannot be written is logged. */
export function noteWorktreeUsed(home: string, path: string): void {
  void worktreeListFor(home).touch(path).catch((error: unknown) => {
    console.warn('[worktrees] a worktree could not be stamped as used', { error: error instanceof Error ? error.message : String(error) })
  })
}
