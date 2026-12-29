import { takePanelMerge } from './pullRequestPanelRequests'
import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { pullRequestIdentityKey, sameLinkedPullRequest, type PullRequestComment, type PullRequestDetail, type PullRequestReview } from '../../shared/pullRequests'
import type { IssueDetail } from '../../shared/issues'
import type { PullRequestTarget } from '../../shared/pullRequestChanges'
import { isQualifiedId } from '../../shared/threadRef'
import { useActiveThreadPullRequest } from '../hooks/useActiveThreadPullRequest'
import { useProjectComputerName } from '../hooks/useProjectComputerName'
import { useTransientError } from '../hooks/useTransientError'
import { gitScopeFor } from '../lib/activeProject'
import { GITHUB_SIGN_IN_COMMAND } from '../lib/githubSignIn'
import { Check, ChevronDown, ChevronRight, CircleAlert, Clock, Cloud, Copy, ExternalLink, GitBranch, GitMerge, GitPullRequest, RefreshCw, Terminal } from '../lib/icons'
import { lazyNamed } from '../lib/lazyComponent'
import { shownServiceThread } from '../lib/newChats'
import { useAppStore } from '../stores/appStore'
import {
  changePullRequest,
  clearViewedPullRequest,
  createPullRequestForBranch,
  refreshPullRequest,
  refreshPullRequestDetail,
  refreshViewedPullRequest,
  useGitPullRequestStore,
  usePullRequestDetail,
  useViewedIssue,
  useViewedPullRequestDetail,
  useWithPendingChanges,
  viewedPullRequestKey
} from '../stores/pullRequestStore'
import { clearPullRequestPlace, usePullRequestFilesStore } from '../stores/pullRequestFilesStore'
import type { PullRequestPlace } from './pullRequestFiles/pullRequestPlace'
import { formatMousseFileLink } from '../../shared/chatReferences'
import { parseGitHubPage, routeLink } from '../utils/chatLinks'
import { useGitActionRunner } from './git/useGitActionRunner'
import { RemarkLinksContext, openExternalUrl, type RemarkLinks } from './PullRequestMarkdown'
import { RemarkMediaProvider } from './PullRequestMedia'
import { IssueBody } from './IssuePanel'
import { DescriptionEditor, TitleInput, useTextEditing, type TextDraft } from './PullRequestEdit'
import { MergeStateStrip, PageBar, PageHeader, type HeaderTools, type HostPage } from './PullRequestHeader'
import type { PageActions } from './PullRequestPickers'
import { Body, CommentView, Conversation, Description, ExternalButton, LimitedList, Section } from './PullRequestPanelParts'
import { PanelMemoryContext, panelMemory, useKept, useKeptRef } from './pullRequestPanelMemory'
import { PageSegments, type PageSegment } from './pullRequestFiles/PageSegments'
import { PullRequestCommitsView } from './pullRequestFiles/PullRequestCommitsView'
import './pullRequestFiles/pullRequestFiles.css'
import { PullRequestCreateForm } from './sideCard/PullRequestCreateForm'
import { PullRequestConfirm, pullRequestActions } from './sideCard/PullRequestConfirm'
import {
  PANEL_LIMITS,
  checkNeedsAttention,
  checkSummary,
  commentCountLabel,
  commentFileLink,
  commentFileTarget,
  groupPullRequestComments,
  pullRequestPanelState,
  pullRequestQuestionIdentity,
  relativeTime,
  retryAfterLine,
  reviewLabel,
  reviewTone,
  summarizeReviewers,
  threadLineLabel,
  viewedIssuePanelState,
  viewedPullRequestPanelState,
  type PullRequestFileGroup,
  type PullRequestLineThread,
  type PullRequestPanelState,
  type RemarkLink,
  type ReviewerSummary
} from './pullRequestPanelLogic'
import {
  GIT_BUSY_REASON,
  gitActionLock,
  gitActionRowModel,
  elsewherePullRequestRow,
  gitErrorMessage,
  pullRequestCheckRows,
  pullRequestRows,
  type GitAction,
  type PullRequestCheckRow,
  type PullRequestFoundRow
} from './sideCard/gitSectionLogic'
import { Collapse } from './ui/Collapse'
import './pullRequestPanel.css'
import { DelayedLoader } from './ui/DelayedLoader'

/** Its own chunk, with the diff viewer in it: a pull request opens without waiting for either. */
const PullRequestFilesView = lazyNamed(() => import('./pullRequestFiles/PullRequestFilesView'), 'PullRequestFilesView')

interface PanelActions {
  now: number
  /** Opens a line comment's file at its line; the thread it belongs to is marked. */
  onOpenFile: (comment: PullRequestComment, threadKey: string) => void
  selectedKey: string | null
}

function ThreadView({ thread, actions }: { thread: PullRequestLineThread; actions: PanelActions }) {
  const canOpen = commentFileTarget(thread.root) !== null
  const label = threadLineLabel(thread)
  const selected = actions.selectedKey === thread.key
  const where = thread.outdated || thread.line === null ? thread.path : `${thread.path} at line ${thread.line}`
  return (
    <li
      className="pr-panel-thread"
      data-thread-key={thread.key}
      data-outdated={thread.outdated ? 'true' : undefined}
      data-selected={selected ? 'true' : undefined}
      aria-current={selected ? 'true' : undefined}
    >
      <div className="pr-panel-thread-head">
        {canOpen ? (
          <button
            type="button"
            className="pr-panel-line"
            title={`Open ${where}`}
            onClick={() => actions.onOpenFile(thread.root, thread.key)}
          >
            {label}
          </button>
        ) : (
          <span className="pr-panel-line" data-static="true">{label}</span>
        )}
        {thread.outdated && <span className="pr-panel-badge" data-tone="neutral" title="The code this comment was made on has changed">outdated</span>}
      </div>
      <CommentView comment={thread.root} now={actions.now} />
      {thread.replies.length > 0 && (
        <div className="pr-panel-replies">
          <LimitedList
            name={`replies:${thread.key}`}
            items={thread.replies}
            initial={PANEL_LIMITS.repliesPerThread}
            newest
            noun={{ one: 'reply', many: 'replies' }}
            className="pr-panel-reply-list"
            render={(reply) => <li key={reply.id}><CommentView comment={reply} now={actions.now} /></li>}
          />
        </div>
      )}
    </li>
  )
}

