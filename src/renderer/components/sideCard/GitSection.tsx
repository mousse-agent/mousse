import { useMemo, useRef, useState } from 'react'
import {
  ChevronDown,
  CircleCheck,
  CircleX,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed
} from '../../lib/icons'
import { openSurface } from '../../lib/surfaces'
import { openThreadPullRequest, openViewedPullRequest, type LinkedElsewhere } from '../../stores/pullRequestStore'
import { useActiveThreadPullRequest, type ActiveThreadPullRequest } from '../../hooks/useActiveThreadPullRequest'
import { useAppStore } from '../../stores/appStore'
import { useTransientError } from '../../hooks/useTransientError'
import { abortGitInProgress, continueGitInProgress, EMPTY_GIT_ENTRY, initGitRepository, pullGit, pushGitBranch, useGitStatusStore, type GitStatusEntry, type GitStatusView } from '../../stores/gitStatusStore'
import { cancelGitOperation, useGitOperation } from '../../stores/gitOperationStore'
import { useUpstreamCheck } from '../../stores/upstreamCheckStore'
import { isActive } from '../git/gitOperationLogic'
import { pullResultNotice } from '../git/gitSyncLogic'
import type { PullRequestDetail, ThreadPullRequestLink } from '../../../shared/pullRequests'
import { useRetiredWorktreeNote } from './useRetiredWorktreeNote'
import { GIT_LOOKUP_BUDGET_MS, useStillPending } from './useStillPending'
import { useCachedThreadLocation, WORKTREE_NOT_ON_DISK } from '../../hooks/useActiveProjectPath'
import { useProjectFolderBranch } from '../../hooks/useThreadBranch'
import { gitScopeFor, type ActiveProject } from '../../lib/activeProject'
import type { GitInProgress, GitPullRequestLookup, GitPullStrategy, GitUpstreamCheck } from '../../../shared/types'
import { useGitActionRunner } from '../git/useGitActionRunner'
import { BranchPicker } from './BranchPicker'
import { NextStepButton, type NextStepChoice } from './NextStepButton'
import {
  PullRequestConfirm,
  pullRequestActions,
  type PullRequestChange,
  type PullRequestMergeMethodRead
} from './PullRequestConfirm'
import { SideCardSection, type SideCardSectionContext } from './SideCardSection'
import {
  branchActionState,
  branchTag,
  canInitRepository,
  continueNotice,
  changedFileCount,
  diffStatLabel,
  elsewherePullRequestRow,
  GIT_BUSY_REASON,
  GIT_CHECKING_LABEL,
  GIT_STILL_CHECKING_LABEL,
  gitActionLock,
  gitCanRetry,
  gitCollapsedLabel,
  gitErrorMessage,
  isGitCancelled,
  nextStep,
  pullFailureMessage,
  pullRequestList,
  pullRequestReadThreadId,
  pullRequestRow,
  pullRequestRows,
  THREAD_BRANCH_SWITCH_REASON,
  untrackedFileCount,
  upstreamFigures,
  type AbortableKind,
  type GitAction,
  type PullRequestFoundRow
} from './gitSectionLogic'
import './gitSection.css'

/** Where the Git section's collapse choice is kept: one for a repository, one for a folder without one. */
const GIT_KEY = 'Git'
const GIT_NO_REPOSITORY_KEY = 'Git.noRepository'

/** Why the branch and next step wait while what shows is the window's last read of the thread's folder. */
const REMEMBERED_REASON = 'Checking this thread’s folder first'

/** How long a notice stays: it carries something to act on, like a kept stash. */
const NOTICE_MS = 15_000

function openWeb(url: string) {
  window.open(url, '_blank', 'noopener,noreferrer')
}

const PULL_REQUEST_ICONS = {
  open: GitPullRequest,
  draft: GitPullRequest,
  merged: GitMerge,
  closed: GitPullRequestClosed
} as const

/** How much of the checks has finished, as a ring the size of the icons it stands in for. */
function ChecksRing({ done }: { done: number }) {
  return (
    <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3.4}>
      <circle cx={12} cy={12} r={9.8} opacity={0.28} />
      <circle cx={12} cy={12} r={9.8} pathLength={100} strokeDasharray={`${Math.round(done * 100)} 100`} transform="rotate(-90 12 12)" />
    </svg>
  )
}

