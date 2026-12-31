import { AppError, createErrorProvider } from '../../shared/errors'
import { existsSync } from 'node:fs'
import { access, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { RepositoryGit } from './repoPrograms'
import type { CloneProgress } from '../../shared/cloneProgress'
import { redactGitText } from '../../shared/gitText'
import { holdsRepositoryMutation } from '../actions/GitOperationCoordinator'
import { abortKeepingCopy, AbortStoppedPartWayError, type AbortKind } from '../actions/abortKeepingCopy'
import { keepCopy, KeepCopyRefusedError, modesIn, type KeptCopy } from '../actions/keptCopies'
import { commitIndexAsync, discardProvenAsync, IndexLockedError, stagedEntryDigests, stagedModes, waitForIndexAsync, type DiscardGit, type LeftAsItIs } from '../actions/provenDiscard'
import { conflictWrites, conservativeWrites, emptyTree, findInTheWay, InTheWayCheckError, mergeResult, plannedWrites, type InTheWay, type InTheWayKind, type PlannedWrite } from './inTheWay'
import type { CodeHost } from './CodeHost'
import { COMMIT_SUGGESTION_LIMITS, EMPTY_COMMIT_INPUT, fitPatch, parseNumstat, type CommitInput } from './commitSuggestion'
import { explicitActionGitEnv, nonInteractiveGitEnv, privateIndexEnv } from './gitEnv'
import { applyChoices, SELECTION_INDEX_PREFIX, sweepSelectionIndexes, clearMarker, gitFailure, headEntryOf, indexState, markerMatches, readOverlay, readSelection, recordMarker, sameEntry, selectionErrors, storeBlob, writeOverlay, type Choices, type Entry, type FileView, type OverlayEntry, type SelectionGit, type SelectionPlace, type SelectionView } from './gitSelection'
import { addedBlob, fileDigest, findRevert, linkDigest, modeBits, notPutBack, pathDigest, recordRestored, recordRevert, revertsOf, revertSummary, REVERTED_LIST_MAX, sameFolder, UNKNOWN_DIGEST, writeProven, writeProvenUndoable, type FoundRevert, type PathDigest, type ProvenWrite, type RevertedPath, type RevertRecord, type Replacement } from './gitRevert'
import { PRESERVED_REFS } from '../../shared/resourceLifecycle'
import { IN_PROGRESS_GIT_MARKERS } from './gitMarkers'
import { inProgressMarkers, readFolderHead } from './gitHead'
import { activeHiddenStore } from './hiddenStore'
import { parsePorcelainStatus, STATUS_ARGS } from './statusPorcelain'
import { OperationStream } from './gitOperationStream'
import { onlyExcludedIgnored } from './excludedIgnored'
import { englishMessagesEnv, runGit, type GitLine, type GitRun, type GitRunOptions } from './gitProcess'
import { LISTING_MAX_BUFFER } from './runGitProcess'
import { HookTrace, withHookFailure, type HookTraceEvent } from './gitTrace'
import { GitHubCodeHost } from './GitHubCodeHost'
import { GitHubService } from './GitHubService'
import { PULL_REQUEST_DRAFT_COMMITS, PULL_REQUEST_DRAFT_LIMITS, userCommits, type DraftCommit } from './pullRequestDraft'
import { MOUSSE_COMMIT_EMAIL } from './mousseCommitIdentity'
import { resolveRepositoryIdentityAsync } from './RepositoryIdentity'
import { acquireRepositoryLease, RepositoryLeaseAbortedError } from './RepositoryLease'
import { checkRepoPrograms, guardedGit, NO_DIFF_PROGRAMS, repoProgramEnv, SAFE_LOOKUP_ENV, withoutRepoProgramsAsync } from './repoPrograms'
import { parseRawDiff, readWorkingTreeStatus, unchangedWorktreePaths, type StatusEntry } from './workingTreeStatus'
import { waitForFolderAccess } from '../files/folderAccess'
import { changeFolder, refuseWhileAgentWorks } from './agentFolders'
import { branchOfHeadRef } from './repositoryFacts'
import { GitPolicyError, withUserRequest, type UserAction } from './gitPolicy'
import { cancelQueuedGit, gitChildSpawned, spawnGit } from './gitSpawn'
import type {
  GitBranchInfo,
  GitBranchOptions,
  GitChangesResult,
  GitIncludeRequest,
  GitIncludeResult,
  GitRestoreRevertedResult,
  GitRevertedItem,
  GitRevertRequest,
  GitRevertResult,
  GitSelectionState,
  GitCheckoutOptions,
  GitCheckoutResult,
  GitCommit,
  GitCommitOptions,
  GitContinueResult,
  GitDeleteBranchOptions,
  GitDiffStats,
  GitFetchResult,
  GitFileChange,
  GitUpstreamCheck,
  GitInProgress,
  GitOperationKind,
  GitOperationOptions,
  GitPullOptions,
  GitPullResult,
  GitPushOptions,
  GitStatusSnapshot
} from '../../shared/types'
import { timeGitChild } from '../diagnostics/turnBoundary'
import { gitEnvFor, gitFile } from './gitExecutable'

const gitErrors = createErrorProvider({
  git_push_failed: { category: 'unavailable', retryable: false, message: 'Git push failed. Check the configured upstream, push destination and remote access.' },
  git_detached_head: { category: 'invalid', retryable: false, message: 'Check out a branch before pushing.' },
  git_push_rejected: { category: 'conflict', retryable: false, message: 'The remote has commits this branch does not. Pull them, then push again.' },
  git_push_rejected_by_remote: { category: 'denied', retryable: false, message: 'The remote refused this push, for example because the branch is protected or a server rule failed.' },
  git_auth_failed: { category: 'denied', retryable: false, message: 'The remote refused the sign-in. Check your Git credentials or SSH key.' },
  git_remote_unreachable: { category: 'unavailable', retryable: true, message: 'Could not reach the remote. Check the network and the remote address.' },
  git_host_key_unverified: { category: 'denied', retryable: false, message: 'The remote host key is not trusted yet. Connect once from a terminal to accept it.' },
  git_cancelled: { category: 'cancelled', retryable: false, message: 'Cancelled.' },
  git_operation_exists: { category: 'conflict', retryable: false, message: 'An action with that id is already running.' },
  git_silence_timeout: { category: 'timeout', retryable: false, message: 'Git went silent and was stopped. It may have been waiting for a prompt that cannot be answered here.' },
  git_init_no_folder: { category: 'invalid', retryable: false, message: 'The folder does not exist, and neither does the folder it was in.' },
  git_already_repo: { category: 'conflict', retryable: false, message: 'This folder is already a Git repository.' },
  git_no_remote: { category: 'invalid', retryable: false, message: 'Add a remote before pushing.' },
  git_no_upstream: { category: 'invalid', retryable: false, message: 'This branch has no upstream. Push it first to set one.' },
  git_upstream_name_differs: { category: 'invalid', retryable: false, message: 'This branch tracks a remote branch with another name. Set push.default to "upstream" to push there, or push it from a terminal.' },
  git_upstream_elsewhere: { category: 'invalid', retryable: false, message: 'push.default is "upstream", but this branch would be pushed to a remote other than its upstream\'s. Push it from a terminal.' },
  git_upstream_local: { category: 'invalid', retryable: false, message: 'This branch tracks another local branch, so there is no remote branch to push to.' },
  git_amend_no_commit: { category: 'invalid', retryable: false, message: 'There is no commit to amend.' },
  git_amend_pushed: { category: 'conflict', retryable: false, message: 'The latest commit is already pushed, so it cannot be amended.' },
  git_busy: { category: 'unavailable', retryable: true, message: 'Another Git action on this folder is still running. Try again shortly.' },
  git_branch_changed: { category: 'conflict', retryable: false, message: 'The branch changed while this was open. Review it, then try again.' },
  git_merge_unresolved: { category: 'conflict', retryable: false, message: 'Resolve the conflicted files and stage them, then commit.' },
  git_commit_failed: { category: 'invalid', retryable: false, message: 'Git could not commit.' },
  git_fetch_failed: { category: 'unavailable', retryable: false, message: 'Git fetch failed. Check the remote and your access.' },
  git_pull_failed: { category: 'unavailable', retryable: false, message: 'Git pull failed. Check the remote and your access.' },
  git_pull_diverged: { category: 'conflict', retryable: false, message: 'This branch and its upstream have both moved. Choose merge or rebase to bring them together.' },
  git_pull_dirty: { category: 'conflict', retryable: false, message: 'Uncommitted changes would be overwritten by the pull. Commit or stash them first.' },
  git_continue_conflicted: { category: 'conflict', retryable: false, message: 'Resolve the conflicted files first.' },
  git_continue_none: { category: 'invalid', retryable: false, message: 'Nothing is stopped here to continue.' },
  git_checkout_dirty: { category: 'conflict', retryable: false, message: 'Uncommitted changes would be overwritten by the switch.' },
  git_checkout_untracked_collision: { category: 'conflict', retryable: false, message: 'Untracked files in the way would be overwritten by the switch.' },
  git_checkout_failed: { category: 'invalid', retryable: false, message: 'Git could not switch branches.' },
  git_ignored_in_the_way: { category: 'conflict', retryable: false, message: 'Files no commit holds would be overwritten. Move them aside, then try again. Nothing was changed.' },
  git_in_the_way_unchecked: { category: 'unavailable', retryable: true, message: 'Mousse could not check which files would be overwritten, so nothing was changed.' },
  git_stash_kept: { category: 'conflict', retryable: false, message: 'Git could not put your changes back. They are kept in the stash named "mousse: switch to ...".' },
  git_index_restore_failed: { category: 'internal', retryable: false, message: 'The commit failed and Git could not put the staged files back as they were. Everything is staged; unstage what you do not want to commit.' },
  git_index_locked: { category: 'conflict', retryable: false, message: 'A stopped Git left its lock file .git/index.lock behind. Make sure no Git is running in this folder, delete that file, then check what is staged.' },
  git_stash_failed: { category: 'invalid', retryable: false, message: 'Git could not stash the changes.' },
  git_branch_invalid: { category: 'invalid', retryable: false, message: 'That is not a valid branch name.' },
  git_ref_not_found: { category: 'invalid', retryable: false, message: 'That branch or commit does not exist.' },
  git_branch_exists: { category: 'conflict', retryable: false, message: 'A branch with that name already exists.' },
  git_branch_unmerged: { category: 'conflict', retryable: false, message: 'The branch has commits that are not on any other branch.' },
  git_branch_in_worktree: { category: 'conflict', retryable: false, message: 'The branch is checked out in another worktree.' },
  git_branch_protected: { category: 'denied', retryable: false, message: 'Branches under mousse/ are managed by Mousse and cannot be changed here.' },
  git_branch_current: { category: 'invalid', retryable: false, message: 'Switch to another branch before deleting this one.' },
  git_branch_failed: { category: 'invalid', retryable: false, message: 'Git could not change the branch.' },
  git_path_outside: { category: 'invalid', retryable: false, message: 'That path is outside the project folder.' },
  keep_copy_too_large: { category: 'invalid', retryable: false, message: 'These changes are too large to keep a copy of, so nothing was discarded.' },
  keep_copy_refused: { category: 'invalid', retryable: false, message: 'A copy of these changes could not be kept, so nothing was discarded.' },
  git_failed: { category: 'invalid', retryable: false, message: 'Git could not complete that action.' }
})

type GitErrorCode = Parameters<typeof gitErrors.create>[0]

/** How long a Git action waits for another one on the same repository before giving up. */
const LEASE_WAIT_MS = 2 * 60_000
/** A push that prints nothing for this long is waiting on a prompt nobody can answer. */
const PUSH_SILENCE_MS = 2 * 60_000
/** Fetch prints progress, so the same reasoning as a push applies. */
const FETCH_SILENCE_MS = 2 * 60_000
/** Hooks may run tests without printing; this only stops one that waits on a prompt forever. */
const COMMIT_SILENCE_MS = 10 * 60_000

/**
 * A fetch only downloads: `fetch.prune`, `remote.<name>.prune` or `fetch.pruneTags` in the user's config
 * cannot make it delete remote-tracking branches or local tags, it does not reach into submodules, and it
 * starts no background gc.
 */
const FETCH = ['fetch', '--no-auto-gc', '--progress', '--no-prune', '--no-prune-tags', '--recurse-submodules=no'] as const

/** Where an upstream check puts the remote branch while it counts: Mousse's own namespace, never a tracking ref. */
const UPSTREAM_CHECK_REFS = 'refs/mousse/upstream-check/'
/** An upstream check that has not finished by now gives up: the remote is too slow to say anything useful. */
const UPSTREAM_CHECK_TIMEOUT_MS = 30_000
/**
 * A check's ref older than this belongs to no check still running (each gives up after 30 s): the service stopped
 * part way, or a lock refused the delete. The next check of the repository removes it.
 */
const UPSTREAM_CHECK_STALE_MS = 10 * 60_000
/**
 * The quiet fetch of an upstream check: nothing prompts, nothing is pruned or collected, no commit graph is
 * written and FETCH_HEAD is left alone, so the only thing it writes is the one private ref it names.
 */
const UPSTREAM_CHECK_FETCH = [
  '-c', 'credential.interactive=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'fetch.writeCommitGraph=false',
  'fetch', '--quiet', '--no-tags', '--no-auto-gc', '--no-prune', '--no-prune-tags', '--recurse-submodules=no', '--no-write-fetch-head',
  // Without it, fetching from a named remote also moves that remote's tracking ref (Git's opportunistic update).
  '--refmap='
] as const

/**
 * A push sends the one ref it names, and no tags through `push.followTags`. `push.recurseSubmodules` is the
 * user's own choice and still applies (`check` refuses a push whose submodule commits are not on a remote).
 */
const PUSH = ['push', '--progress', '--no-follow-tags'] as const

export interface PushRemoteInputs {
  pushRemote: string | null
  pushDefault: string | null
  remotes: readonly string[]
}

/** Remote used to publish a branch that has no upstream, or null when none is configured. */
export function choosePushRemote({ pushRemote, pushDefault, remotes }: PushRemoteInputs): string | null {
  if (pushRemote) return pushRemote
  if (pushDefault) return pushDefault
  if (remotes.includes('origin')) return 'origin'
  return remotes.length === 1 ? remotes[0] : null
}

/** A push refused because the remote moved on, as opposed to an access or configuration failure. */
export function isPushRejected(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error)
  return /\[rejected\][^\n]*(non-fast-forward|fetch first)/i.test(text) && /failed to push some refs/i.test(text)
}

/** Access and network failures, shared by push, fetch and pull. */
function remoteFailureCode(text: string): 'git_host_key_unverified' | 'git_auth_failed' | 'git_remote_unreachable' | null {
  if (/Host key verification failed/i.test(text)) return 'git_host_key_unverified'
  if (/Authentication failed|could not read Username|Permission denied \(publickey\)|terminal prompts disabled|returned error: 40[13]/i.test(text)) return 'git_auth_failed'
  if (/Could not resolve host|Connection refused|unable to access|Failed to connect/i.test(text)) return 'git_remote_unreachable'
  return null
}

/** Branches Mousse owns for thread worktrees, whatever the case a client spells them in. */
function isManagedBranch(name: string): boolean {
  return name.toLowerCase().startsWith('mousse/')
}

const CONFLICTED_PAIRS = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])
/** Conflict pairs whose path has no version in HEAD ("us"). */
const ABSENT_FROM_HEAD_PAIRS = new Set(['DD', 'DU', 'UA'])

const IN_PROGRESS_KIND: Record<(typeof IN_PROGRESS_GIT_MARKERS)[number], GitInProgress> = {
  MERGE_HEAD: 'merge',
  REVERT_HEAD: 'revert',
  CHERRY_PICK_HEAD: 'cherry-pick',
  'rebase-merge': 'rebase',
  'rebase-apply': 'rebase'
}
const IN_PROGRESS_ORDER: readonly GitInProgress[] = ['rebase', 'merge', 'cherry-pick', 'revert']

/** How long after it started a status read is still joined by a caller asking for the same folder. */
const STATUS_SHARE_MS = 2_000

/** How a status read is shared (`GitService.getStatus`). */
export interface StatusReadOptions {
  /** Never join a read already running: Retry asks again for real. */
  fresh?: boolean
  /** Reads share only with reads of the same key, besides the folder: a worktree's generation, so a rebuilt one at the same path never takes the old one's read. */
  shareKey?: string
}

/** Whether the repository keeps a remote in the old files Git still reads (`remotes/`, `branches/`). */
async function hasLegacyRemotes(commonDir: string): Promise<boolean> {
  const listed = await Promise.all(['remotes', 'branches'].map((name) => readdir(join(commonDir, name)).then((entries) => entries.length > 0, () => false)))
  return listed.some(Boolean)
}

/** The status of a folder that is not in a repository. */
const NOT_A_REPOSITORY: GitStatusSnapshot = { isRepo: false, branch: null, upstream: null, tracking: 'none', ahead: 0, behind: 0, changes: [] }
/** Characters of changed paths a numstat names one by one; past it, it diffs the whole tree (Windows caps a command line at 32K). */
const NUMSTAT_PATHS_MAX_CHARS = 12_000
/** Files whose stat data alone may have changed that a whole-tree numstat still compares itself; more are sorted out first. */
const NUMSTAT_STAT_ONLY_MAX = 50

/** One status line as Git reports it: a code for the index side and one for the working tree side. */
interface RawEntry {
  path: string
  index: string
  workdir: string
  from?: string
}

const statusMap: Record<string, GitFileChange['status']> = {
  M: 'modified',
  T: 'modified',
  A: 'added',
  D: 'deleted',
  R: 'renamed',
  C: 'copied'
}

/** Git prints `/` everywhere; only on Windows can a caller's path use a backslash, elsewhere it is part of a file name. */
function normalizePath(value: string): string {
  return (process.platform === 'win32' ? value.replace(/\\/g, '/') : value).replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
}

function rawEntries(status: readonly StatusEntry[]): RawEntry[] {
  return status.map((entry) => ({
    path: normalizePath(entry.path),
    index: entry.index,
    workdir: entry.workdir,
    ...(entry.from ? { from: normalizePath(entry.from) } : {})
  }))
}

const isConflicted = (entry: RawEntry): boolean => CONFLICTED_PAIRS.has(`${entry.index || ' '}${entry.workdir || ' '}`)
const isUntracked = (entry: RawEntry): boolean => entry.index === '?' && entry.workdir === '?'
const isIgnored = (entry: RawEntry): boolean => entry.index === '!' || entry.workdir === '!'

/**
 * One change per side. A path with changes in both the index and the working tree
 * (`MM`, `AM`, `RM`, ...) yields a staged and an unstaged change; an untracked file
 * and a conflicted path yield one.
 */
function mapStatus(entry: RawEntry): GitFileChange[] {
  const { path, index, workdir } = entry
  if (isUntracked(entry)) return [{ path, status: 'untracked', staged: false }]
  if (isIgnored(entry)) return [{ path, status: 'ignored', staged: false }]
  if (isConflicted(entry)) return [{ path, status: 'conflicted', staged: false }]

  const changes: GitFileChange[] = []
  const indexStatus = statusMap[index]
  if (indexStatus) changes.push({ path, status: indexStatus, staged: true, ...(index === 'R' || index === 'C' ? { originalPath: entry.from } : {}) })
  const workdirStatus = statusMap[workdir]
  if (workdirStatus) changes.push({ path, status: workdirStatus, staged: false, ...(workdir === 'R' || workdir === 'C' ? { originalPath: entry.from } : {}) })
  return changes
}

/** The entries a caller's paths refer to: an exact path, a directory holding entries, or a rename's old path. */
function selectEntries(entries: readonly RawEntry[], paths: readonly string[]): RawEntry[] {
  const wanted = new Set(paths.map(normalizePath).filter((path) => path !== '' && path !== '.'))
  if (wanted.size === 0) return []
  return entries.filter((entry) => {
    if (isIgnored(entry)) return false
    if (wanted.has(entry.path) || (entry.from !== undefined && wanted.has(entry.from))) return true
    for (let slash = entry.path.indexOf('/'); slash !== -1; slash = entry.path.indexOf('/', slash + 1)) {
      if (wanted.has(entry.path.slice(0, slash))) return true
    }
    return false
  })
}

/** What a long action hands its commands: the signal that stops them and where their output and hooks go. */
export interface Live {
  /** Absent when the action must not be cut off halfway, or from the moment it must not be. */
  signal?: AbortSignal
  line: (line: GitLine) => void
  /** Where a clone is. */
  progress: (progress: CloneProgress) => void
  hook: (event: HookTraceEvent) => void
  /** From now on the action can no longer be cancelled: what follows changes the folder. */
  stopCancelling: () => void
}

/**
 * An action registered for its events and for Cancel. A caller that has to wait for its own locks first
 * opens it before waiting, so Cancel works from the start, hands it to the GitService method, and ends it.
 */
export class GitOperationHandle {
  /** For the work itself: GitService's own actions, and a clone (`cloneHere`). */
  readonly live: Live
  private ended = false

  constructor(
    private readonly finish: (error: unknown) => void,
    live: Live
  ) {
    this.live = live
  }

