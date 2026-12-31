import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import {
  asListed,
  checkStateOf,
  parseRepositoryPage,
  pullRequestIdentityKey,
  sameLinkedPullRequest,
  type CreatePullRequestResult,
  type GitPullRequestInfo,
  type PullRequestActionResult,
  type PullRequestBaseBranches,
  type PullRequestDetail,
  type PullRequestDraft,
  type PullRequestFormInput,
  type PullRequestIdentity,
  type PullRequestMergeMethod,
  type PullRequestRef,
  type PullRequestScope,
  type ThreadPullRequestLink,
  type ThreadPullRequestSummary,
  type ViewedPullRequest
} from '../../shared/pullRequests'
import type { IssueDetail, IssueLabel } from '../../shared/issues'
import type { PullRequestChange, PullRequestChanged, PullRequestTarget } from '../../shared/pullRequestChanges'
import { isQualifiedId } from '../../shared/threadRef'
import type { GitPullRequestLookup } from '../../shared/types'
import { errorText, ipcErrorLine } from '../lib/errorText'
import { failureReason, failureResetAt } from '../lib/githubSignIn'
import { openPullRequestTabs, viewedPullRequestKey, withPullRequestOpen, withPullRequestTab, type OpenPullRequest } from '../lib/openPullRequests'
import { errorCodeOf } from '../lib/threadSetup'
import { anyTurnEnded } from '../lib/turnEnded'
import { joinNameChanges, withPullRequestAnswer, withPullRequestChange } from '../components/pullRequestHeaderLogic'
import { useAppStore } from './appStore'

/**
 * One shared pull request lookup per folder and branch, and one shared detail (review state, comments,
 * each check) per folder and pull request number, read through the daemon. Requests for the same entry
 * share a single in-flight fetch, and nothing polls: an entry refreshes when a section mounts, the window
 * regains focus or a run ends, or the branch is pushed. Focus and run ends look up a branch only when it
 * has an upstream, since an unpushed branch has no pull request to find; a pull request that was found
 * keeps refreshing either way (its checks and merged state change), until it is merged.
 */

/** A lookup or detail younger than this satisfies an ordinary (not forced) request. */
export const PULL_REQUEST_MAX_AGE_MS = 60_000

export interface PullRequestEntry {
  lookup: GitPullRequestLookup | null
  fetchedAt: number
}

/** What the host last said about one pull request or issue; `error` is the host's message when the last read failed (the previous detail stays). */
export interface ReadEntry<T> {
  detail: T | null
  /** When the host was asked for `detail`, by the clock of the computer that asked (`GitPullRequestInfo.askedAt`); a pull request's only. */
  askedAt?: number
  error: string | null
  /** Why the last read failed, when the daemon said (`unauthenticated`, `not-found`, …). */
  errorReason?: string | null
  /** When the host answers again (ISO) after a `rate-limited` failure, when it said. */
  resetAt?: string | null
  /** Read on this computer, though a thread of another one links it: that one could not. A change goes the same way. */
  readHere?: boolean
  /** When `detail` was last read; a failed read leaves it. */
  checkedAt?: number | null
  /** When the last read ended, failed or not. */
  fetchedAt: number
}

export type PullRequestDetailEntry = ReadEntry<PullRequestDetail>

interface PullRequestState {
  entries: Record<string, PullRequestEntry>
  /** Details by folder and pull request number. */
  details: Record<string, PullRequestDetailEntry>
  /** Details read by explicit repository identity (`pullRequestIdentityKey`), e.g. from clicking a PR link in chat. */
  viewedDetails: Record<string, PullRequestDetailEntry>
  /** Issues read by their repository and number, under the same key with the kind (`viewedPullRequestKey`). */
  viewedIssues: Record<string, ReadEntry<IssueDetail>>
  /** Changes sent to the host and not answered yet, by the page's identity (`pullRequestIdentityKey`), oldest first. */
  pendingChanges: Record<string, readonly PendingChange[]>
  /** When something was last changed on the host from here: the lists read before may not show it. */
  hostChangedAt: number
  /** The scope the create form is open for; the form shows in the section of that folder and branch. */
  createForm: PullRequestScope | null
  /** The surface whose button opened the form; only that surface shows it, so it never opens twice. */
  createFormHost: PullRequestFormHost
}

/** `labels`: the ones the change may add, for their colours while it is on its way. */
interface PendingChange {
  change: PullRequestChange
  labels: readonly IssueLabel[]
}

/** The surfaces that can show the Create PR form: the side card's Git section, the Git panel's diff toolbar and the pull request panel. */
export type PullRequestFormHost = 'changes' | 'pull-request-panel'

export const useGitPullRequestStore = create<PullRequestState>(() => ({
  entries: {},
  details: {},
  viewedDetails: {},
  viewedIssues: {},
  pendingChanges: {},
  hostChangedAt: 0,
  createForm: null,
  createFormHost: 'changes'
}))

/** Lookups kept in memory; the least recently fetched ones that no section shows go first. */
const MAX_PULL_REQUEST_ENTRIES = 200
const MAX_PULL_REQUEST_DETAILS = 100

/** `path` here and in the functions below is the folder's key (`folderKey`), never a path on disk. */
export function pullRequestKey(path: string, branch: string): string {
  return `${path}\u0000${branch}`
}

export function pullRequestDetailKey(path: string, number: number): string {
  return `${path}\u0000${number}`
}

export interface PullRequestRefreshOptions {
  /** Fetch again even if the lookup is fresh, and again after a fetch already in flight. */
  force?: boolean
  projectId?: string
  /** The thread whose folder the lookup runs in; wins over `projectId`, so a worktree thread asks about its own folder. */
  threadId?: string
}

