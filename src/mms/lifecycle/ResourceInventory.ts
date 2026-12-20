import { createHash } from 'node:crypto'
import { disconnectedWorktreeFolder, driveNotConnectedText } from '../worktree/worktreeLayout'
import { existsSync, lstatSync, readFileSync, readdirSync, realpath as realpathCallback } from 'node:fs'
import { access, lstat, readdir, readFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { worktreeListFor } from '../worktree/WorktreeList'
import { promisify } from 'node:util'
import type { LifecycleResource, ResourceInventorySnapshot, ResourceSource, RetentionClaimKind, TaskLifecycleRecord } from '../../shared/resourceLifecycle'
import { assertLifecyclePath, assertLifecyclePathAsync, currentLifecyclePassScope, LifecyclePassScope, noteLifecycleExists, noteLifecycleRead, noteLifecycleValue, ResourceLifecycleStore, validateResourceInventory, withLifecyclePassScope } from './ResourceLifecycleStore'
import { canonicalJson, sha256Hex } from '../../shared/agents/hashes'
import { lifecycleReadAsync, WorktreeRetirementService, type WorktreeReconstructionManifest } from './WorktreeRetirementService'
import { standardLinkedWorktreeAsync, trustedCheckoutsAsync, verifyPinsAsync, worktreeGitVersion, type StandardWorktree } from './worktreeFacts'
import { expiredReceiptIdsFromJournal } from '../actions/UndoRetentionService'
import { namedEpisodeClaims } from '../agents/namedEpisodeClaims'
import { AgentEpisodeStore } from '../agents/AgentEpisodeStore'
import { ThreadJournal, type ThreadJournalRecord } from '../data/ThreadJournal'
import { settlesItself } from '../../shared/resourceLifecycle'
import { canonicalPathAsync, comparablePath, gitCommonDirAsync } from './canonicalPath'
import { checkRepoPrograms } from '../git/repoPrograms'
import { repositoryKeyOf } from '../git/RepositoryIdentity'
import { findListedWorktreeAsync } from './worktreeRegistry'
import { DURABLE_SESSION_RECORD, prefetchThreadLifecycleRecords, readThreadLifecycleRecordsSync, readThreadRecordSync, threadLifecycleRecordsKept, threadRecordFile, threadRecordPath, type PrefetchedLifecycleRecords } from '../data/threadRecords'
import { THREAD_DB_FILE } from '../data/threadDb/threadDbEngine'
import { threadDbWriteCount } from '../data/threadDb/threadDbClient'

type JsonObject = Record<string, unknown>
const object = (value: unknown): JsonObject | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined
const rows = (value: unknown): JsonObject[] => Array.isArray(value) ? value.map(object).filter((row): row is JsonObject => Boolean(row)) : []
const text = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined
const digest = (value: string): string => createHash('sha256').update(value).digest('hex')

/**
 * A thread's database, as the read log of the pass running now sees it (`LifecycleReadLog`): its file, its write-ahead
 * log (where SQLite writes first) and how many times this process wrote it (`threadDbWriteCount`).
 */
function noteThreadDatabase(location: string): void {
  noteLifecycleRead(join(location, THREAD_DB_FILE))
  noteLifecycleRead(join(location, `${THREAD_DB_FILE}-wal`))
  noteLifecycleValue(`thread-db-writes\0${resolve(location)}`, () => String(threadDbWriteCount(location)))
}

/**
 * What a step of an ownership pass may hand its runner: a thread database whose lifecycle records it reads next. A
 * runner that can wait (`runYielding`, {@link buildResourceInventory}) reads them on the read worker first
 * ({@link LifecycleRecordsAhead.read}), and the step takes that read while the database is unchanged since. A runner
 * that can't ignores it, and the step reads them itself on the write worker, waiting behind every write sent before.
 */
export class LifecycleRecordsAhead {
  prefetched?: PrefetchedLifecycleRecords
  /** Whether the runner waited for the read, letting anything else (a folder swapped for a link) run meanwhile. */
  waited = false
  constructor(readonly location: string) {}
  async read(): Promise<void> {
    this.waited = true
    this.prefetched = await prefetchThreadLifecycleRecords(this.location).catch(() => undefined)
  }
}

/** One step of an ownership pass: nothing, or records to read ahead (`LifecycleRecordsAhead`). */
export type OwnershipStep = LifecycleRecordsAhead | void

export interface ResourceInventoryOptions {
  /** Additional known source containers; never walk browser caches or repository files. */
  sourceRoots?: string[]
  /** The caller removes only private chat data. Shared profile records are outside that operation. */
  threadLocal?: boolean
  /**
   * The caller leaves the task's worktrees where they are (a delete that keeps the work): they are listed but not
   * verified, so a missing checkout, a drive that is not connected or a broken `.git` blocks nothing.
   */
  keepWork?: boolean
}

/**
 * What ownership reads outside Mousse's own records: whether a checkout is there, whether it is the registered worktree
 * its record says it is (with Git, and the reconstruction pins of one that is absent), and what an old data folder
 * inside a project folder holds. These are read without blocking ({@link readOwnershipFacts}); the records themselves,
 * which are Mousse's own files, are then read synchronously and answered from these facts.
 */
export class OwnershipFacts {
  constructor(readonly admission = false) {}
  readonly present = new Map<string, boolean>()
  /** The reason a worktree could not be verified, or undefined when it was; keyed by {@link worktreeKey}. */
  readonly worktrees = new Map<string, string | undefined>()
  readonly legacy = new Map<string, LegacyScan>()
  /** Real paths (`canonicalPathAsync`), for comparing what two records name. */
  readonly canonical = new Map<string, string>()
  /** The real Git common directory a checkout points at now (`gitCommonDirAsync`), or null when it can't be told. */
  readonly commonDirs = new Map<string, string | null>()
  /** Each fact read, by its key, so the facts of one repository can be read again (`rereadRepositoryFacts`). */
  readonly read = new Map<string, OwnershipNeed>()
  /** Which discovery read them (`discoverOwnershipFacts`); 0 for facts read on their own. */
  generation = 0

  /** A copy whose facts can be read again or added to without changing these. */
  copy(): OwnershipFacts {
    const copy = new OwnershipFacts(this.admission)
    for (const [key, value] of this.present) copy.present.set(key, value)
    for (const [key, value] of this.worktrees) copy.worktrees.set(key, value)
    for (const [key, value] of this.legacy) copy.legacy.set(key, value)
    for (const [key, value] of this.canonical) copy.canonical.set(key, value)
    for (const [key, value] of this.commonDirs) copy.commonDirs.set(key, value)
    for (const [key, value] of this.read) copy.read.set(key, value)
    copy.generation = this.generation
    return copy
  }
}

/** What scanning an old `.mousse/.data` folder inside a project found, in the order the scan met it. */
export interface LegacyScan {
  /** Paths the scan visited, for the shared bound on ownership discovery. */
  visited: number
  /** Each task metadata file found, with the id it names (absent when unreadable or nameless). */
  metas: Array<{ path: string; id?: string }>
  /** What stopped the scan (a link, a folder too deep), after the metas found before it. */
  error?: string
}

export type OwnershipNeed =
  | { kind: 'present'; path: string }
  | { kind: 'worktree'; store: ResourceLifecycleStore; path: string; branch?: string; repository?: string }
  | { kind: 'legacy'; root: string }
  | { kind: 'canonical'; path: string }
  | { kind: 'common-dir'; path: string }

/** How the synchronous pass answers what it reads outside Mousse's records. */
export interface OwnershipReads {
  present(path: string): boolean
  worktree(store: ResourceLifecycleStore, path: string, branch: string | undefined, repository: string | undefined): string | undefined
  legacy(root: string): LegacyScan
  /** The real path of `path`. One the facts do not cover is never guessed: the final pass throws. */
  canonical(path: string): string
  /** The real Git common directory checkout `path` points at now, or undefined when it can't be told. */
  commonDir(path: string): string | undefined
  /** Facts the pass needed and did not have: a blocker each, so ownership is never decided on a guess. */
  readonly missing: string[]
  /** True once a collecting pass already recorded missing facts and its inventory will be discarded. */
  collectingOnly?(): boolean
}

/** An absent checkout is verified against its own profile's reconstruction manifests, so the profile is part of the key. */
export function worktreeKey(store: Pick<ResourceLifecycleStore, 'root'>, path: string, branch: string | undefined, repository: string | undefined): string {
  return `${store.root}\0${path}\0${branch}\0${repository}`
}

const EMPTY_LEGACY: LegacyScan = { visited: 0, metas: [] }

/** Answers from `facts`, noting what is missing in `needs`; for a first pass whose result is thrown away. */
export function collectingReads(facts: OwnershipFacts, needs: OwnershipNeed[]): OwnershipReads {
  return {
    missing: [],
    collectingOnly: () => needs.length > 0,
    present: (path) => {
      if (facts.present.has(path)) return facts.present.get(path)!
      needs.push({ kind: 'present', path })
      return true
    },
    worktree: (store, path, branch, repository) => {
      const key = worktreeKey(store, path, branch, repository)
      if (facts.worktrees.has(key)) return facts.worktrees.get(key)
      needs.push({ kind: 'worktree', store, path, branch, repository })
      return undefined
    },
    legacy: (root) => {
      if (facts.legacy.has(root)) return facts.legacy.get(root)!
      needs.push({ kind: 'legacy', root })
      return EMPTY_LEGACY
    },
    canonical: (path) => {
      if (facts.canonical.has(path)) return facts.canonical.get(path)!
      needs.push({ kind: 'canonical', path })
      return resolve(path)
    },
    commonDir: (path) => {
      if (facts.commonDirs.has(path)) return facts.commonDirs.get(path) ?? undefined
      needs.push({ kind: 'common-dir', path })
      return undefined
    }
  }
}

/**
 * Answers from `facts` only. A fact that is missing (the records changed since the facts were read) fails closed;
 * `missed` hears of each, so a caller can read the facts again and retry instead of keeping on the stand-in.
 */
export function finalReads(facts: OwnershipFacts, missed?: (what: string) => void): OwnershipReads {
  const missing: string[] = []
  const changed = (what: string, reported = what) => { missed?.(reported); return `Ownership of ${what} changed while it was being read; try again` }
  return {
    missing,
    present: (path) => {
      if (facts.present.has(path)) return facts.present.get(path)!
      missing.push(changed(path))
      return true
    },
    worktree: (store, path, branch, repository) => {
      const key = worktreeKey(store, path, branch, repository)
      if (facts.worktrees.has(key)) return facts.worktrees.get(key)
      return `Unverified worktree ${path}: ${changed('it', path)}`
    },
    legacy: (root) => {
      if (facts.legacy.has(root)) return facts.legacy.get(root)!
      return { ...EMPTY_LEGACY, error: changed(root) }
    },
    canonical: (path) => {
      if (facts.canonical.has(path)) return facts.canonical.get(path)!
      throw new Error(changed(path))
    },
    commonDir: (path) => {
      if (!facts.commonDirs.has(path)) throw new Error(changed(path))
      return facts.commonDirs.get(path) ?? undefined
    }
  }
}

const realpathLikeSync = promisify(realpathCallback)

/** How many facts are read at once: a worktree's is a few file reads, or a few Git processes when Git must answer. */
const FACT_READS_AT_ONCE = 4

/** Share each profile's task list and the Git version within a read. */
function worktreeFactContext(admission = false) {
  const tasks = new Map<ResourceLifecycleStore, TaskLifecycleRecord[]>()
  let gitVersion: Promise<number> | undefined
  return {
    admission,
    tasksFor(store: ResourceLifecycleStore): TaskLifecycleRecord[] {
      let list = tasks.get(store)
      if (!list) { list = store.list(); tasks.set(store, list) }
      return list
    },
    gitVersion: (cwd: string) => (gitVersion ??= worktreeGitVersion(cwd))
  }
}
type WorktreeFactContext = ReturnType<typeof worktreeFactContext>

const needKey = (need: OwnershipNeed): string => need.kind === 'worktree' ? `worktree\0${worktreeKey(need.store, need.path, need.branch, need.repository)}` : need.kind === 'legacy' ? `legacy\0${need.root}` : `${need.kind}\0${need.path}`

/** Reads the facts in `needs` into `facts`, without blocking, a few at a time. */
export async function readOwnershipFacts(needs: readonly OwnershipNeed[], facts: OwnershipFacts, admission = facts.admission): Promise<void> {
  // Each fact once, though several records may name it.
  const unique = new Map<string, OwnershipNeed>()
  for (const need of needs) {
    const key = needKey(need)
    if (!unique.has(key)) unique.set(key, need)
    facts.read.set(key, need)
  }
  const queue = [...unique.values()]
  const context = worktreeFactContext(admission)
  // Absent worktrees whose manifest was found: their pins are read afterwards, together per repository (`verifyPinsAsync`).
  const pinned: Array<{ key: string; path: string; manifest: WorktreeReconstructionManifest }> = []
  // Worktrees in the standard layout: whether Git trusts them is read afterwards for all of them at once.
  const standard: Array<{ key: string; path: string; repository: string | undefined; layout: StandardWorktree }> = []
  const readOne = async (need: OwnershipNeed): Promise<void> => {
    if (need.kind === 'present') {
      if (!facts.present.has(need.path)) facts.present.set(need.path, await access(need.path).then(() => true, () => false))
    } else if (need.kind === 'worktree') {
      const key = worktreeKey(need.store, need.path, need.branch, need.repository)
      if (facts.worktrees.has(key)) return
      const found = await inspectWorktreeFact(need.store, need.path, need.branch, need.repository, context)
      if (typeof found !== 'object') facts.worktrees.set(key, found)
      else if ('manifest' in found) pinned.push({ key, path: need.path, manifest: found.manifest })
      else standard.push({ key, path: need.path, repository: need.repository, layout: found.standard })
    } else if (need.kind === 'canonical') {
      if (!facts.canonical.has(need.path)) facts.canonical.set(need.path, await canonicalPathAsync(need.path))
    } else if (need.kind === 'common-dir') {
      if (!facts.commonDirs.has(need.path)) facts.commonDirs.set(need.path, await gitCommonDirAsync(need.path) ?? null)
    } else if (!facts.legacy.has(need.root)) facts.legacy.set(need.root, await scanLegacyFolder(need.root))
  }
  const worker = async (): Promise<void> => { for (let need = queue.shift(); need; need = queue.shift()) await readOne(need) }
  await Promise.all(Array.from({ length: Math.min(FACT_READS_AT_ONCE, queue.length) }, worker))
  if (standard.length) {
    const trusted = await trustedCheckoutsAsync(standard.map(({ path, layout }) => ({ path, gitDir: layout.gitDir })))
    // A checkout whose trust is not proven is checked with Git, as Git would refuse it if it does not trust it.
    const finish = [...standard]
    const finishOne = async (): Promise<void> => {
      for (let entry = finish.shift(); entry; entry = finish.shift()) facts.worktrees.set(entry.key, await presentWorktreeFact(entry.path, entry.repository, trusted.has(entry.path) ? entry.layout : undefined))
    }
    await Promise.all(Array.from({ length: Math.min(FACT_READS_AT_ONCE, finish.length) }, finishOne))
  }
  if (!pinned.length) return
  const verdicts = await verifyPinsAsync(pinned.map((entry) => entry.manifest))
  for (const { key, path, manifest } of pinned) {
    const error = verdicts.get(manifest)
    facts.worktrees.set(key, error ? `Unverified worktree ${path}: ${error.message}` : undefined)
  }
}

/**
 * Reads again, into `facts`, what they say about the repository a change is about to be made in, for the check under
 * its lease: every real path (a link or junction above a path can be retargeted while every file below it stays the
 * same), every checkout's repository, whether each checkout is there, and every fact about this repository's
 * worktrees (by recorded repository, by being one it registers, or by where its `.git` leads now): identity, layout,
 * trust, registration and, for one that is gone, its pins. Nothing read before the lease is kept for those: the
 * worktree facts are read from scratch, Git included where Git must answer. Facts about other repositories stay as
 * discovered: this lease never kept those from changing.
 */
export async function rereadRepositoryFacts(facts: OwnershipFacts, repository: { repositoryIds: Array<string | undefined>; registeredWorktrees: string[] }): Promise<void> {
  const aliases = [...facts.read.entries()].filter(([, need]) => need.kind === 'canonical' || need.kind === 'common-dir' || need.kind === 'present')
  for (const [key, need] of aliases) {
    facts.read.delete(key)
    if (need.kind === 'canonical') facts.canonical.delete(need.path)
    else if (need.kind === 'common-dir') facts.commonDirs.delete(need.path)
    else if (need.kind === 'present') facts.present.delete(need.path)
  }
  await readOwnershipFacts(aliases.map(([, need]) => need), facts)
  const ids = new Set(repository.repositoryIds.filter((id): id is string => Boolean(id)))
  const registered = new Set(repository.registeredWorktrees.map(comparablePath))
  const worktrees: OwnershipNeed[] = []
  for (const [key, need] of [...facts.read]) {
    if (need.kind !== 'worktree') continue
    // Of this repository by its record, by being a worktree it registers, or by where its `.git` leads now.
    const real = facts.canonical.get(need.path) ?? await canonicalPathAsync(need.path)
    const recorded = Boolean(need.repository && ids.has(need.repository)) || registered.has(comparablePath(real))
    const common = facts.commonDirs.has(need.path) ? facts.commonDirs.get(need.path) : await gitCommonDirAsync(need.path)
    facts.commonDirs.set(need.path, common ?? null)
    if (!recorded && !(common && ids.has(repositoryKeyOf(common)))) continue
    facts.read.delete(key)
    facts.worktrees.delete(worktreeKey(need.store, need.path, need.branch, need.repository))
    worktrees.push(need)
  }
  await readOwnershipFacts(worktrees, facts, true)
  const legacy = [...facts.legacy.keys()]
  for (const root of legacy) facts.legacy.delete(root)
  await readOwnershipFacts(legacy.map((root) => ({ kind: 'legacy', root })), facts)
}

/** The installation home of a profile's folder: `<home>/profiles/<profile>`, or the profile's own folder for an older layout. */
function installationHomeOf(profileHome: string): string {
  return basename(dirname(profileHome)) === 'profiles' ? dirname(dirname(profileHome)) : profileHome
}

/**
 * Whether `path` is the registered worktree its record says, as the inventory has always checked it: a present one is a
 * regular linked worktree whose repository, top level and registration match; an absent one has exactly one owner's
 * reconstruction manifest whose pins still hold. The reason it is not, or undefined. Reads without blocking, and
 * using file-derived layout for a worktree in the layout `git worktree add` writes whose owner Git trusts (`standardLinkedWorktreeAsync`,
 * `trustedCheckoutsAsync`); anything else is checked with Git.
 */
export async function verifyWorktreeFact(store: ResourceLifecycleStore, path: string, expectedBranch: string | undefined, expectedRepository: string | undefined): Promise<string | undefined> {
  const found = await inspectWorktreeFact(store, path, expectedBranch, expectedRepository, worktreeFactContext())
  if (typeof found !== 'object') return found
  if ('standard' in found) {
    const trusted = await trustedCheckoutsAsync([{ path, gitDir: found.standard.gitDir }])
    return presentWorktreeFact(path, expectedRepository, trusted.has(path) ? found.standard : undefined)
  }
  const error = (await verifyPinsAsync([found.manifest])).get(found.manifest)
  return error ? `Unverified worktree ${path}: ${error.message}` : undefined
}

/**
 * {@link verifyWorktreeFact} up to what is read for many worktrees at once: the reason it is not verified, undefined
 * when it is, the manifest whose pins decide it (absent), or its standard layout (present, before trust is known).
 */
async function inspectWorktreeFact(store: ResourceLifecycleStore, path: string, expectedBranch: string | undefined, expectedRepository: string | undefined, context: WorktreeFactContext): Promise<string | undefined | { manifest: WorktreeReconstructionManifest } | { standard: StandardWorktree }> {
  try {
    if (!isAbsolute(path)) throw new Error('Registered checkout is not absolute')
    // In a worktree folder the person chose that is not there: the worktree is there, out of reach, and can't be checked.
    // Never taken for absent: its thread's claim keeps its repository's resources and nothing else (`LifecycleClaims`).
    const offline = await disconnectedWorktreeFolder(path)
    if (offline) throw new Error(driveNotConnectedText(offline))
    if (!await lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return false
    })) {
      // Saved and deleted by storage cleanup: its save on the installation's worktree list holds it (`worktreeSave.ts`).
      const listed = await worktreeListFor(installationHomeOf(store.profileHome)).atPath(path)
      if (listed && (listed.state.kind === 'saved' || listed.state.kind === 'sweeping') && (!expectedRepository || listed.repositoryId === expectedRepository)) return undefined
      const retirement = new WorktreeRetirementService(store)
      const owners: string[] = []
      for (const task of context.tasksFor(store)) {
        const candidate = retirement.pathFor(task.taskId, path)
        await assertLifecyclePathAsync(store.root, candidate)
        try {
          if (!(await lstat(candidate)).isFile()) throw new Error('Reconstruction authority is not a file')
          owners.push(candidate)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      if (owners.length !== 1) throw new Error('Absent checkout lacks unique reconstruction authority')
      const manifest = retirement.load(owners[0]!)
      if (expectedBranch && manifest.branch !== expectedBranch || expectedRepository && manifest.repositoryId !== expectedRepository) throw new Error('Reconstruction owner changed')
      return { manifest }
    }
    if ((await lstat(path)).isSymbolicLink() || !(await lstat(join(path, '.git'))).isFile()) throw new Error('Not a regular linked Git worktree')
    const standard = !context.admission && await standardLinkedWorktreeAsync(path, () => context.gitVersion(path))
    if (standard) return { standard }
  } catch (error) {
    return `Unverified worktree ${path}: ${(error as Error).message}`
  }
  return presentWorktreeFact(path, expectedRepository, undefined)
}

/**
 * A present worktree's repository, top level and registration. `standard`: its layout read from Git's files, for a
 * checkout whose owner Git trusts; without it, Git is asked, every time, and nothing it says is kept for later.
 */
async function presentWorktreeFact(path: string, expectedRepository: string | undefined, standard: StandardWorktree | undefined): Promise<string | undefined> {
  try {
    const git = async (...args: string[]) => (await lifecycleReadAsync(path, args)).trim()
    const common = standard ? await realpathLikeSync(standard.commonDir) : await realpathLikeSync(resolve(path, await git('rev-parse', '--git-common-dir')))
    const repositoryId = digest(common.toLowerCase()).slice(0, 32)
    if (expectedRepository && repositoryId !== expectedRepository) throw new Error('Repository common-directory identity changed')
    // The branch is the owner's record, not proof: the agent is free to switch to another, so the checkout is known by its path, registration and repository.
    // In the standard layout the top level is the folder holding the `.git` file, `path` itself.
    const samePath = (entry: string, wanted: string): boolean => resolve(entry).toLowerCase() === resolve(wanted).toLowerCase()
    let listed: boolean
    if (standard) {
      await checkRepoPrograms(path)
      listed = Boolean(await findListedWorktreeAsync(common, path, samePath))
    } else {
      const top = await realpathLikeSync(await git('rev-parse', '--show-toplevel'))
      if (top.toLowerCase() !== (await realpathLikeSync(path)).toLowerCase()) throw new Error('Source path is not the registered worktree root')
      listed = (await git('worktree', 'list', '--porcelain', '-z')).split('\0')
        .some((entry) => entry.startsWith('worktree ') && samePath(entry.slice('worktree '.length), path))
    }
    if (!listed) throw new Error('Git does not register the worktree')
    return undefined
  } catch (error) {
    return `Unverified worktree ${path}: ${(error as Error).message}`
  }
}

/** Bound on what ownership discovery visits, across every folder it scans for one profile. */
export const OWNER_SCAN_LIMIT = 100_000

/**
 * Scans an old data folder inside a project folder the way ownership discovery scans the profile's own folders: every
 * task metadata file it holds, down to four levels, refusing a link anywhere on the way. Reads without blocking.
 */
async function scanLegacyFolder(root: string): Promise<LegacyScan> {
  const scan: LegacyScan = { visited: 0, metas: [] }
  const exists = (path: string) => access(path).then(() => true, () => false)
  const isLink = async (path: string) => { try { return (await lstat(path)).isSymbolicLink() } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error } }
  const visit = async (path: string, depth: number): Promise<void> => {
    if (!await exists(path)) return
    // As `assertLifecyclePath`: no link from `path` up to the root, the root included.
    for (let current = path; ; current = dirname(current)) {
      if (await isLink(current)) throw new Error('Lifecycle path is a link')
      if (relative(root, current) === '' || dirname(current) === current) break
    }
    if (++scan.visited > OWNER_SCAN_LIMIT || depth > 4) throw new Error('Unregistered storage layout exceeds bounded ownership discovery.')
    if (!(await lstat(path)).isDirectory()) return
    const meta = join(path, 'meta.json')
    if (await exists(meta)) {
      if (await isLink(meta)) throw new Error('Lifecycle path is a link')
      let id: string | undefined
      try { id = (JSON.parse(await readFile(meta, 'utf8')) as { id?: string }).id } catch (error) { throw new Error(`Unreadable task metadata ${meta}: ${(error as Error).message}`) }
      scan.metas.push({ path, ...(id ? { id } : {}) })
      return
    }
    for (const name of await readdir(path)) {
      // Completed migration backups are deliberately historical, never new live owners.
      if (name === '.migration-trash') continue
      const child = join(path, name)
      const info = await lstat(child)
      if (info.isDirectory() || info.isSymbolicLink()) await visit(child, depth + 1)
    }
  }
  try { await visit(root, 0) } catch (error) { scan.error = (error as Error).message }
  return scan
}