  /** Aborts when the action is cancelled; stays unset for an action that cannot be. */
  get signal(): AbortSignal | undefined {
    return this.live.signal
  }

  /** Reports how the action ended: done, or failed or cancelled with `error`. */
  end(error?: unknown): void {
    if (this.ended) return
    this.ended = true
    this.finish(error)
  }
}

/**
 * Publishes the current branch under another name on a named remote (`HEAD:refs/heads/<toBranch>`), for a thread
 * whose branch is the head of a pull request. Both are needed together; the daemon decides them, never a client.
 */
export interface GitPushTarget {
  toRemote?: string
  toBranch?: string
}

/** The branch a push left on a remote, by its name there. */
export interface GitPushed {
  remote: string
  branch: string
  commit: string
}

/** What a long GitService action takes: where its events go, and optionally an action opened earlier. */
export type GitOperationRequest = GitOperationOptions & { operation?: GitOperationHandle }

const cancelledError = (): AppError => gitErrors.create('git_cancelled')

/** Refuses to start work for an action that was cancelled while it waited for its turn. */
function assertNotCancelled(live: Live | undefined): void {
  if (live?.signal?.aborted) throw cancelledError()
}

/** A recognised failure: the code's fixed message, with the redacted Git output kept as the cause. */
function classified(code: GitErrorCode, run: GitRun): AppError {
  return gitErrors.create(code, redactGitText(run.output))
}

/**
 * How each kind is named: a file and a folder (`logs/`) are told apart, so a folder is never called a file. A submodule
 * and a nested repository are named by their folder, whose files would be overwritten.
 */
const IN_THE_WAY_WORDS: Record<InTheWayKind, { file: [string, string]; folder: [string, string]; mixed: string; list: boolean }> = {
  ignored: { file: ['an ignored file', 'ignored files'], folder: ['an ignored folder', 'ignored folders'], mixed: 'ignored files and folders', list: true },
  untracked: { file: ['an untracked file', 'untracked files'], folder: ['an untracked folder', 'untracked folders'], mixed: 'untracked files and folders', list: true },
  submodule: { file: ['the files of submodule', 'the files of submodules'], folder: ['the files of submodule', 'the files of submodules'], mixed: 'the files of submodules', list: false },
  nested: { file: ['the files of the nested repository', 'the files of the nested repositories'], folder: ['the files of the nested repository', 'the files of the nested repositories'], mixed: 'the files of the nested repositories', list: false },
  unreadable: { file: ['a folder Mousse cannot read', 'folders Mousse cannot read'], folder: ['a folder Mousse cannot read', 'folders Mousse cannot read'], mixed: 'folders Mousse cannot read', list: true }
}

/** A switch, a new branch or a pull refused before it wrote anything, naming what it would have overwritten, as spelled on disk. */
function inTheWayError(doing: string, found: readonly InTheWay[]): AppError {
  // A name with a line break or other control character is quoted, so the message stays one line and says exactly which file.
  const shown = (path: string) => (/\p{Cc}/u.test(path) ? JSON.stringify(path) : path)
  const parts = (Object.keys(IN_THE_WAY_WORDS) as InTheWayKind[]).flatMap((kind) => {
    const items = found.filter((item) => item.kind === kind)
    if (!items.length) return []
    const words = IN_THE_WAY_WORDS[kind]
    const folders = items.filter((item) => item.path.endsWith('/')).length
    const many = items.length > 1 ? 1 : 0
    const label = folders === 0 ? words.file[many] : folders === items.length ? words.folder[many] : words.mixed
    const paths = items.map((item) => shown(words.list ? item.path : item.path.replace(/\/$/, '')))
    const named = `${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ` and ${paths.length - 5} more` : ''}`
    return [`${label}${words.list ? ':' : ''} ${named}`]
  })
  const one = found.length === 1 && IN_THE_WAY_WORDS[found[0]!.kind].list
  return new AppError({
    code: 'git_ignored_in_the_way',
    message: `${doing} would overwrite ${parts.join('; ')}. Move ${one ? 'it' : 'them'} aside, then try again. Nothing was changed.`,
    errorInfo: gitErrors.create('git_ignored_in_the_way').errorInfo
  })
}

/** The check before a write could not be made: said plainly, with Git's own words kept as the cause. */
function inTheWayUnchecked(doing: string, cause: unknown): AppError {
  const fixed = gitErrors.create('git_in_the_way_unchecked', cause)
  return new AppError({ code: 'git_in_the_way_unchecked', message: `Mousse could not check which files ${doing.charAt(0).toLowerCase()}${doing.slice(1)} would overwrite, so nothing was changed. Try again.`, errorInfo: fixed.errorInfo }, cause)
}

/**
 * An unrecognised failure: the message is Git's own redacted output, or the code's
 * fixed text when Git printed nothing.
 */
function failure(code: GitErrorCode, run: GitRun): AppError {
  const fixed = gitErrors.create(code)
  const text = redactGitText(run.output).trim()
  return text ? new AppError({ code, message: text, errorInfo: fixed.errorInfo }) : fixed
}

export interface BranchSummary {
  commits: DraftCommit[]
  stat: string
  patch: string
}

/** How long a read of a branch's history may take before it is given up. */
const SUMMARY_READ_MS = 30_000

/** After a read is given up, how long to wait for the process to end before settling anyway. */
const SUMMARY_KILL_SETTLE_MS = 5_000

/**
 * The first `maxBytes` of a read-only Git command's output; one that fails for another reason yields
 * nothing. Memory stays bounded: output past the limit is read and dropped. The read settles only once
 * the process has closed, so Git never still holds the repository's folder when it resolves (a kill does
 * not wait for exit, and on Windows the `git` on PATH is a launcher around the real process). A command
 * that runs past the time limit is stopped, with its whole process tree on Windows.
 */
/** Commits whose authors are read when drafting a pull request; Mousse's own are left out of these. */
const DRAFT_COMMITS_SCANNED = 2000

/**
 * A copy that could not be kept, as the person reads it: the refusal names the files (the largest ones, for a copy too
 * large), so the person knows what to move aside. Any other error is returned as it is.
 */
function keepRefusal(error: unknown): unknown {
  if (!(error instanceof KeepCopyRefusedError)) return error
  const fixed = gitErrors.create(error.code === 'keep_copy_too_large' ? 'keep_copy_too_large' : 'keep_copy_refused')
  return new AppError({ code: fixed.code, message: error.message, errorInfo: fixed.errorInfo, details: { paths: error.paths } }, error)
}

/** `git_index_locked` for a revert or restore that found Git's index lock taken past the wait; `outcome` says what changed. */
function indexLockedError(lock: string, outcome: string): AppError {
  const fixed = gitErrors.create('git_index_locked')
  return new AppError({ code: fixed.code, message: `Git's index is locked (${lock}): another Git command is running, or one stopped without removing its lock. ${outcome} Try again once it has finished.`, errorInfo: fixed.errorInfo, details: { path: lock } })
}

/** Whether the status directory exists. Access errors belong in the status error, rather than reporting a missing worktree. */
async function statusFolderExists(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isDirectory()) throw new Error('The Git folder is not a directory.')
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** Whether `path` is there, as `existsSync` answers, without blocking. */
function pathExists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false)
}

async function readBoundedGit(cwd: string, args: readonly string[], maxBytes: number, env: Record<string, string> = {}): Promise<string> {
  let guarded: string[]
  try {
    guarded = await withoutRepoProgramsAsync(cwd, args, { env })
  } catch (error) {
    if (error instanceof GitPolicyError) throw error
    return ''
  }
  return new Promise((resolvePromise) => {
    const child = timeGitChild(() => spawnGit(gitFile(), guarded, {
      cwd,
      env: gitEnvFor(repoProgramEnv({ ...process.env, ...englishMessagesEnv(), GIT_OPTIONAL_LOCKS: '0', ...env })),
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    }))
    const chunks: Buffer[] = []
    let size = 0
    let truncated = false
    let done = false
    let backstop: NodeJS.Timeout | undefined
    const finish = (ok: boolean): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (backstop) clearTimeout(backstop)
      resolvePromise(ok || truncated ? Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8') : '')
    }
    const timer = setTimeout(() => {
      if (!cancelQueuedGit(child)) void gitChildSpawned(child).then(() => {
        child.kill()
      })
      // Close ends the read; the backstop only covers a process that never closes its pipes.
      backstop = setTimeout(() => finish(false), SUMMARY_KILL_SETTLE_MS)
    }, SUMMARY_READ_MS)
    child.stdout.on('data', (chunk: Buffer) => {
      if (size >= maxBytes) return
      chunks.push(chunk)
      size += chunk.length
      if (size >= maxBytes) truncated = true
    })
    child.on('error', () => finish(false))
    child.on('close', (code) => finish(code === 0))
  })
}

/** Where `git.stage`, `git.unstage` and `git.discard` keep a project folder's "everything left out" marker. */
export interface MarkerOptions { markerFile: string }

/** The listed file a path names, as its path or a rename's old path. */
function fileOf(view: SelectionView, path: string): FileView | undefined {
  return view.files.find((item) => item.paths.includes(path))
}

/** The entries a whole-file choice makes: the working tree's for every path the file covers, or HEAD's. */
function wholeEntries(target: FileView, include: boolean): Map<string, Entry | null> {
  const entries = new Map<string, Entry | null>([[target.file.path, include ? target.work : target.head]])
  if (target.file.oldPath !== undefined) entries.set(target.file.oldPath, include ? target.oldWork : target.oldHead)
  return entries
}

/** What a revert kept and left: the copy, what it wrote at each path it changed, and the overlay entries it changed. */
interface RevertDone {
  kept: KeptCopy
  after: RevertedPath[]
  overlay?: RevertRecord['overlay']
  left?: string
}

/**
 * Which changes of a text file a revert of `request`'s hunks or lines keeps (true), every other change kept; null when
 * it reverts every change, which is then a revert of the whole file.
 */
function revertedChoices(target: FileView, request: GitRevertRequest): Choices | null {
  const text = target.text
  if (!text) throw selectionErrors.create('whole_file_only')
  const choices: Choices = text.hunks.map((hunk) => hunk.lines.map(() => true))
  const byId = new Map(text.hunks.map((hunk, index) => [hunk.id, index]))
  for (const id of request.hunks ?? []) {
    const index = byId.get(id)
    if (index === undefined) throw selectionErrors.create('stale')
    choices[index] = text.hunks[index]!.lines.map((line) => line.kind === ' ')
  }
  for (const pick of request.lines ?? []) {
    const index = byId.get(pick.hunk)
    if (index === undefined) throw selectionErrors.create('stale')
    const hunk = text.hunks[index]!
    if (hunk.block) throw selectionErrors.create('whole_file_only')
    for (const at of pick.indexes) {
      const line = hunk.lines[at]
      if (!line || line.kind === ' ') throw new AppError({ code: 'invalid_params', message: 'lines must name added or removed lines of the hunk.', errorInfo: { category: 'invalid', retryable: false } })
      choices[index]![at] = false
    }
  }
  const keepsAny = choices.some((row, hunk) => row.some((value, line) => value && text.hunks[hunk]!.lines[line]!.kind !== ' '))
  return keepsAny ? choices : null
}

/** What a Discard kept, and the paths it left as they are because they changed after the person pressed Discard. */
export type DiscardedCopy = KeptCopy & {
  left: LeftAsItIs[]
  /** The digest of each path's index entries as the discard wrote them, under the index lock (`stagedEntryDigests`). */
  indexWritten?: Map<string, string>
}

/**
 * Whether a `git add` that leaves paths out with `:(exclude)` added everything else. A project whose `.gitignore`
 * lists an excluded path (the Mousse repository ignores `.mousse/`) makes Git name it as ignored and exit with 1 after
 * adding the rest.
 */
const addedAll = (run: GitRun, excluded: string[]): boolean => run.ok || (run.code === 1 && onlyExcludedIgnored(run.output, excluded))

/** The last of what waits or runs for each key of `inTurn`, for every profile this process runs. */
const turns = new Map<string, Promise<void>>()

export class GitService {
  /** Profile-scoped GitHub CLI integration alongside the existing Git operations. */
  readonly github = new GitHubService()
  /** Pull request reads and creation; callers depend on the interface, not on GitHub. */
  readonly codeHost: CodeHost = new GitHubCodeHost()
  /** Actions that can be followed and cancelled, by the id their client chose. */
  private readonly operations = new Map<string, { controller: AbortController; owner?: string; cancellable: boolean }>()
  /** The status read running for each folder, which every caller asking within `STATUS_SHARE_MS` of its start shares. */
  private readonly statusReads = new Map<string, { read: Promise<GitStatusSnapshot>; at: number }>()

  constructor(private readonly options: {
    /** Overrides how long a commit may stay silent; for tests. */
    commitSilenceMs?: number
    /** Overrides how live output is batched and capped; for tests. */
    liveOutput?: { intervalMs?: number; maxLines?: number }
    /** Test seam: runs right before each entry a Discard removes gets its last check. */
    beforeDiscardUnlink?: (path: string) => void
    /** Overrides how many changed files `git.changes` lists; for tests. */
    selectionMaxFiles?: number
  } = {}) {}

  /** Every Git command here runs no program the repository configures (`repoPrograms`). */
  private gitFor(cwd: string): RepositoryGit {
    return guardedGit(cwd)
  }

  /**
   * `userAction` is for what the user pressed in the Git panel (stage, discard, commit, fetch, pull,
   * switch, push): the repository's hooks and programs run, as from a terminal. Every other command
   * here (status polling, diffs, the reads behind them) runs none of them.
   */
  private async runGit(cwd: string, args: readonly string[], options?: GitRunOptions & { userAction?: boolean }): Promise<GitRun> {
    const { userAction, ...run } = options ?? {}
    let guarded: string[]
    try {
      // Every change here is one the user asked for: the mutation that runs it passed their request in.
      guarded = await withoutRepoProgramsAsync(cwd, args, { userAction, env: run.env, signal: run.signal, ...(run.input !== undefined ? { stdin: run.input } : {}) })
    } catch (error) {
      // Cancelled during the check before it: the answer `runGit` gives a run cancelled before it starts.
      if (run.signal?.aborted && error === run.signal.reason) return { ok: false, code: null, stalled: false, cancelled: true, exited: true, stdout: '', truncated: false, output: '' }
      throw error
    }
    // What the user pressed shows its output as messages, where the end (Git's verdict) is what counts.
    if (userAction) return runGit(cwd, guarded, run)
    // Mousse's own commands take no optional lock, so a read never refreshes and rewrites the index. Their stdout is
    // read as an answer, so it is kept whole, and an answer too long to keep is a failure, never part of one.
    const read = await runGit(cwd, guarded, { stdoutBytes: LISTING_MAX_BUFFER, ...run, env: { ...run.env, ...SAFE_LOOKUP_ENV, GIT_OPTIONAL_LOCKS: '0' } })
    return read.truncated ? { ...read, ok: false } : read
  }

  /**
   * Runs a mutation for the user's request. Every GitService method that changes the repository takes
   * one: the central Git check (`gitPolicy`) allows a change Mousse does not own only with it.
   */
  private asUser<T>(userRequested: UserAction, work: () => Promise<T>): Promise<T> {
    return withUserRequest(userRequested, work)
  }

  /**
   * Stops a running action, and every process it started, when the client that started it asks.
   * False when no such action is running, it cannot be stopped (a branch switch must not be cut
   * off halfway), or another client started it.
   */
  cancelOperation(operationId: string, owner?: string): boolean {
    const operation = this.operations.get(operationId)
    if (!operation?.cancellable || operation.owner !== owner) return false
    operation.controller.abort()
    return true
  }

  /**
   * Runs a long action with its events. Registered before it waits for the repository's lease, so Cancel
   * works while it is still queued. The last event follows the outcome: done, failed, or cancelled.
   */
  private async runOperation<T>(cwd: string, kind: GitOperationKind, options: GitOperationRequest, cancellable: boolean, work: (live: Live) => Promise<T>): Promise<T> {
    // An action opened by the caller is ended by the caller, after it has also released its own locks.
    const opened = options.operation
    const operation = opened ?? this.openOperation(cwd, kind, options, cancellable)
    try {
      const result = await work(operation.live)
      if (!opened) operation.end()
      return result
    } catch (error) {
      if (!opened) operation.end(error)
      throw error
    }
  }

  /** The error an action ends with when it was cancelled. */
  cancelledError(): AppError {
    return cancelledError()
  }

  /**
   * Registers an action and reports it as started. Cancel finds it from now on, also while it waits for
   * its turn or for locks. It ends with `end()`; without it the action stays registered.
   */
  openOperation(cwd: string, kind: GitOperationKind, options: GitOperationOptions, cancellable = true): GitOperationHandle {
    const { operationId, owner, lifetime } = options
    if (operationId !== undefined && this.operations.has(operationId)) throw gitErrors.create('git_operation_exists')
    const controller = new AbortController()
    const entry = { controller, owner, cancellable }
    if (operationId !== undefined) this.operations.set(operationId, entry)
    const stream = new OperationStream({ operationId: operationId ?? '', kind, path: cwd, onEvent: options.onEvent, ...this.options.liveOutput })
    const live: Live = {
      signal: cancellable ? controller.signal : undefined,
      line: (line) => stream.line(line),
      progress: (progress) => stream.progress(progress),
      hook: (hook) => stream.hook(hook),
      stopCancelling: () => {
        // Between the last check for a cancel and this line there is no await, so a cancel is either seen before or refused after.
        entry.cancellable = false
        live.signal = undefined
        stream.integrating()
      }
    }
    // The client that started it is gone and nobody can cancel it any more: stop it while it still can be stopped.
    const onGone = (): void => {
      if (entry.cancellable) controller.abort()
    }
    if (lifetime?.aborted) onGone()
    else lifetime?.addEventListener('abort', onGone, { once: true })
    stream.started(cancellable)
    return new GitOperationHandle((error) => {
      lifetime?.removeEventListener('abort', onGone)
      if (operationId !== undefined) this.operations.delete(operationId)
      if (error === undefined) stream.end('done')
      else if (error instanceof AppError && error.code === 'git_cancelled') stream.end('cancelled')
      else stream.end('failed', { message: error instanceof Error ? error.message : String(error), code: error instanceof AppError ? error.code : undefined })
    }, live)
  }

  /**
   * Runs a long Git command with its output streamed and, when `hooks` is set, its hooks followed. A failed
   * hook's name and exit status lead the error text, so a rejected commit says which hook said no.
   */
  private async runLive(cwd: string, args: readonly string[], live: Live | undefined, options: { env?: Record<string, string>; silenceMs?: number; hooks?: boolean } = {}): Promise<GitRun> {
    const trace = options.hooks && live ? await HookTrace.start(live.hook) : null
    let run: GitRun
    try {
      // Every long action is one the user pressed: fetch, pull, switch, commit, push.
      run = await this.runGit(cwd, args, { env: { ...options.env, ...trace?.env }, silenceMs: options.silenceMs, signal: live?.signal, onLine: live?.line, userAction: true })
    } finally {
      await trace?.stop()
    }
    return trace?.failedHook && !run.ok && !run.cancelled && !run.stalled ? { ...run, output: withHookFailure(run.output, trace.failedHook) } : run
  }

  /** The trimmed output of a Git read, or null when the command fails. */
  private async read(cwd: string, args: readonly string[]): Promise<string | null> {
    const run = await this.runGit(cwd, args)
    return run.ok ? run.stdout.trim() : null
  }

  /**
   * Whether `cwd` is in a Git repository. Git saying it is not answers false; with `strict`, any other failure (Git
   * could not run, the drive stopped answering) throws instead of reading as "not a repository", and a drive that is
   * not answering fails the call at once instead of holding it.
   */
  async isRepo(cwd: string, options: { strict?: boolean } = {}): Promise<boolean> {
    // The folder answers before anything looks at it.
    await waitForFolderAccess([resolve(cwd)], options.strict ? { whenNotAnswering: 'fail' } : undefined)
    if (!await pathExists(cwd)) return false
    // A repository whose programs Mousse cannot turn off is refused here, with its reason, before the reads below turn failures into defaults.
    const facts = await checkRepoPrograms(cwd)
    // Git's files answer for the layouts they tell (`gitHead`), without a Git process; not where Git is pointed at a
    // hidden store instead of the folder's own repository, nor where the config sets the work tree elsewhere.
    const head = !facts || facts.workTreeSet ? undefined : await readFolderHead(cwd).catch((error: unknown) => {
      if (options.strict) throw error
      return undefined
    })
    if (head) return head.repo
    const check = this.gitFor(cwd).checkIsRepo()
    return options.strict ? check : check.catch(() => false)
  }

  /**
   * The folder's branch, changes and upstream. A failed read throws rather than answering "not a repository" or "no
   * branch", so a window keeps the branch it showed instead of dropping it.
   */
  getStatus(cwd: string, options: StatusReadOptions = {}): Promise<GitStatusSnapshot> {
    // Callers that ask while a read of the folder runs (the side card, the Git panel and the toolbar ask together) share it.
    // A read that has run longer than STATUS_SHARE_MS (a drive that stopped answering) is not joined, and a fresh one
    // (Retry) never is: it starts its own, which later callers share.
    const key = `${resolve(cwd)}|${options.shareKey ?? ''}`
    const running = this.statusReads.get(key)
    if (running && !options.fresh && Date.now() - running.at < STATUS_SHARE_MS) return running.read
    const entry = { read: this.readStatus(cwd), at: Date.now() }
    entry.read = entry.read.finally(() => { if (this.statusReads.get(key) === entry) this.statusReads.delete(key) })
    this.statusReads.set(key, entry)
    return entry.read
  }

