import { randomBytes } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { plainFsPromises } from '../data/plainFs'
import { mousseCommitEnvNow, operationInProgressAsync } from '../actions/git'
import { readConvertedAsync } from '../actions/heldBytes'
import { gitDirectoryEnvAsync, withDrivers } from '../git/gitEnv'
import { readOnlyGitAsync, runReadOnlyGitAsync } from '../git/readOnlyGit'
import { repoProgramEnv, withoutRepoProgramsAsync } from '../git/repoPrograms'
import { gitRunError, LISTING_MAX_BUFFER, runGitProcess } from '../git/runGitProcess'
import { acquireRepositoryLease, RepositoryLeaseBusyError, type RepositoryLeaseHandle } from '../git/RepositoryLease'
import { resolveRepositoryIdentityAsync } from '../git/RepositoryIdentity'
import { lifecycleGitAsync } from '../lifecycle/lifecycleGit'
import { renameFolderAsync } from '../lifecycle/renameFolder'
import { blobIdOf, deleteVerifiedAsync, mayDeleteInAsync, unregisterDeletedAsync, walkOwnedContentAsync, type ContentEntry, type LateWrites, type WalkOptions } from '../lifecycle/verifiedDelete'
import { MOUSSE_CONTROL_FILE_PATHS } from './controlFiles'
import { IGNORED_COPY_LIMITS, IGNORED_LISTING_ARGS, measureIgnoredAsync, parseIgnoredListing, sizeText } from './ignoredContent'
import { settledCommitAsync, syncFilesAsync, syncFolderAsync, syncObjectsAsync, syncRefAsync } from './saveOnDisk'
import { chosenFolderHolding, driveNotConnectedText, folderConnectedReadOnly, worktreeRegistrationOf } from './worktreeLayout'
import type { WorktreeList, WorktreeRecord, WorktreeSave } from './WorktreeList'

const { access, chmod, copyFile, lstat, mkdir, readFile, readlink, rename, rm, rmdir, symlink, unlink, writeFile } = plainFsPromises

/**
 * Save, then delete, and bring back: how an unused worktree leaves the disk without losing anything, and comes back on use.
 *
 * - **Save** ({@link saveWorktreeAsync}): one commit under `refs/mousse/saved/<record id>`, on top of the commit HEAD is on.
 *   Its tree is every file of the folder byte for byte (tracked, untracked and small ignored files, Git's filters left
 *   out, so nothing is converted), and its second parent holds the staged state (the index's tree). Nothing in the
 *   worktree is written: the files are read, and the index is read from a copy. Mousse's own control files stay out.
 *   It cannot be saved with a merge, rebase or conflict in progress, another repository inside it, a folder whose files
 *   may not be deleted, or more ignored files than the 1,000-file and 16 MB limits. The save is read back and synced to the disk before anything relies on it
 *   (`saveOnDisk.ts`), so a power loss right after the delete loses nothing.
 * - **Delete** ({@link sweepWorktreeAsync}, {@link finishSweepAsync}): the record says `sweeping` with the save, the folder
 *   is renamed aside in its own folder and deleted entry by entry against the save with the verified deleter
 *   (`verifiedDelete.ts`). A file written meanwhile is added to the save first. Then Git's registration of the worktree
 *   goes, so its branch is free, and the record says `saved`. No branch is ever deleted. A stop at any point leaves
 *   `sweeping`, finished from the save the next time.
 * - **Bring back** ({@link bringBackSavedAsync}): the worktree is added again at its path, on its branch when the branch
 *   still points at the saved commit and detached there otherwise, through its maker's normal setup; the saved files are
 *   written back, the staged state restored, the record made live and the save's ref dropped. Something else at the path
 *   is renamed beside it first, never deleted. When someone changed a saved file after a bring back was cut short, theirs
 *   stays, and the save's ref too.
 *
 * The owner's thread lease is held for all of it. The repository's is taken only for the rename aside and for Git's
 * registration, so nothing else in the repository waits for a worktree's files to be read or deleted. A caller that
 * holds the repository's lease already says so (`repositoryHeld`): taking it again would wait for itself.
 */

export const SAVED_REF_PREFIX = 'refs/mousse/saved/'

/** The ref that names a record's save. */
export function savedRef(recordId: string): string {
  return `${SAVED_REF_PREFIX}${recordId}`
}

/**
 * How the folder is walked for the save and the delete: every file read once for its SHA-256 and the id Git gives its
 * bytes, with what `lstat` says of it. Links are listed, never followed; a file with other hard links is allowed (removing
 * one name loses no bytes). No byte limit: what a save may hold was checked before (the ignored-file limits).
 */
const SWEEP_WALK: WalkOptions = { otherLinks: true, signatures: true, limits: { entries: 500_000, fileBytes: Number.POSITIVE_INFINITY, bytes: Number.POSITIVE_INFINITY } }
/** How many times one delete keeps what was written meanwhile and goes on, before it stops for the next run. */
const SWEEP_ROUNDS = 3
const CONTROL_FILES = new Set(MOUSSE_CONTROL_FILE_PATHS)
/**
 * The most bytes of files a bring back writes from a save (those that differ from the commit HEAD was on): they are read
 * from Git in one piece, under its output limit. A worktree with more is not saved, so a save that cannot come back is
 * never made.
 */
export const SAVE_RESTORE_LIMIT_BYTES = 200 * 1024 * 1024
/** How long a delete waits for a repository another operation uses, before it leaves the rest to the next run. */
const REPOSITORY_WAIT_MS = 10_000
const ZERO = (format: 'sha1' | 'sha256'): string => '0'.repeat(format === 'sha256' ? 64 : 40)

const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false)
const present = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false)
/** What went wrong, in one line: what Git said, or the error's own words. */
const lineOf = (error: unknown): string => ((error as { stderr?: string }).stderr?.trim() || (error as Error).message).split('\n')[0]!
const iso = (now: number): string => new Date(now).toISOString()

/**
 * The records a sweep, a finish or a bring back works on now. A thread's lease keeps two apart for a thread's worktree;
 * a deleted thread's or a dispatch job's has none.
 */
const working = new Set<string>()
async function alone<T>(id: string, work: () => Promise<T>): Promise<T | { kept: string }> {
  if (working.has(id)) return { kept: 'It is being saved or brought back now' }
  working.add(id)
  try { return await work() } finally { working.delete(id) }
}

/** Runs `work` under the lease of the repository at `commonDir`, or under the caller's when it is `held`. */
async function withRepository<T>(commonDir: string, held: boolean | undefined, work: () => Promise<T>): Promise<T | { kept: string }> {
  if (held) return work()
  const identity = await resolveRepositoryIdentityAsync(commonDir)
  if (!identity.metadataDir) return { kept: `The repository ${commonDir} is not there` }
  let lease: RepositoryLeaseHandle
  // Asked in the common folder, Git answers as in a bare repository; one with a worktree to delete has its commits.
  try { lease = await acquireRepositoryLease({ ...identity, capability: { allowed: true } }, { maxWaitMs: REPOSITORY_WAIT_MS }) }
  catch (error) {
    if (error instanceof RepositoryLeaseBusyError) return { kept: error.stoppedGit ?? 'Repository is busy' }
    throw error
  }
  try { return await work() } finally { lease.release() }
}

