import { randomBytes } from 'node:crypto'
import { constants, watch, type FSWatcher } from 'node:fs'
import { copyFile, link, lstat, mkdir, readdir, readFile, readlink, rename, rm, rmdir, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { uptime } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { atomicWriteJsonAsync } from '../data/AtomicFs'
import { trackFileWatcher } from '../diagnostics/liveCounts'
import { inBackgroundGitLane } from '../git/gitSpawn'
import { gitCancellationScope } from '../git/runGitProcess'
import { repositoryKeyOf } from '../git/RepositoryIdentity'
import { readProcessEntries, SPAWN_ANCHOR_SLACK_MS } from '../git/stoppedGitTree'
import { measureTree, skipKey } from '../lifecycle/diskMeasure'
import { renameFolderAsync } from '../lifecycle/renameFolder'
import { canonicalPathAsync } from '../lifecycle/canonicalPath'
import { isProcessAlive, PROCESS_INSTANCE_ID } from '../queue/processLiveness'
import { onSeparateDisks, withCheckoutSlot } from './checkoutSlots'
import { changeSpareUses, checkoutBytes, inUse, readSpareUses, SPARE_LIMITS, spareDrive, sparesThatFit, type SpareUse } from './spareLimits'
import { checkoutConfig, checkoutInputsKey, checkoutLayoutKey, checkoutTrustKey, LONG_PATHS, populateWorktree, worktreeCheckoutPlan, worktreeGit, type WorktreeCheckoutPlan, type WorktreeGit } from './worktreeCheckout'
import { assertWorktreeFolderConnected, spareWorktreeBases, worktreeFolderFreeFor } from './worktreeLayout'

/**
 * One spare worktree per repository, so a new thread's worktree takes files that are already written.
 *
 * A spare is a folder in the repository's `spare` folder ({@link spareWorktreeBase}) that holds:
 * - `files/`: a commit's files, and a `.git` file that names the next folder;
 * - `git/`: a Git folder of its own (HEAD, index, settings) on the repository's objects. Git does not list it as a
 *   worktree and no branch names it, so Git may delete its commit's objects: the spare is then unusable;
 * - `spare.json` ({@link SpareRecord}): proof that Mousse made the folder, and what its files were written from.
 *
 * The folder's name says who may use it. `ready` is whole and checked, and the only name a thread looks for. Every other
 * name is `<step>-<process>-<instance>-<time>-<random>`: the process that works on it, so one rename both takes a spare
 * and says by whom. A start deletes the folders of processes that are gone ({@link clearInterruptedSpares}).
 *
 * A spare is made from a commit, used once, and never handed back: files go from it into a worktree and never the other
 * way, so deleting one never deletes a file someone wrote in a worktree. Whatever is wrong with one, the thread's
 * files are written as they always were ({@link populateWorktree}).
 *
 * How many there are, and how large, is limited (`SPARE_LIMITS`): a build looks for room first ({@link assertRoom}), and
 * {@link tidySpares} deletes the spares that are over a limit or that no new thread would take.
 */
const READY = 'ready'
const RECORD = 'spare.json'
/** What is left of a record when Mousse was killed while writing it (`atomicWriteJsonAsync`). */
const UNFINISHED_RECORD = /^spare\.json\.[a-f0-9-]{36}\.tmp$/
const OWNED_NAME = /^(?:build|refresh|claim|drop)-(\d{1,10})-([a-f0-9]{8})-([a-z0-9]{1,12})-[a-f0-9]{8}$/
const INSTANCE = PROCESS_INSTANCE_ID.slice(0, 8)
/** An index tied to its own folder (`untrackedCache`) or to a second file beside it (`splitIndex`) cannot move. */
const MOVABLE_INDEX = ['-c', 'core.splitIndex=false', '-c', 'core.untrackedCache=false']
/** Above this many changed files, and a quarter of all files, a spare can take longer than a checkout on a busy drive. */
const FEW_CHANGES = 1_000

/**
 * How long after a thread's files are written the next spare is built, and after the project moved it is refreshed. A
 * refresh gets `refreshEndMs` to end when another repository's thread needs the drive: most take less, and one that is
 * stopped costs a whole build.
 */
export const SPARE_TIMING = { afterThreadMs: 2_000, afterMoveMs: 5_000, refreshEndMs: 1_000 }
/** For tests: runs at each step of making or using a spare, with the folder it works on. */
export const spareProbe: { step?: (step: SpareStep, folder: string) => void | Promise<void> } = {}
export type SpareStep = 'build-made' | 'build-written' | 'refresh-taken' | 'refresh-written' | 'claim-taken' | 'claim-written' | 'claim-parts' | 'claim-moving' | 'claim-moved' | 'drop'

interface SpareRecord {
  schemaVersion: 1
  repositoryId: string
  /** Set once the files are written and checked; a record without it is of a spare still being built. */
  made?: {
    commit: string
    /** How many files the commit has here. */
    files: number
    /** The space they take (`checkoutBytes`). */
    bytes: number
    /** {@link checkoutInputsKey} the files were written with. */
    inputs: string
    layout: string
    trust: string
    at: number
  }
}
type Made = NonNullable<SpareRecord['made']>

export interface SpareRepository {
  /** Mousse's data folder. */
  home: string
  /** The repository's `spare` folder for the drive the worktree is on. */
  base: string
  repositoryId: string
  commonDir: string
  /** The project's own checkout, whose HEAD a spare is made from. */
  checkout: string
  /** The checkout whose settings say how files are written (`worktreeCheckoutPlan`). */
  top: string
}

interface Work {
  stop: AbortController
  /** It began to write, so a thread of this repository waits for it. */
  writing: boolean
  /** What it does in its drive's checkout slot now. Another thread's checkout there would wait for it. */
  holding?: 'build' | 'refresh'
  /** A thread waits for it. */
  awaited: boolean
  done: Promise<void>
}
interface RepositoryState {
  repository: SpareRepository
  prefix: readonly string[]
  work?: Work
  again?: boolean
  timer?: NodeJS.Timeout
  watcher?: FSWatcher
  /** Spares in a row that did not fit a thread's settings, and builds in a row that failed. See {@link givenUp}. */
  refused: number
  failed: number
  /** The last try gave no spare, so it keeps no place for one ({@link comingSpares}). */
  without?: boolean
  /** There was no place for it beside the spares of repositories used later. */
  gaveWay?: boolean
  /** The settings and trust those were counted with ({@link currentPlan}). */
  settings?: string
  /** The space the files of a commit take with some settings (`key`), so that it is not counted again. */
  size?: { key: string; bytes: number }
}

let enabled = false
/** The person turned spares off, so every one that is found is deleted. */
let unwanted = false
const states = new Map<string, RepositoryState>()
/** Threads whose files are being written now. No spare is built meanwhile: it would take the drive's checkout slot from them. */
let threadsWriting = 0
const drops = new Set<Promise<void>>()
/** Spares that could not be deleted, by folder, with their repository's id. The next clean-up tries again. */
const undeleted = new Map<string, string>()
/** Ends the wait of each delete that waits for a thread to start ({@link dropAfterStart}). */
const waitingDrops = new Set<() => void>()

/**
 * Starts or stops the work on spares in this process. A stop settles once the work has ended, and a spare that is ready
 * stays on the disk for the next start. What the person chose is {@link turnSpares}.
 */
export async function setSpareWorktrees(on: boolean): Promise<void> {
  enabled = on
  if (on) return
  const stopping = [...states.values()]
  states.clear()
  for (const state of stopping) {
    clearTimeout(state.timer)
    state.watcher?.close()
    state.work?.stop.abort(new DOMException('Spare worktrees stopped', 'AbortError'))
  }
  await Promise.allSettled(stopping.map((state) => state.work?.done))
  for (const start of waitingDrops) start()
  await tidying
  await Promise.allSettled([...drops])
}

/** Two in a row mean the next spare would come to nothing too. Counted again once the settings or the trust change. */
const givenUp = (state: RepositoryState): boolean => state.refused >= 2 || state.failed >= 2

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n')[0]!
const exists = (path: string): Promise<boolean> => lstat(path).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return false; throw error })
const isFolder = (path: string): Promise<boolean> => lstat(path).then((entry) => entry.isDirectory(), () => false)
const ownedName = (step: 'build' | 'refresh' | 'claim' | 'drop'): string => `${step}-${process.pid}-${INSTANCE}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`