interface PullRequestLinkProps {
  row: PullRequestFoundRow
  /** The Git action running in the section, if any: one at a time. */
  running?: GitAction | null
  onChange?: PullRequestChange
  /** Reads the merge method when the Merge confirmation opens, so it can name it. */
  readMergeMethod?: PullRequestMergeMethodRead
  /** Opens it in the side panel; without one, as a pull request of the thread's folder. */
  onOpen?: () => void
}

/**
 * One of the thread's pull requests: an icon coloured by its state, the title in bold over at most two lines, and the
 * number with its checks on a quiet line. The title opens the pull request panel; the arrow opens it on the host. An open
 * pull request has Merge (the primary action once GitHub would merge it; dimmed with the reason otherwise) and Close,
 * each confirmed first. The Merge confirmation names the merge method it will use.
 */
export function PullRequestLink({ row, running = null, onChange, readMergeMethod, onOpen = () => openThreadPullRequest(row.url) }: PullRequestLinkProps) {
  const Icon = PULL_REQUEST_ICONS[row.state]
  const [confirm, setConfirm] = useState<'merge' | 'close' | null>(null)
  const mergeRef = useRef<HTMLButtonElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const merge = row.merge
  const working = confirm !== null && running === confirm
  const busy = running !== null && !working
  // The row's buttons come back once the prompt is gone; focus returns to the one that opened it.
  const dismiss = () => {
    if (!confirm) return
    const back = confirm === 'close' ? closeRef : mergeRef
    setConfirm(null)
    requestAnimationFrame(() => back.current?.focus())
  }
  return (
    <div className="side-card-git-pr-item">
      <div className="side-card-git-pr-line">
        <button
          type="button"
          className="side-card-git-pr"
          title={row.tooltip}
          aria-label={row.ariaLabel}
          onClick={onOpen}
        >
          <Icon className="side-card-git-pr-icon" data-state={row.state} size={14} strokeWidth={1.8} aria-hidden="true" />
          <span className="side-card-git-pr-title">{row.title || row.number}</span>
        </button>
        <button
          type="button"
          className="side-card-git-pr-external"
          title="Open on GitHub"
          aria-label={`Open pull request ${row.number} on GitHub`}
          onClick={() => openWeb(row.url)}
        >
          <ExternalLink size={13} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>
      <div className="side-card-git-pr-meta">
        {row.repository && <span className="side-card-git-pr-suffix">{row.repository}</span>}
        <span className="side-card-git-pr-number">{row.number}</span>
        {row.suffix && <span className="side-card-git-pr-suffix">{row.suffix}</span>}
        {row.checks && (
          <span className="side-card-git-pr-checks" data-checks={row.checks} aria-hidden="true">
            {row.checks === 'passing' ? <CircleCheck size={13} strokeWidth={1.8} />
              : row.checks === 'failing' ? <CircleX size={13} strokeWidth={1.8} />
                : <ChecksRing done={row.checksDone} />}
            {row.checksLabel && <span>{row.checksLabel}</span>}
          </span>
        )}
        {/* While a prompt asks, its own buttons stand in for these. */}
        {merge && onChange && !confirm && (
          <span className="side-card-git-pr-actions">
            <button
              ref={closeRef}
              type="button"
              className="side-card-git-pr-close"
              title={busy ? GIT_BUSY_REASON : `Close ${row.number} without merging`}
              aria-label={`Close pull request ${row.number} without merging`}
              aria-disabled={busy || undefined}
              onClick={() => { if (!busy) setConfirm('close') }}
            >
              <GitPullRequestClosed size={13} strokeWidth={1.8} aria-hidden="true" />
              <span>Close</span>
            </button>
            <button
              ref={mergeRef}
              type="button"
              className="side-card-git-pr-merge"
              data-ready={merge.enabled || undefined}
              title={busy ? GIT_BUSY_REASON : merge.reason ?? `Merge ${row.number}`}
              aria-label={merge.reason ? `Merge pull request ${row.number}: ${merge.reason}` : `Merge pull request ${row.number}`}
              aria-disabled={!merge.enabled || busy || undefined}
              onClick={() => { if (merge.enabled && !busy) setConfirm('merge') }}
            >
              <GitMerge size={13} strokeWidth={1.8} aria-hidden="true" />
              <span>Merge</span>
            </button>
          </span>
        )}
      </div>
      {confirm && (
        <PullRequestConfirm
          key={confirm}
          row={row}
          action={confirm}
          running={running}
          onChange={onChange}
          readMergeMethod={readMergeMethod}
          onDone={() => setConfirm(null)}
          onDismiss={dismiss}
        />
      )}
    </div>
  )
}