/** Git in the repository whose common folder is `commonDir`, for Mousse's own objects and refs. */
function repositoryGit(commonDir: string): (args: string[], options?: { input?: string; env?: NodeJS.ProcessEnv }) => Promise<string> {
  return (args, options = {}) => lifecycleGitAsync(commonDir, args, options.input, LISTING_MAX_BUFFER, options.env)
}

/** The bytes Git prints, for blobs. */
async function gitBytes(cwd: string, args: string[], input: string): Promise<Buffer> {
  const argv = await withoutRepoProgramsAsync(cwd, args, { stdin: input })
  const ran = await runGitProcess(argv, { cwd, input, maxBuffer: LISTING_MAX_BUFFER, env: repoProgramEnv({ ...process.env, ...await gitDirectoryEnvAsync(cwd) }) })
  if (ran.error || ran.status !== 0) throw gitRunError(argv, ran)
  return ran.stdoutBytes
}

/** The mode Git records for an entry of the walk. */
function gitMode(entry: ContentEntry): string {
  return entry.kind === 'link' ? '120000' : entry.mode & 0o111 ? '100755' : '100644'
}

type TreeEntries = Map<string, { mode: string; blob: string }>

/** Whether a tree holds the entry with its bytes and mode. */
function holds(tree: TreeEntries, entry: ContentEntry): boolean {
  const held = tree.get(entry.path)
  return held !== undefined && held.blob === entry.blob && held.mode === gitMode(entry)
}

/** Every file and link of a tree: path to mode and blob. */
async function treeEntries(git: ReturnType<typeof repositoryGit>, tree: string): Promise<TreeEntries> {
  const entries: TreeEntries = new Map()
  for (const line of (await git(['ls-tree', '-r', '-z', '--full-tree', tree])).split('\0')) {
    const tab = line.indexOf('\t')
    if (tab < 0) continue
    const [mode, type, blob] = line.slice(0, tab).split(' ') as [string, string, string]
    if (type === 'blob') entries.set(line.slice(tab + 1), { mode, blob })
  }
  return entries
}

/**
 * Writes the bytes of `entries` (files and links of the folder at `root`) into the object store, as they are, and checks
 * each id against the one the walk read. Undefined when one changed since.
 */
async function writeBlobs(git: ReturnType<typeof repositoryGit>, root: string, entries: readonly ContentEntry[]): Promise<string | undefined> {
  const files = entries.filter((entry) => entry.kind === 'file')
  if (files.some((entry) => /[\r\n]/.test(entry.path))) return 'A file name with a line break cannot be saved'
  if (files.length) {
    const ids = (await git(['hash-object', '-w', '--no-filters', '--stdin-paths'], { input: files.map((entry) => join(root, entry.path)).join('\n') + '\n' })).split(/\r?\n/)
    const changed = files.find((entry, index) => ids[index] !== entry.blob)
    if (changed) return `${changed.path} changed while the worktree was being saved`
  }
  for (const link of entries.filter((entry) => entry.kind === 'link')) {
    const id = await git(['hash-object', '-w', '--stdin'], { input: await readlink(join(root, link.path)) })
    if (id !== link.blob) return `${link.path} changed while the worktree was being saved`
  }
  return undefined
}

/**
 * A tree of `base` (a tree id, or none) with `entries` added or replaced and `gone` taken out, built in a private index in
 * the repository's Git directory, never the worktree's. It is read back: every entry is in it, with its bytes and mode.
 */
async function buildTree(git: ReturnType<typeof repositoryGit>, commonDir: string, objectFormat: 'sha1' | 'sha256', base: string | undefined, entries: readonly ContentEntry[], gone: readonly string[] = []): Promise<string> {
  // One of Mousse's own index files in the Git directory (`mousse-*.index`), which the Git check lets it write.
  const index = join(commonDir, `mousse-save-${randomBytes(6).toString('hex')}.index`)
  const env = { GIT_INDEX_FILE: index }
  try {
    if (base) await git(['read-tree', base], { env })
    const lines = [
      ...gone.map((path) => `0 ${ZERO(objectFormat)}\t${path}\0`),
      ...entries.map((entry) => `${gitMode(entry)} ${entry.blob}\t${entry.path}\0`)
    ]
    if (lines.length) await git(['update-index', '-z', '--add', '--remove', '--index-info'], { input: lines.join(''), env })
    const tree = await git(['write-tree'], { env })
    const held = await treeEntries(git, tree)
    const missing = entries.find((entry) => !holds(held, entry))
    if (missing) throw new Error(`Git did not take ${missing.path}`)
    return tree
  } finally {
    await rm(index, { force: true })
  }
}

/** The staged state: the tree of a copy of the worktree's index, so the index itself is never written. */
async function stagedTree(path: string, adminDir: string): Promise<{ tree: string } | { cannot: string }> {
  const index = join(adminDir, 'index')
  if (!await exists(index)) return { tree: await readOnlyGitAsync(path, ['rev-parse', 'HEAD^{tree}']) }
  const copy = join(adminDir, `mousse-save-${randomBytes(6).toString('hex')}.index`)
  try {
    await copyFile(index, copy)
    return { tree: await lifecycleGitAsync(path, ['write-tree'], undefined, undefined, { GIT_INDEX_FILE: copy }) }
  } catch {
    return { cannot: 'Has unresolved conflicts' }
  } finally {
    await rm(copy, { force: true })
  }
}