/** What the folder's record says, when the folder is a spare Mousse made for this repository. */
async function readRecord(folder: string, repositoryId: string): Promise<SpareRecord | undefined> {
  try {
    if (!await isFolder(folder) || !(await lstat(join(folder, RECORD))).isFile()) return undefined
    const record = JSON.parse(await readFile(join(folder, RECORD), 'utf8')) as SpareRecord
    return record.schemaVersion === 1 && record.repositoryId === repositoryId ? record : undefined
  } catch { return undefined }
}

/** Renames `from` to a name of this process. Undefined when no spare of Mousse's is there. */
async function takeFolder({ base, repositoryId }: Pick<SpareRepository, 'base' | 'repositoryId'>, from: string, step: 'refresh' | 'claim' | 'drop'): Promise<string | undefined> {
  if (!await readRecord(join(base, from), repositoryId)) return undefined
  const folder = join(base, ownedName(step))
  try { await renameFolderAsync(join(base, from), folder) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  return folder
}

/** Deletes a folder that holds nothing, or only records that were never finished. Rejects, and deletes nothing, when it holds more. */
async function removeEmpty(folder: string): Promise<void> {
  const left = await readdir(folder)
  if (left.every((name) => UNFINISHED_RECORD.test(name))) for (const name of left) await unlink(join(folder, name))
  await rmdir(folder)
}

/**
 * Deletes a spare this process holds, in the background. Its record goes last, so a delete that is cut short leaves a
 * folder the next start still knows. Nothing else in the folder is deleted.
 */
function dropSpare(folder: string, repositoryId: string, after?: Promise<void>): void {
  const work = (async () => {
    await after
    if (!OWNED_NAME.test(basename(folder))) return
    // Without its record it is only deleted when it is empty.
    if (!await readRecord(folder, repositoryId)) { await removeEmpty(folder); return }
    await spareProbe.step?.('drop', folder)
    for (const part of ['files', 'git']) await rm(join(folder, part), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    await unlink(join(folder, RECORD))
    await removeEmpty(folder)
  })().then(() => { undeleted.delete(folder) }, (error: unknown) => {
    if (!undeleted.has(folder)) console.warn('[spare] a used spare worktree could not be deleted; the next clean-up tries again', { error: errorText(error) })
    undeleted.set(folder, repositoryId)
  })
  drops.add(work)
  void work.finally(() => { drops.delete(work) })
}

/** Deletes a spare that did not fit once the thread has started: deleting takes the drive's time from its checkout and first snapshot. */
function dropAfterStart(folder: string, repositoryId: string, after?: Promise<void>): void {
  const wait = new Promise<void>((resolve) => {
    const start = () => { clearTimeout(timer); waitingDrops.delete(start); resolve() }
    const timer = setTimeout(start, SPARE_TIMING.afterThreadMs)
    timer.unref()
    waitingDrops.add(start)
  })
  dropSpare(folder, repositoryId, wait.then(() => after))
}

/** Whether the process a folder is named for still runs. A process started after the folder was named only has its number. */
async function ownerRuns(name: RegExpExecArray): Promise<boolean> {
  const pid = Number(name[1])
  if (pid === process.pid) return name[2] === INSTANCE
  if (!isProcessAlive(pid)) return false
  const started = (await readProcessEntries())?.find((entry) => entry.pid === pid)?.startedMs
  return started === undefined || started <= parseInt(name[3]!, 36) + SPAWN_ANCHOR_SLACK_MS
}

/** Deletes what builds and threads that were cut short left in one `spare` folder. */
async function clearBase(base: string, repositoryId: string): Promise<number> {
  if (!await isFolder(base)) return 0
  let cleared = 0
  for (const entry of await readdir(base)) {
    const name = OWNED_NAME.exec(entry)
    if (!name || !await isFolder(join(base, entry)) || await ownerRuns(name)) continue
    if (await readRecord(join(base, entry), repositoryId)) {
      const folder = await takeFolder({ base, repositoryId }, entry, 'drop')
      if (!folder) continue
      dropSpare(folder, repositoryId)
      cleared++
    } else {
      // Cut short before it held anything. A folder with anything in it is not known to be Mousse's, and stays.
      await removeEmpty(join(base, entry)).then(() => { cleared++ }, () => undefined)
    }
  }
  return cleared
}

/** Deletes the folders interrupted builds and threads left, for every repository. A ready spare stays. Never throws. */
export async function clearInterruptedSpares(home: string): Promise<number> {
  let cleared = 0
  for (const { path, repositoryId } of await spareWorktreeBases(home).catch(() => [])) {
    try { cleared += await clearBase(path, repositoryId) } catch (error) { console.warn('[spare] interrupted spare worktrees could not be cleared', { error: errorText(error) }) }
  }
  await Promise.allSettled([...drops])
  return cleared
}

/**
 * Whether a spare's bytes can be trusted. The system may not have written them all before a crash of the computer, and
 * Git compares sizes and times only, so a spare made before the computer last started is not used.
 */
function madeThisBoot(made: Made): boolean {
  return made.at > Date.now() - uptime() * 1000 && made.at <= Date.now()
}

/** Throws unless the spare holds exactly its commit's files: nothing changed, untracked, ignored or left over. */
async function assertClean(files: string, prefix: readonly string[]): Promise<void> {
  const [status, extra] = await Promise.all([
    worktreeGit(files, [...prefix, 'status', '--porcelain', '-z', '--untracked-files=all', '--ignored=matching']),
    // Empty folders too, which `status` does not name.
    worktreeGit(files, [...prefix, 'ls-files', '-z', '--others', '--directory'])
  ])
  if (String(status) || String(extra)) throw new Error('The spare worktree has changed or extra files.')
}

/**
 * Whether a changed path, or a folder above it, has two spellings that a drive which ignores case or accent forms takes
 * for one name. Such a drive keeps the name that was written first, so a checkout can give the other one.
 */
export async function spelledTwice(before: readonly string[], changed: readonly string[]): Promise<boolean> {
  const spellings = new Map<string, string>()
  let read = 0
  for (const [paths, add] of [[changed, true], [before, false]] as const) {
    for (const path of paths) {
      // The list can have every file of a very large project.
      if (++read % 2_000 === 0) await yieldToEventLoop()
      for (let end = path.indexOf('/'); ; end = path.indexOf('/', end + 1)) {
        const name = end < 0 ? path : path.slice(0, end)
        const key = name.normalize('NFC').toLowerCase()
        const known = spellings.get(key)
        if (known !== undefined && known !== name) return true
        if (add) spellings.set(key, name)
        if (end < 0) break
      }
    }
  }
  return false
}

/** The commands `git lfs install` sets. Anything more, such as a pipe to another program, is a filter of its own. */
const GIT_LFS = /^git-lfs (?:smudge(?: --skip)? -- %f|filter-process(?: --skip)?)$/

/**
 * Whether a filter other than Git LFS writes one of the paths. What it writes can depend on the commit (a version or
 * date it fills in), also in files that did not change. One the person did not trust counts too; a checkout refuses to write through it.
 */
async function filterRuns(files: string, prefix: readonly string[], paths: readonly string[]): Promise<boolean> {
  const settings = await checkoutConfig(files, worktreeGit, ['config', '-z', '--get-regexp', '^(filter|lfs\\.extension)\\..*\\.(smudge|process)$'])
  const others = new Set<string>()
  for (const [, key, value] of settings.matchAll(/([^\n\0]+)\n([^\0]*)\0/g)) {
    const [, extension, name] = /^(?:filter|lfs\.(extension))\.(.*)\.[^.]+$/s.exec(key!) ?? []
    if (!value || !extension && name === 'lfs' && GIT_LFS.test(value)) continue
    others.add(extension ? 'lfs' : name!)
  }
  if (!others.size) return false
  const attributes = String(await worktreeGit(files, [...prefix, 'check-attr', '-z', '--stdin', 'filter'], `${paths.join('\0')}\0`)).split('\0')
  return attributes.some((value, index) => index % 3 === 2 && others.has(value))
}

/** Brings a spare this process holds from its commit to `commit`, and checks it. Throws when a checkout has to do it. */
async function bringTo(folder: string, made: Made, commit: string, plan: WorktreeCheckoutPlan, prefix: readonly string[]): Promise<void> {
  const files = join(folder, 'files')
  const head = join(folder, 'git', 'HEAD')
  if ((await readFile(head, 'utf8')).trim() !== made.commit) throw new Error('The spare worktree is not on its own commit.')
  if (made.commit !== commit) {
    const [before, changed] = (await Promise.all([
      worktreeGit(files, [...prefix, 'ls-files', '-z']),
      worktreeGit(files, [...prefix, 'diff-tree', '-r', '--no-renames', '--name-only', '-z', made.commit, commit])
    ])).map((paths) => String(paths).split('\0').filter(Boolean)) as [string[], string[]]
    // Files that did not change may need other line endings or filters then, and `read-tree` leaves them as they are.
    if (changed.some((path) => basename(path).toLowerCase() === '.gitattributes')) throw new Error('A .gitattributes file changed since the spare was made.')
    if (changed.length > Math.max(FEW_CHANGES, made.files / 4)) throw new Error('Too many files changed since the spare was made.')
    if (await spelledTwice(before, changed)) throw new Error('A changed file or its folder is also there in other upper or lower case letters.')
    if (await filterRuns(files, prefix, [...before, ...changed])) throw new Error('A filter other than Git LFS writes files here.')
    await worktreeGit(files, [...prefix, ...plan.settings, ...MOVABLE_INDEX, 'read-tree', '-m', '-u', made.commit, commit])
    await writeFile(head, `${commit}\n`)
  }
  await assertClean(files, prefix)
}

/** Everything a spare is compared with before it is used or refreshed. */
async function currentPlan(repository: SpareRepository): Promise<{ commit: string; plan: WorktreeCheckoutPlan; layout: string; trust: string; settings: string }> {
  const [commit, plan, trust, inputs] = await Promise.all([
    worktreeGit(repository.checkout, ['rev-parse', '--verify', 'HEAD^{commit}']),
    worktreeCheckoutPlan(repository.top, undefined, { matchPreparation: true }),
    checkoutTrustKey(repository.commonDir),
    checkoutInputsKey(repository.checkout, { anyWorktree: true }).catch(errorText)
  ])
  const layout = checkoutLayoutKey(plan)
  return { commit: String(commit).trim(), plan, layout, trust, settings: [layout, trust, inputs].join('\n') }
}

/** Gives the spare's Git folder the settings `git worktree add` copies from the project's checkout into a new worktree. */
async function copyWorktreeSettings(repository: SpareRepository, gitFolder: string): Promise<void> {
  const own = String(await worktreeGit(repository.checkout, ['rev-parse', '--path-format=absolute', '--git-path', 'config.worktree', '--git-path', 'info/sparse-checkout'])).trimEnd().split(/\r?\n/)
  const [settings, patterns] = await Promise.all(own.map((path) => readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error })))
  if (settings !== undefined) {
    // Git leaves these two out of the copy. They are rare here, so such a project gets no spare.
    if (/^\s*(?:\[core\]\s*)?(?:bare|worktree)\b/im.test(settings)) throw new Error('The project\'s checkout has a folder setting of its own.')
    await copyFile(own[0]!, join(gitFolder, 'config.worktree'))
  }
  const sparse = await worktreeGit(repository.checkout, ['config', '--bool', '--get', 'core.sparseCheckout']).then((value) => String(value).trim() === 'true', () => false)
  if (sparse && patterns !== undefined) {
    await mkdir(join(gitFolder, 'info'), { recursive: true })
    await copyFile(own[1]!, join(gitFolder, 'info', 'sparse-checkout'))
  }
}

