import { spawnGitSync, withGitDiskAdmission } from '../git/gitSpawn'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, rmSync, type Stats } from 'node:fs'
import { lstat, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, parse, resolve, sep } from 'node:path'
import type { GitRecord, ThreadAction } from '../../shared/threadActions'
import { onlyExcludedIgnored } from '../git/excludedIgnored'
import { englishMessagesEnv } from '../git/gitProcess'
import { activeHiddenStore, builtInPathspecs, ensureStoreRules, outsideHiddenStore } from '../git/hiddenStore'
import { gitAsync, gitEnv, gitStep, ownGitRunner, guarded, guardedAsync, LISTING, mergeTreesSteps, MOUSSE_COMMIT_ENV, mousseCommitEnvNow, MOUSSE_DIRECTORY, NOT_MOUSSE, operationInProgressSteps, runGitProcess, tryGit, tryGitAsync, tryGitStep, treeOfAsync, treeOfSteps } from './git'
import { readFrozenEntryAsync, type FrozenEntryProof } from '../lifecycle/verifiedDelete'
import { readConvertedAsync } from './heldBytes'
import { ROUND_TRIP_BUDGET, roundTripsAsync, storeCheckedAsync, sweepCopiesAsync, type RoundTrip, type RoundTripAsk, type Stored } from './filterRoundTrip'
import { driversOffAsync, driversOffOf, withScopedGitConfig } from '../git/gitEnv'
import { repoProgramSettings, repoProgramSettingsAsync } from '../git/repoPrograms'
import { createOnlyAsync, removeProvenAsync } from './provenDiscard'
import { keepCopy } from './keptCopies'
import { restoreCommandsText, restoreFileCommand, restoreKindOf, restoreShell, type RestoreKind, type RestoreShell } from './restoreCommands'
import { files as disk, runAsync, step, type Steps } from './steps'
import type { DiscardGit } from './provenDiscard'
import { GIT_NULL_DEVICE } from '../git/gitNullDevice'
import type { RestoreReview } from '../../shared/promptHistory'
import { retentionWindowText } from '../../shared/undoRetention'
import { timeGitSync } from '../diagnostics/turnBoundary'
import { turnBoundaryStep } from '../diagnostics/turnBoundary'
import { branchOfHeadRef, repositoryFactsStep, type RepositoryFacts } from '../git/repositoryFacts'
import { gitEnvFor, gitFile } from '../git/gitExecutable'
import { MOUSSE_COMMIT_EMAIL, MOUSSE_COMMIT_NAME } from '../git/mousseCommitIdentity'

/**
 * Workspace snapshots (docs/workspace-snapshots.md): a commit whose tree is every file of a worktree (tracked and
 * untracked, never ignored files or `.mousse/`), built with a private index so that HEAD, the branches, the real
 * index and the files are never touched. Its parent is the worktree's HEAD, so it is reachable from nowhere until a
 * ref under `refs/mousse/` pins it.
 *
 * A folder with no Git Mousse may use has its snapshots in a hidden store instead (`inHiddenStore`): the same
 * commands run with `--git-dir` and `--work-tree`, the store's own index is the persistent one, and a snapshot has no
 * parent because there is no HEAD.
 *
 * Everything here that reads or writes the folder is written as steps (`steps.ts`): each exported function has a
 * synchronous form and an `...Async` form that never blocks the daemon, and both run the same Git commands in the
 * same order. Mousse's actions use the async forms.
 */
export interface Snapshot {
  sha: string
  tree: string
  /** The worktree's HEAD when the snapshot was taken; absent in a repository with no commit. */
  head?: string
  /** The branch HEAD was on; absent when detached. */
  branch?: string
  /** A merge, rebase, revert or cherry-pick that was waiting in the worktree. */
  operationInProgress?: string
  /** What is in the worktree but not in the snapshot, and why. Reported, never a reason to fail the snapshot. */
  coverageGaps?: CoverageGap[]
  /**
   * The tree of the files' exact bytes on disk (`exactTreeSteps`), recorded with the snapshot; absent for a snapshot
   * taken before snapshots recorded one, and in a hidden store, whose `tree` already holds exact bytes.
   */
  exactTree?: string
}

export interface CoverageGap { path: string; reason: string }

/** The words for what a snapshot left out, or undefined when it covers everything. Ignored files are left out by design and never listed. */
export function coverageNotice(...lists: Array<CoverageGap[] | undefined>): string | undefined {
  const gaps = [...new Map(lists.flatMap((list) => list ?? []).map((gap) => [`${gap.path}\0${gap.reason}`, gap])).values()]
  if (!gaps.length) return undefined
  const named = gaps.slice(0, GAPS_NAMED).map((gap) => `${gap.path} (${gap.reason})`).join(', ')
  return `Not covered: ${named}${gaps.length > GAPS_NAMED ? ` and ${gaps.length - GAPS_NAMED} more` : ''}.`
}
const GAPS_NAMED = 10

/** A filtered file's gap that a later snapshot closes by itself: not checked yet, or not stored yet (`filterVerdicts`). */
const deferredGap = (gap: CoverageGap): boolean => gap.reason.startsWith('not checked yet') || gap.reason.startsWith('not stored yet')

/**
 * `lists` merged, as a restore that took the files from snapshot `from` to `to` names them: a filtered file not checked
 * or stored yet is named only when the restore changed it. One it left alone was never written, so naming it says
 * nothing about the restore.
 */
export async function namedGapsAsync(cwd: string, from: string, to: string, ...lists: Array<CoverageGap[] | undefined>): Promise<CoverageGap[]> {
  const gaps = lists.flatMap((list) => list ?? [])
  if (!gaps.some(deferredGap)) return gaps
  // Git's form says it all: a file with such a gap has no exact bytes on that side to compare.
  const listed = await tryGitAsync(cwd, ['diff-tree', '-r', '-z', '--no-renames', '--name-only', from, to], undefined, LISTING)
  // When the difference cannot be read, every gap is named.
  if (!listed.ok) return gaps
  const changed = new Set(nul(listed.stdout))
  return gaps.filter((gap) => !deferredGap(gap) || changed.has(gap.path))
}

/**
 * `gaps` as a turn from snapshot `from` to `to` names them. A turn may have changed only the bytes a filter drops, which
 * nothing shows for a file whose exact bytes one end does not have: it is named too. A repository with thousands of
 * filtered files has them all unchecked on its first turns, so more than a notice names are one entry with their number.
 */
export async function turnGapsAsync(cwd: string, from: string, to: string, gaps: CoverageGap[]): Promise<CoverageGap[]> {
  const named = new Set(await namedGapsAsync(cwd, from, to, gaps))
  const unshown = new Set(gaps.filter((gap) => !named.has(gap)).map((gap) => gap.path)).size
  return unshown <= GAPS_NAMED ? gaps : [{ path: `${unshown.toLocaleString('en-US')} files under a Git filter`, reason: 'not checked yet, so a change to only what the filter drops is not seen' }, ...named]
}
const NESTED_WITHOUT_COMMIT = 'nested repository with no commits'
const UNREADABLE = 'unreadable'
const NESTED_COMMIT_ONLY = 'nested repository; only its commit is recorded'

/**
 * Nested repositories (and submodules) the snapshot records as a link to their commit, whose own files differ from
 * it: uncommitted or untracked changes in them are not in the snapshot. A clean one is fully covered by its commit.
 * The check never refreshes the nested repository's index.
 */
function* nestedWithChanges(top: string, env: NodeJS.ProcessEnv, skip: CoverageGap[]): Steps<CoverageGap[]> {
  const links = (yield* gitStep(top, ['ls-files', '-s', '-z'], env, undefined, LISTING)).split('\0').filter((line) => line.startsWith('160000 ')).map((line) => line.slice(line.indexOf('\t') + 1))
  const present: string[] = []
  for (const path of links) if (!skip.some((gap) => gap.path === path) && (yield* disk.exists(join(top, path, '.git')))) present.push(path)
  const changed: CoverageGap[] = []
  for (const path of present) {
    // The nested repository's own Git, never a hidden store whose folder holds it.
    const status = yield* outsideStore(join(top, path), ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'])
    if (!status.ok || status.stdout !== '') changed.push({ path, reason: NESTED_COMMIT_ONLY })
  }
  return changed
}

/** `tryGit` in a repository nested in a store's folder: its own Git, never the store. */
function outsideStore(cwd: string, args: string[]): Steps<{ ok: boolean; stdout: string; stderr: string }> {
  return step(() => outsideHiddenStore(() => tryGit(cwd, args)), () => outsideHiddenStore(() => tryGitAsync(cwd, args)))
}

export interface SnapshotInput {
  /** Why it was taken, for the commit message: "turn end", "before undo". One line. */
  reason: string
  threadId?: string
  operationId?: string
}

const SUBJECT = 'mousse snapshot: '

interface LastSnapshot { sha: string; tree: string; head?: string; uncovered?: string; exact?: string }

/**
 * What a snapshot did not cover, kept with it (a `Mousse-Uncovered:` line of its commit): its coverage gaps, and the
 * ignored files and folders that were there (collapsed to their folder, at most `IGNORED_RECORDED`). A restore reads it
 * so it never deletes or writes over what was there but not recorded. `truncated`: more were ignored than recorded.
 * `exactGaps`: the files whose exact bytes the snapshot does not hold, only Git's form of them (see the exact-bytes
 * note), under a key of their own (`x`). They are reported, never left out of a restore: a restore writes Git's form.
 */
export interface Uncovered { gaps: CoverageGap[]; ignored: string[]; truncated: boolean; exactGaps: CoverageGap[] }

const UNCOVERED_LINE = 'Mousse-Uncovered: '
const IGNORED_RECORDED = 2000

/** The ignored files and folders in the folder now, collapsed to their folder; never `.mousse`. */
function* ignoredNow(top: string): Steps<{ ignored: string[]; truncated: boolean }> {
  const listed = yield* tryGitStep(top, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], undefined, LISTING)
  if (!listed.ok) return { ignored: [], truncated: true }
  const all = listed.stdout.split('\0').filter((path) => path && path !== '.mousse/' && !path.startsWith('.mousse/'))
  return { ignored: all.slice(0, IGNORED_RECORDED), truncated: all.length > IGNORED_RECORDED }
}

/** The record of what `sha` did not cover, or undefined for a snapshot taken before snapshots kept one. */
export function* snapshotUncoveredSteps(top: string, sha: string): Steps<Uncovered | undefined> {
  const commit = yield* tryGitStep(top, ['cat-file', 'commit', sha], undefined, LISTING)
  if (!commit.ok) return undefined
  const line = commit.stdout.split('\n').find((entry) => entry.startsWith(UNCOVERED_LINE))
  if (!line) return undefined
  try {
    const value = JSON.parse(line.slice(UNCOVERED_LINE.length)) as { g?: CoverageGap[]; i?: string[]; t?: boolean; x?: CoverageGap[] }
    return { gaps: Array.isArray(value.g) ? value.g : [], ignored: Array.isArray(value.i) ? value.i : [], truncated: value.t === true, exactGaps: Array.isArray(value.x) ? value.x : [] }
  } catch {
    return undefined
  }
}


export function snapshotUncoveredAsync(top: string, sha: string): Promise<Uncovered | undefined> {
  return runAsync(snapshotUncoveredSteps(top, sha))
}

/** The `Mousse-Uncovered:` value for a snapshot, and whether it says anything: no record and an empty one mean the same. */
function uncoveredRecord(gaps: CoverageGap[], ignored: string[], truncated: boolean, exactGaps: CoverageGap[]): { value: string; any: boolean } {
  const value = JSON.stringify({ g: gaps, i: ignored, ...(truncated ? { t: true } : {}), ...(exactGaps.length ? { x: exactGaps } : {}) })
  return { value, any: Boolean(gaps.length || ignored.length || truncated || exactGaps.length) }
}

/** The reason `path` was not covered in `record`, or undefined when the record covers it. */
function uncoveredReason(record: Uncovered, path: string): string | undefined {
  const within = (root: string): boolean => root === '.' || path === root || path.startsWith(`${root.replace(/\/$/, '')}/`)
  const gap = record.gaps.find((entry) => within(entry.path))
  if (gap) return gap.reason
  return record.ignored.some((entry) => entry.endsWith('/') ? within(entry) : entry === path) ? 'ignored' : undefined
}

/** What a hidden store refuses to snapshot, so that a folder too large to walk quickly never slows or fails a turn. */
export interface SnapshotLimits {
  /** Files in a snapshot. */
  files: number
  /** Their total size. */
  bytes: number
  /** One file's size. */
  fileBytes: number
}

const DEFAULT_LIMITS: SnapshotLimits = { files: 50_000, bytes: 1024 ** 3, fileBytes: 50 * 1024 ** 2 }
let limits: SnapshotLimits = { ...DEFAULT_LIMITS }

/** For tests: the limits a hidden store applies. No argument restores the defaults. */
export function configureSnapshotLimits(next: Partial<SnapshotLimits> = {}): void {
  limits = { ...DEFAULT_LIMITS, ...next }
}

/** Snapshots are off for this folder: the reason is for the person, and the turn that met it carries on without them. */
export class SnapshotRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SnapshotRefusedError'
  }

  /** The reason as a coverage gap names it: "too large (more than 1 GB)". */
  get gapReason(): string {
    return this.message.replace(/^Undo is off for this folder because it is /, '').replace(/\.$/, '')
  }
}

function* canonicalPath(path: string): Steps<string> {
  const resolved = resolve(path)
  try { return yield* disk.realpathNative(resolved) } catch { return resolved }
}