/** What Git holds of a worktree beside its files: the commit and branch HEAD is on (empty: detached), and the staged state. */
async function gitStateOf(path: string, adminDir: string): Promise<{ base: string; branch: string; staged: string } | { cannot: string }> {
  const base = await readOnlyGitAsync(path, ['rev-parse', '--verify', 'HEAD^{commit}'])
  const head = await runReadOnlyGitAsync(path, ['symbolic-ref', '-q', 'HEAD'])
  const staged = await stagedTree(path, adminDir)
  if ('cannot' in staged) return staged
  return { base, branch: head.status === 0 ? head.stdout.trim().replace(/^refs\/heads\//, '') : '', staged: staged.tree }
}

/**
 * Points the record's ref at a save commit of `tree`, with the base and the staged state as its parents. What it needs
 * and `settled` does not is read back and on the disk before the ref names it, and the ref before this returns.
 */
async function commitSave(git: ReturnType<typeof repositoryGit>, commonDir: string, input: { tree: string; base: string; staged: string; ref: string; objectFormat: 'sha1' | 'sha256'; settled?: string; old?: string }): Promise<string> {
  const env = mousseCommitEnvNow()
  const commit = await git(['commit-tree', input.tree, '-p', input.base, '-p', input.staged, '-m', 'Saved worktree\n\nMousse saved this worktree before deleting its folder; it is written back when the worktree is used again.'], { env })
  await syncObjectsAsync(git, commonDir, input.objectFormat, commit, input.settled)
  await git(['update-ref', input.ref, commit, ...(input.old ? [input.old] : [])])
  try { await syncRefAsync(commonDir, input.ref) }
  catch (error) {
    await git(input.old ? ['update-ref', input.ref, input.old, commit] : ['update-ref', '-d', input.ref, commit]).catch(() => undefined)
    throw error
  }
  return commit
}

/** Drops a save's ref, only while it still names `commit`. */
export async function dropSave(commonDir: string, save: WorktreeSave): Promise<void> {
  await repositoryGit(commonDir)(['update-ref', '-d', save.ref, save.commit]).catch(() => undefined)
}

/**
 * Why the worktree at `path` cannot be saved now, read without reading its files: a merge, rebase or conflict in
 * progress, or more ignored files than a save holds (the 1,000-file and 16 MB limits) once the folders in `trimmed`
 * (paths from its top, which a trim deletes first) are gone. Undefined when it can.
 */
export async function saveProblemAsync(path: string, trimmed: readonly string[] = []): Promise<string | undefined> {
  const read = (args: string[]): Promise<string> => readOnlyGitAsync(path, args, LISTING_MAX_BUFFER)
  const operation = await operationInProgressAsync(path)
  if (operation) return `Has a ${operation} in progress`
  if (await read(['ls-files', '-u', '-z'])) return 'Has unresolved conflicts'
  // The repositories of its submodules are in Git's own folder for the worktree, and go with it: with the submodule's files
  // taken out (`git submodule deinit`) nothing in the folder shows them, and commits may be only there.
  const registration = await worktreeRegistrationOf(path)
  if (!('problem' in registration) && await present(join(registration.adminDir, 'modules'))) return 'Contains another repository (a submodule)'
  const skip = new Set(trimmed)
  const ignored = parseIgnoredListing(await read([...IGNORED_LISTING_ARGS])).filter((entry) => !CONTROL_FILES.has(entry.replace(/\/$/, '')) && !skip.has(entry.replace(/\/$/, '')))
  if (!ignored.length) return undefined
  const measured = await measureIgnoredAsync(path, ignored)
  if ('refused' in measured) return `Has ignored files that cannot be saved (${measured.refused})`
  if ('tooLarge' in measured) return `Has more ignored files than can be saved (${ignored.find((entry) => entry === measured.at || entry.endsWith('/') && measured.at.startsWith(entry))}; at most ${IGNORED_COPY_LIMITS.files} files and ${sizeText(IGNORED_COPY_LIMITS.bytes)})`
  return undefined
}

export type SaveOutcome = { save: WorktreeSave; commonDir: string; objectFormat: 'sha1' | 'sha256'; proof: ContentEntry[]; unchanged: () => Promise<boolean> } | { cannot: string }

/**
 * Saves the worktree at `path` under `refs/mousse/saved/<recordId>` (see the module's notes). `proof` is the folder as the
 * save read it, for the delete that follows; `unchanged` tells whether HEAD and the staged state, which no proof covers,
 * are still the saved ones. Reads only, but for the objects and the ref the save writes in the repository.
 */
export async function saveWorktreeAsync(path: string, recordId: string, limitBytes = SAVE_RESTORE_LIMIT_BYTES): Promise<SaveOutcome> {
  // The save reads each file's exact bytes, so no filter driver the repository or the user configures needs to run, and
  // none does: in a dispatch's or a pull request's worktree none may.
  return withDrivers(false, path, () => saveDriversOff(path, recordId, limitBytes))
}

async function saveDriversOff(path: string, recordId: string, limitBytes: number): Promise<SaveOutcome> {
  const registration = await worktreeRegistrationOf(path)
  if ('problem' in registration) return { cannot: registration.problem }
  const { commonDir, adminDir } = registration
  const read = (args: string[]): Promise<string> => readOnlyGitAsync(path, args, LISTING_MAX_BUFFER)
  const problem = await saveProblemAsync(path)
  if (problem) return { cannot: problem }
  const objectFormat = (await read(['rev-parse', '--show-object-format'])) === 'sha256' ? 'sha256' : 'sha1'
  let proof: ContentEntry[]
  try { proof = await walkOwnedContentAsync(path, true, { ...SWEEP_WALK, objectFormat }) }
  catch (error) {
    const message = (error as Error).message
    return { cannot: /Nested repository/.test(message) ? 'Contains another repository' : `Cannot be saved: ${message}` }
  }
  for (const { kind, path: folder } of proof) if (kind === 'directory' && !await mayDeleteInAsync(join(path, folder))) return { cannot: `Mousse may not delete files in ${folder || 'its top folder'}` }
  const state = await gitStateOf(path, adminDir)
  if ('cannot' in state) return state
  const { base, branch, staged } = state
  const git = repositoryGit(commonDir)
  const saved = proof.filter((entry) => entry.kind !== 'directory' && !CONTROL_FILES.has(entry.path))
  // Told from the walk, before anything is written: a worktree that stays would otherwise fill the repository at every try.
  const committed = await treeEntries(git, `${base}^{tree}`)
  if (saved.reduce((sum, entry) => sum + (holds(committed, entry) ? 0 : entry.bytes), 0) > limitBytes) return { cannot: `Cannot save: more than ${Math.round(limitBytes / 1024 / 1024)} MB of changed files` }
  const changed = await writeBlobs(git, path, saved)
  if (changed) return { cannot: changed }
  const ref = savedRef(recordId)
  try {
    const tree = await buildTree(git, commonDir, objectFormat, undefined, saved)
    const stagedCommit = await git(['commit-tree', staged, '-p', base, '-m', 'Staged state of a saved worktree'], { env: mousseCommitEnvNow() })
    const commit = await commitSave(git, commonDir, { tree, base, staged: stagedCommit, ref, objectFormat, settled: await settledCommitAsync(git, base) })
    // Run after the save is made, so it turns the drivers off itself: reading the staged state can run a filter.
    const unchanged = (): Promise<boolean> => withDrivers(false, path, async () => {
      const now = await gitStateOf(path, adminDir)
      return !('cannot' in now) && now.base === base && now.branch === branch && now.staged === staged
    })
    return { save: { ref, commit, branch }, commonDir, objectFormat, proof, unchanged }
  } catch (error) {
    return { cannot: `Cannot be saved: ${lineOf(error)}` }
  }
}

/** The bytes a bring back writes from `tree` over a checkout of `fromTree`: every blob that differs between them. */
async function bytesToWrite(git: ReturnType<typeof repositoryGit>, fromTree: string, tree: string): Promise<number> {
  const fields = (await git(['diff-tree', '-r', '-z', '--no-renames', fromTree, tree])).split('\0').filter(Boolean)
  const blobs = fields.flatMap((field) => /^:\d+ (?!160000)\d+ [0-9a-f]+ ([0-9a-f]+) [AMT]/.exec(field)?.[1] ?? [])
  if (!blobs.length) return 0
  return (await git(['cat-file', '--batch-check=%(objectsize)'], { input: blobs.join('\n') + '\n' })).split(/\r?\n/).reduce((sum, size) => sum + (Number(size) || 0), 0)
}

/**
 * The proof of what is left of a folder being deleted, from its save: every folder, Mousse's control files, and every
 * file and link whose bytes and mode are the save's. Anything else was written after the save; the delete keeps it.
 */
async function proofFromSave(root: string, commonDir: string, save: WorktreeSave): Promise<{ proof: ContentEntry[]; objectFormat: 'sha1' | 'sha256' }> {
  const git = repositoryGit(commonDir)
  const objectFormat = (await git(['rev-parse', '--show-object-format'])) === 'sha256' ? 'sha256' : 'sha1'
  const saved = await treeEntries(git, `${save.commit}^{tree}`)
  const entries = await walkOwnedContentAsync(root, true, { ...SWEEP_WALK, objectFormat })
  return { proof: entries.filter((entry) => entry.kind === 'directory' || CONTROL_FILES.has(entry.path) || holds(saved, entry)), objectFormat }
}

/** HEAD of the worktree whose folder (or what is left of it) is `root`, read through its `.git` file; undefined without one. */
async function headAt(root: string): Promise<string | undefined> {
  try {
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(join(root, '.git'), 'utf8'))?.[1]
    if (!pointer) return undefined
    return await lifecycleGitAsync(resolve(root, pointer), ['rev-parse', '--verify', 'HEAD^{commit}'])
  } catch { return undefined }
}

/** Which folder is at `path`: another made there later has another number or time of birth, whatever is in it. */
export async function folderIdAsync(path: string): Promise<string> {
  const { ino, birthtimeNs } = await lstat(path, { bigint: true })
  return `${ino}:${birthtimeNs}`
}

export type SweepOutcome = { saved: WorktreeRecord } | { cannot: string } | { kept: string } | { restored: WorktreeRecord }

/** Why a worktree Git has locked (`git worktree lock`) stays where it is: it is never trimmed, saved and deleted, or removed. */
export const LOCKED_REASON = 'Locked in Git'

/** Whether Git has the worktree at `path` locked (`git worktree lock`), read from its own Git folder. */
export async function worktreeLockedAsync(path: string): Promise<boolean> {
  const registration = await worktreeRegistrationOf(path)
  return !('problem' in registration) && await present(join(registration.adminDir, 'locked'))
}

/** Set by a caller that holds the repository's lease already; without it, the lease is taken where it is needed. */
interface RepositoryHold { repositoryHeld?: boolean }

/**
 * Saves a live or trimmed worktree, records it `sweeping`, renames its folder aside and deletes it against the save
 * ({@link finishSweepAsync}). `afterSave` checks the folder once the save is made; `stillDue` runs right before the
 * rename, with nothing awaited after it: a reason from either leaves the worktree as it was, and so does a rename that
 * fails (files in use on Windows). The caller holds the owner's thread lease and has trimmed the dependency folders.
 */
export async function sweepWorktreeAsync(input: { list: WorktreeList; record: WorktreeRecord; stillDue: () => string | undefined; afterSave?: (save: WorktreeSave) => Promise<string | undefined>; now?: () => number; beforeRemove?: (path: string) => void } & RepositoryHold): Promise<SweepOutcome> {
  return alone(input.record.id, () => sweep(input))
}

async function sweep(input: Parameters<typeof sweepWorktreeAsync>[0]): Promise<SweepOutcome> {
  const { list, record } = input
  const now = input.now ?? Date.now
  if (record.state.kind !== 'live' && record.state.kind !== 'trimmed') return { kept: `The worktree is ${record.state.kind}` }
  if (await worktreeLockedAsync(record.path)) return { kept: LOCKED_REASON }
  const previous = record.state
  const saved = await saveWorktreeAsync(record.path, record.id)
  if ('cannot' in saved) return saved
  const { commonDir, save } = saved
  // A caller's check of the folder once it is saved: a reason leaves the worktree as it was, and the save goes. A lock
  // taken while it was saved does too.
  const refused = await worktreeLockedAsync(record.path) ? LOCKED_REASON : await input.afterSave?.(save)
  if (refused) { await dropSave(commonDir, save); return { kept: refused } }
  const aside = join(dirname(record.path), `.${basename(record.path)}.sweep-${randomBytes(4).toString('hex')}`)
  const renamed = await withRepository(commonDir, input.repositoryHeld, async (): Promise<WorktreeRecord | { kept: string }> => {
    // Other operations in the repository ran while the files were saved: a commit or a staged change made here since (the
    // Git panel takes only the repository's lease) is not in the save.
    if (!await saved.unchanged()) return { kept: 'The worktree changed while it was being saved' }
    const back = async (reason: string): Promise<{ kept: string }> => {
      // Kept in memory whatever the disk says; a start that reads `sweeping` finds the folder in place and undoes it too.
      await list.changeState(record.id, ['sweeping'], previous).catch(() => undefined)
      return { kept: reason }
    }
    // Synced before this returns, as every record is: from here a restart finishes the delete from the save.
    let sweeping: WorktreeRecord | undefined
    try { sweeping = await list.changeState(record.id, ['live', 'trimmed'], { kind: 'sweeping', at: iso(now()), save, aside, folder: await folderIdAsync(record.path), commonDir }) }
    catch (error) { return back(`The worktree record could not be written (${(error as Error).message})`) }
    if (!sweeping) return { kept: 'The worktree changed since it was checked' }
    try {
      const why = input.stillDue()
      if (why) return back(why)
      await renameFolderAsync(record.path, aside)
      return sweeping
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      return back(code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' ? 'Files in this worktree are in use' : (error as Error).message)
    }
  }).catch((error: unknown) => ({ kept: lineOf(error) }))
  if ('kept' in renamed) { await dropSave(commonDir, save); return renamed }
  return finish({ ...input, record: renamed, proof: saved.proof, objectFormat: saved.objectFormat })
}

/**
 * Why the folder that holds the worktree at `path` is out of reach, or undefined: a chosen worktree folder that is not
 * connected (read only), or no folder at all above the worktree, as an unplugged drive's empty mount point looks.
 */
async function offlineFolder(path: string): Promise<string | undefined> {
  const folder = chosenFolderHolding(path)
  if (folder && !await folderConnectedReadOnly(folder)) return driveNotConnectedText(folder)
  return await present(dirname(path)) ? undefined : driveNotConnectedText(dirname(path))
}

/**
 * Finishes the delete of a `sweeping` record against its save: what is left of the folder is deleted entry by entry, a
 * file written after the save is added to it first, Git's registration of the worktree goes, and the record says
 * `saved`. A folder that was never renamed aside (a stop right before) is still the worktree: the record goes back to
 * live and the save is dropped. Anything that stops it (files in use, a commit made in what is left) leaves `sweeping`
 * for the next time. The caller holds the owner's thread lease.
 */
export async function finishSweepAsync(input: { list: WorktreeList; record: WorktreeRecord; now?: () => number; beforeRemove?: (path: string) => void } & RepositoryHold): Promise<SweepOutcome> {
  return alone(input.record.id, () => finish(input))
}

async function finish(input: Parameters<typeof finishSweepAsync>[0] & { proof?: ContentEntry[]; objectFormat?: 'sha1' | 'sha256' }): Promise<SweepOutcome> {
  const { list } = input
  const now = input.now ?? Date.now
  // As it is now: the caller may have read it before another finish ended.
  const record = await list.get(input.record.id) ?? input.record
  if (record.state.kind !== 'sweeping') return { kept: `The worktree is ${record.state.kind}` }
  const { aside, commonDir } = record.state
  let save = record.state.save
  // A drive or worktree folder that is not there makes both folders look gone: the record is left as it is (rule 6).
  const offline = await offlineFolder(record.path)
  if (offline) return { kept: offline }
  const git = repositoryGit(commonDir)
  // A stop after a late write moved the save's ref on, before the record named it: the record takes the newer save.
  const tip = await git(['rev-parse', '--verify', '-q', save.ref]).catch(() => '')
  if (tip && tip !== save.commit && await git(['rev-list', '--parents', '-n', '1', tip]).then((line) => line.split(' ').slice(1).join(' ')) === await git(['rev-list', '--parents', '-n', '1', save.commit]).then((line) => line.split(' ').slice(1).join(' '))) {
    save = { ...save, commit: tip }
    await syncRefAsync(commonDir, save.ref)
    if (!await list.changeState(record.id, ['sweeping'], { ...record.state, save })) return { kept: 'The worktree changed since it was checked' }
  }
  if (!await present(aside)) {
    // Never renamed aside (a stop right before): still the worktree, when Git registers it there for this repository.
    if (await worktreeOfRepositoryAt(commonDir, record.path)) {
      // Another folder than the one saved was made there after the delete: the save is the only copy, and stays.
      const same = record.state.folder === await folderIdAsync(record.path)
      const next = await list.changeState(record.id, ['sweeping'], same ? { kind: 'live' } : { kind: 'saved', at: iso(now()), save, commonDir })
      if (!next) return { kept: 'The worktree changed since it was checked' }
      if (!same) return { saved: next }
      await dropSave(commonDir, save)
      return { restored: next }
    }
  } else {
    // The rename is on the disk before the first file goes: after a power loss, a folder back at its path with files
    // missing would be taken for one never renamed.
    await syncFolderAsync(dirname(aside))
    const base = await git(['rev-parse', `${save.commit}^1`])
    let proof = input.proof
    let objectFormat = input.objectFormat
    if (!proof || !objectFormat) ({ proof, objectFormat } = await proofFromSave(aside, commonDir, save))
    let finished = false
    for (let round = 1; round <= SWEEP_ROUNDS && !finished; round++) {
      let refused: string | undefined
      let grew = false
      const stopped = await deleteVerifiedAsync({
        root: aside,
        top: dirname(aside),
        proof,
        place: 'cleanup',
        walk: { ...SWEEP_WALK, objectFormat },
        ...(input.beforeRemove ? { beforeRemove: input.beforeRemove } : {}),
        steps: {
          begin: async () => {
            const current = await list.get(record.id)
            if (current?.state.kind !== 'sweeping' || current.state.save.commit !== save.commit) throw new Error('The worktree record changed while it was being deleted')
          },
          // The folder is the sweep's alone since the rename.
          held: async () => () => undefined,
          recaptureAdmin: async (folder) => {
            const head = await headAt(folder)
            if (head && head !== base) throw new Error('A commit was made in the worktree while it was being deleted; what is left of it stays')
          },
          keepLate: async (late) => {
            const added = await addToSave(list, record.id, commonDir, objectFormat!, save, late)
            if ('kept' in added) { refused = added.kept; return added }
            save = added.save
            return undefined
          },
          save: ({ content }) => { if (content) { proof = content; grew = true } }
        }
      })
      if (!stopped) finished = true
      else if (refused || stopped.readOnly || !grew) return { kept: stopped.kept }
    }
    if (!finished) return { kept: `Files in this worktree kept changing while it was being deleted, ${SWEEP_ROUNDS} times; the rest is deleted later` }
  }
  const unregistered = await withRepository(commonDir, input.repositoryHeld, () => unregisterDeletedAsync({ commonDir, path: record.path, place: 'cleanup' }))
  if ('kept' in unregistered) return { kept: unregistered.kept }
  const saved = await list.changeState(record.id, ['sweeping'], { kind: 'saved', at: iso(now()), save, commonDir })
  return saved ? { saved } : { kept: 'The worktree record changed while it was being deleted' }
}

/** Adds files written after the save (found by the delete) to it: a new save commit with the same parents. */
async function addToSave(list: WorktreeList, id: string, commonDir: string, objectFormat: 'sha1' | 'sha256', save: WorktreeSave, late: LateWrites): Promise<{ save: WorktreeSave } | { kept: string }> {
  const git = repositoryGit(commonDir)
  const entries = late.entries.filter((entry) => entry.kind !== 'directory' && !CONTROL_FILES.has(entry.path))
  try {
    const changed = await writeBlobs(git, late.root, entries)
    if (changed) return { kept: `Files were written into the worktree while it was being deleted, and ${changed}; what is left stays` }
    const parents = (await git(['rev-list', '--parents', '-n', '1', save.commit])).split(' ').slice(1)
    const tree = await buildTree(git, commonDir, objectFormat, `${save.commit}^{tree}`, entries, late.gone)
    if (await bytesToWrite(git, `${parents[0]}^{tree}`, tree) > SAVE_RESTORE_LIMIT_BYTES) return { kept: `Files written into the worktree while it was being deleted make it more than ${Math.round(SAVE_RESTORE_LIMIT_BYTES / 1024 / 1024)} MB of changed files, which cannot be saved; what is left stays` }
    const commit = await commitSave(git, commonDir, { tree, base: parents[0]!, staged: parents[1]!, ref: save.ref, objectFormat, settled: save.commit, old: save.commit })
    const next = { ...save, commit }
    const current = await list.get(id)
    if (current?.state.kind !== 'sweeping') return { kept: 'The worktree record changed while it was being deleted' }
    await list.changeState(id, ['sweeping'], { ...current.state, save: next })
    return { save: next }
  } catch (error) {
    return { kept: `Files written into the worktree while it was being deleted could not be saved (${lineOf(error)}); what is left stays` }
  }
}

/** Whether the folder at `path` is a worktree the repository at `commonDir` registers there. Never through a link. */
async function worktreeOfRepositoryAt(commonDir: string, path: string): Promise<boolean> {
  if (!(await lstat(path).catch(() => undefined))?.isDirectory()) return false
  const registration = await worktreeRegistrationOf(path)
  return !('problem' in registration) && resolve(registration.commonDir) === resolve(commonDir)
}

/**
 * Clears a worktree's path of something else (a folder an editor or a build made again, a file, a link): an empty folder
 * goes, and anything else is renamed beside it, as it is. Returns where it is now.
 */
async function moveAsideAsync(path: string): Promise<string | undefined> {
  if ((await lstat(path)).isDirectory() && await rmdir(path).then(() => true, () => false)) return undefined
  const kept = `${path}.kept-${randomBytes(4).toString('hex')}`
  try { await renameFolderAsync(path, kept) }
  catch (error) { throw new Error(`Something else is at the worktree's path ${path} and could not be moved aside (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})`) }
  console.warn('[worktrees] something else was at the path of a worktree that is brought back; it was moved aside', { path, kept })
  return kept
}

/**
 * Brings a `sweeping` or `saved` worktree back at its path: a delete under way is finished first, `add` makes the
 * worktree (`git worktree add <target…>` through its maker's normal setup) on the save's branch when that branch still
 * points at the commit HEAD was on, or detached there, then the saved files are written back byte for byte, the staged
 * state is restored, the record made live and, soon after, the save's ref dropped. A worktree already at the path that
 * Git registers for the same repository is a bring back cut short, and is finished; anything else there is renamed
 * beside it, and `movedAside` is told where to. The caller holds the owner's thread lease and the repository's.
 */
export async function bringBackSavedAsync(input: { list: WorktreeList; record: WorktreeRecord; add: (target: string[]) => Promise<void>; beforeLive?: () => Promise<void>; movedAside?: (to: string) => void }): Promise<WorktreeRecord> {
  const back = await alone(input.record.id, () => bringBack(input))
  if ('kept' in back) throw new Error(`The worktree could not be brought back yet: ${back.kept}`)
  return back
}

async function bringBack(input: Parameters<typeof bringBackSavedAsync>[0]): Promise<WorktreeRecord> {
  const { list } = input
  let record = input.record
  if (record.state.kind === 'sweeping') {
    const finished = await finish({ list, record, repositoryHeld: true })
    if ('restored' in finished) return finished.restored
    if (!('saved' in finished)) throw new Error(`The worktree could not be brought back yet: ${'kept' in finished ? finished.kept : finished.cannot}`)
    record = finished.saved
  }
  if (record.state.kind !== 'saved') throw new Error(`The worktree is ${record.state.kind}, not saved`)
  const { save, commonDir } = record.state
  const git = repositoryGit(commonDir)
  const [base, staged] = (await git(['rev-list', '--parents', '-n', '1', save.commit])).split(' ').slice(1) as [string, string]
  const path = record.path
  if (!await worktreeOfRepositoryAt(commonDir, path)) {
    const kept = await present(path) ? await moveAsideAsync(path) : undefined
    if (kept) input.movedAside?.(kept)
    await mkdir(dirname(path), { recursive: true })
    const tip = save.branch ? await git(['rev-parse', '--verify', '-q', `refs/heads/${save.branch}^{commit}`]).catch(() => '') : ''
    if (tip === base) { try { await input.add([path, save.branch]) } catch { await input.add(['--detach', path, base]) } }
    else await input.add(['--detach', path, base])
  }
  // A bring back stopped after Git registered the worktree and before its files were written: HEAD's files that are
  // missing are checked out first (a sparse worktree's own way: reapplying its patterns).
  if ((await runReadOnlyGitAsync(path, ['config', '--bool', 'core.sparseCheckout'])).stdout.trim() === 'true') await lifecycleGitAsync(path, ['sparse-checkout', 'reapply']).catch(() => undefined)
  else {
    const missing: string[] = []
    for (const file of (await git(['ls-tree', '-r', '-z', '--name-only', `${base}^{tree}`])).split('\0').filter(Boolean)) if (!await present(join(path, file))) missing.push(file)
    if (missing.length) await lifecycleGitAsync(path, ['checkout', base, '--pathspec-from-file=-', '--pathspec-file-nul'], missing.join('\0') + '\0')
  }
  const { written, kept } = await writeSavedFiles(git, path, `${base}^{tree}`, `${save.commit}^{tree}`)
  await lifecycleGitAsync(path, ['read-tree', `${staged}^{tree}`])
  await lifecycleGitAsync(path, ['update-index', '-q', '--refresh']).catch(() => undefined)
  if ((await runReadOnlyGitAsync(path, ['config', '--bool', 'core.sparseCheckout'])).stdout.trim() === 'true') {
    await lifecycleGitAsync(path, ['sparse-checkout', 'reapply']).catch(() => undefined)
  }
  // Until they are on the disk, the save is the only whole copy a power loss leaves: the worktree is then brought back again.
  const onDisk = await syncBroughtBack(path, written).then(() => true, (error: Error) => {
    console.warn('[worktrees] a worktree came back but its files could not be synced to the disk; its save stays', { path, save, error: error.message })
    return false
  })
  // What the caller records of the worktree being back (its workspace record) is written before the record goes live and
  // the save is dropped, so a stop in between brings it back again rather than leaving it half recorded.
  await input.beforeLive?.()
  const live = await list.changeState(record.id, ['saved'], { kind: 'live' })
  if (kept.length) console.warn('[worktrees] a worktree came back, and what was changed in it meanwhile stays; its save has the versions of before', { path, save, kept })
  else if (onDisk) await dropSave(commonDir, save)
  return live ?? record
}

/** Syncs the files a bring back wrote into the worktree at `path`, its index, which holds the staged state, and the folders that name both. */
async function syncBroughtBack(path: string, written: readonly string[]): Promise<void> {
  await syncFilesAsync(dirname(path), written.map((file) => join(path, file)))
  const registration = await worktreeRegistrationOf(path)
  if (!('problem' in registration)) await syncFilesAsync(dirname(registration.adminDir), [join(registration.adminDir, 'index')])
}

/** A path the save has otherwise than the commit HEAD was on: its mode (`000000`: not there) and the id of its bytes, there and in the save. */
interface SavedChange { path: string; from: string; head: string; to: string; blob: string }
const ABSENT = '000000'
const LINK = '120000'

/** A leading double quote starts a quoted name for Git's hash-object --stdin-paths. */
function hashPaths(files: readonly { path: string }[]): string {
  return files.map(({ path }) => path.startsWith('"') ? `./${path}` : path).join('\n') + '\n'
}

/**
 * What is at each changed path of the worktree at `root` now: `nothing` (or a folder), `head` for HEAD's version as Git
 * checked it out, `saved` for the saved one, or `other`, which someone put there since. Bytes, permissions and being a
 * link all count; Windows keeps no permission to run a file. A path below a link or a file has no place: `other`. Git
 * converts by the `.gitattributes` on the disk, so it is asked while HEAD's are there.
 */
async function standingOf(root: string, changes: readonly SavedChange[]): Promise<Array<'nothing' | 'head' | 'saved' | 'other'>> {
  const barred = new Map<string, Promise<boolean>>([['.', Promise.resolve(false)]])
  const isBarred = (folder: string): Promise<boolean> => {
    const known = barred.get(folder)
    if (known) return known
    const found = isBarred(dirname(folder)).then((above) => above || lstat(join(root, folder)).then((stat) => !stat.isDirectory(), () => false))
    barred.set(folder, found)
    return found
  }
  const found: Array<{ mode: string; ids: string[] } | 'nothing' | 'other'> = []
  for (const change of changes) {
    if (await isBarred(dirname(change.path))) { found.push(change.to === ABSENT ? 'nothing' : 'other'); continue }
    const path = join(root, change.path)
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error })
    if (!stat || stat.isDirectory()) found.push('nothing')
    else if (stat.isFile()) found.push({ mode: stat.mode & 0o111 ? '100755' : '100644', ids: [] })
    else if (stat.isSymbolicLink()) found.push({ mode: LINK, ids: [blobIdOf(Buffer.from(await readlink(path, { encoding: 'buffer' })), change.blob.length === 64 ? 'sha256' : 'sha1')] })
    else found.push('other')
  }
  // A file's id as Git reads it (line endings and filters undone), and that of its very bytes.
  const files = found.flatMap((entry, index) => typeof entry === 'object' && entry.mode !== LINK ? [{ entry, path: changes[index]!.path }] : [])
  for (const args of files.length ? [['--no-filters'], []] : []) {
    const ids = (await lifecycleGitAsync(root, ['hash-object', ...args, '--stdin-paths'], hashPaths(files))).split(/\r?\n/)
    files.forEach(({ entry }, index) => entry.ids.push(ids[index]!))
  }
  // Where links cannot be made, Git checks one out as a file with its bytes.
  const linksAsFiles = files.length > 0 && changes.some(({ from }) => from === LINK) && (await runReadOnlyGitAsync(root, ['config', '--bool', 'core.symlinks'])).stdout.trim() === 'false'
  const unread = new Map<string, string>()
  const literal: Array<{ index: number; raw: string }> = []
  const standings = found.map((entry, index) => {
    if (typeof entry === 'string') return entry
    const change = changes[index]!, { from, head, to, blob } = change, { mode, ids } = entry
    const is = (other: string): boolean => mode === other || process.platform === 'win32' && mode !== LINK && other !== LINK && other !== ABSENT
    if (is(to) && ids[0] === blob) return 'saved'
    const file = mode !== LINK && from !== LINK && from !== ABSENT && (is(from) || is(to))
    if (ids.includes(head) && (file || is(from) || from === LINK && linksAsFiles)) return 'head'
    if (file) {
      if (/^[ \t]/.test(change.path)) literal.push({ index, raw: ids[0]! })
      else unread.set(change.path, head)
    }
    return 'other'
  })
  // Git's cat-file --batch strips spaces and tabs before a path. Give those names as a separate argument.
  for (const { index, raw } of literal) {
    const { path, head } = changes[index]!
    const bytes = await gitBytes(root, ['cat-file', '--filters', `--path=${path}`, head], '')
    if (blobIdOf(bytes, head.length === 64 ? 'sha256' : 'sha1') === raw) standings[index] = 'head'
  }
  if (!unread.size) return standings
  // What Git writes for a file need not read as HEAD's again: one committed with mixed line endings, which its attributes
  // now convert. Such a file is HEAD's when it has the very bytes Git writes.
  const { read } = await readConvertedAsync(root, unread, [...unread.keys()])
  const written = new Set(read.filter(({ held }) => held).map(({ path }) => path))
  return standings.map((standing, index) => written.has(changes[index]!.path) ? 'head' : standing)
}

