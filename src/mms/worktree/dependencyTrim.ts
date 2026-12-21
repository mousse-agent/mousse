import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { lstat, readFile, realpath, rename, rm, rmdir, unlink } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { readOnlyGitAsync } from '../git/readOnlyGit'
import { LISTING_MAX_BUFFER } from '../git/runGitProcess'
import { assertLifecyclePathAsync } from '../lifecycle/ResourceLifecycleStore'
import { measureTree, type Measurement } from '../lifecycle/diskMeasure'
import { IGNORED_LISTING_ARGS, parseIgnoredListing } from './ignoredContent'

/**
 * Trimming an unused worktree: deleting the dependency and build folders a build makes again, while the worktree stays
 * where it is and stays usable. Only drop-list folders that Git ignores entirely are trimmed, never through a link, and
 * never on another drive or mount (rule 3 of `docs/plans/storage-cleanup.md`).
 *
 * A folder is renamed aside in its own folder first and then deleted, so a turn that starts meanwhile finds it gone
 * rather than half deleted, and on Windows a folder with an open file fails the rename and is tried at the next run.
 * The renamed folders are written to a journal before the rename, so one a crash left behind is deleted by the next run.
 */

/** Trimmed at any depth. */
const ALWAYS = new Set(['node_modules'])
/** Trimmed only with this project file beside them, where the folder is a build's output. */
const BESIDE: ReadonlyMap<string, string> = new Map([['out', 'package.json'], ['dist', 'package.json'], ['build', 'package.json'], ['target', 'Cargo.toml']])
/** A folder renamed aside for deletion: `<name>.mousse-trim-<12 hex>`. */
const ASIDE = /^(node_modules|out|dist|build|target)\.mousse-trim-[0-9a-f]{12}$/i
const foldCase = process.platform === 'win32' || process.platform === 'darwin'

/** One folder to trim, relative to the worktree with `/`; `link` when it is a link or junction, which loses only itself. */
export interface TrimFolder { folder: string; link: boolean }
export interface TrimCheck { folders: TrimFolder[]; skipped: Array<{ folder: string; reason: string }> }

function dropListed(entry: string): boolean {
  const name = basename(entry)
  const key = foldCase ? name.toLowerCase() : name
  return ALWAYS.has(key) || BESIDE.has(key)
}

/**
 * Mount points as `/proc/self/mountinfo` lists them (Linux), which also shows bind mounts that `lstat` cannot tell
 * apart. Undefined elsewhere. Throws when the table cannot be read on Linux, so nothing is trimmed without it.
 */
export async function readMountPoints(platform: NodeJS.Platform = process.platform): Promise<string[] | undefined> {
  if (platform !== 'linux') return undefined
  const table = await readFile('/proc/self/mountinfo', 'utf8')
  return table.split('\n').filter(Boolean).map((line) => (line.split(' ')[4] ?? '').replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8)))).filter(Boolean)
}

/**
 * Why nothing in the worktree at `root` may be trimmed: on Linux, a mount anywhere inside it (strictly below its real
 * root), which a bind mount above a folder would otherwise hide from the folder's own checks. Undefined otherwise.
 */
async function holdsMount(root: string, mounts: readonly string[] | undefined): Promise<string | undefined> {
  if (!mounts) return undefined
  const real = await realpath(root)
  return mounts.some((mount) => mount.startsWith(real + sep)) ? 'The worktree holds a mount' : undefined
}

/**
 * Why `folder` (relative to `root`) may not be trimmed now, or what it is. It must be a link, or a real folder Git
 * listed whole (`whole`) on the worktree's device, with no link between it and the worktree. A build output folder
 * (`out`, `dist`, `build`, `target`) with a `.git` directly in it is a checkout of its own (a gh-pages worktree, say).
 */