/**
 * Read-only source projection. This deliberately does not call a directory name ownership proof,
 * infer that clean Git status makes a tree disposable, or release any retention claim.
 * Historical generation snapshots are not scanned as live claim authorities. Checkouts are read without blocking the
 * daemon (see {@link OwnershipFacts}); `facts` may be shared with other passes, which then read each checkout once.
 */
export async function buildResourceInventory(store: ResourceLifecycleStore, record: TaskLifecycleRecord, options: ResourceInventoryOptions = {}, facts = new OwnershipFacts()): Promise<ResourceInventorySnapshot> {
  for (let round = 0; ; round++) {
    const needs: OwnershipNeed[] = []
    const inventory = await inventoryReadingAhead(store, record, options, collectingReads(facts, needs))
    if (!needs.length) return inventory
    // Records that keep naming new checkouts: decide on what is known, and fail closed on the rest.
    if (round >= 8) return inventoryReadingAhead(store, record, options, finalReads(facts))
    await readOwnershipFacts(needs, facts)
  }
}

/**
 * {@link inventoryFrom}, reading each thread database's records on the read worker before the step that uses them
 * (`LifecycleRecordsAhead`); the steps in between run at once, as in the synchronous pass.
 */
async function inventoryReadingAhead(store: ResourceLifecycleStore, record: TaskLifecycleRecord, options: ResourceInventoryOptions, reads: OwnershipReads): Promise<ResourceInventorySnapshot> {
  const steps = inventorySteps(store, record, options, reads)
  const scope = currentLifecyclePassScope() ?? new LifecyclePassScope()
  for (;;) {
    const step = withLifecyclePassScope(scope, () => steps.next())
    if (step.done) return step.value
    if (step.value) await step.value.read()
  }
}