/** System folders a snapshot never holds, nor anything inside them. */
const SYSTEM_FOLDERS = process.platform === 'win32'
  ? [process.env.SystemRoot ?? 'C:\\Windows', process.env.ProgramFiles ?? 'C:\\Program Files', process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', process.env.ProgramData ?? 'C:\\ProgramData']
  : ['/etc', '/usr', '/bin', '/sbin', '/System', '/Library']

/**
 * A folder that must never be snapshotted: the filesystem root, the home folder or a folder that holds it, or a system
 * folder (`/etc`, `/usr`, `/System`, `/Library`, `C:\\Windows`, `C:\\Program Files`, `C:\\ProgramData`) or a folder in one.
 * A project there would put someone's whole account, or the system, in a store.
 */

/** Whether `path` is a folder a snapshot must never hold (see `unsafeSnapshotRoot`). Reads without blocking. */
export function isUnsafeSnapshotRootAsync(path: string, home = homedir()): Promise<boolean> {
  return runAsync(unsafeSnapshotRoot(path, home))
}

function* unsafeSnapshotRoot(path: string, home = homedir()): Steps<boolean> {
  const target = yield* canonicalPath(path)
  if (target === parse(target).root) return true
  const user = yield* canonicalPath(home)
  if (user === target || user.startsWith(target.endsWith(sep) ? target : `${target}${sep}`)) return true
  const fold = (value: string): string => process.platform === 'win32' ? value.toLowerCase() : value
  const systems: string[] = []
  for (const system of SYSTEM_FOLDERS) systems.push(yield* canonicalPath(system))
  return systems.some((system) => fold(target) === fold(system) || fold(target).startsWith(fold(system.endsWith(sep) ? system : `${system}${sep}`)))
}

const UNSAFE_ROOT = 'Undo is off for this folder because it is a home or system folder.'

function sizeText(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${Math.round(bytes / 1024 ** 3)} GB`
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`
  return bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} bytes`
}

/** The files a snapshot would hold, as `git add -A` finds them: tracked by the store's index, or new and not ignored. */
function candidateFiles(top: string): Steps<string[]> {
  const args = ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.', ...builtInPathspecs().exclude]
  const options = { maxBuffer: 32 * 1024 * 1024, timeout: 60_000 }
  return step(
    () => listedCandidates(timeGitSync(() => spawnGitSync(gitFile(), guarded(top, args), { cwd: top, encoding: 'utf8', env: gitEnvFor(gitEnv(top)), ...options }))),
    () => withGitDiskAdmission(top, async () => listedCandidates(await runGitProcess(await guardedAsync(top, args), { cwd: top, env: gitEnv(top), ...options })))
  )
}

function listedCandidates(result: { status: number | null; stdout: string; stderr: string; error?: Error }): string[] {
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code
  // A listing that does not fit, or does not end in a minute, is a folder past the limit.
  if (code === 'ENOBUFS' || code === 'ETIMEDOUT') throw new SnapshotRefusedError(`Undo is off for this folder because it is too large (more than ${limits.files.toLocaleString('en-US')} files).`)
  if (result.error || result.status !== 0) throw new Error((result.stderr ?? '').trim() || 'git ls-files failed')
  return result.stdout.split('\0').filter(Boolean)
}

/** Built-in exclusions that are not worth naming: Git's and Mousse's own folders, and caches. */
const UNNAMED_EXCLUSIONS = new Set(['.git', '.mousse', '.DS_Store', '__pycache__'])
const LEFT_OUT_BY_MOUSSE = 'dependency or build folder, never kept in snapshots'

/**
 * The folders of the built-in list that are in the folder, read after they were taken out of the store's index: what
 * the snapshot does not hold, whatever the folder's `.gitignore` says. Only the store's exclude file is read, so a
 * `!pattern` of the folder's does not hide one.
 */
function* excludedFolders(top: string, gitDir: string): Steps<CoverageGap[]> {
  const exclude = join(gitDir, 'info', 'exclude')
  const listed = (yield* disk.exists(exclude))
    ? yield* tryGitStep(top, ['ls-files', '-z', '--others', '--ignored', '--directory', `--exclude-from=${exclude}`], undefined, LISTING)
    : { ok: true, stdout: '' }
  return (listed.ok ? listed.stdout.split('\0').filter(Boolean) : [])
    .map((path) => path.replace(/\/$/, ''))
    .filter((path) => !UNNAMED_EXCLUSIONS.has(path.split('/').at(-1)!))
    .map((path) => ({ path, reason: LEFT_OUT_BY_MOUSSE }))
}

/**
 * The files over the size limit a hidden store leaves out of a snapshot of its folder (kept out of the store's index).
 * A home or system folder, or one past the file count or total size, cannot be snapshotted at all and is refused. The
 * walk is the one `git add -A` makes next, so Git's own ignore rules and the built-in list decide what counts.
 */
function* hiddenStoreCoverage(top: string): Steps<{ leftOut: CoverageGap[] }> {
  if (yield* unsafeSnapshotRoot(top)) throw new SnapshotRefusedError(UNSAFE_ROOT)
  const files = yield* candidateFiles(top)
  if (files.length > limits.files) throw new SnapshotRefusedError(`Undo is off for this folder because it is too large (more than ${limits.files.toLocaleString('en-US')} files).`)
  const leftOut: CoverageGap[] = []
  let total = 0
  for (let start = 0; start < files.length; start += SIZE_BATCH) {
    const batch = files.slice(start, start + SIZE_BATCH)
    const sizes = yield* fileSizes(batch.map((path) => join(top, path)))
    for (const [index, path] of batch.entries()) {
      const size = sizes[index]
      // Not a file (a nested repository, kept as a link and not read), or gone since it was listed.
      if (size === undefined) continue
      if (size > limits.fileBytes) {
        leftOut.push({ path, reason: `over ${sizeText(limits.fileBytes)}` })
        continue
      }
      total += size
      if (total > limits.bytes) throw new SnapshotRefusedError(`Undo is off for this folder because it is too large (more than ${sizeText(limits.bytes)}).`)
    }
  }
  return { leftOut }
}

/** Files whose size is read together, so a folder of many files is not walked one call at a time. */
const SIZE_BATCH = 256

/** The size of each path that is a file; undefined for anything else, or a path that cannot be read. */
function fileSizes(paths: string[]): Steps<Array<number | undefined>> {
  const sizeOf = (info: Stats): number | undefined => info.isFile() ? info.size : undefined
  return step(
    () => paths.map((path) => { try { return sizeOf(lstatSync(path)) } catch { return undefined } }),
    () => Promise.all(paths.map((path) => lstat(path).then(sizeOf, () => undefined)))
  )
}

interface PrivateFiles {
  directory: string
  /** The persistent private index of the snapshot's tree. */
  index: string
  /**
   * Present when every entry of `index` was read while Git converted none of its paths, so its tree holds the bytes on
   * disk (`exactTreeSteps`). Git re-reads only files whose stat data changed: one read while Git converted keeps its
   * converted blob after the setting is turned off. Absent for a hidden store, whose index never converts.
   */
  plain?: string
  /**
   * The folder's own index, which Git keeps for its worktree (absent for a hidden store, which has none). A private index
   * made from nothing starts from its stat data where it can (`seededIndex`).
   */
  worktreeIndex?: string
  /** The persistent private index of its exact tree, updated with conversions off (`exactTreeSteps`). */
  exactIndex: string
  /** The persistent private index of the files under a filter, holding their raw blob ids only (`filterVerdicts`). */
  filteredIndex: string
  /** What `filterVerdicts` found for each of those files, by path. */
  verdicts: string
  /** The files a check was stopped on, which the next one asks last. */
  stalled: string
  last: string
  /** The repository's `info/attributes` (absent for a hidden store, whose own does not convert). */
  infoAttributes?: string
}

/** `rev-parse --show-toplevel`, from the turn's shared facts when they are open (`repositoryFacts.ts`). */
function* topOf(cwd: string): Steps<string> {
  return (yield* repositoryFactsStep(cwd))?.top ?? (yield* gitStep(cwd, ['rev-parse', '--show-toplevel']))
}

function* privateFiles(top: string, facts?: RepositoryFacts): Steps<PrivateFiles> {
  const store = activeHiddenStore(top)
  if (store) {
    // The store has no worktree index of anyone's, so its own is the persistent one: `git diff` against the folder reads it.
    const directory = join(store.gitDir, 'mousse')
    yield* disk.mkdir(directory)
    return { directory, index: join(store.gitDir, 'index'), exactIndex: join(directory, EXACT_INDEX), filteredIndex: join(directory, FILTERED_INDEX), verdicts: join(directory, FILTER_VERDICTS), stalled: join(directory, FILTER_STALLED), last: join(directory, 'snapshot-last.json') }
  }
  // `--git-path` keeps names Git doesn't know in the worktree's own Git directory, so each linked worktree has its own.
  const [mousse, info] = facts ? [facts.mousseDir, facts.infoAttributes] : (yield* gitStep(top, ['rev-parse', '--git-path', 'mousse', '--git-path', 'info/attributes'])).split(/\r?\n/)
  const directory = resolve(top, mousse!)
  yield* disk.mkdir(directory)
  return { directory, index: join(directory, 'snapshot-index'), plain: join(directory, 'snapshot-index-plain'), worktreeIndex: join(dirname(directory), 'index'), exactIndex: join(directory, EXACT_INDEX), filteredIndex: join(directory, FILTERED_INDEX), verdicts: join(directory, FILTER_VERDICTS), stalled: join(directory, FILTER_STALLED), last: join(directory, 'snapshot-last.json'), infoAttributes: resolve(top, info!) }
}

/** The file name of the exact tree's persistent private index, next to the snapshot's own (`gitPolicy.ts` knows it). */
const EXACT_INDEX = 'snapshot-exact-index'
/** The file name of the filtered files' private index of raw blob ids (`gitPolicy.ts` knows it too). */
const FILTERED_INDEX = 'snapshot-filtered-index'
const FILTER_VERDICTS = 'snapshot-filter-verdicts.json'
const FILTER_STALLED = 'snapshot-filter-stalled'

function* headOf(top: string): Steps<string | undefined> {
  // A hidden store has no HEAD, whatever the folder's own repository says.
  if (activeHiddenStore(top)) return undefined
  return (yield* tryGitStep(top, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'])).stdout || undefined
}

/**
 * Repositories inside the worktree that have no commit yet (an agent ran `git init` or a project generator there).
 * `git add` records a nested repository as a link to its HEAD, so it cannot add one with none, and the whole snapshot
 * would fail. A snapshot leaves them out instead, as it leaves out the files of every nested repository. Looked for
 * only after an add failed, so a worktree without one is walked once.
 */
function* nestedRepositoriesWithoutCommit(top: string, env: NodeJS.ProcessEnv): Steps<string[]> {
  // Git lists a nested repository it would add as one entry ending in a slash.
  const untracked = (yield* gitStep(top, ['ls-files', '-z', '--others', '--exclude-standard'], env, undefined, LISTING)).split('\0')
  const without: string[] = []
  for (const path of untracked.filter((entry) => entry.endsWith('/')).map((entry) => entry.slice(0, -1))) {
    if (!(yield* outsideStore(join(top, path), ['rev-parse', '--verify', '-q', 'HEAD^{commit}'])).ok) without.push(path)
  }
  return without
}

const nul = (text: string): string[] => text.split('\0').filter(Boolean)
const literal = (paths: string[]): string[] => paths.map((path) => `:(literal)${path}`)
const ownPath = (path: string): boolean => path !== '.mousse' && !path.startsWith('.mousse/')

/** Git with the paths on standard input, for path lists too long for the command line. */
function gitWithPaths(top: string, args: string[], paths: string[], env?: NodeJS.ProcessEnv): Steps<string> {
  return gitStep(top, [...args, '--pathspec-from-file=-', '--pathspec-file-nul'], env, literal(paths).join('\0') + '\0')
}

/**
 * Makes the private index follow the files Git tracks, for the ones `add -A` cannot see: ignored files. A file that is
 * ignored but tracked by HEAD or by the real index (force-added) is in the snapshot whenever it is on disk, and an
 * ignored file that neither tracks any more leaves it. Reads HEAD and the real index; writes only the private index.
 */
function* followTrackedFiles(top: string, env: NodeJS.ProcessEnv, head: string | undefined, skip: string[] = []): Steps<void> {
  // HEAD's paths the private index lacks (it was seeded from an older HEAD), and the real index's ignored entries.
  const fromHead = head ? nul(yield* gitStep(top, ['diff-index', '--cached', '--no-renames', '--diff-filter=D', '--name-only', '-z', head], env, undefined, LISTING)) : []
  const fromIndex = nul(yield* gitStep(top, ['ls-files', '-z', '--cached', '--ignored', '--exclude-standard'], undefined, undefined, LISTING))
  const left = (path: string) => skip.some((gap) => path === gap || path.startsWith(`${gap}/`))
  const missing: string[] = []
  for (const path of new Set([...fromHead, ...fromIndex])) if (ownPath(path) && !left(path) && (yield* disk.exists(join(top, path)))) missing.push(path)
  if (missing.length) yield* gitWithPaths(top, ['add', '-f'], missing, env)
  const ignored = nul(yield* gitStep(top, ['ls-files', '-z', '--cached', '--ignored', '--exclude-standard'], env, undefined, LISTING))
  if (!ignored.length) return
  // Rare: an ignored file stays in the private index after HEAD and the real index stopped tracking it.
  const tracked = new Set(nul(yield* gitStep(top, ['ls-files', '-z', '--cached', '--', ...literal(ignored)], undefined, undefined, LISTING)))
  if (head) for (const path of nul(yield* gitStep(top, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', head, '--', ...ignored], undefined, undefined, LISTING))) tracked.add(path)
  const untracked = ignored.filter((path) => !tracked.has(path))
  if (untracked.length) yield* gitWithPaths(top, ['rm', '-q', '--cached', '--ignore-unmatch'], untracked, env)
}

/**
 * The tree of every file in the worktree, from the persistent private index. The index stays between snapshots so
 * Git's stat cache keeps the next one fast; a missing, locked or corrupt one is rebuilt from HEAD. Every snapshot also
 * brings it in line with the files HEAD and the real index track (`followTrackedFiles`), so a file that is ignored but
 * was force-added and committed later is in it. `plain` says whether every entry was read while Git converted nothing
 * before this update, or the index was built from nothing now (see `PrivateFiles.plain`). Only a caller that knows
 * whether Git converts now changes the mark (`exactTreeSteps`, `worktreeTreesSteps`).
 *
 * One made from nothing starts from HEAD with the stat data of the folder's own index (`seededIndex`), unless `seed` is
 * false: `add -A` then reads only files that changed since Git last looked at them, not every file of a worktree just
 * checked out. `seeded` holds that index's entries (`exactTreeSteps` reads their sizes).
 */
function* indexTree(top: string, files: PrivateFiles, head: string | undefined, seed = true): Steps<IndexedTree> {
  const index = files.index
  const plainBefore = files.plain ? yield* disk.exists(files.plain) : false
  // A hidden store first leaves out what it does not keep (files over the size limit) and refuses a folder it cannot
  // snapshot at all; what it leaves out is named with the rest.
  const store = activeHiddenStore(top)
  // Under the store's mutation lock: its exclude list and attributes are current before anything is added.
  if (store) ensureStoreRules(store)
  const hidden = store ? yield* hiddenStoreCoverage(top) : undefined
  const env = { GIT_INDEX_FILE: index }
  // The store's exclude list already leaves `.mousse/` out, and Git refuses an exclusion that names an ignored path.
  // A project whose `.gitignore` lists one of these exclusions makes Git report it as ignored and exit with 1, having
  // added the rest; that is a success (`onlyExcludedIgnored`). Git's messages are read, so they are in English.
  const addAll = function* (left: CoverageGap[]): Steps<{ ok: boolean; stdout: string; stderr: string }> {
    const result = yield* tryGitStep(top, ['add', '-A', '--', '.', ...(hidden ? [] : [NOT_MOUSSE]), ...left.map((gap) => `:(exclude,literal)${gap.path}`)], { ...env, ...englishMessagesEnv() }, LISTING)
    if (result.ok || !onlyExcludedIgnored(result.stderr, [...(hidden ? [] : [MOUSSE_DIRECTORY]), ...left.map((gap) => gap.path)])) return result
    return { ...result, ok: true }
  }
  const indexOnce = function* (seedNow: boolean): Steps<IndexedTree> {
    const fresh = !(yield* disk.exists(index))
    const seeded = fresh && seedNow && head && files.worktreeIndex && snapshotIndexesSeeded ? yield* seededIndex(top, files.worktreeIndex, index, head) : undefined
    // Built from nothing, every file is read now: none of its entries is from before.
    if (fresh && !seeded) yield* gitStep(top, head ? ['read-tree', head] : ['read-tree', '--empty'], env)
    // What can be read is recorded; what cannot (an unreadable file or folder, a nested repository with no commit) is
    // left out and named. Git stops at the first file it cannot read, so each one found is left out and it runs again.
    const gaps: CoverageGap[] = [...(hidden?.leftOut ?? [])]
    // A file left out must not stay in the store's index from an earlier snapshot: Undo would restore that old copy.
    if (hidden?.leftOut.length) yield* gitWithPaths(top, ['rm', '-q', '--cached', '--ignore-unmatch'], hidden.leftOut.map((gap) => gap.path), env)
    let nestedChecked = false
    for (let round = 0; ; round++) {
      const result = yield* addAll(gaps)
      for (const match of result.stderr.matchAll(/could not open directory '([^']+?)\/?': Permission denied/g)) {
        if (!gaps.some((gap) => gap.path === match[1])) gaps.push({ path: match[1]!, reason: UNREADABLE })
      }
      if (result.ok) break
      // Git names a nested repository with no commit as a folder (`'tool/' does not have a commit checked out`).
      const nestedNamed = [...result.stderr.matchAll(/'([^']+?)\/?' does not have a commit checked out/g)].map((match) => match[1]!).filter((path) => !gaps.some((gap) => gap.path === path))
      for (const path of nestedNamed) gaps.push({ path, reason: NESTED_WITHOUT_COMMIT })
      const found = [...result.stderr.matchAll(/unable to index file '([^']+?)\/?'/g)].map((match) => match[1]!).filter((path) => !gaps.some((gap) => gap.path === path))
      if (nestedNamed.length && !found.length) continue
      if (!found.length && !nestedChecked) {
        nestedChecked = true
        const nested = (yield* nestedRepositoriesWithoutCommit(top, env)).filter((path) => !gaps.some((gap) => gap.path === path))
        for (const path of nested) gaps.push({ path, reason: NESTED_WITHOUT_COMMIT })
        if (nested.length) continue
      }
      if (!found.length || round >= 200) throw new Error(result.stderr || 'git add failed')
      for (const path of found) gaps.push({ path, reason: UNREADABLE })
    }
    if (hidden) {
      // The built-in list holds whatever the folder's `.gitignore` takes back in (`!node_modules/`): what is under it
      // leaves the index here. A hidden store has no HEAD and no index of anyone's to follow.
      yield* gitStep(top, ['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', ...builtInPathspecs().match], env)
      gaps.push(...yield* nestedWithChanges(top, env, gaps))
      const tree = yield* gitStep(top, ['write-tree'], env)
      return { tree, gaps: [...gaps, ...yield* excludedFolders(top, store!.gitDir)], plain: false }
    }
    yield* followTrackedFiles(top, env, head, gaps.map((gap) => gap.path))
    gaps.push(...yield* nestedWithChanges(top, env, gaps))
    return { tree: yield* gitStep(top, ['write-tree'], env), gaps, plain: plainBefore || (fresh && !seeded), ...(seeded ? { seeded } : {}) }
  }
  try {
    return yield* indexOnce(seed)
  } catch {
    // The caller holds the mutation locks, so a lock file left by a crash is nobody's.
    yield* disk.remove(index)
    yield* disk.remove(`${index}.lock`)
    return yield* indexOnce(false)
  }
}

interface IndexedTree {
  tree: string
  gaps: CoverageGap[]
  plain: boolean
  /** The folder's own index entries the private index started from, by path (`seededIndex`). */
  seeded?: Map<string, IndexEntry>
}

let snapshotIndexesSeeded = true
/** For tests: while this is off, a private index made from nothing starts from HEAD alone, every file read. */
export function seedSnapshotIndexes(on: boolean): void {
  snapshotIndexesSeeded = on
}

/** One entry of a Git index file: its path, blob, size on disk when Git last looked, and flags. */
interface IndexEntry { path: string; oid: string; size: number; flags: number }

/** The index flag a seed must not carry: assume-unchanged, whose files Git's `add -A` does not read. */
const ASSUME_VALID = 0x8000
/**
 * The extensions a seed may hold: the cached tree, the resolve-undo record, and the two offset tables Git writes for
 * reading with threads. Any other one leaves the private index to be made from HEAD: a split index's link (Git would
 * write a new shared index into the folder's Git directory), the untracked cache, fsmonitor's state, a sparse index's
 * directories, or one Git adds later.
 */
const SEED_EXTENSIONS = new Set(['TREE', 'REUC', 'EOIE', 'IEOT'])

/**
 * A Git index file's version, entries and extension names, for versions 2 and 3 with SHA-1 or SHA-256 object ids.
 * Undefined for any other file, one this cannot read, or one whose layout does not add up.
 */
function readIndexFile(bytes: Buffer): { version: number; entries: IndexEntry[]; extensions: string[] } | undefined {
  if (bytes.length < 12 || bytes.toString('latin1', 0, 4) !== 'DIRC') return undefined
  const version = bytes.readUInt32BE(4)
  if (version !== 2 && version !== 3) return undefined
  const count = bytes.readUInt32BE(8)
  for (const hashBytes of [20, 32]) {
    const entries: IndexEntry[] = []
    let at = 12
    let fits = true
    for (let index = 0; index < count && fits; index++) {
      const flagsAt = at + 40 + hashBytes
      if (flagsAt + 2 > bytes.length) { fits = false; break }
      const flags = bytes.readUInt16BE(flagsAt)
      const extended = (flags & 0x4000) !== 0
      if (extended && version < 3) { fits = false; break }
      const nameAt = flagsAt + 2 + (extended ? 2 : 0)
      let nameLength = flags & 0xfff
      if (nameLength === 0xfff) {
        const end = bytes.indexOf(0, nameAt)
        if (end < 0) { fits = false; break }
        nameLength = end - nameAt
      }
      const next = at + ((nameAt - at + nameLength + 8) & ~7)
      if (next > bytes.length || bytes[nameAt + nameLength] !== 0) { fits = false; break }
      entries.push({ path: bytes.toString('utf8', nameAt, nameAt + nameLength), oid: bytes.toString('hex', at + 40, flagsAt), size: bytes.readUInt32BE(at + 36), flags })
      at = next
    }
    if (!fits) continue
    const extensions: string[] = []
    while (at + 8 <= bytes.length - hashBytes) {
      extensions.push(bytes.toString('latin1', at, at + 4))
      at += 8 + bytes.readUInt32BE(at + 4)
    }
    if (at === bytes.length - hashBytes) return { version, entries, extensions }
  }
  return undefined
}

/**
 * Makes the private index `index`, which is not there yet, from HEAD's tree with the stat data of the folder's own
 * index wherever that has HEAD's blob (`read-tree -m` of one tree), and returns that index's entries by path. Git then
 * reads a file again only when its stat data changed, as it does for its own index. Only an index Git writes by default
 * is used: version 2 (skip-worktree and intent-to-add need 3), no entry marked assume-unchanged, and no extension but
 * `SEED_EXTENSIONS`; Git itself refuses an unmerged one. The copy keeps its time, so Git still reads again a file
 * changed in the same moment as the index (racily clean). It is written beside the private index and renamed into
 * place, so a snapshot of the same folder at the same moment never reads half of it.
 * Undefined, with no private index left, for any other index or anything that fails: the caller starts from HEAD.
 */
function* seededIndex(top: string, worktreeIndex: string, index: string, head: string): Steps<Map<string, IndexEntry> | undefined> {
  const written = join(dirname(index), `seed-${randomUUID()}.index`)
  try {
    const before = yield* disk.lstat(worktreeIndex)
    const bytes = yield* disk.readBytes(worktreeIndex)
    const after = yield* disk.lstat(worktreeIndex)
    // Git replaces its index by renaming a new one over it: a read that met two files is not used.
    if (before.mtimeMs !== after.mtimeMs || before.size !== after.size || bytes.length !== after.size) return undefined
    const read = readIndexFile(bytes)
    if (!read || read.version !== 2 || read.extensions.some((name) => !SEED_EXTENSIONS.has(name)) || read.entries.some((entry) => entry.flags & ASSUME_VALID)) return undefined
    yield* disk.writeBytes(written, bytes)
    yield* disk.setTimes(written, after.atime, after.mtime)
    yield* disk.rename(written, index)
    yield* gitStep(top, ['read-tree', '-m', head], { GIT_INDEX_FILE: index })
    return new Map(read.entries.map((entry) => [entry.path, entry]))
  } catch {
    yield* disk.remove(written)
    yield* disk.remove(index)
    yield* disk.remove(`${index}.lock`)
    return undefined
  }
}

/**
 * Exact bytes. The snapshot's tree holds Git's normal form of each file: what `git add` stores after line endings, an
 * encoding or a filter are applied. Two raw forms of one normal form (CRLF and LF under `core.autocrlf`) are one blob
 * there, and a restore writes the form Git's settings give now. So each snapshot also records an exact tree: every file
 * as its bytes are on disk, from a second persistent private index updated with every conversion off (`EXACT_SETTINGS`,
 * `exactEnv`).
 *
 * The exact tree is the tree of its own commit E, whose parent is HEAD (none without a commit), and the snapshot's first
 * and only parent is E, marked `Mousse-Bytes: exact`: snapshot → E → HEAD. A snapshot is never a merge, so a review's
 * count of merged commits stays right, a merge-base with HEAD is still HEAD, and Publish still commits the snapshot's
 * normal tree. A snapshot without the mark (taken before) has no exact tree, and is read as before.
 *
 * The exact tree has a path wherever the snapshot's tree has one, except:
 * - a path under a `filter` attribute whose Git form gives its bytes back (Git LFS, git-crypt): its raw bytes would put
 *   LFS media or decrypted text into `.git/objects`. Each filtered file is checked (`filterVerdicts`); one whose filter
 *   loses bytes (`nbstripout`, a smudge that adds some) is in the exact tree with its bytes on disk, as a kept copy
 *   already holds them. One not checked yet (a snapshot checks a bounded number) or whose smudge fails is named as a gap;
 * - a file over `EXACT_LIMITS.fileBytes`, and a file Git converts even with conversions off (`.git/info/attributes`
 *   outranks the attribute source, and Git before 2.40 has none): only Git's form of those is kept, named as a gap.
 * A restore writes those paths in Git's form from the snapshot's tree, as it did before exact trees. No filter driver
 * runs while the exact bytes are hashed: every one is emptied.
 *
 * Where Git converts none of the snapshot's paths (`core.autocrlf` off as Git reads it in the end, and `check-attr` finds no converting
 * attribute on any of them, from any `.gitattributes`, tracked or not, or any other attributes file) the two trees are
 * the same, so the snapshot's tree is recorded as the exact tree and the second index is not run. That holds only for a
 * private index whose every entry was read while Git converted nothing (`PrivateFiles.plain`): an entry read under
 * `core.autocrlf=true` keeps its LF blob after the setting is turned off, as long as the file's stat data does not
 * change. A private index seeded from the folder's own (`seededIndex`) holds entries Git wrote, under whatever settings
 * it had then: each one whose blob is unchanged counts as read with nothing converted only when its size on disk is its
 * blob's size. Line endings, `ident` and an encoding change the size of every file they change, so a file Git converted
 * then shows up here. What this cannot see is a filter that kept a file's size and is no longer set. Any other index is
 * rebuilt once from nothing (`rebuiltTrees`), which reads every file as Git takes it now.
 */
const EXACT_LINE = 'Mousse-Bytes: exact'
const EXACT_SUBJECT = `${SUBJECT}exact bytes`

/** One file's size above which a snapshot keeps only Git's form of it (see above). Lowered by tests. */
export const EXACT_LIMITS = { fileBytes: 50 * 1024 ** 2 }

let exactTreesRecorded = true
/** For tests: snapshots taken while this is off record no exact tree, as snapshots from before exact trees. */
export function recordExactTrees(on: boolean): void {
  exactTreesRecorded = on
}

/** Every conversion off: no end-of-line conversion, and no attributes but `.git/info/attributes` (see `exactEnv`). */
const EXACT_SETTINGS = ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', `core.attributesFile=${GIT_NULL_DEVICE}`]

/**
 * The environment for Git with every conversion off: attributes are read from the empty tree instead of the folder's
 * `.gitattributes` (`GIT_ATTR_SOURCE`, Git 2.40 and later), and never from the system's.
 */
function exactEnv(emptyTree: string, index?: string): NodeJS.ProcessEnv {
  return { ...(index ? { GIT_INDEX_FILE: index } : {}), GIT_ATTR_SOURCE: emptyTree, GIT_ATTR_NOSYSTEM: '1' }
}

/** The empty tree, written so that `GIT_ATTR_SOURCE` can always read it. Once for each repository in a process. */
function* emptyTreeSteps(top: string): Steps<string> {
  const known = emptyTrees.get(top)
  if (known) return known
  const tree = yield* gitStep(top, ['hash-object', '-w', '-t', 'tree', '--stdin'], undefined, '')
  emptyTrees.set(top, tree)
  return tree
}
const emptyTrees = new Map<string, string>()

/**
 * Mousse's own Git in `top` with every conversion off, as the proven write steps run it, and every filter driver emptied
 * (`driversOffAsync`): exact bytes are written as they are, even under a filter `.git/info/attributes` sets, which the
 * attribute source does not turn off.
 */
function exactRunner(top: string, emptyTree: string): DiscardGit {
  const run = ownGitRunner(top)
  let off: Promise<Array<[string, string]>> | undefined
  return async (args, options = {}) => {
    off ??= driversOffAsync(top)
    return withScopedGitConfig(await off, () => run([...EXACT_SETTINGS, ...args], { ...options, env: { ...exactEnv(emptyTree) as Record<string, string>, ...options.env } }))
  }
}

let gitVersion: [number, number] | undefined
/** This Git's version, major and minor, asked once per process ([0, 0] when it cannot be read). */
function* gitVersionSteps(top: string): Steps<[number, number]> {
  if (gitVersion) return gitVersion
  const match = (yield* tryGitStep(top, ['version'])).stdout.match(/(\d+)\.(\d+)/)
  gitVersion = match ? [Number(match[1]), Number(match[2])] : [0, 0]
  return gitVersion
}
const atLeast = ([major, minor]: [number, number], wanted: number): boolean => major > 2 || (major === 2 && minor >= wanted)

/** Whether this Git reads attributes from `GIT_ATTR_SOURCE` (2.40 and later). */
function* readsAttrSource(top: string): Steps<boolean> {
  return atLeast(yield* gitVersionSteps(top), 40)
}

/**
 * Whether this Git's `update-index` puts every bulk check-in of one run into one pack (2.37 and later). Before, it ends
 * a pack for each file, so the first exact build would leave thousands of packs; those Gits write loose objects instead.
 */
function* bulkCheckinBatches(top: string): Steps<boolean> {
  return atLeast(yield* gitVersionSteps(top), 37)
}

interface Conversion {
  /** Git may write some of the paths with other bytes than it stores. */
  converts: boolean
  /** The paths under a `filter` attribute. */
  filtered: Set<string>
  /** `.git/info/attributes` is there: it applies even with conversions off. */
  infoAttributes: boolean
  /** `git config --null --list`, as read for the conversion, for the exact tree to read its drivers from. */
  configListing?: string
}

/**
 * Whether Git converts any of `paths` (see the exact-bytes note): `core.autocrlf` on as Git reads it in the end, or an attribute
 * that converts (`text`, `crlf`, `eol`, `filter`, `ident`, `working-tree-encoding`) on one of them, as `check-attr`
 * finds it: from every `.gitattributes` in the folder, tracked, untracked or ignored, `info/attributes`, and the global
 * and system files. With `source`, the attributes of that tree instead of the folder's (a worktree about to be written
 * from a snapshot): `GIT_ATTR_SOURCE` from Git 2.40; before, any `.gitattributes` in the tree counts as converting.
 */
function* conversionSteps(top: string, files: PrivateFiles, paths: readonly string[], source?: string): Steps<Conversion> {
  // Every setting, once: the exact tree reads its filter drivers from the same listing (`configListing`). Each entry is
  // `key\nvalue`, or `key` alone for a bare key, ended by NUL.
  const config = yield* tryGitStep(top, ['config', '--null', '--list'], undefined, LISTING)
  // `core.autocrlf` as Git reads it in the end, as `convertedPaths` asks it: the listing gives every scope in Git's order
  // (system, global, repository, worktree, command line) and the last value wins, so a person's `false` turns off the
  // `true` Git for Windows sets system-wide. `core.eol` alone converts nothing: it applies only to files with a `text` or
  // `eol` attribute, which `check-attr` below finds.
  let autocrlf: string | undefined
  for (const item of config.ok ? config.stdout.split('\0').filter(Boolean) : []) {
    const newline = item.indexOf('\n')
    // A bare key reads as true.
    if ((newline < 0 ? item : item.slice(0, newline)).toLowerCase() === 'core.autocrlf') autocrlf = newline < 0 ? 'true' : item.slice(newline + 1).trim()
  }
  let converts = autocrlf !== undefined && !/^(false|no|off|0)$/i.test(autocrlf)
  const infoAttributes = files.infoAttributes ? yield* nonEmpty(files.infoAttributes) : false
  const modern = yield* readsAttrSource(top)
  const filtered = new Set<string>()
  if (paths.length) {
    const env = source && modern ? { GIT_ATTR_SOURCE: source } : undefined
    for (const [path, attribute] of yield* convertingAttributes(top, paths, env)) {
      converts = true
      if (attribute === 'filter') filtered.add(path)
    }
  }
  if (source && !modern && !converts) converts = nul(yield* gitStep(top, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', source], undefined, undefined, LISTING)).some((path) => path === '.gitattributes' || path.endsWith('/.gitattributes'))
  return { converts, filtered, infoAttributes, ...(config.ok ? { configListing: config.stdout } : {}) }
}

function* nonEmpty(path: string): Steps<boolean> {
  try { return (yield* disk.lstat(path)).size > 0 } catch { return false }
}

/**
 * Each converting attribute (`CONVERTING_ATTRIBUTES`) set on one of `paths`, as `[path, attribute]`: one `check-attr --all`,
 * which prints only the attributes a path has, so a folder with no attributes costs no output at all. `args` go before
 * `check-attr` (`EXACT_SETTINGS`), `env` with it (`GIT_ATTR_SOURCE`, a private index for `--cached`).
 */
function* convertingAttributes(top: string, paths: readonly string[], env?: NodeJS.ProcessEnv, args: readonly string[] = [], cached = false): Steps<Array<[string, string]>> {
  if (!paths.length) return []
  // `path NUL attribute NUL value NUL` for each attribute set on each path.
  const fields = (yield* gitStep(top, [...args, 'check-attr', '-z', '--stdin', ...(cached ? ['--cached'] : []), '--all'], env, paths.join('\0') + '\0', LISTING)).split('\0')
  const found: Array<[string, string]> = []
  for (let at = 0; at + 2 < fields.length; at += 3) {
    if (!(CONVERTING_ATTRIBUTES as readonly string[]).includes(fields[at + 1]!) || fields[at + 2] === 'unspecified' || fields[at + 2] === 'unset') continue
    found.push([fields[at]!, fields[at + 1]!])
  }
  return found
}

const EXACT_TOO_LARGE = (): string => `over ${sizeText(EXACT_LIMITS.fileBytes)}, so only Git's form of it is kept`
const EXACT_FAILED = (error: string): string => `exact bytes could not be recorded (${error}), so only Git's form of files it converts is kept`
const CONVERTED_BY_INFO = '.git/info/attributes converts it, so only Git\'s form of it is kept'
const CONVERTED_BY_OLD_GIT = 'Git older than 2.40 converts it, so only Git\'s form of it is kept'
/** A filtered file whose Git form is not compared with its bytes yet (`filterVerdicts`); only the turn's own are named. */
export const NOT_CHECKED = 'not checked yet, so only Git\'s form of it is kept'
const STORED_LATER = (): string => `not stored yet, as a snapshot stores at most ${sizeText(ROUND_TRIP_BUDGET.storeBytes)} of filtered files; only Git's form of it is kept`

/** One entry of `ls-tree -r -l`: its path, mode, blob and the blob's size. */
interface SizedEntry { path: string; mode: string; sha: string; size: number }

function* sizedTreeEntries(top: string, tree: string): Steps<SizedEntry[]> {
  return nul(yield* gitStep(top, ['ls-tree', '-r', '-z', '-l', '--full-tree', tree], undefined, undefined, LISTING)).map((line) => {
    const tab = line.indexOf('\t')
    const [mode, , sha, size] = line.slice(0, tab).split(/ +/) as [string, string, string, string]
    return { path: line.slice(tab + 1), mode, sha, size: Number(size) }
  })
}

/**
 * The exact tree of the files the snapshot's tree `normal` holds (see the note above), and the paths it keeps only in
 * Git's form, named as gaps. The paths come from `normal`, so the walk, the coverage-gap loop and `followTrackedFiles`
 * run once for both. When it cannot be made, even after a retry, it says why (`failed`, Git's first line): the snapshot
 * is then recorded without one, as snapshots from before exact trees, and the gap is named; the next snapshot tries
 * again. Undefined only while exact trees are off (tests). `STALE_INDEX` when Git converts nothing but the private index
 * is not `plain`, and not a seeded one whose sizes show nothing converted (see the note above): the caller rebuilds it
 * (`rebuiltTrees`).
 */
function* exactTreeSteps(top: string, files: PrivateFiles, normal: string, head: string | undefined, plain: boolean, seeded?: Map<string, IndexEntry>): Steps<ExactResult | typeof STALE_INDEX | undefined> {
  // Not asked whether Git converts: the index may hold converted blobs from now on.
  if (!exactTreesRecorded) return yield* unmarked(files)
  const entries = yield* sizedTreeEntries(top, normal)
  const conversion = yield* conversionSteps(top, files, entries.filter((entry) => isFile(entry.mode)).map((entry) => entry.path))
  if (!conversion.converts) {
    if (!plain && !(seeded && seededSizesMatch(entries, seeded))) return STALE_INDEX
    if (files.plain && !(yield* disk.exists(files.plain))) yield* disk.writeText(files.plain, '')
    return { tree: normal, gaps: [] }
  }
  yield* unmarked(files)
  const earlier = { head, previous: yield* readLast(files.last), directory: files.directory }
  try {
    return yield* exactIndexTree(top, files, entries, conversion, earlier)
  } catch {
    // The caller holds the mutation locks, so a lock file left by a crash is nobody's.
    yield* disk.remove(files.exactIndex)
    yield* disk.remove(`${files.exactIndex}.lock`)
    try {
      const made = yield* exactIndexTree(top, files, entries, conversion, earlier)
      exactFailureLogged.delete(top)
      return made
    } catch (error) {
      const failed = firstLine(error)
      if (!exactFailureLogged.has(top)) {
        exactFailureLogged.add(top)
        console.warn('a snapshot could not record exact bytes; only Git\'s form of converted files is kept until a later snapshot can', { worktree: top, error: failed })
      }
      return { failed }
    }
  }
}

/** An exact tree and what it keeps only in Git's form, or why none could be made. */
type ExactResult = { tree: string; gaps: CoverageGap[] } | { failed: string }

/** `exactTreeSteps`: Git converts nothing, but the private index may hold blobs it converted before. */
const STALE_INDEX = 'stale index'

/**
 * Whether every file of the snapshot's tree that kept the blob the folder's own index had for it has the size that index
 * recorded on disk (see the exact-bytes note). A size of 0 is Git's mark for an entry to read again (racily clean): Git
 * did, so it is not compared.
 */
function seededSizesMatch(entries: readonly SizedEntry[], seeded: ReadonlyMap<string, IndexEntry>): boolean {
  return entries.every((entry) => {
    const own = isFile(entry.mode) ? seeded.get(entry.path) : undefined
    return !own || own.oid !== entry.sha || own.size === 0 || own.size === entry.size
  })
}

/** Takes off the private index's mark (`PrivateFiles.plain`): an update may have read files while Git converted. */
function* unmarked(files: PrivateFiles): Steps<undefined> {
  if (files.plain) yield* disk.remove(files.plain)
  return undefined
}

/**
 * The private index rebuilt from nothing, every file read as Git takes it now (see the exact-bytes note), and both trees
 * taken from it. Costs what a folder's first snapshot does, once, after Git stopped converting.
 */
function* rebuiltTrees(top: string, files: PrivateFiles, head: string | undefined): Steps<{ tree: string; gaps: CoverageGap[]; exact: ExactResult | undefined }> {
  yield* disk.remove(files.index)
  const { tree, gaps, plain } = yield* indexTree(top, files, head, false)
  const exact = yield* exactTreeSteps(top, files, tree, head, plain)
  if (exact === STALE_INDEX) throw new Error('A private index rebuilt from nothing was not read afresh.')
  return { tree, gaps, exact }
}

/** The gaps an exact result names: its own, or one for the whole folder when it could not be made. */
function exactGapsOf(exact: ExactResult | undefined): CoverageGap[] {
  if (!exact) return []
  return 'failed' in exact ? [{ path: '.', reason: EXACT_FAILED(exact.failed) }] : exact.gaps
}

/** Worktrees whose failed exact build was logged; the next one that succeeds clears it, so a later fault is logged again. */
const exactFailureLogged = new Set<string>()

/** Git's own first line of `error` ("fatal: ..."), not the command that failed. */
function firstLine(error: unknown): string {
  const text = String((error as { stderr?: unknown })?.stderr || (error as Error)?.message || error)
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  return (lines[0]?.startsWith('Command failed:') && lines[1] ? lines[1] : lines[0]) ?? 'unknown error'
}

/** What came before a snapshot: HEAD, and the previous snapshot in this worktree (`snapshot-last.json`). */
interface Earlier { head: string | undefined; previous: LastSnapshot | undefined; directory: string }

/**
 * Of `paths`, which the exact index does not have yet, those it must still leave out because a filter applied to them
 * before: HEAD's or the previous snapshot's attributes give them a `filter` (`GIT_ATTR_SOURCE` from Git 2.40; before,
 * `check-attr --cached` over a private index of that tree), or the previous snapshot left them out of its exact tree
 * and Git's form of them has not changed since. A filter line the agent dropped (`git lfs untrack`) then never puts the
 * decrypted file or LFS media into `.git/objects` unchecked: while the file is unchanged, Git's own index still holds its
 * filtered blob and never reads it again; once it changes, Git's form holds the new bytes anyway. Each is checked as a
 * filtered file is (`filterVerdicts`), under the attributes of the tree that gave it the filter, its value here; none
 * where only the previous exact tree shows it, or Git is older than 2.40.
 */
function* filteredBefore(top: string, paths: readonly string[], now: ReadonlyMap<string, string>, earlier: Earlier): Steps<Map<string, string | undefined>> {
  const left = new Map<string, string | undefined>()
  if (!paths.length) return left
  const modern = yield* readsAttrSource(top)
  for (const source of new Set([earlier.head, earlier.previous?.tree].filter((tree): tree is string => Boolean(tree)))) {
    if (modern) {
      for (const [path, attribute] of yield* convertingAttributes(top, paths, { GIT_ATTR_SOURCE: source })) if (attribute === 'filter' && !left.has(path)) left.set(path, source)
      continue
    }
    const temporary = join(earlier.directory, `restore-attributes-${randomUUID()}.index`)
    try {
      yield* gitStep(top, ['read-tree', source], { GIT_INDEX_FILE: temporary })
      for (const [path, attribute] of yield* convertingAttributes(top, paths, { GIT_INDEX_FILE: temporary }, [], true)) if (attribute === 'filter') left.set(path, undefined)
    } finally {
      yield* disk.remove(temporary)
    }
  }
  const previous = earlier.previous
  if (previous?.exact && previous.exact !== previous.tree) {
    const before = yield* entriesAt(top, previous.tree, paths)
    const exact = yield* entriesAt(top, previous.exact, paths)
    for (const path of paths) if (!left.has(path) && before.has(path) && !exact.has(path) && before.get(path) === now.get(path)) left.set(path, undefined)
  }
  return left
}

function* exactIndexTree(top: string, files: PrivateFiles, entries: readonly SizedEntry[], conversion: Conversion, earlier: Earlier): Steps<{ tree: string; gaps: CoverageGap[] }> {
  const index = files.exactIndex
  const empty = yield* emptyTreeSteps(top)
  const env = exactEnv(empty, index)
  // No filter driver runs while bytes are hashed, not even one `.git/info/attributes` names: every one is emptied.
  // Read once for the conversion (`conversionSteps`); asked here only when that read failed.
  const config = conversion.configListing ?? (yield* gitStep(top, ['config', '--null', '--list'], undefined, undefined, LISTING))
  const off = driversOffOf(config)
  const quiet = <T>(steps: Steps<T>): Steps<T> => withConfigSteps(off, steps)
  const links = entries.filter((entry) => entry.mode === '160000')
  const fileEntries = entries.filter((entry) => isFile(entry.mode))
  const gaps: CoverageGap[] = []
  // A path under a filter is checked first (`filterVerdicts`), never added as it is.
  const left = new Set(conversion.filtered)
  // The limit is on the bytes on disk, which a conversion can make many times the stored size (`ident` expands each
  // `$Id$` twelvefold): every file is measured.
  const measured = fileEntries.filter((entry) => !left.has(entry.path))
  const sizes = yield* fileSizes(measured.map((entry) => join(top, entry.path)))
  for (const [at, entry] of measured.entries()) {
    if ((sizes[at] ?? entry.size) > EXACT_LIMITS.fileBytes) { left.add(entry.path); gaps.push({ path: entry.path, reason: EXACT_TOO_LARGE() }) }
  }
  const modern = yield* readsAttrSource(top)
  const rest = fileEntries.map((entry) => entry.path).filter((path) => !left.has(path))
  // Paths Git converts even with conversions off: only Git's form of them can be written back. A filter alone does not
  // count: its driver is emptied wherever exact bytes are hashed or written back (`exactRunner`), so a lossy file under
  // a filter `.git/info/attributes` sets (where `nbstripout --install` puts it) is stored and comes back as it was.
  const anyway = new Set<string>()
  const asked = [...rest, ...conversion.filtered]
  if (asked.length && (conversion.infoAttributes || !modern)) {
    for (const [path, attribute] of yield* convertingAttributes(top, asked, exactEnv(empty), EXACT_SETTINGS)) if (attribute !== 'filter' || !conversion.filtered.has(path)) anyway.add(path)
    for (const path of rest) if (anyway.has(path)) { left.add(path); gaps.push({ path, reason: modern ? CONVERTED_BY_INFO : CONVERTED_BY_OLD_GIT }) }
  }
  // What the exact index has: `mode sha stage\tpath`.
  const present = new Map((yield* disk.exists(index)) ? nul(yield* gitStep(top, ['ls-files', '-s', '-z'], { GIT_INDEX_FILE: index }, undefined, LISTING)).map((line) => {
    const [mode, sha] = line.slice(0, line.indexOf('\t')).split(' ') as [string, string]
    return [line.slice(line.indexOf('\t') + 1), { mode, sha }] as const
  }) : [])
  const normal = new Map(entries.map((entry) => [entry.path, `${entry.mode} ${entry.sha}`]))
  // A path new to the exact index is checked as a filtered one while a filter applied to it before (see `filteredBefore`).
  const before = yield* filteredBefore(top, fileEntries.map((entry) => entry.path).filter((path) => !left.has(path) && !present.has(path)), normal, earlier)
  for (const path of before.keys()) left.add(path)
  // Each filtered file stays in Git's form when that gives its bytes back, and is recorded exactly when it does not.
  const byPath = new Map(fileEntries.map((entry) => [entry.path, entry]))
  // One `.git/info/attributes` (or Git before 2.40) also converts otherwise (`text`, `eol`) cannot be written back as its
  // bytes, nor its raw id read without that conversion: it is named as such, and never read for a check.
  for (const path of conversion.filtered) if (anyway.has(path)) gaps.push({ path, reason: modern ? CONVERTED_BY_INFO : CONVERTED_BY_OLD_GIT })
  const checked = [...conversion.filtered, ...before.keys()].filter((path) => !anyway.has(path)).map((path) => byPath.get(path)).filter((entry): entry is SizedEntry => Boolean(entry))
  const verdicts = yield* filterVerdicts(top, files, checked, before, config, off, empty, present)
  // A lossy file is in the exact tree only as the bytes it was compared as, stored from that very read (`filterVerdicts`).
  const stored: SizedEntry[] = []
  for (const [path, found] of verdicts) {
    if (found.verdict === 'same') continue
    if (found.verdict === 'lossy' && found.stored === true) stored.push({ ...byPath.get(path)!, sha: found.raw })
    else if (found.verdict === 'lossy' && found.stored === 'size') gaps.push({ path, reason: EXACT_TOO_LARGE() })
    else if (found.verdict === 'lossy' && found.stored === 'budget') gaps.push({ path, reason: STORED_LATER() })
    else gaps.push({ path, reason: NOT_CHECKED })
  }
  const wanted = entries.filter((entry) => entry.mode !== '160000' && !left.has(entry.path)).map((entry) => entry.path)
  const keep = new Set([...wanted, ...stored.map((entry) => entry.path), ...links.map((entry) => entry.path)])
  // Entries the snapshot's tree no longer has (or keeps only in Git's form) go first, so a path that became a folder can be added.
  const stale = [...present.keys()].filter((path) => !keep.has(path))
  if (stale.length) yield* quiet(gitStep(top, [...EXACT_SETTINGS, 'update-index', '-z', '--force-remove', '--stdin'], env, stale.join('\0') + '\0'))
  // A file new to the exact index, or whose mode Git's form changed, starts from Git's form's entry: `update-index --add`
  // then reads its bytes (the entry has no stat data) but keeps that mode where `core.fileMode` is false, so an
  // executable script stays executable. Nested repositories are recorded by their commit, as Git's form has them. A
  // lossy file's entry is its stored bytes, and is never read again here.
  const seeded = fileEntries.filter((entry) => !left.has(entry.path) && present.get(entry.path)?.mode !== entry.mode).map((entry) => `${entry.mode} ${entry.sha}\t${entry.path}`)
  const raw = stored.filter((entry) => present.get(entry.path)?.sha !== entry.sha || present.get(entry.path)?.mode !== entry.mode).map((entry) => `${entry.mode} ${entry.sha}\t${entry.path}`)
  const seed = [...seeded, ...raw, ...links.map((entry) => `160000 ${entry.sha}\t${entry.path}`)]
  if (seed.length) yield* quiet(gitStep(top, [...EXACT_SETTINGS, 'update-index', '-z', '--index-info'], env, seed.join('\0') + '\0'))
  // A file whose stat data matches its entry is not read again: the stat cache keeps the next snapshot fast. The first
  // build reads every file, and in a repository that converts most of their exact bytes are new blobs: from Git 2.37
  // those go into one pack (Git's bulk check-in, for files over `core.bigFileThreshold` that need no conversion) instead
  // of one loose file each, which on a slow disk takes seconds for 20,000 files. Older Gits write them loose, as later
  // snapshots write their few new blobs.
  const bulk = !present.size && (yield* bulkCheckinBatches(top)) ? ['-c', 'core.bigFileThreshold=1'] : []
  if (wanted.length) yield* quiet(gitStep(top, [...EXACT_SETTINGS, ...bulk, 'update-index', '-z', '--add', '--remove', '--stdin'], env, wanted.join('\0') + '\0'))
  return { tree: yield* quiet(gitStep(top, [...EXACT_SETTINGS, 'write-tree'], env)), gaps }
}

/** What `filterVerdicts` found for one file: its raw blob id and size, and for a lossy one whether its bytes are stored. */
interface FilterVerdict { verdict: RoundTrip['verdict'] | 'unchecked'; raw: string; size: number; stored?: Stored }

/** A file a check was stopped on: how many snapshots it waits once stopped again (`w`), and how many it still skips (`s`). */
interface StalledFile { p: string; w: number; s: number }

/**
 * A check `filterVerdicts` keeps for a file, reused while every input of Git's form is as it was: its raw blob id `r`,
 * stored blob `n`, conversion attributes `a` and the drivers and settings that apply `d`. `v` is the verdict, `s` the size.
 */
interface VerdictRecord { r: string; n: string; a: string; d: string; v: 'same' | 'lossy'; s: number }

/** The attributes that decide how Git writes a file; `crlf` is `text`'s old name. */
const CONVERSION_ATTRIBUTES = ['text', 'crlf', 'eol', 'filter', 'ident', 'working-tree-encoding']

/**
 * `filter.<name>.required=true` for each driver that may run: its smudge or process is set, as Git reads the config and
 * the settings Mousse's own commands put back or empty (`programs`, in order, last wins). A failing one then stops Git.
 */
function requiredDrivers(config: string, programs: readonly string[]): Array<[string, string]> {
  const drivers = new Map<string, { smudge?: string; process?: string }>()
  const set = (key: string, value: string): void => {
    const match = /^filter\.(.+)\.(smudge|process)$/i.exec(key)
    if (!match) return
    const driver = drivers.get(match[1]!) ?? {}
    driver[match[2]!.toLowerCase() as 'smudge' | 'process'] = value
    drivers.set(match[1]!, driver)
  }
  for (const item of config.split('\0')) { const at = item.indexOf('\n'); if (at > 0) set(item.slice(0, at), item.slice(at + 1)) }
  for (const setting of programs) { const at = setting.indexOf('='); if (at > 0) set(setting.slice(0, at), setting.slice(at + 1)) }
  return [...drivers].filter(([, driver]) => driver.smudge || driver.process).map(([name]): [string, string] => [`filter.${name}.required`, 'true'])
}

/**
 * Whether Git's form of each file in `checked` (under a filter now, or in `before`: see `filteredBefore`) gives its bytes
 * on disk back (`filterRoundTrip.ts`), and for a lossy one, whether its bytes are stored: from the very read compared,
 * or, for one found lossy before, from a read whose blob id is the one checked. `present`
 * is what the exact index holds: a lossy file it already has as those bytes is stored.
 *
 * The raw blob id of each comes from a third private index, updated with every conversion off and every filter driver
 * emptied (`--info-only`): no driver runs and no object is written, and its stat cache reads a file again only once it
 * changed. A check is kept in `.git/mousse/` and reused only while the raw id, the stored blob, the file's conversion
 * attributes and the drivers and settings that apply are all the same; a driver script changed behind the same command is
 * not seen. A file in `before` is checked under the attributes of the tree that gave it its filter. Where none can be read
 * (only the previous exact tree shows its filter, or Git is older than 2.40), it is not checked, and no check is reused.
 */
function* filterVerdicts(top: string, files: PrivateFiles, checked: readonly SizedEntry[], before: ReadonlyMap<string, string | undefined>, config: string, off: ReadonlyArray<readonly [string, string]>, empty: string, present: ReadonlyMap<string, { mode: string; sha: string }>): Steps<Map<string, FilterVerdict>> {
  const found = new Map<string, FilterVerdict>()
  if (!checked.length) {
    yield* disk.remove(files.filteredIndex)
    yield* disk.remove(files.verdicts)
    yield* disk.remove(files.stalled)
    yield* step(() => undefined, () => sweepCopiesAsync(files.directory, Date.now()))
    return found
  }
  const env = exactEnv(empty, files.filteredIndex)
  const paths = checked.map((entry) => entry.path)
  const refreshFilteredIndex = function* (): Steps<Map<string, string>> {
    const wanted = new Set(paths)
    const stale = (yield* disk.exists(files.filteredIndex)) ? nul(yield* gitStep(top, ['ls-files', '-z'], { GIT_INDEX_FILE: files.filteredIndex }, undefined, LISTING)).filter((path) => !wanted.has(path)) : []
    if (stale.length) yield* withConfigSteps(off, gitStep(top, [...EXACT_SETTINGS, 'update-index', '-z', '--force-remove', '--stdin'], env, stale.join('\0') + '\0'))
    yield* withConfigSteps(off, gitStep(top, [...EXACT_SETTINGS, 'update-index', '-z', '--add', '--remove', '--info-only', '--stdin'], env, paths.join('\0') + '\0'))
    return new Map(nul(yield* gitStep(top, ['ls-files', '-s', '-z'], { GIT_INDEX_FILE: files.filteredIndex }, undefined, LISTING)).map((line) => [line.slice(line.indexOf('\t') + 1), line.split(' ')[1]!] as const))
  }
  let raws: Map<string, string>
  try {
    raws = yield* refreshFilteredIndex()
  } catch {
    // The caller holds the mutation locks: a lock file left by a crash is nobody's, and the index is only a cache.
    yield* disk.remove(files.filteredIndex)
    yield* disk.remove(`${files.filteredIndex}.lock`)
    raws = yield* refreshFilteredIndex()
  }
  // What decides Git's form besides the blob: the drivers and settings that apply (the repository's, those Mousse's own
  // commands put back or empty, and a caller's scope), and each file's attributes.
  const settings = config.split('\0').filter((item) => /^(filter\.[^\n]*|core\.(autocrlf|eol))(\n|$)/i.test(item))
  const programs = (yield* step(() => repoProgramSettings(top), () => repoProgramSettingsAsync(top))).filter((value) => /^filter\./i.test(value))
  const drivers = createHash('sha256').update(JSON.stringify([settings, programs])).digest('hex')
  const modern = yield* readsAttrSource(top)
  const unread = (path: string): boolean => before.has(path) && (!before.get(path) || !modern)
  const attributes = new Map<string, string[]>()
  const sources = new Map<string | undefined, string[]>()
  for (const path of paths) if (!unread(path)) sources.set(before.get(path), [...sources.get(before.get(path)) ?? [], path])
  for (const [source, group] of sources) {
    const fields = (yield* gitStep(top, ['check-attr', '-z', '--stdin', ...CONVERSION_ATTRIBUTES], source ? { GIT_ATTR_SOURCE: source } : undefined, group.join('\0') + '\0', LISTING)).split('\0')
    for (let at = 0; at + 2 < fields.length; at += 3) attributes.set(fields[at]!, [...attributes.get(fields[at]!) ?? [], `${fields[at + 1]}=${fields[at + 2]}`])
  }
  let recorded: Record<string, VerdictRecord> = {}
  try { recorded = JSON.parse(yield* disk.readText(files.verdicts)) as Record<string, VerdictRecord> } catch { recorded = {} }
  if (!recorded || typeof recorded !== 'object' || Array.isArray(recorded)) recorded = {}
  const attributesOf = (path: string): string => (attributes.get(path) ?? []).join(';')
  const asks: RoundTripAsk[] = []
  const lossyBefore: Array<{ path: string; raw: string }> = []
  for (const entry of checked) {
    const raw = raws.get(entry.path)
    const was = Object.hasOwn(recorded, entry.path) ? recorded[entry.path] : undefined
    if (!raw || unread(entry.path)) found.set(entry.path, { verdict: 'unchecked', raw: raw ?? '', size: 0 })
    else if (was && was.r === raw && was.n === entry.sha && was.a === attributesOf(entry.path) && was.d === drivers) {
      // Found lossy before: its bytes are stored once the exact index holds them, or are stored again now.
      const held = was.v === 'lossy' && present.get(entry.path)?.sha === raw
      found.set(entry.path, { verdict: was.v, raw, size: was.s, ...(held ? { stored: true as const } : {}) })
      if (was.v === 'lossy' && !held) lossyBefore.push({ path: entry.path, raw })
    } else asks.push({ path: entry.path, raw, normal: entry.sha, ...(before.get(entry.path) ? { source: before.get(entry.path)! } : {}) })
  }
  // Files a check was stopped on before (a smudge or a read that took the whole budget) are asked last, so they never
  // keep the others from being checked; one stopped again waits 1, 3, 7 ... up to 64 snapshots before it is asked again.
  let stalled: StalledFile[] = []
  try { stalled = (JSON.parse(yield* disk.readText(files.stalled)) as StalledFile[]).filter((entry) => typeof entry?.p === 'string' && Number.isInteger(entry.w) && Number.isInteger(entry.s)) } catch { stalled = [] }
  const last = new Map(stalled.map((entry) => [entry.p, entry]))
  const ordered = [...asks.filter((ask) => !last.has(ask.path)), ...stalled.filter((entry) => entry.s <= 0).map((entry) => asks.find((ask) => ask.path === entry.p)).filter((ask): ask is RoundTripAsk => Boolean(ask))]
  // Git's form is streamed without blocking; a synchronous run leaves the files to a later snapshot. The checks and
  // stores share one budget of time and of stored bytes. Copies a stopped snapshot left are removed first: this one
  // holds the worktree's mutation locks, so none made before now is in use.
  const required = requiredDrivers(config, programs)
  const none: { answers: Map<string, RoundTrip>; again: Map<string, Stored>; stalledNow?: string } = { answers: new Map(), again: new Map() }
  const { answers, again, stalledNow } = yield* step(() => none, async () => {
    await sweepCopiesAsync(files.directory, Date.now())
    if (!ordered.length && !lossyBefore.length) return none
    const options = { directory: files.directory, limit: EXACT_LIMITS.fileBytes, driversOff: off, required, storeBudget: { left: ROUND_TRIP_BUDGET.storeBytes }, deadline: Date.now() + ROUND_TRIP_BUDGET.ms }
    const again = await storeCheckedAsync(top, lossyBefore, options)
    const checks = await roundTripsAsync(top, ordered, options)
    return { again, answers: checks.answers, ...(checks.stalled ? { stalledNow: checks.stalled } : {}) }
  })
  const asked = new Set(asks.map((ask) => ask.path))
  const stillStalled: StalledFile[] = []
  for (const entry of stalled) {
    if (entry.p === stalledNow || !asked.has(entry.p) || answers.has(entry.p)) continue
    stillStalled.push({ ...entry, s: entry.s - 1 })
  }
  if (stalledNow) { const wait = Math.min((last.get(stalledNow)?.w ?? 0) * 2 + 1, 64); stillStalled.push({ p: stalledNow, w: wait, s: last.has(stalledNow) ? wait : 0 }) }
  const kept = stillStalled.slice(-64)
  if (JSON.stringify(kept) !== JSON.stringify(stalled)) yield* (kept.length ? disk.writeText(files.stalled, JSON.stringify(kept)) : disk.remove(files.stalled))
  for (const item of lossyBefore) {
    const stored = again.get(item.path)
    if (stored) found.set(item.path, { ...found.get(item.path)!, stored })
    else found.set(item.path, { verdict: 'unchecked', raw: item.raw, size: 0 })
  }
  const next: Record<string, VerdictRecord> = {}
  for (const entry of checked) {
    const answer = answers.get(entry.path)
    const raw = raws.get(entry.path)!
    if (answer) {
      found.set(entry.path, { verdict: answer.verdict, raw, size: answer.size, ...(answer.stored ? { stored: answer.stored } : {}) })
      next[entry.path] = { r: raw, n: entry.sha, a: attributesOf(entry.path), d: drivers, v: answer.verdict, s: answer.size }
    } else if (!found.has(entry.path)) found.set(entry.path, { verdict: 'unchecked', raw, size: 0 })
    if (!next[entry.path] && Object.hasOwn(recorded, entry.path)) next[entry.path] = recorded[entry.path]!
  }
  if (JSON.stringify(next) !== JSON.stringify(recorded)) yield* disk.writeText(files.verdicts, JSON.stringify(next))
  return found
}

/** `inner`, with `entries` added to the settings of every Git command it runs (`withScopedGitConfig`). */
function* withConfigSteps<T>(entries: ReadonlyArray<readonly [string, string]>, inner: Steps<T>): Steps<T> {
  if (!entries.length) return yield* inner
  let next = inner.next()
  while (!next.done) {
    const asked = next.value
    let answer: unknown
    try {
      answer = yield { sync: () => withScopedGitConfig(entries, () => asked.sync()), async: () => withScopedGitConfig(entries, () => asked.async()) }
    } catch (error) {
      next = inner.throw(error)
      continue
    }
    next = inner.next(answer)
  }
  return next.value
}

/** Records `tree` (and `exactTree`, see the exact-bytes note) as a snapshot commit on `head`. */
function* commitSnapshot(top: string, tree: string, exactTree: string | undefined, head: string | undefined, subject: string, trailers: string[]): Steps<string> {
  const exact = exactTree ? yield* gitStep(top, ['commit-tree', exactTree, ...(head ? ['-p', head] : []), '-m', EXACT_SUBJECT], MOUSSE_COMMIT_ENV) : undefined
  const message = [...trailers, ...(exact ? [EXACT_LINE] : [])].filter(Boolean).join('\n')
  const parent = exact ?? head
  const sha = yield* gitStep(top, ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', subject, ...(message ? ['-m', message] : [])], MOUSSE_COMMIT_ENV)
  rememberExactTree(sha, exactTree)
  return sha
}

/**
 * The exact tree recorded with snapshot `sha`, or undefined for a snapshot without one (or a commit that is no snapshot).
 * One read of the snapshot and its first parent; a commit never changes, so the answer for a full SHA is kept.
 */
export function* exactTreeOfSteps(cwd: string, sha: string): Steps<string | undefined> {
  const full = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha)
  if (full && exactTrees.has(sha)) return exactTrees.get(sha)
  // Each commit as `<tree> NUL <message> SOH`: the snapshot, then the commit it was taken on.
  const read = yield* tryGitStep(cwd, ['log', '-2', '--first-parent', '--no-show-signature', '--format=%T%x00%B%x01', sha, '--'], undefined, LISTING)
  if (!read.ok) return undefined
  const [snapshot, inner] = read.stdout.split('\x01').map((record) => record.replace(/^\n/, '')).map((record) => { const at = record.indexOf('\0'); return { tree: record.slice(0, at), body: record.slice(at + 1) } })
  const recorded = snapshot && snapshot.body.startsWith(SUBJECT) && snapshot.body.split('\n').includes(EXACT_LINE) && inner?.body.trim() === EXACT_SUBJECT && /^[0-9a-f]{40,64}$/.test(inner.tree) ? inner.tree : undefined
  if (full) rememberExactTree(sha, recorded)
  return recorded
}
const exactTrees = new Map<string, string | undefined>()
const EXACT_TREES_KEPT = 4096
/** Keeps what `exactTreeOfSteps` answers for snapshot `sha`: a commit never changes. */
function rememberExactTree(sha: string, exactTree: string | undefined): void {
  if (exactTrees.size >= EXACT_TREES_KEPT) exactTrees.delete(exactTrees.keys().next().value!)
  exactTrees.set(sha, exactTree)
}

export function exactTreeOfAsync(cwd: string, sha: string): Promise<string | undefined> {
  return runAsync(exactTreeOfSteps(cwd, sha))
}

/** The tree of the worktree's files right now, without writing a commit. */
export function* worktreeTreeSteps(cwd: string): Steps<string> {
  return (yield* worktreeTreesSteps(cwd, { exact: false })).tree
}

/** The tree of the worktree's files right now, and their exact tree (see the exact-bytes note), without writing a commit. */
export function* worktreeTreesSteps(cwd: string, options: { exact?: boolean } = {}): Steps<{ tree: string; exactTree?: string }> {
  const top = yield* topOf(cwd)
  const files = yield* privateFiles(top)
  const head = yield* headOf(top)
  const indexed = yield* indexTree(top, files, head)
  if (options.exact === false || activeHiddenStore(top)) {
    // Not asked whether Git converts (see `PrivateFiles.plain`).
    yield* unmarked(files)
    return { tree: indexed.tree }
  }
  const found = yield* exactTreeSteps(top, files, indexed.tree, head, indexed.plain, indexed.seeded)
  const { tree, exact } = found === STALE_INDEX ? yield* rebuiltTrees(top, files, head) : { tree: indexed.tree, exact: found }
  return { tree, ...(exact && 'tree' in exact ? { exactTree: exact.tree } : {}) }
}

export function worktreeTreesAsync(cwd: string): Promise<{ tree: string; exactTree?: string }> {
  return runAsync(worktreeTreesSteps(cwd))
}


export function worktreeTreeAsync(cwd: string): Promise<string> {
  return runAsync(worktreeTreeSteps(cwd))
}

function* readLast(path: string): Steps<LastSnapshot | undefined> {
  try { return JSON.parse(yield* disk.readText(path)) as LastSnapshot } catch { return undefined }
}

/**
 * Records the worktree's files as a snapshot commit. It never changes HEAD, a branch, the real index or a file, and
 * it works while a merge or rebase is in progress (the snapshot says so). When the files and HEAD are what the
 * previous snapshot had, that snapshot is returned. The caller holds the mutation locks.
 */
export function* takeSnapshotSteps(cwd: string, input: SnapshotInput, checkpointOperationId?: string): Steps<Snapshot> {
  // A turn's start or end asks once for all its callers (`repositoryFacts.ts`); otherwise each is asked here.
  const facts = yield* repositoryFactsStep(cwd)
  const top = facts?.top ?? (yield* gitStep(cwd, ['rev-parse', '--show-toplevel']))
  const files = yield* privateFiles(top, facts)
  const head = facts ? facts.head : yield* headOf(top)
  // Where a turn's snapshot spends its time (`turnBoundary.ts`): nothing when no turn boundary is measured.
  turnBoundaryStep('snapshotHead')
  const indexed = yield* indexTree(top, files, head)
  turnBoundaryStep('snapshotIndex')
  const hidden = activeHiddenStore(top) !== undefined
  const branch = hidden ? undefined : facts ? branchOfHeadRef(yield* step(() => undefined, () => facts.headRef())) : (yield* tryGitStep(top, ['branch', '--show-current'])).stdout || undefined
  const operation = yield* operationInProgressSteps(top, facts?.markers)
  turnBoundaryStep('snapshotState')
  // The exact tree comes from the same paths (see the exact-bytes note); a hidden store's tree already holds exact bytes.
  const found = hidden ? undefined : yield* exactTreeSteps(top, files, indexed.tree, head, indexed.plain, indexed.seeded)
  // Git converts nothing, but the index may hold blobs it converted before: rebuilt once (see the exact-bytes note).
  const { tree, gaps: coverageGaps, exact: exactResult } = found === STALE_INDEX ? yield* rebuiltTrees(top, files, head) : { ...indexed, exact: found }
  turnBoundaryStep('snapshotExact')
  const exactTree = exactResult && 'tree' in exactResult ? exactResult.tree : undefined
  // What only Git's form of is kept is named with the rest, and recorded under its own key (`x`), never as not covered:
  // a restore writes it.
  const exactGaps = exactGapsOf(exactResult)
  const named = [...coverageGaps, ...exactGaps]
  const state = { tree, ...(exactTree ? { exactTree } : {}), ...(head ? { head } : {}), ...(branch ? { branch } : {}), ...(operation ? { operationInProgress: operation } : {}), ...(named.length ? { coverageGaps: named } : {}) }
  const { ignored, truncated } = yield* ignoredNow(top)
  turnBoundaryStep('snapshotIgnored')
  const record = uncoveredRecord(coverageGaps, ignored, truncated, exactGaps)
  const uncovered = record.value
  const previous = yield* readLast(files.last)
  // Reused only when what it left out, and its exact bytes, are the same too: a restore reads both from the snapshot.
  const reused = previous && previous.tree === tree && previous.exact === exactTree && previous.head === head && previous.uncovered === uncovered && (yield* tryGitStep(top, ['cat-file', '-e', `${previous.sha}^{commit}`])).ok
  const trailers = [
    input.threadId ? `Mousse-Thread: ${input.threadId}` : '', input.operationId ? `Mousse-Operation: ${input.operationId}` : '',
    head ? `Mousse-Head: ${head}` : '', branch ? `Mousse-Branch: ${branch}` : '',
    record.any ? `${UNCOVERED_LINE}${uncovered}` : ''
  ]
  const subject = `${SUBJECT}${input.reason.split(/\r?\n/)[0]!.trim()}`
  const sha = reused ? previous.sha : yield* commitSnapshot(top, tree, exactTree, head, subject, trailers)
  const snapshot = { sha, ...state }
  // Publish the recovery record before updating the cache or returning the captured end to the caller.
  if (checkpointOperationId) yield* pinCheckpointSnapshot(top, checkpointOperationId, snapshot)
  if (!reused) {
    try {
      yield* disk.writeText(files.last, JSON.stringify({ sha, tree, ...(head ? { head } : {}), uncovered, ...(exactTree ? { exact: exactTree } : {}) } satisfies LastSnapshot))
    } catch (error) {
      // The checkpoint is already recoverable. A cache write failure must not turn it into an uncaptured end.
      if (!checkpointOperationId) throw error
    }
  }
  if (!reused || checkpointOperationId) turnBoundaryStep('snapshotCommit')
  return snapshot
}


/**
 * Whether the files of a linked worktree are still those of its last recorded snapshot. Reads side by side against the
 * index the last snapshot left (or the worktree's own, before its first one), whose stat data lets Git skip every file
 * nobody touched; nothing is written and no lock is needed. An ignored file someone force-added, or stopped tracking,
 * since shows only in the worktree's own index (`followTrackedFiles`). Anything unsure counts as changed: a snapshot then
 * says.
 */
export async function filesAreAtSnapshot(worktree: string, gitDir: string, sha: string): Promise<boolean> {
  const index = join(gitDir, 'mousse', 'snapshot-index')
  const env = existsSync(index) ? { GIT_INDEX_FILE: index } : undefined
  const forced = ['ls-files', '-z', '--cached', '--ignored', '--exclude-standard']
  const [tracked, untracked, added, known] = await Promise.all([
    tryGitAsync(worktree, ['diff-index', '--quiet', sha, '--'], env),
    tryGitAsync(worktree, ['ls-files', '--others', '--exclude-standard', '--directory', '--no-empty-directory', '--', '.', NOT_MOUSSE], env),
    tryGitAsync(worktree, forced),
    tryGitAsync(worktree, forced, env)
  ])
  if (!tracked.ok || !untracked.ok || untracked.stdout || !added.ok || !known.ok) return false
  // Sets: a path in a merge conflict is listed once per side.
  const [now, before] = [added, known].map((listed) => new Set(nul(listed.stdout).filter(ownPath)))
  return now!.size === before!.size && [...now!].every((path) => before!.has(path))
}

/** Records the worktree's files as a snapshot (see `takeSnapshotSteps`), without blocking the daemon. */
export function takeSnapshotAsync(cwd: string, input: SnapshotInput): Promise<Snapshot> {
  return runAsync(takeSnapshotSteps(cwd, input))
}

export function takeCheckpointSnapshotAsync(cwd: string, input: SnapshotInput & { operationId: string }): Promise<Snapshot> {
  return runAsync(takeSnapshotSteps(cwd, input, input.operationId))
}

const checkpointRef = (operationId: string): string => `refs/mousse/checkpoints/${operationId}`

/** The annotated tag records the capture and keeps the snapshot reachable in a single ref update. */
function* pinCheckpointSnapshot(top: string, operationId: string, snapshot: Snapshot): Steps<void> {
  const tag = yield* gitStep(top, ['mktag'], undefined, [
    `object ${snapshot.sha}`, 'type commit', `tag ${operationId}`,
    `tagger ${MOUSSE_COMMIT_NAME} <${MOUSSE_COMMIT_EMAIL}> ${Math.floor(Date.now() / 1_000)} +0000`, '', JSON.stringify(snapshot), ''
  ].join('\n'))
  yield* gitStep(top, ['update-ref', '--no-deref', checkpointRef(operationId), tag, '0'.repeat(tag.length)])
}

export async function readCheckpointSnapshotAsync(cwd: string, operationId: string): Promise<Snapshot | undefined> {
  const ref = checkpointRef(operationId)
  const record = await gitAsync(cwd, ['for-each-ref', '--format=%(refname)%00%(objecttype)%00%(*objectname)%00%(contents)', ref], undefined, undefined, LISTING)
  if (!record) return undefined
  const [name, type, target, json] = record.split('\0')
  if (name !== ref || type !== 'tag' || !json) throw new Error('The interrupted checkpoint capture record is invalid.')
  const snapshot = JSON.parse(json) as Snapshot
  if (snapshot.sha !== target) throw new Error('The interrupted checkpoint capture does not match its pin.')
  return snapshot
}

/** Release the temporary pin only after the receipt has retained the capture. */
export async function releaseCheckpointSnapshotAsync(cwd: string, operationId: string): Promise<void> {
  await gitAsync(cwd, ['update-ref', '--no-deref', '-d', checkpointRef(operationId)])
}

/**
 * Records `tree`, what a restore from the snapshot `ours` planned, as a snapshot commit of the worktree on its HEAD. The
 * files are not read: one saved since is an edit made after the restore, not part of it. What `ours` did not cover, the
 * result does not cover either: its gaps, and the files it held only in Git's form and the result still has.
 */
function* plannedSnapshotSteps(cwd: string, ours: string, tree: string, input: SnapshotInput, exactTree?: string): Steps<Snapshot> {
  const top = yield* topOf(cwd)
  const head = yield* headOf(top)
  const branch = activeHiddenStore(top) ? undefined : (yield* tryGitStep(top, ['branch', '--show-current'])).stdout || undefined
  const operation = yield* operationInProgressSteps(top)
  const { ignored, truncated } = yield* ignoredNow(top)
  const before = yield* snapshotUncoveredSteps(top, ours)
  const gaps = before?.gaps ?? []
  const present = yield* entriesAt(top, tree, (before?.exactGaps ?? []).map((gap) => gap.path).filter((path) => path !== '.'))
  const exactGaps = (before?.exactGaps ?? []).filter((gap) => gap.path === '.' || present.has(gap.path))
  const named = [...gaps, ...exactGaps]
  const record = uncoveredRecord(gaps, ignored, truncated, exactGaps)
  const trailers = [
    input.threadId ? `Mousse-Thread: ${input.threadId}` : '', input.operationId ? `Mousse-Operation: ${input.operationId}` : '',
    head ? `Mousse-Head: ${head}` : '', branch ? `Mousse-Branch: ${branch}` : '',
    record.any ? `${UNCOVERED_LINE}${record.value}` : ''
  ]
  const subject = `${SUBJECT}${input.reason.split(/\r?\n/)[0]!.trim()}`
  const sha = yield* commitSnapshot(top, tree, exactTree, head, subject, trailers)
  return { sha, tree, ...(exactTree ? { exactTree } : {}), ...(head ? { head } : {}), ...(branch ? { branch } : {}), ...(operation ? { operationInProgress: operation } : {}), ...(named.length ? { coverageGaps: named } : {}) }
}

/**
 * Snapshot `sha` as it was recorded, read back from its commit: its tree, exact tree, HEAD and branch, and what it named
 * as not covered (its gaps and exact-bytes gaps). For a result recorded before a stop, so recovery reports it as the
 * restore that made it did.
 */
export async function recordedSnapshotAsync(cwd: string, sha: string): Promise<Snapshot> {
  const [tree, exactTree, origin, uncovered] = await Promise.all([treeOfAsync(cwd, sha), exactTreeOfAsync(cwd, sha), snapshotOriginAsync(cwd, sha), snapshotUncoveredAsync(cwd, sha)])
  const coverageGaps = [...(uncovered?.gaps ?? []), ...(uncovered?.exactGaps ?? [])]
  return { sha, tree, ...(exactTree ? { exactTree } : {}), ...origin, ...(coverageGaps.length ? { coverageGaps } : {}) }
}

/** The ref that remembers the thread's files as last published into the primary checkout: the next publish brings in only what came after. */
export function publishedRef(threadId: string): string {
  return `refs/mousse/published/${threadId}`
}

/**
 * Whether two revisions (snapshots or commits) hold the same files. Revisions that cannot be read are not the same.
 * When both record exact bytes their exact trees must match too, unless `exact` is false (Publish, which commits Git's
 * form): a file whose line endings alone changed is then the same.
 */
export function* sameTreeSteps(cwd: string, a: string, b: string, options: { exact?: boolean } = {}): Steps<boolean> {
  if (a === b) return true
  try {
    if ((yield* treeOfSteps(cwd, a)) !== (yield* treeOfSteps(cwd, b))) return false
  } catch {
    return false
  }
  if (options.exact === false) return true
  const exactA = yield* exactTreeOfSteps(cwd, a)
  const exactB = exactA ? yield* exactTreeOfSteps(cwd, b) : undefined
  return !exactA || !exactB || exactA === exactB
}


export function sameTreeAsync(cwd: string, a: string, b: string, options: { exact?: boolean } = {}): Promise<boolean> {
  return runAsync(sameTreeSteps(cwd, a, b, options))
}

/**
 * The HEAD and branch a snapshot was taken on. A commit that is not a snapshot is an action recorded before
 * snapshots existed, when its start and end were the branch's own commits: it was HEAD itself.
 */
export function* snapshotOriginSteps(cwd: string, sha: string): Steps<{ head?: string; branch?: string }> {
  const body = yield* tryGitStep(cwd, ['log', '-1', '--format=%B', sha])
  if (!body.ok) return {}
  if (!body.stdout.startsWith(SUBJECT)) return { head: sha }
  const trailer = (name: string): string | undefined => body.stdout.match(new RegExp(`^${name}: (.+)$`, 'm'))?.[1]?.trim()
  return { head: trailer('Mousse-Head'), branch: trailer('Mousse-Branch') }
}


export function snapshotOriginAsync(cwd: string, sha: string): Promise<{ head?: string; branch?: string }> {
  return runAsync(snapshotOriginSteps(cwd, sha))
}

/**
 * What the thread's Git did between a start (a snapshot or legacy commit) and the `after` snapshot, and the real
 * commits it added to HEAD (first parent, oldest first; none when history was rewritten or HEAD did not move).
 */
export function* describeGitSteps(cwd: string, startSha: string, after: Snapshot): Steps<{ record: GitRecord; commits: string[] }> {
  const before = yield* snapshotOriginSteps(cwd, startSha)
  let commits: string[] = []
  let rewroteHistory = false
  if (before.head && after.head && before.head !== after.head) {
    if ((yield* tryGitStep(cwd, ['merge-base', '--is-ancestor', before.head, after.head])).ok) {
      commits = (yield* gitStep(cwd, ['rev-list', '--first-parent', '--reverse', `${before.head}..${after.head}`], undefined, undefined, LISTING)).split(/\r?\n/).filter(Boolean)
    } else rewroteHistory = true
  }
  const record: GitRecord = {
    ...(before.head ? { headBefore: before.head } : {}), ...(after.head ? { headAfter: after.head } : {}),
    ...(before.branch ? { branchBefore: before.branch } : {}), ...(after.branch ? { branchAfter: after.branch } : {}),
    rewroteHistory, ...(after.operationInProgress ? { operationInProgress: after.operationInProgress } : {}),
    ...(after.coverageGaps?.length ? { coverageGaps: after.coverageGaps } : {})
  }
  return { record, commits }
}


export function describeGitAsync(cwd: string, startSha: string, after: Snapshot): Promise<{ record: GitRecord; commits: string[] }> {
  return runAsync(describeGitSteps(cwd, startSha, after))
}

/** The remote-tracking branch that already holds one of `commits`, if any: Undo cannot take a pushed commit back. */
export function* pushedToSteps(cwd: string, commits: string[]): Steps<string | undefined> {
  // A ref that holds a later commit holds every earlier one, so the first is enough.
  const first = commits[0]
  if (!first) return undefined
  const refs = yield* tryGitStep(cwd, ['for-each-ref', '--contains', first, '--format=%(refname:short)', 'refs/remotes/'], undefined, LISTING)
  return refs.ok ? refs.stdout.split(/\r?\n/).find((ref) => ref && !ref.endsWith('/HEAD')) : undefined
}


export function pushedToAsync(cwd: string, commits: string[]): Promise<string | undefined> {
  return runAsync(pushedToSteps(cwd, commits))
}

/** The line a result carries when the turn's commits are already on a remote. */
export function pushedNotice(remote: string, count: number): string {
  return count === 1 ? `This commit was already pushed to ${remote}.` : `These commits were already pushed to ${remote}.`
}

/** What a turn did to Git that a restore of its files leaves in place: as the turn's own action recorded it. */
export type GitLeftInPlaceSource = Pick<ThreadAction, 'commits' | 'git'>

const shortSha = (sha: string): string => sha.slice(0, 7)

function shasInWords(commits: string[]): string {
  const named = commits.slice(0, 3).map(shortSha)
  const rest = commits.length - named.length
  if (rest > 0) return `${named.join(', ')} and ${rest} more`
  return named.length > 1 ? `${named.slice(0, -1).join(', ')} and ${named.at(-1)}` : named[0]!
}

/**
 * The line Undo, Redo or a revert carries when the turn it restores also did Git work, which a restore of files
 * never takes back: the commits it made (by short SHA, on the branch they were made on), a branch switch, and
 * rewritten history. It is built from `original`, the turn's own action, since a Redo's target is the Undo's record,
 * whose commits are always empty. Commits are worded as history, and qualified when their branch has moved since.
 */
export function* gitLeftInPlaceNoticeSteps(cwd: string, operation: 'Undo' | 'Redo' | 'Revert', original: GitLeftInPlaceSource, renamedTo: (branch: string) => string = (branch) => branch): Steps<string | undefined> {
  const { commits, git } = original
  const parts: string[] = []
  // Branches as they are named now: Mousse may have renamed the thread's branch since (`threadBranchRecord`), which is
  // neither a switch nor a branch that is gone.
  const named = (branch?: string): string | undefined => (branch ? renamedTo(branch) : branch)
  const before = named(git?.branchBefore)
  const branch = named(git?.branchAfter)
  const last = commits.at(-1)
  if (last) {
    const isAncestor = function* (ref: string): Steps<boolean> {
      return (yield* tryGitStep(cwd, ['merge-base', '--is-ancestor', last, ref])).ok
    }
    const subject = commits.length === 1 ? `Commit ${shasInWords(commits)} from this turn` : `Commits ${shasInWords(commits)} from this turn`
    let where: string
    if (branch && (yield* isAncestor(`refs/heads/${branch}`))) where = `${commits.length === 1 ? 'stays' : 'stay'} on ${branch}`
    else if (branch) {
      const exists = (yield* tryGitStep(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).ok
      where = `${commits.length === 1 ? 'was' : 'were'} made on ${branch}, which ${exists ? `has moved since and no longer holds ${commits.length === 1 ? 'it' : 'them'}` : 'no longer exists'}`
    } else where = `${commits.length === 1 ? 'was' : 'were'} made on a detached HEAD`
    // Git compares the files with HEAD: while HEAD still holds the commits, the restored files read as taking them back.
    const shown = operation !== 'Redo' && (yield* isAncestor('HEAD'))
      ? `, so Git now shows ${commits.length === 1 ? 'its' : 'their'} changes as ${operation === 'Undo' ? 'undone' : 'reverted'}` : ''
    parts.push(`${subject} ${where}${shown}.`)
  }
  if (git && before !== branch && (before || branch)) {
    const name = (value?: string) => value ?? 'a detached HEAD'
    parts.push(`This turn switched from ${name(before)} to ${name(branch)}; ${operation} leaves the checkout where it is.`)
  }
  if (git?.rewroteHistory) parts.push(`This turn rewrote the history of ${branch ?? 'HEAD'} (a reset or rebase); ${operation} leaves that history as it is.`)
  if (!parts.length) return undefined
  const pushed = yield* pushedToSteps(cwd, commits)
  return [`${operation} restored files only.`, ...parts, ...(pushed ? [pushedNotice(pushed, commits.length)] : [])].join(' ')
}


export function gitLeftInPlaceNoticeAsync(cwd: string, operation: 'Undo' | 'Redo' | 'Revert', original: GitLeftInPlaceSource, renamedTo?: (branch: string) => string): Promise<string | undefined> {
  return runAsync(gitLeftInPlaceNoticeSteps(cwd, operation, original, renamedTo))
}

/**
 * Files a restore was about to overwrite or delete that no snapshot held (ignored, for example), kept first under `ref`
 * as their bytes on disk. `paths` are relative to `top`, the repository's top folder.
 */
export interface PreservedFiles {
  ref: string
  paths: string[]
  top: string
  /** Each kept path that is not a plain file: a link or an executable file, so its command makes it again as it was. */
  kinds?: Record<string, RestoreKind>
}

/** A path a restore did not write, and why. `removed`: what was there is already gone, and where to run which command to bring it back. */
export interface LeftAsIs { path: string; reason: string; removed?: string }

/**
 * Files a restore wrote over or removed whose bytes on disk Git would not write back (line endings, an encoding or a
 * filter it converts), kept exactly as they were first: each under the ref of the copy that holds it (one, unless a file
 * changed while the restore ran and was kept again). `windowMs`: how long their owner keeps them; absent when the
 * restore named no owner and they were kept under the restore's own ref.
 */
export interface ExactBytesKept { files: Array<{ path: string; ref: string; kind?: RestoreKind }>; top: string; windowMs?: number }

/** Whose copy a restore keeps of bytes no snapshot holds: the action's owner (a thread's folder), and the action as a refusal names it ("Undo"). */
export interface RestoreKeep { owner: string; action: string }

export type RestoreResult = { snapshot: Snapshot; tree: string; preserved?: PreservedFiles; exact?: ExactBytesKept; leftAsIs?: LeftAsIs[] } | { conflicts: string[] }

/** The lines a result carries for the paths a restore did not write. */
export function leftAsIsNotice(left: LeftAsIs[] = []): string | undefined {
  const line = (said: string, entries: LeftAsIs[]): string => !entries.length ? '' : `${said}: ${entries.slice(0, 10).map((entry) => `${entry.path} (${entry.reason})${entry.removed ? `, bring back what was there by running this ${entry.removed}` : ''}`).join(', ')}${entries.length > 10 ? ` and ${entries.length - 10} more` : ''}.`
  return [line('Left as it is', left.filter((entry) => !entry.removed)), line('Removed and not written back', left.filter((entry) => entry.removed))].filter(Boolean).join(' ') || undefined
}

/**
 * The line a result carries when a restore kept files no snapshot held before writing over them, with a command that
 * brings each back byte for byte (`restoreCommands.ts`). They are kept for the thread's Undo retention window
 * (`windowMs`), then expire (`expirePreservedFiles`).
 */
export function preservedNotice(preserved: PreservedFiles, windowMs: number, shell: RestoreShell = restoreShell()): string {
  const named = preserved.paths.slice(0, 10).join(', ') + (preserved.paths.length > 10 ? ` and ${preserved.paths.length - 10} more` : '')
  const commands = restoreCommandsText(preserved.paths.map((path) => ({ ref: preserved.ref, path, ...(preserved.kinds?.[path] ? { kind: preserved.kinds[path] } : {}) })), { shell })
  return `Files no snapshot held were in the way and are kept under ${preserved.ref} for ${retentionWindowText(windowMs)}: ${named}. Bring one back before then by running this in ${preserved.top}: ${commands}.`
}

/**
 * The line a result carries when a restore kept files exactly as they were on disk before writing them in Git's form:
 * bytes no snapshot holds (a restore to a snapshot from before exact trees, a file kept only in Git's form, a save that
 * landed while the restore ran). Kept short.
 */
export function exactBytesNotice(kept: ExactBytesKept, shell: RestoreShell = restoreShell()): string {
  const paths = kept.files.map((file) => file.path)
  const one = paths.length === 1
  const named = paths.slice(0, 3).join(', ') + (paths.length > 3 ? ` and ${paths.length - 3} more` : '')
  const first = kept.files[0]!
  const others = [...new Set(kept.files.map((file) => file.ref))].filter((ref) => ref !== first.ref)
  const rest = one ? '' : `, and the same way for the others${others.length ? ` (some under ${others.join(', ')})` : ''}`
  return `Kept ${named} exactly as ${one ? 'it was' : 'they were'} on disk${kept.windowMs === undefined ? '' : ` for ${retentionWindowText(kept.windowMs)}`}; Git writes ${one ? 'it' : 'them'} with other line endings or encoding. Bring ${one ? 'it' : 'one'} back by running this in ${kept.top}: ${restoreFileCommand(first.ref, first.path, { shell, ...(first.kind ? { kind: first.kind } : {}) })}${rest}.`
}

/** The lines a move's result carries for what it kept exactly and what it left as it is; undefined when neither. */
export function movedFilesNotice(moved: Pick<MovedFiles, 'exact' | 'leftAsIs'>): string | undefined {
  return [moved.exact ? exactBytesNotice(moved.exact) : '', leftAsIsNotice(moved.leftAsIs) ?? ''].filter(Boolean).join(' ') || undefined
}

export interface RestoreChangeInput extends SnapshotInput {
  /** The code the change started from; with `theirs` it is what is taken back (Undo: the turn's end). */
  base: string
  /** The code now: a snapshot of the worktree taken under the same lock. */
  ours: string
  /** The code to bring in (Undo: the turn's start). */
  theirs: string
  /** Where `theirs` is, in words for the result: "at the start of the turn". */
  restoredTo?: string
  /** Who keeps bytes on disk that Git would write back in another form (see `moveFilesSteps`). */
  keep?: RestoreKeep
  /** The digest of the plan the person confirmed: any other plan throws `RestoreReviewRequired`, with nothing written. */
  reviewed?: string
}

/** The restore would not do what was confirmed, or nothing was yet: what it would do now. Nothing was changed. */
export class RestoreReviewRequired extends Error {
  constructor(readonly review: RestoreReview) {
    super('The files this restores are not the ones that were confirmed. Nothing was changed.')
    this.name = 'RestoreReviewRequired'
  }
}

/**
 * What `move` does to the files, and a digest of exactly that restore: of which action (`input.base` and `input.theirs`,
 * its own snapshots), what each file becomes, and what is there now, read from disk where no blob holds its exact bytes.
 */
function* restoreReviewSteps(top: string, input: RestoreChangeInput, move: Move): Steps<RestoreReview> {
  const { changes, inTheWay } = move
  // A nested repository's commit is only recorded: a restore never touches the repository.
  const paths = [...new Set([...changes.keys(), ...inTheWay])].filter((path) => ![changes.get(path)?.fromMode, changes.get(path)?.toMode].every((mode) => mode === '160000' || mode === NO_ENTRY)).sort()
  const there = (path: string): boolean => inTheWay.includes(path) || changes.get(path)!.fromMode !== NO_ENTRY
  const files = paths.slice(0, REVIEW_FILES_SHOWN).map((path) =>
    ({ path, change: (changes.get(path)?.toMode ?? NO_ENTRY) === NO_ENTRY ? 'deleted' as const : there(path) ? 'changed' as const : 'restored' as const }))
  const onDisk = yield* asyncOnly(() => diskDigestsAsync(top, paths.filter((path) => there(path) && !changes.get(path)?.fromRaw)))
  const diffSha = createHash('sha256').update(JSON.stringify([input.base, input.theirs, paths.map((path) => [path, changes.get(path), onDisk.get(path)])])).digest('hex')
  return { requiresReview: true, files, ...(paths.length > files.length ? { moreFiles: paths.length - files.length } : {}), diffSha }
}
const REVIEW_FILES_SHOWN = 200

/**
 * Brings `theirs` into the worktree by a three-way merge from `base` onto `ours`, which edits to other lines or
 * files made since survive. Conflicts refuse it with the conflicting paths and change nothing. Otherwise only the
 * files the merge changes are rewritten, through a temporary private index, and the tree it planned is recorded as a new
 * snapshot, so a file saved meanwhile is an edit made after it and Redo leaves it. It never commits, never moves HEAD and never touches the real index. The caller holds the mutation
 * locks and has just taken `ours`. `planned` is told the tree the files are about to become, before they change,
 * so the caller can write it down for recovery. A path that could not be written is recorded as `ours` has it, so a Redo
 * leaves it alone, or as missing when its old version was already removed, so a Redo brings that back.
 */
export function* restoreChangeSteps(cwd: string, input: RestoreChangeInput, planned?: (tree: string, exactTree?: string) => void): Steps<RestoreResult> {
  const top = yield* topOf(cwd)
  const merged = yield* mergeTreesSteps(top, input.base, input.ours, input.theirs)
  if ('conflicts' in merged) return merged
  const ours = yield* treeOfSteps(top, input.ours)
  const { tree, leftAsIs } = yield* leaveUncovered(top, input, ours, merged.tree)
  const exact = yield* exactTargetSteps(top, input, ours, tree)
  // Planned before the intent is recorded: a folder in the way that cannot be kept refuses the restore with nothing pending.
  const move = yield* planMoveSteps(top, ours, tree, exact)
  if (input.reviewed !== undefined) {
    const review = yield* restoreReviewSteps(top, input, move)
    if (review.diffSha !== input.reviewed) throw new RestoreReviewRequired(review)
  }
  planned?.(tree, exact?.to)
  const moved = yield* moveFilesSteps(top, move, input.operationId, input.keep)
  const unwritten = (moved.leftAsIs ?? []).map((entry) => entry.path)
  const gone = (moved.leftAsIs ?? []).filter((entry) => entry.removed).map((entry) => entry.path)
  const end = yield* withPathsOf(top, tree, ours, unwritten, gone)
  const snapshot = yield* plannedSnapshotSteps(top, input.ours, end, input, exact && (yield* withPathsOf(top, exact.to, exact.from, unwritten, gone)))
  const left = [...leftAsIs, ...(moved.leftAsIs ?? [])]
  return { snapshot, tree: end, ...(moved.preserved ? { preserved: moved.preserved } : {}), ...(moved.exact ? { exact: moved.exact } : {}), ...(left.length ? { leftAsIs: left } : {}) }
}


/** Brings `theirs` into the worktree (see `restoreChangeSteps`), without blocking the daemon. */
export function restoreChangeAsync(cwd: string, input: RestoreChangeInput, planned?: (tree: string, exactTree?: string) => void): Promise<RestoreResult> {
  return runAsync(restoreChangeSteps(cwd, input, planned))
}

/** The exact trees a move goes between (see the exact-bytes note): `from` for the files now, `to` for the result. */
export interface ExactMove { from: string; to: string }

/** `mode sha` for each path of `tree`. */
function* treeEntries(top: string, tree: string): Steps<Map<string, string>> {
  const map = new Map<string, string>()
  for (const line of nul(yield* gitStep(top, ['ls-tree', '-r', '-z', '--full-tree', tree], undefined, undefined, LISTING))) {
    const tab = line.indexOf('\t')
    const [mode, , sha] = line.slice(0, tab).split(' ')
    map.set(line.slice(tab + 1), `${mode} ${sha}`)
  }
  return map
}

/** Paths looked up a batch of pathspecs at a time; past this many, the whole tree is listed once instead. */
const LOOKUP_LIMIT = 2_000

/** `mode sha` of each of `paths` that `tree` holds as a file, link or nested repository (never a folder). */
function* entriesAt(top: string, tree: string, paths: Iterable<string>): Steps<Map<string, string>> {
  const asked = new Set(paths)
  if (!asked.size) return new Map()
  if (asked.size > LOOKUP_LIMIT) {
    const all = yield* treeEntries(top, tree)
    return new Map([...asked].filter((path) => all.has(path)).map((path) => [path, all.get(path)!]))
  }
  const map = new Map<string, string>()
  const wanted = [...asked]
  for (let start = 0; start < wanted.length;) {
    const batch: string[] = []
    for (let length = 0; start < wanted.length && (!batch.length || length + wanted[start]!.length < 16_000); start++) {
      batch.push(`:(literal)${wanted[start]!}`)
      length += wanted[start]!.length + 11
    }
    for (const line of nul(yield* gitStep(top, ['ls-tree', '-r', '-z', '--full-tree', tree, '--', ...batch], undefined, undefined, LISTING))) {
      const tab = line.indexOf('\t')
      const path = line.slice(tab + 1)
      const [mode, , sha] = line.slice(0, tab).split(' ')
      if (asked.has(path)) map.set(path, `${mode} ${sha}`)
    }
  }
  return map
}

/**
 * An older first turn can start from a plain creation commit. For that Undo, derive checkout bytes from its own
 * attributes, using a private index and a separate directory. Filtered and oversized files keep the regular Git
 * restore path, which is also how snapshots restore files without exact bytes.
 */
function* checkoutExactTreeSteps(top: string, commit: string, tree: string): Steps<string | undefined> {
  const body = yield* tryGitStep(top, ['log', '-1', '--format=%B', commit, '--'], undefined, LISTING)
  if (!body.ok || body.stdout.startsWith(SUBJECT)) return undefined
  const entries = (yield* sizedTreeEntries(top, tree)).filter((entry) => isFile(entry.mode))
  const files = yield* privateFiles(top)
  const conversion = yield* conversionSteps(top, files, entries.map((entry) => entry.path), tree)
  if (!conversion.converts) return tree

  const folder = join(files.directory, 'checkout-' + randomUUID())
  const index = folder + '.index'
  const env: NodeJS.ProcessEnv = { GIT_INDEX_FILE: index, GIT_ATTR_SOURCE: tree }
  try {
    yield* gitStep(top, ['read-tree', tree], env)
    const filtered = new Set((yield* convertingAttributes(top, entries.map((entry) => entry.path), env, [], true))
      .filter(([, attribute]) => attribute === 'filter').map(([path]) => path))
    const checkout = entries.filter((entry) => !filtered.has(entry.path) && entry.size <= EXACT_LIMITS.fileBytes)
    if (checkout.length) {
      yield* gitStep(top, ['checkout-index', '-z', '--stdin', '--prefix=' + folder + '/'], env, checkout.map((entry) => entry.path).join('\0') + '\0')
    }
    const sizes = yield* fileSizes(checkout.map((entry) => join(folder, entry.path)))
    const kept = checkout.filter((_entry, at) => (sizes[at] ?? Infinity) <= EXACT_LIMITS.fileBytes)
    const batch = kept.filter((entry) => !/[\r\n]/.test(entry.path))
    const shas = batch.length
      ? (yield* gitStep(top, ['hash-object', '-w', '--no-filters', '--stdin-paths'], undefined, batch.map((entry) => join(folder, entry.path)).join('\n') + '\n')).split(/\r?\n/)
      : []
    const exact = new Map(batch.map((entry, at) => [entry.path, shas[at]!]))
    for (const entry of kept) {
      if (!exact.has(entry.path)) exact.set(entry.path, yield* gitStep(top, ['hash-object', '-w', '--no-filters', '--', join(folder, entry.path)]))
    }
    const lines = entries.flatMap((entry) => {
      const sha = exact.get(entry.path)
      if (sha === entry.sha) return []
      return [(sha ? entry.mode + ' ' + sha : '0 ' + '0'.repeat(tree.length)) + '\t' + entry.path]
    })
    if (!lines.length) return tree
    yield* gitStep(top, ['update-index', '-z', '--index-info'], env, lines.join('\0') + '\0')
    return yield* gitStep(top, ['write-tree'], env)
  } finally {
    yield* step(() => rmSync(folder, { recursive: true, force: true }), () => rm(folder, { recursive: true, force: true }))
    yield* disk.remove(index)
  }
}

/** `{ path: [from, to] }` for each path two trees hold differently, as `mode sha` (absent where a tree has none). */
function* treeChanges(top: string, from: string, to: string): Steps<Map<string, [string | undefined, string | undefined]>> {
  const raw = (yield* gitStep(top, ['diff-tree', '-r', '-z', '--no-renames', '--raw', from, to], undefined, undefined, LISTING)).split('\0')
  const changes = new Map<string, [string | undefined, string | undefined]>()
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const [fromMode, toMode, fromBlob, toBlob] = raw[index]!.slice(1).split(' ') as [string, string, string, string]
    changes.set(raw[index + 1]!, [fromMode === '000000' ? undefined : `${fromMode} ${fromBlob}`, toMode === '000000' ? undefined : `${toMode} ${toBlob}`])
  }
  return changes
}

/**
 * The exact tree of a restore's result `target` (Git's form, from the merge), when the files now (`input.ours`) record
 * exact bytes; otherwise undefined, and the restore compares and writes Git's form as before. A path the merge takes
 * whole from `theirs` gets `theirs`' exact bytes. A path whose content the merge made, or that `theirs` holds only in
 * Git's form (a snapshot from before exact trees, a path under a filter), is left out: Git writes it, converting as a
 * checkout would. A path the merge leaves alone keeps the bytes it has, or gets `theirs`' exact bytes when only those
 * changed (line endings, say) and nothing changed them since. Exact bytes are only ever blobs taken whole from a
 * snapshot's exact tree: content the merge made is always written by Git, converted as a checkout would.
 */
function* exactTargetSteps(top: string, input: RestoreChangeInput, ours: string, target: string): Steps<ExactMove | undefined> {
  const oursExact = yield* exactTreeOfSteps(top, input.ours)
  if (!oursExact) return undefined
  const theirs = yield* treeOfSteps(top, input.theirs)
  // Older turns can have only a plain creation commit for their start.
  const theirsExact = (yield* exactTreeOfSteps(top, input.theirs)) ?? (yield* checkoutExactTreeSteps(top, input.theirs, theirs))
  // Both sides' exact trees are their Git forms: no path's bytes on disk differed from Git's form. Then no change of
  // exact bytes alone can be restored, and `theirs`' exact entries are its own.
  const plain = oursExact === ours && theirsExact === theirs
  const baseExact = theirsExact && !plain ? yield* exactTreeOfSteps(top, input.base) : undefined
  const remove: string[] = []
  const set = new Map<string, string>()
  // Only the paths that change are looked up, never whole trees.
  const changed = yield* treeChanges(top, ours, target)
  const rawOnly = baseExact && theirsExact ? [...(yield* treeChanges(top, baseExact, theirsExact))].filter(([path]) => !changed.has(path)) : []
  const looked = [...changed.keys(), ...rawOnly.map(([path]) => path)]
  const theirsNormal = yield* entriesAt(top, theirs, looked)
  const theirsRaw = theirsExact === theirs ? theirsNormal : theirsExact ? yield* entriesAt(top, theirsExact, changed.keys()) : new Map<string, string>()
  for (const [path, [, wanted]] of changed) {
    if (wanted && wanted === theirsNormal.get(path) && theirsRaw.has(path)) set.set(path, theirsRaw.get(path)!)
    else remove.push(path)
  }
  if (rawOnly.length) {
    const candidates = rawOnly.map(([path]) => path)
    const oursNormal = yield* entriesAt(top, ours, candidates)
    const oursRaw = yield* entriesAt(top, oursExact, candidates)
    for (const [path, [before, after]] of rawOnly) {
      if (!after || !oursRaw.has(path)) continue
      // Unchanged by the merge, by `theirs`' normal form, and in its exact bytes since the change was made.
      if (oursNormal.get(path) === theirsNormal.get(path) && oursRaw.get(path) === before) set.set(path, after)
    }
  }
  if (!remove.length && !set.size) return { from: oursExact, to: oursExact }
  // Every path the result writes is taken whole, as Git's form, from a side whose exact tree is its Git form: the target
  // is its own exact tree. A blob the merge made is never that: it is left out, and Git writes it with its conversion.
  if (oursExact === ours && [...changed].every(([path, [, wanted]]) => !wanted || set.get(path) === wanted) && !rawOnly.some(([path]) => set.has(path))) return { from: ours, to: target }
  const temporary = join((yield* privateFiles(top)).directory, `restore-exact-${randomUUID()}.index`)
  const env = { GIT_INDEX_FILE: temporary }
  try {
    yield* gitStep(top, ['read-tree', oursExact], env)
    // Removals first, so a path that becomes a folder can be added.
    const lines = [...remove.map((path) => `0 ${'0'.repeat(ours.length)}\t${path}`), ...[...set].map(([path, entry]) => `${entry}\t${path}`)]
    yield* gitStep(top, ['update-index', '-z', '--index-info'], env, lines.join('\0') + '\0')
    return { from: oursExact, to: yield* gitStep(top, ['write-tree'], env) }
  } finally {
    yield* disk.remove(temporary)
  }
}

/**
 * The merge's tree with every path the restore must not touch put back as it is now: a path not covered on the side
 * being restored to (left out, unreadable or ignored there, so its absence there says nothing), a path that would be
 * deleted when the record of that side is incomplete, and a file not covered now (over the size limit) that the
 * restore would write over. Those stay on disk as they are and are named. A snapshot with no record (taken before
 * snapshots kept one) changes nothing here.
 */
function* leaveUncovered(top: string, input: RestoreChangeInput, ours: string, merged: string): Steps<{ tree: string; leftAsIs: LeftAsIs[] }> {
  const target = yield* snapshotUncoveredSteps(top, input.theirs)
  const now = yield* snapshotUncoveredSteps(top, input.ours)
  if (!target && !now) return { tree: merged, leftAsIs: [] }
  const where = input.restoredTo ?? 'in the version restored'
  const changes = (yield* gitStep(top, ['diff-tree', '-r', '-z', '--no-renames', '--name-status', ours, merged], undefined, undefined, LISTING)).split('\0').filter(Boolean)
  const leftAsIs: LeftAsIs[] = []
  for (let index = 0; index + 1 < changes.length; index += 2) {
    const status = changes[index]!
    const path = changes[index + 1]!
    const there = target ? uncoveredReason(target, path) : undefined
    const current = now?.gaps.length ? uncoveredReason({ ...now, ignored: [] }, path) : undefined
    if (there) leftAsIs.push({ path, reason: `not covered ${where}` })
    else if (target?.truncated && status === 'D') leftAsIs.push({ path, reason: `not known whether it was there ${where}` })
    else if (current && (yield* disk.exists(join(top, path)))) leftAsIs.push({ path, reason: `not covered now: ${current}` })
  }
  if (!leftAsIs.length) return { tree: merged, leftAsIs }
  try {
    return { tree: yield* withPathsOf(top, merged, ours, leftAsIs.map((entry) => entry.path)), leftAsIs }
  } catch (error) {
    throw new Error(`The restore would change ${leftAsIs[0]!.path}, which was not recorded, and cannot leave it as it is. Nothing was changed.`, { cause: error })
  }
}

/** `tree` with each of `paths` as `source` has it, or without it (also when it is in `gone`), through a temporary index: nothing on disk changes. */
function* withPathsOf(top: string, tree: string, source: string, paths: readonly string[], gone: readonly string[] = []): Steps<string> {
  if (!paths.length) return tree
  const temporary = join((yield* privateFiles(top)).directory, `leave-${randomUUID()}.index`)
  const env = { GIT_INDEX_FILE: temporary }
  try {
    yield* gitStep(top, ['read-tree', tree], env)
    // Removals first, so a path that becomes a folder can be added.
    const kept = yield* entriesAt(top, source, paths.filter((path) => !gone.includes(path)))
    const lines = [...paths.map((path) => `0 ${'0'.repeat(tree.length)}\t${path}`), ...[...kept].map(([path, entry]) => `${entry}\t${path}`)]
    yield* gitStep(top, ['update-index', '-z', '--index-info'], env, lines.join('\0') + '\0')
    return yield* gitStep(top, ['write-tree'], env)
  } finally {
    yield* disk.remove(temporary)
  }
}

/**
 * Files on disk at the paths a move from `from` to `to` writes or deletes (`touched`) that `from` does not hold: an ignored or
 * excluded file, or what fills a folder where `to` puts a file. These are bytes no snapshot has.
 */
function* uncapturedInTheWay(top: string, from: string, to: string, touched: readonly string[]): Steps<string[]> {
  if (!touched.length) return []
  const held = new Set((yield* gitStep(top, ['ls-tree', '-r', '-z', '--name-only', from], undefined, undefined, LISTING)).split('\0').filter(Boolean))
  // A nested repository recorded by its commit (a gitlink) is never written into: Git only changes the link.
  const links = new Set<string>()
  for (const tree of [from, to]) {
    for (const line of (yield* gitStep(top, ['ls-tree', '-r', '-z', tree], undefined, undefined, LISTING)).split('\0')) if (line.startsWith('160000 ')) links.add(line.slice(line.indexOf('\t') + 1))
  }
  const found = new Set<string>()
  // A folder too big or too deep to list, or another repository, cannot be kept file by file: the restore is refused
  // before anything is written, naming it, instead of going on with part of it unkept.
  const tooMuch = (path: string): never => { throw new RestoreInTheWayError(path) }
  const visit = function* (root: string, path: string, depth = 0): Steps<void> {
    if (links.has(path)) return
    if (depth > PRESERVE_LIMITS.depth || found.size >= PRESERVE_LIMITS.files) tooMuch(root)
    let stat
    try { stat = yield* disk.lstat(join(top, path)) } catch { return }
    if (stat.isDirectory()) {
      if (path === '.mousse') return
      if (path === '.git' || path.endsWith('/.git')) tooMuch(root)
      for (const name of yield* disk.readdir(join(top, path))) yield* visit(root, `${path}/${name}`, depth + 1)
    } else if (!held.has(path)) found.add(path)
  }
  for (const path of touched) {
    const parts = path.split('/')
    // A file where `to` needs a folder above the path.
    for (let depth = 1; depth < parts.length; depth++) {
      const above = parts.slice(0, depth).join('/')
      let isFolder: boolean
      try { isFolder = (yield* disk.lstat(join(top, above))).isDirectory() } catch { break }
      if (!isFolder && !held.has(above)) found.add(above)
    }
    yield* visit(path, path)
  }
  return [...found].sort()
}

/** How much a restore keeps file by file before it refuses instead (`uncapturedInTheWay`). Lowered by tests. */
export const PRESERVE_LIMITS = { files: 10_000, depth: 64 }

/** A restore would write over a folder that is too large to keep first, or holds another repository. Nothing was changed. */
export class RestoreInTheWayError extends Error {
  constructor(readonly path: string) {
    super(`The restore would write over ${path}, which holds files no snapshot has and is too large to keep first (or is another repository). Nothing was changed. Move ${path} aside, then try again.`)
    this.name = 'RestoreInTheWayError'
  }
}

/** Stores files as one commit under a new `refs/mousse/preserved/` ref, through a temporary index. Reads them only. */
function* preserveFiles(top: string, paths: string[], directory: string, operationId?: string): Steps<PreservedFiles> {
  const temporary = join(directory, `preserve-${randomUUID()}.index`)
  const env = { GIT_INDEX_FILE: temporary }
  try {
    yield* gitStep(top, ['read-tree', '--empty'], env)
    const entries: string[] = []
    const kinds: Record<string, RestoreKind> = {}
    for (const path of paths) {
      const absolute = join(top, path)
      const link = (yield* disk.lstat(absolute)).isSymbolicLink()
      const sha = link ? yield* gitStep(top, ['hash-object', '-w', '--stdin'], undefined, yield* disk.readlink(absolute)) : yield* gitStep(top, ['hash-object', '-w', '--no-filters', '--', path])
      const mode = link ? '120000' : ((yield* disk.lstat(absolute)).mode & 0o111) ? '100755' : '100644'
      if (mode !== '100644') kinds[path] = restoreKindOf(mode)
      entries.push(`${mode} ${sha}\t${path}`)
    }
    yield* gitStep(top, ['update-index', '--index-info'], env, entries.join('\n') + '\n')
    const tree = yield* gitStep(top, ['write-tree'], env)
    const head = yield* headOf(top)
    const sha = yield* gitStep(top, ['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', `${SUBJECT}files kept before a restore`], mousseCommitEnvNow())
    const ref = `refs/mousse/preserved/${operationId ?? randomUUID()}-${sha.slice(0, 12)}`
    yield* gitStep(top, ['update-ref', '--no-deref', ref, sha])
    return { ref, paths, top, ...(Object.keys(kinds).length ? { kinds } : {}) }
  } finally {
    yield* disk.remove(temporary)
  }
}

/** What a move of the files did besides the move: what it kept first, and paths it left as they are. */
export interface MovedFiles { preserved?: PreservedFiles; exact?: ExactBytesKept; leftAsIs?: LeftAsIs[] }

/** The SHA-256 of a file (or a link's target) as the kept ref `ref` holds it, read as Git wrote it, never converted. */
async function keptDigest(top: string, ref: string, path: string): Promise<string> {
  const argv = await guardedAsync(top, ['cat-file', 'blob', `${ref}:${path}`])
  const ran = await runGitProcess(argv, { cwd: top, env: gitEnv(top), maxBuffer: LISTING.maxBuffer })
  if (ran.error || ran.status !== 0) throw new Error(`Command failed: git cat-file blob ${ref}:${path}\n${ran.stderr}`)
  return createHash('sha256').update(ran.stdoutBytes).digest('hex')
}

/**
 * One path the move writes or deletes: its mode and blob in `from` and in `to` (mode `000000` where a tree has none). In
 * an exact move a side's blob is its exact tree's (`fromRaw`, `toRaw`: the bytes on disk) wherever that tree has the
 * path, and Git's form otherwise; `normalFrom` is then `from`'s own entry (`mode sha`), absent where it has none.
 */
interface Change { fromMode: string; fromBlob: string; toMode: string; toBlob: string; fromRaw?: boolean; toRaw?: boolean; normalFrom?: string }

const NO_ENTRY = '000000'
const isFile = (mode: string): boolean => /^100(?:644|755)$/.test(mode)
/** A `Change` from two `mode sha` entries, either absent. */
function changeOf(from: string | undefined, to: string | undefined, zeros: string): Change {
  const [fromMode, fromBlob] = from ? from.split(' ') as [string, string] : [NO_ENTRY, zeros]
  const [toMode, toBlob] = to ? to.split(' ') as [string, string] : [NO_ENTRY, zeros]
  return { fromMode, fromBlob, toMode, toBlob }
}

/** What a move of the files does (`planMoveSteps`): a restore's question lists it, and `moveFilesSteps` does exactly it. */
interface Move {
  from: string; to: string
  /** Every path it writes or deletes; a side's blob is its exact one where `fromRaw`/`toRaw` say so. */
  changes: ReadonlyMap<string, Change>
  /** Paths `from` holds as files that Mousse compares, removes and writes itself (`writeConvertedAsync`). */
  converted: readonly string[]
  /**
   * An exact move: both sides' exact trees, `rawNew` the paths it writes exactly where `from` has no file, and `stay` the
   * paths whose bytes on disk are already the result's, with `from`'s entry for Git's step.
   */
  exact?: ExactMove & { rawNew: readonly string[]; stay: ReadonlyMap<string, string | undefined> }
  /** Files no snapshot holds that it writes over or deletes (`uncapturedInTheWay`). */
  inTheWay: string[]
}

/** The move from tree `from` to `to` (see `moveFilesSteps`), with nothing written. */
function* planMoveSteps(top: string, from: string, to: string, exact?: ExactMove): Steps<Move> {
  if (from === to && (!exact || exact.from === exact.to)) return { from, to, changes: new Map(), converted: [], inTheWay: [] }
  const zeros = '0'.repeat(from.length)
  // Every path the move writes or deletes.
  const changes = new Map<string, Change>()
  const normalChanged = yield* treeChanges(top, from, to)
  for (const [path, [before, after]] of normalChanged) changes.set(path, changeOf(before, after, zeros))
  const normalTouched = [...changes.keys()]
  // Files on either side count for an exact move: a restore that only creates or only removes files writes them too.
  const convertedEither = yield* convertedPaths(top, normalTouched, normalTouched.filter((path) => isFile(changes.get(path)!.fromMode) || isFile(changes.get(path)!.toMode)))
  let converted = convertedEither.filter((path) => isFile(changes.get(path)!.fromMode))
  const exactly = exact && (exact.from !== from || exact.to !== to || convertedEither.length) ? exact : undefined
  const stay = new Map<string, string | undefined>()
  let rawNew: string[] = []
  if (exactly) {
    // Each side's entries come from the two diffs; only a path one of them leaves out is looked up, in one tree each: a
    // path whose exact bytes did not change has the same entry in both exact trees, and one whose Git form did not, in both trees.
    const rawChanged = yield* treeChanges(top, exactly.from, exactly.to)
    const rawUnchanged = yield* entriesAt(top, exactly.from, normalTouched.filter((path) => !rawChanged.has(path)))
    const normalUnchanged = yield* entriesAt(top, from, [...rawChanged.keys()].filter((path) => !normalChanged.has(path)))
    const fromNormal = { get: (path: string) => normalChanged.has(path) ? normalChanged.get(path)![0] : normalUnchanged.get(path), has: (path: string) => (normalChanged.has(path) ? normalChanged.get(path)![0] : normalUnchanged.get(path)) !== undefined }
    const toNormal = { get: (path: string) => normalChanged.has(path) ? normalChanged.get(path)![1] : normalUnchanged.get(path) }
    const fromRaw = { get: (path: string) => rawChanged.has(path) ? rawChanged.get(path)![0] : rawUnchanged.get(path) }
    const toRaw = { get: (path: string) => rawChanged.has(path) ? rawChanged.get(path)![1] : rawUnchanged.get(path) }
    changes.clear()
    for (const path of new Set([...normalTouched, ...rawChanged.keys()])) {
      const [rawBefore, rawAfter] = [fromRaw.get(path), toRaw.get(path)]
      if (rawBefore && rawBefore === rawAfter) { stay.set(path, fromNormal.get(path)); continue }
      const change = changeOf(rawBefore ?? fromNormal.get(path), rawAfter ?? toNormal.get(path), zeros)
      changes.set(path, { ...change, fromRaw: Boolean(rawBefore), toRaw: Boolean(rawAfter), ...(fromNormal.has(path) ? { normalFrom: fromNormal.get(path)! } : {}) })
    }
    // Every file the move writes or removes is compared and kept first; one in exact bytes is written exactly by Mousse's steps.
    converted = [...changes].filter(([, change]) => isFile(change.fromMode)).map(([path]) => path)
    rawNew = [...changes].filter(([, change]) => change.toRaw && !isFile(change.fromMode)).map(([path]) => path)
  }
  return { from, to, changes, converted, ...(exactly ? { exact: { ...exactly, rawNew, stay } } : {}), inTheWay: yield* uncapturedInTheWay(top, from, to, [...changes.keys()]) }
}

/**
 * Rewrites the files that differ between two trees from the first (what the worktree holds, as of the last snapshot)
 * to the second, through a temporary private index. A file that changed since the snapshot makes Git refuse
 * before anything is written. A file in the way that `from` does not hold (ignored, excluded, or inside a folder
 * that becomes a file) is no snapshot's, so it is kept under a `refs/mousse/preserved/` ref first and returned.
 *
 * Files Git converts when it writes them (CRLF and LF under `core.autocrlf`, an `eol`, `text`, encoding or filter
 * attribute) are written by `writeConvertedAsync` instead: Git's checks cannot tell their raw forms apart, so Mousse
 * removes each one only once it is proven held or kept, and Git then only creates. Files Git does not convert stay with
 * `read-tree -m -u`, whose refresh is enough there: their stored form is their raw bytes, so after the refresh any write
 * that changes them changes their size or times (Git refuses), or lands in the second of the refresh, when Git compares
 * the raw bytes again and refuses. What that leaves is a write landing while Git itself writes, after it checked.
 *
 * With `exact`, the exact trees of both sides (see the exact-bytes note), the move is exact wherever they have a path:
 * when they differ from Git's form or Git converts a path it writes, every file it writes or removes goes through
 * `writeConvertedAsync`, compared and written with conversions off where the exact tree has it, and with Git's
 * conversions only where a side has Git's form alone. A path whose bytes on disk are already the result's stays.
 */
export function* moveFilesSteps(top: string, move: Move, operationId?: string, keep?: RestoreKeep): Steps<MovedFiles> {
  const { from, to, converted, exact, inTheWay } = move
  if (!move.changes.size && !exact) return {}
  const files = yield* privateFiles(top)
  const preserved = inTheWay.length ? yield* preserveFiles(top, inTheWay, files.directory, operationId) : undefined
  const temporary = join(files.directory, `restore-${randomUUID()}.index`)
  const env = { GIT_INDEX_FILE: temporary }
  let written: { exact?: ExactBytesKept; leftAsIs: LeftAsIs[] } = { leftAsIs: [] }
  try {
    // The persistent index was refreshed by the snapshot, so its stat data lets Git see that the files still match.
    if (yield* disk.exists(files.index)) yield* disk.copyFile(files.index, temporary)
    if (!(yield* disk.exists(temporary)) || (yield* gitStep(top, ['write-tree'], env)) !== from) yield* gitStep(top, ['read-tree', from], env)
    // A file saved since with the same bytes (format on save, `touch`) only has new stat data: refreshed, it reads as
    // unchanged, so Git refuses only a file whose bytes changed.
    yield* tryGitStep(top, ['update-index', '-q', '--refresh'], env, LISTING)
    if (!converted.length && !exact) yield* gitStep(top, ['read-tree', '-m', '-u', from, to], env)
    else written = yield* asyncOnly(() => writeConvertedAsync({ top, move, env, keep, operationId, directory: files.directory, ...(preserved ? { preserved } : {}) }))
  } finally {
    yield* disk.remove(temporary)
  }
  return { ...(preserved ? { preserved } : {}), ...(written.exact ? { exact: written.exact } : {}), ...(written.leftAsIs.length ? { leftAsIs: written.leftAsIs } : {}) }
}


/** Rewrites the files that differ between two trees (see `moveFilesSteps`), without blocking the daemon. */
export function moveFilesAsync(top: string, from: string, to: string, operationId?: string, keep?: RestoreKeep, exact?: ExactMove): Promise<MovedFiles> {
  return runAsync((function* () { return yield* moveFilesSteps(top, yield* planMoveSteps(top, from, to, exact), operationId, keep) })())
}

/**
 * Writes snapshot `snapshot`'s files over a fresh checkout whose files are Git's form of `from` (a worktree started,
 * restored or rebuilt), exactly when the snapshot records exact bytes: the files now are read once for their own exact
 * tree, so only what differs is written (see `moveFilesSteps`). Otherwise as `moveFilesAsync`.
 */
export async function moveFilesToSnapshotAsync(top: string, from: string, snapshot: string, keep?: RestoreKeep): Promise<MovedFiles> {
  const to = await treeOfAsync(top, snapshot)
  const exactTo = await exactTreeOfAsync(top, snapshot)
  let exact: ExactMove | undefined
  // The new worktree has no private index yet, and its files are the checkout's: the snapshot's own tree says what converts.
  const converts = async (): Promise<boolean> => {
    const paths = (await gitAsync(top, ['ls-tree', '-r', '-z', '--full-tree', to], undefined, undefined, LISTING)).split('\0').filter((line) => /^100(?:644|755) /.test(line)).map((line) => line.slice(line.indexOf('\t') + 1))
    return (await runAsync(conversionSteps(top, await runAsync(privateFiles(top)), paths, to))).converts
  }
  if (exactTo && (exactTo !== to || await converts())) {
    const now = await worktreeTreesAsync(top)
    if (now.tree === from && now.exactTree) exact = { from: now.exactTree, to: exactTo }
  }
  return moveFilesAsync(top, from, to, undefined, keep, exact)
}

/** The attributes under which Git writes a file with bytes other than its blob's; `crlf` is `text`'s old name. */
const CONVERTING_ATTRIBUTES = ['text', 'crlf', 'eol', 'filter', 'ident', 'working-tree-encoding'] as const

/**
 * The paths among `files` that Git converts when it writes them: every one when `core.autocrlf` is on (`true` or
 * `input`, as Git reads it in the end) or the move changes a `.gitattributes`, otherwise those `check-attr` finds a
 * converting attribute on. `core.eol` alone converts nothing: it applies to files with a `text` attribute, which
 * `check-attr` finds. In a repository that converts nothing this is two quick reads, and no file is opened.
 */
function* convertedPaths(top: string, touched: string[], files: string[]): Steps<string[]> {
  if (!files.length) return []
  const autocrlf = yield* tryGitStep(top, ['config', '--get', 'core.autocrlf'])
  // A bare `autocrlf` key reads as true.
  if (autocrlf.ok && !/^(false|no|off|0)$/i.test(autocrlf.stdout.trim())) return files
  if (touched.some((path) => path === '.gitattributes' || path.endsWith('/.gitattributes'))) return files
  const converting = new Set((yield* convertingAttributes(top, files)).map(([path]) => path))
  return files.filter((path) => converting.has(path))
}

/**
 * The paths among `files` that Git converts when it writes them (see `convertedPaths`), without blocking the daemon: for
 * a caller that removes files it takes as held by their blob, such as worktree cleanup. Only those need their raw bytes
 * compared with Git's form of the blob (`heldBytes.ts`); every other file's raw bytes are its blob's.
 */
export function convertedPathsAsync(top: string, files: string[]): Promise<string[]> {
  return runAsync(convertedPaths(top, [], files))
}

/** A step that runs only without blocking the daemon, as every restore does. */
function asyncOnly<T>(run: () => Promise<T>): Steps<T> {
  return step(() => { throw new Error('This part of a restore runs only without blocking the daemon.') }, run)
}

/** The digest of each of `paths` as it is on disk; one that is not there has none, and one that cannot be read throws. */
async function diskDigestsAsync(top: string, paths: readonly string[]): Promise<Map<string, string>> {
  const digests = new Map<string, string>()
  for (const path of paths) {
    try { digests.set(path, (await readFrozenEntryAsync(top, path)).entry.digest) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`${path} could not be read. Nothing was changed.`, { cause: error })
    }
  }
  return digests
}