async function problem(root: string, folder: string, whole: boolean, rootDevice: number): Promise<{ reason: string } | { link: boolean }> {
  const path = resolve(root, folder)
  try { await assertLifecyclePathAsync(root, dirname(path)) } catch { return { reason: `A folder above ${folder} is a link` } }
  let stat
  try { stat = await lstat(path) } catch { return { reason: `${folder} is gone` } }
  if (stat.isSymbolicLink()) return { link: true }
  // Git lists a folder with a trailing `/` only when it ignores all of it; without one, it saw a link or a file there.
  if (!stat.isDirectory() || !whole) return { reason: `${folder} is not a folder Git ignores whole` }
  if (stat.dev !== rootDevice) return { reason: `${folder} is on another drive or mount` }
  if (BESIDE.has(foldCase ? basename(folder).toLowerCase() : basename(folder)) && await lstat(join(path, '.git')).then(() => true, () => false)) return { reason: `${folder} is a Git checkout` }
  return { link: false }
}

/**
 * The folders of `worktree` a trim would delete now: the drop-list entries of Git's ignored listing (`--directory`, so a
 * folder is listed whole only when Git ignores all of it), with nothing in them tracked, each checked as `problem` says.
 * `node_modules` counts at any depth; `out`, `dist` and `build` with a `package.json` beside them; `target` with a
 * `Cargo.toml` beside it. A link Git lists by that name counts too, and only the link would go. `extra`: the project's
 * own folder names, which count at any depth when Git ignores the whole folder.
 */
export async function checkTrimFolders(worktree: string, mounts: readonly string[] | undefined, extra: readonly string[] = []): Promise<TrimCheck> {
  const listed = parseIgnoredListing(await readOnlyGitAsync(worktree, [...IGNORED_LISTING_ARGS], LISTING_MAX_BUFFER))
  const extraNames = new Set(extra.map((name) => foldCase ? name.toLowerCase() : name))
  const candidates: Array<{ folder: string; whole: boolean }> = []
  for (const entry of listed) {
    const folder = entry.replace(/\/$/, '')
    if (!folder) continue
    // A project's own names (Settings → Storage → Extra folders to trim) count at any depth, but only as whole folders.
    if (extraNames.has(foldCase ? basename(folder).toLowerCase() : basename(folder)) && !dropListed(folder)) {
      if (entry.endsWith('/')) candidates.push({ folder, whole: true })
      continue
    }
    if (!dropListed(folder)) continue
    const name = foldCase ? basename(folder).toLowerCase() : basename(folder)
    const besideFile = BESIDE.get(name)
    if (besideFile && !existsSync(join(worktree, dirname(folder), besideFile))) continue
    candidates.push({ folder, whole: entry.endsWith('/') })
  }
  const result: TrimCheck = { folders: [], skipped: [] }
  if (!candidates.length) return result
  const mounted = await holdsMount(worktree, mounts)
  if (mounted) return { folders: [], skipped: candidates.map(({ folder }) => ({ folder, reason: mounted })) }
  // Git lists a folder whole only when nothing in it is tracked; asked again, so a forced add is never trimmed.
  const tracked = (await readOnlyGitAsync(worktree, ['ls-files', '-z', '--', ...candidates.map(({ folder }) => `:(literal)${folder}`)], LISTING_MAX_BUFFER)).split('\0').filter(Boolean)
  const rootDevice = (await lstat(worktree)).dev
  for (const { folder, whole } of candidates) {
    if (tracked.some((path) => path === folder || path.startsWith(`${folder}/`))) { result.skipped.push({ folder, reason: `${folder} has tracked files` }); continue }
    const found = await problem(worktree, folder, whole, rootDevice)
    if ('reason' in found) result.skipped.push({ folder, reason: found.reason })
    else result.folders.push({ folder, link: found.link })
  }
  return result
}