/**
 * {@link buildResourceInventory} from facts already read, synchronously: the records are read now, with nothing awaited,
 * and a checkout the facts do not cover is a blocker. For a caller that must act on the answer before anything else runs.
 */
export function buildResourceInventoryFromFacts(store: ResourceLifecycleStore, record: TaskLifecycleRecord, facts: OwnershipFacts, options: ResourceInventoryOptions = {}, missed?: (what: string) => void): ResourceInventorySnapshot {
  return inventoryFrom(store, record, options, finalReads(facts, missed))
}

type SharedFileRead = { source: ResourceSource; data: unknown } | { source: ResourceSource; reason: string } | null
interface IndexedSourceRecord { order: number; path: string; raw: string; digest: string; data: JsonObject; owner: string }
interface SourceRootIndex { globalBlockers: string[]; byOwner: Map<string, IndexedSourceRecord[]> }

/**
 * Read-once store state shared across `inventoryFrom` calls within a single synchronous pass (`claimsFrom`),
 * never persisted across calls so every pass remains fresh source-derived truth.
 */
export interface InventoryStorePass {
  readonly tasks: readonly TaskLifecycleRecord[]
  readonly taskById: ReadonlyMap<string, TaskLifecycleRecord>
  readonly childrenByParent: ReadonlyMap<string, readonly TaskLifecycleRecord[]>
  readonly sharedFiles: Map<string, SharedFileRead>
  scheduledJobs?: { byOwner: Map<string, JsonObject[]>; blockers: string[] }
  sourceIndex?: SourceRootIndex
}