interface Flight {
  promise: Promise<void>
  rerun: boolean
}

const flights = new Map<string, Flight>()

/**
 * Reads into one entry, one read at a time: an ordinary request joins the read in flight and is answered by an entry
 * younger than `PULL_REQUEST_MAX_AGE_MS`; a forced one always reads, once more after a read already in flight.
 */
function readShared(running: Map<string, Flight>, key: string, fetchedAt: number | undefined, forced: boolean, read: (force: boolean) => Promise<void>): Promise<void> {
  const flight = running.get(key)
  if (flight) {
    if (forced) flight.rerun = true
    return flight.promise
  }
  if (!forced && fetchedAt !== undefined && Date.now() - fetchedAt < PULL_REQUEST_MAX_AGE_MS) return Promise.resolve()

  const next: Flight = { promise: Promise.resolve(), rerun: false }
  running.set(key, next)
  next.promise = (async () => {
    try {
      let force = forced
      do {
        next.rerun = false
        await read(force)
        // A rerun exists because something changed meanwhile, so it must not be answered from the daemon's cache.
        force = true
      } while (next.rerun)
    } finally {
      running.delete(key)
    }
  })()
  return next.promise
}

function setEntry(key: string, entry: PullRequestEntry) {
  useGitPullRequestStore.setState((state) => {
    const entries = { ...state.entries, [key]: entry }
    const keys = Object.keys(entries)
    if (keys.length > MAX_PULL_REQUEST_ENTRIES) {
      const stale = keys
        .filter((other) => other !== key && !retained.has(other))
        .sort((a, b) => entries[a].fetchedAt - entries[b].fetchedAt)
      for (const other of stale.slice(0, keys.length - MAX_PULL_REQUEST_ENTRIES)) delete entries[other]
    }
    return { entries }
  })
}

/** The daemon resolves the folder from a thread or a project; a reader that gave neither borrows its retained entry's. */
function refFor(key: string, projectId: string | undefined, threadId: string | undefined): PullRequestRef {
  const known = retained.get(key)
  const thread = threadId ?? known?.threadId
  if (thread) return { threadId: thread }
  const project = projectId ?? known?.projectId
  return project ? { projectId: project } : {}
}

async function fetchInto(
  path: string,
  branch: string,
  projectId: string | undefined,
  threadId: string | undefined,
  force: boolean
): Promise<void> {
  const key = pullRequestKey(path, branch)
  const ref = refFor(key, projectId, threadId)
  try {
    const lookup = await (force
      ? window.mousse.pullRequests.get(ref, branch, true)
      : window.mousse.pullRequests.get(ref, branch))
    setEntry(key, { lookup, fetchedAt: Date.now() })
  } catch (error) {
    // Keep what is on screen; the age still advances so a broken lookup is not retried at once.
    const previous = useGitPullRequestStore.getState().entries[key]?.lookup ?? null
    setEntry(key, {
      lookup: previous ?? { state: 'unavailable', reason: 'error', message: errorText(error) },
      fetchedAt: Date.now()
    })
  }
}

/** Look up the pull request for a branch. Never rejects. */
export function refreshPullRequest(path: string, branch: string, options: PullRequestRefreshOptions = {}): Promise<void> {
  const key = pullRequestKey(path, branch)
  const fetchedAt = useGitPullRequestStore.getState().entries[key]?.fetchedAt
  return readShared(flights, key, fetchedAt, options.force === true, (force) => fetchInto(path, branch, options.projectId, options.threadId, force))
}

const detailFlights = new Map<string, Flight>()

/** Same as a lookup's ref: a thread's folder wins over the project's; a reader that gave neither borrows its retained entry's. */
function detailRefFor(key: string, projectId: string | undefined, threadId: string | undefined): PullRequestRef {
  const known = retainedDetails.get(key)
  const thread = threadId ?? known?.threadId
  if (thread) return { threadId: thread }
  const project = projectId ?? known?.projectId
  return project ? { projectId: project } : {}
}

/** `details` with one read added; the least recently read ones that nothing retains go first when there are too many. */
function withDetail<T>(details: Record<string, ReadEntry<T>>, key: string, next: ReadEntry<T>, kept: { has(key: string): boolean }): Record<string, ReadEntry<T>> {
  const previous = details[key]
  // Unchanged data keeps its reference, so what shows it does not render again and a panel keeps its place.
  const detail = previous?.detail && next.detail && JSON.stringify(previous.detail) === JSON.stringify(next.detail) ? previous.detail : next.detail
  const all = { ...details, [key]: { ...next, detail } }
  const keys = Object.keys(all)
  if (keys.length > MAX_PULL_REQUEST_DETAILS) {
    const stale = keys.filter((other) => other !== key && !kept.has(other)).sort((a, b) => all[a].fetchedAt - all[b].fetchedAt)
    for (const other of stale.slice(0, keys.length - MAX_PULL_REQUEST_DETAILS)) delete all[other]
  }
  return all
}

function readEntry<T>(detail: T): ReadEntry<T> {
  const now = Date.now()
  return { detail, error: null, checkedAt: now, fetchedAt: now }
}

/** A pull request that was read. When its line comments failed, the ones read before stay in it. */
function pullRequestEntry({ askedAt, ...detail }: PullRequestDetail, previous: PullRequestDetailEntry | undefined): PullRequestDetailEntry {
  if (!detail.lineCommentsError || !previous?.detail) return { ...readEntry(detail), askedAt }
  const ids = new Set(detail.comments.map((comment) => comment.id))
  const earlier = previous.detail.comments.filter((comment) => comment.path !== null && !ids.has(comment.id))
  return { ...readEntry({ ...detail, comments: [...detail.comments, ...earlier], commentsTruncated: previous.detail.commentsTruncated }), askedAt }
}

