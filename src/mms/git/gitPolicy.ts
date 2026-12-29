import { AsyncLocalStorage } from 'node:async_hooks'
import { realpathSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { runAsync, runSync, step } from '../actions/steps'
import { getMousseHomeDir } from '../data/paths'
import { cachedGitFolder } from './gitFolderCache'
import { isGitDirectory, isGitDirectoryAsync, stripInheritedGitEnv, withGitConfigEnv } from './gitEnv'
import { GIT_NULL_DEVICE, NO_HOOKS_PATH } from './gitNullDevice'
import { timeGitChild, timeGitSync } from '../diagnostics/turnBoundary'
import { gitEnvFor, gitFile } from './gitExecutable'
import { spawnGitSync, spawnGit } from './gitSpawn'

/**
 * The central check for the Git (and `gh`) commands Mousse itself runs. It never applies to commands an
 * agent runs in its own shell; the permission mode governs those.
 *
 * The rule:
 * - Mousse may change what it owns: worktrees under the Mousse home, `mousse/*` branches and `refs/mousse/*`.
 * - Any other change happens only when the user clearly asked for it: a chat or CLI request, or a button
 *   whose label says exactly what happens. The request travels with the command as a {@link UserAction}.
 * - Everything else is refused: deny by default. Reads come from an allowlist.
 *
 * Ref, remote and config writes are never allowed because of where a command runs: an owned folder only
 * covers its own files, index and HEAD. A `commit` in an owned worktree whose HEAD is on a user's branch
 * writes that branch, so it needs the user's request.
 *
 * Commands that redirect Git elsewhere (`-C`, `--git-dir`, `--work-tree`, a `-c` outside a small set that
 * only turns things off) are refused whatever they do, and so are `gc`, `prune`, `worktree prune` and
 * `reflog expire`, which can delete what nothing else keeps.
 *
 * A command the rule does not allow is refused with a {@link GitPolicyError} and logged. `MOUSSE_GIT_POLICY=log`
 * goes back to only logging it, for diagnosing a caller that is refused by mistake.
 */

/** What a protocol method, or a command, needs from Git. Ordered from least to most. */
export type GitAccess = 'none' | 'read' | 'owned' | 'userRequested'

const ACCESS_RANK: Record<GitAccess, number> = { none: 0, read: 1, owned: 2, userRequested: 3 }

/** The user's request behind a Git change Mousse makes for them. */
export interface UserAction {
  /** Where they asked: a button or menu item, the CLI, a chat message, or another of their computers (a bridge dispatch). */
  via: 'button' | 'cli' | 'chat' | 'device'
  /** What they asked for: the button's label, the CLI command, or the request in their words. */
  label: string
}

export function userAction(via: UserAction['via'], label: string): UserAction {
  return { via, label }
}

function isUserAction(value: unknown): value is UserAction {
  const action = value as Partial<UserAction> | null | undefined
  return Boolean(action && (action.via === 'button' || action.via === 'cli' || action.via === 'chat' || action.via === 'device') && typeof action.label === 'string' && action.label.trim())
}

export type GitPolicyMode = 'log' | 'refuse'

/** `log` only when `MOUSSE_GIT_POLICY=log`; anything else refuses. */
export function gitPolicyMode(): GitPolicyMode {
  return process.env.MOUSSE_GIT_POLICY?.trim().toLowerCase() === 'log' ? 'log' : 'refuse'
}

export interface GitCommandRequest {
  executable?: 'git' | 'gh'
  cwd: string
  /** The command as the caller wrote it, without the `-c` settings `repoPrograms` adds. */
  args: readonly string[]
  /** Standard input, for `update-ref --stdin`. */
  stdin?: string
  /** The environment the caller sets explicitly (a private `GIT_INDEX_FILE`, for one). */
  env?: NodeJS.ProcessEnv
  userRequested?: UserAction
  /**
   * The runner adds `--no-optional-locks` and `diff.autoRefreshIndex=false` (Mousse's own commands, see
   * `withoutRepoPrograms`), so `status` and `diff` cannot write the index.
   */
  lockFree?: boolean
}

export interface GitDecision {
  /** What the command needs. */
  access: GitAccess
  allowed: boolean
  /** Why it needs that, or why it is refused. */
  reason: string
}

/** Rethrows a refusal of the central check, so a caller that treats a failed Git run as an answer never swallows it. */
export function rethrowGitPolicyError(error: unknown): void {
  if (error instanceof GitPolicyError) throw error
}

export class GitPolicyError extends Error {
  constructor(readonly decision: GitDecision, readonly command: string) {
    super(`Mousse does not run "${command}" here: ${decision.reason}.`)
    this.name = 'GitPolicyError'
  }
}

// ---------------------------------------------------------------------------------------------------------
// Owned places

const extraOwnedRoots = new Set<string>()

/** For tests and embedders: treat `path` as owned, like the Mousse home. Returns the undo. */
export function registerOwnedGitRoot(path: string): () => void {
  extraOwnedRoots.add(resolve(path))
  return () => { extraOwnedRoots.delete(resolve(path)) }
}

// ---------------------------------------------------------------------------------------------------------
// What the check reads

/** What `git` printed, or null when it could not be run. */
type GitRead = { status: number | null; stdout: string } | null

/**
 * Everything the check reads from the disk or from Git. {@link decideGitCommand} reads through the current
 * reader: {@link SYNC_READS} reads at once; {@link decideGitCommandAsync} runs the same decision against a
 * reader that only answers what was read beforehand without blocking, so both decide the same way.
 */
interface CheckReads {
  /** `realpathSync.native`, or null when it fails. */
  realpath(path: string): string | null
  isGitDirectory(path: string): boolean
  /** Git run in `cwd`, `gitDir` named as `GIT_DIR` when set. */
  git(cwd: string, args: readonly string[], gitDir: string | undefined): GitRead
  /** {@link git} of `rev-parse --absolute-git-dir`, kept between checks while what it rests on is unchanged (`gitFolderCache.ts`). */
  gitFolder(cwd: string, gitDir: string | undefined, routing: string): GitRead
}

const GIT_FOLDER_ARGS = ['rev-parse', '--absolute-git-dir'] as const

/** The Git folder of `cwd`, read through the cache (both ways, so the sync and async checks share it). */
function gitFolderOf(cwd: string, gitDir: string | undefined, routing: string, signal?: AbortSignal) {
  return cachedGitFolder(cwd, gitDir, routing, step(() => SYNC_READS.git(cwd, GIT_FOLDER_ARGS, gitDir), () => readGitAsync(cwd, GIT_FOLDER_ARGS, gitDir, signal)))
}

function readGitEnv(gitDir: string | undefined): NodeJS.ProcessEnv {
  return withGitConfigEnv({ ...stripInheritedGitEnv(process.env), ...(gitDir ? { GIT_DIR: gitDir } : {}), GIT_OPTIONAL_LOCKS: '0' })
}

const READ_GIT_TIMEOUT_MS = 10_000

const SYNC_READS: CheckReads = {
  realpath(path) {
    try { return realpathSync.native(path) } catch { return null }
  },
  isGitDirectory,
  git(cwd, args, gitDir) {
    const result = timeGitSync(() => spawnGitSync(gitFile(), ['-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: READ_GIT_TIMEOUT_MS, env: gitEnvFor(readGitEnv(gitDir)) }))
    return result.error ? null : { status: result.status, stdout: result.stdout }
  },
  gitFolder(cwd, gitDir, routing) {
    return runSync(gitFolderOf(cwd, gitDir, routing))
  }
}

/** {@link SYNC_READS}'s `git` without blocking: the same command, time limit and answer. */
function readGitAsync(cwd: string, args: readonly string[], gitDir: string | undefined, signal?: AbortSignal): Promise<GitRead> {
  return new Promise((settle) => {
    const child = timeGitChild(() => spawnGit(gitFile(), ['-c', 'core.fsmonitor=false', ...args], { cwd, windowsHide: true, env: gitEnvFor(readGitEnv(gitDir)), stdio: ['ignore', 'pipe', 'ignore'], signal }))
    const chunks: Buffer[] = []
    let failed = false
    const timer = setTimeout(() => { failed = true; child.kill() }, READ_GIT_TIMEOUT_MS)
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.on('error', () => { failed = true })
    child.on('close', (code) => {
      clearTimeout(timer)
      settle(failed ? null : { status: code, stdout: Buffer.concat(chunks).toString('utf8') })
    })
  })
}

let reads: CheckReads = SYNC_READS

/** Thrown by the async check's reader for an answer it does not have yet; never escapes {@link decideGitCommandAsync}. */
class NotReadYet {
  constructor(readonly key: string, readonly read: () => Promise<unknown>) {}
}

/**
 * `work`, or a rejection with `signal`'s reason as soon as it aborts. A file call already started cannot be
 * stopped: it finishes in the background and its answer is dropped.
 */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work
  if (signal.aborted) {
    work.catch(() => undefined)
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((settle, reject) => {
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(settle, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/** One read of the async check: its key in the answers, and how to read it (again) without blocking. */
interface CheckRead {
  key: string
  read(signal: AbortSignal | undefined): Promise<unknown>
  /** Always starts a Git process, so it is never read ahead on a guess (see {@link decideGitCommandAsync}). */
  spawns?: boolean
}

const CHECK_READS = {
  realpath: (path: string): CheckRead => ({ key: `realpath\0${path}`, read: (signal) => untilAborted(realpath(path).catch(() => null), signal) }),
  isGitDirectory: (path: string): CheckRead => ({ key: `gitdir\0${path}`, read: (signal) => untilAborted(isGitDirectoryAsync(path), signal) }),
  git: (cwd: string, args: readonly string[], gitDir: string | undefined): CheckRead => ({ key: `git\0${cwd}\0${gitDir ?? ''}\0${args.join('\0')}`, read: (signal) => readGitAsync(cwd, args, gitDir, signal), spawns: true }),
  gitFolder: (cwd: string, gitDir: string | undefined, routing: string): CheckRead => ({ key: `gitfolder\0${cwd}\0${gitDir ?? ''}\0${routing}`, read: (signal) => untilAborted(runAsync(gitFolderOf(cwd, gitDir, routing, signal)), signal) })
}

/** A reader that answers from `answers`, and asks for anything else to be read first. Every read it answers is added to `used`. */
function replayReads(answers: Map<string, unknown>, used: Map<string, CheckRead>, signal: AbortSignal | undefined): CheckReads {
  const answer = <T>(needed: CheckRead): T => {
    if (!answers.has(needed.key)) throw new NotReadYet(needed.key, () => needed.read(signal))
    used.set(needed.key, needed)
    return answers.get(needed.key) as T
  }
  return {
    realpath: (path) => answer(CHECK_READS.realpath(path)),
    isGitDirectory: (path) => answer(CHECK_READS.isGitDirectory(path)),
    git: (cwd, args, gitDir) => answer(CHECK_READS.git(cwd, args, gitDir)),
    gitFolder: (cwd, gitDir, routing) => answer(CHECK_READS.gitFolder(cwd, gitDir, routing))
  }
}

/** `GIT_DIR` for a command Mousse runs inside a Git directory it named itself (see `gitDirectoryEnv`). */
function ownGitDirectory(cwd: string): string | undefined {
  return reads.isGitDirectory(cwd) ? resolve(cwd) : undefined
}

/**
 * The real path of `path`, or of its nearest existing ancestor with the rest appended. `realpathSync.native`
 * expands Windows 8.3 short names (`RUNNER~1`), which plain `realpathSync` keeps, so both sides of a
 * containment check are in the same long form.
 */
export function canonicalGitPath(path: string): string {
  const absolute = resolve(path)
  const missing: string[] = []
  for (let current = absolute; ; current = dirname(current)) {
    const real = reads.realpath(current)
    if (real !== null) return missing.length ? join(real, ...missing.reverse()) : real
    if (dirname(current) === current) return absolute
    missing.push(current.slice(dirname(current).length).replace(/^[\\/]+/, ''))
  }
}

function contains(root: string, path: string): boolean {
  const [a, b] = process.platform === 'win32' || process.platform === 'darwin' ? [root.toLowerCase(), path.toLowerCase()] : [root, path]
  return b === a || b.startsWith(a.endsWith(sep) ? a : a + sep)
}

function ownedRoots(): string[] {
  return [getMousseHomeDir(), ...extraOwnedRoots].map(canonicalGitPath)
}

/** Whether `path` is inside the Mousse home (or another owned root), compared as real long paths. */
export function isOwnedPath(path: string): boolean {
  if (!path || !isAbsolute(path)) return false
  const real = canonicalGitPath(path)
  return ownedRoots().some((root) => contains(root, real))
}

/** `refs/mousse/*` and `mousse/*` branches, also on a remote, and the branches a {@link withOwnedBranches} scope names. */
export function isOwnedRef(ref: string): boolean {
  const name = ref.replace(/^\+/, '')
  if (/^refs\/mousse\//i.test(name) || /^refs\/heads\/mousse\//i.test(name)) return true
  return ownedBranchScope.getStore()?.has(name) === true
}

const ownedBranchScope = new AsyncLocalStorage<ReadonlySet<string>>()

/**
 * Runs `work` with `branches` (full names, without `refs/heads/`) counted as Mousse's, for Git commands it runs itself.
 * Only for a branch Mousse's own records show it made, or a new name Git will create only if it is free. Whatever the name, the person's
 * prefix or one the title model picked, the branch is then judged as a `mousse/` branch is.
 */
export function withOwnedBranches<T>(branches: readonly string[], work: () => T): T {
  const outer = ownedBranchScope.getStore()
  return ownedBranchScope.run(new Set([...(outer ?? []), ...branches.map((name) => `refs/heads/${name}`)]), work)
}

/**
 * A read the check itself runs (a symbolic ref's target, a config value), with nothing it inherited that
 * could send it elsewhere. Null when Git could not be run.
 */
function readGit(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): GitRead {
  return reads.git(cwd, args, env?.GIT_DIR ? env.GIT_DIR : ownGitDirectory(cwd))
}

/** Whether `extensions.worktreeConfig` is already on, so per-worktree settings stay out of the shared config. */
function worktreeConfigOn(cwd: string, env?: NodeJS.ProcessEnv): boolean {
  return readGit(cwd, ['config', '--bool', '--get', 'extensions.worktreeConfig'], env)?.stdout.trim() === 'true'
}

/**
 * Where `ref` points in the repository of `cwd`, following symbolic refs to the end: the ref itself when it
 * is not symbolic or does not exist, its final target when it is, `detached` for a HEAD that is not
 * symbolic, and null when Git cannot tell. Runs `git symbolic-ref`, a read, with nothing it inherited that
 * could send it elsewhere.
 */
function finalRef(cwd: string, ref: string, env?: NodeJS.ProcessEnv): string | null {
  const result = readGit(cwd, ['symbolic-ref', '-q', ref], env)
  if (!result) return null
  if (result.status === 0) return result.stdout.trim() || null
  // Exit 1: not a symbolic ref (or none at all), so a write lands on the ref itself.
  if (result.status === 1) return ref === 'HEAD' ? 'detached' : ref
  return null
}

// ---------------------------------------------------------------------------------------------------------
// Parsing

/** Global options that send Git to another repository, work tree or program. */
const REDIRECTS = new Set(['-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix', '--bare'])

/** Global options that change nothing about where Git works or what it may write. */
const HARMLESS_GLOBALS = new Set([
  '--no-pager', '-P', '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs',
  '--no-optional-locks', '--no-replace-objects', '--no-lazy-fetch', '--no-advice', '--version', '-v', '--help', '-h'
])

const NULL_DEVICES = new Set([GIT_NULL_DEVICE, NO_HOOKS_PATH, '/dev/null', 'NUL'])

/**
 * `-c` settings a caller may pass: each only turns something off, checks more, or restores line-ending
 * data. Anything else (`push.default`, `fetch.prune`, `core.worktree`, a remote's URL) could widen or
 * redirect what the command names.
 */
const ALLOWED_SETTINGS: ReadonlyArray<readonly [RegExp, (value: string) => boolean]> = [
  [/^core\.fsmonitor$/, (value) => value === 'false'],
  // A snapshot store's isolation (`hiddenStore.ts`): no attributes file, no untracked cache, no automatic collection.
  [/^core\.attributesfile$/, (value) => NULL_DEVICES.has(value)],
  [/^core\.untrackedcache$/, (value) => value === 'false'],
  // A private index Mousse writes is never split, so it leaves no shared index file behind (`provenDiscard.ts`).
  [/^core\.splitindex$/, (value) => value === 'false'],
  [/^gc\.auto$/, (value) => value === '0'],
  // Mousse's own commands never start Git's automatic housekeeping (`MOUSSE_GIT_CONFIG`).
  [/^maintenance\.auto$/, (value) => value === 'false'],
  [/^fetch\.writecommitgraph$/, (value) => value === 'false'],
  [/^core\.hookspath$/, (value) => NULL_DEVICES.has(value)],
  [/^core\.excludesfile$/, (value) => NULL_DEVICES.has(value)],
  [/^hook\..+\.enabled$/, (value) => value === 'false'],
  [/^filter\..+\.(clean|smudge|process)$/, (value) => value === ''],
  [/^filter\..+\.required$/, () => true],
  [/^core\.(quotepath|autocrlf|eol|safecrlf|symlinks)$/, () => true],
  // Windows: a worktree's files may be checked out past the 260-character path limit (Git for Windows only; elsewhere ignored).
  [/^core\.longpaths$/, (value) => value === 'true'],
  // A new worktree's files are written by parallel workers when Git's config does not say how many (`worktreeCheckout.ts`).
  [/^checkout\.workers$/, (value) => /^\d{1,3}$/.test(value)],
  // A snapshot's first exact index streams its new blobs into one pack instead of thousands of loose files, on Git 2.37 and later (`snapshots.ts`).
  [/^core\.bigfilethreshold$/, (value) => value === '1'],
  // Only restrictive values: `always` would open a protocol Git keeps closed by default.
  [/^protocol\.(.+\.)?allow$/, (value) => value === 'never' || value === 'user'],
  [/^credential\.interactive$/, (value) => value === 'false'],
  [/^(transfer|fetch|receive)\.fsckobjects$/, (value) => value === 'true'],
  [/^submodule\.recurse$/, (value) => value === 'false'],
  [/^diff\.(ignoresubmodules|submodule)$/, () => true],
  [/^diff\.autorefreshindex$/, (value) => value === 'false'],
  [/^status\.submodulesummary$/, (value) => value === 'false'],
  [/^safe\.barerepository$/, (value) => value === 'explicit']
]

function allowedSetting(pair: string): boolean {
  const equals = pair.indexOf('=')
  const key = (equals < 0 ? pair : pair.slice(0, equals)).toLowerCase()
  const value = equals < 0 ? 'true' : pair.slice(equals + 1)
  return ALLOWED_SETTINGS.some(([pattern, ok]) => pattern.test(key) && ok(value))
}

interface Parsed {
  sub: string | undefined
  rest: string[]
  problem?: string
  /** `--no-optional-locks` was given. */
  noOptionalLocks?: boolean
  /** `-c` settings given, keys lowercased. */
  settings?: Map<string, string>
}

function parseGlobals(args: readonly string[]): Parsed {
  let index = 0
  let noOptionalLocks = false
  const settings = new Map<string, string>()
  while (index < args.length && args[index]!.startsWith('-')) {
    const arg = args[index]!
    const name = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
    if (arg === '-c') {
      const pair = args[index + 1] ?? ''
      if (!allowedSetting(pair)) return { sub: undefined, rest: [], problem: `it sets "${pair.split('=')[0]}" for one command, which could change what the command does` }
      const equals = pair.indexOf('=')
      settings.set((equals < 0 ? pair : pair.slice(0, equals)).toLowerCase(), equals < 0 ? 'true' : pair.slice(equals + 1))
      index += 2
      continue
    }
    if (arg === '--no-optional-locks') noOptionalLocks = true
    if (REDIRECTS.has(name) || arg.startsWith('-C') || arg.startsWith('-c')) return { sub: undefined, rest: [], problem: `"${name}" points Git at another place` }
    if (!HARMLESS_GLOBALS.has(name)) return { sub: undefined, rest: [], problem: `"${name}" is not an option Mousse uses` }
    index += 1
  }
  return { sub: args[index], rest: args.slice(index + 1), noOptionalLocks, settings }
}

/** The positional arguments of `rest`, skipping options and the values of `withValue` options. */
function positionals(rest: readonly string[], withValue: ReadonlySet<string> = new Set()): string[] {
  const found: string[] = []
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!
    if (arg === '--') {
      found.push(...rest.slice(index + 1))
      break
    }
    if (arg.startsWith('-') && arg !== '-') {
      if (withValue.has(arg)) index += 1
      continue
    }
    found.push(arg)
  }
  return found
}

const has = (rest: readonly string[], ...flags: string[]): boolean =>
  rest.some((arg) => flags.includes(arg) || flags.some((flag) => flag.startsWith('--') && arg.startsWith(`${flag}=`)))

/** What a command changes. A command with nothing set only reads. */
interface Effect {
  /** Refs it writes, in full. */
  refs: string[]
  /** It writes refs nobody can list from the arguments (a plain fetch, a ref read from input that is missing). */
  unlistedRefs?: boolean
  /** It writes files or the index of the worktree it runs in. */
  worktree?: boolean
  /** It writes only the index (a private `GIT_INDEX_FILE` may stand in for it). */
  index?: boolean
  /** It moves the branch HEAD is on in that worktree (commit, merge, reset...). */
  headBranch?: boolean
  /** It points HEAD of that worktree somewhere else (checkout, switch). */
  head?: boolean
  /** Folders it creates, moves or removes; each must be owned. */
  paths?: string[]
  remote?: boolean
  /** It sends commits to a remote repository. */
  publishes?: boolean
  config?: boolean
  /** The config it writes is only the sections of the branches in `refs` (a branch rename moves `branch.<name>.*`). */
  branchConfig?: boolean
  /** A command Mousse never runs: it can delete what nothing else keeps. */
  banned?: string
  /** Its ref writes follow symbolic refs, so each ref is judged by where it finally points. */
  deref?: boolean
  /** It writes the worktree's own config (`config --worktree`), which only that worktree reads. */
  worktreeConfig?: boolean
  /** A sparse-checkout change: worktree config when `extensions.worktreeConfig` is on, else the shared config. */
  sparse?: boolean
}

const READ: Effect = { refs: [] }
const isRead = (effect: Effect): boolean =>
  !effect.refs.length && !effect.unlistedRefs && !effect.worktree && !effect.index && !effect.headBranch && !effect.head && !effect.paths?.length && !effect.remote && !effect.publishes && !effect.config && !effect.worktreeConfig && !effect.sparse && !effect.banned

/** Commands that only read, whatever their arguments. */
const READ_ONLY = new Set([
  'rev-parse', 'diff-index', 'diff-files', 'diff-tree', 'ls-files', 'ls-tree', 'log', 'show', 'cat-file', 'rev-list',
  'merge-base', 'for-each-ref', 'show-ref', 'check-ref-format', 'check-attr', 'check-ignore', 'check-mailmap', 'grep', 'blame',
  'annotate', 'name-rev', 'describe', 'version', 'count-objects', 'var', 'shortlog', 'range-diff', 'ls-remote', 'help', 'whatchanged',
  'archive', 'interpret-trailers', 'patch-id', 'cherry', 'show-branch', 'verify-commit', 'verify-tag', 'fsck',
  'get-tar-commit-id', 'column', 'stripspace', 'fmt-merge-msg', 'mailinfo', 'format-patch'
])

/** Commands that write objects only: nothing a user sees changes, and nothing is lost. */
const OBJECTS_ONLY = new Set(['commit-tree', 'mktree', 'mktag', 'merge-tree', 'unpack-objects', 'index-pack', 'pack-objects'])

/** Commands that change a worktree's files and the branch HEAD is on. */
const MOVES_BRANCH = new Set(['commit', 'merge', 'rebase', 'cherry-pick', 'revert', 'am', 'reset'])

function heads(names: readonly string[], prefix = 'refs/heads/'): string[] {
  return names.map((name) => (name.startsWith('refs/') ? name : `${prefix}${name}`))
}

function updateRefInput(stdin: string | undefined): { refs: string[]; head: boolean } | null {
  if (stdin === undefined) return null
  const refs: string[] = []
  let head = false
  for (const line of stdin.split(/[\n\0]/)) {
    const words = line.trim().split(/\s+/)
    const [command, ref, target, oldType, oldTarget] = words
    if (command === 'symref-update' && ref === 'HEAD' && words.length === 5 &&
      target?.startsWith('refs/heads/') && oldType === 'ref' && oldTarget?.startsWith('refs/heads/')) {
      head = true
      refs.push(target, oldTarget)
    } else if (command && ref && /^(update|create|delete|symref-update|symref-create|symref-delete)$/.test(command)) refs.push(ref)
  }
  return { refs, head }
}

const isObjectName = (value: string): boolean => /^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(value)

/**
 * A command's arguments as Git reads them: its options, with an operand given separately joined on as
 * `--flag=value` (so `--server-option --refmap=` is a server option, not a refmap), and its positionals, which
 * `--` ends the options for.
 */
function parseArgs(rest: readonly string[], withValue: ReadonlySet<string>): { options: string[]; positionals: string[] } {
  const options: string[] = []
  const found: string[] = []
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!
    if (arg === '--') {
      found.push(...rest.slice(index + 1))
      break
    }
    if (arg.startsWith('-') && arg !== '-') {
      if (withValue.has(arg)) options.push(`${arg}=${rest[++index] ?? ''}`)
      else options.push(arg)
      continue
    }
    found.push(arg)
  }
  return { options, positionals: found }
}

/** Shallow fetches move the repository's shallow boundary (`.git/shallow`), which no ref names. */
const SHALLOW_OPTIONS = ['--depth', '--deepen', '--shallow-since', '--shallow-exclude', '--unshallow', '--update-shallow']

function fetchEffect(rest: readonly string[]): Effect {
  const withValue = new Set(['--depth', '--deepen', '--shallow-since', '--shallow-exclude', '--refmap', '-j', '--jobs', '--negotiation-tip', '-o', '--server-option', '--filter', '--upload-pack', '--recurse-submodules-default', '--submodule-prefix'])
  const { options, positionals: [, ...refspecs] } = parseArgs(rest, withValue)
  const option = (...flags: string[]): boolean => has(options, ...flags)
  const refmaps = options.filter((arg) => arg.startsWith('--refmap=')).map((arg) => arg.slice('--refmap='.length))
  // An empty `--refmap=` narrows a fetch: the remote's configured refspecs then update no tracking ref next to the
  // refspecs given. Any other refmap names refs the arguments do not list.
  const widening = option('--prune', '-p', '--prune-tags', '-P', '--all', '--multiple', '--tags', '-t', '--upload-pack', '--update-head-ok', '-u') ||
    refmaps.some((value) => value !== '')
  // Without an empty refmap, whatever a refspec names (a ref, or even a commit by name) can also move the tracking
  // ref the remote's configured fetch refspecs map it to (Git's opportunistic update): those are in the config, not
  // the arguments. A fetch that follows submodules fetches inside them, where this command's refmap does not reach.
  const configured = !refmaps.includes('')
  const submodules = !(option('--no-recurse-submodules') || options.includes('--recurse-submodules=no'))
  const refs: string[] = []
  let unlisted = widening || configured || submodules || option(...SHALLOW_OPTIONS) || !option('--no-tags', '-n') || refspecs.length === 0
  for (const refspec of refspecs) {
    const spec = refspec.replace(/^\+/, '')
    const colon = spec.indexOf(':')
    if (colon < 0) {
      // A bare object name writes no ref (and with `--no-write-fetch-head`, not even FETCH_HEAD).
      if (!isObjectName(spec)) unlisted = true
      continue
    }
    if (spec.slice(colon + 1)) refs.push(spec.slice(colon + 1))
  }
  // A fetch writes through a symbolic destination: `refs/mousse/x` pointing at `refs/heads/main` moves `main`.
  return { refs, unlistedRefs: unlisted, deref: true }
}

function pushEffect(rest: readonly string[]): Effect {
  const withValue = new Set(['--repo', '--receive-pack', '--exec', '-o', '--push-option'])
  const [, ...refspecs] = positionals(rest, withValue)
  const widening = has(rest, '--all', '--branches', '--mirror', '--tags', '--follow-tags', '--delete', '-d', '--prune', '--receive-pack', '--exec', '--repo')
  const refs = refspecs.map((refspec) => {
    const spec = refspec.replace(/^\+/, '')
    const colon = spec.indexOf(':')
    return colon < 0 ? spec : spec.slice(colon + 1)
  })
  // A push publishes to the user's remote whatever the branch is called, so it is always theirs to ask for.
  // `-u` also writes branch.<name>.remote and .merge to the repository's config.
  return { refs, unlistedRefs: widening || refspecs.length === 0, publishes: true, config: has(rest, '-u', '--set-upstream') }
}

/** What the command runs with that decides whether `status` and `diff` write the index. */
interface IndexContext { optionalLocksOff: boolean; autoRefreshOff: boolean }

function gitEffect(sub: string, rest: readonly string[], stdin: string | undefined, context: IndexContext): Effect {
  if (READ_ONLY.has(sub)) return READ
  if (OBJECTS_ONLY.has(sub)) return READ
  switch (sub) {
    case 'status':
      // `git status` refreshes the index and writes it back unless optional locks are off.
      return context.optionalLocksOff ? READ : { refs: [], index: true }
    case 'diff':
      // So does `git diff` against the working tree, whenever stat data alone changed, unless the refresh is off.
      return context.autoRefreshOff || has(rest, '--cached', '--staged', '--no-index') ? READ : { refs: [], index: true }
    case 'gc':
    case 'prune':
      return { refs: [], banned: `"git ${sub}" can delete objects that only a reflog or a snapshot still reaches` }
    case 'hash-object':
      return READ
    case 'write-tree':
      // Records the index's cache tree back into the index.
      return { refs: [], index: true }
    case 'config': {
      if (rest.length === 4 && rest[0] === '--local' && rest[1] === '--rename-section' &&
        rest.slice(2).every((section) => section.startsWith('branch.'))) {
        return { refs: rest.slice(2).map((section) => `refs/heads/${section.slice('branch.'.length)}`), config: true, branchConfig: true }
      }
      const [first] = positionals(rest, new Set(['--file', '-f', '--blob', '--type', '--default', '--comment']))
      const reads = has(rest, '--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l', '--get-color', '--get-colorbool') || first === 'get' || first === 'list'
      const writes = has(rest, '--unset', '--unset-all', '--add', '--replace-all', '--rename-section', '--remove-section', '-e', '--edit') || ['set', 'unset', 'rename-section', 'remove-section', 'edit'].includes(first ?? '')
      const values = positionals(rest, new Set(['--file', '-f', '--blob', '--type', '--default', '--comment']))
      if (!writes && (reads || values.length <= 1)) return READ
      // `--worktree` writes `config.worktree` of the worktree it runs in, and only when `extensions.worktreeConfig`
      // is on (otherwise Git writes the repository's config, so that is checked separately by the caller's flow).
      if (has(rest, '--worktree') && !has(rest, '--file', '-f', '--global', '--system', '--local')) return { refs: [], worktreeConfig: true }
      return { refs: [], config: true }
    }
    case 'remote': {
      const [first] = positionals(rest)
      return first === undefined || first === 'show' || first === 'get-url' ? READ : { refs: [], remote: true, config: true, unlistedRefs: true }
    }
    case 'branch': {
      const withValue = new Set(['--format', '--sort', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--column', '-u', '--set-upstream-to'])
      const names = positionals(rest, withValue)
      if (has(rest, '-u', '--set-upstream-to', '--unset-upstream', '--edit-description')) return { refs: [], config: true }
      // Deleting a symbolic branch deletes the symbolic ref itself, never its target.
      if (has(rest, '-d', '-D', '--delete')) return { refs: heads(names, has(rest, '-r', '--remotes') ? 'refs/remotes/' : 'refs/heads/') }
      // A rename or copy also moves the branch's config section.
      if (has(rest, '-m', '-M', '--move', '-c', '-C', '--copy')) return { refs: heads(names), config: true, branchConfig: names.length === 2, unlistedRefs: names.length < 2 }
      if (!names.length || has(rest, '--list', '-l', '--show-current', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at')) return READ
      return { refs: heads(names.slice(0, 1)), config: has(rest, '--track', '-t'), deref: true }
    }
    case 'tag': {
      const names = positionals(rest, new Set(['-m', '-F', '--sort', '--format', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '-u', '--local-user', '--cleanup', '-n']))
      if (!names.length || has(rest, '-l', '--list', '-v', '--verify', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at')) return READ
      return { refs: heads(has(rest, '-d', '--delete') ? names : names.slice(0, 1), 'refs/tags/') }
    }
    case 'symbolic-ref': {
      const names = positionals(rest, new Set(['-m']))
      if (!has(rest, '-d', '--delete') && names.length < 2) return READ
      return names[0] === 'HEAD' ? { refs: [], head: true } : { refs: names.slice(0, 1) }
    }
    case 'update-ref': {
      // Without `--no-deref` an update or delete follows a symbolic ref and lands on its target.
      const deref = !has(rest, '--no-deref')
      if (has(rest, '--stdin')) {
        const input = updateRefInput(stdin)
        const perLine = stdin !== undefined && /(^|[\n\0])\s*option\s+no-deref/.test(stdin)
        return input ? { ...input, deref: deref && !perLine } : { refs: [], unlistedRefs: true }
      }
      const [ref] = positionals(rest, new Set(['-m']))
      if (!ref) return { refs: [], unlistedRefs: true }
      return ref === 'HEAD' ? { refs: [], headBranch: true } : { refs: [ref], deref }
    }
    case 'pack-refs': {
      // Moves loose refs into `packed-refs`, values unchanged; symbolic refs are never packed. Without `--include` it
      // packs every tag and, with `--all`, every ref; with it, only the refs its patterns match (`*` crosses `/`).
      const value = (arg: string, index: number): string | undefined => arg === '--include' ? rest[index + 1] : arg.startsWith('--include=') ? arg.slice('--include='.length) : undefined
      const includes = rest.flatMap((arg, index) => { const pattern = value(arg, index); return pattern === undefined ? [] : [pattern] })
      const known = rest.every((arg, index) => arg === '--include' || arg.startsWith('--include=') || rest[index - 1] === '--include' || arg === '--no-prune' || arg === '--prune')
      return known && includes.length ? { refs: includes } : { refs: [], unlistedRefs: true }
    }
    case 'reflog': {
      const [first] = positionals(rest)
      if (first === 'expire' || first === 'delete') return { refs: [], banned: `"git reflog ${first}" removes the only record of commits nothing else reaches` }
      return READ
    }
    case 'worktree': {
      const [action, ...more] = rest
      if (action === 'list') return READ
      if (action === 'prune') return { refs: [], banned: '"git worktree prune" forgets worktrees whose folders are only missing for now' }
      if (action === 'add') {
        const withValue = new Set(['-b', '-B', '--reason'])
        const [path] = positionals(more, withValue)
        const branch = more.findIndex((arg) => arg === '-b' || arg === '-B')
        return { refs: branch >= 0 && more[branch + 1] ? heads([more[branch + 1]!]) : [], paths: path ? [path] : [], unlistedRefs: !path }
      }
      if (['remove', 'move', 'lock', 'unlock', 'repair'].includes(action ?? '')) {
        const paths = positionals(more, new Set(['--reason']))
        return { refs: [], paths, unlistedRefs: !paths.length }
      }
      return { refs: [], unlistedRefs: true }
    }
    case 'fetch':
      return fetchEffect(rest)
    case 'push':
      return pushEffect(rest)
    case 'pull':
      return { refs: [], unlistedRefs: true, worktree: true, headBranch: true }
    case 'init': {
      const [path] = positionals(rest, new Set(['--template', '--separate-git-dir', '-b', '--initial-branch', '--object-format', '--ref-format', '--shared']))
      return { refs: [], paths: [path ?? '.'] }
    }
    case 'clone': {
      const [, path] = positionals(rest, new Set(['-o', '--origin', '-b', '--branch', '-u', '--upload-pack', '--reference', '--depth', '--template', '-c', '--config', '--filter', '--separate-git-dir', '-j', '--jobs']))
      return { refs: [], paths: path ? [path] : [], unlistedRefs: !path, config: has(rest, '-c', '--config') }
    }
    case 'checkout':
    case 'switch': {
      const created = rest.flatMap((arg, index) => (['-b', '-B', '-c', '-C', '--orphan'].includes(arg) && rest[index + 1] ? [rest[index + 1]!] : []))
      return { refs: heads(created), worktree: true, head: true, config: has(rest, '--track', '-t') }
    }
    case 'read-tree':
      // `-u` (with `-m` or `--reset`) also writes the files of the work tree it runs in.
      return has(rest, '-u') ? { refs: [], index: true, worktree: true } : { refs: [], index: true }
    case 'add':
    case 'update-index':
      return { refs: [], index: true }
    case 'sparse-checkout': {
      const [first] = positionals(rest)
      if (first === 'list' || first === 'check-rules') return READ
      // Rewrites the work tree, and writes `core.sparseCheckout`: to the worktree's own config once
      // `extensions.worktreeConfig` is on, and otherwise to the shared config (a linked worktree turns that on).
      return { refs: [], worktree: true, sparse: true }
    }
    case 'rm':
      return has(rest, '--cached') ? { refs: [], index: true } : { refs: [], worktree: true }
    case 'restore':
      return has(rest, '--staged', '-S') && !has(rest, '--worktree', '-W') ? { refs: [], index: true } : { refs: [], worktree: true }
    case 'apply':
      if (has(rest, '--check', '--stat', '--numstat', '--summary') && !has(rest, '--apply')) return READ
      return has(rest, '--cached') ? { refs: [], index: true } : { refs: [], worktree: true }
    case 'mv':
    case 'clean':
    case 'checkout-index':
      return { refs: [], worktree: true }
    case 'stash': {
      const [first] = positionals(rest)
      return first === 'list' || first === 'show' ? READ : { refs: ['refs/stash'], worktree: true }
    }
    case 'notes':
    case 'replace': {
      const [first] = positionals(rest)
      if (first === undefined || first === 'list' || first === 'show' || has(rest, '-l', '--list')) return READ
      return { refs: [], unlistedRefs: true }
    }
    case 'bundle': {
      const [action, file] = positionals(rest)
      if (action === 'list-heads' || action === 'verify') return READ
      return action === 'create' && file ? { refs: [], paths: [file] } : { refs: [], unlistedRefs: true }
    }
    case 'submodule': {
      const [first] = positionals(rest)
      return first === 'status' || first === 'summary' ? READ : { refs: [], unlistedRefs: true, worktree: true, config: true }
    }
    default:
      if (MOVES_BRANCH.has(sub)) return { refs: [], worktree: true, headBranch: true }
      // Deny by default: a command not listed here needs the user's request.
      return { refs: [], unlistedRefs: true, worktree: true, config: true }
  }
}

/**
 * Whether a GraphQL request only reads, from what follows `graphql`: GitHub takes those as a POST too. Its text must be
 * one `query`, given on the command line and nowhere else, without the words that start a change; each value is plain
 * text, never a file (`@…`).
 */
function ghGraphqlReads(args: readonly string[]): boolean {
  const queries: string[] = []
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]
    const value = args[++index]
    if (value === undefined) return false
    if (flag === '--hostname' || flag === '--jq') continue
    if (flag !== '-f' && flag !== '-F') return false
    const [, name, given] = /^(\w+)=([\s\S]*)$/.exec(value) ?? []
    if (!name || (flag === '-F' && given.startsWith('@'))) return false
    if (name === 'query') queries.push(given)
  }
  return queries.length === 1 && /^\s*query\b/.test(queries[0]) && !/\b(?:mutation|subscription)\b/i.test(queries[0])
}

/** `gh` commands that only read. Everything else (create, merge, close, clone, checkout, a POST) needs the user's request. */
function ghReads(args: readonly string[]): boolean {
  const [first, second] = args
  if (first === '--version' || first === 'version' || first === '--help') return true
  if (first === 'auth') return second === 'status'
  if (first === 'api') {
    const address = second === '--hostname' ? 3 : 1
    if (args[address] === 'graphql') return ghGraphqlReads(args.slice(address + 1))
    const method = args.findIndex((arg) => arg === '-X' || arg === '--method')
    const verb = method >= 0 ? args[method + 1]?.toUpperCase() : args.find((arg) => arg.startsWith('--method='))?.slice(9).toUpperCase()
    const fields = args.some((arg) => /^(-f|-F|--field|--raw-field|--input)(=|$)/.test(arg))
    return (verb === undefined || verb === 'GET') && !fields
  }
  if (first === 'repo') return second === 'view' || second === 'list'
  if (first === 'pr') return ['view', 'list', 'status', 'checks', 'diff'].includes(second ?? '')
  if (first === 'issue') return ['view', 'list', 'status'].includes(second ?? '')
  if (first === 'run' || first === 'release') return ['view', 'list'].includes(second ?? '')
  if (first === 'search') return true
  return false
}

// ---------------------------------------------------------------------------------------------------------
// Deciding

/** Private index files Mousse makes directly in a Git directory (the pending-changes snapshot). */
const OWNED_INDEX_IN_GIT_DIR = /^mousse-[\w.-]+\.index$/
/** Private index files Mousse makes in the Git directory's `mousse/` folder (turn snapshots, their exact bytes and filtered files, restore, preserve). */
const OWNED_INDEX_IN_MOUSSE_DIR = /^(snapshot-index|snapshot-exact-index|snapshot-filtered-index|(restore|preserve)-[\w.-]+\.index)$/

/**
 * A private index Mousse made: under the Mousse home, or one of its own index files in the Git directory of the
 * checkout the command runs in, for the primary checkout and a linked worktree alike (`.git/worktrees/<name>`,
 * which has no objects of its own). A checkout's own `index` never is.
 */
function isOwnedIndex(file: string, cwd: string, env: NodeJS.ProcessEnv): boolean {
  if (isOwnedPath(file)) return true
  const name = basename(file)
  const folder = dirname(file)
  const inGitDir = OWNED_INDEX_IN_GIT_DIR.test(name) ? folder : OWNED_INDEX_IN_MOUSSE_DIR.test(name) && basename(folder) === 'mousse' ? dirname(folder) : null
  if (!inGitDir) return false
  const gitDir = reads.gitFolder(cwd, env.GIT_DIR ? env.GIT_DIR : ownGitDirectory(cwd), REDIRECT_VARIABLES.map((key) => env[key] ?? '').join('\0'))
  if (!gitDir || gitDir.status !== 0) return reads.isGitDirectory(inGitDir)
  return canonicalGitPath(gitDir.stdout.trim()) === canonicalGitPath(inGitDir)
}

/** Variables that send Git to another repository, work tree, object store or index. */
const REDIRECT_VARIABLES = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']
/** Variables that point Git at other config files. Only the null device (no file) is accepted. */
const CONFIG_FILE_VARIABLES = ['GIT_CONFIG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']

/**
 * What the caller's own environment does, as the flags would: `refuse` for config a `-c` could not set,
 * `moved` for a redirect a change may not run under. Values the process itself inherited are the user's
 * and not judged here; `stripInheritedGitEnv` drops the ones that redirect.
 */
/**
 * A snapshot store Mousse keeps for a folder without Git of its own (`hiddenStore.ts`):
 * `<home>/project-data/<project>/snapshots.git` or `<home>/thread-snapshots/<thread>/snapshots.git`. It holds only
 * Mousse's snapshots, so its index, HEAD and refs are Mousse's, and its garbage is Mousse's to collect.
 */
export function isOwnedSnapshotStore(path: string): boolean {
  if (!isOwnedPath(path)) return false
  const real = canonicalGitPath(path)
  return basename(real) === 'snapshots.git' && ['project-data', 'thread-snapshots'].includes(basename(dirname(dirname(real))))
}

function environmentProblem(cwd: string, env: NodeJS.ProcessEnv): { refuse?: string; moved?: string; store?: string } {
  const own = (key: string): string | undefined => (env[key] !== undefined && env[key] !== process.env[key] ? env[key] : undefined)
  for (const key of CONFIG_FILE_VARIABLES) {
    const value = own(key)
    if (value !== undefined && !NULL_DEVICES.has(value)) return { refuse: `it sets ${key}, which points Git at other config` }
  }
  const settings: string[] = []
  // Entries the process inherited come first and are the user's; only those after them are the caller's.
  const count = Number(own('GIT_CONFIG_COUNT') ?? 0)
  const inherited = Number(process.env.GIT_CONFIG_COUNT ?? 0)
  for (let index = Number.isSafeInteger(inherited) ? inherited : 0; Number.isSafeInteger(count) && index < count; index++) settings.push(`${env[`GIT_CONFIG_KEY_${index}`] ?? ''}=${env[`GIT_CONFIG_VALUE_${index}`] ?? ''}`)
  const parameters = own('GIT_CONFIG_PARAMETERS')
  if (parameters) for (const match of parameters.matchAll(/'([^']*)'(?:=\s*'([^']*)')?/g)) settings.push(match[2] === undefined ? match[1]! : `${match[1]}=${match[2]}`)
  const bad = settings.find((pair) => !allowedSetting(pair))
  if (bad !== undefined) return { refuse: `it sets "${bad.split('=')[0]}" in the environment, which could change what the command does` }
  const ownGitDir = ownGitDirectory(cwd)
  // A snapshot store as `GIT_DIR`, with the folder the command runs in (or the store itself) as its work tree.
  const named = own('GIT_DIR')
  const store = named !== undefined && isOwnedSnapshotStore(resolve(cwd, named)) ? resolve(cwd, named) : undefined
  const workTree = own('GIT_WORK_TREE')
  const storeWorkTree = store !== undefined && workTree !== undefined && contains(canonicalGitPath(resolve(cwd, workTree)), canonicalGitPath(cwd))
  for (const key of REDIRECT_VARIABLES) {
    const value = own(key)
    if (value === undefined) continue
    // Naming the Git directory the command runs in is what `withoutRepoPrograms` does itself.
    if (key === 'GIT_DIR' && ownGitDir && resolve(cwd, value) === ownGitDir) continue
    if (key === 'GIT_DIR' && store) continue
    if (key === 'GIT_WORK_TREE' && storeWorkTree) continue
    return { moved: `it sets ${key}, which points Git at another place` }
  }
  return store ? { store } : {}
}

/**
 * What `request` needs, and whether it may run. Runs Git only to read where a symbolic ref points, for a
 * write to an owned ref or to the branch HEAD is on.
 */
export function decideGitCommand(request: GitCommandRequest): GitDecision {
  const requested = isUserAction(request.userRequested)
  const needUser = (reason: string): GitDecision => ({ access: 'userRequested', allowed: requested, reason: requested ? `the user asked: ${request.userRequested!.label}` : `${reason}, and the user did not ask for it` })

  if (request.executable === 'gh') {
    if (ghReads(request.args)) return { access: 'read', allowed: true, reason: 'a GitHub read' }
    return needUser('it changes something on GitHub or in the checkout')
  }

  const parsed = parseGlobals(request.args)
  if (parsed.problem) return { access: 'userRequested', allowed: false, reason: parsed.problem }
  if (!parsed.sub) return { access: 'read', allowed: true, reason: 'no command' }
  const env = request.env ?? {}
  const redirect = environmentProblem(request.cwd, env)
  const effect = gitEffect(parsed.sub, parsed.rest, request.stdin, {
    optionalLocksOff: Boolean(request.lockFree || parsed.noOptionalLocks || env.GIT_OPTIONAL_LOCKS === '0'),
    autoRefreshOff: Boolean(request.lockFree || parsed.settings?.get('diff.autorefreshindex') === 'false')
  })
  // Only Mousse's snapshots are in a snapshot store: collecting its garbage (after Mousse released the refs) loses nothing else.
  if (effect.banned && redirect.store && parsed.sub === 'gc') return { access: 'owned', allowed: true, reason: 'it collects the garbage of a snapshot store Mousse owns' }
  if (effect.banned) return { access: 'userRequested', allowed: false, reason: effect.banned }
  if (redirect.refuse) return { access: 'userRequested', allowed: false, reason: redirect.refuse }
  if (isRead(effect)) return { access: 'read', allowed: true, reason: 'a read' }
  // A read may name another repository (a scoped read does); a change may not.
  if (redirect.moved) return { access: 'userRequested', allowed: false, reason: redirect.moved }

  const cwdOwned = isOwnedPath(request.cwd)
  // In a snapshot store the index and HEAD are the store's; the files of its work tree are still the folder's.
  const repositoryOwned = cwdOwned || redirect.store !== undefined
  const problems: string[] = []
  // A rename of branches Mousse owns moves only their own config sections.
  if (effect.config && !(effect.branchConfig && effect.refs.length === 2 && effect.refs.every((ref) => isOwnedRef(ref)))) problems.push('it writes the repository\'s config')
  if (effect.remote) problems.push('it changes a remote')
  if (effect.publishes) problems.push('it pushes to a remote')
  if (effect.sparse) {
    if (!worktreeConfigOn(request.cwd, env)) problems.push('it writes the repository\'s config (sparse checkout without extensions.worktreeConfig)')
    else if (!cwdOwned) problems.push('it writes the config of a worktree Mousse does not own')
  }
  if (effect.unlistedRefs) problems.push('it writes refs it does not name')
  // An owned ref that is symbolic is judged by its target: `refs/mousse/x` -> `refs/heads/main` writes `main`.
  const written = effect.refs.map((ref) => {
    if (!effect.deref || !isOwnedRef(ref) || !ref.startsWith('refs/')) return ref
    const target = finalRef(request.cwd, ref.replace(/^\+/, ''), env)
    if (target === null) {
      problems.push(`it may write through ${ref}, and Git could not tell where that points`)
      return ref
    }
    return target
  })
  const others = written.filter((ref) => !isOwnedRef(ref))
  if (others.length) problems.push(`it writes ${others.join(', ')}`)
  if (effect.worktreeConfig && !cwdOwned) problems.push('it writes the config of a worktree Mousse does not own')
  if (effect.worktree && !cwdOwned) problems.push('it changes files outside a Mousse worktree')
  const indexFile = request.env?.GIT_INDEX_FILE
  if (effect.index && !(indexFile ? isOwnedIndex(resolve(request.cwd, indexFile), request.cwd, env) : repositoryOwned)) problems.push('it writes the index of a checkout Mousse does not own')
  if (effect.head && !repositoryOwned) problems.push('it moves HEAD of a checkout Mousse does not own')
  if (effect.headBranch) {
    const head = cwdOwned ? finalRef(request.cwd, 'HEAD', env) : null
    if (!cwdOwned || !(head === 'detached' || (head !== null && isOwnedRef(head)))) problems.push(`it moves ${head && head !== 'detached' ? head : 'the current branch'}, which Mousse does not own`)
  }
  for (const path of effect.paths ?? []) if (!isOwnedPath(resolve(request.cwd, path))) problems.push(`it changes ${path}, which is outside the Mousse home`)

  if (!problems.length) return { access: 'owned', allowed: true, reason: 'it changes only what Mousse owns' }
  return needUser(problems.join('; '))
}

// ---------------------------------------------------------------------------------------------------------
// Where a command came from

/** The user's request a protocol handler is carrying out, active only until that handler returns. */
interface RequestScope { action: UserAction; active: boolean }
const requests = new AsyncLocalStorage<RequestScope>()

/**
 * Runs `work` for the user's request `action`: every Git command it runs (through any runner) counts as asked
 * for. The request ends when `work` settles, so a turn or a timer it started does not carry it on.
 */
export function withUserRequest<T>(action: UserAction, work: () => T): T {
  const entry: RequestScope = { action, active: true }
  let result: T
  try {
    result = requests.run(entry, work)
  } catch (error) {
    entry.active = false
    throw error
  }
  if (result instanceof Promise) return result.finally(() => { entry.active = false }) as T
  entry.active = false
  return result
}

/**
 * Runs `work` outside any user's request, for bookkeeping that runs during one but must never borrow it (recovery
 * that only records what an interrupted operation did).
 */
export function withoutUserRequest<T>(work: () => T): T {
  return requests.exit(work)
}

/** The user's request the current code is carrying out, if any. */
export function currentUserRequest(): UserAction | undefined {
  const entry = requests.getStore()
  return entry?.active ? entry.action : undefined
}

interface AccessScope { method: string; access: GitAccess }
const scope = new AsyncLocalStorage<AccessScope>()

/** Runs `work` as the protocol method `method`, which declared `access`; commands that need more are logged. */
export function withGitAccess<T>(method: string, access: GitAccess, work: () => T): T {
  return scope.run({ method, access }, work)
}

// ---------------------------------------------------------------------------------------------------------
// Logging

export interface GitPolicyEntry {
  command: string
  cwd: string
  decision: GitDecision
  /** The protocol method the command ran under, when it ran under one. */
  method?: string
  kind: 'violation' | 'undeclared'
}

const RECENT_LIMIT = 200
const recent: GitPolicyEntry[] = []
const seen = new Map<string, number>()
const listeners = new Set<(entry: GitPolicyEntry) => void>()

/** Recent violations, newest last; for tests and diagnostics. */
export function gitPolicyLog(): readonly GitPolicyEntry[] {
  return recent
}

export function clearGitPolicyLog(): void {
  recent.length = 0
  seen.clear()
}

export function onGitPolicyEntry(listener: (entry: GitPolicyEntry) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function describe(request: GitCommandRequest): string {
  const words = [request.executable ?? 'git', ...request.args].map((word) => (word.length > 80 ? `${word.slice(0, 77)}...` : word))
  return words.slice(0, 12).join(' ') + (words.length > 12 ? ' ...' : '')
}

function record(entry: GitPolicyEntry): void {
  recent.push(entry)
  if (recent.length > RECENT_LIMIT) recent.shift()
  for (const listener of listeners) {
    try { listener(entry) } catch { /* a listener's failure never stops Git */ }
  }
  // Once per kind of problem and command, then every hundredth time, so a polling loop cannot flood the log.
  const key = `${entry.kind}\0${entry.method ?? ''}\0${entry.command.split(' ').slice(0, 2).join(' ')}\0${entry.decision.reason}`
  const count = (seen.get(key) ?? 0) + 1
  seen.set(key, count)
  if (count === 1 || count % 100 === 0) {
    const message = entry.kind === 'undeclared'
      ? 'git policy: a protocol method ran Git it did not declare'
      : gitPolicyMode() === 'refuse' ? 'git policy: Mousse refused a Git command the rule does not allow' : 'git policy: Mousse ran a Git command the rule does not allow'
    console.warn(message, {
      command: entry.command, cwd: entry.cwd, reason: entry.decision.reason, method: entry.method, mode: gitPolicyMode(), times: count
    })
  }
}

/**
 * Checks a Git or `gh` command Mousse is about to run. A violation is logged and throws a {@link GitPolicyError};
 * with `MOUSSE_GIT_POLICY=log` it is only logged. A command that needs more than the protocol method it runs
 * under declared is logged too, never refused.
 */
export function assertGitAllowed(request: GitCommandRequest): GitDecision {
  const userRequested = request.userRequested ?? currentUserRequest()
  if (userRequested && !request.userRequested) request = { ...request, userRequested }
  return enforce(request, decideGitCommand(request))
}

/**
 * {@link assertGitAllowed} without blocking the daemon: what the check reads (real paths, whether a folder is a
 * Git directory, where a symbolic ref points) is read with async calls and child processes, then the same
 * decision is made. It refuses by rejecting.
 */
export async function assertGitAllowedAsync(request: GitCommandRequest, signal?: AbortSignal): Promise<GitDecision> {
  const userRequested = request.userRequested ?? currentUserRequest()
  if (userRequested && !request.userRequested) request = { ...request, userRequested }
  return enforce(request, await decideGitCommandAsync(request, signal))
}

/** Reads the check may need before it has decided; past this, something is wrong with the check itself. */
const MAX_CHECK_READS = 256

/** Times the async check may find an answer changed on its final read before it refuses for now. */
const CHECK_PASSES = 3

/**
 * {@link decideGitCommand} without blocking. The decision runs against a reader that answers only what has
 * been read already; each time it needs something else, that is read without blocking and the decision runs
 * again from the start. Once it has every answer, all of them are read again in one final pass, and the
 * decision stands only when none changed: it is then the decision one synchronous check makes on the same
 * answers. When one did change (a ref retargeted meanwhile), the decision runs again on the new answers; after
 * {@link CHECK_PASSES} such passes the command is refused for now.
 *
 * The reads the same kind of command needed last time ({@link commandKind}) are read first, all at once. When the
 * decision then needs nothing else, that batch was already one pass that read every answer at the same time, so it
 * stands as the final pass. Nothing is kept between checks but which reads to make: every answer is read fresh.
 */
export async function decideGitCommandAsync(request: GitCommandRequest, signal?: AbortSignal): Promise<GitDecision> {
  const answers = new Map<string, unknown>()
  const readers = new Map<string, () => Promise<unknown>>()
  const used = new Map<string, CheckRead>()
  const replay = replayReads(answers, used, signal)
  // On a busy daemon each read the decision waits for is a turn of the event loop, and a check of a private index
  // needs about six of them one after another. A wrong guess only costs a read whose answer is then dropped.
  const kind = commandKind(request)
  const guess = readAhead.get(kind) ?? []
  const early = await Promise.all(guess.map((ahead) => ahead.read(signal)))
  signal?.throwIfAborted()
  guess.forEach((ahead, index) => {
    answers.set(ahead.key, early[index])
    readers.set(ahead.key, () => ahead.read(signal))
  })
  for (let pass = 0; pass < CHECK_PASSES; pass++) {
    used.clear()
    const known = new Set(answers.keys())
    const decision = await decideOnAnswers(request, replay, answers, readers, signal)
    // Every answer it used was read in the one batch above, all at once: that batch is already the final pass.
    const fromOneBatch = pass === 0 && guess.length > 0 && [...answers.keys()].every((key) => known.has(key))
    // A guess the decision did not use plays no part in it, and is not read again.
    for (const key of [...answers.keys()]) {
      if (!used.has(key)) {
        answers.delete(key)
        readers.delete(key)
      }
    }
    rememberReadAhead(kind, [...used.values()].filter((needed) => !needed.spawns))
    if (fromOneBatch) return decision
    const keys = [...answers.keys()]
    const again = await Promise.all(keys.map((key) => readers.get(key)!()))
    signal?.throwIfAborted()
    let changed = false
    keys.forEach((key, index) => {
      if (JSON.stringify(answers.get(key)) === JSON.stringify(again[index])) return
      changed = true
      answers.set(key, again[index])
    })
    if (!changed) return decision
  }
  return { access: 'userRequested', allowed: false, reason: 'what the check reads kept changing while it ran' }
}

/** Reads the async check made last time for a kind of command (see {@link commandKind}), most recent last. */
const readAhead = new Map<string, CheckRead[]>()
const READ_AHEAD_LIMIT = 256

function rememberReadAhead(kind: string, reads: CheckRead[]): void {
  readAhead.delete(kind)
  if (!reads.length) return
  if (readAhead.size >= READ_AHEAD_LIMIT) readAhead.delete(readAhead.keys().next().value!)
  readAhead.set(kind, reads)
}

/** For tests: forgets which reads each kind of command needed. */
export function clearGitCheckReadAhead(): void {
  readAhead.clear()
}

/** What decides which reads a check needs: where it runs, the command, and the variables that point Git elsewhere. */
function commandKind(request: GitCommandRequest): string {
  const env = request.env ?? {}
  const sub = parseGlobals(request.args).sub ?? ''
  return [request.executable ?? 'git', request.cwd, sub, env.GIT_INDEX_FILE ?? '', ...REDIRECT_VARIABLES.map((key) => env[key] ?? '')].join('\0')
}

/** Runs the decision on `answers`, reading each answer it is missing first. */
async function decideOnAnswers(request: GitCommandRequest, replay: CheckReads, answers: Map<string, unknown>, readers: Map<string, () => Promise<unknown>>, signal: AbortSignal | undefined): Promise<GitDecision> {
  for (let round = 0; round <= MAX_CHECK_READS; round++) {
    signal?.throwIfAborted()
    const previous = reads
    reads = replay
    let missing: NotReadYet
    try {
      return decideGitCommand(request)
    } catch (error) {
      if (!(error instanceof NotReadYet)) throw error
      missing = error
    } finally {
      reads = previous
    }
    readers.set(missing.key, missing.read)
    answers.set(missing.key, await missing.read())
  }
  throw new Error(`The Git check needed more than ${MAX_CHECK_READS} reads for "${describe(request)}".`)
}

function enforce(request: GitCommandRequest, decision: GitDecision): GitDecision {
  const current = scope.getStore()
  if (!decision.allowed) {
    record({ command: describe(request), cwd: request.cwd, decision, method: current?.method, kind: 'violation' })
    if (gitPolicyMode() === 'refuse') throw new GitPolicyError(decision, describe(request))
  } else if (current && ACCESS_RANK[decision.access] > ACCESS_RANK[current.access]) {
    record({ command: describe(request), cwd: request.cwd, decision, method: current.method, kind: 'undeclared' })
  }
  return decision
}

// ---------------------------------------------------------------------------------------------------------
// Environment

export { stripInheritedGitEnv } from './gitEnv'