/** The thread's pull requests, newest first; the rest wait behind "Show N more". */
export function PullRequestList({ rows, running = null, onChange, readMergeMethod }: { rows: readonly PullRequestFoundRow[]; running?: GitAction | null; onChange?: PullRequestChange; readMergeMethod?: PullRequestMergeMethodRead }) {
  const [expanded, setExpanded] = useState(false)
  const { shown, hidden } = pullRequestList(rows, expanded)
  if (shown.length === 0) return null
  return (
    <div className="side-card-git-prs">
      {shown.map((row) => <PullRequestLink key={row.url || row.number} row={row} running={running} onChange={onChange} readMergeMethod={readMergeMethod} />)}
      {hidden > 0 && (
        <button type="button" className="side-card-git-pr-more" aria-expanded={false} onClick={() => setExpanded(true)}>
          <ChevronDown size={12} aria-hidden="true" />
          <span>Show {hidden} more</span>
        </button>
      )}
    </div>
  )
}

interface GitSectionViewProps {
  threadId: string | null
  /** The thread whose folder and conversation Git works on; null for a new chat that follows the composer's project pick. */
  ownThreadId?: string | null
  projectId: string | null
  /** The thread whose own worktree `path` is, when it is one; its branch is then fixed. */
  workspaceThreadId?: string | null
  workspaceGeneration?: number
  /** Key of the folder Git runs in (`folderKey`, not a path on disk); null when there is none. */
  path: string | null
  git: GitStatusView
  /** The current branch's pull request lookup; null until it has loaded or when there is no branch. */
  pullRequest?: GitPullRequestLookup | null
  /** The same pull request read in full; its reviewers' verdict goes in the row's tooltip. */
  pullRequestDetail?: PullRequestDetail | null
  /** The host's message when that read failed. */
  pullRequestError?: string | null
  /** The thread's linked pull request when it is of another repository than the folder's. */
  pullRequestElsewhere?: LinkedElsewhere | null
  /** The pull request the thread is linked to, if any. */
  pullRequestLink?: ThreadPullRequestLink | null
  /** When set, the section shows only this muted line, and starts collapsed once the folder is known to have no repository (unless it offers Initialize Git). */
  collapsedLabel: string | null
  /** Reads the folder and its status again; offered while what shows is a read that did not answer. */
  onRetry?: () => void
  /** `collapsedLabel` names where a new worktree not made yet will start: the section keeps the repository's collapse choice. */
  plannedWorktree?: boolean
  /**
   * What shows is what the window last read of the thread's folder, until the thread's own lookup answers: its branch,
   * next-step and Initialize Git actions wait for that lookup, so nothing is sent for a folder that may have moved.
   */
  remembered?: boolean
  /** That lookup has run past its budget: a quiet "Still checking…" with Retry (`onRetry`) under what shows. */
  stillChecking?: boolean
  /** The folder is not a repository (or is gone), so the section offers Initialize Git, open from the start. */
  canInitialize?: boolean
  /** "Worktree removed by cleanup on …" while a cleanup rule's retirement of the thread's worktree stands. */
  retiredNote?: string | null
  /** The last quiet look at the remote, which says Pull before anything else when it has new commits. */
  upstreamCheck?: GitUpstreamCheck | null
  /** Clock for "checked 3m ago"; tests pin it. */
  now?: number
}