/** A failed read: the host's own message, with what was read before it. Its age advances, so it is not retried at once. */
function failedEntry<T>(error: unknown, previous: ReadEntry<T> | undefined): ReadEntry<T> {
  const message = ipcErrorLine(error).replace(/^[A-Za-z]*Error:\s*/, '')
  return {
    detail: previous?.detail ?? null,
    askedAt: previous?.askedAt,
    error: message || 'GitHub could not be read.',
    errorReason: failureReason(error),
    resetAt: failureResetAt(error),
    ...(previous?.readHere ? { readHere: true } : {}),
    checkedAt: previous?.checkedAt ?? null,
    fetchedAt: Date.now()
  }
}

function setDetailEntry(key: string, next: PullRequestDetailEntry) {
  useGitPullRequestStore.setState((state) => ({ details: withDetail(state.details, key, next, retainedDetails) }))
}

async function fetchDetailInto(
  path: string,
  number: number,
  projectId: string | undefined,
  threadId: string | undefined,
  force: boolean
): Promise<void> {
  const key = pullRequestDetailKey(path, number)
  const ref = detailRefFor(key, projectId, threadId)
  const previous = () => useGitPullRequestStore.getState().details[key]
  try {
    const detail = await (force
      ? window.mousse.pullRequests.detail(ref, number, true)
      : window.mousse.pullRequests.detail(ref, number))
    setDetailEntry(key, pullRequestEntry(detail, previous()))
  } catch (error) {
    setDetailEntry(key, failedEntry(error, previous()))
  }
}

/** Read the detail of one pull request. Never rejects. Shares flights and the age rule with `refreshPullRequest`. */
export function refreshPullRequestDetail(path: string, number: number, options: PullRequestRefreshOptions = {}): Promise<void> {
  const key = pullRequestDetailKey(path, number)
  const fetchedAt = useGitPullRequestStore.getState().details[key]?.fetchedAt
  return readShared(detailFlights, key, fetchedAt, options.force === true, (force) => fetchDetailInto(path, number, options.projectId, options.threadId, force))
}

const viewedFlights = new Map<string, Flight>()

function setViewedDetailEntry(key: string, next: PullRequestDetailEntry) {
  useGitPullRequestStore.setState((state) => ({ viewedDetails: withDetail(state.viewedDetails, key, next, retainedViewed) }))
}

/** Puts `next` in the tab of an open one: its title as it is now, or the pull request that an issue's number was. */
export function changePullRequestTab(viewed: ViewedPullRequest, next: OpenPullRequest): void {
  useAppStore.setState((state) => {
    const changed = withPullRequestTab(state, viewed, next)
    return changed.openPullRequests ? changed : state
  })
}

/**
 * Reads a viewed pull request or issue. One linked in a thread of another computer is read there first, with that
 * computer's GitHub login (a private repository only it can read); when that fails (it cannot read it, is offline or too
 * old), here, so a public one opens either way. When both fail, the other computer's failure is the one shown.
 */
async function readViewed<T>(viewed: ViewedPullRequest, force: boolean, view: (identity: PullRequestIdentity, force?: boolean, threadId?: string) => Promise<T>): Promise<{ read: T; readHere?: true }> {
  const identity: PullRequestIdentity = { host: viewed.host, nameWithOwner: viewed.nameWithOwner, number: viewed.number }
  const here = () => force ? view(identity, true) : view(identity)
  if (!viewed.threadId) return { read: await here() }
  try {
    return { read: await view(identity, force, viewed.threadId) }
  } catch (ownerError) {
    try {
      return { read: await here(), readHere: true }
    } catch {
      throw ownerError
    }
  }
}

/**
 * Whether the thread's computer refused outright to read it for that thread (no message of it links it any more, or the
 * thread is gone): what an earlier read there showed goes too. Any other failure keeps it on screen with the error.
 */
function ownerRefused(viewed: ViewedPullRequest, error: unknown): boolean {
  return Boolean(viewed.threadId) && ['pull_request_not_linked', 'thread_not_found'].includes(errorCodeOf(error) ?? '')
}

async function fetchViewedInto(viewed: ViewedPullRequest, force: boolean): Promise<void> {
  const key = viewedPullRequestKey(viewed)
  const previous = () => useGitPullRequestStore.getState().viewedDetails[key]
  try {
    const { read, ...where } = await readViewed(viewed, force, window.mousse.pullRequests.view)
    setViewedDetailEntry(key, { ...pullRequestEntry(read, previous()), ...where })
  } catch (error) {
    setViewedDetailEntry(key, failedEntry(error, ownerRefused(viewed, error) ? undefined : previous()))
  }
}

async function fetchIssueInto(viewed: ViewedPullRequest, force: boolean): Promise<void> {
  const key = viewedPullRequestKey(viewed)
  const set = (next: ReadEntry<IssueDetail>) =>
    useGitPullRequestStore.setState((state) => ({ viewedIssues: withDetail(state.viewedIssues, key, next, retainedViewed) }))
  try {
    const { read, ...where } = await readViewed(viewed, force, window.mousse.issues.view)
    if ('issue' in read) return set({ ...readEntry(read.issue), ...where })
    // The number is a pull request's: it is shown as one, from here on too.
    const { kind: _issue, ...pullRequest } = viewed
    setViewedDetailEntry(viewedPullRequestKey(pullRequest), { ...pullRequestEntry(read.pullRequest, undefined), ...where })
    changePullRequestTab(viewed, { ...pullRequest, title: read.pullRequest.title })
  } catch (error) {
    set(failedEntry(error, ownerRefused(viewed, error) ? undefined : useGitPullRequestStore.getState().viewedIssues[key]))
  }
}

