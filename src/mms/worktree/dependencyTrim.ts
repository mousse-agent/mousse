import { randomBytes } from 'node:crypto'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { plainFs, plainFsPromises } from '../data/plainFs'
import { readOnlyGitAsync } from '../git/readOnlyGit'
import { LISTING_MAX_BUFFER } from '../git/runGitProcess'
import { assertLifecyclePathAsync } from '../lifecycle/ResourceLifecycleStore'
import { mayDeleteInAsync } from '../lifecycle/verifiedDelete'
import { IGNORED_LISTING_ARGS, parseIgnoredListing } from './ignoredContent'
import { disconnectedWorktreeFolder } from './worktreeLayout'

const { lstat, readdir, readFile, realpath, rename, rm, rmdir, unlink } = plainFsPromises
const { readFileSync, unlinkSync } = plainFs

/**
 * Trimming an unused worktree: deleting the dependency and build folders a build makes again, while the worktree stays
 * where it is and stays usable. Only folders of the catalogue (`REBUILDABLE`) that Git ignores entirely are trimmed, never
 * through a link, and never on another drive or mount (rule 3 of `docs/plans/storage-cleanup.md`).
 *
 * A folder is renamed aside in its own folder first and then deleted, so a turn that starts meanwhile finds it gone
 * rather than half deleted, and on Windows a folder with an open file fails the rename and is tried at the next run.
 * The renamed folders are written to a journal before the rename, so one a crash left behind is deleted by the next run.
 */

/** A kind of folder a build or an install makes again. All that is given must hold. */
interface Rebuildable {
  /** What it is called, in lower case. */
  names?: readonly string[]
  /** A file directly in it that says what it is. */
  holds?: string
  /** How that file starts. */
  signature?: string
  /** One of these is beside it: the project file it is made from. */
  beside?: readonly string[]
  /** An entry directly in it that the tool does not put there, so a person or an agent did: the folder stays. */
  unless?: (entry: string) => boolean
  /**
   * What a person or an agent keeps in it, at any depth, by its name and those `beside` it: the folder stays. Left out for
   * a folder with a name only its tool uses, which nobody takes for a place to keep things.
   */
  work?: (entry: string, beside: ReadonlySet<string>) => boolean
  /** Folders in it, at any depth, that the tool alone fills, with files of any name: nothing in them is `work`. */
  own?: RegExp
  /** The folders in it that go even then, when nothing in them is `work`. */
  parts?: RegExp
}

/** Settings, keys, databases, documents and uploads: work wherever they are. Windows itself leaves a Thumbs.db. */
const PERSONAL = new RegExp(`^(?!thumbs\\.db$)(${[
  '\\.env.*|.*\\.env|\\.(npmrc|netrc|pypirc|pgpass)|(.*\\.)?local(\\..*)?|(credentials|secrets?)\\.(json|ya?ml|toml|ini|txt)',
  'id_(rsa|dsa|ecdsa|ed25519)|.*\\.(pem|key|p12|pfx|jks|keystore|gpg|kdbx)',
  '.*\\.(db3?|sqlite3?|duckdb|mdb|sql)',
  '.*\\.(ipynb|docx?|xlsx?|pptx?|od[ts])|uploads?|pyvenv\\.cfg'
].join('|')})$`, 'i')
/** Notes, scripts and logs. Agents keep theirs in build folders because Git ignores those. Not a licence, and not CMake's own two. */
const NOTES = /^(?!cmakecache\.txt$|install_manifest|ofl\.|.*(licen[cs]e|copying|copyright|notices?\b)).*\.(md|txt|sh|log|csv|patch|diff|bak)$/i
const personalOrNotes = (entry: string): boolean => PERSONAL.test(entry) || NOTES.test(entry)
/** What a package or a site brings along: its readme and changelog, what it tells robots, and what Next writes of a page beside it. */
const SHIPPED = /^(readme\b.*|changelog\b.*|(robots|humans|ads|app-ads|security|llms(-full)?)\.txt|__next\..*)$/i
const personalOrNotesInSite = (entry: string, beside: ReadonlySet<string>): boolean =>
  personalOrNotes(entry) && !SHIPPED.test(entry) && !(/\.txt$/i.test(entry) && beside.has(entry.replace(/\.txt$/i, '.html')))