/** Makes the folder the ready spare. False when another Mousse on the same home made one meanwhile; theirs stays. */
async function putReady(folder: string, base: string): Promise<boolean> {
  try {
    await renameFolderAsync(folder, join(base, READY))
    return true
  } catch (error) {
    if (await exists(join(base, READY))) return false
    throw error
  }
}

/** Runs what writes a spare in the slot of its drive. */
function holdingSlot<T>(path: string, work: Work, step: 'build' | 'refresh', write: () => Promise<T>): Promise<T> {
  return withCheckoutSlot(path, async () => {
    work.writing = true
    work.holding = step
    try { return await write() } finally { work.holding = undefined }
  }, work.stop.signal)
}

/** Builds the repository's spare at its project's HEAD. */
async function build(state: RepositoryState, work: Work, current: Awaited<ReturnType<typeof currentPlan>>, key: string): Promise<void> {
  const { repository, prefix } = state
  const { commit, plan, layout, trust } = current
  const folder = join(repository.base, ownedName('build'))
  const files = join(folder, 'files')
  const gitFolder = join(folder, 'git')
  await mkdir(folder)
  const record: SpareRecord = { schemaVersion: 1, repositoryId: repository.repositoryId }
  let done = false
  try {
    await atomicWriteJsonAsync(join(folder, RECORD), record)
    await mkdir(files)
    await mkdir(gitFolder)
    await writeFile(join(gitFolder, 'commondir'), `${repository.commonDir}\n`)
    await writeFile(join(gitFolder, 'HEAD'), `${commit}\n`)
    await copyWorktreeSettings(repository, gitFolder)
    await writeFile(join(files, '.git'), 'gitdir: ../git\n')
    await spareProbe.step?.('build-made', folder)
    const inputs = () => checkoutInputsKey(files, { anyWorktree: true })
    let before = ''
    if (plan.sparse) await worktreeGit(files, [...prefix, 'sparse-checkout', 'set', plan.sparse.cone ? '--cone' : '--no-cone', '--stdin'], plan.sparse.patterns)
    if (state.size?.key !== key) await assertSize(state, key, await checkoutBytes(files, commit))
    const { bytes } = state.size!
    await holdingSlot(files, work, 'build', async () => {
      before = await inputs()
      await assertRoom(state, bytes)
      work.stop.signal.throwIfAborted()
      await worktreeGit(files, [...prefix, ...plan.settings, ...MOVABLE_INDEX, 'checkout', 'HEAD'])
    })
    await spareProbe.step?.('build-written', folder)
    await assertClean(files, prefix)
    if (before !== await inputs()) throw new Error('Git\'s settings changed while the spare was built.')
    const count = String(await worktreeGit(files, [...prefix, 'ls-files', '-z'])).split('\0').length - 1
    // A filter can write more than Git knows of.
    const written = await measureTree(files, { mode: 'usage', filesOnly: true, budgetMs: 60_000, skip: new Set([skipKey(join(files, '.git'))]) })
    if (written.bytes > SPARE_LIMITS.spareBytes) {
      await assertSize(state, key, written.bytes).catch(() => undefined)
      throw new Error('A filter wrote more than fits a spare.')
    }
    record.made = { commit, files: count, bytes, inputs: before, layout, trust, at: Date.now() }
    await atomicWriteJsonAsync(join(folder, RECORD), record)
    work.stop.signal.throwIfAborted()
    done = await putReady(folder, repository.base)
  } finally {
    if (!done) dropSpare(folder, repository.repositoryId)
  }
}