/**
 * Read a pull request or issue by explicit repository identity (`host`, `owner/repo`, `number`), on the computer of the thread
 * that links it when that is another one (`threadId`). Never rejects.
 */
export function refreshViewedPullRequest(identity: ViewedPullRequest, options: { force?: boolean } = {}): Promise<void> {
  const key = viewedPullRequestKey(identity)
  const state = useGitPullRequestStore.getState()
  const issue = identity.kind === 'issue'
  const fetchedAt = (issue ? state.viewedIssues : state.viewedDetails)[key]?.fetchedAt
  return readShared(viewedFlights, key, fetchedAt, options.force === true, (force) => (issue ? fetchIssueInto : fetchViewedInto)(identity, force))
}

/**
 * Shows a GitHub pull request or issue in the visible thread's panel, in the tab it has there or in a new one, and begins
 * reading it; `threadId` names the thread of another computer whose message links it.
 */
export function openViewedPullRequest(page: OpenPullRequest): void {
  showPage(page)
  void refreshViewedPullRequest(page)
}

function showPage(page: OpenPullRequest): void {
  useAppStore.setState((state) => withPullRequestOpen(state, page))
  useAppStore.getState().openSurfaceKind('pullRequest')
}

/** The pull requests and issues open in the visible thread's panel. */
export const useOpenPullRequests = (): OpenPullRequest[] => useAppStore(useShallow(openPullRequestTabs))

/**
 * Opens a pull request of the visible thread by its address; one of another computer's thread is read there. The page
 * reads it: the thread's own is read in the thread's folder, mostly already.
 */
export function openThreadPullRequest(url: string): void {
  const page = parseRepositoryPage(url)
  if (!page) return
  const { kind: _kind, ...identity } = page
  const { activeThreadId } = useAppStore.getState()
  showPage(activeThreadId && isQualifiedId(activeThreadId) ? { ...identity, threadId: activeThreadId } : identity)
}

/** The detail of a pull request read by its repository; null when there is none to read. It is read again on focus and run ends, as a thread's own is. */
export function useViewedPullRequestDetail(identity: ViewedPullRequest | null): PullRequestDetailEntry | null {
  return useViewedEntry(identity?.kind ? null : identity, (state) => state.viewedDetails)
}

/** The same for an issue; null for a pull request. */
export function useViewedIssue(identity: ViewedPullRequest | null): ReadEntry<IssueDetail> | null {
  return useViewedEntry(identity?.kind === 'issue' ? identity : null, (state) => state.viewedIssues)
}

function useViewedEntry<T>(identity: ViewedPullRequest | null, entries: (state: PullRequestState) => Record<string, ReadEntry<T>>): ReadEntry<T> | null {
  const key = identity ? viewedPullRequestKey(identity) : null
  const entry = useGitPullRequestStore((state) => (key ? entries(state)[key] ?? null : null))
  useEffect(() => {
    if (!identity) return
    const release = retainViewedPullRequest(identity)
    void refreshViewedPullRequest(identity)
    return release
  }, [key])
  return entry
}

interface Retained {
  path: string
  branch: string
  projectId?: string
  threadId?: string
  /** The branch has an upstream. Focus and run ends look up a branch without one only when it already has a pull request. */
  tracked: boolean
  count: number
}

interface RetainedDetail {
  path: string
  number: number
  projectId?: string
  threadId?: string
  count: number
}

const retained = new Map<string, Retained>()
const retainedDetails = new Map<string, RetainedDetail>()
const retainedViewed = new Map<string, { viewed: ViewedPullRequest; count: number }>()
let detach: (() => void) | null = null

function refreshRetained() {
  const { entries, details, viewedDetails } = useGitPullRequestStore.getState()
  for (const { path, branch, projectId, threadId, tracked } of retained.values()) {
    // A branch that already has a pull request keeps refreshing, pushed with `-u` or not: its checks and merged state change.
    const known = entries[pullRequestKey(path, branch)]?.lookup
    const following = known?.state === 'found' && known.pullRequest.state !== 'merged'
    if (tracked || following) void refreshPullRequest(path, branch, { projectId, threadId })
  }
  for (const { path, number, projectId, threadId } of retainedDetails.values()) {
    // Merged is final; anything else can still get a review or a check.
    if (details[pullRequestDetailKey(path, number)]?.detail?.state !== 'merged') void refreshPullRequestDetail(path, number, { projectId, threadId })
  }
  for (const [key, { viewed }] of retainedViewed) {
    if (viewedDetails[key]?.detail?.state !== 'merged') void refreshViewedPullRequest(viewed)
  }
}

// One window listener and one store subscription serve every reader.
function attach() {
  if (typeof window === 'undefined' || detach) return
  const onFocus = () => {
    refreshRetained()
  }
  window.addEventListener('focus', onFocus)
  const unsubscribe = useAppStore.subscribe((state, previous) => {
    if (anyTurnEnded(previous.turnStates, state.turnStates)) refreshRetained()
  })
  detach = () => {
    window.removeEventListener('focus', onFocus)
    unsubscribe()
  }
}

function detachIfIdle() {
  if (retained.size === 0 && retainedDetails.size === 0 && retainedViewed.size === 0 && detach) {
    detach()
    detach = null
  }
}