function FileGroupView({ group, initiallyOpen, actions }: { group: PullRequestFileGroup; initiallyOpen: boolean; actions: PanelActions }) {
  const [open, setOpen] = useKept(`file:${group.path}`, initiallyOpen)
  return (
    <li className="pr-panel-file" data-file-path={group.path}>
      <button type="button" className="pr-panel-file-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={13} strokeWidth={2} aria-hidden="true" /> : <ChevronRight size={13} strokeWidth={2} aria-hidden="true" />}
        <span className="pr-panel-file-path" title={group.path}>{group.path}</span>
        {group.outdatedCount > 0 && <span className="pr-panel-badge" data-tone="neutral">{group.outdatedCount} outdated</span>}
        <span className="pr-panel-count">{commentCountLabel(group.commentCount)}</span>
      </button>
      <Collapse open={open} itemCount={group.threads.length}>
        <LimitedList
          name={`threads:${group.path}`}
          items={group.threads}
          initial={PANEL_LIMITS.threadsPerFile}
          noun={{ one: 'thread', many: 'threads' }}
          className="pr-panel-threads ui-collapse-items"
          label={`Comments on ${group.path}`}
          render={(thread) => <ThreadView key={thread.key} thread={thread} actions={actions} />}
        />
      </Collapse>
    </li>
  )
}

function ReviewEntry({ review, now }: { review: PullRequestReview; now: number }) {
  const age = review.submittedAt ? relativeTime(review.submittedAt, now) : ''
  return (
    <li className="pr-panel-review" data-review-id={review.id}>
      <div className="pr-panel-comment-head">
        <span className="pr-panel-badge" data-tone={reviewTone(review.state)}>{reviewLabel(review.state)}</span>
        {age && <span className="pr-panel-time" title={review.submittedAt ?? undefined}>{age}</span>}
        {review.edited && <span className="pr-panel-time">edited</span>}
        {review.url && <ExternalButton url={review.url} label="Open this review" />}
      </div>
      <Body text={review.body} truncated={review.bodyTruncated} url={review.url} clip={review.id} />
    </li>
  )
}

function ReviewerView({ summary, now }: { summary: ReviewerSummary; now: number }) {
  const facts = [
    summary.reviewCount === 1 ? '1 review' : `${summary.reviewCount} reviews`,
    summary.lineComments > 0 ? `${summary.lineComments} line ${summary.lineComments === 1 ? 'comment' : 'comments'}` : null
  ].filter(Boolean)
  return (
    <li className="pr-panel-reviewer" data-reviewer={summary.author}>
      <div className="pr-panel-reviewer-head">
        <span className="pr-panel-author">{summary.author}</span>
        <span className="pr-panel-badge" data-tone={summary.tone}>{summary.label}</span>
        <span className="pr-panel-time">{facts.join(' · ')}</span>
      </div>
      {summary.reviews.length > 0 && (
        <LimitedList
          name={`reviews:${summary.author}`}
          items={summary.reviews}
          initial={PANEL_LIMITS.repliesPerThread}
          noun={{ one: 'review', many: 'reviews' }}
          className="pr-panel-reviews"
          label={`Reviews by ${summary.author}`}
          render={(review) => <ReviewEntry key={review.id} review={review} now={now} />}
        />
      )}
    </li>
  )
}

function CheckRow({ check }: { check: PullRequestCheckRow }) {
  const title = check.workflow ? `${check.workflow} / ${check.name}` : check.name
  const inner = (
    <>
      <span className="pr-panel-check-dot" aria-hidden="true" />
      <span className="pr-panel-check-name">{check.name}</span>
      <span className="pr-panel-check-state">{check.label}</span>
    </>
  )
  return (
    <li className="pr-panel-check" data-tone={check.tone}>
      {check.url ? (
        <button type="button" className="pr-panel-check-open" title={`Open ${title}`} onClick={() => openExternalUrl(check.url!)}>
          {inner}
        </button>
      ) : (
        <span className="pr-panel-check-open" data-static="true" title={title}>{inner}</span>
      )}
    </li>
  )
}

/**
 * Checks in one line: how many failed, wait, run and passed. The ones that need a look are listed under it; the passed
 * and skipped ones open from the line.
 */
function ChecksSection({ detail }: { detail: PullRequestDetail }) {
  const rows = useMemo(() => pullRequestCheckRows(detail.checkRuns), [detail.checkRuns])
  const [open, setOpen] = useKept('checks', false)
  if (rows.length === 0) return <Section title="No checks" />
  const attention = rows.filter((row) => checkNeedsAttention(row.tone))
  const quiet = rows.length - attention.length
  const shown = open ? rows : attention
  return (
    <section className="pr-panel-section pr-panel-checks-section" aria-label="Checks">
      <h3 className="pr-panel-section-title">
        {quiet > 0 ? (
          <button type="button" className="pr-panel-section-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
            Checks
            <CheckSummary rows={rows} />
            <ChevronDown size={12} strokeWidth={2} aria-hidden="true" className="pr-panel-toggle-chevron" />
          </button>
        ) : (
          <>Checks<CheckSummary rows={rows} /></>
        )}
      </h3>
      {shown.length > 0 && (
        <LimitedList
          name="checks"
          items={shown}
          noun={{ one: 'check', many: 'checks' }}
          className="pr-panel-checks"
          label="Checks"
          render={(check) => <CheckRow key={`${check.workflow ?? ''}\u0000${check.name}`} check={check} />}
        />
      )}
    </section>
  )
}