/** The computer has no room for the spare. Nothing failed: it is tried again as if it never was. */
class NoRoom extends Error {}

const inGb = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`

/** Remembers how large the repository's files are, and throws when that is too much for a spare. */
async function assertSize(state: RepositoryState, key: string, bytes: number): Promise<void> {
  const { home, repositoryId } = state.repository
  state.size = { key, bytes }
  const tooLarge = bytes > SPARE_LIMITS.spareBytes
  await changeSpareUses(home, (uses) => {
    const use = uses[repositoryId]
    if (!use) return
    use.bytes = bytes
    if (tooLarge) use.tooLargeBytes = bytes
    else delete use.tooLargeBytes
  })
  if (tooLarge) throw new NoRoom(`The files take ${inGb(bytes)}, which is too large for a spare.`)
}

/**
 * The spares that are not ready now but will be, as while a thread takes one or it is built again. A repository whose last
 * try gave no spare is left out until one does: it must not keep the place of one that can have a spare.
 */
async function comingSpares(uses: Record<string, SpareUse>, device: string): Promise<Array<{ repositoryId: string; bytes: number; lastUsedAt: number }>> {
  const coming = []
  for (const { repository: { base, repositoryId }, without, size } of states.values()) {
    const use = uses[repositoryId]
    const bytes = size?.bytes ?? use?.bytes
    if (without || !use || !inUse(use) || resolve(use.base) !== resolve(base) || !bytes || bytes > SPARE_LIMITS.spareBytes) continue
    if (await spareDrive.device(base).catch(() => undefined) === device) coming.push({ repositoryId, bytes, lastUsedAt: use.lastUsedAt })
  }
  return coming
}

/** Throws unless a spare of this size leaves enough free. Spares of repositories used longer ago make way for it. */
async function assertRoom(state: RepositoryState, bytes: number): Promise<void> {
  const { home, base, repositoryId } = state.repository
  const free = await spareDrive.free(base)
  if (free - bytes < SPARE_LIMITS.leaveFreeBytes) throw new NoRoom(`Only ${inGb(free)} is free on the drive.`)
  const device = await spareDrive.device(base)
  const uses = await readSpareUses(home)
  const others = (await readySpares(home)).filter((spare) => spare.device === device && spare.repositoryId !== repositoryId)
  const coming = (await comingSpares(uses, device)).filter((spare) => ![repositoryId, ...others.map((other) => other.repositoryId)].includes(spare.repositoryId))
  const own = { bytes, lastUsedAt: uses[repositoryId]?.lastUsedAt ?? Date.now() }
  const fitting = (spares: Array<{ bytes: number; lastUsedAt: number }>) => sparesThatFit([own, ...spares])
  const kept = fitting(others)
  // One that is still coming would have this one deleted.
  state.gaveWay = !kept.has(own) || !fitting([...others, ...coming]).has(own)
  if (state.gaveWay) throw new NoRoom('Spares of repositories used later fill the drive\'s share.')
  for (const spare of others) if (!kept.has(spare)) await dropReady(spare)
}

/** Brings the ready spare to the project's HEAD. False when it was taken or thrown away instead, and none is ready. */
async function refresh(state: RepositoryState, work: Work, current: Awaited<ReturnType<typeof currentPlan>>, key: string): Promise<boolean> {
  const { repository, prefix } = state
  return holdingSlot(repository.base, work, 'refresh', async () => {
    const folder = await takeFolder(repository, READY, 'refresh')
    if (!folder) return false
    const scope = gitCancellationScope(work.stop.signal)
    let done = false
    try {
      await spareProbe.step?.('refresh-taken', folder)
      const record = await readRecord(folder, repository.repositoryId)
      if (!record?.made) return false
      const bytes = await checkoutBytes(join(folder, 'files'), current.commit)
      await assertSize(state, key, bytes)
      await scope.run(() => bringTo(folder, record.made!, current.commit, current.plan, prefix))
      await spareProbe.step?.('refresh-written', folder)
      await atomicWriteJsonAsync(join(folder, RECORD), { ...record, made: { ...record.made, commit: current.commit, bytes, at: Date.now() } })
      work.stop.signal.throwIfAborted()
      done = await putReady(folder, repository.base)
      return true
    } catch (error) {
      work.stop.signal.throwIfAborted()
      console.info('[spare] built again instead of refreshed', { reason: errorText(error) })
      return false
    } finally {
      if (!done) dropSpare(folder, repository.repositoryId, scope.survivorsGone())
      await scope.survivorsGone()
    }
  })
}

/** Makes sure the repository has a spare at its project's HEAD. False when it can have none now. */
async function prepare(state: RepositoryState, work: Work): Promise<boolean> {
  const { base, repositoryId, checkout } = state.repository
  await assertWorktreeFolderConnected(base)
  if (!await isFolder(dirname(base))) return false
  await mkdir(base).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error })
  if (!await isFolder(base)) return false
  await clearBase(base, repositoryId)
  const current = await currentPlan(state.repository)
  if (state.settings !== current.settings) Object.assign(state, { settings: current.settings, refused: 0, failed: 0 })
  if (givenUp(state)) return false
  const key = `${current.commit}\n${current.settings}`
  const ready = join(base, READY)
  if (await exists(ready)) {
    const made = (await readRecord(ready, repositoryId))?.made
    // Not Mousse's: it stays, and this repository gets no spare.
    if (!made) { console.warn('[spare] something else is in the place of the spare worktree', { checkout }); return false }
    if (madeThisBoot(made) && made.layout === current.layout && made.trust === current.trust) {
      if (made.commit === current.commit || await refresh(state, work, current, key)) return true
    } else {
      const old = await takeFolder(state.repository, READY, 'drop')
      if (old) dropSpare(old, repositoryId)
    }
  }
  work.stop.signal.throwIfAborted()
  work.writing = false
  try {
    if (state.size?.key === key) {
      await assertSize(state, key, state.size.bytes)
      await assertRoom(state, state.size.bytes)
    }
    await build(state, work, current, key)
    state.failed = 0
    return true
  } catch (error) {
    // One that made way for a thread, or for Mousse to stop, did not fail.
    if (!work.stop.signal.aborted && !(error instanceof NoRoom)) state.failed++
    throw error
  }
}

/** Prepares the repository's spare after `delay`, once no thread's files are being written. */
function schedule(state: RepositoryState, delay: number): void {
  clearTimeout(state.timer)
  state.timer = setTimeout(() => {
    state.timer = undefined
    // A thread that finishes schedules it again.
    if (!enabled || threadsWriting) return
    if (state.work) { state.again = true; return }
    const work: Work = { stop: new AbortController(), writing: false, awaited: false, done: Promise.resolve() }
    state.work = work
    const hadPlace = !state.without
    work.done = inBackgroundGitLane(() => prepare(state, work)).then((made) => { state.without = !made }, (error: unknown) => {
      if (error instanceof NoRoom) console.info('[spare] no spare worktree was made', { reason: error.message })
      else if (work.stop.signal.aborted) return
      else console.warn('[spare] no spare worktree was made', { error: errorText(error) })
      state.without = true
    }).finally(() => {
      state.work = undefined
      // Its place is free for one that gave way to it.
      if (hadPlace && state.without) for (const other of states.values()) if (other !== state && other.gaveWay) schedule(other, 0)
      if (work.writing) void tidySpares(state.repository.home)
      if (state.again && states.get(state.repository.base) === state) schedule(state, 0)
      state.again = false
    })
  }, delay)
  state.timer.unref()
}

/** The files in a Git folder that a commit, a pull or a switch writes. */
const HEAD_MOVES = /^(?:HEAD|ORIG_HEAD|index|packed-refs)$/

/** Follows the project's HEAD, without asking Git until something moved. */
function follow(state: RepositoryState): void {
  if (state.watcher) return
  try {
    const watcher = trackFileWatcher(watch(state.repository.commonDir, { persistent: false }, (_event, name) => {
      if (!state.timer && !givenUp(state) && (!name || HEAD_MOVES.test(String(name)))) schedule(state, SPARE_TIMING.afterMoveMs)
    }))
    watcher.on('error', () => { watcher.close(); if (state.watcher === watcher) state.watcher = undefined })
    state.watcher = watcher
  } catch { /* The spare is brought up to date when a thread takes it. */ }
}

/**
 * Takes the ready spare. A thread that comes while one is being written waits for that, since its own checkout would wait
 * for the same drive; one thread only, as there is one spare. Work that has not begun to write makes way instead.
 */
async function claim(state: RepositoryState, signal: AbortSignal | undefined): Promise<{ folder?: string; waitedMs: number }> {
  const before = state.work
  let folder = await takeFolder(state.repository, READY, 'claim')
  if (folder) return { folder, waitedMs: 0 }
  const work = state.work ?? before
  if (!work?.writing || work.awaited) return { waitedMs: 0 }
  work.awaited = true
  const startedAt = performance.now()
  await new Promise<void>((resolve) => {
    signal?.addEventListener('abort', () => resolve(), { once: true })
    void work.done.then(resolve)
  })
  if (signal?.aborted) work.awaited = false
  signal?.throwIfAborted()
  folder = await takeFolder(state.repository, READY, 'claim')
  return { folder, waitedMs: Math.round(performance.now() - startedAt) }
}

export interface WorktreeFilesInput {
  worktreePath: string
  plan: WorktreeCheckoutPlan
  prefix?: readonly string[]
  run?: WorktreeGit
  signal?: AbortSignal
  beforeCheckout?: () => Promise<void>
  beforeWorktreeFiles?: () => Promise<void>
  /** Leave out for a worktree that must not use a spare. */
  spare?: SpareRepository & {
    /** The commit the worktree was registered at. */
    commit: string
    /** The worktree's own Git folder. */
    adminDir: string
    /** Clears what a stopped checkout left, so the checkout can start again (`clearUnindexedCheckoutFiles`). */
    clearStopped: () => Promise<void>
  }
}

/**
 * Puts the spare's index in place, whole or not at all. The project can be on another drive than its worktrees, so it
 * is copied. Git tells a file changed right after the index was written by the index's own time, so that stays.
 */
async function moveIndex(from: string, to: string): Promise<void> {
  const copy = `${to}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await copyFile(from, copy)
    const { atime, mtime } = await stat(from)
    await utimes(copy, atime, mtime)
    await rename(copy, to)
  } catch (error) {
    await rm(copy, { force: true })
    throw error
  }
}