/** Keep a branch's lookup refreshing on focus and run completion until the returned release runs. */
export function retainPullRequest(path: string, branch: string, projectId?: string, threadId?: string): () => void {
  const key = pullRequestKey(path, branch)
  const current = retained.get(key)
  retained.set(key, {
    path,
    branch,
    projectId: projectId ?? current?.projectId,
    threadId: threadId ?? current?.threadId,
    tracked: current?.tracked ?? true,
    count: (current?.count ?? 0) + 1
  })
  attach()
  let released = false
  return () => {
    if (released) return
    released = true
    const entry = retained.get(key)
    if (!entry) return
    if (entry.count > 1) retained.set(key, { ...entry, count: entry.count - 1 })
    else retained.delete(key)
    detachIfIdle()
  }
}

/** Keep a pull request's detail refreshing on focus and run completion until the returned release runs. */
export function retainPullRequestDetail(path: string, number: number, projectId?: string, threadId?: string): () => void {
  const key = pullRequestDetailKey(path, number)
  const current = retainedDetails.get(key)
  retainedDetails.set(key, {
    path,
    number,
    projectId: projectId ?? current?.projectId,
    threadId: threadId ?? current?.threadId,
    count: (current?.count ?? 0) + 1
  })
  attach()
  let released = false
  return () => {
    if (released) return
    released = true
    const entry = retainedDetails.get(key)
    if (!entry) return
    if (entry.count > 1) retainedDetails.set(key, { ...entry, count: entry.count - 1 })
    else retainedDetails.delete(key)
    detachIfIdle()
  }
}

function retainViewedPullRequest(viewed: ViewedPullRequest): () => void {
  const key = viewedPullRequestKey(viewed)
  retainedViewed.set(key, { viewed, count: (retainedViewed.get(key)?.count ?? 0) + 1 })
  attach()
  return () => {
    const entry = retainedViewed.get(key)
    if (!entry) return
    if (entry.count > 1) retainedViewed.set(key, { ...entry, count: entry.count - 1 })
    else retainedViewed.delete(key)
    detachIfIdle()
  }
}

/** Tell the store whether a retained branch has an upstream; a branch without one is looked up on focus or run end only once it has a pull request. */
export function setPullRequestTracked(path: string, branch: string, tracked: boolean): void {
  const entry = retained.get(pullRequestKey(path, branch))
  if (entry) entry.tracked = tracked
}

/**
 * Opens the create form for a scope. The scope is captured here and carried by the form, its draft and
 * its submit; nothing reads the active thread or the current checkout later.
 */
export function openCreatePullRequestForm(scope: PullRequestScope, host: PullRequestFormHost = 'changes'): void {
  useGitPullRequestStore.setState({ createForm: scope, createFormHost: host })
}

export function closeCreatePullRequestForm(): void {
  useGitPullRequestStore.setState({ createForm: null })
}

/** The entry point of every "create a pull request" action: opens the form for the scope and resolves once it is open. */
export async function createPullRequestForBranch(scope: PullRequestScope, host: PullRequestFormHost = 'changes'): Promise<void> {
  openCreatePullRequestForm(scope, host)
}

/** A title, description and base proposed for the scope's branch. */
export function draftPullRequestFor(scope: PullRequestScope, base?: string): Promise<PullRequestDraft> {
  return base ? window.mousse.pullRequests.draft(scope, base) : window.mousse.pullRequests.draft(scope)
}

/** The branches the scope's pull request can target. */
export function loadPullRequestBaseBranches(scope: PullRequestScope): Promise<PullRequestBaseBranches> {
  return window.mousse.pullRequests.baseBranches(scope.threadId ? { threadId: scope.threadId } : scope.projectId ? { projectId: scope.projectId } : {})
}

/**
 * Creates the pull request for the scope's branch, or returns the open one it already has. The daemon
 * has checked that the folder is still on `scope.branch`, so the result is stored under the scope's
 * own key. A failure stores nothing and leaves the form as it is.
 */
export async function submitCreatePullRequest(scope: PullRequestScope, input: PullRequestFormInput): Promise<CreatePullRequestResult> {
  const result = await window.mousse.pullRequests.create(scope, input)
  noteHostChange()
  setEntry(pullRequestKey(scope.path, scope.branch), { lookup: { state: 'found', pullRequest: result.pullRequest }, fetchedAt: Date.now() })
  void refreshPullRequest(scope.path, scope.branch, { force: true, projectId: scope.projectId, threadId: scope.threadId })
  return result
}

/** The lookup for a branch; null when there is no branch to look up. */
export function usePullRequest(
  path: string | null,
  branch: string | null,
  projectId?: string | null,
  threadId?: string | null,
  /** The branch has an upstream; focus and run ends skip it otherwise. Mount always looks up once. */
  tracked = true
): GitPullRequestLookup | null {
  const key = path && branch ? pullRequestKey(path, branch) : null
  const lookup = useGitPullRequestStore((state) => (key ? state.entries[key]?.lookup ?? null : null))
  const scopedProjectId = projectId ?? undefined
  const scopedThreadId = threadId ?? undefined

  useEffect(() => {
    if (!path || !branch) return
    const release = retainPullRequest(path, branch, scopedProjectId, scopedThreadId)
    void refreshPullRequest(path, branch, { projectId: scopedProjectId, threadId: scopedThreadId })
    return release
  }, [path, branch, scopedProjectId, scopedThreadId])

  // After the retain above, which starts every entry tracked; runs again whenever that retain does.
  useEffect(() => {
    if (path && branch) setPullRequestTracked(path, branch, tracked)
  }, [path, branch, scopedProjectId, scopedThreadId, tracked])

  return lookup
}