/** Deeper in, these are as often parts of the program: `strategies/local.js`, `routes/uploads/index.js`. */
const PROGRAM = /^(local|uploads?)(\.(d\.)?[cm]?[jt]sx?(\.map)?)?$/i
const UPLOADS = /^uploads?$/i
const COMPILED = /\.([cm]?[jt]sx?|map|class|pyc)$/i
/** Packages as installed, which hold files of any name. */
const PACKAGES = /^(node_modules|site-packages|dist-packages)$/i
/** Cargo's folders in `target`: the two usual profiles, and one per platform built for. */
const CARGO = /^(debug|release|doc|(x86_64|aarch64|i\d86|arm\w*|thumb\w*|riscv\w*|wasm32)-[\w-]+)$/i
const CARGO_FILES = /^(package|tmp|cachedir\.tag|\.rustc_info\.json|\.rustdoc_fingerprint\.json|\.future-incompat-report\.json)$/i
const PYTHON = /^(bin|include|lib|lib64|scripts|share|etc|man|pyvenv\.cfg|cachedir\.tag|\.gitignore|\.lock)$/i
const GRADLE = ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts']

/**
 * The folders a trim deletes without asking, so each is one a build or an install really makes again. The first that fits
 * decides. Left out on purpose, as names people also use for things nothing makes again: `.cache` (downloads, recorded
 * answers) and `coverage`. A project can add its own names.
 */
const REBUILDABLE: readonly Rebuildable[] = [
  { names: ['node_modules', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.nox'] },
  { names: ['.next', '.nuxt', '.svelte-kit', '.parcel-cache', '.vite', '.angular'], beside: ['package.json'] },
  // Nuxt's and Nitro's; the name alone could be anyone's.
  { names: ['.output'], holds: 'nitro.json', beside: ['package.json'], work: personalOrNotesInSite },
  // `turbo link` keeps its settings there.
  { names: ['.turbo'], beside: ['package.json'], unless: (entry) => entry.toLowerCase() === 'config.json' },
  { names: ['out', 'dist', 'build'], beside: ['package.json'], work: personalOrNotesInSite },
  { names: ['target'], beside: ['Cargo.toml'], unless: (entry) => !CARGO.test(entry) && !CARGO_FILES.test(entry), work: personalOrNotes, own: /^(build|deps|incremental|\.fingerprint|package|bundle)$/i, parts: CARGO },
  { names: ['target'], beside: ['pom.xml'], work: personalOrNotes, own: /^((test-)?classes|generated-.*|.*-reports|reports|site|apidocs|dependency|META-INF|WEB-INF)$/i },
  { names: ['build'], beside: [...GRADLE, 'pubspec.yaml'], work: personalOrNotes, own: /^(intermediates|generated|resources|reports|.*-results|logs|mapping|sdk-dependencies|docs|ios|macos|linux|windows|web|flutter_assets)$/i },
  // A Gradle home kept in the project holds its settings and passwords.
  { names: ['.gradle'], beside: GRADLE, unless: (entry) => /^(gradle\.properties|init\..*)$/i.test(entry) },
  { names: ['.build'], beside: ['Package.swift'] },
  { names: ['.dart_tool'], beside: ['pubspec.yaml'] },
  { holds: 'CMakeCache.txt', beside: ['CMakeLists.txt'], work: personalOrNotes, own: /^(CMakeFiles|Testing|_deps|_CPack_Packages|vcpkg_installed)$/i },
  // A Python environment, when a file beside it says what was installed. One without is somebody's only list of it, and
  // one with more in it than Python puts there has a project or an edited checkout (`src`) inside.
  { holds: 'pyvenv.cfg', beside: ['requirements.txt', 'pyproject.toml', 'Pipfile', 'setup.py'], unless: (entry) => !PYTHON.test(entry) },
  // The tool that made it says it is a cache (https://bford.info/cachedir/).
  { holds: 'CACHEDIR.TAG', signature: 'Signature: 8a477f597d28d172789f06886806bc55', work: personalOrNotes }
]
/** A folder renamed aside for deletion: `<name>.mousse-trim-<12 hex>` (a catalogue folder, or a project's own). */
const ASIDE = /^[^/\\]+\.mousse-trim-[0-9a-f]{12}$/i
/** Folders read at the same time, looking for what must stay. */
const READERS = 8
/** Folders named in one Git command, which on Windows takes 32,767 characters. */
const GIT_FOLDERS = 100
const foldCase = process.platform === 'win32' || process.platform === 'darwin'

/**
 * One folder to trim, relative to the worktree with `/`; `link` when it is a link or junction, which loses only itself.
 * `named`: a person named this folder, so it goes with the checkouts in it.
 */
export interface TrimFolder { folder: string; link: boolean; named?: true }
export interface TrimCheck { folders: TrimFolder[]; skipped: Array<{ folder: string; reason: string }> }

const nameOf = (folder: string): string => foldCase ? basename(folder).toLowerCase() : basename(folder)
const present = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false)

async function holdsFile(path: string, signature = ''): Promise<boolean> {
  try {
    const stat = await lstat(path)
    return stat.isFile() && (!signature || stat.size < 64 * 1024 && (await readFile(path, 'latin1')).startsWith(signature))
  } catch { return false }
}

/** What `folder` (relative to `root`) is in the catalogue; undefined when nothing says it is made again. */
async function rebuildable(root: string, folder: string): Promise<Rebuildable | undefined> {
  const path = join(root, folder)
  for (const kind of REBUILDABLE) {
    if (kind.names && !kind.names.includes(nameOf(folder))) continue
    if (kind.holds && !await holdsFile(join(path, kind.holds), kind.signature)) continue
    if (kind.beside && !(await Promise.all(kind.beside.map((file) => present(join(dirname(path), file))))).includes(true)) continue
    return kind
  }
  return undefined
}

/** What counts as `work` in `folder` when it is one of the `parts` of the folder it is in. */
async function partOf(root: string, folder: string): Promise<Rebuildable | undefined> {
  const whole = await rebuildable(root, dirname(folder))
  return whole?.parts?.test(nameOf(folder)) ? { work: whole.work, own: whole.own } : undefined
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

const isGit = (name: string): boolean => name === '.git' || foldCase && name.toLowerCase() === '.git'

/**
 * What nothing makes again in the folder at `top`, at any depth and in any packages in it: a Git checkout (a clone, or a
 * submodule's or worktree's `.git` file), or what `kind` calls `work`. Links are not followed: only the link would go.
 */
async function keptIn(top: string, kind: Rebuildable | undefined): Promise<{ at: string; checkout: boolean } | undefined> {
  const pending = [{ folder: top, tool: false, uploads: false }]
  let found: { at: string; checkout: boolean } | undefined
  const read = async ({ folder, tool, uploads }: typeof pending[number]): Promise<void> => {
    // One that went meanwhile holds nothing; one that cannot be read may hold anything.
    const entries = await readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error })
    if (entries.some(({ name }) => isGit(name))) { found = { at: folder, checkout: true }; return }
    const work = tool ? undefined : kind?.work
    const beside = new Set(work && entries.map(({ name }) => name))
    for (const entry of entries) {
      const { name } = entry, inside = entry.isDirectory()
      if (work && (uploads ? !inside && !COMPILED.test(name) : work(name, beside) && !PROGRAM.test(name))) found ??= { at: join(folder, name), checkout: false }
      if (inside) pending.push({ folder: join(folder, name), tool: tool || PACKAGES.test(name) || Boolean(kind?.own?.test(name)), uploads: uploads || UPLOADS.test(name) })
    }
  }
  while (pending.length && !found) await Promise.all(pending.splice(-READERS).map(read))
  return found
}