/** How many times a restore reads and keeps files that keep changing while it does, before it stops. */
const KEEP_ROUNDS = 3
const CHANGED_WHILE_WRITING = 'changed while the restore was writing it'

interface ConvertedWrite {
  top: string; move: Move
  /** The temporary index, holding `move.from` and just refreshed. */
  env: NodeJS.ProcessEnv
  keep?: RestoreKeep
  operationId?: string
  directory: string
  /** What this restore kept first of the files in its way (`preserveFiles`). */
  preserved?: PreservedFiles
}

const namedPaths = (paths: readonly string[]): string => paths.slice(0, 5).join(', ') + (paths.length > 5 ? ` and ${paths.length - 5} more` : '')

/**
 * The move, for a repository where Git converts some of the paths it writes. Mousse removes only bytes it has proven are
 * held, and Git only creates, with the same steps a Discard takes (`provenDiscard.ts`):
 * 1. Nothing is written yet. A converted file whose normal form changed since the snapshot refuses the restore, as Git
 *    would. Each converted file on disk is read once and compared with Git's form of it (`heldBytes.ts`); one that
 *    differs is kept by `keep`'s owner (`keepCopy`), and the copy must hold the bytes that were read. A file that changes
 *    meanwhile is read again, up to `KEEP_ROUNDS` times; then the restore is refused, naming it, with nothing written.
 * 2. Git moves every other path (`read-tree -m -u` to a target that leaves the converted paths, and target paths in
 *    their way, as they are), refusing a changed file as before.
 * 3. Mousse removes each converted file, and a folder that becomes a file with the files this restore kept from it, each
 *    entry proven right before its unlink (`removeProvenAsync`). One that changed since is read and kept again (still
 *    bounded); one that keeps changing is left as it is and named. Folders the result still has stay.
 * 4. Git writes the new versions only where nothing is (`createOnlyAsync`, `checkout-index` without `--force`). Every
 *    path it did not write is left as it is and named, with why.
 * A crash between 3 and 4 leaves paths both trees have empty, which recovery reads as a partial restore for a person.
 */