/**
 * Writes the saved files over a fresh checkout of the save's base: every path whose saved bytes, permissions or kind
 * differ from the checkout's tree is written as saved, and every path the save does not have is removed. Only HEAD's
 * version is replaced: what someone put there since (a bring back cut short, then used) stays, and is in `kept`. A file
 * goes in whole (written beside it, then renamed), with its permissions. `written` has every other such path, those a
 * bring back cut short wrote included.
 */
async function writeSavedFiles(git: ReturnType<typeof repositoryGit>, root: string, fromTree: string, toTree: string): Promise<{ written: string[]; kept: string[] }> {
  const fields = (await git(['diff-tree', '-r', '-z', '--no-renames', fromTree, toTree])).split('\0').filter(Boolean)
  const changes: SavedChange[] = []
  for (let index = 0; index + 1 < fields.length; index += 2) {
    // ":<old mode> <new mode> <old id> <new id> <status>", then the path. A save holds files and links, so a submodule, an
    // empty folder in a worktree, reads as removed: its folder stays.
    const change = /^:(?!160000 0)(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) [A-Z]/.exec(fields[index]!)
    if (change && change[2] !== '160000') changes.push({ path: fields[index + 1]!, from: change[1]!, to: change[2]!, head: change[3]!, blob: change[4]! })
  }
  const kept = new Set<string>()
  const standings = new Map((await standingOf(root, changes)).map((standing, index) => [changes[index]!, standing]))
  const writes: SavedChange[] = [], blocked: SavedChange[] = []
  for (const [change, standing] of standings) {
    const { path, to } = change
    if (to !== ABSENT) { if (standing === 'other') blocked.push(change); else if (standing !== 'saved') writes.push(change); continue }
    if (standing === 'other') kept.add(path)
    if (standing !== 'head') continue
    await unlink(join(root, path)).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
    // Folders the removal emptied go too, up to the worktree's top.
    for (let folder = dirname(path); folder !== '.' && folder !== ''; folder = dirname(folder)) {
      try { await rmdir(join(root, folder)) } catch { break }
    }
  }
  // Asked again: a link or a file above one of these may be gone now.
  for (const [index, standing] of (await standingOf(root, blocked)).entries()) {
    if (standing === 'other') kept.add(blocked[index]!.path)
    else if (standing !== 'saved') writes.push(blocked[index]!)
  }
  // `.gitattributes` go last: until all others are written, HEAD's tell a bring back that goes on after a stop what Git wrote.
  const attributes = (path: string): number => Number(basename(path).toLowerCase() === '.gitattributes')
  writes.sort((a, b) => attributes(a.path) - attributes(b.path))
  const out = writes.length ? await gitBytes(root, ['cat-file', '--batch'], writes.map((write) => write.blob).join('\n') + '\n') : Buffer.alloc(0)
  let position = 0
  for (const write of writes) {
    const end = out.indexOf(0x0a, position)
    const size = Number(out.subarray(position, end).toString('latin1').split(' ')[2])
    const data = out.subarray(end + 1, end + 1 + size)
    position = end + 1 + size + 1
    const target = join(root, write.path)
    await mkdir(dirname(target), { recursive: true })
    const existing = await lstat(target).catch(() => undefined)
    // A folder in its place goes only when it is empty (a submodule's, say).
    if (existing?.isDirectory() && !await rmdir(target).then(() => true, () => false)) { kept.add(write.path); continue }
    if (write.to === LINK) {
      if (existing?.isDirectory() === false) await unlink(target).catch(() => undefined)
      await symlink(data.toString(), target)
      continue
    }
    const mode = write.to === '100755' ? 0o755 : 0o644
    const temporary = `${target}.mousse-${randomBytes(4).toString('hex')}`
    await writeFile(temporary, data, { flag: 'wx', mode })
    await chmod(temporary, mode)
    await rename(temporary, target)
  }
  return { written: changes.map(({ path }) => path).filter((path) => !kept.has(path)), kept: [...kept] }
}