export function createInventoryStorePass(tasks: readonly TaskLifecycleRecord[]): InventoryStorePass {
  const taskById = new Map<string, TaskLifecycleRecord>()
  const childrenByParent = new Map<string, TaskLifecycleRecord[]>()
  for (const task of tasks) {
    taskById.set(task.taskId, task)
    if (task.parentTaskId) {
      let list = childrenByParent.get(task.parentTaskId)
      if (!list) childrenByParent.set(task.parentTaskId, (list = []))
      list.push(task)
    }
  }
  return { tasks, taskById, childrenByParent, sharedFiles: new Map() }
}

/**
 * The synchronous pass over the records, answering checkouts from `reads`: {@link inventorySteps} run in one go, in the
 * pass already running or in a fresh one (`LifecyclePassScope`).
 */
export function inventoryFrom(store: ResourceLifecycleStore, record: TaskLifecycleRecord, options: ResourceInventoryOptions, reads: OwnershipReads, pass?: InventoryStorePass): ResourceInventorySnapshot {
  const steps = inventorySteps(store, record, options, reads, pass)
  return withLifecyclePassScope(currentLifecyclePassScope() ?? new LifecyclePassScope(), () => {
    for (;;) {
      const step = steps.next()
      if (step.done) return step.value
    }
  })
}

/**
 * {@link inventoryFrom} as steps, for a pass that lets the event loop run between them (`getExternalResourceClaims`): one
 * step per thread of the tree and per entry of a thread's journal, in the order the synchronous pass reads them. One tree
 * of a few hundred threads, or one thread with thousands of journal entries, held the main thread for seconds in one step.
 */