async function writeConvertedAsync(write: ConvertedWrite): Promise<{ exact?: ExactBytesKept; leftAsIs: LeftAsIs[] }> {
  const { top, env, move: { from, to, changes, converted, exact } } = write
  const action = write.keep?.action ?? 'The restore'
  const blobs = new Map(converted.map((path) => [path, changes.get(path)!.fromBlob]))
  // Files whose blob is their exact bytes are compared with it as it is, never converted.
  const raw = new Set(converted.filter((path) => changes.get(path)!.fromRaw))
  // As Git refuses a file whose normal form changed since the snapshot: the merge was worked out from that snapshot.
  const listed = new Set(nul(await gitAsync(top, ['diff-files', '--name-only', '-z'], env, undefined, LISTING)))
  const stale: string[] = []
  for (const path of converted) if (listed.has(path) && await lstat(join(top, path)).then(() => true, () => false)) stale.push(path)
  if (stale.length) throw new Error(`${action} stopped because ${namedPaths(stale)} changed after the files were read. Nothing was changed; try again.`)

  const keptAt = new Map<string, string>()
  let windowMs: number | undefined
  /** Reads `paths`, keeps what is not held, and returns the proofs whose bytes are held or kept, and the paths that changed. */
  const readAndKeep = async (paths: readonly string[]): Promise<{ proofs: FrozenEntryProof[]; changed: string[] }> => {
    const { read, changed } = await readConvertedAsync(top, blobs, paths, raw)
    const unheld = read.filter((entry) => !entry.held)
    let copy: { ref: string; digests?: ReadonlyMap<string, string> } | undefined
    if (unheld.length && write.keep) {
      const kept = await keepCopy({ owner: write.keep.owner, top, operationType: 'restore-keep', action: write.keep.action, paths: unheld.map((entry) => entry.path) })
      copy = { ref: kept.ref, digests: kept.digests }
      windowMs = kept.windowMs
    } else if (unheld.length) {
      copy = await runAsync(preserveFiles(top, unheld.map((entry) => entry.path), write.directory, write.operationId))
    }
    const proofs: FrozenEntryProof[] = []
    for (const entry of read) {
      // The copy reads each file again: it must hold the very bytes compared, or the file changed in between.
      if (!entry.held && copy?.digests && copy.digests.get(entry.path) !== entry.proof.entry.digest) { changed.push(entry.path); continue }
      if (!entry.held) keptAt.set(entry.path, copy!.ref)
      proofs.push(entry.proof)
    }
    return { proofs, changed }
  }

  // 1. Read, compare and keep, with nothing written yet.
  const proven = new Map<string, FrozenEntryProof>()
  for (let round = 1, pending: readonly string[] = converted; ; round++) {
    const { proofs, changed } = await readAndKeep(pending)
    for (const proof of proofs) proven.set(proof.entry.path, proof)
    if (!changed.length) break
    if (round >= KEEP_ROUNDS) {
      const one = changed.length === 1
      throw new Error(`${action} stopped because ${namedPaths(changed)} kept changing while ${one ? 'its' : 'their'} copy was being kept. Nothing was changed; try again once ${one ? 'it has' : 'they have'} stopped changing.`)
    }
    pending = changed
  }

  // 2. Git moves everything else. The converted paths keep `from`'s entry in its target, and target paths in their way
  // are left for step 4: inside one, a file where one has a folder, or (on a disk that folds case) another spelling of
  // one, which Git would write over it.
  const ignoreCase = (await tryGitAsync(top, ['config', '--bool', 'core.ignorecase'])).stdout === 'true'
  const fold = (path: string): string => (ignoreCase ? path.toLowerCase() : path)
  const ancestors = (path: string): string[] => path.split('/').slice(0, -1).map((_, depth, parts) => parts.slice(0, depth + 1).join('/'))
  const exactly = new Set(converted)
  const rawNew = exact?.rawNew ?? []
  const mine = new Set(converted.map(fold))
  const aboveMine = new Set(converted.flatMap(ancestors).map(fold))
  const inTheirWay = [...changes.entries()].filter(([path, change]) => change.toMode !== '000000' && !exactly.has(path)
    && (mine.has(fold(path)) || aboveMine.has(fold(path)) || ancestors(path).some((above) => mine.has(fold(above))))).map(([path]) => path)
  // Folders the result still has: one emptied on the way is never removed, so it keeps its identity.
  const kept = new Set([...changes.entries()].filter(([, change]) => change.toMode !== '000000').flatMap(([path]) => ancestors(path)).map(fold))
  const target = join(write.directory, `restore-target-${randomUUID()}.index`)
  try {
    await gitAsync(top, ['read-tree', to], { GIT_INDEX_FILE: target })
    const none = (path: string): string => `0 ${'0'.repeat(from.length)}\t${path}`
    // Git's step works on Git's form: in an exact move a path keeps `from`'s own entry there.
    const ofFrom = (path: string): string => {
      if (!exact) { const change = changes.get(path)!; return `${change.fromMode} ${change.fromBlob}\t${path}` }
      const entry = exact.stay.has(path) ? exact.stay.get(path) : changes.get(path)?.normalFrom
      return entry ? `${entry}\t${path}` : none(path)
    }
    // Paths written exactly where `from` has no file are left for step 4, as paths in the way are.
    const lines = [...new Set([...inTheirWay, ...rawNew])].map(none).concat([...converted, ...(exact?.stay.keys() ?? [])].map(ofFrom))
    await gitAsync(top, ['update-index', '-z', '--index-info'], { GIT_INDEX_FILE: target }, lines.join('\0') + '\0')
    const around = await gitAsync(top, ['write-tree'], { GIT_INDEX_FILE: target })
    await gitAsync(top, ['read-tree', '-m', '-u', from, around], env)
  } finally {
    await rm(target, { force: true })
  }

  // 3. Mousse removes what it has proven (`removeProvenAsync`), each entry right after its last check. A target file
  // whose place holds a folder goes with that folder, whose other files must be the ones this restore kept first.
  const digests = new Map([...proven.values()].map((proof) => [proof.entry.path, proof.entry.digest]))
  const folderTargets = inTheirWay.filter((path) => aboveMine.has(fold(path)))
  if (write.preserved) for (const path of write.preserved.paths.filter((path) => folderTargets.some((folder) => path.startsWith(`${folder}/`)))) digests.set(path, await keptDigest(top, write.preserved.ref, path))
  const run = ownGitRunner(top)
  const skipped = new Map<string, string>()
  let pending = converted.slice()
  let targets = folderTargets
  for (let round = 1; ; round++) {
    const restore = [...pending.filter((path) => changes.get(path)!.toMode !== '000000'), ...targets]
    const remove = pending.filter((path) => changes.get(path)!.toMode === '000000')
    const { left } = await removeProvenAsync({ top, restore, remove, digests, keepFolder: (rel) => kept.has(fold(rel)) })
    const changed = [...new Set(left.map((entry) => entry.path))]
    // A folder whose other files changed since they were kept stays as it is.
    for (const path of changed.filter((path) => !exactly.has(path))) skipped.set(path, CHANGED_WHILE_WRITING)
    pending = changed.filter((path) => exactly.has(path))
    targets = []
    if (!pending.length) break
    if (round >= KEEP_ROUNDS) { for (const path of pending) skipped.set(path, CHANGED_WHILE_WRITING); break }
    // Files Git has already written are not taken back: one that cannot be kept now is left as it is.
    const again = await readAndKeep(pending).catch(() => undefined)
    if (!again) { for (const path of pending) skipped.set(path, CHANGED_WHILE_WRITING); break }
    for (const proof of again.proofs) digests.set(proof.entry.path, proof.entry.digest)
  }

  // 4. Git writes the new versions only where nothing is (`createOnlyAsync`), and every path it did not write is named.
  // Skipped paths, and every folder above one: a path is blocked when it is one, lies under one, or holds one.
  const skippedAbove = new Set([...skipped.keys()].flatMap(ancestors))
  const blocked = (path: string): boolean => skipped.has(path) || skippedAbove.has(path) || ancestors(path).some((above) => skipped.has(above))
  const toCreate = [...new Set([...converted.filter((path) => changes.get(path)!.toMode !== '000000'), ...inTheirWay, ...rawNew])].filter((path) => !blocked(path))
  // In an exact move, a path the result's exact tree has is written as those bytes, with every conversion off; the rest
  // in Git's form, converted as a checkout would (never an exact blob: converting it again would change it).
  const rawCreate = exact ? toCreate.filter((path) => changes.get(path)?.toRaw) : []
  const normalCreate = exact ? toCreate.filter((path) => !changes.get(path)?.toRaw) : toCreate
  const results = [await createOnlyAsync(top, run, normalCreate, to), ...(exact && rawCreate.length ? [await createOnlyAsync(top, exactRunner(top, await runAsync(emptyTreeSteps(top))), rawCreate, exact.to)] : [])]
  for (const [path, why] of results.flatMap((result) => [...result.notWritten])) skipped.set(path, why.reason === 'failed' ? `Git could not write it${why.detail ? `: ${why.detail}` : ''}` : CHANGED_WHILE_WRITING)
  const leftAsIs = await Promise.all([...skipped].sort(([a], [b]) => a.localeCompare(b)).map(async ([path, reason]): Promise<LeftAsIs> => {
    // Read above, so it was there: gone now, step 3 removed it, and a kept copy or `from` holds what was read.
    if (!proven.has(path) || await lstat(join(top, path)).then(() => true, () => false)) return { path, reason }
    const { fromRaw, fromMode } = changes.get(path)!
    const ref = keptAt.get(path)
    return { path, reason, removed: `in ${top}: ${restoreFileCommand(ref ?? (fromRaw ? exact!.from : from), path, { kind: restoreKindOf(fromMode), normalized: !ref && !fromRaw })}` }
  }))
  const files = [...keptAt].map(([path, ref]) => {
    const kind = restoreKindOf(changes.get(path)?.fromMode)
    return { path, ref, ...(kind !== 'file' ? { kind } : {}) }
  }).sort((a, b) => a.path.localeCompare(b.path))
  return { ...(files.length ? { exact: { files, top, ...(windowMs !== undefined ? { windowMs } : {}) } } : {}), leftAsIs }
}