/**
 * The section's markup, given its data: a glance at the branch, the number of changed files (which opens the
 * Changes tab, where commits and pushes happen) and the thread's pull requests. `GitSection` supplies the data.
 */
export function GitSectionView({
  threadId,
  ownThreadId = null,
  projectId,
  workspaceThreadId = null,
  workspaceGeneration,
  path,
  git,
  pullRequest = null,
  pullRequestDetail = null,
  pullRequestError = null,
  pullRequestLink = null,
  pullRequestElsewhere = null,
  collapsedLabel,
  onRetry,
  plannedWorktree = false,
  remembered = false,
  stillChecking = false,
  canInitialize = false,
  retiredNote = null,
  upstreamCheck = null,
  now
}: GitSectionViewProps) {
  const retired = retiredNote ? <p className="side-card-git-quiet side-card-git-retired">{retiredNote}</p> : null
  const scope = useMemo(() => gitScopeFor({ projectId, workspaceThreadId, workspaceGeneration }), [projectId, workspaceThreadId, workspaceGeneration])
  const { running, begin, end } = useGitActionRunner()
  const [actionError, setActionError] = useTransientError()
  // Said once and left for long enough to read, unlike an error it is not a failure.
  const [notice, setNotice] = useTransientError(NOTICE_MS)
  // Which of Pull and Abort holds the section's `sync` action, for the busy label.
  const [syncing, setSyncing] = useState<'pull' | 'abort' | 'continue' | null>(null)
  const operation = useGitOperation(path)
  const agentWorking = git.status?.agentWorking === true

  if (collapsedLabel !== null || !path) {
    const initialize = async () => {
      if (!path || !begin('init')) return
      setActionError(null)
      try {
        await initGitRepository(path, scope)
      } catch (error) {
        setActionError(gitErrorMessage(error))
      } finally {
        end()
      }
    }
    // A remembered "Not a repository" waits for the thread's own lookup, like the branch picker and the next step.
    const initLock = remembered ? { disabled: true, reason: REMEMBERED_REASON } : gitActionLock(running, 'init', agentWorking)
    const label = collapsedLabel ?? 'No project folder'
    const settled = label !== GIT_CHECKING_LABEL && label !== GIT_STILL_CHECKING_LABEL
    // A folder Git can be started in, a read that did not answer, or a new worktree of a repository opens like a
    // repository's section; any other settled answer collapses the section and keeps its own remembered choice.
    const quiet = settled && !(canInitialize && path) && !onRetry && !plannedWorktree
    return (
      <SideCardSection
        title="Git"
        threadId={threadId}
        collapseKey={quiet ? GIT_NO_REPOSITORY_KEY : GIT_KEY}
        defaultCollapsed={quiet}
        collapsedNote={settled ? label : null}
      >
        <p className="side-card-git-quiet side-card-git-collapsed">{label}</p>
        {retired}
        {onRetry && (
          <button type="button" className="side-card-git-init" onClick={onRetry}>
            Retry
          </button>
        )}
        {canInitialize && path && (
          <button
            type="button"
            className="side-card-git-init"
            title={initLock.reason ?? undefined}
            aria-busy={running === 'init'}
            disabled={initLock.disabled}
            onClick={() => void initialize()}
          >
            {running === 'init' ? 'Initializing…' : 'Initialize Git'}
          </button>
        )}
        {actionError && (
          <p className="side-card-git-error" role="alert" title={actionError}>
            {actionError}
          </p>
        )}
      </SideCardSection>
    )
  }

  const branch = git.status?.branch ?? null
  const fileCount = changedFileCount(git.status)
  // The counts arrive after the status; until then the row names the files alone rather than a false +0 −0.
  const stat = git.diffStats ? diffStatLabel(git.diffStats, untrackedFileCount(git.status)) : null
  const prRow = pullRequestRow(pullRequest, git.status, pullRequestDetail, pullRequestLink, workspaceThreadId !== null)
  const branchActions = branchActionState(scope.workspaceThreadId)
  const rows = pullRequestRows(pullRequest, git.status, pullRequestDetail, pullRequestLink, workspaceThreadId !== null)
  // Read as the same thread or project the section's lookup was, so a thread on another computer merges there.
  const readThreadId = pullRequestReadThreadId(ownThreadId, workspaceThreadId)
  const { change: changePullRequest, readMergeMethod } = pullRequestActions({
    path,
    branch,
    projectId,
    threadId: readThreadId,
    begin,
    end,
    onNotice: setNotice
  })
  const files = fileCount === 1 ? '1 file' : `${fileCount} files`
  const figures = upstreamFigures(git.status, git.commits[0]?.hash ?? null, upstreamCheck)
  const step = nextStep({ status: git.status, figures, scope, commitCount: git.commits.length, pullRequest })
  const tag = branchTag(git.status, figures, step, now ?? Date.now())
  const stepRunning = running === 'push' || running === 'sync'
  const canCancel = stepRunning && operation !== null && isActive(operation) && operation.cancellable && !operation.cancelling
  const busy = !stepRunning ? null : {
    label: running === 'push' ? 'Pushing…' : syncing === 'abort' ? 'Aborting…' : syncing === 'continue' ? 'Continuing…' : 'Pulling…',
    onCancel: canCancel ? () => void cancelGitOperation(path) : null
  }

  const pull = async (strategy: GitPullStrategy) => {
    if (!begin('sync')) return
    setSyncing('pull')
    setActionError(null)
    try {
      const { result } = await pullGit(path, scope, { strategy })
      setNotice(pullResultNotice(result))
    } catch (error) {
      if (!isGitCancelled(error)) setActionError(pullFailureMessage(error))
    } finally {
      setSyncing(null)
      end()
    }
  }
  const push = async () => {
    if (!begin('push')) return
    setActionError(null)
    try {
      await pushGitBranch(path, scope, ownThreadId)
    } catch (error) {
      if (!isGitCancelled(error)) setActionError(gitErrorMessage(error))
    } finally {
      end()
    }
  }
  const abort = async (what: AbortableKind) => {
    if (!begin('sync')) return
    setSyncing('abort')
    setActionError(null)
    try {
      setNotice(await abortGitInProgress(path, what, scope) ?? `${what === 'merge' ? 'Merge' : 'Rebase'} aborted`)
    } catch (error) {
      setActionError(gitErrorMessage(error))
    } finally {
      setSyncing(null)
      end()
    }
  }
  const carryOn = async (what: GitInProgress) => {
    if (!begin('sync')) return
    setSyncing('continue')
    setActionError(null)
    try {
      setNotice(continueNotice(what, (await continueGitInProgress(path, what, scope)).result))
    } catch (error) {
      setActionError(gitErrorMessage(error))
    } finally {
      setSyncing(null)
      end()
    }
  }
  const choose = (choice: NextStepChoice) => {
    if (choice.kind === 'open-changes') openSurface('git')
    else if (choice.kind === 'open-pull-request') openSurface('pullRequest')
    else if (choice.kind === 'pull') void pull(choice.strategy)
    else if (choice.kind === 'push') void push()
    else if (choice.kind === 'continue') void carryOn(choice.what)
    else void abort(choice.what)
  }

  return (
    <SideCardSection title="Git" threadId={threadId} collapseKey={GIT_KEY}>
      {retired}
      <div className="side-card-git-glance">
        <BranchPicker
          path={path}
          scope={scope}
          status={git.status}
          branches={git.branches}
          fileCount={fileCount}
          busyLabel={running === 'checkout' ? 'Switching…' : running === 'branch' ? 'Updating branches…' : null}
          lock={gitActionLock(running, running === 'branch' ? 'branch' : 'checkout', agentWorking)}
          disabledReason={remembered ? REMEMBERED_REASON : branchActions.enabled ? null : THREAD_BRANCH_SWITCH_REASON}
          onBegin={begin}
          onEnd={end}
          onActionError={setActionError}
          onNotice={setNotice}
          tag={tag}
        />
        {step && (
          <NextStepButton
            step={step}
            busy={busy}
            blockedReason={remembered ? REMEMBERED_REASON : running !== null && !stepRunning ? GIT_BUSY_REASON : null}
            agentWorking={agentWorking}
            onChoose={choose}
          />
        )}
        {fileCount > 0 && (
          <div className="side-card-git-changes-row">
            <button
              type="button"
              className="side-card-git-changes"
              title={stat ? `${stat.text}. Open Changes` : 'Open Changes'}
              aria-label={stat ? `${files}, ${stat.text}. Open Changes` : `${files}. Open Changes`}
              onClick={() => openSurface('git')}
            >
              <span className="side-card-git-summary">{files}</span>
              {stat && (
                <span className="side-card-git-stat" aria-hidden="true">
                  <span className="side-card-git-added" data-zero={stat.addedZero || undefined}>{stat.added}</span>
                  <span className="side-card-git-removed" data-zero={stat.removedZero || undefined}>{stat.removed}</span>
                </span>
              )}
            </button>
            <button type="button" className="side-card-git-commit-open" title="Write the commit in Changes" onClick={() => openSurface('git')}>
              Commit
            </button>
          </div>
        )}
      </div>
      {stillChecking && onRetry && (
        <>
          <p className="side-card-git-quiet">{GIT_STILL_CHECKING_LABEL}</p>
          <button type="button" className="side-card-git-init" onClick={onRetry}>
            Retry
          </button>
        </>
      )}
      {/* An open Merge or Close question ends with the thread, folder or branch it was asked in. */}
      <PullRequestList key={JSON.stringify([threadId, projectId, readThreadId, path, branch])} rows={rows} running={running} onChange={changePullRequest} readMergeMethod={readMergeMethod} />
      {prRow?.kind === 'found' && prRow.hint && <p className="side-card-git-pr-hint">{prRow.hint}</p>}
      {pullRequestElsewhere && (
        <div className="side-card-git-prs">
          <PullRequestLink row={elsewherePullRequestRow(pullRequestElsewhere.detail)} onOpen={() => openViewedPullRequest(pullRequestElsewhere.viewed)} />
        </div>
      )}
      {pullRequestError && (
        <p className="side-card-git-pr-error" role="alert" title={pullRequestError}>
          {pullRequestError}
        </p>
      )}
      {actionError && (
        <p className="side-card-git-error" role="alert" title={actionError}>
          {actionError}
        </p>
      )}
      {notice && (
        <p className="side-card-git-notice" role="status" title={notice}>
          {notice}
        </p>
      )}
    </SideCardSection>
  )
}