/** The detail of one pull request of a folder; null while there is nothing to read. Reads once on mount, then refreshes with the lookup. */
export function usePullRequestDetail(
  path: string | null,
  number: number | null,
  projectId?: string | null,
  threadId?: string | null
): PullRequestDetailEntry | null {
  const key = path && number !== null ? pullRequestDetailKey(path, number) : null
  const entry = useGitPullRequestStore((state) => (key ? state.details[key] ?? null : null))
  const scopedProjectId = projectId ?? undefined
  const scopedThreadId = threadId ?? undefined

  useEffect(() => {
    if (!path || number === null) return
    const release = retainPullRequestDetail(path, number, scopedProjectId, scopedThreadId)
    void refreshPullRequestDetail(path, number, { projectId: scopedProjectId, threadId: scopedThreadId })
    return release
  }, [path, number, scopedProjectId, scopedThreadId])

  return entry
}

export interface ThreadPullRequestView {
  /** What the pull request row is built from: the linked pull request's detail, else the branch's lookup. Null until it has loaded. */
  lookup: GitPullRequestLookup | null
  /** Review state, comments and each check of the pull request the row shows; null when it is not open or not read yet. */
  detail: PullRequestDetail | null
  /** The host's message when the pull request could not be read. */
  detailError: string | null
  /** The row's pull request is the thread's own link, not found by the branch name. */
  linked: boolean
  /**
   * The thread's link when it is not a pull request of the folder's repository: read by the repository the link names,
   * and kept apart from `lookup`, so nothing that merges or closes by number in the folder can mean it.
   */
  elsewhere: LinkedElsewhere | null
  /** The thread's link when it could not be read, neither in the folder's repository nor by the one it names. */
  unread: ViewedPullRequest | null
}

export interface LinkedElsewhere {
  viewed: ViewedPullRequest
  detail: PullRequestDetail
}

/** What the thread's list last said, by thread, folder and branch: the first of the surfaces open there reads for all. */
const heardNews = new Map<string, string>()

/**
 * The pull request of a thread's folder. A pull request the thread is linked to is read by its number there, and counts
 * only when the answer is of the repository the link names; otherwise the link is read by that repository (`elsewhere`).
 * A thread with no link of the folder's repository finds its pull request by its branch, and an open one found that way
 * is read in full too. Everything shares the store's flights and its 60 s age. Where the thread's list heard later how a
 * pull request stands, that is shown, and it is read again.
 */
export function useThreadPullRequest(input: {
  path: string | null
  branch: string | null
  projectId?: string | null
  /** The thread whose own folder `path` is; null for a folder that is the project's. */
  threadId?: string | null
  /** The branch has an upstream; focus and run ends skip it unless it already has a pull request. */
  tracked?: boolean
  link?: ThreadPullRequestLink | null
  /** The linked thread when it is on another computer: a link to another repository is read there first. */
  remoteThreadId?: string | null
  /** The pull requests of the thread, as its row in the list has them. */
  listed: readonly ThreadPullRequestSummary[]
}): ThreadPullRequestView {
  const { path, branch, projectId = null, threadId = null, tracked = true, listed } = input
  const link = input.link ?? null
  const ownKey = path && link ? pullRequestDetailKey(path, link.number) : null
  const ownEntry = useGitPullRequestStore((state) => (ownKey ? state.details[ownKey] ?? null : null))
  // Known to be another repository's: the folder's pull request of that number is not read again for this thread.
  const otherRepository = Boolean(link && ownEntry?.detail && !sameLinkedPullRequest(link, ownEntry.detail.identity))
  usePullRequestDetail(otherRepository ? null : path, link?.number ?? null, projectId, threadId)
  const viewed: ViewedPullRequest | null = link && ownEntry && (otherRepository || (!ownEntry.detail && ownEntry.error !== null))
    ? { host: link.host, nameWithOwner: link.nameWithOwner, number: link.number, ...(input.remoteThreadId ? { threadId: input.remoteThreadId } : {}) }
    : null
  const viewedEntry = useViewedPullRequestDetail(viewed)
  const byBranch = link === null || viewed !== null
  const read = usePullRequest(path, byBranch ? branch : null, projectId, threadId, tracked)
  const lookup = useMemo((): GitPullRequestLookup | null => read?.state === 'found'
    ? { ...read, pullRequest: asListed(read.pullRequest, listed), ...(read.others ? { others: read.others.map((other) => asListed(other, listed)) } : {}) }
    : read, [read, listed])
  const foundEntry = usePullRequestDetail(path, byBranch ? openFoundNumber(read) : null, projectId, threadId)
  const detail = useListedDetail(byBranch ? foundEntry : ownEntry, listed)
  const elsewhere = useListedDetail(viewedEntry, listed)

  const news = listed.map(({ url, state, isDraft, checkCounts }) => [url, state, isDraft, checkCounts && checkStateOf(checkCounts)].join(' ')).join('\n')
  const shownNumber = detail?.number ?? null
  useEffect(() => {
    if (!path || !branch) return
    const place = `${threadId ?? ''} ${pullRequestKey(path, branch)}`
    const before = heardNews.get(place)
    heardNews.set(place, news)
    if (before === undefined || before === news) return
    const scope = { force: true, ...(projectId ? { projectId } : {}), ...(threadId ? { threadId } : {}) }
    void refreshPullRequest(path, branch, scope)
    if (shownNumber !== null) void refreshPullRequestDetail(path, shownNumber, scope)
  }, [path, branch, projectId, threadId, news, shownNumber])

  if (!byBranch) {
    return {
      lookup: detail ? { state: 'found', pullRequest: detail } : null,
      detail,
      detailError: ownEntry?.error ?? null,
      linked: true,
      elsewhere: null,
      unread: null
    }
  }
  return {
    lookup,
    detail,
    // A link that could not be read says why, until the branch's own pull request has been read.
    detailError: foundEntry ? foundEntry.error : viewedEntry?.error ?? null,
    linked: false,
    elsewhere: viewed && elsewhere ? { viewed, detail: elsewhere } : null,
    unread: viewedEntry && !viewedEntry.detail && viewedEntry.error !== null ? viewed : null
  }
}