function CheckSummary({ rows }: { rows: readonly PullRequestCheckRow[] }) {
  return (
    <span className="pr-panel-check-summary">
      {checkSummary(rows).map((part) => (
        <span key={part.tone} className="pr-panel-check-count" data-tone={part.tone}>{part.text}</span>
      ))}
    </span>
  )
}

/** The panel's contents once a pull request has been read. */
function PullRequestPanelDetail({ detail, now, description, strip, onOpenFile, refreshing, onRefresh }: {
  detail: PullRequestDetail
  description: ReactNode
  strip: ReactNode
  now: number
  onOpenFile: (comment: PullRequestComment) => void
  refreshing: boolean
  onRefresh: () => void
}) {
  const [selectedKey, setSelectedKey] = useKept<string | null>('selected', null)
  const actions: PanelActions = {
    now,
    selectedKey,
    onOpenFile: (comment, key) => {
      setSelectedKey(key)
      onOpenFile(comment)
    }
  }
  const groups = useMemo(() => groupPullRequestComments(detail), [detail])
  const reviewers = useMemo(() => summarizeReviewers(detail.reviews, detail.comments), [detail.reviews, detail.comments])
  const empty = reviewers.length === 0 && groups.conversation.length === 0 && groups.files.length === 0 && !detail.lineCommentsError
  return (
    <RemarkMediaProvider copies={detail.imageProxies} refreshing={refreshing} onRefresh={onRefresh}>
      {strip}
      {description}
      <ChecksSection detail={detail} />
      {empty && <p className="pr-panel-empty">No reviews or comments yet.</p>}
      {reviewers.length > 0 && (
        <Section title="Reviews" count={reviewers.length}>
          <LimitedList
            name="reviewers"
            items={reviewers}
            noun={{ one: 'reviewer', many: 'reviewers' }}
            className="pr-panel-reviewers"
            label="Reviews by reviewer"
            render={(summary) => <ReviewerView key={summary.author} summary={summary} now={now} />}
          />
        </Section>
      )}
      {groups.conversation.length > 0 && <Conversation comments={groups.conversation} now={now} />}
      {detail.lineCommentsError && (
        <p className="pr-panel-note pr-panel-retry" role="status" title={detail.lineCommentsError}>
          Couldn’t load the line comments.
          <button type="button" className="pr-panel-action" onClick={onRefresh} disabled={refreshing}>Retry</button>
        </p>
      )}
      {groups.files.length > 0 && (
        <Section title="Files" count={`${groups.files.length} · ${commentCountLabel(groups.lineCommentCount, detail.commentsTruncated)}`}>
          {detail.commentsTruncated && (
            <p className="pr-panel-note">Only the newest line comments are shown. Open the pull request on GitHub for the rest.</p>
          )}
          <LimitedList
            name="files"
            items={groups.files}
            noun={{ one: 'file', many: 'files' }}
            className="pr-panel-files"
            label="Files with comments"
            render={(group, index) => (
              <FileGroupView key={group.path} group={group} initiallyOpen={index < PANEL_LIMITS.openFiles} actions={actions} />
            )}
          />
        </Section>
      )}
    </RemarkMediaProvider>
  )
}

/**
 * Why there is no pull request to show, calmly: a neutral icon, one short line, what it means, and a next step when
 * there is one. An unexpected failure is said the same way, with the host's own words under Details.
 */
function EmptyState({ icon: Glyph, title, children, action, details, role = 'status' }: {
  icon: typeof GitPullRequest
  title: string
  children?: ReactNode
  action?: ReactNode
  details?: string
  role?: 'status' | 'alert'
}) {
  return (
    <div className="pr-panel-notice pr-panel-empty-state" role={role}>
      <span className="pr-panel-empty-icon" aria-hidden="true"><Glyph size={18} strokeWidth={1.8} /></span>
      <p className="pr-panel-empty-title">{title}</p>
      {children ? <p className="pr-panel-empty-line">{children}</p> : null}
      {action}
      {details ? <details className="pr-panel-details"><summary>Details</summary><pre>{details}</pre></details> : null}
    </div>
  )
}

/** Open on GitHub for a pull request that is known but could not be read; nothing without one. */
function OpenOnHost({ url }: { url: string | null }) {
  if (!url) return null
  return (
    <button type="button" className="pr-panel-action" onClick={() => openExternalUrl(url)}>
      <ExternalLink size={13} strokeWidth={2} aria-hidden="true" />
      Open on GitHub
    </button>
  )
}

/** Try again, and Open on GitHub when the pull request is known. */
function RetryActions({ url, onRetry }: { url: string | null; onRetry: () => void }) {
  return (
    <div className="pr-panel-retry-row">
      <button type="button" className="pr-panel-action" onClick={onRetry}>Try again</button>
      <OpenOnHost url={url} />
    </div>
  )
}

/** How long Copied (or the copy failure) stays. */
const COPIED_MS = 2_000

/**
 * GitHub CLI is not signed in: what to run and where, a copy of that command, Try again once it is done, and the
 * CLI's own words under Details. The command is fixed text; nothing from the failure is copied.
 */