/** The space the folders hold, as removing them frees it (`measureTree` in reclaim mode), within one time budget. A link holds none. */
export async function measureTrimFolders(root: string, folders: readonly TrimFolder[], budgetMs: number, measure: typeof measureTree = measureTree): Promise<Pick<Measurement, 'bytes' | 'files' | 'estimated' | 'partial'>> {
  const total = { bytes: 0, files: 0, estimated: false, partial: false }
  const deadline = Date.now() + budgetMs
  for (const { folder, link } of folders) {
    if (link) continue
    const left = deadline - Date.now()
    if (left <= 0) { total.partial = true; break }
    const measured = await measure(resolve(root, folder), { mode: 'reclaim', budgetMs: left })
    total.bytes += measured.bytes; total.files += measured.files
    total.estimated ||= measured.estimated; total.partial ||= measured.partial
  }
  return total
}

/**
 * Folders renamed aside and not yet deleted, in `<lifecycle>/storage-cleanup/trim-pending.json`. Written before each
 * rename, so a crash at any point leaves every renamed folder listed for the next run.
 */
export class TrimJournal {
  constructor(private readonly path: string) {}

  list(): string[] {
    try {
      const value = JSON.parse(readFileSync(this.path, 'utf8')) as { pending?: unknown }
      return Array.isArray(value.pending) ? value.pending.filter((entry): entry is string => typeof entry === 'string') : []
    } catch { return [] }
  }

  private write(pending: readonly string[]): void {
    if (pending.length) atomicWriteJsonSync(this.path, { schemaVersion: 1, pending })
    else { try { unlinkSync(this.path) } catch { /* Absent already. */ } }
  }

  add(path: string): void { this.write([...new Set([...this.list(), path])]) }
  remove(path: string): void { this.write(this.list().filter((entry) => entry !== path)) }
}

/** Where storage cleanup keeps the journal of a profile whose lifecycle folder is `lifecycleRoot`. */
export function trimJournalPath(lifecycleRoot: string): string {
  return join(lifecycleRoot, 'storage-cleanup', 'trim-pending.json')
}

/**
 * Renames each folder aside in its own folder, or removes the link. Call it while nothing can start in the worktree (the
 * thread's lease is held): the checks run again right before each rename, and `inUse` (why the worktree is in use now,
 * or undefined) stops the rest. A folder whose rename fails (on Windows, a file in it is open) is skipped until the next run.
 */