/**
 * How far a move of the files from one tree to another got, read path by path from the disk (bytes and mode), for the
 * paths the two trees hold differently: still as in `from` (`unmoved`), as in `to` (`moved`), or neither (`other`,
 * changed by someone since). Ignored files count, since the disk is read directly; files the move never touches do
 * not. A nested repository recorded by its commit is left out. `emptied`: paths in `other` that both trees hold and the
 * disk does not, as a restore leaves a file it removed before Git wrote its new version (`writeConvertedAsync`).
 */
export interface MoveProgress { moved: string[]; unmoved: string[]; other: string[]; emptied?: string[] }

/**
 * Whether a move that stopped landed: every path exactly as planned (`applied`), none of them (`not-applied`), or some
 * only, or some moved and others changed since (`partial`), which is for a person: recording those as moved would make
 * an edit made since part of the result, and a later Redo or switch would write over it.
 */
export function moveOutcome(progress: MoveProgress): 'applied' | 'not-applied' | 'partial' {
  // A path both sides hold, now empty: the restore had started to write. It is never taken as not done.
  if (progress.emptied?.length) return 'partial'
  if (!progress.moved.length) return progress.unmoved.length || progress.other.length ? 'not-applied' : 'applied'
  return progress.unmoved.length || progress.other.length ? 'partial' : 'applied'
}