export function SignedOutNotice({ message, computerName, onRetry, url = null, what = 'Pull requests' }: {
  message: string
  computerName: string | null
  onRetry: () => void
  url?: string | null
  what?: 'Pull requests' | 'Issues'
}) {
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle')
  useEffect(() => {
    if (copy === 'idle') return
    const timer = setTimeout(() => setCopy('idle'), COPIED_MS)
    return () => clearTimeout(timer)
  }, [copy])
  const where = computerName ? `Run it in a terminal on ${computerName}` : 'Run it in a terminal'
  const copyCommand = () => {
    void Promise.resolve()
      .then(() => navigator.clipboard.writeText(GITHUB_SIGN_IN_COMMAND))
      .then(() => setCopy('copied'), () => setCopy('failed'))
  }
  return (
    <div className="pr-panel-notice pr-panel-empty-state pr-panel-signin" role="status">
      <span className="pr-panel-empty-icon" aria-hidden="true"><GitPullRequest size={18} strokeWidth={1.8} /></span>
      <p className="pr-panel-empty-title pr-panel-signin-title">{computerName ? `Sign in to GitHub CLI on ${computerName}` : 'Sign in to GitHub CLI'}</p>
      <p className="pr-panel-empty-line">{what} are read with GitHub CLI.</p>
      <div className="pr-panel-signin-row">
        <code className="pr-panel-signin-command" title={where}>{GITHUB_SIGN_IN_COMMAND}</code>
        <button type="button" className="pr-panel-action" title={where} onClick={copyCommand}>
          {copy === 'copied' ? <Check size={13} strokeWidth={2} aria-hidden="true" /> : <Copy size={13} strokeWidth={2} aria-hidden="true" />}
          {copy === 'copied' ? 'Copied' : 'Copy command'}
        </button>
        <button type="button" className="pr-panel-action" onClick={onRetry} title="Read it again">
          <RefreshCw size={13} strokeWidth={2} aria-hidden="true" />
          Try again
        </button>
        <OpenOnHost url={url} />
      </div>
      {copy === 'failed' && <p className="pr-panel-signin-failed">Could not copy. Select the command and copy it.</p>}
      <details className="pr-panel-details">
        <summary>Details</summary>
        <pre>{message}</pre>
      </details>
    </div>
  )
}

export interface PullRequestPanelViewProps {
  state: PullRequestPanelState
  now?: number
  refreshing?: boolean
  onRefresh?: () => void
  onOpenFile?: (comment: PullRequestComment) => void
  /** Merge… for the thread's own open pull request, in the header. */
  merge?: ReactNode
  /** Changes the pull request or issue; without it the page is only read. */
  actions?: PageActions | null
  /** Asks before the pull request is closed. */
  onClose?: () => void
  /** Under the header: the confirmation Merge… or Close opened, and what the last one did. */
  headerBelow?: ReactNode
  /** Create PR for a branch with none, when it could get one. */
  createAction?: ReactNode
  /** The computer that reads the pull request, when it is another of the user's computers. */
  computerName?: string | null
  /** A pull request read by its repository: that repository, and the way back to the thread's own when it was opened from a link. */
  linked?: { repo: string; onBack: (() => void) | null } | null
  /** An issue is viewed, also while it loads or can't be read. */
  issue?: boolean
  /** The pull request's or issue's address when it is known, for Open on GitHub where it could not be read. */
  url?: string | null
  /** When what is shown was read (ms). */
  checkedAt?: number | null
  /** What a click on a link in a description or comment does. */
  onOpenLink?: (link: RemarkLink) => void
}

/**
 * A pull request or issue that was read: its head, the question or notice under it, and its text and conversation, or a
 * pull request's files or commits.
 */