/**
 * Why `folder` (relative to `root`) may not be trimmed now, or what it is. It must be a linked `node_modules`, or a real folder Git
 * listed whole (`whole`) on the worktree's device, with no link between it and the worktree. A folder other than
 * `node_modules` (build output, or a project's own name) with a `.git` directly in it is a checkout of its own (a
 * gh-pages worktree, say). One with a checkout or somebody's work further down (`keptIn`) stays too, but for its `parts`,
 * and goes only when a person `named` the folder. Without `deep`, further down is not looked at.
 */
async function problem(root: string, folder: string, whole: boolean, rootDevice: number, { named, deep = true }: { named?: boolean; deep?: boolean } = {}): Promise<{ reason: string; parts?: string[] } | { link: boolean }> {
  const path = resolve(root, folder)
  try { await assertLifecyclePathAsync(root, dirname(path)) } catch { return { reason: `A folder above ${folder} is a link` } }
  let stat
  try { stat = await lstat(path) } catch { return { reason: `${folder} is gone` } }
  if (stat.isSymbolicLink()) return nameOf(folder) === 'node_modules' ? { link: true } : { reason: `${folder} is a link` }
  // Git lists a folder with a trailing `/` only when it ignores all of it; without one, it saw a link or a file there.
  if (!stat.isDirectory() || !whole) return { reason: `${folder} is not a folder Git ignores whole` }
  if (stat.dev !== rootDevice) return { reason: `${folder} is on another drive or mount` }
  if (!await mayDeleteInAsync(path)) return { reason: `Mousse may not delete files in ${folder}` }
  try {
    const entries = await readdir(path), beside = new Set(entries)
    if (entries.some(isGit)) return { reason: `${folder} is a Git checkout` }
    const kind = await rebuildable(root, folder) ?? await partOf(root, folder)
    const theirs = entries.find((entry) => kind?.unless?.(entry) || kind?.work?.(entry, beside))
    const found = theirs !== undefined ? { at: join(path, theirs), checkout: false } : named || !deep ? undefined : await keptIn(path, kind)
    if (!found) return { link: false }
    const reason = found.checkout ? `${relative(root, found.at).split(sep).join('/')} is a Git checkout` : `${folder} also holds ${relative(path, found.at).split(sep).join('/')}`
    return { reason, parts: entries.filter((entry) => kind?.parts?.test(entry)).map((entry) => `${folder}/${entry}`) }
  } catch { return { reason: `${folder} could not be read` } }
}