export function* moveProgressSteps(cwd: string, from: string, to: string, exact?: ExactMove): Steps<MoveProgress> {
  const top = yield* topOf(cwd)
  const progress: MoveProgress = { moved: [], unmoved: [], other: [], emptied: [] }
  const listed = (top: string, a: string, b: string) => gitStep(top, ['diff-tree', '-r', '-z', '--no-renames', '--name-only', a, b], undefined, undefined, LISTING)
  const paths = [...new Set([...nul(yield* listed(top, from, to)), ...(exact ? nul(yield* listed(top, exact.from, exact.to)) : [])])]
  if (!paths.length) return progress
  /** Each path of `tree`, and of `exactTree` where it has the path (`raw`: compared with the bytes on disk as they are). */
  const entries = function* (tree: string, exactTree?: string): Steps<Map<string, { mode: string; sha: string; raw?: boolean }>> {
    const map = new Map<string, { mode: string; sha: string; raw?: boolean }>()
    for (const [source, raw] of [[tree, false], ...(exactTree ? [[exactTree, true] as const] : [])] as Array<readonly [string, boolean]>) {
      for (const [path, entry] of yield* entriesAt(top, source, paths)) {
        const [mode, sha] = entry.split(' ')
        map.set(path, { mode: mode!, sha: sha!, ...(raw ? { raw } : {}) })
      }
    }
    return map
  }
  const before = yield* entries(from, exact?.from)
  const after = yield* entries(to, exact?.to)
  // What is on disk at each path: a file's blob as `git add` would store it (filters applied) and, where a side has its
  // exact bytes, as they are (`raw`); a link's target; or nothing.
  const found = new Map<string, { mode: string; sha: string; raw?: string }>()
  const files: string[] = []
  const rawFiles: string[] = []
  const exactly = (path: string): boolean => Boolean(before.get(path)?.raw || after.get(path)?.raw)
  for (const path of paths) {
    if (before.get(path)?.mode === '160000' || after.get(path)?.mode === '160000') continue
    let stat: Stats
    try { stat = yield* disk.lstat(join(top, path)) } catch { continue }
    if (stat.isSymbolicLink()) {
      const sha = yield* gitStep(top, ['hash-object', '--stdin'], undefined, yield* disk.readlink(join(top, path)))
      found.set(path, { mode: '120000', sha, raw: sha })
    } else if (stat.isFile()) {
      found.set(path, { mode: stat.mode & 0o111 ? '100755' : '100644', sha: '' })
      if (path.includes('\n')) {
        found.get(path)!.sha = yield* gitStep(top, ['hash-object', '--', path])
        if (exactly(path)) found.get(path)!.raw = yield* gitStep(top, ['hash-object', '--no-filters', '--', path])
      } else {
        files.push(path)
        if (exactly(path)) rawFiles.push(path)
      }
    }
  }
  if (files.length) {
    const shas = (yield* gitStep(top, ['hash-object', '--stdin-paths'], undefined, files.join('\n') + '\n')).split(/\r?\n/)
    files.forEach((path, index) => { found.get(path)!.sha = shas[index] ?? '' })
  }
  if (rawFiles.length) {
    const shas = (yield* gitStep(top, ['hash-object', '--no-filters', '--stdin-paths'], undefined, rawFiles.join('\n') + '\n')).split(/\r?\n/)
    rawFiles.forEach((path, index) => { found.get(path)!.raw = shas[index] ?? '' })
  }
  // A disk that keeps no executable bit (Windows, FAT, exFAT, some network drives: Git sets `core.fileMode` false there)
  // reads every file as executable or none, so only the bytes are compared there.
  const fileMode = process.platform !== 'win32' && (yield* tryGitStep(top, ['config', '--bool', 'core.fileMode'])).stdout.trim() !== 'false'
  const same = (a?: { mode: string; sha: string; raw?: string }, b?: { mode: string; sha: string; raw?: boolean }): boolean =>
    !a || !b ? a === b : (b.raw ? a.raw : a.sha) === b.sha && (!fileMode || a.mode === b.mode)
  for (const path of paths) {
    if (before.get(path)?.mode === '160000' || after.get(path)?.mode === '160000') continue
    const now = found.get(path)
    if (same(now, before.get(path))) progress.unmoved.push(path)
    else if (same(now, after.get(path))) progress.moved.push(path)
    else {
      progress.other.push(path)
      if (!now && before.has(path) && after.has(path)) progress.emptied!.push(path)
    }
  }
  return progress
}