function PanelPage({ of, tools: given, now, compact, below, staleError, onOpenFile, scroller }: {
  of: HostPage
  tools: Omit<HeaderTools, 'onEdit' | 'segments'>
  now: number
  /** The title scrolled away. */
  compact: boolean
  below: ReactNode
  staleError: string | null
  onOpenFile: (comment: PullRequestComment) => void
  scroller: RefObject<HTMLDivElement | null>
}) {
  const { page } = of
  const { actions } = given
  // Kept with the page, so text someone began is still there after another tab was looked at.
  const [draft, setDraft] = useKept<TextDraft | null>('edit', null)
  const editing = useTextEditing(page, draft, setDraft, actions)
  const [chosen, setChosen] = useKept<PageSegment>('segment', 'overview')
  const segment = of.kind === 'pull' && actions ? chosen : 'overview'
  // Each part of the page has a scroll of its own.
  const scrolls = useKeptRef('scrolls', () => new Map<PageSegment, number>())
  const show = (next: PageSegment) => {
    if (next === segment) return
    scrolls.current.set(segment, scroller.current?.scrollTop ?? 0)
    setChosen(next)
  }
  const shown = useRef(segment)
  useLayoutEffect(() => {
    if (shown.current === segment) return
    shown.current = segment
    if (scroller.current) scroller.current.scrollTop = scrolls.current.get(segment) ?? 0
  }, [segment])
  const edit = (focus: TextDraft['focus']) => {
    show('overview')
    if (draft) return
    setDraft({ title: page.title, body: page.body, from: { title: page.title, body: page.body }, focus: page.bodyTruncated ? 'title' : focus })
    scroller.current?.scrollTo({ top: 0 })
  }
  // Where a clicked link leads in this pull request.
  const place = usePullRequestFilesStore((state) => (of.kind === 'pull' ? state.places[pullRequestIdentityKey(page.identity)] ?? null : null))
  const [linked, setLinked] = useState<PullRequestPlace | null>(null)
  useEffect(() => {
    if (!place) return
    clearPullRequestPlace(page.identity)
    setLinked(place)
    show(place.view)
  }, [place])
  const segments = of.kind === 'pull' && actions
    ? <PageSegments value={segment} files={of.page.changedFiles} commits={of.page.commitCount} onSelect={show} />
    : undefined
  const tools: HeaderTools = { ...given, segments, onEdit: () => edit('title') }
  const remarks = useMemo(() => (of.kind === 'pull' ? groupPullRequestComments(of.page).files : []), [page])
  const stale = staleError && (
    <p className="pr-panel-error" role="alert" title={staleError}>
      Could not refresh: {staleError}
    </p>
  )
  if (of.kind === 'pull' && actions && segment === 'files') {
    return (
      <RemarkMediaProvider copies={of.page.imageProxies} refreshing={given.refreshing} onRefresh={given.onRefresh}>
        <PageBar fixed of={of} tools={tools} below={<>{below}{stale}</>} />
        <Suspense fallback={null}><PullRequestFilesView
          target={actions.target}
          headSha={of.page.headSha}
          remarks={remarks}
          renderThread={(thread) => <ThreadView key={thread.key} thread={thread} actions={{ now, selectedKey: null, onOpenFile }} />}
          now={now}
          place={linked?.view === 'files' ? linked : null}
          onPlaceTaken={() => setLinked(null)}
          onShowCommits={() => show('commits')}
        /></Suspense>
      </RemarkMediaProvider>
    )
  }
  const description = editing ? <DescriptionEditor editing={editing} /> : <Description of={page} onEdit={actions && (() => edit('body'))} />
  return (
    <>
      {compact && <PageBar of={of} tools={tools} below={below} />}
      <PageHeader of={of} tools={tools} now={now} title={editing ? <TitleInput editing={editing} /> : undefined} />
      <div className="pr-panel-column">
        {!compact && below}
        {stale}
        {of.kind === 'pull'
          ? actions && segment === 'commits'
            ? <PullRequestCommitsView target={actions.target} headSha={of.page.headSha} now={now} onOpen={(commit) => { setLinked({ view: 'files', commit }); show('files') }} />
            : <PullRequestPanelDetail detail={of.page} now={now} description={description} strip={<MergeStateStrip detail={of.page} actions={actions} />} onOpenFile={onOpenFile} refreshing={given.refreshing} onRefresh={given.onRefresh} />
          : <IssueBody issue={of.page} now={now} description={description} refreshing={given.refreshing} onRefresh={given.onRefresh} />}
      </div>
    </>
  )
}

const openLinkOutside = (link: RemarkLink) => openExternalUrl(link.url)

/** What the panel draws for a state: a message, or the pull request with its checks, reviews and comments. */
export function PullRequestPanelView({
  state,
  now = Date.now(),
  refreshing = false,
  onRefresh = () => undefined,
  onOpenFile = () => undefined,
  merge,
  actions = null,
  onClose = () => undefined,
  headerBelow,
  createAction,
  computerName = null,
  linked = null,
  issue = false,
  url = null,
  checkedAt = null,
  onOpenLink = openLinkOutside
}: PullRequestPanelViewProps) {
  const shown = state.kind === 'ready' ? state.detail : state.kind === 'issue' ? state.issue : null
  const shownUrl = shown?.url ?? null
  const memory = useMemo(() => (shownUrl ? panelMemory(shownUrl) : null), [shownUrl])
  const scroller = useRef<HTMLDivElement>(null)
  // Coming back to a pull request finds it where it was left; another one starts where that one was.
  useLayoutEffect(() => {
    if (memory && scroller.current) scroller.current.scrollTop = memory.scrollTop
  }, [memory])
  const openLink = useRef(onOpenLink)
  openLink.current = onOpenLink
  const repository = shown?.identity.nameWithOwner ?? ''
  const ref = (state.kind === 'ready' && state.detail.headSha) || 'HEAD'
  const links = useMemo((): RemarkLinks | null => (
    shownUrl ? { url: shownUrl, repository, ref, onOpen: (link) => openLink.current(link) } : null
  ), [shownUrl, repository, ref])
  const [compact, setCompact] = useState(false)
  const scrolled = (panel: HTMLElement) => {
    if (memory) memory.scrollTop = panel.scrollTop
    const top = panel.querySelector<HTMLElement>('.pr-head-top')
    setCompact(top !== null && panel.scrollTop > top.offsetTop + top.offsetHeight)
  }
  const age = checkedAt === null ? '' : relativeTime(new Date(checkedAt).toISOString(), now)
  const tools: Omit<HeaderTools, 'onEdit' | 'segments'> = {
    checked: age ? (age === 'now' ? 'checked just now' : `checked ${age} ago`) : null,
    refreshing,
    onRefresh,
    onBack: linked?.onBack ?? null,
    repo: linked?.repo ?? null,
    merge,
    actions,
    onClose,
    onOpenLink
  }
  const things = issue ? 'Issues' : 'Pull requests'
  return (
    <div
      ref={scroller}
      className="pr-panel"
      data-state={state.kind}
      onScroll={(event) => scrolled(event.currentTarget)}
    >
      {state.kind === 'ready' || state.kind === 'issue' ? (
        <PanelMemoryContext.Provider value={memory}>
          <RemarkLinksContext.Provider value={links}>
            <PanelPage
              key={shownUrl}
              of={state.kind === 'ready' ? { kind: 'pull', page: state.detail } : { kind: 'issue', page: state.issue }}
              tools={tools}
              now={now}
              compact={compact}
              below={headerBelow}
              staleError={state.staleError}
              onOpenFile={onOpenFile}
              scroller={scroller}
            />
          </RemarkLinksContext.Provider>
        </PanelMemoryContext.Provider>
      ) : state.kind === 'loading' ? (
        <div className="pr-panel-notice"><DelayedLoader label={issue ? 'Loading the issue' : 'Loading the pull request'} /></div>
      ) : state.kind === 'no-branch' ? (
        <EmptyState icon={GitBranch} title="No branch">Open a project on a Git branch to see its pull request.</EmptyState>
      ) : state.kind === 'none' ? (
        <EmptyState icon={GitPullRequest} title="No pull request yet" action={createAction}>
          {state.branch ? `${state.branch} has no pull request yet.` : 'This branch has no pull request yet.'}
        </EmptyState>
      ) : state.kind === 'no-remote' ? (
        <EmptyState icon={Cloud} title="No remote yet" action={<button type="button" className="pr-panel-action" onClick={onRefresh}>Try again</button>}>
          This project isn’t on GitHub yet. Add a remote and push a branch to open pull requests.
        </EmptyState>
      ) : state.kind === 'not-github' ? (
        <EmptyState icon={Cloud} title="Not on GitHub">This project’s remote isn’t a GitHub repository, so its pull requests aren’t shown here.</EmptyState>
      ) : state.kind === 'gh-missing' ? (
        <EmptyState icon={Terminal} title="GitHub CLI isn’t installed" action={<RetryActions url={url} onRetry={onRefresh} />}>
          {things} are read with GitHub CLI (gh). Install it, then try again.
        </EmptyState>
      ) : state.kind === 'signed-out' ? (
        <SignedOutNotice message={state.message} computerName={computerName} onRetry={onRefresh} url={url} what={things} />
      ) : state.kind === 'rate-limited' ? (
        <EmptyState icon={Clock} title="GitHub’s request limit is used up" details={state.message} action={<RetryActions url={url} onRetry={onRefresh} />}>
          {retryAfterLine(state.resetAt, now)}
        </EmptyState>
      ) : (
        <EmptyState icon={CircleAlert} title={issue ? 'Couldn’t read the issue' : 'Couldn’t read pull requests'} role="alert" details={state.message} action={<RetryActions url={url} onRetry={onRefresh} />}>
          It may be a network or GitHub problem.
        </EmptyState>
      )}
    </div>
  )
}