/**
 * The folders of `worktree` a trim would delete now: those of Git's ignored listing (`--directory`, so a folder is listed
 * whole only when Git ignores all of it) that the catalogue has (`REBUILDABLE`), with nothing in them tracked, each checked
 * as `problem` says. A linked `node_modules` counts too, and only the link would go; any other link is left, as no build
 * makes it again. `extra`: the project's own folder names (Settings → Storage → Extra folders to trim), which count at any
 * depth when Git ignores the whole folder. Not `deep`: a quick look for a list, never for a delete, which leaves out what is
 * further down in each folder.
 */
export async function checkTrimFolders(worktree: string, mounts: readonly string[] | undefined, extra: readonly string[] = [], deep = true): Promise<TrimCheck> {
  const listed = parseIgnoredListing(await readOnlyGitAsync(worktree, [...IGNORED_LISTING_ARGS], LISTING_MAX_BUFFER))
  const extraNames = new Set(extra.map(nameOf))
  const candidates: Array<{ folder: string; whole: boolean; named: boolean }> = []
  for (const entry of listed) {
    const folder = entry.replace(/\/$/, '')
    const whole = entry.endsWith('/')
    if (!folder || !whole && nameOf(folder) !== 'node_modules') continue
    const named = whole && extraNames.has(nameOf(folder))
    if (named || await rebuildable(worktree, folder)) candidates.push({ folder, whole, named })
  }
  const result: TrimCheck = { folders: [], skipped: [] }
  if (!candidates.length) return result
  const mounted = await holdsMount(worktree, mounts)
  if (mounted) return { folders: [], skipped: candidates.map(({ folder }) => ({ folder, reason: mounted })) }
  // Git lists a folder whole only when nothing in it is tracked; asked again, so a forced add is never trimmed.
  let tracked: string[] = []
  for (let at = 0; at < candidates.length; at += GIT_FOLDERS) {
    const folders = candidates.slice(at, at + GIT_FOLDERS).map(({ folder }) => `:(literal)${folder}`)
    tracked = tracked.concat((await readOnlyGitAsync(worktree, ['ls-files', '-z', '--', ...folders], LISTING_MAX_BUFFER)).split('\0').filter(Boolean))
  }
  const rootDevice = (await lstat(worktree)).dev
  // A folder that stays may add its parts to the end.
  for (const { folder, whole, named } of candidates) {
    if (tracked.some((path) => path === folder || path.startsWith(`${folder}/`))) { result.skipped.push({ folder, reason: `${folder} has tracked files` }); continue }
    const found = await problem(worktree, folder, whole, rootDevice, { named, deep })
    if ('link' in found) { result.folders.push({ folder, link: found.link, ...(named ? { named } : {}) }); continue }
    result.skipped.push({ folder, reason: found.reason })
    for (const part of found.parts ?? []) candidates.push({ folder: part, whole: true, named: false })
  }
  return result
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
  for (const { folder, link, named } of folders) {
    const found = await problem(root, folder, !link, rootDevice, { named })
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
    try { stat = await lstat(aside) } catch { if (!await disconnectedWorktreeFolder(aside)) journal.remove(aside); continue }
    if (!ASIDE.test(basename(aside)) || stat.isSymbolicLink() || !stat.isDirectory()) { journal.remove(aside); continue }
    try { await deleteAside(aside, journal); deleted += 1 } catch { /* Tried again at the next run. */ }
  }
  return deleted
}

/**
 * What a later turn in the worktree is told: which folders went, when, and after how many days unused, or why otherwise.
 * `lowDiskGb`: its drive had less than this many GB free. `cacheGb`: rebuildable folders together were over this many GB.
 */
export interface TrimNote { trimmedAt: string; days: number; folders: string[]; lowDiskGb?: number; cacheGb?: number }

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
  const why = note.lowDiskGb !== undefined ? `the drive had less than ${note.lowDiskGb} GB free`
    : note.cacheGb !== undefined ? `rebuildable folders were over the ${note.cacheGb} GB limit`
    // Days 0: the person trimmed it from Settings → Storage.
    : note.days > 0 ? `it was unused for ${note.days} ${note.days === 1 ? 'day' : 'days'}` : 'it was trimmed from Settings → Storage'
  return `Storage cleanup removed ${list} from this worktree on ${day} because ${why}; reinstall dependencies before building.`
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