  /**
   * {@link getStatus}, read once, with one Git process: `git status --porcelain=v2 --branch` gives the branch, the
   * upstream with how far it is ahead or behind, and every change. Whether the folder is a repository, its Git folder,
   * the markers of a stopped merge or rebase and whether it has a remote come from Git's files (`gitHead`). A layout the
   * file reader leaves to Git is read the way it always was ({@link readStatusWithGit}).
   */
  private async readStatus(cwd: string): Promise<GitStatusSnapshot> {
    await waitForFolderAccess([resolve(cwd)], { whenNotAnswering: 'fail' })
    if (!await statusFolderExists(cwd)) return { ...NOT_A_REPOSITORY, missing: true }
    // A repository whose programs Mousse cannot turn off is refused here, with its reason. The same config listing, as
    // Git parses it and cached per folder, tells whether a remote is named and whether the work tree is set elsewhere.
    const facts = await checkRepoPrograms(cwd)
    // A hidden store's scope, or a work tree the config sets elsewhere (`core.worktree`, a bare repository): Git reads it.
    const head = !facts || facts.workTreeSet ? undefined : await readFolderHead(cwd)
    if (!head || !facts) return this.readStatusWithGit(cwd)
    if (!head.repo) return NOT_A_REPOSITORY
    const [read, markers, legacyRemotes] = await Promise.all([
      this.runGit(head.top, [...STATUS_ARGS]),
      inProgressMarkers(head.gitDir),
      facts.remotes ? false : hasLegacyRemotes(head.commonDir)
    ])
    if (!read.ok) throw failure('git_failed', read)
    const status = parsePorcelainStatus(read.stdout, head.branch)
    // Remotes kept the old way (`remotes/`, `branches/` files) are left to `git remote`.
    const hasRemote = facts.remotes || (legacyRemotes && await this.gitFor(cwd).raw(['remote']).then((value) => Boolean(value.trim())).catch(() => false))
    const inProgress = IN_PROGRESS_ORDER.find((kind) => [...markers].some((marker) => IN_PROGRESS_KIND[marker] === kind)) ?? null
    const folder = relative(head.top, resolve(cwd))
    return {
      isRepo: true,
      ...(folder.startsWith('..') || isAbsolute(folder) ? {} : { folder: folder.split('\\').join('/') }),
      branch: status.branch,
      upstream: status.upstream,
      tracking: !status.born ? 'unborn' : !status.branch ? 'detached' : status.upstream ? 'tracked' : 'none',
      ahead: status.ahead,
      behind: status.behind,
      changes: rawEntries(status.entries).flatMap(mapStatus),
      inProgress,
      hasRemote
    }
  }

  /** {@link getStatus} with Git alone, for a layout Git's files do not tell (`readFolderHead` answers undefined). */
  private async readStatusWithGit(cwd: string): Promise<GitStatusSnapshot> {
    const isRepo = await this.isRepo(cwd, { strict: true })
    if (!isRepo) {
      return { ...NOT_A_REPOSITORY, ...(await statusFolderExists(cwd) ? {} : { missing: true }) }
    }

    const git = this.gitFor(cwd)
    // The reads do not depend on each other, so they run together: on Windows each Git process takes tens of
    // milliseconds to start, and the side card waits for this answer. The count fails, and is not used, without an upstream.
    const [entries, branch, hasHead, foundUpstream, hasRemote, counts, inProgress, prefix] = await Promise.all([
      this.statusEntries(cwd),
      this.currentBranch(cwd),
      git.raw(['rev-parse', '--verify', 'HEAD']).then(() => true).catch(() => false),
      this.upstream(git),
      git.raw(['remote']).then((value) => Boolean(value.trim())).catch(() => false),
      git.raw(['rev-list', '--left-right', '--count', '@{upstream}...HEAD']).catch(() => null),
      this.inProgress(cwd),
      // Where the folder sits in the repository ('' at its top, with a trailing slash below it).
      this.read(cwd, ['rev-parse', '--show-prefix'])
    ])
    const upstream = branch && hasHead ? foundUpstream : null
    const changes = entries.flatMap(mapStatus)

    let ahead = 0
    let behind = 0
    if (upstream && counts !== null) {
      const [behindStr, aheadStr] = counts.trim().split(/\s+/)
      behind = Number(behindStr) || 0
      ahead = Number(aheadStr) || 0
    }

    const folder = prefix === null ? undefined : prefix.trim().replace(/\/+$/, '')
    return { isRepo: true, ...(folder !== undefined ? { folder } : {}), branch, upstream, tracking: !hasHead ? 'unborn' : !branch ? 'detached' : upstream ? 'tracked' : 'none', ahead, behind, changes, inProgress, hasRemote }
  }

  /** The merge, rebase, cherry-pick or revert Git is stopped in, found the way the checkpoint guard finds it. */
  private async inProgress(cwd: string): Promise<GitInProgress | null> {
    const paths = await this.read(cwd, ['rev-parse', ...IN_PROGRESS_GIT_MARKERS.flatMap((marker) => ['--git-path', marker])])
    if (paths === null) return null
    const lines = paths.split(/\r?\n/)
    const found = new Set<GitInProgress>()
    IN_PROGRESS_GIT_MARKERS.forEach((marker, index) => {
      const path = lines[index]
      if (path && existsSync(resolve(cwd, path))) found.add(IN_PROGRESS_KIND[marker])
    })
    return IN_PROGRESS_ORDER.find((kind) => found.has(kind)) ?? null
  }