/**
 * Finishes the deletes of this profile's `sweeping` records (a stop cut them short): each under its owner's thread lease
 * (`lease`, which returns its release, or undefined when the thread is busy), and the repository's while Git's
 * registration goes. One that cannot finish now stays `sweeping` and is tried again at the next start or run.
 */
export async function finishSweepsAsync(list: WorktreeList, owns: (record: WorktreeRecord) => boolean, lease: (record: WorktreeRecord) => Promise<(() => void) | undefined>): Promise<Array<{ record: WorktreeRecord; outcome: SweepOutcome }>> {
  const outcomes: Array<{ record: WorktreeRecord; outcome: SweepOutcome }> = []
  for (const record of await list.list()) {
    if (record.state.kind !== 'sweeping' || !owns(record)) continue
    const release = await lease(record)
    if (!release) { outcomes.push({ record, outcome: { kept: 'The thread is in use' } }); continue }
    try {
      const current = await list.get(record.id)
      if (current?.state.kind === 'sweeping') outcomes.push({ record, outcome: await finishSweepAsync({ list, record: current }) })
    } catch (error) {
      outcomes.push({ record, outcome: { kept: (error as Error).message } })
    } finally { release() }
  }
  return outcomes
}

export type ReleaseOutcome = { released: true } | { saved: WorktreeRecord } | { kept: string }