export async function moveTrimFoldersAside(root: string, folders: readonly TrimFolder[], journal: TrimJournal, mounts: readonly string[] | undefined, inUse: () => string | undefined = () => undefined): Promise<{ moved: Array<{ folder: string; aside: string }>; links: string[]; skipped: Array<{ folder: string; reason: string }> }> {
  const result = { moved: [] as Array<{ folder: string; aside: string }>, links: [] as string[], skipped: [] as Array<{ folder: string; reason: string }> }
  const rootDevice = (await lstat(root)).dev
  const mounted = await holdsMount(root, mounts)
  if (mounted) return { ...result, skipped: folders.map(({ folder }) => ({ folder, reason: mounted })) }
  for (const { folder, link } of folders) {
    const found = await problem(root, folder, !link, rootDevice)
    const busy = inUse()
    if (busy) { result.skipped.push({ folder, reason: busy }); break }
    if ('reason' in found) { result.skipped.push({ folder, reason: found.reason }); continue }
    if (found.link !== link) { result.skipped.push({ folder, reason: `${folder} changed since check` }); continue }
    const path = resolve(root, folder)
    if (link) {
      // A junction or a link to a folder is removed as a folder on Windows; what it names is left alone.
      try {
        try { await unlink(path) } catch (error) { if (!['EPERM', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; await rmdir(path) }
      } catch (error) { result.skipped.push({ folder, reason: `${folder} could not be removed: ${(error as Error).message}` }); continue }
      result.links.push(folder)
      continue
    }
    const aside = join(dirname(path), `${basename(path)}.mousse-trim-${randomBytes(6).toString('hex')}`)
    try { journal.add(aside) } catch (error) { result.skipped.push({ folder, reason: `${folder} was not moved: ${(error as Error).message}` }); continue }
    try { await rename(path, aside) }
    catch (error) {
      try { journal.remove(aside) } catch { /* A path that is not there is dropped by the next run. */ }
      const code = (error as NodeJS.ErrnoException).code ?? ''
      result.skipped.push({ folder, reason: ['EBUSY', 'EPERM', 'EACCES'].includes(code) ? `Files in ${folder} are in use` : `${folder} could not be moved: ${(error as Error).message}` })
      continue
    }
    result.moved.push({ folder, aside })
  }
  return result
}

/**
 * Deletes a folder renamed aside, without following links (`fs.rm` removes a link itself), and takes it off the journal
 * once it is gone. One that only partly goes stays on the journal for the next run.
 */
export async function deleteAside(aside: string, journal: TrimJournal): Promise<void> {
  await rm(aside, { recursive: true, force: true, maxRetries: 3 })
  journal.remove(aside)
}

/** Deletes what a run that stopped left renamed aside. Only a real folder with a trim name is touched; returns how many went. */
export async function deleteTrimLeftovers(journal: TrimJournal): Promise<number> {
  let deleted = 0
  for (const aside of journal.list()) {
    let stat
    try { stat = await lstat(aside) } catch { journal.remove(aside); continue }
    if (!ASIDE.test(basename(aside)) || stat.isSymbolicLink() || !stat.isDirectory()) { journal.remove(aside); continue }
    try { await deleteAside(aside, journal); deleted += 1 } catch { /* Tried again at the next run. */ }
  }
  return deleted
}

/** What a later turn in the worktree is told: which folders went, when, and after how many days unused. */
export interface TrimNote { trimmedAt: string; days: number; folders: string[] }

export function trimNotePath(lifecycleRoot: string, taskId: string): string {
  return join(lifecycleRoot, 'storage-cleanup', `${taskId}.trimmed.json`)
}

/** Adds the folders of this trim to a note not yet given, so two trims before the next turn are told as one. */
export function writeTrimNote(lifecycleRoot: string, taskId: string, note: TrimNote): void {
  const path = trimNotePath(lifecycleRoot, taskId)
  let earlier: string[] = []
  try { const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<TrimNote>; if (Array.isArray(value.folders)) earlier = value.folders.filter((entry) => typeof entry === 'string') } catch { /* No earlier note. */ }
  atomicWriteJsonSync(path, { ...note, folders: [...new Set([...earlier, ...note.folders])] })
}

const NAMED_FOLDERS = 3

/** The sentence for a note. */
export function trimNoteText(note: TrimNote): string {
  const names = note.folders.slice(0, NAMED_FOLDERS)
  const more = note.folders.length - names.length
  const list = more > 0 ? `${names.join(', ')} and ${more} more` : names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] ?? ''
  const day = Number.isFinite(Date.parse(note.trimmedAt)) ? new Date(note.trimmedAt).toISOString().slice(0, 10) : 'an earlier day'
  // Days 0: the person trimmed it from Settings → Storage.
  const why = note.days > 0 ? `because it was unused for ${note.days} ${note.days === 1 ? 'day' : 'days'}` : 'from Storage settings'
  return `Storage cleanup removed ${list} from this worktree on ${day} ${why}; reinstall dependencies before building.`
}

/** The note for the thread's next turn, once: it is deleted as it is read. Undefined when there is none. */
export function takeTrimNote(lifecycleRoot: string, taskId: string): string | undefined {
  const path = trimNotePath(lifecycleRoot, taskId)
  let note: TrimNote
  try { note = JSON.parse(readFileSync(path, 'utf8')) as TrimNote } catch { return undefined }
  try { unlinkSync(path) } catch { return undefined }
  if (!Array.isArray(note.folders) || !note.folders.length || typeof note.days !== 'number') return undefined
  return trimNoteText(note)
}