  private async upstream(git: RepositoryGit, branch?: string): Promise<string | null> {
    return git.raw(['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${branch ?? ''}@{upstream}`]).then((value) => value.trim() || null).catch(() => null)
  }

  /**
   * The diff of one file, named relative to `cwd`. The name is a file name, never a pathspec (`:(literal)`): `:(top)`,
   * `*` and the like match only themselves, so the diff never reaches past the file.
   */
  async getDiff(cwd: string, filePath: string, staged: boolean): Promise<string> {
    if (!await this.isRepo(cwd)) return ''
    const git = this.gitFor(cwd)
    const literal = `:(literal)${filePath}`
    if (staged) {
      return git.raw(['diff', ...NO_DIFF_PROGRAMS, '--cached', '--', literal])
    }

    // Status paths are relative to the repository's top; the file is named relative to `cwd`, which may sit below it.
    const prefix = (await this.read(cwd, ['rev-parse', '--show-prefix']))?.trim() ?? ''
    const normalized = normalizePath(`${prefix}${filePath.replace(/\\/g, '/')}`)
    const entry = (await this.statusEntries(cwd)).find((file) => file.path === normalized)
    if (entry && isUntracked(entry)) {
      const nullPath = process.platform === 'win32' ? 'NUL' : '/dev/null'
      return git.raw(['diff', ...NO_DIFF_PROGRAMS, '--no-index', nullPath, filePath]).catch(() => '')
    }

    return git.raw(['diff', ...NO_DIFF_PROGRAMS, '--', literal])
  }

  async getLog(cwd: string, limit = 30): Promise<GitCommit[]> {
    if (!await this.isRepo(cwd)) return []
    const git = this.gitFor(cwd)
    // Commits reachable from HEAD but not the upstream are local/un-pushed; null without an upstream (or a remote),
    // when every commit counts as local.
    const readUnpushed = async (): Promise<Set<string> | null> => {
      if (!await this.upstream(git)) return null
      const raw = await git.raw(['rev-list', '@{upstream}..HEAD'])
      return new Set(raw.split('\n').map((line) => line.trim()).filter(Boolean))
    }
    // Commits no remote-tracking branch contains, for example on a branch made from a pushed one.
    const readLocalOnly = async (): Promise<Set<string> | null> => {
      const hasRemotes = await git.raw(['for-each-ref', '--count=1', '--format=%(refname)', 'refs/remotes']).then((value) => Boolean(value.trim())).catch(() => false)
      if (!hasRemotes) return null
      return git.raw(['rev-list', `--max-count=${limit}`, 'HEAD', '--not', '--remotes']).then((value) => new Set(value.split('\n').map((line) => line.trim()).filter(Boolean))).catch(() => null)
    }
    // Independent reads, run together so the answer waits for the slowest rather than for all of them in turn.
    const [log, unpushedOrNull, localOnly] = await Promise.all([
      git.raw(['log', '-z', `--max-count=${limit}`, '--format=%H%x00%aI%x00%s%x00%an']),
      readUnpushed().catch(() => null),
      readLocalOnly()
    ])
    const hasUpstream = unpushedOrNull !== null
    const unpushed = unpushedOrNull ?? new Set<string>()

    const fields = log.split('\0')
    const commits: GitCommit[] = []
    for (let index = 0; index + 3 < fields.length; index += 4) {
      const [hash, date, message, author] = fields.slice(index, index + 4) as [string, string, string, string]
      commits.push({
        hash, shortHash: hash.slice(0, 7), message, author, date,
        pushed: hasUpstream && !unpushed.has(hash),
        onRemote: localOnly !== null && !localOnly.has(hash)
      })
    }
    return commits
  }

  async getBranches(cwd: string): Promise<GitBranchInfo> {
    const isRepo = await this.isRepo(cwd)
    if (!isRepo) return { current: null, branches: [] }

    const git = this.gitFor(cwd)
    const summary = await git.branchLocal()
    return {
      current: summary.current ?? null,
      // Thread, agent and workflow branches live under mousse/ and are managed by the app.
      branches: summary.all.filter((name) => !isManagedBranch(name))
    }
  }

  async getDiffStats(cwd: string): Promise<GitDiffStats> {
    const isRepo = await this.isRepo(cwd)
    if (!isRepo) return { additions: 0, deletions: 0, filesChanged: 0 }

    const git = this.gitFor(cwd)
    const parseNumstat = (output: string): GitDiffStats => {
      let additions = 0
      let deletions = 0
      let filesChanged = 0
      for (const line of output.trim().split('\n')) {
        if (!line.trim()) continue
        const [addStr, delStr] = line.split('\t')
        if (addStr === '-' || delStr === undefined) continue
        additions += Number(addStr) || 0
        deletions += Number(delStr) || 0
        filesChanged++
      }
      return { additions, deletions, filesChanged }
    }

    const [unstaged, staged] = await Promise.all([
      this.unstagedNumstat(cwd).catch(() => ''),
      git.raw(['diff', ...NO_DIFF_PROGRAMS, '--cached', '--numstat']).catch(() => '')
    ])

    const unstagedStats = parseNumstat(unstaged)
    const stagedStats = parseNumstat(staged)
    return {
      additions: unstagedStats.additions + stagedStats.additions,
      deletions: unstagedStats.deletions + stagedStats.deletions,
      filesChanged: unstagedStats.filesChanged + stagedStats.filesChanged
    }
  }

  /**
   * `git diff --numstat` of the working tree against the index. Mousse never refreshes the index, so after another tool
   * touched many files Git compares the content of every one of them, on every read. When `diff-files` lists more than a
   * few such files, the ones whose content still matches are sorted out first (`unchangedWorktreePaths`, which
   * remembers them) and only the rest are diffed; a list too long for a command line diffs the whole tree.
   */
  private async unstagedNumstat(cwd: string): Promise<string> {
    const whole = () => this.gitFor(cwd).raw(['diff', ...NO_DIFF_PROGRAMS, '--numstat'])
    const raw = await this.read(cwd, ['diff-files', '-z', '--raw', '--no-abbrev', '--ignore-submodules=dirty'])
    if (raw === null) return whole()
    const records = parseRawDiff(raw)
    const statOnly = records.filter((record) => record.status === 'M' && /^0+$/.test(record.dstSha)).length
    if (statOnly <= NUMSTAT_STAT_ONLY_MAX) return whole()
    // `diff-files` names paths from the top of the repository, wherever it runs.
    const top = await this.toplevel(cwd)
    const unchanged = await unchangedWorktreePaths(top, raw)
    const paths = [...new Set(records.map((record) => record.path).filter((path) => !unchanged.has(path)))]
    if (paths.length === 0) return ''
    if (paths.reduce((total, path) => total + path.length + 12, 0) > NUMSTAT_PATHS_MAX_CHARS) return whole()
    return this.gitFor(top).raw(['diff', ...NO_DIFF_PROGRAMS, '--numstat', '--', ...paths.map((path) => `:(literal)${path}`)])
  }

  /**
   * Runs the changes this app makes to a folder (checkout, commit, pull) one at a
   * time, and none while an agent works there. The queue also holds the repository
   * mutation lease, which every worktree of the repository and every other Git
   * mutation in the app share. Push and Fetch change none of it and never wait here.
   */
  private serialized<T>(cwd: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const leased = () => this.withLease(cwd, operation, signal)
    // A step of an action that holds the repository goes ahead: the changes in line here wait for that same lease.
    return changeFolder(cwd, () => holdsRepositoryMutation() ? leased() : this.inTurn(resolve(cwd), leased, signal))
  }

  /**
   * Push takes turns with what rewrites its branch's last commit (amend, undo), so no commit is rewritten while it is on
   * its way to the remote. No lease is held while it waits.
   */
  private async onBranch<T>(cwd: string, branch: string | null, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const { key } = await resolveRepositoryIdentityAsync(cwd)
    return this.inTurn(`${key}\n${branch ?? ''}`, operation, signal)
  }

  /** A change that rewrites the last commit of the branch checked out, which must still be that one when its turn comes. */
  private async rewriteCommit<T>(cwd: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await refuseWhileAgentWorks(cwd)
    const branch = await this.currentBranch(cwd)
    return this.onBranch(cwd, branch, () => this.serialized(cwd, async () => {
      if (await this.currentBranch(cwd) !== branch) throw gitErrors.create('git_branch_changed')
      return operation()
    }, signal), signal)
  }

  /** Runs what shares a `key` one after another. */
  private inTurn<T>(key: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const previous = turns.get(key) ?? Promise.resolve()
    let turn = false
    const start = () => {
      turn = true
      // A cancel that came while it waited: its turn passes without running anything.
      if (signal?.aborted) throw cancelledError()
      return operation()
    }
    const run = previous.then(start, start)
    const settled = run.then(() => undefined, () => undefined)
    turns.set(key, settled)
    void settled.then(() => {
      if (turns.get(key) === settled) turns.delete(key)
    })
    if (!signal) return run
    // While it waits behind another action, a cancel answers at once instead of when that action ends.
    return new Promise<T>((resolvePromise, reject) => {
      const onAbort = (): void => { if (!turn) reject(cancelledError()) }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
      run.then(resolvePromise, reject).finally(() => signal.removeEventListener('abort', onAbort))
    })
  }

  private async withLease<T>(cwd: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await waitForFolderAccess([resolve(cwd)])
    try {
      await stat(cwd)
    } catch (error) {
      // Init may create a missing directory. An unreadable directory has not been established as missing.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return operation()
      throw error
    }
    const identity = await resolveRepositoryIdentityAsync(cwd)
    // Not a repository yet, or no commit yet: there is nothing a push or an amend could race with.
    if (!identity.capability.allowed) return operation()
    // Background Git actions already hold this lease when they call in; taking it again would wait on itself.
    if (holdsRepositoryMutation(identity.key)) return operation()
    let lease: Awaited<ReturnType<typeof acquireRepositoryLease>>
    try {
      const wait = AbortSignal.timeout(LEASE_WAIT_MS)
      lease = await acquireRepositoryLease(identity, { signal: signal ? AbortSignal.any([wait, signal]) : wait })
    } catch (error) {
      if (error instanceof RepositoryLeaseAbortedError) throw signal?.aborted ? cancelledError() : gitErrors.create('git_busy', error)
      throw error
    }
    try {
      return await operation()
    } finally {
      lease.release()
    }
  }

  /**
   * Turns a folder into a Git repository. Never touches an existing one. A folder that is gone (a thread's worktree the
   * agent removed) is made again, but only when the folder it was in is still there, so a folder on a drive that is not
   * connected is never made on the disk that drive would be mounted on.
   */
  init(cwd: string, userRequested: UserAction): Promise<void> {
    return this.asUser(userRequested, () => this.initNow(cwd))
  }

  private async initNow(cwd: string): Promise<void> {
    await this.serialized(cwd, async () => {
      let info = await stat(cwd).catch(() => null)
      if (!info && (await stat(dirname(cwd)).catch(() => null))?.isDirectory()) {
        await mkdir(cwd).catch(() => undefined)
        info = await stat(cwd).catch(() => null)
      }
      if (!info?.isDirectory()) throw gitErrors.create('git_init_no_folder')
      if (await this.isRepo(cwd)) throw gitErrors.create('git_already_repo')
      await this.gitFor(cwd).raw(['init'])
    })
  }

  /**
   * The top of the repository. Status paths are relative to it, not to the project folder,
   * which can be a subfolder, so every action that takes such paths runs from here.
   */
  private async toplevel(cwd: string): Promise<string> {
    return resolve(await this.read(cwd, ['rev-parse', '--show-toplevel']) ?? cwd)
  }

  /** The status of the whole repository, read with plumbing so that reading it never writes the index. */
  private async statusEntries(cwd: string): Promise<RawEntry[]> {
    return rawEntries(await readWorkingTreeStatus(await this.toplevel(cwd)))
  }

  private async hasHead(cwd: string): Promise<boolean> {
    return (await this.read(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])) !== null
  }

  /**
   * Runs `git <command> --pathspec-from-file` over the paths. The list goes through a
   * temp file because a long list would exceed the
   * command-line limit; the paths are literal, so `*` and `[` in names match themselves.
   */
  private async withPathspecFile(cwd: string, command: readonly string[], paths: readonly string[], fail: GitErrorCode = 'git_failed'): Promise<void> {
    if (paths.length === 0) return
    const dir = await mkdtemp(join(tmpdir(), 'mousse-pathspec-'))
    try {
      const file = join(dir, 'paths')
      await writeFile(file, `${paths.join('\0')}\0`)
      // Stage, unstage and discard: the user's own actions.
      const run = await this.runGit(cwd, [...command, `--pathspec-from-file=${file}`, '--pathspec-file-nul'], { env: { GIT_LITERAL_PATHSPECS: '1' }, userAction: true })
      if (!run.ok) throw failure(fail, run)
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /** Stages the working tree state of these paths, including deletions and new files. Paths with nothing to stage are skipped. */
  stage(cwd: string, userRequested: UserAction, paths: readonly string[], marker?: MarkerOptions): Promise<void> {
    return this.asUser(userRequested, () => this.stageNow(cwd, paths, marker))
  }

  private async stageNow(cwd: string, paths: readonly string[], marker?: MarkerOptions): Promise<void> {
    await this.serialized(cwd, async () => {
      const top = await this.toplevel(cwd)
      await this.keepingMarker(top, marker, async () => {
        const targets = selectEntries(await this.statusEntries(top), paths).filter((entry) => entry.workdir !== '')
        await this.withPathspecFile(top, ['add'], targets.map((entry) => entry.path))
      })
    })
  }

  stageAll(cwd: string, userRequested: UserAction, marker?: MarkerOptions): Promise<void> {
    return this.asUser(userRequested, () => this.stageAllNow(cwd, marker))
  }

  private async stageAllNow(cwd: string, marker?: MarkerOptions): Promise<void> {
    await this.serialized(cwd, async () => {
      const top = await this.toplevel(cwd)
      await this.keepingMarker(top, marker, async () => {
        const run = await this.runGit(top, ['add', '-A'], { userAction: true })
        if (!run.ok) throw failure('git_failed', run)
      })
    })
  }

  /** Takes these paths out of the index and leaves the working tree alone. A staged rename is unstaged on both names. */
  unstage(cwd: string, userRequested: UserAction, paths: readonly string[], marker?: MarkerOptions): Promise<void> {
    return this.asUser(userRequested, () => this.unstageNow(cwd, paths, marker))
  }

  private async unstageNow(cwd: string, paths: readonly string[], marker?: MarkerOptions): Promise<void> {
    await this.serialized(cwd, async () => {
      const top = await this.toplevel(cwd)
      await this.keepingMarker(top, marker, () => this.unstagePaths(top, paths))
    })
  }

  private async unstagePaths(top: string, paths: readonly string[]): Promise<void> {
    const targets = selectEntries(await this.statusEntries(top), paths).filter((entry) => entry.index !== '' && entry.index !== '?' && !isConflicted(entry))
    const names = new Set<string>()
    for (const entry of targets) {
      names.add(entry.path)
      if (entry.index === 'R' && entry.from) names.add(entry.from)
    }
    const unborn = !await this.hasHead(top)
    // `-f` lets `rm --cached` drop an index entry whose content differs from the file; the file itself is kept.
    await this.withPathspecFile(top, unborn ? ['rm', '--cached', '-r', '-f', '--ignore-unmatch'] : ['restore', '--staged'], [...names])
  }

  unstageAll(cwd: string, userRequested: UserAction, marker?: MarkerOptions): Promise<void> {
    return this.asUser(userRequested, () => this.unstageAllNow(cwd, marker))
  }

  private async unstageAllNow(cwd: string, marker?: MarkerOptions): Promise<void> {
    await this.serialized(cwd, async () => {
      const top = await this.toplevel(cwd)
      await this.keepingMarker(top, marker, async () => {
        const unborn = !await this.hasHead(top)
        const run = await this.runGit(top, unborn ? ['rm', '--cached', '-r', '-f', '--ignore-unmatch', '-q', '--', '.'] : ['restore', '--staged', '--', '.'], { userAction: true })
        if (!run.ok) throw failure('git_failed', run)
      })
    })
  }

  /**
   * Throws the changes of these paths away: tracked files go back to HEAD (index and
   * working tree), files HEAD does not have are removed, untracked files are deleted.
   * A copy of their staged, working and conflict versions is kept first, owned by
   * `keep.owner`'s journal (`keepCopy`), and returned; nothing is removed unless it was kept.
   * The copy also holds what Git removes to put a file back: a folder in its place, ignored
   * files included. A repository of its own in that place refuses the discard, naming it.
   * A copy too large to keep refuses the discard with `keep_copy_too_large`, changing nothing.
   *
   * Mousse removes only what the copy proves it holds, and Git only creates (`provenDiscard`): a path where
   * something changed after the copy was read, or was saved again after it was emptied, is left as it is, with its
   * staged version, and named in `left`. The caller confirms first.
   */
  discard(cwd: string, userRequested: UserAction, paths: readonly string[], keep: { owner: string }, marker?: MarkerOptions): Promise<DiscardedCopy | undefined> {
    return this.asUser(userRequested, () => this.discardNow(cwd, paths, keep, marker))
  }

  private async discardNow(cwd: string, paths: readonly string[], keep: { owner: string }, marker?: MarkerOptions): Promise<DiscardedCopy | undefined> {
    return await this.serialized(cwd, async () => {
      const top = await this.toplevel(cwd)
      return this.keepingMarker(top, marker, () => this.discardPaths(top, paths, keep))
    })
  }

  private async discardPaths(top: string, paths: readonly string[], keep: { owner: string }, operation: { type: 'git-discard' | 'git-revert'; action: string } = { type: 'git-discard', action: 'Discard' }): Promise<DiscardedCopy | undefined> {
    const selected = selectEntries(await this.statusEntries(top), paths)
    if (!selected.length) return undefined
    const unborn = !await this.hasHead(top)
    const restore = new Set<string>()
    const remove = new Set<string>()
    const untracked: string[] = []
    for (const entry of selected) {
      if (isUntracked(entry)) {
        // A repository of its own is left alone, as `git clean -d` leaves it: its history is never removed.
        if (!existsSync(join(top, entry.path, '.git'))) untracked.push(entry.path)
        continue
      }
      const pair = `${entry.index || ' '}${entry.workdir || ' '}`
      // A path added to the index (also intent-to-add), the new name of a rename or copy, or a conflict whose "us" side lacks the path has no version in HEAD.
      const absent = unborn || ABSENT_FROM_HEAD_PAIRS.has(pair) || (!isConflicted(entry) && (entry.index === 'A' || entry.index === 'R' || entry.index === 'C' || (entry.index === '' && entry.workdir === 'A')))
      if (absent) remove.add(entry.path)
      else restore.add(entry.path)
      if (!unborn && entry.index === 'R' && entry.from) restore.add(entry.from)
    }
    if (!restore.size && !remove.size && !untracked.length) return undefined
    const run = this.discardGitFor(top)
    // What the index holds now, to tell later whether someone staged something meanwhile.
    const indexBefore = await this.indexEntries(top)
    // A submodule is changed in the index only: its folder is never walked, removed or written. One staged where HEAD
    // has a file is in the way of that file, and the copy refuses it.
    const headModes = unborn ? new Map<string, string>() : await modesIn(top, 'HEAD', [...restore])
    const indexModes = stagedModes(indexBefore)
    const submodule = (path: string): boolean => headModes.has(path) ? headModes.get(path) === '160000' : indexModes.get(path) === '160000'
    // Another Git command holding the index refuses the discard before anything is kept or removed.
    try { await waitForIndexAsync(top, run) } catch (error) { throw this.indexLocked(error) }
    // Every path the discard writes or removes, as it is now, before any of it changes.
    let kept: KeptCopy
    try {
      // HEAD's versions are written at the restored paths, so whatever stands there is kept too: a folder of ignored files, say.
      kept = await keepCopy({ owner: keep.owner, top, operationType: operation.type, action: operation.action, paths: [...new Set([...restore, ...remove, ...untracked])], writes: [...restore].filter((path) => !submodule(path)) })
    } catch (error) {
      throw keepRefusal(error)
    }
    try {
      const { left, indexWritten } = await discardProvenAsync({
        top,
        ...(unborn ? {} : { head: 'HEAD' }),
        restore: [...restore].filter((path) => !submodule(path)),
        remove: [...remove].filter((path) => !submodule(path)),
        untracked,
        indexOnly: [...restore, ...remove].filter(submodule),
        stagedBefore: stagedEntryDigests(indexBefore),
        digests: kept.digests,
        discardGit: run,
        ...(this.options.beforeDiscardUnlink ? { beforeUnlink: this.options.beforeDiscardUnlink } : {})
      })
      return { ...kept, left, ...(indexWritten ? { indexWritten } : {}) }
    } catch (error) {
      throw error instanceof IndexLockedError ? this.indexLocked(error) : error
    }
  }

  /** How `provenDiscard.ts` runs Git in `top`: a write as the person's own action, so it applies the same filters. */
  private discardGitFor(top: string): DiscardGit {
    return async (args, options = {}) => {
      const ran = await this.runGit(top, args, { ...(options.write ? { userAction: true } : {}), ...(options.env ? { env: options.env } : {}), ...(options.input !== undefined ? { input: options.input } : {}) })
      return { status: ran.code, stdout: ran.stdout, stderr: ran.output }
    }
  }

  /** The refusal when another Git command keeps the index locked: nothing was discarded. */
  private indexLocked(error: unknown): unknown {
    if (!(error instanceof IndexLockedError)) return error
    const fixed = gitErrors.create('git_index_locked')
    return new AppError({ code: fixed.code, message: error.message, errorInfo: fixed.errorInfo, details: { path: error.lock } }, error)
  }

  /** The index's entries (`ls-files -s -z`), read without writing the index. */
  private async indexEntries(top: string): Promise<string[]> {
    const run = await this.runGit(top, ['ls-files', '-s', '-z'])
    if (!run.ok) throw failure('git_failed', run)
    return run.stdout.split('\0').filter(Boolean)
  }

  fetch(cwd: string, userRequested: UserAction, options: GitOperationRequest = {}): Promise<GitFetchResult> {
    return this.asUser(userRequested, () => this.fetchNow(cwd, options))
  }

  private async fetchNow(cwd: string, options: GitOperationRequest = {}): Promise<GitFetchResult> {
    return this.runOperation(cwd, 'fetch', options, true, async (live) => {
      await waitForFolderAccess([resolve(cwd)])
      assertNotCancelled(live)
      const git = this.gitFor(cwd)
      const remotes = await this.read(cwd, ['remote'])
      if (!remotes) throw gitErrors.create('git_no_remote')
      const behindBefore = await this.behindCount(git)
      // No pruning and no background gc, whatever the config says: a fetch that was only asked for news must not delete refs or stall on housekeeping.
      const run = await this.runLive(cwd, [...FETCH], live, { env: explicitActionGitEnv(), silenceMs: FETCH_SILENCE_MS })
      if (!run.ok) {
        if (run.cancelled) throw cancelledError()
        if (run.stalled) throw gitErrors.create('git_silence_timeout')
        const code = remoteFailureCode(run.output)
        throw code ? classified(code, run) : failure('git_fetch_failed', run)
      }
      return { behindBefore, behindAfter: await this.behindCount(git) }
    })
  }

  /**
   * How far the branch and its upstream are apart on the remote now, for the side card to say Pull before anything
   * else. The remote branch is fetched into a private ref of Mousse's, counted against HEAD and dropped again: the
   * tracking ref, FETCH_HEAD and everything a person sees stay as they were. No repository lease is taken, so a slow
   * remote never holds up a commit or a checkpoint, and no prompt can open. A shallow clone is left alone, since a
   * fetch there may rewrite its shallow boundary.
   */
  async checkUpstream(cwd: string): Promise<GitUpstreamCheck> {
    if (!await this.isRepo(cwd)) return { state: 'none' }
    const branch = await this.currentBranch(cwd)
    const target = branch ? await this.branchUpstream(cwd, branch) : null
    const head = await this.read(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    if (!branch || !target || !head) return { state: 'none' }
    if (await this.read(cwd, ['rev-parse', '--is-shallow-repository']) === 'true') return { state: 'none' }
    await this.sweepUpstreamCheckRefs(cwd)
    // Named by when it started, so a later check can tell a leftover from a ref another check is using now.
    const ref = `${UPSTREAM_CHECK_REFS}${Date.now()}-${randomUUID()}`
    try {
      const run = await this.runGit(cwd, [...UPSTREAM_CHECK_FETCH, '--', target.remote, `+refs/heads/${target.branch}:${ref}`], {
        env: nonInteractiveGitEnv(),
        signal: AbortSignal.timeout(UPSTREAM_CHECK_TIMEOUT_MS)
      })
      if (!run.ok) {
        const code = remoteFailureCode(run.output)
        const reason = /couldn't find remote ref/i.test(run.output) ? 'gone' : code === 'git_auth_failed' || code === 'git_host_key_unverified' ? 'signed-out' : 'offline'
        return { state: 'unreachable', branch, head, reason, checkedAt: Date.now() }
      }
      const counts = await this.read(cwd, ['rev-list', '--left-right', '--count', `${ref}...${head}`])
      const [behind, ahead] = (counts ?? '').split(/\s+/).map((value) => Number(value) || 0)
      return { state: 'checked', branch, head, ahead: ahead ?? 0, behind: behind ?? 0, checkedAt: Date.now() }
    } finally {
      // A delete a lock refuses leaves the ref for a later check's sweep.
      await this.runGit(cwd, ['update-ref', '-d', ref]).catch(() => undefined)
    }
  }

  /** Removes refs of upstream checks that never cleaned up after themselves, once no check can still be using them. */
  private async sweepUpstreamCheckRefs(cwd: string, now = Date.now()): Promise<void> {
    const listed = await this.read(cwd, ['for-each-ref', '--format=%(refname)', UPSTREAM_CHECK_REFS])
    for (const ref of listed ? listed.split(/\r?\n/) : []) {
      const started = Number(/^refs\/mousse\/upstream-check\/(\d+)-/.exec(ref)?.[1])
      if (Number.isFinite(started) && now - started > UPSTREAM_CHECK_STALE_MS) {
        await this.runGit(cwd, ['update-ref', '-d', ref]).catch(() => undefined)
      }
    }
  }

  private async behindCount(git: RepositoryGit): Promise<number> {
    return git.raw(['rev-list', '--count', 'HEAD..@{upstream}']).then((value) => Number(value.trim()) || 0).catch(() => 0)
  }

  /**
   * Brings in the upstream's commits. Fast-forward only by default; the caller chooses
   * merge or rebase when the branch has diverged. A merge or rebase that stops on
   * conflicts is returned as `conflicted` and left as Git left it, for the user to
   * resolve or abort.
   */
  pull(cwd: string, userRequested: UserAction, options: GitPullOptions & GitOperationRequest = {}): Promise<GitPullResult> {
    return this.asUser(userRequested, () => this.pullNow(cwd, options))
  }

  private async pullNow(cwd: string, options: GitPullOptions & GitOperationRequest = {}): Promise<GitPullResult> {
    const strategy = options.strategy ?? 'ff-only'
    return this.runOperation(cwd, 'pull', options, true, (live) => this.serialized(cwd, async () => {
      assertNotCancelled(live)
      const git = this.gitFor(cwd)
      const branch = await this.currentBranch(cwd)
      if (!branch) throw gitErrors.create('git_detached_head')
      if (!await this.upstream(git)) throw gitErrors.create('git_no_upstream')
      const before = await this.read(cwd, ['rev-parse', 'HEAD'])
      // A merge or rebase already waiting makes Git refuse the pull; that is an error, not a new conflict.
      const waiting = await this.inProgress(cwd)
      // Two steps instead of `git pull`, so only the first can be cancelled. The download changes no file of the
      // folder and may be stopped, and it has the fetch silence timer. A merge or rebase killed halfway can leave
      // changed files with nothing to abort and, on Windows, a lock file, so it never is: not by a timer, not by Cancel.
      const target = await this.branchUpstream(cwd, branch)
      if (target) {
        const fetched = await this.runLive(cwd, [...FETCH, target.remote], live, { env: explicitActionGitEnv(), silenceMs: FETCH_SILENCE_MS })
        if (!fetched.ok) {
          if (fetched.cancelled) throw cancelledError()
          if (fetched.stalled) throw gitErrors.create('git_silence_timeout')
          const code = remoteFailureCode(fetched.output)
          throw code ? classified(code, fetched) : failure('git_pull_failed', fetched)
        }
      }
      assertNotCancelled(live)
      // A merge or rebase already waiting makes Git refuse; there is nothing to check before that.
      if (!waiting) await this.refuseInTheWayForPull(cwd, branch, strategy, target ? `Pulling ${target.remote}/${target.branch}` : 'Pulling')
      assertNotCancelled(live)
      live.stopCancelling()
      // `--no-overwrite-ignore` makes Git itself refuse a fast-forward over an ignored file, should the check above
      // have missed one. It does not stop a real merge (Git 2.50 still writes over an ignored file then) and a rebase
      // does not take it, so those rely on the check alone. A rebase always uses the merge backend, whatever
      // `rebase.backend` says, so it replays commits the way the check worked them out.
      const integrate = strategy === 'ff-only' ? ['merge', '--no-overwrite-ignore', '--ff-only', '@{upstream}'] : strategy === 'merge' ? ['merge', '--no-overwrite-ignore', '--no-edit', '@{upstream}'] : ['rebase', '--merge', '@{upstream}']
      const run = await this.runLive(cwd, integrate, live, { env: explicitActionGitEnv() })
      if (!run.ok) {
        if (!waiting && await this.inProgress(cwd)) return { result: 'conflicted' }
        const text = run.output
        if (/Not possible to fast-forward|Need to specify how to reconcile/i.test(text)) throw classified('git_pull_diverged', run)
        if (/would be overwritten|commit your changes or stash|You have unstaged changes|cannot pull with rebase|cannot rebase/i.test(text)) throw classified('git_pull_dirty', run)
        if (/no tracking information|no upstream/i.test(text)) throw classified('git_no_upstream', run)
        const code = remoteFailureCode(text)
        throw code ? classified(code, run) : failure('git_pull_failed', run)
      }
      const after = await this.read(cwd, ['rev-parse', 'HEAD'])
      if (before === after) return { result: 'up-to-date' }
      if (strategy === 'merge') {
        const parents = (await this.read(cwd, ['rev-list', '--parents', '-n', '1', 'HEAD']))?.split(/\s+/) ?? []
        return { result: parents.length > 2 ? 'merged' : 'fast-forwarded' }
      }
      if (strategy === 'rebase') {
        const forwarded = before !== null && (await this.runGit(cwd, ['merge-base', '--is-ancestor', before, 'HEAD'])).ok
        return { result: forwarded ? 'fast-forwarded' : 'rebased' }
      }
      return { result: 'fast-forwarded' }
    }, live.signal))
  }

  /**
   * Refuses, before anything is written, a switch, a new branch or a pull that would write over or delete a file no
   * commit holds (`findInTheWay`). `plan` lists the paths the command writes, from the top of the checkout; `untracked`
   * counts untracked files too, where Git would not refuse them itself. A check that cannot be made refuses as well.
   */
  private async refuseInTheWay(cwd: string, doing: string, untracked: boolean, plan: (top: string) => Promise<PlannedWrite[]>): Promise<void> {
    let found: InTheWay[]
    try {
      const top = await this.toplevel(cwd)
      found = await findInTheWay(top, await plan(top), { untracked })
    } catch (error) {
      if (error instanceof AppError || error instanceof GitPolicyError || !(error instanceof InTheWayCheckError || error instanceof Error)) throw error
      throw inTheWayUnchecked(doing, error)
    }
    if (found.length) throw inTheWayError(doing, found)
  }

  /** HEAD's commit, or the empty tree in a repository with no commit yet. */
  private async headOrEmpty(top: string): Promise<string> {
    return await this.read(top, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']) ?? emptyTree(top)
  }

  /**
   * The pull's check (`refuseInTheWay`), with what each strategy writes, untracked files included: a rebase replays
   * commits under rules that change on the way, so Git's own check can miss a file that was untracked when it began.
   * - A fast-forward writes the upstream's files.
   * - A merge writes its result (`merge-tree`, with the `-X` options of `branch.<name>.mergeOptions`), with the side
   *   names a folder/file conflict gives files. A merge with the `ours` strategy writes nothing.
   * - A rebase: see `rebaseWrites`. A rebase of a branch that holds a merge replays the merged commits even when the
   *   upstream is already in it.
   * Where Git does nothing or refuses anyway (diverged for a fast-forward, nothing to bring in) nothing is checked.
   */
  private async refuseInTheWayForPull(cwd: string, branch: string, strategy: 'ff-only' | 'merge' | 'rebase', doing: string): Promise<void> {
    const head = await this.read(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
    const upstream = await this.read(cwd, ['rev-parse', '--verify', '--quiet', '@{upstream}^{commit}'])
    if (!head || !upstream || head === upstream) return
    const isAncestor = async (a: string, b: string) => (await this.runGit(cwd, ['merge-base', '--is-ancestor', a, b])).ok
    const behind = await isAncestor(head, upstream)
    const contains = !behind && await isAncestor(upstream, head)
    if (strategy === 'ff-only') {
      if (behind) await this.refuseInTheWay(cwd, doing, true, (top) => plannedWrites(top, head, upstream))
      return
    }
    if (strategy === 'merge') {
      if (contains) return
      const options = await this.mergeOptions(cwd, branch)
      // A fast-forward writes the upstream's files whatever the strategy; a real merge with `ours` keeps HEAD's.
      const fastForward = behind && !options.noFastForward
      if (options.strategy === 'ours' && !fastForward) return
      await this.refuseInTheWay(cwd, doing, true, async (top) => {
        if (fastForward) return plannedWrites(top, head, upstream)
        const merged = await mergeResult(top, head, upstream, { strategyOptions: options.strategyOptions })
        // A Git that cannot work the merge out: the conservative count, not a refusal of every merge.
        if (!merged) return conservativeWrites(top, head, upstream)
        return [...await plannedWrites(top, head, merged.tree), ...conflictWrites(merged.conflicts)]
      })
      return
    }
    // A count that cannot be read is taken as a merge, so the rebase is checked rather than let through.
    if (contains && Number(await this.read(cwd, ['rev-list', '--min-parents=2', '--count', `${upstream}..${head}`]) ?? 1) === 0) return
    await this.refuseInTheWay(cwd, doing, true, (top) => this.rebaseWrites(top, head, upstream))
  }

  /**
   * What `git merge` takes from the branch's configuration (`branch.<name>.mergeOptions`, `merge.ff`): the strategy,
   * its `-X` options, and whether a fast-forward is turned off.
   */
  private async mergeOptions(cwd: string, branch: string): Promise<{ strategy?: string; strategyOptions: string[]; noFastForward: boolean }> {
    const words = (await this.read(cwd, ['config', '--get', `branch.${branch}.mergeOptions`]) ?? '').split(/\s+/).filter(Boolean)
    let strategy: string | undefined
    const strategyOptions: string[] = []
    let noFastForward = (await this.read(cwd, ['config', '--get', 'merge.ff'])) === 'false'
    for (let index = 0; index < words.length; index++) {
      const word = words[index]!
      const value = (long: string, short: string): string | undefined => {
        if (word === long || word === short) return words[++index]
        if (word.startsWith(`${long}=`)) return word.slice(long.length + 1)
        if (word.startsWith(short) && word.length > short.length) return word.slice(short.length)
        return undefined
      }
      const chosen = value('--strategy', '-s')
      if (chosen !== undefined) { strategy = chosen; continue }
      const option = value('--strategy-option', '-X')
      if (option !== undefined) { strategyOptions.push(option); continue }
      if (word === '--no-ff') noFastForward = true
      else if (word === '--ff' || word === '--ff-only') noFastForward = false
    }
    return { ...(strategy ? { strategy } : {}), strategyOptions, noFastForward }
  }

  /**
   * Every path a rebase of `head` onto `upstream` writes. It first takes the files to the upstream, then replays each
   * local commit in turn with the merge backend (`--merge`, which the pull always passes). Each step is worked out as
   * Git will do it (`merge-tree` from the commit's parent), so a change that rename detection moves is counted where it
   * lands; each commit's own paths are counted too, whatever the step did with them. A step that conflicts here may not
   * stop the real rebase (a merge program the repository configures can settle it), so every later commit is counted
   * as well, worked out from the conflicted result. The upstream's own commits are never replayed, only its last state
   * is written. On a Git without `merge-tree --merge-base` the writes are counted the conservative way
   * (`conservativeWrites`); a read that fails fails the check, rather than leave writes uncounted.
   */
  private async rebaseWrites(top: string, head: string, upstream: string): Promise<PlannedWrite[]> {
    const writes = await plannedWrites(top, head, upstream)
    // The commits `git rebase` replays: not merges, and not those whose change the upstream already has.
    const listed = await this.runGit(top, ['rev-list', '--reverse', '--topo-order', '--no-merges', '--cherry-pick', '--right-only', `${upstream}...${head}`])
    // Without the list, the replayed commits would go unchecked.
    if (!listed.ok) throw new InTheWayCheckError(listed.output.trim().split('\n')[0] || 'git rev-list failed')
    const replayed = listed.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
    let onto = upstream
    for (const commit of replayed) {
      const base = await this.read(top, ['rev-parse', '--verify', '--quiet', `${commit}^1^{tree}`]) ?? await emptyTree(top)
      const step = await mergeResult(top, onto, commit, { base })
      // A Git that cannot work the steps out: the conservative count, not a refusal of every rebase.
      if (!step) return conservativeWrites(top, head, upstream)
      writes.push(...await plannedWrites(top, base, commit), ...await plannedWrites(top, onto, step.tree), ...conflictWrites(step.conflicts))
      onto = step.tree
    }
    return writes
  }

  /**
   * Gives up a merge, rebase, cherry-pick or revert that stopped. Only ever called by an explicit user action. What Git's
   * abort writes over is kept first as a copy of `keep.owner`'s, which is returned (`abortKeepingCopy`): a hand
   * resolution, staged versions, conflict stages, and ignored files where Git writes. A copy that cannot be kept refuses
   * the abort, naming the files, and changes nothing.
   */
  abortInProgress(cwd: string, userRequested: UserAction, kind: AbortKind, keep: { owner: string }): Promise<KeptCopy | undefined> {
    return this.asUser(userRequested, () => this.abortInProgressNow(cwd, kind, keep))
  }

  private async abortInProgressNow(cwd: string, kind: AbortKind, keep: { owner: string }): Promise<KeptCopy | undefined> {
    return await this.serialized(cwd, async () => {
      const top = await this.toplevel(cwd)
      try {
        return await abortKeepingCopy({ owner: keep.owner, top, kind, action: 'Abort', abort: async (beforeStart) => {
          const run = await this.runGit(top, [kind, '--abort'], { userAction: true, beforeStart })
          if (!run.ok) throw failure('git_failed', run)
        } })
      } catch (error) {
        // Git stopped after it wrote: its own error, with where the copy is and how to bring those files back.
        if (error instanceof AbortStoppedPartWayError && error.gitError instanceof AppError) {
          const cause = error.gitError
          throw new AppError({ code: cause.code, message: `${cause.message.trim()} ${error.detail}`, errorInfo: cause.errorInfo, details: { ref: error.kept.ref, paths: error.paths } }, error)
        }
        throw keepRefusal(error)
      }
    })
  }

  /**
   * Carries on with a merge, rebase, cherry-pick or revert that stopped, once its conflicts are resolved. Only ever
   * called by an explicit user action. The messages Git prepared are kept as they are (no editor opens); the hooks and
   * `exec` steps Git runs are its own. It is followed like a commit: Cancel stops it, and so does a long silence (a
   * hook or step waiting on a prompt), so it never holds the repository's lease for good. A rebase may stop again:
   * `conflicted` on a later commit's conflict, `paused` on a step that wants the person (`edit`, `break`, a failed
   * `exec`), left as Git left it.
   */
  continueInProgress(cwd: string, userRequested: UserAction, kind: GitInProgress, options: GitOperationRequest = {}): Promise<GitContinueResult> {
    return this.asUser(userRequested, () => this.continueInProgressNow(cwd, kind, options))
  }

  private async continueInProgressNow(cwd: string, kind: GitInProgress, options: GitOperationRequest): Promise<GitContinueResult> {
    return this.runOperation(cwd, 'commit', options, true, (live) => this.serialized(cwd, async () => {
      assertNotCancelled(live)
      const top = await this.toplevel(cwd)
      if (await this.inProgress(top) !== kind) throw gitErrors.create('git_continue_none')
      const unmerged = () => this.read(top, ['diff', '--name-only', '--diff-filter=U'])
      // Git refuses with unmerged paths anyway; saying so first keeps its long message out of the card.
      if (await unmerged()) throw gitErrors.create('git_continue_conflicted')
      // Finishing a merge is a commit of what it prepared; the others have their own --continue.
      const args = kind === 'merge' ? ['commit', '--no-edit'] : [kind, '--continue']
      const run = await this.runLive(top, args, live, {
        env: { ...explicitActionGitEnv(), GIT_EDITOR: 'true' },
        silenceMs: this.options.commitSilenceMs ?? COMMIT_SILENCE_MS,
        hooks: true
      })
      if (run.cancelled) throw cancelledError()
      if (run.stalled) throw gitErrors.create('git_silence_timeout')
      const still = await this.inProgress(top)
      if (still && await unmerged()) return { result: 'conflicted' }
      if (!run.ok) throw failure('git_failed', run)
      return { result: still ? 'paused' : 'done' }
    }, live.signal))
  }

  /** The checked-out branch, or null for a detached HEAD. A failure to read HEAD is not a detached HEAD: it throws. */
  async currentBranch(cwd: string): Promise<string | null> {
    return branchOfHeadRef(await this.gitFor(cwd).raw(['symbolic-ref', '--quiet', 'HEAD'])) ?? null
  }

  /**
   * The remote and branch a local branch is set to push to and track, or null when it has none (an
   * unpublished branch, or one that tracks a local branch).
   */
  async branchUpstream(cwd: string, branch: string): Promise<{ remote: string; branch: string } | null> {
    if (!branch || branch.startsWith('-')) return null
    const remote = await this.read(cwd, ['config', '--get', `branch.${branch}.remote`])
    const merge = await this.read(cwd, ['config', '--get', `branch.${branch}.merge`])
    if (!remote || remote === '.' || !merge?.startsWith('refs/heads/')) return null
    return { remote, branch: merge.slice('refs/heads/'.length) }
  }

  /** Refuses with `git_branch_changed` when `expected` is given and HEAD is on another branch. */
  async assertBranch(cwd: string, expected: string | undefined): Promise<void> {
    if (expected !== undefined && await this.currentBranch(cwd) !== expected) throw gitErrors.create('git_branch_changed')
  }

  /**
   * What a branch adds to its base, for describing it: its commits, a diffstat and the patch. Always read
   * from the named branch's ref, never from HEAD, and bounded in size. The base is its remote-tracking
   * branch when there is one, else the local branch; with neither, nothing is read.
   */
  async readBranchSummary(
    cwd: string,
    { branch, base, remote }: { branch: string; base: string; remote: string | null }
  ): Promise<BranchSummary> {
    const none: BranchSummary = { commits: [], stat: '', patch: '' }
    if (!branch || !base || branch.startsWith('-') || base.startsWith('-') || (remote?.startsWith('-') ?? false)) return none
    const head = `refs/heads/${branch}`
    let from: string | null = null
    for (const ref of [...(remote ? [`refs/remotes/${remote}/${base}`] : []), `refs/heads/${base}`]) {
      if (await this.read(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) !== null) {
        from = ref
        break
      }
    }
    if (!from || await this.read(cwd, ['rev-parse', '--verify', '--quiet', `${head}^{commit}`]) === null) return none
    // No external diff driver or text conversion: a repository's configuration must not run programs here.
    const diff = ['diff', '--no-color', '--no-ext-diff', '--no-textconv']
    const [commits, stat, patch] = await Promise.all([
      this.readDraftCommits(cwd, from, head),
      readBoundedGit(cwd, [...diff, '--stat=100', `${from}...${head}`], 2 * PULL_REQUEST_DRAFT_LIMITS.stat),
      readBoundedGit(cwd, [...diff, '--unified=3', `${from}...${head}`], 2 * PULL_REQUEST_DRAFT_LIMITS.patch)
    ])
    return { commits, stat: stat.trim(), patch }
  }

  /**
   * The newest commits someone wrote on `head` since `from`, newest first, at most `PULL_REQUEST_DRAFT_COMMITS`.
   * Mousse's own commits are told apart by their author and left out before the limit is applied, so a branch of
   * many checkpoints still shows the commits a person or an agent wrote. The authors are read first (small), then
   * the messages of the commits kept (bounded).
   */
  private async readDraftCommits(cwd: string, from: string, head: string): Promise<DraftCommit[]> {
    const authors = await readBoundedGit(cwd, ['log', '--no-color', `--max-count=${DRAFT_COMMITS_SCANNED}`, '--format=%H%x1f%ae', `${from}..${head}`], DRAFT_COMMITS_SCANNED * 160)
    const kept = authors.split('\n').map((line) => line.split('\x1f')).filter(([hash = '', email = '']) => /^[0-9a-f]{40,64}$/.test(hash) && email.trim() !== MOUSSE_COMMIT_EMAIL).map(([hash]) => hash).slice(0, PULL_REQUEST_DRAFT_COMMITS)
    if (kept.length === 0) return []
    const log = await readBoundedGit(cwd, ['log', '--no-color', '--no-walk=unsorted', '--format=%x1e%ae%x1f%s%x1f%b', ...kept], 2 * PULL_REQUEST_DRAFT_LIMITS.commits)
    return userCommits(log.split('\x1e').filter((entry) => entry.trim()).map((entry) => {
      const [authorEmail = '', subject = '', ...body] = entry.split('\x1f')
      return { subject: subject.trim(), body: body.join('\x1f').trim(), authorEmail: authorEmail.trim() }
    }))
  }

  /**
   * The changes the next commit would take, reduced for describing them to a model. Staged changes when
   * any are staged, otherwise the working tree against HEAD with untracked files named only; `all` is a
   * commit that takes everything whatever the index holds (a thread's worktree), leaving out `.mousse/`.
   * Nothing outside that set is read, ignored files are never listed, and what is read is bounded: a patch
   * of `maxBytes` at most, binary files as "Binary files differ", files that changed a great many lines
   * left out of the patch (they stay in the summary), and each list capped.
   */
  async describeCommitInput(cwd: string, options: { all?: boolean; maxBytes?: number; indexOnly?: boolean; indexFile?: string } = {}): Promise<CommitInput> {
    if (!await this.isRepo(cwd)) return EMPTY_COMMIT_INPUT
    const limits = COMMIT_SUGGESTION_LIMITS
    const maxBytes = options.maxBytes ?? limits.diff
    // From the top, like the commit: paths and pathspecs below are relative to it, not to a project subfolder.
    const top = await this.toplevel(cwd)
    // `indexOnly`: exactly what the index (or the private `indexFile`) holds, as a chosen commit takes it.
    const env = options.indexFile ? privateIndexEnv(options.indexFile) : {}
    const staged = options.indexOnly || (!options.all && await readBoundedGit(top, ['diff', ...NO_DIFF_PROGRAMS, '--cached', '--name-only', '-z'], 64) !== '')
    const against = staged || !await this.hasHead(top) ? ['--cached'] : ['HEAD']
    // A repository's configuration must not run programs here: no external diff driver, no text conversion.
    const diff = ['diff', '--no-color', '--no-ext-diff', '--no-textconv']
    const scope = options.all ? [':(exclude).mousse/**'] : []

    const numstatLimit = 64 * 1024
    const numstatRaw = await readBoundedGit(top, [...diff, '--numstat', '-z', ...against, '--', '.', ...scope], numstatLimit, env)
    const entries = parseNumstat(numstatRaw)
    const huge = entries.filter((entry) => (entry.added ?? 0) + (entry.deleted ?? 0) > limits.hugeFileLines)
    const excluded = huge.slice(0, limits.excludedFiles).map((entry) => `:(exclude,literal)${entry.path}`)

    const patchLimit = 3 * maxBytes
    const [statRaw, patchRaw, untrackedRaw] = await Promise.all([
      readBoundedGit(top, [...diff, '--stat=120', `--stat-count=${limits.excludedFiles}`, ...against, '--', '.', ...scope], 2 * limits.stat, env),
      readBoundedGit(top, [...diff, '--unified=3', ...against, '--', '.', ...scope, ...excluded], patchLimit, env),
      // Only a commit that stages everything takes new files; the index alone never does.
      staged ? Promise.resolve('') : readBoundedGit(top, ['ls-files', '--others', '--exclude-standard', '-z'], numstatLimit)
    ])
    const patch = fitPatch(patchRaw, { maxBytes, perFileBytes: Math.floor(maxBytes / 2), readCut: Buffer.byteLength(patchRaw) >= patchLimit - 4 })
    const tracked = entries.map((entry) => entry.path)
    const untracked = untrackedRaw.split('\0').filter((path) => path && !(options.all && (path === '.mousse' || path.startsWith('.mousse/'))))
    const statCut = Buffer.byteLength(statRaw) >= 2 * limits.stat - 4
    const statLines = statRaw.split('\n')
    const stat = statCut ? statLines.slice(0, -1).join('\n') : statRaw
    const files = [...tracked, ...untracked]
    return {
      diff: redactGitText(patch.text),
      stat: redactGitText(stat.trim()),
      truncated: patch.truncated || huge.length > 0 || statCut || files.length > limits.files || Buffer.byteLength(numstatRaw) >= numstatLimit - 4,
      files: files.slice(0, limits.files),
      untracked: untracked.slice(0, limits.files)
    }
  }

  /** A name Git accepts for a branch, and one that cannot be mistaken for an option. */
  private async assertBranchName(cwd: string, name: string): Promise<void> {
    if (isManagedBranch(name)) throw gitErrors.create('git_branch_protected')
    const checked = name.startsWith('-') ? null : await this.read(cwd, ['check-ref-format', '--branch', name])
    if (checked !== name) throw gitErrors.create('git_branch_invalid')
  }

  /**
   * Whether a local branch has exactly this name. `rev-parse refs/heads/<name>` is not enough: a loose ref is
   * a file, so on Windows and macOS it is found whatever the case, while the guards compare names exactly.
   */
  private async branchExists(cwd: string, name: string): Promise<boolean> {
    const listed = await this.read(cwd, ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads/'])
    return (listed ?? '').split('\n').includes(name)
  }

  createBranch(cwd: string, userRequested: UserAction, name: string, options: GitBranchOptions = {}): Promise<void> {
    return this.asUser(userRequested, () => this.createBranchNow(cwd, name, options))
  }

  private async createBranchNow(cwd: string, name: string, options: GitBranchOptions = {}): Promise<void> {
    await this.serialized(cwd, async () => {
      await this.assertBranchName(cwd, name)
      if (await this.branchExists(cwd, name)) throw gitErrors.create('git_branch_exists')
      const from = options.from
      if (from !== undefined && (from.startsWith('-') || await this.read(cwd, ['rev-parse', '--verify', '--quiet', `${from}^{commit}`]) === null)) throw gitErrors.create('git_ref_not_found')
      if (from !== undefined && options.checkout !== false) {
        await this.refuseInTheWay(cwd, `Creating ${name} from ${from}`, false, async (top) => plannedWrites(top, await this.headOrEmpty(top), `${from}^{commit}`))
      }
      const args = options.checkout === false ? ['branch', name] : ['switch', '--no-overwrite-ignore', '-c', name]
      if (from !== undefined) args.push(from)
      const run = await this.runGit(cwd, args)
      if (!run.ok) throw this.checkoutFailure(run, 'git_branch_failed')
    })
  }

  renameBranch(cwd: string, userRequested: UserAction, name: string, newName: string): Promise<void> {
    return this.asUser(userRequested, () => this.renameBranchNow(cwd, name, newName))
  }

  private async renameBranchNow(cwd: string, name: string, newName: string): Promise<void> {
    await this.serialized(cwd, async () => {
      if (isManagedBranch(name)) throw gitErrors.create('git_branch_protected')
      await this.assertBranchName(cwd, newName)
      if (!await this.branchExists(cwd, name)) throw gitErrors.create('git_ref_not_found')
      if (name !== newName && await this.branchExists(cwd, newName)) throw gitErrors.create('git_branch_exists')
      // Git would move the HEAD of every worktree that has the branch checked out, and an agent may work there.
      const holders = (await this.gitFor(cwd).raw(['worktree', 'list', '--porcelain', '-z'])).split('\0').filter((line) => line === `branch refs/heads/${name}`)
      if (holders.length > (await this.currentBranch(cwd) === name ? 1 : 0)) throw gitErrors.create('git_branch_in_worktree')
      const run = await this.runGit(cwd, ['branch', '-m', '--', name, newName])
      if (!run.ok) throw failure('git_branch_failed', run)
    })
  }

  deleteBranch(cwd: string, userRequested: UserAction, name: string, options: GitDeleteBranchOptions = {}): Promise<void> {
    return this.asUser(userRequested, () => this.deleteBranchNow(cwd, name, options))
  }

  private async deleteBranchNow(cwd: string, name: string, options: GitDeleteBranchOptions = {}): Promise<void> {
    await this.serialized(cwd, async () => {
      if (isManagedBranch(name)) throw gitErrors.create('git_branch_protected')
      // Only an exact name is deleted; a differently cased one could still reach the current or a managed branch.
      if (!await this.branchExists(cwd, name)) throw gitErrors.create('git_ref_not_found')
      if ((await this.currentBranch(cwd))?.toLowerCase() === name.toLowerCase()) throw gitErrors.create('git_branch_current')
      const run = await this.runGit(cwd, ['branch', options.force ? '-D' : '-d', '--', name])
      if (run.ok) return
      if (/not fully merged/i.test(run.output)) throw classified('git_branch_unmerged', run)
      if (/checked out at|used by worktree/i.test(run.output)) throw classified('git_branch_in_worktree', run)
      throw failure('git_branch_failed', run)
    })
  }

  private checkoutFailure(run: GitRun, fallback: GitErrorCode): AppError {
    if (/Your local changes to the following files would be overwritten|Please commit your changes or stash them/i.test(run.output)) return classified('git_checkout_dirty', run)
    if (/untracked working tree files would be overwritten/i.test(run.output)) return classified('git_checkout_untracked_collision', run)
    return failure(fallback, run)
  }

  private async switchTo(cwd: string, branch: string, live?: Live): Promise<void> {
    if (branch.startsWith('-')) throw gitErrors.create('git_branch_invalid')
    // Never on a timer, and no Cancel: a checkout killed halfway leaves a half-switched tree. `--no-overwrite-ignore`
    // backs up the check made before (`refuseInTheWayForSwitch`).
    const run = await this.runLive(cwd, ['checkout', '--no-overwrite-ignore', branch, '--'], live, { env: explicitActionGitEnv() })
    if (!run.ok) throw this.checkoutFailure(run, 'git_checkout_failed')
  }

  /**
   * Switches branches. With `dirty: 'stash'` the uncommitted changes (untracked files
   * included) are stashed, the switch happens, and they are re-applied; if re-applying
   * conflicts, the stash is kept and `stashKept` says so.
   */
  checkout(cwd: string, userRequested: UserAction, branch: string, options: GitCheckoutOptions & GitOperationRequest = {}): Promise<GitCheckoutResult> {
    return this.asUser(userRequested, () => this.checkoutNow(cwd, branch, options))
  }

  /**
   * The switch's check (`refuseInTheWay`). Untracked files are left to Git, which refuses to write over them, and to
   * stash and switch, which stashes them first.
   */
  private async refuseInTheWayForSwitch(cwd: string, branch: string): Promise<void> {
    if (branch.startsWith('-')) return
    const target = await this.switchTarget(cwd, branch)
    if (target) await this.refuseInTheWay(cwd, `Switching to ${branch}`, false, async (top) => plannedWrites(top, await this.headOrEmpty(top), target))
  }

  /**
   * The commit `git checkout <branch>` goes to, read as Git reads it: a local branch first, else any commit, else the
   * remote branch of that name it would start a local branch from (the only remote that has one, or
   * `checkout.defaultRemote`). Null for a name none of those match, which Git refuses.
   */
  private async switchTarget(cwd: string, branch: string): Promise<string | null> {
    const commit = (ref: string) => this.read(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
    const direct = await commit(`refs/heads/${branch}`) ?? await commit(branch)
    if (direct) return direct
    const listed = (await this.read(cwd, ['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/remotes/']))?.split('\n') ?? []
    const remotes = new Set((await this.read(cwd, ['remote']))?.split('\n').filter(Boolean) ?? [])
    const matches = listed.map((line) => line.split('\0')).filter(([ref = '']) => [...remotes].some((remote) => ref === `refs/remotes/${remote}/${branch}`))
    if (matches.length === 1) return matches[0]![1] ?? null
    const preferred = await this.read(cwd, ['config', '--get', 'checkout.defaultRemote'])
    return preferred ? commit(`refs/remotes/${preferred}/${branch}`) : null
  }

  private async checkoutNow(cwd: string, branch: string, options: GitCheckoutOptions & GitOperationRequest = {}): Promise<GitCheckoutResult> {
    return this.runOperation(cwd, 'checkout', options, false, (live) => this.serialized(cwd, async () => {
      // Before any stash, so a refusal leaves nothing to put back.
      await this.refuseInTheWayForSwitch(cwd, branch)
      if (options.dirty !== 'stash') {
        await this.switchTo(cwd, branch, live)
        return {}
      }
      const stashRef = () => this.read(cwd, ['rev-parse', '-q', '--verify', 'refs/stash'])
      const before = await stashRef()
      const push = await this.runGit(cwd, ['stash', 'push', '-u', '-m', `mousse: switch to ${branch}`], { userAction: true })
      // With nothing to stash Git exits 0 and says so; popping then would apply an older, unrelated stash.
      const stashed = await stashRef() !== before
      if (!push.ok) {
        // A stash can exist even though Git reported a failure, for example when it could not remove an untracked file.
        if (stashed && !await this.popStash(cwd)) throw gitErrors.create('git_stash_kept', push.output)
        throw failure('git_stash_failed', push)
      }
      try {
        await this.switchTo(cwd, branch, live)
      } catch (error) {
        if (stashed && !await this.popStash(cwd)) throw gitErrors.create('git_stash_kept', error)
        throw error
      }
      if (!stashed) return {}
      return await this.popStash(cwd) ? {} : { stashKept: true }
    }))
  }

  /**
   * Puts the newest stash back, with its staged part, so a file that was staged and edited
   * again comes back the same. If the staged part cannot be re-applied Git refuses before
   * touching anything, and the plain pop still brings the edits back. False means the stash is kept.
   */
  private async popStash(cwd: string): Promise<boolean> {
    const indexed = await this.runGit(cwd, ['stash', 'pop', '--index'], { userAction: true })
    if (indexed.ok) return true
    if (/Conflicts in index|Try without --index/i.test(indexed.output)) return (await this.runGit(cwd, ['stash', 'pop'], { userAction: true })).ok
    return false
  }

  private async hasStagedChanges(cwd: string): Promise<boolean> {
    const run = await this.runGit(cwd, ['diff', ...NO_DIFF_PROGRAMS, '--cached', '--quiet'])
    return !run.ok
  }

  /**
   * Commits the index when anything is staged, so files staged on purpose commit alone.
   * With an empty index, or with `all`, everything is staged first. That `git add -A` is
   * undone if the commit fails (a hook rejects it), so the index is left as the user
   * had it. A commit during a merge keeps the merge's second parent.
   *
   * The undo restores the index from a tree object. A repository with a sparse checkout
   * loses its skip-worktree marks in that restore, and an intent-to-add entry comes back
   * as an untracked file.
   */
  commit(cwd: string, userRequested: UserAction, message: string, options: GitCommitOptions & GitOperationRequest & { place?: SelectionPlace } = {}): Promise<void> {
    return this.asUser(userRequested, () => this.commitNow(cwd, message, options))
  }

  private async commitNow(cwd: string, message: string, options: GitCommitOptions & GitOperationRequest & { place?: SelectionPlace } = {}): Promise<void> {
    // An amend rewrites a commit a push may be sending.
    const inFolder = options.amend ? this.rewriteCommit : this.serialized
    await this.runOperation(cwd, 'commit', options, true, (live) => inFolder.call(this, cwd, async () => {
      assertNotCancelled(live)
      const git = this.gitFor(cwd)
      await this.assertBranch(cwd, options.expectedBranch)
      // `add -A` would record unresolved conflict markers as resolved.
      if ((await this.statusEntries(cwd)).some(isConflicted)) throw gitErrors.create('git_merge_unresolved')
      if (options.amend) await this.assertAmendable(git)
      const { place, selection } = options
      const top = await this.toplevel(cwd)
      const headBefore = await this.read(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])
      if (selection?.mode === 'chosen') {
        if (!place) throw gitErrors.create('git_failed', "A chosen commit needs its folder's selection.")
        // Checked against the whole selection, so a change made since it was shown (a terminal `git add -A`, an agent's commit) refuses.
        const view = await this.readView(top, place, place.kind === 'thread' ? {} : { paths: [] })
        if (view.selection.token !== selection.token) throw selectionErrors.create('stale')
        if (place.kind === 'thread') await this.commitThreadSelection(top, message, view, live)
        else {
          // Exactly the index: never `add -A`, so nothing the person left out comes along.
          if (!options.amend && view.collected.indexEqualsHead && await this.inProgress(cwd) !== 'merge') throw selectionErrors.create('nothing_selected')
          await this.commitIndex(cwd, message, { ...options, all: false, indexOnly: true }, live)
        }
      } else await this.commitIndex(cwd, message, { ...options, all: options.all || selection?.mode === 'all' }, live)
      // After any commit the selection starts over: the marker goes, and so do a thread's choices, made against the old HEAD.
      if (place && await this.read(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']) !== headBefore) await this.selectionCommitted(place)
    }, live.signal))
  }

  /** The commit itself: the index when anything is staged (always, with `indexOnly`), else everything. */
  private async commitIndex(cwd: string, message: string, options: GitCommitOptions & { indexOnly?: boolean }, live: Live): Promise<void> {
    let snapshot: string | null = null
    if (!options.indexOnly && (options.all || !await this.hasStagedChanges(cwd))) {
      const tree = await this.runGit(cwd, ['write-tree'])
      if (!tree.ok) throw failure('git_commit_failed', tree)
      snapshot = tree.stdout.trim()
      // From the top of the repository: the project can be a subfolder, and the checkpoint that follows sweeps the whole tree.
      const add = await this.runGit(await this.toplevel(cwd), ['add', '-A', ...(options.all ? ['--', '.', ':(exclude).mousse/**'] : [])], { userAction: true })
      if (!addedAll(add, ['.mousse'])) {
        await this.restoreIndex(cwd, snapshot, add)
        throw failure('git_commit_failed', add)
      }
      // Nothing to commit is not an error, except that finishing a merge needs a commit even when the tree is unchanged.
      if (!options.amend && !await this.hasStagedChanges(cwd) && await this.inProgress(cwd) !== 'merge') return
    }

    const headBefore = await this.read(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    const lock = await this.indexLock(cwd)
    const lockedBefore = lock !== null && existsSync(lock)
    const run = await this.runLive(cwd, ['commit', ...(options.amend ? ['--amend'] : []), '-m', message], live, { env: explicitActionGitEnv(), silenceMs: this.options.commitSilenceMs ?? COMMIT_SILENCE_MS, hooks: true })
    if (run.ok) return
    // The commit was recorded and only something after it failed or was stopped (a slow post-commit hook). Putting the old index back now would stage the commit's reversal.
    if (await this.read(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']) !== headBefore) return
    let restoreError: unknown = null
    if (snapshot !== null) await this.restoreIndex(cwd, snapshot, run).catch((error: unknown) => { restoreError = error })
    // A Git stopped by force can leave its index lock behind (Windows cannot end a process gently). Whose lock it is cannot be told:
    // Git does not hold it while a hook runs, and a terminal or an editor may have taken it meanwhile. It is never deleted here.
    if ((run.cancelled || run.stalled) && lock !== null && !lockedBefore && existsSync(lock)) throw gitErrors.create('git_index_locked', restoreError, { path: lock })
    if (restoreError) throw restoreError
    if (run.cancelled) throw cancelledError()
    throw run.stalled ? gitErrors.create('git_silence_timeout') : failure('git_commit_failed', run)
  }

  /**
   * A thread's chosen commit, through a commit index built fresh from the current HEAD (`buildCommitIndex`), so it never
   * reverses a newer commit. Hooks run with that index, as `git commit -- <paths>` runs them. The real index changes only
   * when HEAD moved: it then goes to the new HEAD (mixed), the working tree untouched.
   */
  private async commitThreadSelection(top: string, message: string, view: SelectionView, live: Live): Promise<void> {
    const stale = view.all.filter((item) => item.staleChoice).map((item) => item.file.path)
    if (stale.length) throw selectionErrors.create('stale', undefined, { paths: stale })
    const index = await this.buildCommitIndex(top, view, true)
    try {
      const env = privateIndexEnv(index)
      const tree = await this.runGit(top, ['write-tree'], { env })
      if (!tree.ok) throw failure('git_commit_failed', tree)
      const headTree = await this.read(top, ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}']) ?? await emptyTree(top)
      if (tree.stdout.trim() === headTree) throw selectionErrors.create('nothing_selected')
      const headBefore = await this.read(top, ['rev-parse', '--verify', '--quiet', 'HEAD'])
      const run = await this.runLive(top, ['commit', '-m', message], live, { env: { ...explicitActionGitEnv(), ...env }, silenceMs: this.options.commitSilenceMs ?? COMMIT_SILENCE_MS, hooks: true })
      const moved = run.ok || await this.read(top, ['rev-parse', '--verify', '--quiet', 'HEAD']) !== headBefore
      if (moved) {
        // Mixed: the real index matches the new HEAD, so `git status` does not show the commit reversed.
        const reset = await this.runGit(top, ['reset', '-q'], { userAction: true }).catch((error: unknown) => ({ ok: false, output: error instanceof Error ? error.message : String(error) }))
        if (!reset.ok) console.warn('after a chosen commit the index could not be reset to the new HEAD; git status shows the commit reversed until it is', { top, error: reset.output.trim() })
        return
      }
      if (run.cancelled) throw cancelledError()
      throw run.stalled ? gitErrors.create('git_silence_timeout') : failure('git_commit_failed', run)
    } finally {
      await rm(index, { force: true }).catch(() => undefined)
      await rm(`${index}.lock`, { force: true }).catch(() => undefined)
    }
  }

  /**
   * The index a thread's chosen commit takes, in a private file of the worktree's Git folder: the current HEAD, then the
   * working tree of every path the overlay does not name (leaving out `.mousse/`, as a commit of everything does), then
   * the overlay's entries; a left-out path takes the current HEAD's version. `asPerson` runs the working tree's add as
   * the person's own (their filters run), for the commit itself.
   */
  private async buildCommitIndex(top: string, view: SelectionView, asPerson: boolean): Promise<string> {
    const gitDir = await this.read(top, ['rev-parse', '--absolute-git-dir'])
    if (!gitDir) throw gitErrors.create('git_failed')
    await sweepSelectionIndexes(gitDir)
    const file = join(gitDir, `${SELECTION_INDEX_PREFIX}${randomUUID()}.index`)
    try {
      const real = await this.read(top, ['rev-parse', '--git-path', 'index'])
      // A copy keeps the stat data, so only files that changed are read again.
      if (real && existsSync(resolve(top, real))) await copyFile(resolve(top, real), file)
      const env = privateIndexEnv(file)
      const head = view.collected.head
      let reset = await this.runGit(top, head ? ['read-tree', '-m', head] : ['read-tree', '--empty'], { env })
      if (!reset.ok) {
        await rm(file, { force: true })
        reset = await this.runGit(top, head ? ['read-tree', head] : ['read-tree', '--empty'], { env })
        if (!reset.ok) throw failure('git_commit_failed', reset)
      }
      const overlay = view.overlay?.entries ?? {}
      const specs = ['.', ':(exclude).mousse/**', ...Object.keys(overlay).map((path) => `:(exclude,literal)${path}`)]
      const dir = await mkdtemp(join(tmpdir(), 'mousse-pathspec-'))
      try {
        const list = join(dir, 'paths')
        await writeFile(list, `${specs.join('\0')}\0`)
        const add = await this.runGit(top, ['add', '-A', `--pathspec-from-file=${list}`, '--pathspec-file-nul'], { env, ...(asPerson ? { userAction: true } : {}) })
        if (!addedAll(add, ['.mousse', ...Object.keys(overlay)])) throw failure('git_commit_failed', add)
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
      const entries = new Map<string, Entry | null>()
      for (const [path, entry] of Object.entries(overlay)) {
        const state = view.collected.paths.get(path)
        entries.set(path, entry.chosen ?? (state ? state.head : await headEntryOf(this.selectionGit(top), head, path)))
      }
      await this.writeIndexEntries(top, entries, env)
      return file
    } catch (error) {
      await rm(file, { force: true }).catch(() => undefined)
      throw error
    }
  }

  /** After a commit moved HEAD: the marker is cleared, and a thread's overlay emptied (its revision still grows). */
  private async selectionCommitted(place: SelectionPlace): Promise<void> {
    if (place.kind === 'project') await clearMarker(place.markerFile)
    else await writeOverlay(place.overlayFile, await readOverlay(place.overlayFile), {})
  }

  /** Where Git keeps the lock it holds while writing this folder's index. */
  private async indexLock(cwd: string): Promise<string | null> {
    const path = await this.read(cwd, ['rev-parse', '--git-path', 'index.lock'])
    return path ? resolve(cwd, path) : null
  }

  /** Puts the index back as it was before `add -A`. If that fails the caller is told, because everything is staged now. */
  private async restoreIndex(cwd: string, tree: string, cause: GitRun): Promise<void> {
    const run = await this.runGit(cwd, ['read-tree', tree], { userAction: true })
    if (!run.ok) throw gitErrors.create('git_index_restore_failed', redactGitText(`${cause.output}
${run.output}`))
  }

  // ---------------------------------------------------------------------------------------------------------
  // The selection: what the next commit takes (`gitSelection.ts`)

  /** Reads the changes and the selection of `top` (`readSelection`). */
  private readView(top: string, place: SelectionPlace, options: { paths?: readonly string[] }): Promise<SelectionView> {
    return readSelection(this.selectionGit(top), top, place, { ...options, ...(this.options.selectionMaxFiles !== undefined ? { maxFiles: this.options.selectionMaxFiles } : {}) })
  }

  /**
   * Runs a Git action that can move HEAD (switch branch, pull, abort a merge or rebase). When HEAD moved, the project's
   * "everything left out" marker goes: any HEAD change ends it. Returns whether HEAD moved.
   */
  async clearingMarkerWhenHeadMoves<T>(cwd: string, marker: MarkerOptions | undefined, work: () => Promise<T>): Promise<{ result: T; moved: boolean }> {
    if (!marker) return { result: await work(), moved: false }
    const head = () => this.read(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => null)
    const before = await head()
    let moved = false
    let result: T
    try {
      result = await work()
    } finally {
      // Also when the action failed part way, after HEAD moved (a pull that stopped in a conflict).
      moved = await head() !== before
      if (moved) await clearMarker(marker.markerFile).catch(() => undefined)
    }
    return { result, moved }
  }

  /** How the selection code runs Git in `top`: as Mousse's own commands. */
  private selectionGit(top: string): SelectionGit {
    return {
      read: (args, options) => this.runGit(top, args, { ...(options?.env ? { env: options.env } : {}), ...(options?.input !== undefined ? { input: options.input } : {}) }),
      bytes: (args, options) => this.runBytes(top, args, options)
    }
  }

  /** One of Mousse's own Git commands with binary input and output (blobs); `userAction` applies the person's filters as their own commands do. */
  private async runBytes(cwd: string, args: readonly string[], options: { env?: Record<string, string>; input?: Buffer; userAction?: boolean } = {}): Promise<{ ok: boolean; stdout: Buffer; stderr: string }> {
    const guarded = await withoutRepoProgramsAsync(cwd, args, { env: options.env, ...(options.userAction ? { userAction: true } : {}) })
    return new Promise((resolvePromise) => {
      const child = timeGitChild(() => spawnGit(gitFile(), guarded, {
        cwd,
        env: gitEnvFor(repoProgramEnv({ ...process.env, ...englishMessagesEnv(), GIT_OPTIONAL_LOCKS: '0', ...options.env })),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      }))
      const out: Buffer[] = []
      const err: Buffer[] = []
      child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
      child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
      child.stdin.on('error', () => undefined)
      child.stdin.end(options.input ?? Buffer.alloc(0))
      child.on('error', (error) => resolvePromise({ ok: false, stdout: Buffer.alloc(0), stderr: error.message }))
      child.on('close', (code) => resolvePromise({ ok: code === 0, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') }))
    })
  }

  /** HEAD → working tree as hunks, and what of it the selection holds (`git.changes`). Reads only; blobs are stored. */
  async readChanges(cwd: string, place: SelectionPlace, options: { paths?: readonly string[] } = {}): Promise<GitChangesResult> {
    if (!await this.isRepo(cwd)) return { files: [], selection: { state: 'untouched', token: '' }, truncated: false }
    const top = await this.toplevel(cwd)
    const view = await this.readView(top, place, options)
    return { files: view.files.map((item) => item.file), selection: view.selection, truncated: view.truncated }
  }

  /**
   * Includes or leaves out one file, or some of its hunks or lines (`git.include`). Refused with `stale` when the file's
   * `version` is not what was shown, `whole_file_only` for hunks of a file only whole can be chosen in, and
   * `git_merge_unresolved` for a conflict.
   */
  include(cwd: string, userRequested: UserAction, place: SelectionPlace, request: GitIncludeRequest): Promise<GitIncludeResult> {
    return this.asUser(userRequested, () => this.serialized(cwd, async () => {
      const top = await this.toplevel(cwd)
      const git = this.selectionGit(top)
      const read = () => this.readView(top, place, { paths: [request.path] })
      let view = await read()
      let target = fileOf(view, request.path)
      if (!target || target.file.version !== request.version) throw selectionErrors.create('stale')
      if (target.file.change === 'conflict') throw gitErrors.create('git_merge_unresolved')
      const partial = Boolean(request.hunks?.length || request.lines?.length)
      if (partial && target.file.wholeFileOnly) throw selectionErrors.create('whole_file_only')
      if (place.kind === 'project' && view.selection.state === 'untouched') {
        if (view.collected.unmerged) throw gitErrors.create('git_merge_unresolved')
        // The first choice starts from everything included, as `Commit all` showed it. The index equals HEAD here, so
        // nothing staged elsewhere is written over.
        await this.stageEverything(top)
        view = await read()
        target = fileOf(view, request.path)
        if (!target) throw selectionErrors.create('stale')
      }
      const wanted = partial ? await this.chosenEntries(git, target, request) : wholeEntries(target, request.include)
      if (place.kind === 'project') await this.writeProjectSelection(top, place, target, wanted, request.include && !partial)
      else await this.writeThreadSelection(place, view, wanted)
      const after = await read()
      const file = fileOf(after, request.path)?.file
      return { path: target.file.path, version: file?.version ?? '', included: file?.included ?? (request.include ? 'yes' : 'no'), selection: after.selection }
    }))
  }

  /** Includes or leaves out everything (`git.include({ all: true })`). */
  includeAll(cwd: string, userRequested: UserAction, place: SelectionPlace, include: boolean): Promise<{ selection: GitSelectionState }> {
    return this.asUser(userRequested, () => this.serialized(cwd, async () => {
      const top = await this.toplevel(cwd)
      const view = await this.readView(top, place, {})
      if (view.collected.unmerged) throw gitErrors.create('git_merge_unresolved')
      if (place.kind === 'project') {
        await this.keepDiverged(top, place, view.all.filter((item) => item.file.indexDiverged), include ? 'Include all' : 'Leave out all')
        if (include) {
          await this.stageEverything(top)
          await this.settleMarker(top, place.markerFile, false)
        } else {
          const unborn = !view.collected.head
          const run = await this.runGit(top, unborn ? ['rm', '--cached', '-r', '-f', '-q', '--ignore-unmatch', '--', '.'] : ['reset', '-q', '--', '.'], { userAction: true })
          if (!run.ok) throw failure('git_failed', run)
          await this.settleMarker(top, place.markerFile, true)
        }
      } else {
        const entries: Record<string, OverlayEntry> = {}
        if (!include) {
          // Every changed file, listed or past the limit: nothing unseen comes along after "Leave out all".
          for (const item of view.all) {
            for (const path of item.paths) {
              const state = view.collected.paths.get(path)
              entries[path] = { head: state?.head ?? null, working: state?.work ?? null, chosen: null }
            }
          }
        }
        await writeOverlay(place.overlayFile, view.overlay!, entries)
      }
      return { selection: (await this.readView(top, place, { paths: [] })).selection }
    }))
  }

  /** `git add -A` from the top, leaving out `.mousse/`: everything included. */
  private async stageEverything(top: string): Promise<void> {
    const run = await this.runGit(top, ['add', '-A', '--', '.', ':(exclude).mousse/**'], { userAction: true })
    if (!addedAll(run, ['.mousse'])) throw failure('git_failed', run)
  }

  /** The entries a choice of hunks or lines makes: the working tree's when all is chosen, HEAD's when nothing is, else a new blob. */
  private async chosenEntries(git: SelectionGit, target: FileView, request: GitIncludeRequest): Promise<Map<string, Entry | null>> {
    const text = target.text
    if (!text?.choices) throw selectionErrors.create('whole_file_only')
    const choices: Choices = text.choices.map((row) => [...row])
    const byId = new Map(text.hunks.map((hunk, index) => [hunk.id, index]))
    for (const id of request.hunks ?? []) {
      const index = byId.get(id)
      if (index === undefined) throw selectionErrors.create('stale')
      choices[index] = text.hunks[index]!.lines.map((line) => (line.kind === ' ' ? true : request.include))
    }
    for (const pick of request.lines ?? []) {
      const index = byId.get(pick.hunk)
      if (index === undefined) throw selectionErrors.create('stale')
      const hunk = text.hunks[index]!
      if (hunk.block) throw selectionErrors.create('whole_file_only')
      for (const at of pick.indexes) {
        const line = hunk.lines[at]
        if (!line || line.kind === ' ') throw new AppError({ code: 'invalid_params', message: 'lines must name added or removed lines of the hunk.', errorInfo: { category: 'invalid', retryable: false } })
        choices[index]![at] = request.include
      }
    }
    const changed = (hunk: number, line: number) => text.hunks[hunk]!.lines[line]!.kind !== ' '
    const all = choices.every((row, hunk) => row.every((value, line) => value || !changed(hunk, line)))
    const none = choices.every((row, hunk) => row.every((value, line) => !value || !changed(hunk, line)))
    if (all) return new Map([[target.file.path, target.work]])
    if (none) return new Map([[target.file.path, target.head]])
    const oid = await storeBlob(git, applyChoices(text.head, text.hunks, choices))
    return new Map([[target.file.path, { mode: (target.work ?? target.head)!.mode, oid }]])
  }

  /**
   * Writes a project folder's choice into the real index. A whole file included is staged by Git itself (its filters
   * run, as `git add` does); every other entry is written as chosen. A staged version Mousse cannot explain is kept as a
   * copy first, since this replaces it.
   */
  private async writeProjectSelection(top: string, place: Extract<SelectionPlace, { kind: 'project' }>, target: FileView, wanted: Map<string, Entry | null>, wholeInclude: boolean): Promise<void> {
    if (target.file.indexDiverged) await this.keepDiverged(top, place, [target], wholeInclude ? 'Include' : 'Leave out')
    if (wholeInclude) await this.withPathspecFile(top, ['add', '-A'], target.paths)
    else await this.writeIndexEntries(top, wanted)
    // Choosing in Mousse records the marker: an index equal to HEAD now means everything left out.
    await this.settleMarker(top, place.markerFile, true)
  }

  /** Keeps the staged and working versions of files whose staged version is about to be replaced. */
  private async keepDiverged(top: string, place: Extract<SelectionPlace, { kind: 'project' }>, files: readonly FileView[], action: string): Promise<void> {
    if (!files.length) return
    if (!place.keepOwner) throw gitErrors.create('keep_copy_refused')
    try {
      await keepCopy({ owner: place.keepOwner, top, operationType: 'git-discard', action, paths: files.flatMap((item) => item.paths) })
    } catch (error) {
      throw keepRefusal(error)
    }
  }

  /** Writes a thread's choice into its overlay. A path chosen as the working tree has it leaves the overlay. */
  private async writeThreadSelection(place: Extract<SelectionPlace, { kind: 'thread' }>, view: SelectionView, wanted: Map<string, Entry | null>): Promise<void> {
    const entries = { ...view.overlay!.entries }
    for (const [path, entry] of wanted) {
      const state = view.collected.paths.get(path)
      const head = state?.head ?? null
      const work = state?.work ?? null
      if (sameEntry(entry, work)) delete entries[path]
      else entries[path] = { head, working: work, chosen: sameEntry(entry, head) ? null : entry }
    }
    await writeOverlay(place.overlayFile, view.overlay!, entries)
  }

  /** Sets index entries (`update-index --index-info`); null removes the path. `env` names a private index. */
  private async writeIndexEntries(top: string, entries: Map<string, Entry | null>, env?: Record<string, string>): Promise<void> {
    if (!entries.size) return
    const sha256 = (await this.read(top, ['rev-parse', '--show-object-format'])) === 'sha256'
    const zero = '0'.repeat(sha256 ? 64 : 40)
    const input = [...entries].map(([path, entry]) => (entry ? `${entry.mode} ${entry.oid}\t${path}` : `0 ${zero}\t${path}`)).join('\0') + '\0'
    const run = await this.runGit(top, ['update-index', '-z', '--index-info'], { input, ...(env ? { env } : { userAction: true }) })
    if (!run.ok) throw gitFailure(run, 'Git could not write the selection.')
  }

  /**
   * Runs an index write Mousse makes for the person (`git.stage`, `git.unstage`, `git.discard`) so it keeps the marker
   * only when it held right before the write: a terminal's `git add -A` is never taken for the person's choice.
   */
  private async keepingMarker<T>(top: string, marker: MarkerOptions | undefined, work: () => Promise<T>): Promise<T> {
    if (!marker) return work()
    const before = await indexState(this.selectionGit(top))
    const held = await markerMatches(marker.markerFile, top, before.head, before.indexDigest)
    const result = await work()
    await this.settleMarker(top, marker.markerFile, held)
    return result
  }

  /** Records the marker for the index as it is now when `chosen` and the index equals HEAD; otherwise clears it. */
  private async settleMarker(top: string, markerFile: string, chosen: boolean): Promise<void> {
    const now = await indexState(this.selectionGit(top))
    if (chosen && now.indexEqualsHead) await recordMarker(markerFile, top, now.head, now.indexDigest)
    else await clearMarker(markerFile)
  }

  /**
   * Undoes the last commit of a project folder (`git.undoLastCommit`): a soft reset, so the working tree and the index
   * keep its changes. Only a local, unpushed commit with one parent, while no merge or rebase is under way, and only the
   * commit the person saw (`expectedHead`).
   */
  undoLastCommit(cwd: string, userRequested: UserAction, expectedHead: string, place?: SelectionPlace): Promise<void> {
    return this.asUser(userRequested, () => this.rewriteCommit(cwd, async () => {
      const top = await this.toplevel(cwd)
      const head = await this.read(top, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
      if (!head) throw gitErrors.create('git_amend_no_commit')
      if (head !== expectedHead) throw selectionErrors.create('stale')
      if (await this.inProgress(top) || (await this.statusEntries(top)).some(isConflicted)) throw gitErrors.create('git_merge_unresolved')
      const parents = (await this.read(top, ['rev-list', '--parents', '-n', '1', head]))?.split(/\s+/).filter(Boolean) ?? []
      if (parents.length <= 1) throw selectionErrors.create('git_undo_root')
      if (parents.length > 2) throw selectionErrors.create('git_undo_merge')
      await this.assertAmendable(this.gitFor(top))
      const run = await this.runGit(top, ['reset', '--soft', `${head}^`], { userAction: true })
      if (!run.ok) throw failure('git_failed', run)
      if (place?.kind === 'project') await clearMarker(place.markerFile)
    }))
  }

  /**
   * What a chosen commit would take, described for a commit message (`git.suggestCommitMessage` with `selection`):
   * the index in a project folder, the commit index a thread's overlay builds in a thread. `stale` when the token is old.
   */
  async describeSelection(cwd: string, place: SelectionPlace, token: string): Promise<CommitInput> {
    if (!await this.isRepo(cwd)) return EMPTY_COMMIT_INPUT
    const top = await this.toplevel(cwd)
    const view = await this.readView(top, place, place.kind === 'thread' ? {} : { paths: [] })
    if (view.selection.token !== token) throw selectionErrors.create('stale')
    if (place.kind === 'project') return this.describeCommitInput(cwd, { indexOnly: true })
    if (view.all.some((item) => item.staleChoice)) throw selectionErrors.create('stale')
    const index = await this.buildCommitIndex(top, view, false)
    try {
      return await this.describeCommitInput(cwd, { indexOnly: true, indexFile: index })
    } finally {
      await rm(index, { force: true }).catch(() => undefined)
    }
  }

  // ---------------------------------------------------------------------------------------------------------
  // Revert and restore (`gitRevert.ts`)

  /**
   * Makes chosen hunks or lines of one listed file, or the whole file (both paths of a rename), match HEAD in the working
   * tree and in the selection (`git.revert`). A copy is kept for `keep.owner` first, and the revert is recorded in its
   * journal, so `restoreReverted` can put it back. Refused with `stale` when the file's `version` is not what was shown or
   * the file changed before it was written (it is then left as it is), `whole_file_only` for hunks of a file only whole
   * can be reverted in, or whose bytes would not survive the write, and `git_merge_unresolved` for a conflict.
   *
   * A whole file goes back the way Discard puts it back (its path and filter rules). Hunks and lines are written as Git's
   * built-in conversion of the new content (line endings), and only when the file on disk is that conversion of what Git
   * read, so the lines left alone keep their bytes. In a project folder the index entry loses the reverted changes too;
   * in a thread the overlay entry does, and a whole file leaves the overlay.
   *
   * The record names only the paths the revert changed, and what it left there as worked out from what it wrote, so a
   * restore never takes someone's newer save or staging for the revert's.
   */
  revert(cwd: string, userRequested: UserAction, place: SelectionPlace, request: GitRevertRequest, keep: { owner: string }): Promise<GitRevertResult> {
    return this.asUser(userRequested, () => this.serialized(cwd, async () => {
      const top = await this.toplevel(cwd)
      const git = this.selectionGit(top)
      const view = await this.readView(top, place, { paths: [request.path] })
      const target = fileOf(view, request.path)
      if (!target || target.file.version !== request.version) throw selectionErrors.create('stale')
      if (target.file.change === 'conflict') throw gitErrors.create('git_merge_unresolved')
      const partial = Boolean(request.hunks?.length || request.lines?.length)
      if (partial && target.file.wholeFileOnly) throw selectionErrors.create('whole_file_only')
      const markerHeld = place.kind === 'project' ? await this.markerHolds(top, place.markerFile) : false
      const keepChoices = partial ? revertedChoices(target, request) : null
      const done = keepChoices ? await this.revertHunks(top, git, place, view, target, keepChoices, keep) : await this.revertWhole(top, place, view, target, keep)
      if (place.kind === 'project') await this.settleMarker(top, place.markerFile, markerHeld)
      const at = Date.now()
      const paths = done.after.map((item) => item.path)
      const record: RevertRecord = {
        version: 1,
        top,
        path: target.file.path,
        ...(target.file.oldPath !== undefined ? { oldPath: target.file.oldPath } : {}),
        paths,
        after: done.after,
        ...(done.overlay ? { overlay: done.overlay } : {}),
        permissions: Object.fromEntries([...done.kept.permissions].filter(([path]) => paths.includes(path))),
        summary: revertSummary(target.file.path, target.file.oldPath, request.lines?.length ? 0 : request.hunks?.length ?? 0, request.lines?.reduce((sum, pick) => sum + pick.indexes.length, 0) ?? 0),
        at,
        windowMs: done.kept.windowMs
      }
      recordRevert(keep.owner, done.kept.operationId, done.kept.ref, done.kept.sha, record)
      const version = fileOf(await this.readView(top, place, { paths: [target.file.path] }), target.file.path)?.file.version ?? ''
      return { revertId: done.kept.operationId, keptUntil: at + done.kept.windowMs, path: target.file.path, version, ...(done.left ? { left: done.left } : {}) }
    }))
  }

  /** Whether the project folder's "everything left out" marker holds for HEAD and the index right now. */
  private async markerHolds(top: string, markerFile: string): Promise<boolean> {
    const now = await indexState(this.selectionGit(top))
    return markerMatches(markerFile, top, now.head, now.indexDigest)
  }

  /** The bytes Git writes for `oid` at `path` (line endings and the other built-in conversion), or null. */
  private async checkoutBytes(git: SelectionGit, path: string, oid: string): Promise<Buffer | null> {
    const run = await git.bytes(['cat-file', '--filters', `--path=${path}`, oid])
    return run.ok ? run.stdout : null
  }

  /** The repository's own Git folder, where a revert makes its new files before they replace the working ones. */
  private async scratchOf(top: string): Promise<string> {
    const found = await this.read(top, ['rev-parse', '--absolute-git-dir'])
    if (!found) throw new AppError({ code: 'git_failed', message: 'Git could not name the repository folder.', errorInfo: { category: 'internal', retryable: true } })
    return found
  }

  /**
   * Writes index entries (null removes the path) as one compare-and-swap under Git's own index lock
   * (`commitIndexAsync`): each changes only while its entries are still `before` (null: none). `written` names the
   * digest of each path's entries as written; a path someone staged meanwhile keeps their staging and is left out.
   * `beforeCommit` runs under the lock, after that comparison; false writes nothing (`aborted`). `locked`: the lock
   * stayed taken and nothing was written.
   */
  private async commitIndexEntries(top: string, entries: ReadonlyMap<string, Entry | null>, before: ReadonlyMap<string, string | null>, beforeCommit?: (restaged: ReadonlySet<string>) => Promise<boolean>): Promise<{ written: Map<string, string | null>; aborted?: boolean; locked?: string }> {
    const put = new Map<string, string>()
    const drop: string[] = []
    for (const [path, entry] of entries) {
      if (entry) put.set(path, `${entry.mode} ${entry.oid}\t${path}`)
      else drop.push(path)
    }
    const expected = new Map<string, string>()
    for (const [path, digest] of before) if (digest !== null) expected.set(path, digest)
    const committed = await commitIndexAsync(top, this.discardGitFor(top), undefined, expected, { put, drop, sparse: [], wholeTree: false, ...(beforeCommit ? { beforeCommit } : {}) })
    const written = new Map<string, string | null>()
    if (committed.locked) return { written, locked: committed.locked }
    if (committed.aborted) return { written, aborted: true }
    for (const path of entries.keys()) if (!committed.restaged.includes(path)) written.set(path, committed.written?.get(path) ?? null)
    return { written }
  }

  /**
   * {@link commitIndexEntries} with `writes` made under the same lock ({@link writeProvenUndoable}), once the index is
   * proven still as planned and right before it is replaced: the files and the index change together, or neither does.
   * A path staged by someone else meanwhile stops the writes with `stopRestaged` (a restore); otherwise their staging
   * stays and the files are written (a revert). `locked`: nothing was written. When the index cannot be replaced after
   * the files were written, the files are put back where they still hold what was written, and the error names any path
   * that could not be.
   */
  private async commitWithWrites(top: string, scratch: string, entries: ReadonlyMap<string, Entry | null>, before: ReadonlyMap<string, string | null>, writes: readonly ProvenWrite[], stopRestaged: boolean): Promise<{ written: Map<string, string | null>; locked?: string; stopped?: string }> {
    let stopped: string | undefined
    let undo: (() => string[]) | undefined
    try {
      const committed = await this.commitIndexEntries(top, entries, before, async (restaged) => {
        stopped = stopRestaged ? [...restaged][0] : undefined
        if (stopped === undefined) ({ stopped, undo } = await writeProvenUndoable(top, scratch, writes))
        return stopped === undefined
      })
      return { written: committed.written, ...(committed.locked ? { locked: committed.locked } : {}), ...(stopped !== undefined ? { stopped } : {}) }
    } catch (error) {
      throw notPutBack(error, undo?.() ?? [])
    }
  }

  /** Reverts hunks or lines of one text file: the file is rewritten with the rest of its changes, proven unchanged first. */
  private async revertHunks(top: string, git: SelectionGit, place: SelectionPlace, view: SelectionView, target: FileView, keepChoices: Choices, keep: { owner: string }): Promise<RevertDone> {
    const text = target.text
    if (!text) throw selectionErrors.create('whole_file_only')
    const path = target.file.path
    const content = applyChoices(text.head, text.hunks, keepChoices)
    const oid = await storeBlob(git, content)
    const gitMode = (target.work ?? target.head)!.mode
    // The file on disk, and whether it is Git's checkout of what Git read or that content as it is: the new bytes are
    // made the same way, so the lines the revert leaves keep their bytes. Anything else could not be written faithfully.
    let expected: PathDigest = null
    let checkout = true
    let mode = modeBits(gitMode)
    if (target.work) {
      const full = join(top, ...path.split('/'))
      const info = await lstat(full).catch(() => null)
      if (!info?.isFile()) throw selectionErrors.create('stale')
      const raw = await readFile(full)
      if (await addedBlob(git, path, raw) !== target.work.oid) throw selectionErrors.create('stale')
      if ((await this.checkoutBytes(git, path, target.work.oid))?.equals(raw)) checkout = true
      else if (Buffer.concat(text.work).equals(raw)) checkout = false
      else throw selectionErrors.create('whole_file_only')
      mode = info.mode & 0o7777
      expected = fileDigest(raw)
    }
    const bytes = checkout ? await this.checkoutBytes(git, path, oid) : content
    if (!bytes || await addedBlob(git, path, bytes) !== oid) throw selectionErrors.create('whole_file_only')
    const scratch = await this.scratchOf(top)

    // The selection loses the reverted changes too; the changes it held otherwise stay as they were.
    const headBytes = Buffer.concat(text.head)
    const entryFor = async (selected: Buffer, entryMode: string): Promise<Entry | null> => {
      if (selected.equals(headBytes)) return target.head
      if (selected.equals(content)) return { mode: entryMode, oid }
      return { mode: entryMode, oid: await storeBlob(git, selected) }
    }
    const reduced = text.choices ? applyChoices(text.head, text.hunks, text.choices.map((row, hunk) => row.map((value, line) => value && keepChoices[hunk]![line]!))) : null
    // Project folders: the index entries the revert left, as it wrote them (or as they were shown, when it wrote none).
    const shown = place.kind === 'project' ? stagedEntryDigests(view.collected.paths.get(path)?.stages ?? []).get(path) ?? null : undefined
    let index: string | null | undefined = shown
    // Nothing chosen yet (`Commit all`): the index is HEAD's and stays so.
    let staged: { entry: Entry | null } | undefined
    if (place.kind === 'project' && reduced && view.selection.state === 'chosen') {
      const entry = await entryFor(reduced, target.selected?.mode ?? gitMode)
      if (!sameEntry(entry, target.selected)) staged = { entry }
    }

    let kept: KeptCopy
    try {
      kept = await keepCopy({ owner: keep.owner, top, operationType: 'git-revert', action: 'Revert', paths: [path] })
    } catch (error) {
      throw keepRefusal(error)
    }
    // The copy holds what the new bytes were made from; a file saved in between is someone's newer work.
    const keptDigest = kept.digests.get(path)
    if ((keptDigest === undefined ? null : `file:${keptDigest}`) !== expected) throw selectionErrors.create('stale')
    const writes: ProvenWrite[] = [{ path, expected, next: { kind: 'file', bytes, mode } }]
    if (staged) {
      // The file is written under Git's index lock, right before the staged version loses the reverted changes: a
      // locked index refuses before anything is written, so the change never stays staged behind a reverted file.
      // Staged by someone else meanwhile: the file is reverted, their staging stays, and a restore leaves it.
      const committed = await this.commitWithWrites(top, scratch, new Map([[path, staged.entry]]), new Map([[path, shown ?? null]]), writes, false)
      if (committed.locked) throw indexLockedError(committed.locked, 'Nothing was reverted.')
      if (committed.stopped !== undefined) throw selectionErrors.create('stale')
      index = committed.written.has(path) ? committed.written.get(path)! : undefined
    } else if (await writeProven(top, scratch, writes) !== undefined) {
      throw selectionErrors.create('stale')
    }

    let overlay: RevertDone['overlay']
    if (place.kind !== 'project') {
      const current = view.overlay!
      const before = current.entries[path]
      if (before && reduced) {
        const working: Entry = { mode: gitMode, oid }
        const chosen = await entryFor(reduced, before.chosen?.mode ?? gitMode)
        const entries = { ...current.entries }
        if (sameEntry(chosen, working)) delete entries[path]
        else entries[path] = { head: target.head, working, chosen: sameEntry(chosen, target.head) ? null : chosen }
        await writeOverlay(place.overlayFile, current, entries)
        overlay = { before: { [path]: before }, after: { [path]: entries[path] ?? null } }
      }
    }
    return { kept, after: [{ path, work: fileDigest(bytes), ...(index !== undefined ? { index } : {}) }], ...(overlay ? { overlay } : {}) }
  }

  /**
   * What Git writes from HEAD at each path, as a {@link PathDigest}: a file's checkout bytes (its filters and line
   * endings applied, as Discard writes it), a link's target, `other` for a submodule, null where HEAD has nothing, and
   * {@link UNKNOWN_DIGEST} when Git cannot tell. Worked out before anything is written.
   */
  private async headCheckoutDigests(top: string, paths: readonly string[]): Promise<Map<string, PathDigest>> {
    const out = new Map<string, PathDigest>(paths.map((path) => [path, null]))
    const head = await this.read(top, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
    if (!head) return out
    const listing = await this.runGit(top, ['ls-tree', '-z', '--full-tree', head, '--', ...paths], { env: { GIT_LITERAL_PATHSPECS: '1' } })
    if (!listing.ok) return new Map(paths.map((path) => [path, UNKNOWN_DIGEST]))
    // Set at any level (`git init` sets it in the repository where it probes); unset, Git for Windows writes links as
    // files, and Git elsewhere makes links.
    const symlinks = await this.read(top, ['config', '--type=bool', 'core.symlinks'])
    const links = symlinks === null || symlinks === '' ? process.platform !== 'win32' : symlinks === 'true'
    for (const line of listing.stdout.split('\0')) {
      const tab = line.indexOf('\t')
      const path = line.slice(tab + 1)
      if (tab < 0 || !out.has(path)) continue
      const [mode, kind, oid] = line.slice(0, tab).split(' ')
      if (kind !== 'blob') {
        out.set(path, mode === '160000' ? 'other' : UNKNOWN_DIGEST)
        continue
      }
      if (mode === '120000') {
        const run = await this.runBytes(top, ['cat-file', 'blob', oid!])
        // Without links (`core.symlinks` false) Git writes the target as a file.
        out.set(path, run.ok ? (links ? linkDigest(run.stdout) : fileDigest(run.stdout)) : UNKNOWN_DIGEST)
        continue
      }
      const run = await this.runBytes(top, ['cat-file', '--filters', `--path=${path}`, oid!], { userAction: true })
      out.set(path, run.ok ? fileDigest(run.stdout) : UNKNOWN_DIGEST)
    }
    return out
  }

  /** Reverts a whole file, or both paths of a rename, the way Discard puts files back: a copy first, then proven writes. */
  private async revertWhole(top: string, place: SelectionPlace, view: SelectionView, target: FileView, keep: { owner: string }): Promise<RevertDone> {
    const wrote = await this.headCheckoutDigests(top, target.paths)
    const kept = await this.discardPaths(top, target.paths, keep, { type: 'git-revert', action: 'Revert' })
    if (!kept) throw selectionErrors.create('stale')
    const reasons = new Map(kept.left.map((item) => [item.path, item.reason]))
    // Only what the revert itself changed is recorded. A path Discard's proof left as it was (changed meanwhile), saved
    // again after it was emptied, or partly removed holds someone's newer work, which a restore must never write over.
    const after: RevertedPath[] = []
    for (const path of target.paths) {
      const reason = reasons.get(path)
      if (reason === undefined) after.push({ path, work: wrote.get(path) ?? null, ...(place.kind === 'project' ? { index: kept.indexWritten?.get(path) ?? null } : {}) })
      // Written, but its staged version stayed (staged anew meanwhile, or the index stayed locked): the file only.
      else if (reason === 'restaged' || reason === 'locked') after.push({ path, work: wrote.get(path) ?? null })
      // Emptied, and Git could not write HEAD's version: a restore writes the copy back only while it stays empty.
      else if (reason === 'failed') after.push({ path, work: null })
    }
    // Nothing was changed: refused, and the copy is left to its window.
    if (!after.length) throw kept.left.some((item) => item.reason === 'unwritable') ? selectionErrors.create('whole_file_only') : selectionErrors.create('stale')
    let overlay: RevertDone['overlay']
    if (place.kind === 'thread') {
      // The paths the revert wrote now equal HEAD: they leave the overlay. A path it left keeps its entry.
      const written = after.map((item) => item.path)
      const current = view.overlay!
      const before = Object.fromEntries(written.map((path) => [path, current.entries[path] ?? null]))
      if (Object.values(before).some(Boolean)) {
        const entries = { ...current.entries }
        for (const path of written) delete entries[path]
        await writeOverlay(place.overlayFile, current, entries)
        overlay = { before, after: Object.fromEntries(written.map((path) => [path, null])) }
      }
    }
    const left = kept.left.length ? kept.left.map((item) => `${item.path} (${item.reason})`).join(', ') : undefined
    return { kept, after, ...(overlay ? { overlay } : {}), ...(left ? { left: `Left as it was: ${left}.` } : {}) }
  }

  /**
   * Puts a revert back (`git.restoreReverted`) when every path is still what the revert left: the working tree, and in a
   * project folder the index too. A thread's overlay is not compared, so choosing another hunk of the file does not block
   * it; it gets back the entries it had when the revert changed them. Paths already as kept (a retry, or Undo in the
   * chat) count as restored, and only the overlay is put back. `changed`: something else changed a path; nothing is
   * written and the blobs of that path, now and as kept, are named. `expired`: the copy is gone. With `check`, nothing is
   * written: `pending` says a write is needed (the caller then runs it as a recorded action).
   *
   * Every path changes, or none does: in a project folder the files are written under Git's index lock, right before the
   * staged versions go back, so nothing can be staged in between. `keep.also` names other journals the revert may be
   * recorded in (a thread whose place in its project's folder changed since).
   */
  restoreReverted(cwd: string, userRequested: UserAction, place: SelectionPlace, revertId: string, keep: { owner: string; also?: readonly string[] }, options: { check?: boolean } = {}): Promise<GitRestoreRevertedResult | { pending: true }> {
    return this.asUser(userRequested, () => this.serialized(cwd, async () => {
      const top = await this.toplevel(cwd)
      let owner = keep.owner
      let found = findRevert(owner, revertId)
      for (const other of keep.also ?? []) {
        if (found) break
        found = findRevert(other, revertId)
        if (found) owner = other
      }
      const expired = { restored: false, reason: 'expired' } as const
      if (!found || !sameFolder(found.record.top, top)) return expired
      const revert: FoundRevert = found
      if (await this.read(top, ['rev-parse', '--verify', '--quiet', `${revert.ref}^{commit}`]) !== revert.sha) return expired
      const git = this.selectionGit(top)
      const { record } = revert
      const kept = await this.keptPaths(top, git, revert)
      const afterOf = new Map(record.after.map((item) => [item.path, item]))
      // A path whose index the revert did not write (someone staged it meanwhile) keeps whatever is staged.
      const indexed = (path: string): boolean => place.kind === 'project' && afterOf.get(path)?.index !== undefined
      const index = place.kind === 'project' ? stagedEntryDigests(await this.indexEntries(top)) : new Map<string, string>()
      const now = new Map<string, PathDigest>()
      for (const path of record.paths) now.set(path, await pathDigest(top, path))
      const keptIndex = (path: string): string | null => {
        const staged = kept.get(path)?.staged
        return staged ? stagedEntryDigests([`${staged.mode} ${staged.oid} 0\t${path}`]).get(path)! : null
      }
      const atKept = (path: string): boolean => now.get(path) === (kept.get(path)?.digest ?? null) && (!indexed(path) || (index.get(path) ?? null) === keptIndex(path))
      // The file and the staged version each either still as the revert left them or already as kept, whichever the other
      // is: a restore stopped between the two (the files put back, the index not) finishes, and only Mousse's own writes
      // are written over.
      const workKnown = (path: string): boolean => now.get(path) === (kept.get(path)?.digest ?? null) || now.get(path) === (afterOf.get(path)?.work ?? null)
      const indexKnown = (path: string): boolean => !indexed(path) || (index.get(path) ?? null) === keptIndex(path) || (index.get(path) ?? null) === (afterOf.get(path)!.index ?? null)
      const changed = async (path: string): Promise<GitRestoreRevertedResult> => {
        const currentBlob = await this.blobAt(git, top, path)
        const keptBlob = kept.get(path)?.entry?.oid
        return { restored: false, reason: 'changed', ...(currentBlob ? { currentBlob } : {}), ...(keptBlob ? { keptBlob } : {}) }
      }
      const restored = async (overlay: boolean): Promise<GitRestoreRevertedResult> => {
        if (overlay && place.kind === 'thread' && record.overlay) await this.restoreOverlay(place.overlayFile, record.overlay)
        if (!revert.restored) recordRestored(owner, revertId)
        return { restored: true }
      }
      // Put back another way (a retry, or chat Undo): the thread's earlier choices come back too, once.
      if (record.paths.every(atKept)) return restored(!revert.restored)
      const moved = record.paths.find((path) => !workKnown(path) || !indexKnown(path))
      if (moved !== undefined) return changed(moved)
      if (options.check) return { pending: true }

      const writes: ProvenWrite[] = []
      for (const path of record.paths) {
        const want = kept.get(path)
        // A submodule's folder is never written; only its index entry goes back.
        if (now.get(path) === (want?.digest ?? null) || want?.entry?.mode === '160000') continue
        const entry = want?.entry
        const next: Replacement = !entry || !want?.bytes ? { kind: 'absent' }
          : want.link ? { kind: 'link', target: want.bytes }
            : { kind: 'file', bytes: want.bytes, mode: record.permissions?.[path] ?? modeBits(entry.mode) }
        writes.push({ path, expected: afterOf.get(path)?.work ?? null, next })
      }
      const scratch = await this.scratchOf(top)
      let stopped: string | undefined
      if (place.kind === 'project') {
        const markerHeld = await this.markerHolds(top, place.markerFile)
        // The staged versions as they were, for the paths whose index the revert wrote and that are not back already.
        const entries = new Map<string, Entry | null>()
        const before = new Map<string, string | null>()
        for (const path of record.paths) {
          if (!indexed(path) || (index.get(path) ?? null) === keptIndex(path)) continue
          entries.set(path, kept.get(path)?.staged ?? null)
          before.set(path, afterOf.get(path)!.index ?? null)
        }
        if (entries.size) {
          // The files are written under Git's index lock, once the index is proven still as the revert left it, and the
          // staged versions replace the index right after: both change, or neither does.
          const committed = await this.commitWithWrites(top, scratch, entries, before, writes, true)
          if (committed.locked) throw indexLockedError(committed.locked, 'Nothing was restored.')
          stopped = committed.stopped
        } else {
          stopped = await writeProven(top, scratch, writes)
        }
        await this.settleMarker(top, place.markerFile, markerHeld)
      } else {
        stopped = await writeProven(top, scratch, writes)
      }
      if (stopped !== undefined) return changed(stopped)
      return restored(true)
    }))
  }

  /** Gives a thread's overlay back the entries a revert changed, where they are still as the revert left them. */
  private async restoreOverlay(overlayFile: string, recorded: NonNullable<RevertRecord['overlay']>): Promise<void> {
    const current = await readOverlay(overlayFile)
    const same = (a: OverlayEntry | null | undefined, b: OverlayEntry | null | undefined): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
    const paths = Object.keys(recorded.after)
    // A choice made since stays.
    if (!paths.every((path) => same(current.entries[path], recorded.after[path]))) return
    const entries = { ...current.entries }
    for (const path of paths) {
      const before = recorded.before[path]
      if (before) entries[path] = before
      else delete entries[path]
    }
    await writeOverlay(overlayFile, current, entries)
  }

  /**
   * What the copy of a revert holds at each of its paths: the working version (its entry, bytes, digest, and whether it
   * was a link) and the staged one. Where Git ignores permission bits the copy's mode is the index's, so a file that
   * stood where the index has a link has a link's mode; the copy notes permission bits for files only, which tells them apart.
   */
  private async keptPaths(top: string, git: SelectionGit, found: FoundRevert): Promise<Map<string, { entry: Entry | null; bytes?: Buffer; digest: PathDigest; link: boolean; staged: Entry | null }>> {
    const listed = async (commit: string): Promise<Map<string, Entry>> => {
      const run = await git.read(['ls-tree', '-z', '-r', '--full-tree', commit, '--', ...found.record.paths], { env: { GIT_LITERAL_PATHSPECS: '1' } })
      if (!run.ok) throw gitFailure(run, 'Git could not read the kept copy.')
      const out = new Map<string, Entry>()
      for (const line of run.stdout.split('\0')) {
        const tab = line.indexOf('\t')
        if (tab < 0) continue
        const [mode, , oid] = line.slice(0, tab).split(' ')
        out.set(line.slice(tab + 1), { mode: mode!, oid: oid! })
      }
      return out
    }
    const working = found.record.paths.length ? await listed(found.sha) : new Map<string, Entry>()
    const staged = found.record.paths.length ? await listed(`${found.sha}^2`) : new Map<string, Entry>()
    const out = new Map<string, { entry: Entry | null; bytes?: Buffer; digest: PathDigest; link: boolean; staged: Entry | null }>()
    for (const path of found.record.paths) {
      const entry = working.get(path) ?? null
      const link = entry?.mode === '120000' && found.record.permissions?.[path] === undefined
      let bytes: Buffer | undefined
      // A submodule's folder: what `pathDigest` names any folder.
      let digest: PathDigest = entry?.mode === '160000' ? 'other' : null
      if (entry && entry.mode !== '160000') {
        const run = await git.bytes(['cat-file', 'blob', entry.oid])
        if (!run.ok) throw gitFailure(run, 'Git could not read the kept copy.')
        bytes = run.stdout
        digest = link ? linkDigest(bytes) : fileDigest(bytes)
      }
      out.set(path, { entry, ...(bytes ? { bytes } : {}), digest, link, staged: staged.get(path) ?? null })
    }
    return out
  }

  /** The blob of what stands at `path` now, its bytes as they are (a link's target), stored; undefined for nothing or a folder. */
  private async blobAt(git: SelectionGit, top: string, path: string): Promise<string | undefined> {
    const full = join(top, ...path.split('/'))
    const info = await lstat(full).catch(() => null)
    if (!info || !(info.isFile() || info.isSymbolicLink())) return undefined
    const bytes = info.isSymbolicLink() ? Buffer.from(await readlink(full)) : await readFile(full)
    return (await storeBlob(git, bytes).catch(() => undefined)) ?? undefined
  }

  /**
   * The reverts of this folder its owners can still restore (`git.revertedList`), newest first. Reads only. A thread
   * working in its project's folder names both journals its reverts may be in.
   */
  async revertedList(cwd: string, owners: string | readonly string[]): Promise<GitRevertedItem[]> {
    if (!await this.isRepo(cwd)) return []
    const top = await this.toplevel(cwd)
    const refs = new Set(((await this.read(top, ['for-each-ref', '--format=%(refname) %(objectname)', PRESERVED_REFS])) ?? '').split(/\r?\n/))
    const found = new Map<string, FoundRevert>()
    for (const owner of typeof owners === 'string' ? [owners] : owners) for (const item of revertsOf(owner, top)) if (!found.has(item.revertId)) found.set(item.revertId, item)
    return [...found.values()]
      .filter((item) => !item.restored && refs.has(`${item.ref} ${item.sha}`))
      .sort((a, b) => b.record.at - a.record.at)
      .slice(0, REVERTED_LIST_MAX)
      .map((item) => ({
        revertId: item.revertId,
        path: item.record.path,
        ...(item.record.oldPath !== undefined ? { oldPath: item.record.oldPath } : {}),
        at: item.record.at,
        keptUntil: item.record.at + item.record.windowMs,
        summary: item.record.summary
      }))
  }

  async lastCommitMessage(cwd: string): Promise<string | null> {
    if (!await this.isRepo(cwd)) return null
    return this.gitFor(cwd).raw(['log', '-1', '--format=%B']).then((value) => value.trim() || null).catch(() => null)
  }

  /**
   * Amending a commit any remote already has would need a force push, which is never
   * done. This also covers a new branch whose only commit came from a pushed branch.
   */
  private async assertAmendable(git: RepositoryGit): Promise<void> {
    const hasHead = await git.raw(['rev-parse', '--verify', 'HEAD']).then(() => true).catch(() => false)
    if (!hasHead) throw gitErrors.create('git_amend_no_commit')
    const onRemote = await git.raw(['for-each-ref', '--count=1', '--contains', 'HEAD', '--format=%(refname)', 'refs/remotes'])
      .then((value) => Boolean(value.trim()))
    if (onRemote) throw gitErrors.create('git_amend_pushed')
  }

  /** Resolves with what the server took, or null when it had it already. */
  push(cwd: string, userRequested: UserAction, options: GitPushOptions & GitPushTarget & GitOperationRequest = {}): Promise<GitPushed | null> {
    return this.asUser(userRequested, () => this.runOperation(cwd, 'push', options, true, (live) => this.pushNow(cwd, options, live)))
  }

  private async pushNow(cwd: string, options: GitPushOptions & GitPushTarget, live: Live): Promise<GitPushed | null> {
    const current = await this.currentBranch(cwd)
    assertNotCancelled(live)
    if (!current) throw gitErrors.create('git_detached_head')
    // The branch the person saw, by name and never HEAD: an agent or a terminal can switch branches before or during the push.
    const branch = options.expectedBranch ?? current
    // A pull request's branch only takes the one checked out: it belongs to the thread, not to a branch the agent left.
    if (branch !== current && (options.toBranch !== undefined || !await this.read(cwd, ['show-ref', '--verify', `refs/heads/${branch}`]))) throw gitErrors.create('git_branch_changed')
    return this.onBranch(cwd, branch, () => this.pushBranch(cwd, branch, options, live), live.signal)
  }

  private async pushBranch(cwd: string, branch: string, options: GitPushTarget, live: Live): Promise<GitPushed | null> {
    const git = this.gitFor(cwd)
    const source = `refs/heads/${branch}`
    const commit = await this.read(cwd, ['rev-parse', '--verify', source]) ?? ''
    const pushed = (run: GitRun, target: Omit<GitPushed, 'commit'>): GitPushed | null =>
      commit && !/^Everything up-to-date$/m.test(run.output) ? { remote: target.remote, branch: target.branch, commit } : null
    if (options.toRemote !== undefined || options.toBranch !== undefined) {
      const { toRemote, toBranch } = options
      if (!toRemote || !toBranch) throw gitErrors.create('git_branch_invalid')
      // Both names reach Git as arguments: the remote must be one this folder has, the branch a valid branch name.
      const remotes = (await this.read(cwd, ['remote']) ?? '').split('\n').map((line) => line.trim()).filter(Boolean)
      if (toRemote.startsWith('-') || !remotes.includes(toRemote)) throw gitErrors.create('git_no_remote')
      if (toBranch.startsWith('-') || await this.read(cwd, ['check-ref-format', '--branch', toBranch]) !== toBranch) throw gitErrors.create('git_branch_invalid')
      // The thread's own branch is published under the name the pull request's head branch has there. No `-u`: the
      // branch keeps no upstream, so a push after the link is gone cannot follow it to the pull request's branch.
      const run = await this.runLive(cwd, [...PUSH, toRemote, `${source}:refs/heads/${toBranch}`], live, { env: explicitActionGitEnv(), silenceMs: PUSH_SILENCE_MS, hooks: true })
      if (run.ok) return pushed(run, { remote: toRemote, branch: toBranch })
      if (run.cancelled) throw cancelledError()
      if (run.stalled) throw gitErrors.create('git_silence_timeout')
      throw this.pushFailure(run)
    }
    const target = await this.pushTarget(cwd, git, branch)
    // Both sides are always named in full (`refs/heads/<branch>:refs/heads/<branch>`), so `push.default`, a remote's
    // push refspecs or `--mirror` config cannot widen the push to other branches. Progress output keeps a
    // slow but healthy upload from looking silent; a push that does go silent is waiting on a prompt nobody
    // can answer and is stopped.
    const run = await this.runLive(cwd, [...PUSH, ...(target.publish ? ['-u'] : []), target.remote, `${source}:refs/heads/${target.branch}`], live, { env: explicitActionGitEnv(), silenceMs: PUSH_SILENCE_MS, hooks: true })
    if (run.ok) return pushed(run, target)
    if (run.cancelled) throw cancelledError()
    if (run.stalled) throw gitErrors.create('git_silence_timeout')
    throw this.pushFailure(run)
  }

  private pushFailure(run: GitRun): AppError {
    const text = run.output
    const remoteCode = remoteFailureCode(text)
    if (remoteCode) return classified(remoteCode, run)
    if (/\[remote rejected\]/i.test(text)) return classified('git_push_rejected_by_remote', run)
    if (isPushRejected(text)) return classified('git_push_rejected', run)
    return failure('git_push_failed', run)
  }

  /**
   * Where Push sends the current branch: always one branch, named in full. The user's config still picks
   * the destination, the way Git would for a plain `git push`:
   * - the remote is `branch.<name>.pushRemote`, else `remote.pushDefault`, else the upstream's remote;
   * - with `push.default=current` the branch keeps its name there; with `upstream` it goes to the upstream
   *   branch, which must be on that remote; otherwise (`simple`, the default) it keeps its name, and an
   *   upstream with another name on the same remote is refused, so a branch made from `origin/main` never
   *   pushes into `main`. `matching` and `nothing` act as `simple`: Push names one branch, never all of them;
   * - a branch without an upstream is published under its own name and tracked (`-u`).
   */
  private async pushTarget(cwd: string, git: RepositoryGit, branch: string): Promise<{ remote: string; branch: string; publish: boolean }> {
    const config = (key: string): Promise<string | null> =>
      git.raw(['config', '--get', key]).then((value) => value.trim() || null).catch(() => null)
    const [pushRemote, pushDefault, mode, remotes, upstream] = await Promise.all([
      config(`branch.${branch}.pushRemote`),
      config('remote.pushDefault'),
      config('push.default'),
      git.raw(['remote']).then((value) => value.split('\n').map((line) => line.trim()).filter(Boolean)).catch(() => []),
      this.branchUpstream(cwd, branch)
    ])
    const named = (remote: string | null): string | null => (remote && !remote.startsWith('-') ? remote : null)
    if (upstream) {
      const remote = named(pushRemote) ?? named(pushDefault) ?? named(upstream.remote)
      if (!remote) throw gitErrors.create('git_no_remote')
      const style = mode?.toLowerCase()
      if (style === 'current') return { remote, branch, publish: false }
      if (style === 'upstream' || style === 'tracking') {
        if (remote !== upstream.remote) throw gitErrors.create('git_upstream_elsewhere')
        return { remote, branch: upstream.branch, publish: false }
      }
      if (remote === upstream.remote && upstream.branch !== branch) throw gitErrors.create('git_upstream_name_differs')
      return { remote, branch, publish: false }
    }
    // Tracking a local branch: there is nothing on a remote to push to, and publishing would replace that choice.
    if (await this.upstream(git, branch)) throw gitErrors.create('git_upstream_local')
    const remote = named(choosePushRemote({ pushRemote, pushDefault, remotes }))
    if (!remote) throw gitErrors.create('git_no_remote')
    return { remote, branch, publish: true }
  }
}