/** How long a merge or close notice stays. */
const NOTICE_MS = 15_000

/**
 * Create PR in the panel of a branch with none: the same form the side card opens, shown here. Dimmed with the reason
 * while the branch is not on the remote yet.
 */
function CreatePullRequestAction({ enabled, reason, onCreate, opening, path, branch }: {
  enabled: boolean
  reason: string | null
  onCreate: () => void
  opening: boolean
  path: string
  branch: string
}) {
  const anchorRef = useRef<HTMLButtonElement>(null)
  const form = useGitPullRequestStore((state) => (state.createFormHost === 'pull-request-panel' ? state.createForm : null))
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className="pr-panel-action pr-panel-create"
        title={reason ?? undefined}
        aria-disabled={!enabled || undefined}
        aria-label={reason ? `Create pull request: ${reason}` : 'Create pull request'}
        onClick={() => { if (enabled) onCreate() }}
      >
        <GitPullRequest size={13} strokeWidth={1.8} aria-hidden="true" />
        {opening ? 'Opening…' : 'Create PR'}
      </button>
      <PullRequestCreateForm scope={form && form.path === path && form.branch === branch ? form : null} anchorRef={anchorRef} />
    </>
  )
}

/** How often the ages in the panel move on, and running checks are looked at. */
const TICK_MS = 20_000

/** The time, moving on while the window is visible and at once when it shows again. */
function useVisibleNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const tick = () => { if (document.visibilityState === 'visible') setNow(Date.now()) }
    const timer = setInterval(tick, TICK_MS)
    document.addEventListener('visibilitychange', tick)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [])
  return now
}

/** Merge…: the primary action once the host would merge it; dimmed with the reason otherwise. */
function MergeButton({ row, running, onAsk }: { row: PullRequestFoundRow; running: GitAction | null; onAsk: () => void }) {
  const merge = row.merge
  if (!merge) return null
  const busy = running !== null
  return (
    <button
      type="button"
      className="side-card-git-pr-merge pr-panel-merge"
      data-ready={merge.enabled || undefined}
      title={busy ? GIT_BUSY_REASON : merge.reason ?? `Merge ${row.number} into ${row.base}`}
      aria-label={merge.reason ? `Merge pull request ${row.number}: ${merge.reason}` : `Merge pull request ${row.number}`}
      aria-disabled={!merge.enabled || busy || undefined}
      onClick={() => { if (merge.enabled && !busy) onAsk() }}
    >
      <GitMerge size={14} strokeWidth={1.8} aria-hidden="true" />
      <span>Merge…</span>
    </button>
  )
}