/**
 * Whether a save holds nothing but the commit its worktree was made on, read from the save itself: nothing staged (its
 * staged tree is the commit's), no file added, removed or with another mode, and each file whose bytes differ from the
 * commit's is the commit's once Git converts it as it does on adding it (line endings, say). That is read in the
 * worktree at `path`, still there, with its filter drivers only when `filters` allows them. A file Git was told to
 * assume unchanged and that was edited differs, so its save is kept.
 */
async function saveHoldsOnlyItsCommit(path: string, commonDir: string, save: WorktreeSave, filters: boolean): Promise<boolean> {
  const git = repositoryGit(commonDir)
  const [tree, base, staged] = (await git(['rev-parse', `${save.commit}^{tree}`, `${save.commit}^1^{tree}`, `${save.commit}^2^{tree}`])).split(/\r?\n/)
  if (staged !== base) return false
  if (tree === base) return true
  const fields = (await git(['diff-tree', '-r', '-z', '--no-renames', base!, tree!])).split('\0').filter(Boolean)
  const changed: Array<{ path: string; blob: string }> = []
  for (let index = 0; index + 1 < fields.length; index += 2) {
    // ":<old mode> <new mode> <old id> <new id> <status>", then the path.
    const change = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/.exec(fields[index]!)
    if (!change || change[5] !== 'M' || change[1] !== change[2] || change[1] === '120000' || change[1] === '160000') return false
    changed.push({ path: fields[index + 1]!, blob: change[3]! })
  }
  const ids = (await withDrivers(filters, path, () => lifecycleGitAsync(path, ['hash-object', '--stdin-paths'], hashPaths(changed), LISTING_MAX_BUFFER))).split(/\r?\n/)
  return changed.every((entry, index) => ids[index] === entry.blob)
}