const useListedDetail = (entry: PullRequestDetailEntry | null, listed: readonly ThreadPullRequestSummary[]): PullRequestDetail | null =>
  useMemo(() => entry?.detail ? asListed(entry.detail, listed, entry.askedAt) : null, [entry, listed])

/** The number of the open pull request a lookup found; a merged or closed one is not read in full. */
export function openFoundNumber(lookup: GitPullRequestLookup | null): number | null {
  return lookup?.state === 'found' && lookup.pullRequest.state === 'open' ? lookup.pullRequest.number : null
}

/** One pull request of a section: the folder and branch it was found for, and the thread or project it is read as. */
export interface PullRequestActionTarget {
  /** The folder's key (`folderKey`), not a path. */
  path: string
  branch: string | null
  number: number
  projectId?: string
  threadId?: string
}

/** A lookup with one of its pull requests replaced by what the host says now. */
function withPullRequest(lookup: GitPullRequestLookup | null, next: GitPullRequestInfo): GitPullRequestLookup | null {
  if (lookup?.state !== 'found') return lookup
  if (lookup.pullRequest.number === next.number) return { ...lookup, pullRequest: next }
  if (!lookup.others?.some((other) => other.number === next.number)) return lookup
  return { ...lookup, others: lookup.others.map((other) => (other.number === next.number ? next : other)) }
}

/** Shows the changed pull request at once, then reads the branch's lookup and the pull request's detail again. */
function afterChange(target: PullRequestActionTarget, result: PullRequestActionResult): void {
  noteHostChange()
  const { path, branch, number, projectId, threadId } = target
  if (branch) {
    const key = pullRequestKey(path, branch)
    const entry = useGitPullRequestStore.getState().entries[key]
    if (entry) setEntry(key, { lookup: withPullRequest(entry.lookup, result.pullRequest), fetchedAt: entry.fetchedAt })
    void refreshPullRequest(path, branch, { force: true, projectId, threadId })
  }
  void refreshPullRequestDetail(path, number, { force: true, projectId, threadId })
}

function actionRef(target: PullRequestActionTarget): PullRequestRef {
  return target.threadId ? { threadId: target.threadId } : target.projectId ? { projectId: target.projectId } : {}
}

/**
 * Merges a pull request with `method`, the one its confirmation named, exactly; without one, the repository's usual
 * method, else squash. `headSha` is the head that was shown: the host refuses if more was pushed since. Rejects with
 * the host's reason; the section shows it.
 */
export async function mergePullRequest(target: PullRequestActionTarget, headSha?: string, method?: PullRequestMergeMethod): Promise<PullRequestActionResult> {
  const result = await window.mousse.pullRequests.merge(actionRef(target), target.number, headSha, method)
  afterChange(target, result)
  return result
}

/** The method the host's merge button offers for this target's repository, for the confirmation to name; null when it cannot be read. */
export function pullRequestMergeMethod(target: PullRequestActionTarget): Promise<PullRequestMergeMethod | null> {
  return window.mousse.pullRequests.mergeMethod(actionRef(target))
}

/** Closes a pull request without merging it; its branch stays. Rejects with the host's reason. */
export async function closePullRequest(target: PullRequestActionTarget): Promise<PullRequestActionResult> {
  const result = await window.mousse.pullRequests.close(actionRef(target), target.number)
  afterChange(target, result)
  return result
}

// ---------------------------------------------------------------------------------------------
// Changes to the page of a pull request or issue
// ---------------------------------------------------------------------------------------------

interface WaitingChange extends PendingChange {
  /** Which computer sends it, with its GitHub login: the same page can be open from two. */
  target: PullRequestTarget
  settle: (error?: unknown) => void
}

/** Changes of one page that are not sent yet; while it is there, one is on its way. */
const changeQueues = new Map<string, WaitingChange[]>()

/** Every entry that holds the page, with the read of it that is running. */
function entriesOf(target: PullRequestTarget): Array<{ in: 'details' | 'viewedDetails' | 'viewedIssues'; key: string; flight?: Promise<void> }> {
  const state = useGitPullRequestStore.getState()
  const identity = pullRequestIdentityKey(target)
  const holds = (entries: Record<string, ReadEntry<PullRequestDetail | IssueDetail>>) =>
    Object.keys(entries).filter((key) => { const detail = entries[key].detail; return detail !== null && pullRequestIdentityKey(detail.identity) === identity })
  if (target.kind === 'issue') return holds(state.viewedIssues).map((key) => ({ in: 'viewedIssues', key, flight: viewedFlights.get(key)?.promise }))
  return [
    ...holds(state.details).map((key) => ({ in: 'details' as const, key, flight: detailFlights.get(key)?.promise })),
    ...holds(state.viewedDetails).map((key) => ({ in: 'viewedDetails' as const, key, flight: viewedFlights.get(key)?.promise }))
  ]
}

function writeChanged(target: PullRequestTarget, change: PullRequestChange, changed: PullRequestChanged): void {
  for (const entry of entriesOf(target)) {
    useGitPullRequestStore.setState((state) => {
      const entries = state[entry.in] as Record<string, ReadEntry<PullRequestDetail | IssueDetail>>
      const held = entries[entry.key]
      return held?.detail ? { [entry.in]: { ...entries, [entry.key]: { ...held, detail: withPullRequestAnswer(held.detail, change, changed) } } } : {}
    })
  }
}