/** Nothing of a folder: what the section shows while a thread this window never looked up is being opened. */
function nothingShown(source: ActiveThreadPullRequest): ActiveThreadPullRequest {
  return {
    ...source,
    location: { ...source.location, path: null, key: null, loading: true, workspaceThreadId: null, workspaceGeneration: undefined, unavailable: undefined, plannedWorktree: undefined, retry: undefined },
    git: { status: null, commits: [], branches: null, diffStats: null, loading: true, loaded: false, error: null, refresh: source.git.refresh, retry: source.git.retry },
    path: null,
    ownThreadId: null,
    folderThreadId: null,
    link: null,
    branch: null,
    lookup: null,
    detail: null,
    detailError: null,
    linked: false,
    elsewhere: null,
    unread: null
  }
}

/**
 * What the window last read of a thread's folder (`useCachedThreadLocation` and that folder's entry in the Git status
 * store), drawn as it is: nothing here reads or sends anything. Its pull requests wait for its own lookup.
 */
function rememberedShown(source: ActiveThreadPullRequest, threadId: string, location: ActiveProject, entry: GitStatusEntry | undefined, retry: (() => void) | undefined): ActiveThreadPullRequest {
  const { fetchedAt: _fetchedAt, ...read } = entry ?? EMPTY_GIT_ENTRY
  const git: GitStatusView = { ...read, loading: !read.loaded, refresh: source.git.refresh, retry: source.git.retry }
  return { ...nothingShown(source), location: { ...location, ...(retry ? { retry } : {}) }, git, path: location.key, projectId: location.projectId, ownThreadId: threadId, folderThreadId: pullRequestReadThreadId(threadId, location.workspaceThreadId) }
}