/**
 * Takes away a worktree Mousse made that nobody claimed (one prepared for a new thread, or one a pull request start made
 * before it failed), now, the way every worktree leaves: saved, then deleted against the save (`sweepWorktreeAsync`).
 * `untouched` is the caller's check that the folder holds nothing but the commit it was made on, run once the save is
 * made: a folder it finds touched stays as it is (`kept`). Whether there is work to keep is read from the save itself
 * ({@link saveHoldsOnlyItsCommit}, with the checkout's filter drivers when `filters` allows them): when it holds nothing
 * but the commit and nothing was written into the folder while it was deleted (the save is the one made), the save and
 * the record go too (`released`), and the caller drops the branch it made for it. Otherwise the save stays, its work
 * kept (`saved`), as it does for a release a stop cut short after the save. One whose folder is already gone with no save
 * has its registration and record dropped (`released`). `stillDue` runs right before the folder is renamed aside. The
 * caller holds the thread's lease, when there is a thread, and the repository's.
 */
export async function releaseUnusedWorktreeAsync(input: { list: WorktreeList; path: string; commonDir: string; filters: boolean; untouched: () => Promise<string | undefined>; stillDue: () => string | undefined }): Promise<ReleaseOutcome> {
  const { list } = input
  const record = await list.atPath(input.path)
  if (!record || record.state.kind === 'lost' || (record.state.kind === 'live' || record.state.kind === 'trimmed') && !await present(input.path)) {
    // Its folder is gone (deleted outside Mousse, or a release a stop cut short after the delete): nothing to save.
    if (await present(input.path)) return { kept: 'The worktree has no record on the worktree list' }
    const unregistered = await unregisterDeletedAsync({ commonDir: input.commonDir, path: input.path, place: 'cleanup' })
    if ('kept' in unregistered) return unregistered
    if (record) await list.forget(record.id)
    return { released: true }
  }
  // Saved already, or being deleted against its save (a release a stop cut short): the save stays.
  if (record.state.kind === 'saved') return { saved: record }
  if (record.state.kind === 'sweeping') {
    const finished = await finishSweepAsync({ list, record, repositoryHeld: true })
    if ('saved' in finished) return finished
    return { kept: 'kept' in finished ? finished.kept : 'cannot' in finished ? finished.cannot : 'The worktree changed since it was checked' }
  }
  let made: string | undefined
  let holdsNothing = false
  const swept = await sweepWorktreeAsync({
    list, record, repositoryHeld: true, stillDue: input.stillDue,
    afterSave: async (save) => {
      made = save.commit
      const touched = await input.untouched()
      if (!touched) holdsNothing = await saveHoldsOnlyItsCommit(input.path, input.commonDir, save, input.filters)
      return touched
    }
  })
  if ('cannot' in swept) return { kept: swept.cannot }
  if ('kept' in swept) return swept
  if ('restored' in swept) return { kept: 'The worktree changed since it was checked' }
  const saved = swept.saved
  if (!holdsNothing || saved.state.kind !== 'saved' || saved.state.save.commit !== made) return { saved }
  await dropSave(saved.state.commonDir, saved.state.save)
  await list.forget(saved.id)
  return { released: true }
}