export function* inventorySteps(store: ResourceLifecycleStore, record: TaskLifecycleRecord, options: ResourceInventoryOptions, reads: OwnershipReads, pass?: InventoryStorePass): Generator<OwnershipStep, ResourceInventorySnapshot, void> {
  const result: ResourceInventorySnapshot = { schemaVersion: 1, profileId: store.profileId, taskId: record.taskId, generation: record.generation, observedAt: new Date().toISOString(), sources: [], resources: [], blockers: [] }
  const resources = new Map<string, LifecycleResource>()
  const verifiedWorktrees = new Map<string, string | undefined>()
  const seenPaths = new Set<string>()
  const preloadedSources = new Map<string, { raw: string; data: unknown } | { error: string } | undefined>()
  const source = (path: string, required = false, shared = false): { source: ResourceSource; data: unknown } | undefined => {
    if (seenPaths.has(path)) return undefined
    seenPaths.add(path)
    if (shared && pass && pass.sharedFiles.has(path)) {
      const cached = pass.sharedFiles.get(path)!
      if (cached === null) return undefined
      result.sources.push(cached.source)
      if ('reason' in cached) { result.blockers.push(cached.reason); return undefined }
      return { source: cached.source, data: cached.data }
    }
    const id = digest(path)
    try {
      let raw: string
      let data: unknown
      if (preloadedSources.has(path)) {
        const preloaded = preloadedSources.get(path)
        if (!preloaded) { if (!required) return undefined; throw new Error('Record is missing') }
        if ('error' in preloaded) throw new Error(preloaded.error)
        raw = preloaded.raw
        data = preloaded.data
      } else {
        const file = threadRecordFile(path)
        // Noted before it is read, for a pass that keeps a read log; a record in a database notes the database.
        if (file !== path) noteThreadDatabase(dirname(file))
        else noteLifecycleRead(file)
        let stat: ReturnType<typeof lstatSync>
        try { stat = lstatSync(file) }
        catch (error) {
          if (!required && (error as NodeJS.ErrnoException).code === 'ENOENT') {
            if (shared && pass) pass.sharedFiles.set(path, null)
            return undefined
          }
          throw error
        }
        // Read records only. Symlinked/malformed sources never become ownership authority.
        if (!relative(store.profileHome, file).startsWith('..')) assertLifecyclePath(store.profileHome, file)
        const inDatabase = file !== path
        if (stat.isSymbolicLink() || !stat.isFile() || (!inDatabase && stat.size > 32 * 1024 * 1024)) throw new Error('Source is not a bounded regular record')
        if (inDatabase) {
          const record = readThreadRecordSync(path)
          if (!record) { if (!required) return undefined; throw new Error('Record is missing') }
          raw = record.raw
          data = record.data
        } else {
          raw = readFileSync(path, 'utf8')
          data = JSON.parse(raw)
        }
      }
      const value: ResourceSource = { id, path, digest: digest(raw), status: 'verified' }
      result.sources.push(value)
      if (shared && pass) pass.sharedFiles.set(path, { source: value, data })
      return { source: value, data }
    } catch (error) {
      const reason = `Cannot establish source ${path}: ${(error as Error).message}`
      const failed: ResourceSource = { id, path, digest: 'unknown', status: 'unknown', reason }
      result.sources.push(failed)
      result.blockers.push(reason)
      if (shared && pass) pass.sharedFiles.set(path, { source: failed, reason })
      return undefined
    }
  }
  /**
   * Threads whose turns are recorded in a snapshot store of a folder without Git (`snapshot-workspace.json`, no
   * `workspace.json`): their refs are the store's, not a repository's, and the permanent delete releases them with the
   * store (`releaseThreadSnapshots`, on every pass) instead of listing them as refs to find in a repository.
   */
  const inSnapshotStore = new Set<string>()
  const resource = (kind: LifecycleResource['kind'], identity: string | undefined, sourceId: string, claim: RetentionClaimKind | undefined, condition: string, ownerTaskId = record.taskId, repositoryId?: string): void => {
    if (!identity) return
    if (kind === 'git-ref' && inSnapshotStore.has(ownerTaskId)) return
    const id = digest(`${kind}\0${repositoryId ?? ''}\0${identity}`)
    let value = resources.get(id)
    if (!value) {
      // A checkout is read without blocking (`reads`); everything else named here is Mousse's own.
      const present = (): boolean => {
        if (kind === 'worktree') return reads.present(identity)
        noteLifecycleExists(identity)
        return existsSync(identity)
      }
      value = { id, kind, identity, ownerTaskId, ...(repositoryId ? { repositoryId } : {}), ownership: 'source-associated', materialization: ['task-data', 'worktree', 'workflow-record', 'invocation-thread', 'runtime'].includes(kind) ? (present() ? 'present' : 'absent') : 'unknown', sourceIds: [], claims: [] }
      resources.set(id, value)
    }
    if (!value.sourceIds.includes(sourceId)) value.sourceIds.push(sourceId)
    if (claim && !value.claims.some((item) => item.sourceId === sourceId && item.kind === claim && item.ownerTaskId === ownerTaskId)) value.claims.push({ schemaVersion: 1, kind: claim, sourceId, ownerTaskId, condition })
  }

  const recordRows = (value: unknown, label: string): JsonObject[] => {
    if (!Array.isArray(value) || value.some((item) => !object(item))) result.blockers.push(`Unknown record in ${label}`)
    return rows(value)
  }
  const journalDirectory = (path: string, ownedRoot = store.profileHome): boolean => {
    try {
      // Its signature changes with every entry added, removed or renamed: the listing read after it is covered.
      noteLifecycleRead(path)
      let stat: ReturnType<typeof lstatSync>
      try { stat = lstatSync(path) }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
      assertLifecyclePath(ownedRoot, path)
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Journal authority is not a regular directory')
      return true
    } catch (error) { result.blockers.push(`Cannot establish journal authority ${path}: ${(error as Error).message}`); return false }
  }
  const internalReceiptRefs = (directory: string, owner: string, repositoryId?: string, retained = new Set<string>(), ownedRoot = store.profileHome): void => {
    const journal = join(directory, 'journal')
    if (!journalDirectory(journal, ownedRoot)) return
    assertLifecyclePath(ownedRoot, journal)
    for (const name of readdirSync(journal).filter((entry) => /^\d{16}\.json$/.test(entry)).sort()) {
      const entry = source(join(journal, name), true)
      if (!entry) continue
      const value = object(entry.data), receipt = object(object(value?.details)?.receipt)
      if (value?.schemaVersion !== 1 || !text(value.operationId)) throw new Error('Unknown internal receipt journal authority')
      if (!receipt) continue
      const id = text(receipt.id)
      if (!id || !/^[a-f0-9-]{36}$/i.test(id) || JSON.stringify(receipt.retainedRefs) !== JSON.stringify([`refs/mousse/changes/${id}/before`, `refs/mousse/changes/${id}/after`]) || ![receipt.beforeSha, receipt.afterSha].every((sha) => typeof sha === 'string' && /^[a-f0-9]{40,64}$/.test(sha))) throw new Error('Internal receipt owns an invalid reference namespace')
      for (const ref of receipt.retainedRefs as string[]) resource('git-ref', ref, entry.source.id, retained.has(id) ? 'recall' : undefined, 'Internal result receipt follows its episode; audit association alone does not grant user Undo', owner, repositoryId)
    }
  }
  const verifyWorktree = (path: string | undefined, expectedBranch: string | undefined, expectedRepository: string | undefined): void => {
    if (!path || options.keepWork) return
    const key = worktreeKey(store, path, expectedBranch, expectedRepository)
    // Read beforehand without blocking (`verifyWorktreeFact`).
    if (!verifiedWorktrees.has(key)) verifiedWorktrees.set(key, reads.worktree(store, path, expectedBranch, expectedRepository))
    const failure = verifiedWorktrees.get(key)
    for (const value of resources.values()) if (value.kind === 'worktree' && value.identity === path) value.ownership = failure ? 'unknown' : 'verified'
    if (failure) result.blockers.push(failure)
  }

  const inventoryTask = function* (task: TaskLifecycleRecord): Generator<OwnershipStep, void, void> {
    const authority = source(store.recordPath(task.taskId), true)
    if (authority) resource('runtime', store.recordPath(task.taskId), authority.source.id, 'recovery', 'Stable lifecycle mapping, operation receipts and tombstone remain authoritative', task.taskId)
    const meta = source(join(task.location, 'meta.json'), true)
    if (!meta) return
    if (object(meta.data)?.id !== task.taskId) result.blockers.push(`Task metadata owner mismatch: ${task.taskId}`)
    resource(task.taskId === record.taskId ? 'task-data' : 'invocation-thread', task.location, meta.source.id, 'conversation-attachment', 'Conversation owner remains retained', task.taskId)
    const terminal = source(join(task.location, 'terminal-workspace.json'))
    if (terminal) {
      const value = object(terminal.data)
      if (value?.schemaVersion !== 1 || value.kind !== 'task-terminal-scratch' || value.threadId !== task.taskId || value.workspaceRelativePath !== 'terminal-workspace') result.blockers.push('Terminal scratch ownership descriptor is invalid')
      else resource('runtime', join(task.location, 'terminal-workspace'), terminal.source.id, 'recall', 'Terminal scratch may contain sole-copy process output', task.taskId)
    }
    if (task.state !== 'active') resource('task-data', task.location, meta.source.id, 'trash-restore', 'Reversible lifecycle operation or trash record exists', task.taskId)
    const workspace = source(join(task.location, 'workspace.json'))
    let repositoryId: string | undefined
    if (workspace) {
      const value = object(workspace.data)
      if (value?.schemaVersion !== 1 || value.threadId !== task.taskId) result.blockers.push(`Unknown workspace owner/schema: ${task.taskId}`)
      repositoryId = text(value?.repositoryId)
      resource('worktree', text(value?.worktreePath), workspace.source.id, 'current-result', 'Task workspace is the authoritative current result', task.taskId, repositoryId)
      resource('git-ref', text(value?.retainedRef), workspace.source.id, 'current-result', 'Task result remains retained', task.taskId, repositoryId)
      if (text(value?.branch)) resource('git-ref', `refs/heads/${value!.branch}`, workspace.source.id, 'current-result', 'Task branch remains retained', task.taskId, repositoryId)
      // Publish remembers the files it last put into the primary checkout; the next publish is a merge from them.
      resource('git-ref', `refs/mousse/published/${task.taskId}`, workspace.source.id, 'recall', 'The last published files are the base of the next publish', task.taskId, repositoryId)
      verifyWorktree(text(value?.worktreePath), text(value?.branch), repositoryId)
      if (['conflicted', 'recovery_required', 'provisioning'].includes(String(value?.lifecycle))) resource('worktree', text(value?.worktreePath), workspace.source.id, value?.lifecycle === 'conflicted' ? 'conflict' : 'recovery', 'Workspace operation has not settled', task.taskId, repositoryId)
    }
    // Load `agents.json`, `mousse-agent-sessions.json` and artifact-bearing `messages.json` in one database open when `thread.db` exists.
    const dbFile = join(task.location, THREAD_DB_FILE)
    const checkDatabase = (): void => {
      const stat = lstatSync(dbFile)
      if (!relative(store.profileHome, dbFile).startsWith('..')) assertLifecyclePath(store.profileHome, dbFile)
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Source is not a bounded regular record')
    }
    // Records not kept from an earlier read are read ahead, off the event loop, by a runner that can wait; only a
    // database that passes the checks below is read, and they are made again once it has been.
    let ahead: LifecycleRecordsAhead | undefined
    try {
      if (existsSync(dbFile)) {
        checkDatabase()
        if (!threadLifecycleRecordsKept(task.location)) ahead = new LifecycleRecordsAhead(task.location)
      }
    } catch { /* The checks below fail the same way and say why. */ }
    if (ahead) yield ahead
    // While the read was waited for, any folder this pass checked before may have been swapped for a link: from here
    // every folder up to the profile is checked again, whichever kind of record the thread turns out to have.
    if (ahead?.waited) currentLifecyclePassScope()?.verified.clear()
    noteThreadDatabase(task.location)
    if (existsSync(dbFile)) {
      const agentsPath = `${dbFile}#agents.json`
      const sessionsPath = threadRecordPath(task.location, DURABLE_SESSION_RECORD)
      const messagesPath = `${dbFile}#messages.json`
      try {
        checkDatabase()
        const loaded = readThreadLifecycleRecordsSync(task.location, ahead?.prefetched)
        preloadedSources.set(agentsPath, loaded.agents)
        preloadedSources.set(sessionsPath, loaded.sessions)
        preloadedSources.set(messagesPath, loaded.messages)
      } catch (error) {
        const message = (error as Error).message
        preloadedSources.set(agentsPath, { error: message })
        preloadedSources.set(sessionsPath, { error: message })
        preloadedSources.set(messagesPath, { error: message })
      }
    } else {
      const standaloneSessions = join(task.location, DURABLE_SESSION_RECORD)
      noteLifecycleRead(standaloneSessions)
      try {
        if (lstatSync(standaloneSessions, { throwIfNoEntry: false })) {
          result.blockers.push(`Unsupported standalone session record: ${standaloneSessions}`)
        }
      } catch (error) {
        result.blockers.push(`Cannot verify session ownership ${standaloneSessions}: ${(error as Error).message}`)
      }
    }
    for (const name of ['agents.json', DURABLE_SESSION_RECORD]) {
      const found = source(threadRecordPath(task.location, name))
      if (!found) continue
      if (!Array.isArray(found.data)) { result.blockers.push(`Invalid ${name} collection`); continue }
      for (const agent of recordRows(found.data, name)) {
        const agentId = text(agent.agentId) ?? text(agent.id)
        if (!agentId) { result.blockers.push(`Unidentified agent in ${name}`); continue }
        const claim: RetentionClaimKind = agent.status === 'conflict' ? 'conflict' : ['ready', 'running', 'starting', 'interrupted', 'failed'].includes(String(agent.status)) ? 'pending-integration' : 'recall'
        resource('agent-session', `${task.taskId}/${agentId}`, found.source.id, 'recall', 'Durable agent conversation/assignment exists', task.taskId)
        resource('worktree', text(agent.worktreePath), found.source.id, claim, 'Agent source retains its result or resume workspace', task.taskId, repositoryId)
        if (text(agent.branch)) resource('git-ref', `refs/heads/${agent.branch}`, found.source.id, claim, 'Agent branch remains referenced by its owner', task.taskId, repositoryId)
        // A registered Try Agent scratch directory has explicit non-Git ownership in run.json.
        const scratchRecordPath = join(store.profileHome, 'agent-runs', agentId, 'run.json')
        if (!text(agent.branch)) noteLifecycleRead(scratchRecordPath)
        const scratch = !text(agent.branch) && existsSync(scratchRecordPath) ? source(scratchRecordPath) : undefined
        if (scratch && object(scratch.data)?.threadId === task.taskId && object(scratch.data)?.profileId === store.profileId && text(agent.worktreePath) === join(dirname(scratchRecordPath), 'workspace')) {
          for (const item of resources.values()) if (item.kind === 'worktree' && item.identity === agent.worktreePath) { item.kind = 'runtime'; item.ownership = 'source-associated'; item.sourceIds.push(scratch.source.id) }
          resource('workflow-record', dirname(scratchRecordPath), scratch.source.id, 'recall', 'Try Agent record owns its scratch workspace and execution snapshot', task.taskId)
        } else verifyWorktree(text(agent.worktreePath), text(agent.branch), repositoryId)
        if (name === 'agents.json' && text(agent.branch)) {
          resource('git-ref', `refs/mousse/agents/${agentId}/base`, found.source.id, 'recall', 'Agent spawn base is retained', task.taskId, repositoryId)
          resource('git-ref', `refs/mousse/agents/${agentId}`, found.source.id, claim, 'Agent result retention is source-derived; physical ref may be absent', task.taskId, repositoryId)
          resource('git-ref', `refs/mousse/agents/${agentId}/result`, found.source.id, 'recall', 'The reported result of a completed agent is retained', task.taskId, repositoryId)
        }
      }
    }
    // The frozen results of the tasks this thread ran as a subagent: their base and result pins go with the thread.
    const results = source(join(task.location, 'subagent-results.json'))
    if (results) for (const row of recordRows(results.data, 'subagent results')) {
      const report = object(row.report)
      for (const ref of [text(report?.baseRef), text(report?.resultRef)]) {
        if (ref && !ref.startsWith(`refs/mousse/delegations/${task.taskId}/`)) { result.blockers.push(`Subagent result ref outside its thread's namespace: ${ref}`); continue }
        resource('git-ref', ref, results.source.id, 'recall', 'A reported subagent result is retained for its parent', task.taskId, text(row.repositoryId) ?? repositoryId)
      }
    }
    const branches = source(join(task.location, 'conversation-branches.json'))
    if (branches) for (const branch of recordRows(branches.data, 'conversation branches')) {
      const branchId = text(branch.id)
      resource('git-ref', text(branch.retainedRef) ?? (branchId ? `refs/mousse/conversation-branches/${branchId}` : undefined), branches.source.id, 'recall', 'Conversation branch retains its exact code boundary', task.taskId, repositoryId)
    }
    const named = source(join(task.location, 'agent-episodes.json'))
    const namedReceiptClaims = new Set<string>()
    if (named) {
      try {
        const state = new AgentEpisodeStore(task.location).read()
        // The journal is read here before the journal pass below notes its entries: its folder is noted first.
        if (!reads.collectingOnly?.()) noteLifecycleRead(join(task.location, 'journal'))
        const receipts = reads.collectingOnly?.() ? [] : new ThreadJournal(task.location, { readOnly: true }).receipts()
        const episodeClaims = namedEpisodeClaims(state, receipts, (agentId, episodeId) => source(join(task.location, 'agent-contexts', agentId, episodeId + '.json'))?.data)
        for (const identity of state.identities.filter((identity) => identity.state !== 'retired')) {
          resource('agent-session', `${task.taskId}/${identity.id}`, named.source.id, 'recall', 'Named agent identity retains context and its latest result', task.taskId)
        }
        for (const { episode, recall, pending } of episodeClaims) {
          const claim: RetentionClaimKind | undefined = pending ? 'pending-integration' : recall ? 'recall' : undefined
          if ((recall || pending) && episode.result?.receiptId) namedReceiptClaims.add(episode.result.receiptId)
          if (episode.policy.workspace === 'isolated') {
            resource('worktree', episode.binding.worktreePath, named.source.id, claim, 'Unresolved result or current named context retains this episode', task.taskId, repositoryId)
            resource('git-ref', episode.binding.branch ? `refs/heads/${episode.binding.branch}` : undefined, named.source.id, claim, 'Episode owns its isolated branch', task.taskId, repositoryId)
            resource('git-ref', `refs/mousse/agents/${episode.id}/base`, named.source.id, claim, 'Episode owns its spawn base', task.taskId, repositoryId)
            resource('git-ref', `refs/mousse/agents/${episode.id}/result`, named.source.id, claim, 'Episode owns its retained integration result', task.taskId, repositoryId)
            verifyWorktree(episode.binding.worktreePath, episode.binding.branch, repositoryId)
          }
        }
        if (!reads.collectingOnly?.()) {
          for (const identity of state.identities) {
            if (!/^[a-z0-9][a-z0-9_-]{2,127}$/i.test(identity.id)) throw new Error('Invalid named agent journal identity')
            internalReceiptRefs(join(task.location, 'agent-changes', identity.id), task.taskId, repositoryId, namedReceiptClaims, task.location)
          }
        }
      } catch (error) { result.blockers.push(`Named agent claims are invalid: ${(error as Error).message}`) }
    }
    // Receipts in the journal, rather than duplicate action/generation projections, own retained refs.
    // Journal entries never introduce worktree, present, legacy, common-dir or new absolute-path needs, so a
    // collecting pass that already has missing facts skips reading them; the final pass always reads them in full.
    if (!reads.collectingOnly?.()) {
      const journalRoot = join(task.location, 'journal')
      const latest = new Map<string, { sourceId: string; operationId: string; operationType: string; state: string }>()
      const retentionRecords: ThreadJournalRecord[] = []
      const receiptEntries: Array<{ sourceId: string; receiptId?: string; kind: RetentionClaimKind; retainedRefs: Array<string | undefined> }> = []
      if (journalDirectory(journalRoot, task.location)) {
        try {
          assertLifecyclePath(task.location, journalRoot)
          for (const name of readdirSync(journalRoot).filter((name) => /^\d{16}\.json$/.test(name)).sort()) {
            yield
            const entry = source(join(journalRoot, name))
            if (!entry) continue
            const data = object(entry.data)
            if (data?.schemaVersion !== 1 || !text(data.operationId)) { result.blockers.push('Unknown journal record schema/operation'); continue }
            const operationId = String(data.operationId)
            const operationType = String(data.operationType)
            latest.set(operationId, { sourceId: entry.source.id, operationId, operationType, state: String(data.state) })
            if (operationType === 'undo-retention') retentionRecords.push(data as unknown as ThreadJournalRecord)
            const receipt = object(object(data.details)?.receipt)
            if (receipt) {
              const kind: RetentionClaimKind = receipt.kind === 'undo' ? 'redo' : 'undo'
              if (!Array.isArray(receipt.retainedRefs)) { result.blockers.push('Receipt lacks retained ref authority'); continue }
              receiptEntries.push({ sourceId: entry.source.id, receiptId: typeof receipt.id === 'string' ? receipt.id : undefined, kind, retainedRefs: receipt.retainedRefs.map(text) })
            }
          }
        } catch (error) { result.blockers.push(`Journal inventory failed: ${(error as Error).message}`) }
      }
      let expiredReceipts: ReadonlySet<string>
      try { expiredReceipts = expiredReceiptIdsFromJournal(retentionRecords) }
      catch (error) { result.blockers.push(`Undo retention authority is invalid: ${(error as Error).message}`); expiredReceipts = new Set() }
      for (const entry of receiptEntries) {
        const expired = entry.receiptId !== undefined && expiredReceipts.has(entry.receiptId)
        for (const ref of entry.retainedRefs) {
          resource('git-ref', ref, entry.sourceId, expired ? undefined : entry.kind, 'Action remains eligible under the Undo retention policy', task.taskId, repositoryId)
          if (expired && ref) for (const item of resources.values()) if (item.kind === 'git-ref' && item.identity === ref) item.claims = item.claims.filter((claim) => claim.sourceId !== entry.sourceId || !['undo', 'redo'].includes(claim.kind))
          if (named && entry.receiptId !== undefined && namedReceiptClaims.has(entry.receiptId)) resource('git-ref', ref, named.source.id, 'recall', 'Retained named agent episode references this result receipt', task.taskId, repositoryId)
        }
      }
      // An unsettled expiry of kept files only records which refs went, and an unsettled keep removed nothing yet; the purge
      // lists the refs themselves.
      for (const entry of latest.values()) if (!settlesItself(entry.operationType) && ['planned', 'running', 'prepared', 'git_applied', 'context_pending', 'recovery_required'].includes(entry.state)) resource('task-data', task.location, entry.sourceId, 'recovery', `Unsettled operation ${entry.operationId}`, task.taskId)
    }
    // Attachments are retained associations. No blob is unlinked in this phase.
    const messages = source(threadRecordPath(task.location, 'messages.json'))
    if (messages) {
      const walk = (value: unknown, depth = 0): void => {
        if (depth > 40) { result.blockers.push('Attachment graph exceeds supported nesting'); return }
        if (Array.isArray(value)) { value.forEach((item) => walk(item, depth + 1)); return }
        const node = object(value)
        if (!node) return
        // Execution/browser tools embed the complete immutable ArtifactReference in message blocks.
        if (typeof node.id === 'string' && typeof node.profileId === 'string' && typeof node.sha256 === 'string' && typeof node.mediaType === 'string') {
          if (node.profileId !== store.profileId || !/^[a-f0-9-]{36}$/i.test(node.id) || !/^[a-f0-9]{64}$/i.test(node.sha256)) result.blockers.push('Conversation artifact reference has invalid profile or identity')
          else resource('artifact', node.id, messages.source.id, 'conversation-attachment', 'Conversation embeds an immutable artifact reference', task.taskId)
        }
        for (const [key, child] of Object.entries(node)) {
          if (['artifactId', 'artifactRef', 'blobId'].includes(key) && typeof child === 'string') resource('artifact', child, messages.source.id, 'conversation-attachment', 'Conversation references this artifact', task.taskId)
          else if (typeof child === 'object') walk(child, depth + 1)
        }
      }
      walk(messages.data)
    }
  }

  const tasks = pass?.tasks ?? store.list()
  const taskById = pass?.taskById
  const owned = new Map([[record.taskId, record]])
  if (pass) {
    const queue = [record.taskId]
    while (queue.length) {
      for (const child of pass.childrenByParent.get(queue.shift()!) ?? []) {
        if (!owned.has(child.taskId)) { owned.set(child.taskId, child); queue.push(child.taskId) }
      }
    }
  } else {
    for (let added = true; added;) {
      added = false
      for (const task of tasks) if (task.parentTaskId && owned.has(task.parentTaskId) && !owned.has(task.taskId)) { owned.set(task.taskId, task); added = true }
    }
  }
  for (const task of owned.values()) {
    noteLifecycleRead(join(task.location, 'snapshot-workspace.json'))
    noteLifecycleRead(join(task.location, 'workspace.json'))
    if (existsSync(join(task.location, 'snapshot-workspace.json')) && !existsSync(join(task.location, 'workspace.json'))) inSnapshotStore.add(task.taskId)
  }
  for (const task of owned.values()) {
    yield
    yield* inventoryTask(task)
  }
  const config = options.threadLocal ? undefined : source(join(store.profileHome, 'mousse.conf'), false, true)
  const scheduledRuntime = options.threadLocal ? undefined : source(join(store.profileHome, 'scheduled', 'jobs-runtime.json'), false, true)
  if (config) {
    if (pass) {
      if (!pass.scheduledJobs) {
        const rawJobs = object(object(config.data)?.scheduled)?.jobs ?? []
        const blockers: string[] = []
        if (!Array.isArray(rawJobs) || rawJobs.some((item) => !object(item))) blockers.push('Unknown record in scheduled job definitions')
        const byOwner = new Map<string, JsonObject[]>()
        for (const job of rows(rawJobs)) {
          const owner = text(job.threadId)
          if (!owner) continue
          let list = byOwner.get(owner)
          if (!list) byOwner.set(owner, (list = []))
          list.push(job)
        }
        pass.scheduledJobs = { byOwner, blockers }
      }
      result.blockers.push(...pass.scheduledJobs.blockers)
      for (const owner of owned.keys()) {
        for (const job of pass.scheduledJobs.byOwner.get(owner) ?? []) {
          resource('workflow-record', `${config.source.path}#scheduled.jobs/${String(job.id)}`, config.source.id, 'recall', 'Scheduled definition explicitly targets this task', owner)
          if (scheduledRuntime) resource('workflow-record', `${scheduledRuntime.source.path}#${String(job.id)}`, scheduledRuntime.source.id, 'recall', 'Scheduled runtime/history belongs to the task-bound job definition', owner)
        }
      }
    } else {
      for (const job of recordRows(object(object(config.data)?.scheduled)?.jobs ?? [], 'scheduled job definitions')) {
        const owner = text(job.threadId)
        if (!owner || !owned.has(owner)) continue
        resource('workflow-record', `${config.source.path}#scheduled.jobs/${String(job.id)}`, config.source.id, 'recall', 'Scheduled definition explicitly targets this task', owner)
        if (scheduledRuntime) resource('workflow-record', `${scheduledRuntime.source.path}#${String(job.id)}`, scheduledRuntime.source.id, 'recall', 'Scheduled runtime/history belongs to the task-bound job definition', owner)
      }
    }
  }
  const sourceRoots = options.threadLocal ? [] : options.sourceRoots ?? [join(store.profileHome, 'workflow-agent-bindings'), join(store.profileHome, 'workflow-admissions'), join(store.profileHome, 'platform', 'workflows'), join(store.profileHome, 'workflow-runs'), join(store.profileHome, 'agent-runs'), join(store.profileHome, 'scheduled'), join(store.profileHome, 'browser', 'artifact-index')]
  const processSourceRecord = (path: string, data: JsonObject, owner: string, precomputed?: { raw: string; digest: string }): void => {
    try {
      let found: { source: ResourceSource; data: unknown } | undefined
      if (precomputed) {
        if (seenPaths.has(path)) return
        seenPaths.add(path)
        const value: ResourceSource = { id: digest(path), path, digest: precomputed.digest, status: 'verified' }
        result.sources.push(value)
        found = { source: value, data }
      } else {
        found = source(path)
      }
      if (!found) return
      if (data.profileId !== undefined && data.profileId !== store.profileId) { result.blockers.push(`Cross-profile source: ${path}`); return }
      if ((data.version !== undefined && data.version !== 1) || (data.schemaVersion !== undefined && data.schemaVersion !== 1)) { result.blockers.push(`Unknown source schema: ${path}`); return }
      resource('workflow-record', path, found.source.id, 'recall', 'Durable workflow invocation/run association remains retained', owner)
      if (text(data.worktreePath)) {
        const key = text(data.idempotencyKey), registrationRoot = join(store.profileHome, 'workflow-agent-bindings', 'workspaces')
        if (!key || dirname(path) !== registrationRoot || basename(path) !== `${/^[a-f0-9]{64}$/i.test(key) ? key.toLowerCase() : digest(key)}.json` || data.version !== 1 || data.profileId !== store.profileId || data.threadId !== owner || data.lifecycle !== 'ready') throw new Error('Unknown workflow workspace authority')
        if (data.kind === 'scratch') {
          if (data.worktreePath !== join(registrationRoot, basename(path, '.json')) || data.projectCwd !== data.worktreePath || data.branch || data.retainedRef) throw new Error('Scratch workspace source does not own its exact container')
          resource('runtime', text(data.worktreePath), found.source.id, 'recall', 'Registered non-Git workflow scratch container', owner)
        } else {
          const agentId = `wf-${digest(`${store.profileId}:${owner}:${key}`).slice(0, 40)}`
          if (data.kind !== 'git-worktree' || data.branch !== `mousse/agent/${agentId}` || data.retainedRef !== `refs/mousse/workflows/${store.profileId}/${owner}/${agentId}` || !/^[a-f0-9]{32}$/.test(String(data.repositoryId))) throw new Error('Workflow checkout namespace does not match its owner')
          if (!reads.collectingOnly?.()) noteLifecycleRead(join(owned.get(owner)!.location, 'journal'))
          const receipts = reads.collectingOnly?.() ? [] : new ThreadJournal(owned.get(owner)!.location, { readOnly: true }).list().map((entry) => object(object(entry.details)?.receipt))
          // A result is settled once it is pinned and reported (Mousse no longer merges it), or was merged by an older version.
          const reported = typeof data.resultSha === 'string' && /^[a-f0-9]{40,64}$/.test(data.resultSha)
          const integrated = reported || data.resultSha === data.baseSha || (data.baseSnapshot !== undefined && data.resultSha === data.baseSnapshot) || receipts.some((receipt) => receipt?.kind === 'integration' && receipt.operationId === `workflow-integration:${key}` && rows(receipt.contributions).some((contribution) => contribution.actorId === agentId && contribution.resultSha === data.resultSha))
          const claim = integrated ? undefined : 'pending-integration'
          resource('worktree', text(data.worktreePath), found.source.id, claim, 'Workflow result is not pinned and reported yet', owner, text(data.repositoryId))
          resource('git-ref', text(data.retainedRef), found.source.id, claim, 'Workflow source owns its retained result', owner, text(data.repositoryId))
          resource('git-ref', `${text(data.retainedRef)}-base`, found.source.id, claim, 'Workflow source owns the base of its reported result', owner, text(data.repositoryId))
          resource('git-ref', `refs/heads/${data.branch}`, found.source.id, claim, 'Workflow source owns its result branch', owner, text(data.repositoryId))
          resource('git-ref', `refs/mousse/agents/${agentId}`, found.source.id, claim, 'Workflow integration owns its attributed result pin', owner, text(data.repositoryId))
          verifyWorktree(text(data.worktreePath), text(data.branch), text(data.repositoryId))
          resource('workflow-record', `${path}.changes`, found.source.id, undefined, 'Workflow source owns its internal checkpoint journal', owner)
          if (!reads.collectingOnly?.()) internalReceiptRefs(`${path}.changes`, owner, text(data.repositoryId))
        }
      }
      if (object(data.scope) && object(data.ref)) {
        const scope = object(data.scope)!, ref = object(data.ref)!
        if (scope.profileId !== store.profileId || ref.profileId !== store.profileId || data.integrity !== sha256Hex(canonicalJson({ version: data.version, scope: data.scope, ref: data.ref }))) { result.blockers.push(`Invalid browser artifact ownership/integrity: ${path}`); return }
        const artifactId = text(ref.id), sessionId = text(scope.sessionId)
        if (!artifactId || !/^[a-f0-9-]{36}$/i.test(artifactId) || !sessionId || !/^[a-zA-Z0-9:_-]{1,160}$/.test(sessionId)) { result.blockers.push(`Invalid browser artifact identity: ${path}`); return }
        resource('artifact', artifactId, found.source.id, 'conversation-attachment', 'Browser artifact index explicitly owns this reference', owner)
        resource('runtime', join(store.profileHome, 'artifacts', artifactId), found.source.id, 'conversation-attachment', 'Artifact metadata and blob container are retained by the browser index', owner)
        const metadata = source(join(store.profileHome, 'artifacts', artifactId, 'meta.json'), true)
        if (metadata && canonicalJson(metadata.data) !== canonicalJson(ref)) result.blockers.push(`Artifact metadata differs from its ownership index: ${artifactId}`)
        resource('runtime', join(store.profileHome, 'browser', 'worker-artifacts', store.profileId, sessionId), found.source.id, 'conversation-attachment', 'Browser session artifact container retained; individual unindexed files are not disposal-authorized', owner)
      }
      if (basename(path) === 'manifest.json' && text(data.runId)) {
        const runRoot = dirname(path)
        resource('workflow-record', runRoot, found.source.id, 'recall', 'Run manifest owns its checkpoint, results, scripts, staging and journal', owner)
        for (const name of ['checkpoint.json', 'input.json', 'policy.json', 'bundle', 'journal.ndjson', 'results', 'scripts', 'staging']) resource('workflow-record', join(runRoot, name), found.source.id, 'recall', 'Run-scoped durable execution material remains retained', owner)
        const checkpoint = source(join(runRoot, 'checkpoint.json'), true)
        if (checkpoint) for (const artifact of recordRows(object(checkpoint.data)?.artifacts ?? [], 'workflow checkpoint artifacts')) {
          const artifactId = text(artifact.id)
          resource('artifact', artifactId, checkpoint.source.id, 'conversation-attachment', 'Workflow checkpoint references this result artifact', owner)
          if (artifactId && /^[a-f0-9-]{36}$/i.test(artifactId)) resource('runtime', join(store.profileHome, 'artifacts', artifactId), checkpoint.source.id, 'conversation-attachment', 'Workflow result artifact metadata/blob container', owner)
        }
      }
      if (basename(path) === 'run.json' && text(data.runId)) resource('workflow-record', dirname(path), found.source.id, 'recall', 'Agent execution record owns its immutable snapshot, approvals and scratch workspace', owner)
      for (const pin of recordRows(data.pins ?? [], 'workflow agent pins')) {
        const snapshotHash = text(pin.snapshotHash)
        if (!snapshotHash || !/^[a-f0-9]{64}$/i.test(snapshotHash)) { result.blockers.push(`Invalid workflow snapshot pin: ${path}`); continue }
        const snapshotPath = join(store.profileHome, 'workflow-agent-bindings', 'snapshots', `${snapshotHash}.json`)
        const snapshot = source(snapshotPath, true)
        resource('workflow-record', snapshotPath, found.source.id, 'recall', 'Owned agent admission pins this immutable definition/context snapshot', owner)
        if (snapshot && (object(snapshot.data)?.profileId !== store.profileId || object(snapshot.data)?.snapshotHash !== snapshotHash)) result.blockers.push(`Workflow snapshot owner mismatch: ${snapshotPath}`)
      }
      const executionId = text(data.executionThreadId)
      if (executionId && !owned.has(executionId)) result.blockers.push(`Workflow execution thread lacks durable ownership edge: ${executionId}`)
      if (path.includes(`${join('workflow-agent-bindings', 'invocations')}`) && !executionId) result.blockers.push(`Legacy workflow invocation lacks execution ownership: ${path}`)
    } catch (error) { result.blockers.push(`Cannot verify source container ${relative(store.profileHome, path)}: ${(error as Error).message}`) }
  }
  const artifactIndexRoot = join(store.profileHome, 'browser', 'artifact-index')
  if (pass && !options.threadLocal && !options.sourceRoots) {
    if (!pass.sourceIndex) {
      const globalBlockers: string[] = []
      const byOwner = new Map<string, IndexedSourceRecord[]>()
      const requestOwners = new Map<string, string>()
      let order = 0
      const indexWalk = (root: string, path: string, depth = 0): void => {
        try {
          noteLifecycleRead(path)
          let stat: ReturnType<typeof lstatSync>
          try { stat = lstatSync(path) }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
          assertLifecyclePath(root, path)
          if (stat.isSymbolicLink()) throw new Error('Source container is a link')
          if (stat.isDirectory()) {
            if (depth > 8) throw new Error('Source container exceeds supported nesting')
            for (const name of readdirSync(path).sort()) if (!['snapshots', 'staging', 'scripts', 'results', 'bundle', 'workspace', 'artifacts', 'cache'].includes(name)) indexWalk(root, join(path, name), depth + 1)
            return
          }
          if (!path.endsWith('.json')) return
          if (stat.size > 32 * 1024 * 1024) throw new Error('Known source record exceeds the bounded inventory limit')
          const raw = readFileSync(path, 'utf8')
          const data = object(JSON.parse(raw))
          if (root === artifactIndexRoot) {
            const scope = object(data?.scope), ref = object(data?.ref)
            if (!data || data.version !== 1 || !scope || !ref || !text(scope.threadId) || scope.profileId !== store.profileId || ref.profileId !== store.profileId || !pass.taskById.has(scope.threadId as string) || data.integrity !== sha256Hex(canonicalJson({ version: data.version, scope: data.scope, ref: data.ref }))) throw new Error('Browser artifact index has unknown ownership, schema or integrity')
          }
          if (!data) return
          const context = object(data.context) ?? object(data.manifest) ?? object(data.request) ?? object(data.scope)
          const owner = text(data.parentThreadId) ?? text(data.threadId) ?? text(context?.threadId) ?? requestOwners.get(String(data.requestId ?? ''))
          if (!owner) return
          const requestId = text(data.requestId) ?? text(context?.requestId)
          if (requestId) requestOwners.set(requestId, owner)
          let list = byOwner.get(owner)
          if (!list) byOwner.set(owner, (list = []))
          list.push({ order: order++, path, raw, digest: digest(raw), data, owner })
        } catch (error) { globalBlockers.push(`Cannot verify source container ${relative(store.profileHome, path)}: ${(error as Error).message}`) }
      }
      for (const root of sourceRoots) indexWalk(root, root)
      pass.sourceIndex = { globalBlockers, byOwner }
    }
    result.blockers.push(...pass.sourceIndex.globalBlockers)
    const matched: IndexedSourceRecord[] = []
    for (const owner of owned.keys()) {
      const list = pass.sourceIndex.byOwner.get(owner)
      if (list) matched.push(...list)
    }
    if (matched.length > 1) matched.sort((a, b) => a.order - b.order)
    for (const entry of matched) processSourceRecord(entry.path, entry.data, entry.owner, entry)
  } else {
    const requestOwners = new Map<string, string>()
    const walkSources = (root: string, path: string, depth = 0): void => {
      try {
        noteLifecycleRead(path)
        let stat: ReturnType<typeof lstatSync>
        try { stat = lstatSync(path) }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
        assertLifecyclePath(root, path)
        if (stat.isSymbolicLink()) throw new Error('Source container is a link')
        if (stat.isDirectory()) {
          if (depth > 8) throw new Error('Source container exceeds supported nesting')
          for (const name of readdirSync(path).sort()) if (!['snapshots', 'staging', 'scripts', 'results', 'bundle', 'workspace', 'artifacts', 'cache'].includes(name)) walkSources(root, join(path, name), depth + 1)
          return
        }
        if (!path.endsWith('.json')) return
        if (stat.size > 32 * 1024 * 1024) throw new Error('Known source record exceeds the bounded inventory limit')
        // Ownership must be explicit in known record fields, never inferred from directory names.
        const data = object(JSON.parse(readFileSync(path, 'utf8')))
        if (root === artifactIndexRoot) {
          const scope = object(data?.scope), ref = object(data?.ref)
          const hasTask = (id: string) => taskById ? taskById.has(id) : tasks.some((task) => task.taskId === id)
          if (!data || data.version !== 1 || !scope || !ref || !text(scope.threadId) || scope.profileId !== store.profileId || ref.profileId !== store.profileId || !hasTask(scope.threadId as string) || data.integrity !== sha256Hex(canonicalJson({ version: data.version, scope: data.scope, ref: data.ref }))) throw new Error('Browser artifact index has unknown ownership, schema or integrity')
        }
        if (!data) return
        const context = object(data.context) ?? object(data.manifest) ?? object(data.request) ?? object(data.scope)
        const owner = text(data.parentThreadId) ?? text(data.threadId) ?? text(context?.threadId) ?? requestOwners.get(String(data.requestId ?? ''))
        if (!owner || !owned.has(owner)) return
        const requestId = text(data.requestId) ?? text(context?.requestId)
        if (requestId) requestOwners.set(requestId, owner)
        processSourceRecord(path, data, owner)
      } catch (error) { result.blockers.push(`Cannot verify source container ${relative(store.profileHome, path)}: ${(error as Error).message}`) }
    }
    for (const root of sourceRoots) walkSources(root, root)
  }
  for (const artifact of [...resources.values()].filter((item) => item.kind === 'artifact' && /^[a-f0-9-]{36}$/i.test(item.identity))) {
    for (const claim of artifact.claims) resource('runtime', join(store.profileHome, 'artifacts', artifact.identity), claim.sourceId, claim.kind, 'Artifact association owns its metadata/blob container', claim.ownerTaskId)
  }
  for (const task of owned.values()) {
    const manifestRoot = join(store.root, 'workspaces', task.taskId)
    noteLifecycleRead(manifestRoot)
    if (!existsSync(manifestRoot)) continue
    assertLifecyclePath(store.root, manifestRoot)
    for (const name of readdirSync(manifestRoot).filter((name) => name.endsWith('.json'))) {
      const found = source(join(manifestRoot, name), true)
      if (!found) continue
      const value = object(found.data)
      if (value?.schemaVersion !== 1 || value.profileId !== store.profileId || value.taskId !== task.taskId) { result.blockers.push('Unknown workspace reconstruction manifest'); continue }
      const ownerClaims = [...resources.values()].find((entry) => entry.kind === 'worktree' && entry.identity === value.worktreePath)?.claims ?? []
      const claims = ownerClaims.length ? ownerClaims.map((entry) => entry.kind) : [undefined]
      for (const claim of claims) {
        resource('git-ref', text(value.baseRef), found.source.id, claim, 'Workspace owner retains its reconstruction base', task.taskId, text(value.repositoryId))
        resource('git-ref', text(value.resultRef), found.source.id, claim, 'Workspace owner retains its reconstruction result', task.taskId, text(value.repositoryId))
        // The files of a worktree that held uncommitted work, kept as a snapshot until the owner is permanently deleted.
        resource('git-ref', text(value.snapshotRef), found.source.id, claim, 'Workspace owner retains its uncommitted files', task.taskId, text(value.repositoryId))
        for (const ref of Array.isArray(value.keptRefs) ? value.keptRefs : []) resource('git-ref', text(ref), found.source.id, claim, 'Workspace owner retains an earlier pin of its files', task.taskId, text(value.repositoryId))
        // Git's own data of a deleted worktree (its configuration, HEAD history and own refs), kept for a rebuild.
        resource('git-ref', text(value.adminRef), found.source.id, claim, "Workspace owner retains Git's own data of its worktree", task.taskId, text(value.repositoryId))
        resource('runtime', found.source.path, found.source.id, claim, 'Workspace reconstruction metadata follows its owner claims', task.taskId)
      }
    }
  }
  result.resources = [...resources.values()]
  result.blockers = [...new Set([...result.blockers, ...reads.missing])]
  if (!reads.collectingOnly?.()) validateResourceInventory(result)
  return result
}