/** Files moved at once in one folder. */
const FILES_AT_ONCE = 16

/** Moves a file or link to a name nothing has, or copies a file that cannot move. What has the name already stays. */
async function placeFile(from: string, to: string, isLink: boolean): Promise<void> {
  const taken = (error: NodeJS.ErrnoException): void => { if (error.code !== 'EEXIST') throw error }
  if (isLink && process.platform === 'win32') {
    // A new link there needs the type of its target, which may not be in the worktree yet.
    if (!await exists(to)) await rename(from, to)
  } else if (isLink) await symlink(await readlink(from, 'buffer'), to).catch(taken)
  else {
    // A rename would replace a file that came meanwhile; a second name is refused then.
    const moved = await link(from, to).then(() => true, (error: NodeJS.ErrnoException) => error.code === 'EEXIST' ? undefined : false)
    if (moved) await unlink(from).catch(() => undefined)
    else if (moved === false) await copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE).catch(taken)
  }
}

/**
 * Moves a file, link or folder of the spare into the worktree, and never over anything that is there: a file someone wrote
 * meanwhile stays, as their change. A folder that cannot move whole moves in parts, as when a program has a file in it
 * open or someone made that folder too.
 */
async function place(from: string, to: string, signal: AbortSignal | undefined, top = true): Promise<void> {
  signal?.throwIfAborted()
  const entry = await lstat(from)
  if (!entry.isDirectory()) return placeFile(from, to, entry.isSymbolicLink())
  if (!await exists(to)) {
    // Only the first waits for a program to let go. The system refuses a folder in place of a file or of a filled folder.
    try { return await (top ? renameFolderAsync : rename)(from, to) } catch (error) {
      if (top) console.info('[spare] a folder moves in parts', { reason: errorText(error) })
    }
  }
  await mkdir(to).catch(async (error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST' || !await isFolder(to)) throw error })
  const entries = await readdir(from, { withFileTypes: true })
  const others = entries.filter((each) => !each.isDirectory())
  for (let at = 0; at < others.length; at += FILES_AT_ONCE) {
    // None may still write when this fails: a checkout starts next.
    const placed = await Promise.allSettled(others.slice(at, at + FILES_AT_ONCE).map(({ name }) => place(join(from, name), join(to, name), signal, false)))
    for (const each of placed) if (each.status === 'rejected') throw each.reason
  }
  if (top) await spareProbe.step?.('claim-parts', dirname(dirname(from)))
  for (const each of entries) if (each.isDirectory()) await place(join(from, each.name), join(to, each.name), signal, false)
}

/** Puts a claimed spare's files and index into the worktree. `placed` says whether files of the spare may be in it. */
async function useSpare(folder: string, input: WorktreeFilesInput & { spare: NonNullable<WorktreeFilesInput['spare']> }, placed: { files: boolean }): Promise<void> {
  const { worktreePath, plan, spare, signal } = input
  const prefix = input.prefix ?? []
  const run = input.run ?? worktreeGit
  await spareProbe.step?.('claim-taken', folder)
  const made = (await readRecord(folder, spare.repositoryId))?.made
  if (!made || !madeThisBoot(made)) throw new Error('The spare worktree was not made since the computer started.')
  const files = join(folder, 'files')
  await input.beforeCheckout?.()
  if (plan.sparse) await run(worktreePath, [...prefix, 'sparse-checkout', 'set', plan.sparse.cone ? '--cone' : '--no-cone', '--stdin'], plan.sparse.patterns)
  await input.beforeWorktreeFiles?.()
  const [wanted, own, trust] = await Promise.all([
    checkoutInputsKey(worktreePath, { anyWorktree: true }), checkoutInputsKey(files, { anyWorktree: true }), checkoutTrustKey(spare.commonDir)
  ])
  if (made.inputs !== wanted || made.inputs !== own || made.trust !== trust) throw new SpareRefused('Git\'s settings for the worktree differ from the spare\'s.')
  await bringTo(folder, made, spare.commit, plan, prefix)
  await spareProbe.step?.('claim-written', folder)
  signal?.throwIfAborted()
  const index = join(spare.adminDir, 'index')
  if ((await readdir(worktreePath)).some((name) => name !== '.git') || await exists(index)) throw new Error('The new worktree already has files.')
  const names = (await readdir(files)).filter((name) => name !== '.git')
  placed.files = true
  for (const name of names) {
    await place(join(files, name), join(worktreePath, name), signal)
    await spareProbe.step?.('claim-moving', folder)
  }
  // Last, as in a checkout: a start after a stop takes a worktree with an index for one that has all its files.
  await moveIndex(join(folder, 'git', 'index'), index)
  await spareProbe.step?.('claim-moved', folder)
  signal?.throwIfAborted()
  // Writes no file: it takes the files' new times into the index, as a checkout leaves it.
  await run(worktreePath, [...prefix, ...plan.settings, 'checkout', 'HEAD'])
}

const threadNeedsDrive = (work: Work): void => { work.stop.abort(new DOMException('A thread needs the drive', 'AbortError')) }

/**
 * Before a thread's checkout: stops the spares that are being written on its drive, which it would wait for. They are built
 * again after the thread. One that another thread waits for goes on, and so does one known to be on another drive.
 */
async function freeDrive(worktreePath: string): Promise<void> {
  await Promise.all([...states.values()].map(async ({ work, repository }) => {
    if (!work?.holding || await onSeparateDisks(repository.base, worktreePath)) return
    const stop = (): void => { if (work.holding && !work.awaited) threadNeedsDrive(work) }
    if (work.holding === 'refresh') setTimeout(stop, SPARE_TIMING.refreshEndMs).unref()
    else stop()
  }))
}

/** Remembers that the repository got a new worktree now. */
function noteUsed({ home, repositoryId, base, commonDir, checkout, top }: SpareRepository): void {
  changeSpareUses(home, (uses) => { uses[repositoryId] = { ...uses[repositoryId], base, commonDir, checkout, top, lastUsedAt: Date.now() } })
    .catch((error: unknown) => { console.warn('[spare] a repository\'s use could not be saved', { error: errorText(error) }) })
}

/** The spare does not fit this worktree's settings; one built the same way would not either. */
class SpareRefused extends Error {}

/**
 * Writes the files of a registered worktree: from the repository's spare when `spare` is given and one is there that fits,
 * and with a checkout otherwise. Spares make way for it. Only a stop (`signal`) or a failed checkout is an error. The next
 * spare is made afterwards.
 */
export async function writeWorktreeFiles(input: WorktreeFilesInput): Promise<{ from: 'spare' | 'checkout'; waitedMs: number }> {
  threadsWriting++
  // Spares that wait for their turn on a drive make way for this thread; one of them may be on its drive.
  for (const { work } of states.values()) if (work && !work.writing) threadNeedsDrive(work)
  const { spare } = input
  let state: RepositoryState | undefined
  let waitedMs = 0
  const placed = { files: false }
  let unused: (() => void) | undefined
  try {
    if (enabled && spare) {
      const { commit: _commit, adminDir: _adminDir, clearStopped: _clearStopped, ...repository } = spare
      state = states.get(spare.base) ?? { repository, prefix: input.prefix ?? [], refused: 0, failed: 0 }
      state.repository = repository
      state.without = false
      states.set(spare.base, state)
      noteUsed(repository)
      const claimed = await claim(state, input.signal).catch((error: unknown) => {
        input.signal?.throwIfAborted()
        console.warn('[spare] the spare worktree could not be taken', { error: errorText(error) })
        return { folder: undefined, waitedMs: 0 }
      })
      waitedMs = claimed.waitedMs
      const { folder } = claimed
      if (folder) {
        const scope = input.signal ? gitCancellationScope(input.signal) : undefined
        unused = () => dropAfterStart(folder, spare.repositoryId, scope?.survivorsGone())
        try {
          const use = () => useSpare(folder, { ...input, spare }, placed)
          await (scope ? scope.run(use) : use())
          state.refused = 0
          unused = undefined
          dropSpare(folder, spare.repositoryId)
          return { from: 'spare', waitedMs }
        } catch (error) {
          input.signal?.throwIfAborted()
          if (error instanceof SpareRefused) state.refused++
          console.info('[spare] the files are checked out instead', { reason: errorText(error) })
        }
      }
    }
    await freeDrive(input.worktreePath)
    await populateWorktree({
      ...input,
      beforeCheckout: async () => {
        await input.beforeCheckout?.()
        if (placed.files) await spare!.clearStopped()
      }
    })
    return { from: 'checkout', waitedMs }
  } finally {
    unused?.()
    threadsWriting--
    if (state && states.get(state.repository.base) === state) follow(state)
    if (enabled && !threadsWriting) for (const each of states.values()) schedule(each, SPARE_TIMING.afterThreadMs)
  }
}

interface ReadySpare { base: string; repositoryId: string; bytes: number; device: string; lastUsedAt: number; use?: SpareUse; current: boolean; folder?: string }

/** Every ready spare Mousse made, on the drives that are connected. */
async function readySpares(home: string): Promise<ReadySpare[]> {
  const [places, uses] = [await spareWorktreeBases(home), await readSpareUses(home)]
  const spares: ReadySpare[] = []
  for (const { path: base, repositoryId, current, folder } of places) {
    const made = (await readRecord(join(base, READY), repositoryId))?.made
    const device = made && await spareDrive.device(base).catch(() => undefined)
    if (!device) continue
    const use = uses[repositoryId]
    spares.push({ base, repositoryId, bytes: made.bytes, device, lastUsedAt: use?.lastUsedAt ?? made.at, use, current, folder })
  }
  return spares
}

/** Deletes a ready spare that has no place now. */
async function dropReady(spare: Pick<SpareRepository, 'base' | 'repositoryId'>): Promise<void> {
  Object.assign(states.get(spare.base) ?? {}, { without: true, gaveWay: true } satisfies Partial<RepositoryState>)
  const folder = await takeFolder(spare, READY, 'drop')
  if (folder) dropSpare(folder, spare.repositoryId)
}

/** Stops the work for one `spare` folder and no longer follows its project. */
async function closeState(base: string): Promise<void> {
  const state = states.get(base)
  if (!state) return
  states.delete(base)
  clearTimeout(state.timer)
  state.watcher?.close()
  state.work?.stop.abort(new DOMException('No spare is kept here', 'AbortError'))
  await state.work?.done
}

/** Deletes the ready spares, and settles once they are gone from the disk. No new one is made there before the next new thread. */
async function removeReady(spares: ReadonlyArray<Pick<SpareRepository, 'base' | 'repositoryId'>>): Promise<void> {
  await Promise.all(spares.map(({ base }) => closeState(base)))
  for (const spare of spares) await dropReady(spare)
  await Promise.allSettled([...drops])
  for (const { base } of spares) if (!states.has(base)) await rmdir(base).catch(() => undefined)
}

let tidying: Promise<unknown> = Promise.resolve()
/** Runs one clean-up of the spares after another. Never throws. */
function tidyInTurn(work: () => Promise<void>): Promise<void> {
  const done = tidying.then(work).catch((error: unknown) => { console.warn('[spare] spare worktrees could not be cleaned up', { error: errorText(error) }) })
  tidying = done
  return done
}

/**
 * Deletes the spares that no new thread would take (nothing new in the repository for a while, or new worktrees go to
 * another folder now) and those over a limit: every spare on a drive that is almost full, and the ones used longest ago
 * where they take too much together. Settles once they are gone from the disk.
 */
export function tidySpares(home: string): Promise<void> {
  return tidyInTurn(async () => {
    // A folder that is not there can be on a drive that is not connected.
    for (const [folder, repositoryId] of undeleted) if (await isFolder(folder)) dropSpare(folder, repositoryId)
    if (unwanted) { await removeReady(await readySpares(home)); return }
    // A thread notes its repository as used right when its state is made, so a state here has its note before the read below.
    const known = [...states]
    let uses: Record<string, SpareUse> = {}
    await changeSpareUses(home, (now) => { uses = structuredClone(now) })
    const wanted = (repositoryId: string, base: string): boolean => {
      const use = uses[repositoryId]
      return Boolean(use && inUse(use) && resolve(use.base) === resolve(base))
    }
    for (const [base, { repository }] of known) if (!wanted(repository.repositoryId, base)) await closeState(base)
    const unused: ReadySpare[] = []
    const drives = new Map<string, ReadySpare[]>()
    for (const spare of await readySpares(home)) {
      // Without a note (its file was lost) a spare goes by its own age.
      if (spare.current && (spare.use ? wanted(spare.repositoryId, spare.base) : inUse(spare))) drives.set(spare.device, [...drives.get(spare.device) ?? [], spare])
      else unused.push(spare)
    }
    await removeReady(unused)
    for (const spares of drives.values()) {
      const free = await spareDrive.free(spares[0]!.base).catch(() => Infinity)
      const kept = free < SPARE_LIMITS.lowFreeBytes ? new Set<ReadySpare>() : sparesThatFit(spares)
      for (const spare of spares) if (!kept.has(spare)) await dropReady(spare)
    }
    await Promise.allSettled([...drops])
    await changeSpareUses(home, (now) => { for (const [id, use] of Object.entries(now)) if (!inUse(use)) delete now[id] })
  })
}

/** Deletes the spares in a worktree folder the profile at `profileHome` no longer uses, unless another profile's new worktrees go there. */
export function removeSparesIn(home: string, folder: string, profileHome: string): Promise<void> {
  return tidyInTurn(async () => {
    if (!worktreeFolderFreeFor(folder, profileHome)) return
    await removeReady((await readySpares(home)).filter((spare) => spare.folder && resolve(spare.folder) === resolve(folder)))
  })
}

/** The repository `path` is in, by its id; undefined when Git does not find one. */
async function repositoryAt(path: string): Promise<string | undefined> {
  try {
    const common = String(await worktreeGit(path, ['rev-parse', '--git-common-dir'])).trim()
    return repositoryKeyOf(await canonicalPathAsync(resolve(path, common)))
  } catch { return undefined }
}

/** The project at `removed` is gone from Mousse: its repository's spare is deleted, unless one of the other `projects` is in it. */
export function removeProjectSpare(home: string, removed: string, projects: readonly string[]): Promise<void> {
  return tidyInTurn(async () => {
    const uses = await readSpareUses(home)
    // By its path too: the folder may be gone already.
    const id = await repositoryAt(removed) ?? Object.keys(uses).find((key) => [uses[key]!.checkout, uses[key]!.top].some((path) => resolve(path) === resolve(removed)))
    if (!id) return
    for (const project of projects) if (await repositoryAt(project) === id) return
    await forgetRepository(home, id)
  })
}

/** Deletes the repository's spare, and makes no other before its next new worktree. */
async function forgetRepository(home: string, id: string): Promise<void> {
  await removeReady((await spareWorktreeBases(home)).filter(({ repositoryId }) => repositoryId === id).map(({ path, repositoryId }) => ({ base: path, repositoryId })))
  await changeSpareUses(home, (now) => { delete now[id] })
}

/** Settings → Storage: Remove on a spare. Settles once it is gone from the disk. */
export function removeSpare(home: string, repositoryId: string): Promise<void> {
  return tidyInTurn(() => forgetRepository(home, repositoryId))
}

/** What Settings → Storage shows: the repositories that have a spare, one being written included, or are too large for one. */
export async function listSpares(home: string): Promise<Array<{ repositoryId: string; checkout?: string; bytes: number; tooLarge?: true }>> {
  const uses = await readSpareUses(home)
  const sizes = new Map([...states.values()].flatMap(({ repository, work, size }) => work?.writing && size ? [[repository.repositoryId, size.bytes] as const] : []))
  for (const { repositoryId, bytes, current } of await readySpares(home)) if (current || !sizes.has(repositoryId)) sizes.set(repositoryId, bytes)
  const tooLarge = Object.entries(uses).filter(([id, { tooLargeBytes }]) => tooLargeBytes && !sizes.has(id) && enabled)
  return [
    ...[...sizes].map(([repositoryId, bytes]) => ({ repositoryId, checkout: uses[repositoryId]?.checkout, bytes })),
    ...tooLarge.map(([repositoryId, { checkout, tooLargeBytes }]) => ({ repositoryId, checkout, bytes: tooLargeBytes!, tooLarge: true as const }))
  ]
}

/**
 * Settings → Storage: spares on or off for this computer. Off stops the work and settles once every spare is deleted; one
 * on a drive that is not connected goes when the drive is back. Returns how many folders that were cut short it deleted.
 */
export async function turnSpares(home: string, on: boolean): Promise<number> {
  unwanted = !on
  await setSpareWorktrees(on)
  return startSpares(home)
}

/**
 * After a start: deletes what was cut short and what is over a limit, and has a spare made again for each repository that
 * got a new worktree lately. Returns how many folders that were cut short it deleted.
 */
export async function startSpares(home: string): Promise<number> {
  const cleared = await clearInterruptedSpares(home)
  await tidySpares(home)
  if (!enabled) return cleared
  const uses = Object.entries(await readSpareUses(home))
  const found: RepositoryState[] = []
  for (const { path, repositoryId, current } of await spareWorktreeBases(home)) {
    const [, use] = uses.find(([id, { base }]) => id === repositoryId && resolve(base) === resolve(path)) ?? []
    if (!use || !current || !await isFolder(use.checkout) || !enabled || states.has(path)) continue
    const { commonDir, checkout, top } = use
    const state: RepositoryState = { repository: { home, base: path, repositoryId, commonDir, checkout, top }, prefix: LONG_PATHS, refused: 0, failed: 0 }
    states.set(path, state)
    found.push(state)
  }
  // Once all are known: each looks at the others for its place.
  for (const state of found) {
    if (states.get(state.repository.base) !== state) continue
    follow(state)
    schedule(state, SPARE_TIMING.afterThreadMs)
  }
  return cleared
}