/** GitHub works out whether a pull request can merge after a change; it is asked again once it had the time. */
const MERGE_STATE_WAIT_MS = 6_000

const noteHostChange = () => useGitPullRequestStore.setState({ hostChangedAt: Date.now() })

async function readChanged(target: PullRequestTarget): Promise<void> {
  const force = true
  const shown = new Set(entriesOf(target).map(({ key }) => key))
  const { entries } = useGitPullRequestStore.getState()
  const url = `/${target.nameWithOwner}/pull/${target.number}`.toLowerCase()
  const lookups = [...retained].filter(([key]) => { const lookup = entries[key]?.lookup; return lookup?.state === 'found' && lookup.pullRequest.url.toLowerCase().endsWith(url) })
  await Promise.all([
    ...lookups.map(([, { path, branch, projectId, threadId }]) => refreshPullRequest(path, branch, { force, projectId, threadId })),
    ...[...retainedDetails].filter(([key]) => shown.has(key)).map(([, { path, number, projectId, threadId }]) => refreshPullRequestDetail(path, number, { force, projectId, threadId })),
    ...[...retainedViewed].filter(([key]) => shown.has(key)).map(([, { viewed }]) => refreshViewedPullRequest(viewed, { force }))
  ])
}

function mergeStateUnknown(target: PullRequestTarget): boolean {
  const state = useGitPullRequestStore.getState()
  return entriesOf(target).some((entry) => {
    const detail = entry.in === 'viewedIssues' ? null : state[entry.in][entry.key]?.detail
    return detail?.state === 'open' && detail.mergeState === 'unknown'
  })
}

function setPending(key: string, next: (pending: readonly PendingChange[]) => readonly PendingChange[]): void {
  useGitPullRequestStore.setState(({ pendingChanges: { [key]: pending = [], ...others } }) => {
    const left = next(pending)
    return { pendingChanges: left.length > 0 ? { ...others, [key]: left } : others }
  })
}

/** The first change that waits, and with it the ones of the same list right after: a row of ticks is one request, additions first. */
function nextChange(queue: WaitingChange[]): { batch: WaitingChange[]; change: PullRequestChange; target: PullRequestTarget } {
  const { change: first, target } = queue[0]
  if (!('add' in first)) return { batch: queue.splice(0, 1), change: first, target }
  const end = queue.findIndex(({ change, target: to }) => change.type !== first.type || to.threadId !== target.threadId || to.projectId !== target.projectId)
  const batch = queue.splice(0, end < 0 ? queue.length : end)
  const joined = joinNameChanges(batch.flatMap(({ change }) => ('add' in change ? [change] : [])))
  return { batch, change: { type: first.type, ...joined }, target }
}

const READ_AFTER: ReadonlySet<PullRequestChange['type']> = new Set(['state', 'draft', 'update-branch', 'review'])

/** Checks that were started: asked at once, the host still says they failed. */
const RUNS_AFTER: ReadonlySet<PullRequestChange['type']> = new Set(['rerun', 'approve-runs'])
const RUNS_WAIT_MS = 5_000

async function sendChanges(key: string, queue: WaitingChange[]): Promise<void> {
  while (queue.length > 0) {
    const { batch, change, target } = nextChange(queue)
    let failure: { error: unknown } | null = null
    try {
      const changed = await window.mousse.pullRequests.change(target, change)
      // A read that began before the change may still end with how it was; the change stays on top until it has.
      const reads = entriesOf(target).flatMap(({ flight }) => flight ?? [])
      writeChanged(target, change, changed)
      if (reads.length > 0) {
        await Promise.all(reads)
        writeChanged(target, change, changed)
      }
    } catch (error) {
      failure = { error }
    }
    noteHostChange()
    setPending(key, (pending) => pending.filter((item) => !batch.some((sent) => sent.change === item.change)))
    for (const { settle } of batch) settle(failure?.error)
    // The host answers most changes with what is there now. The rest, and what a refusal left, is read.
    if (!failure && RUNS_AFTER.has(change.type)) setTimeout(() => void readChanged(target), RUNS_WAIT_MS)
    else if (failure || READ_AFTER.has(change.type)) {
      void readChanged(target).then(() => {
        if (!failure && mergeStateUnknown(target)) setTimeout(() => void readChanged(target), MERGE_STATE_WAIT_MS)
      })
    }
  }
  changeQueues.delete(key)
}

/**
 * Changes a pull request or issue on the host. What is shown changes at once (`useWithPendingChanges`); a refusal puts it
 * back and rejects with the host's reason. One request at a time per page.
 */
export function changePullRequest(target: PullRequestTarget, change: PullRequestChange, labels: readonly IssueLabel[] = []): Promise<void> {
  const key = pullRequestIdentityKey(target)
  return new Promise((resolve, reject) => {
    setPending(key, (pending) => [...pending, { change, labels }])
    const waiting: WaitingChange = { change, labels, target, settle: (error) => (error === undefined ? resolve() : reject(error)) }
    const queue = changeQueues.get(key)
    if (queue) return void queue.push(waiting)
    const started = [waiting]
    changeQueues.set(key, started)
    void sendChanges(key, started)
  })
}

const NONE_PENDING: readonly PendingChange[] = []

/** The page with the changes that are on their way to the host. */
export function useWithPendingChanges<T extends PullRequestDetail | IssueDetail>(page: T | null): T | null {
  const pending = useGitPullRequestStore((state) => (page ? state.pendingChanges[pullRequestIdentityKey(page.identity)] : undefined) ?? NONE_PENDING)
  return useMemo(() => page && pending.reduce((shown, { change, labels }) => withPullRequestChange(shown, change, labels), page), [page, pending])
}