/** The branch, how many files changed and the thread's pull requests, for the folder the thread works on. */
export function GitSection({ threadId }: SideCardSectionContext) {
  const source = useActiveThreadPullRequest(threadId)
  // A thread being opened is chosen in the sidebar while the chat still shows the one before (`openingThreadId`). The
  // section shows nothing of the thread before.
  const openingId = useAppStore((s) => (s.openingThreadId !== null && s.openingThreadId !== threadId ? s.openingThreadId : null))
  const switching = openingId !== null
  // Until the shown thread's own lookup answers, what this window last read of its folder is drawn, read-only; a
  // thread it never looked up says "Checking…".
  const remembered = useCachedThreadLocation(switching ? openingId : source.location.loading && !source.location.provisioning ? threadId : null)
  const rememberedEntry = useGitStatusStore((state) => (remembered?.key ? state.entries[remembered.key] : undefined))
  const shown = remembered
    ? rememberedShown(source, openingId ?? threadId!, remembered, rememberedEntry, switching ? undefined : source.location.retry)
    : switching ? nothingShown(source) : source
  const { location, git, path, projectId, ownThreadId, link, lookup: pullRequest, detail, detailError, elsewhere } = shown
  const { loading, plannedWorktree } = location
  // A new worktree starts from the branch picked for it, else from the project folder's own.
  const projectFolder = useProjectFolderBranch(plannedWorktree && !plannedWorktree.baseBranch ? projectId : null)
  // The folder lookup and the first status read together have a budget (a drive asleep, a busy service): past it the
  // section says it is still checking and offers Retry, keeping what it shows, and an answer that comes later still shows.
  const [attempt, setAttempt] = useState(0)
  const live = source.location
  const pathSlow = useStillPending(!switching && ((live.loading && !live.provisioning) || (source.path !== null && !source.git.loaded)), `${threadId ?? ''}:${attempt}`, GIT_LOOKUP_BUDGET_MS)
  const collapse = {
    hasProject: projectId !== null,
    pathPending: loading,
    pathSlow,
    ...(plannedWorktree ? { planned: { from: plannedWorktree.baseBranch ?? projectFolder?.branch ?? null } } : {}),
    ...(location.unavailable ? { unavailable: location.unavailable } : {}),
    hasPath: path !== null,
    loaded: git.loaded,
    status: git.status,
    error: git.error
  }
  const collapsedLabel = gitCollapsedLabel(collapse)
  // A remembered state shown while the lookup runs past its budget: kept, with a quiet "Still checking…" and Retry.
  const stillChecking = remembered !== null && pathSlow && collapsedLabel === null
  // Not while another thread is opening: the only lookup and reads to retry then are the thread still open's.
  const retry = !switching && (gitCanRetry(collapsedLabel) || stillChecking || (location.unavailable && location.unavailable !== WORKTREE_NOT_ON_DISK))
    ? () => {
      setAttempt((count) => count + 1)
      location.retry?.()
      void git.retry()
    }
    : undefined
  // Only for a worktree that is not on disk: the note's read is not on the way to the status.
  const retiredNote = useRetiredWorktreeNote(location.unavailable === WORKTREE_NOT_ON_DISK ? ownThreadId : null, !loading)
  // The automatic look at the remote waits for this selection's own lookup of the folder: never on a remembered one.
  const upstreamCheck = useUpstreamCheck(path, gitScopeFor(location), remembered === null && git.status?.tracking === 'tracked')
  return (
    <GitSectionView
      threadId={threadId}
      ownThreadId={ownThreadId}
      projectId={projectId}
      workspaceThreadId={location.workspaceThreadId}
      workspaceGeneration={location.workspaceGeneration}
      path={path}
      git={git}
      pullRequest={pullRequest}
      pullRequestDetail={detail}
      pullRequestError={detailError}
      pullRequestLink={link}
      pullRequestElsewhere={elsewhere}
      collapsedLabel={collapsedLabel}
      onRetry={retry}
      remembered={remembered !== null}
      stillChecking={stillChecking}
      plannedWorktree={plannedWorktree !== undefined}
      canInitialize={canInitRepository(collapse)}
      retiredNote={retiredNote}
      upstreamCheck={upstreamCheck}
    />
  )
}