/** How far a move got (see `moveProgressSteps`), without blocking the daemon. */
export function moveProgressAsync(cwd: string, from: string, to: string, exact?: ExactMove): Promise<MoveProgress> {
  return runAsync(moveProgressSteps(cwd, from, to, exact))
}

/**
 * The exact trees an interrupted restore went between, from its intent: the files before it (the snapshot `ours`) and
 * the exact tree it planned. Undefined when it planned none, or `ours` has none.
 */
export async function plannedExactAsync(cwd: string, ours: string, plannedExactTree: string | undefined): Promise<ExactMove | undefined> {
  if (!plannedExactTree) return undefined
  const from = await exactTreeOfAsync(cwd, ours)
  return from ? { from, to: plannedExactTree } : undefined
}

/** Recover a restore from its receipt or planned file state, without replaying any writes. */
export async function recoverRestoreSnapshot(
  cwd: string,
  plan: { ours: string; expectedTree: string; expectedExactTree?: string },
  snapshot: SnapshotInput,
  receipt?: { beforeSha: string; afterSha: string }
): Promise<{ startSha: string; end: Snapshot } | undefined> {
  if (receipt) return { startSha: receipt.beforeSha, end: await recordedSnapshotAsync(cwd, receipt.afterSha) }
  const { ours, expectedTree, expectedExactTree } = plan
  const exact = await plannedExactAsync(cwd, ours, expectedExactTree)
  const outcome = moveOutcome(await moveProgressAsync(cwd, await treeOfAsync(cwd, ours), expectedTree, exact))
  if (outcome === 'not-applied') return undefined
  if (outcome === 'partial')
    throw new Error('Recovery found files that match neither the state before nor the state after the restore. Resolve the differences by hand.')
  // Recover the planned snapshot even if the workspace now has unrelated edits.
  const end = await runAsync(plannedSnapshotSteps(cwd, ours, expectedTree, snapshot, exact?.to))
  return { startSha: ours, end }
}