/** The pull request of the active thread, or a GitHub pull request or issue clicked from chat: reviews and comments grouped by file and line, read through the daemon. */
export function PullRequestPanel() {
  const threadId = useAppStore(shownServiceThread)
  const source = useActiveThreadPullRequest(threadId)
  const { path, branch, projectId, folderThreadId, lookup } = source
  const viewedCandidate = useAppStore((state) => state.viewedPullRequest)
  const { running, begin, end } = useGitActionRunner()
  // The open Merge or Close question, with the thread, folder and pull request it was asked about.
  const [asked, setAsked] = useState<{ action: 'merge' | 'close'; identity: string } | null>(null)
  const [actionError, setActionError] = useTransientError()
  const [notice, setNotice] = useTransientError(NOTICE_MS)
  const headerRef = useRef<HTMLDivElement>(null)
  const number = lookup?.state === 'found' ? lookup.pullRequest.number : null
  // Any state is read in full here; the side card reads only open ones. Same entry, same flight, when it is open.
  const entry = usePullRequestDetail(path, number, projectId, folderThreadId)
  const threadIdentity = entry?.detail?.identity ?? source.detail?.identity ?? null
  const matchesThreadPr = Boolean(
    viewedCandidate
    && !viewedCandidate.kind
    && threadIdentity
    && viewedCandidate.number === threadIdentity.number
    && viewedCandidate.host.toLowerCase() === threadIdentity.host.toLowerCase()
    && viewedCandidate.nameWithOwner.toLowerCase() === threadIdentity.nameWithOwner.toLowerCase()
  )
  // A thread linked to another repository's pull request shows that one while its own branch has none.
  const elsewhere = (lookup ? lookup.state !== 'found' : branch === null) ? source.elsewhere : null
  const viewedIdentity = matchesThreadPr ? null : viewedCandidate ?? elsewhere?.viewed ?? null
  const viewedEntry = useViewedPullRequestDetail(viewedIdentity)
  const issueEntry = useViewedIssue(viewedIdentity)
  const issue = viewedIdentity?.kind === 'issue'
  const [refreshing, setRefreshing] = useState(false)
  const read = viewedIdentity
    ? issue ? viewedIssuePanelState(viewedIdentity.number, issueEntry) : viewedPullRequestPanelState(viewedIdentity.number, viewedEntry)
    : pullRequestPanelState({ hasBranch: path !== null && branch !== null, branch, lookup, entry })
  const page = useWithPendingChanges<PullRequestDetail | IssueDetail>(read.kind === 'ready' ? read.detail : read.kind === 'issue' ? read.issue : null)
  const state = page && (read.kind === 'ready' || read.kind === 'issue') ? { ...read, [read.kind === 'ready' ? 'detail' : 'issue']: page } as PullRequestPanelState : read
  const shownEntry = viewedIdentity ? (issue ? issueEntry : viewedEntry) : entry
  const computerName = useProjectComputerName(projectId)
  // A read that ended after the last tick must not look like it is from the future.
  const now = Math.max(useVisibleNow(), shownEntry?.fetchedAt ?? 0)

  const readAgain = (force: boolean): Promise<unknown> => {
    if (viewedIdentity) return refreshViewedPullRequest(viewedIdentity, { force })
    if (!path || !branch) return Promise.resolve()
    const options = { force, projectId: projectId ?? undefined, threadId: folderThreadId ?? undefined }
    const reads = [refreshPullRequest(path, branch, options)]
    if (number !== null) reads.push(refreshPullRequestDetail(path, number, options))
    return Promise.all(reads)
  }
  const refresh = () => {
    if (refreshing) return
    setRefreshing(true)
    void readAgain(true).finally(() => setRefreshing(false))
  }
  // While checks run each tick asks again; a read younger than a minute answers it without asking the host.
  const checksRun = state.kind === 'ready' && state.detail.state === 'open' && state.detail.checkRuns.some((check) => check.state === 'pending')
  useEffect(() => {
    if (checksRun) void readAgain(false)
  }, [checksRun, now])

  const sameRepoAsThread = Boolean(
    !viewedIdentity
    || (threadIdentity
      && viewedIdentity.host.toLowerCase() === threadIdentity.host.toLowerCase()
      && viewedIdentity.nameWithOwner.toLowerCase() === threadIdentity.nameWithOwner.toLowerCase())
  )

  const openFile = (comment: PullRequestComment) => {
    if (!sameRepoAsThread) {
      if (comment.url) openExternalUrl(comment.url)
      return
    }
    const link = commentFileLink(comment)
    if (link) routeLink(link, { threadId: threadId ?? undefined })
  }

  // A pull request or issue opens here, a file of the checked out repository in Files, and any other page in the person's browser.
  const openLink = (link: RemarkLink) => {
    if (link.file && sameRepoAsThread) routeLink(formatMousseFileLink(link.file.path, link.file.line), { threadId: threadId ?? undefined })
    else if (parseGitHubPage(link.url)) routeLink(link.url, { threadId: threadId ?? undefined })
    else openExternalUrl(link.url)
  }

  // A change goes where the page was read: to the other computer, for one of its threads or projects.
  const target: PullRequestTarget | null = page && {
    ...page.identity,
    ...(issue ? { kind: 'issue' } : {}),
    ...(viewedIdentity
      ? viewedIdentity.threadId && !shownEntry?.readHere ? { threadId: viewedIdentity.threadId } : {}
      : folderThreadId ? isQualifiedId(folderThreadId) ? { threadId: folderThreadId } : {}
        : projectId && isQualifiedId(projectId) ? { projectId } : {})
  }
  const targetKey = target ? viewedPullRequestKey(target) : null
  // Why the last change was put back; it belongs to the page it was made on.
  const [refused, setRefused] = useState<{ key: string | null; reason: string } | null>(null)
  const actions: PageActions | null = target && {
    target,
    change: async (change, labels, onRefused) => {
      setRefused(null)
      try {
        await changePullRequest(target, change, labels)
        return null
      } catch (error) {
        const reason = gitErrorMessage(error)
        // The form that holds the text says it itself.
        if (change.type !== 'text' && !onRefused?.(reason)) setRefused({ key: targetKey, reason })
        return reason
      }
    }
  }

  // The same row, merge rules and expected head the side card uses, for the pull request the panel shows.
  // Merge belongs to the active thread's own pull request, never an external linked PR.
  const inWorktree = source.location.workspaceThreadId !== null
  const row = !viewedIdentity && state.kind === 'ready' && path
    ? pullRequestRows(lookup, source.git.status, state.detail, source.link, inWorktree).find((item) => item.value === state.detail.number) ?? null
    : viewedIdentity && state.kind === 'ready' && state.detail.state === 'open' ? elsewherePullRequestRow(state.detail) : null
  const changes = !viewedIdentity && path
    ? pullRequestActions({ path, branch, projectId, threadId: folderThreadId, begin, end, onNotice: setNotice })
    : null
  const closeViewed = async (): Promise<string | null> => {
    if (!actions || !begin('close')) return GIT_BUSY_REASON
    try {
      return await actions.change({ type: 'state', open: false })
    } finally {
      end()
    }
  }
  // A question belongs to what it was asked about: on another thread, folder, branch or pull request it is gone, never
  // shown for (or run on) the new one.
  const identity = viewedIdentity
    ? JSON.stringify([threadId, viewedPullRequestKey(viewedIdentity)])
    : pullRequestQuestionIdentity({ threadId, projectId, folderThreadId, path, branch, number })
  // It also ends if the pull request stops being shown, so it is never reopened on a newer head without asking.
  const askedStillShown = asked !== null && asked.identity === identity && row !== null
  const confirm = askedStillShown ? asked.action : null
  useEffect(() => {
    if (asked && !askedStillShown) setAsked(null)
  }, [asked, askedStillShown])
  const ask = (action: 'merge' | 'close') => setAsked({ action, identity })
  // Merge asked from the Automations inbox's run strip: the same question as the header's Merge…, once the row is ready.
  const mergeReady = Boolean(row?.merge?.enabled) && confirm === null
  useEffect(() => {
    if (mergeReady && takePanelMerge(threadId, number)) setAsked({ action: 'merge', identity })
  }, [mergeReady, threadId, number, identity])
  // Focus goes back to what opened the prompt: Merge…, or the menu Close was chosen from.
  const dismiss = (action: 'merge' | 'close') => {
    setAsked(null)
    const selector = action === 'merge' ? '.pr-panel-merge' : '.pr-panel-menu'
    requestAnimationFrame(() => headerRef.current?.querySelector<HTMLElement>(selector)?.focus())
  }

  const model = path && state.kind === 'none'
    ? gitActionRowModel({
      path,
      scope: gitScopeFor(source.location),
      projectId,
      ownThreadId: source.ownThreadId,
      status: source.git.status,
      commitCount: source.git.commits.length,
      pullRequest: lookup
    })
    : null
  const createPullRequest = async () => {
    if (!model?.createScope || !begin('pullRequest')) return
    setActionError(null)
    try {
      await createPullRequestForBranch(model.createScope, 'pull-request-panel')
    } catch (error) {
      setActionError(gitErrorMessage(error))
    } finally {
      end()
    }
  }
  const createLock = gitActionLock(running, 'pullRequest')

  // Nothing to go back to when what is viewed is what the panel shows for the thread anyway.
  const ownShown = !viewedCandidate || sameLinkedPullRequest(viewedCandidate, elsewhere?.viewed)
  const linked = viewedIdentity
    ? { repo: viewedIdentity.nameWithOwner, onBack: ownShown ? null : clearViewedPullRequest }
    : null

  // Known even when it can't be read: the one viewed, the one the branch has, or the one the thread is linked to.
  const knownUrl = viewedIdentity
    ? `https://${viewedIdentity.host}/${viewedIdentity.nameWithOwner}/${issue ? 'issues' : 'pull'}/${viewedIdentity.number}`
    : lookup?.state === 'found' ? lookup.pullRequest.url : source.link?.url ?? null

  return (
    <div ref={headerRef} className="pr-panel-host">
      <PullRequestPanelView
        state={state}
        now={now}
        issue={issue}
        url={knownUrl}
        checkedAt={shownEntry?.checkedAt ?? null}
        onOpenLink={openLink}
        refreshing={refreshing}
        onRefresh={() => { setRefused(null); refresh() }}
        onOpenFile={openFile}
        computerName={viewedIdentity ? null : computerName}
        linked={linked}
        merge={row?.merge && confirm === null ? <MergeButton row={row} running={running} onAsk={() => ask('merge')} /> : undefined}
        actions={actions}
        onClose={() => { if (row) ask('close') }}
        headerBelow={
          <>
            {row && confirm && (
              <div className="pr-panel-confirm">
                <PullRequestConfirm
                  key={`${confirm}\u0000${identity}`}
                  row={row}
                  action={confirm}
                  running={running}
                  onChange={changes?.change ?? closeViewed}
                  readMergeMethod={changes?.readMergeMethod}
                  onDone={() => setAsked(null)}
                  onDismiss={() => dismiss(confirm)}
                />
              </div>
            )}
            {notice && <p className="pr-panel-note" role="status">{notice}</p>}
            {refused && refused.key === targetKey && <p className="pr-panel-error" role="alert">{refused.reason}</p>}
          </>
        }
        createAction={model?.createRow && model.branch && path ? (
          <>
            <CreatePullRequestAction
              enabled={model.createRow.enabled && !createLock.disabled}
              reason={createLock.reason ?? model.createRow.hint}
              opening={running === 'pullRequest'}
              onCreate={() => void createPullRequest()}
              path={path}
              branch={model.branch}
            />
            {actionError && <p className="pr-panel-error" role="alert">{actionError}</p>}
          </>
        ) : undefined}
      />
    </div>
  )
}
