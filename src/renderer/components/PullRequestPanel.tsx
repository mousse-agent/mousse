import { takePanelMerge } from './pullRequestPanelRequests'
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { sameLinkedPullRequest, type PullRequestComment, type PullRequestDetail, type PullRequestReview } from '../../shared/pullRequests'
import { useActiveThreadPullRequest } from '../hooks/useActiveThreadPullRequest'
import { useProjectComputerName } from '../hooks/useProjectComputerName'
import { useTransientError } from '../hooks/useTransientError'
import { gitScopeFor } from '../lib/activeProject'
import { GITHUB_SIGN_IN_COMMAND } from '../lib/githubSignIn'
import { ArrowLeft, Check, ChevronDown, ChevronRight, CircleAlert, Cloud, Copy, ExternalLink, GitBranch, GitMerge, GitPullRequest, MessageSquare, RefreshCw, Terminal } from '../lib/icons'
import { shownServiceThread } from '../lib/newChats'
import { useAppStore } from '../stores/appStore'
import {
  clearViewedPullRequest,
  createPullRequestForBranch,
  refreshPullRequest,
  refreshPullRequestDetail,
  refreshViewedPullRequest,
  useGitPullRequestStore,
  usePullRequestDetail,
  useViewedPullRequestDetail
} from '../stores/pullRequestStore'
import { routeLink } from '../utils/chatLinks'
import { useGitActionRunner } from './git/useGitActionRunner'
import { RowMenu } from './integrations/RowMenu'
import { ImageProxyContext, PullRequestMarkdown, openExternalUrl } from './PullRequestMarkdown'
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
  prepareCommentBody,
  pullRequestBadge,
  pullRequestPanelState,
  pullRequestQuestionIdentity,
  relativeTime,
  reviewLabel,
  reviewTone,
  showFirst,
  summarizeReviewers,
  threadLineLabel,
  viewedPullRequestPanelState,
  type PullRequestFileGroup,
  type PullRequestLineThread,
  type PullRequestPanelState,
  type ReviewerSummary
} from './pullRequestPanelLogic'
import {
  GIT_BUSY_REASON,
  gitActionLock,
  gitActionRowModel,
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

export interface PanelActions {
  now: number
  /** Opens a line comment's file at its line; the thread it belongs to is marked. */
  onOpenFile: (comment: PullRequestComment, threadKey: string) => void
  selectedKey: string | null
}

/** A list that draws its first items and gives the rest on request, so a pull request with thousands of remarks stays light. */
function LimitedList<T>({
  items,
  initial = PANEL_LIMITS.listed,
  noun,
  className,
  label,
  render
}: {
  items: readonly T[]
  initial?: number
  noun: string
  className: string
  label?: string
  render: (item: T, index: number) => ReactNode
}) {
  const [shown, setShown] = useState<number>(initial)
  const visible = showFirst(items, shown)
  return (
    <>
      <ul className={className} aria-label={label}>
        {visible.items.map((item, index) => render(item, index))}
      </ul>
      {visible.hidden > 0 && (
        <button type="button" className="pr-panel-more" onClick={() => setShown(shown + PANEL_LIMITS.step)}>
          Show {Math.min(PANEL_LIMITS.step, visible.hidden)} more {noun}
          <span className="pr-panel-more-count">{visible.hidden} not shown</span>
        </button>
      )}
    </>
  )
}

function Section({ title, count, children }: { title: string; count?: string | number; children: ReactNode }) {
  return (
    <section className="pr-panel-section" aria-label={title}>
      <h3 className="pr-panel-section-title">
        {title}
        {count !== undefined && <span className="pr-panel-count">{count}</span>}
      </h3>
      {children}
    </section>
  )
}

function ExternalButton({ url, label, text }: { url: string; label: string; text?: string }) {
  return (
    <button type="button" className="pr-panel-link" title={label} aria-label={label} onClick={() => openExternalUrl(url)}>
      {text ?? <ExternalLink size={12} strokeWidth={2} aria-hidden="true" />}
    </button>
  )
}

/** A remark's text: markdown without HTML comments, with images as links, clipped at a few thousand characters. */
function Body({ text, truncated, url }: { text: string; truncated: boolean; url: string }) {
  const prepared = useMemo(() => prepareCommentBody(text), [text])
  if (!prepared.text) return null
  return (
    <>
      <PullRequestMarkdown text={prepared.text} />
      {(prepared.clipped || truncated) && (
        <button type="button" className="pr-panel-rest" onClick={() => openExternalUrl(url)}>
          … open the full text on the host
        </button>
      )}
    </>
  )
}

const CommentView = memo(function CommentView({ comment, now }: { comment: PullRequestComment; now: number }) {
  const age = relativeTime(comment.createdAt, now)
  return (
    <article className="pr-panel-comment" data-comment-id={comment.id}>
      <header className="pr-panel-comment-head">
        <span className="pr-panel-author">{comment.author}</span>
        {age && <span className="pr-panel-time" title={comment.createdAt}>{age}</span>}
        {comment.edited && <span className="pr-panel-time">edited</span>}
        <ExternalButton url={comment.url} label="Open this comment" />
      </header>
      <Body text={comment.body} truncated={comment.bodyTruncated} url={comment.url} />
    </article>
  )
})

function ThreadView({ thread, actions }: { thread: PullRequestLineThread; actions: PanelActions }) {
  const [shownReplies, setShownReplies] = useState<number>(PANEL_LIMITS.repliesPerThread)
  const replies = showFirst(thread.replies, shownReplies)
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
          {replies.items.map((reply) => (
            <CommentView key={reply.id} comment={reply} now={actions.now} />
          ))}
          {replies.hidden > 0 && (
            <button type="button" className="pr-panel-more" onClick={() => setShownReplies(shownReplies + PANEL_LIMITS.step)}>
              Show {Math.min(PANEL_LIMITS.step, replies.hidden)} more {replies.hidden === 1 ? 'reply' : 'replies'}
            </button>
          )}
        </div>
      )}
    </li>
  )
}

function FileGroupView({ group, initiallyOpen, actions }: { group: PullRequestFileGroup; initiallyOpen: boolean; actions: PanelActions }) {
  const [open, setOpen] = useState(initiallyOpen)
  const [shownThreads, setShownThreads] = useState<number>(PANEL_LIMITS.threadsPerFile)
  const threads = showFirst(group.threads, shownThreads)
  return (
    <li className="pr-panel-file" data-file-path={group.path}>
      <button type="button" className="pr-panel-file-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={13} strokeWidth={2} aria-hidden="true" /> : <ChevronRight size={13} strokeWidth={2} aria-hidden="true" />}
        <span className="pr-panel-file-path" title={group.path}>{group.path}</span>
        {group.outdatedCount > 0 && <span className="pr-panel-badge" data-tone="neutral">{group.outdatedCount} outdated</span>}
        <span className="pr-panel-count">{commentCountLabel(group.commentCount)}</span>
      </button>
      <Collapse open={open} itemCount={threads.items.length}>
        <ul className="pr-panel-threads ui-collapse-items" aria-label={`Comments on ${group.path}`}>
          {threads.items.map((thread) => (
            <ThreadView key={thread.key} thread={thread} actions={actions} />
          ))}
        </ul>
        {threads.hidden > 0 && (
          <button type="button" className="pr-panel-more" onClick={() => setShownThreads(shownThreads + PANEL_LIMITS.step)}>
            Show {Math.min(PANEL_LIMITS.step, threads.hidden)} more {threads.hidden === 1 ? 'thread' : 'threads'}
            <span className="pr-panel-more-count">{threads.hidden} not shown</span>
          </button>
        )}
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
      <Body text={review.body} truncated={review.bodyTruncated} url={review.url} />
    </li>
  )
}

function ReviewerView({ summary, now }: { summary: ReviewerSummary; now: number }) {
  const [shown, setShown] = useState<number>(PANEL_LIMITS.repliesPerThread)
  const reviews = showFirst(summary.reviews, shown)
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
      <ul className="pr-panel-reviews" aria-label={`Reviews by ${summary.author}`}>
        {reviews.items.map((review) => (
          <ReviewEntry key={review.id} review={review} now={now} />
        ))}
      </ul>
      {reviews.hidden > 0 && (
        <button type="button" className="pr-panel-more" onClick={() => setShown(shown + PANEL_LIMITS.step)}>
          Show {Math.min(PANEL_LIMITS.step, reviews.hidden)} more {reviews.hidden === 1 ? 'review' : 'reviews'}
        </button>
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
  const [open, setOpen] = useState(false)
  if (rows.length === 0) return null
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
          items={shown}
          noun="checks"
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

/** The panel's contents once a pull request has been read. Reviews and comments are drawn once asked for. */
export function PullRequestPanelDetail({ detail, actions, initiallyShowComments = false }: {
  detail: PullRequestDetail
  actions: PanelActions
  initiallyShowComments?: boolean
}) {
  const groups = useMemo(() => groupPullRequestComments(detail), [detail])
  const reviewers = useMemo(() => summarizeReviewers(detail.reviews, detail.comments), [detail.reviews, detail.comments])
  const description = useMemo(() => prepareCommentBody(detail.body), [detail.body])
  const [showComments, setShowComments] = useState(initiallyShowComments)
  const empty = reviewers.length === 0 && groups.conversation.length === 0 && groups.files.length === 0
  const remarks = detail.reviews.length + detail.comments.length
  return (
    <ImageProxyContext.Provider value={detail.imageProxies}>
    <div className="pr-panel-body">
      {description.text && (
        <Section title="Description">
          <Body text={detail.body} truncated={false} url={detail.url} />
        </Section>
      )}
      <ChecksSection detail={detail} />
      {empty ? (
        <p className="pr-panel-empty">No reviews or comments yet.</p>
      ) : !showComments ? (
        <button type="button" className="pr-panel-load" onClick={() => setShowComments(true)}>
          <MessageSquare size={13} strokeWidth={1.8} aria-hidden="true" />
          Load comments
          <span className="pr-panel-count">{remarks}</span>
        </button>
      ) : (
        <>
          {reviewers.length > 0 && (
            <Section title="Reviews" count={reviewers.length}>
              <LimitedList
                items={reviewers}
                noun="reviewers"
                className="pr-panel-reviewers"
                label="Reviews by reviewer"
                render={(summary) => <ReviewerView key={summary.author} summary={summary} now={actions.now} />}
              />
            </Section>
          )}
          {groups.conversation.length > 0 && (
            <Section title="Conversation" count={groups.conversation.length}>
              <LimitedList
                items={groups.conversation}
                noun="comments"
                className="pr-panel-conversation"
                label="Conversation"
                render={(comment) => (
                  <li key={comment.id}>
                    <CommentView comment={comment} now={actions.now} />
                  </li>
                )}
              />
            </Section>
          )}
          {groups.files.length > 0 && (
            <Section title="Files" count={`${groups.files.length} · ${commentCountLabel(groups.lineCommentCount, detail.commentsTruncated)}`}>
              {detail.commentsTruncated && (
                <p className="pr-panel-note">Only the newest line comments are shown. Open the pull request on GitHub for the rest.</p>
              )}
              <LimitedList
                items={groups.files}
                noun="files"
                className="pr-panel-files"
                label="Files with comments"
                render={(group, index) => (
                  <FileGroupView key={group.path} group={group} initiallyOpen={index < PANEL_LIMITS.openFiles} actions={actions} />
                )}
              />
            </Section>
          )}
        </>
      )}
    </div>
    </ImageProxyContext.Provider>
  )
}

function PanelHeader({
  detail,
  refreshing,
  onRefresh,
  actions,
  linked
}: {
  detail: PullRequestDetail
  refreshing: boolean
  onRefresh: () => void
  /** Merge… and the overflow menu of an open pull request. */
  actions?: ReactNode
  /** A pull request read by its repository: that repository, and the way back to the thread's own when it was opened from a link. */
  linked?: { repo: string; onBack: (() => void) | null } | null
}) {
  const badge = pullRequestBadge(detail)
  const decision = detail.state === 'open'
    ? detail.reviewDecision === 'approved' ? { label: 'Approved', tone: 'passing' }
      : detail.reviewDecision === 'changes_requested' ? { label: 'Changes requested', tone: 'failing' }
      : detail.reviewDecision === 'review_required' ? { label: 'Review required', tone: 'pending' }
      : null
    : null
  return (
    <header className="pr-panel-header">
      <div className="pr-panel-title-row">
        {linked?.onBack ? (
          <button
            type="button"
            className="pr-panel-icon-btn"
            onClick={linked.onBack}
            title="Back to this thread’s pull request"
            aria-label="Back to this thread’s pull request"
          >
            <ArrowLeft size={14} strokeWidth={2} aria-hidden="true" />
          </button>
        ) : (
          <GitPullRequest size={15} strokeWidth={1.8} aria-hidden="true" className="pr-panel-title-icon" />
        )}
        <span className="pr-panel-number">#{detail.number}</span>
        <h2 className="pr-panel-title" title={detail.title}>{detail.title}</h2>
        <button
          type="button"
          className="pr-panel-icon-btn"
          onClick={onRefresh}
          disabled={refreshing}
          aria-busy={refreshing}
          title={refreshing ? 'Refreshing…' : 'Refresh'}
          aria-label={refreshing ? 'Refreshing' : 'Refresh'}
        >
          <RefreshCw size={14} strokeWidth={2} aria-hidden="true" {...(refreshing ? { className: 'pr-panel-spin' } : {})} />
        </button>
        <button
          type="button"
          className="pr-panel-icon-btn"
          onClick={() => openExternalUrl(detail.url)}
          title="Open on GitHub"
          aria-label="Open on GitHub"
        >
          <ExternalLink size={14} strokeWidth={2} aria-hidden="true" />
        </button>
        {actions}
      </div>
      <div className="pr-panel-meta">
        <span className="pr-panel-badge" data-tone={badge.tone}>{badge.label}</span>
        {decision && <span className="pr-panel-badge" data-tone={decision.tone}>{decision.label}</span>}
        {linked && <span className="pr-panel-repo" title={linked.repo}>{linked.repo}</span>}
        <span className="pr-panel-branches" title={`${detail.headRefName} into ${detail.baseRefName}`}>
          {detail.headRefName} → {detail.baseRefName}
        </span>
        {detail.author && <span className="pr-panel-time">by {detail.author}</span>}
      </div>
    </header>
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

/** How long Copied (or the copy failure) stays. */
const COPIED_MS = 2_000

/**
 * GitHub CLI is not signed in: what to run and where, a copy of that command, Try again once it is done, and the
 * CLI's own words under Details. The command is fixed text; nothing from the failure is copied.
 */
export function SignedOutNotice({ message, computerName, onRetry }: { message: string; computerName: string | null; onRetry: () => void }) {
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
      <p className="pr-panel-empty-line">Pull requests are read with GitHub CLI.</p>
      <div className="pr-panel-signin-row">
        <code className="pr-panel-signin-command" title={where}>{GITHUB_SIGN_IN_COMMAND}</code>
        <button type="button" className="pr-panel-action" title={where} onClick={copyCommand}>
          {copy === 'copied' ? <Check size={13} strokeWidth={2} aria-hidden="true" /> : <Copy size={13} strokeWidth={2} aria-hidden="true" />}
          {copy === 'copied' ? 'Copied' : 'Copy command'}
        </button>
        <button type="button" className="pr-panel-action" onClick={onRetry} title="Read the pull request again">
          <RefreshCw size={13} strokeWidth={2} aria-hidden="true" />
          Try again
        </button>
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
  onOpenFile?: (comment: PullRequestComment, threadKey: string) => void
  /** The thread marked as selected when the panel opens. */
  initialSelectedKey?: string | null
  /** Merge… and Close pull request… for an open pull request, in the header. */
  headerActions?: ReactNode
  /** Under the header: the confirmation Merge… or Close opened, and what the last one did. */
  headerBelow?: ReactNode
  /** Create PR for a branch with none, when it could get one. */
  createAction?: ReactNode
  /** The computer that reads the pull request, when it is another of the user's computers. */
  computerName?: string | null
  /** A pull request read by its repository: that repository, and the way back to the thread's own when it was opened from a link. */
  linked?: { repo: string; onBack: (() => void) | null } | null
  /** Draws reviews and comments at once instead of behind Load comments. */
  initiallyShowComments?: boolean
}

/** What the panel draws for a state: a message, or the pull request with its checks, reviews and comments. */
export function PullRequestPanelView({
  state,
  now = Date.now(),
  refreshing = false,
  onRefresh = () => undefined,
  onOpenFile = () => undefined,
  initialSelectedKey = null,
  headerActions,
  headerBelow,
  createAction,
  computerName = null,
  linked = null,
  initiallyShowComments = false
}: PullRequestPanelViewProps) {
  const [selectedKey, setSelectedKey] = useState<string | null>(initialSelectedKey)
  const actions: PanelActions = {
    now,
    selectedKey,
    onOpenFile: (comment, key) => {
      setSelectedKey(key)
      onOpenFile(comment, key)
    }
  }
  return (
    <div className="pr-panel" data-state={state.kind}>
      {state.kind === 'ready' ? (
        <>
          <PanelHeader detail={state.detail} refreshing={refreshing} onRefresh={onRefresh} actions={headerActions} linked={linked} />
          {headerBelow}
          {state.staleError && (
            <p className="pr-panel-error" role="alert" title={state.staleError}>
              Could not refresh: {state.staleError}
            </p>
          )}
          <PullRequestPanelDetail
            key={state.detail.url}
            detail={state.detail}
            actions={actions}
            initiallyShowComments={initiallyShowComments || initialSelectedKey !== null}
          />
        </>
      ) : state.kind === 'loading' ? (
        <div className="pr-panel-notice"><DelayedLoader label="Loading the pull request" /></div>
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
        <EmptyState icon={Terminal} title="GitHub CLI isn’t installed" action={<button type="button" className="pr-panel-action" onClick={onRefresh}>Try again</button>}>
          Pull requests are read with GitHub CLI (gh). Install it, then try again.
        </EmptyState>
      ) : state.kind === 'signed-out' ? (
        <SignedOutNotice message={state.message} computerName={computerName} onRetry={onRefresh} />
      ) : (
        <EmptyState icon={CircleAlert} title="Couldn’t read pull requests" role="alert" details={state.message} action={<button type="button" className="pr-panel-action" onClick={onRefresh}>Try again</button>}>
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

/** Merge… (the primary action once the host would merge it; dimmed with the reason otherwise) and an overflow menu with Close pull request…. */
function HeaderActions({ row, running, onAsk }: { row: PullRequestFoundRow; running: GitAction | null; onAsk: (action: 'merge' | 'close') => void }) {
  const merge = row.merge
  if (!merge) return null
  const busy = running !== null
  return (
    <>
      <button
        type="button"
        className="side-card-git-pr-merge pr-panel-merge"
        data-ready={merge.enabled || undefined}
        title={busy ? GIT_BUSY_REASON : merge.reason ?? `Merge ${row.number} into ${row.base}`}
        aria-label={merge.reason ? `Merge pull request ${row.number}: ${merge.reason}` : `Merge pull request ${row.number}`}
        aria-disabled={!merge.enabled || busy || undefined}
        onClick={() => { if (merge.enabled && !busy) onAsk('merge') }}
      >
        <GitMerge size={13} strokeWidth={1.8} aria-hidden="true" />
        <span>Merge…</span>
      </button>
      <RowMenu
        label={`More actions for pull request ${row.number}`}
        buttonClassName="pr-panel-action pr-panel-menu"
        iconSize={13}
        disabled={busy}
        items={[{ label: 'Close pull request…', danger: true, onSelect: () => onAsk('close') }]}
      />
    </>
  )
}

/** The pull request of the active thread, or a GitHub pull request clicked from chat: reviews and comments grouped by file and line, read through the daemon. */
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
    && threadIdentity
    && viewedCandidate.number === threadIdentity.number
    && viewedCandidate.host.toLowerCase() === threadIdentity.host.toLowerCase()
    && viewedCandidate.nameWithOwner.toLowerCase() === threadIdentity.nameWithOwner.toLowerCase()
  )
  // A thread linked to another repository's pull request shows that one while its own branch has none.
  const elsewhere = (lookup ? lookup.state !== 'found' : branch === null) ? source.elsewhere : null
  const viewedIdentity = matchesThreadPr ? null : viewedCandidate ?? elsewhere?.viewed ?? null
  const viewedEntry = useViewedPullRequestDetail(viewedIdentity)
  const [refreshing, setRefreshing] = useState(false)
  const state = viewedIdentity
    ? viewedPullRequestPanelState(viewedIdentity.number, viewedEntry)
    : pullRequestPanelState({ hasBranch: path !== null && branch !== null, branch, lookup, entry })
  const computerName = useProjectComputerName(projectId)

  const refresh = () => {
    if (refreshing) return
    if (viewedIdentity) {
      setRefreshing(true)
      void refreshViewedPullRequest(viewedIdentity, { force: true }).finally(() => setRefreshing(false))
      return
    }
    if (!path || !branch) return
    setRefreshing(true)
    const options = { force: true, projectId: projectId ?? undefined, threadId: folderThreadId ?? undefined }
    const reads = [refreshPullRequest(path, branch, options)]
    if (number !== null) reads.push(refreshPullRequestDetail(path, number, options))
    void Promise.all(reads).finally(() => setRefreshing(false))
  }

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

  // The same row, merge rules and expected head the side card uses, for the pull request the panel shows.
  // Merge and close actions belong to the active thread's own pull request, never an external linked PR.
  const inWorktree = source.location.workspaceThreadId !== null
  const row = !viewedIdentity && state.kind === 'ready' && path
    ? pullRequestRows(lookup, source.git.status, state.detail, source.link, inWorktree).find((item) => item.value === state.detail.number) ?? null
    : null
  const changes = path
    ? pullRequestActions({ path, branch, projectId, threadId: folderThreadId, begin, end, onNotice: setNotice })
    : null
  // A question belongs to what it was asked about: on another thread, folder, branch or pull request it is gone, never
  // shown for (or run on) the new one.
  const identity = pullRequestQuestionIdentity({ threadId, projectId, folderThreadId, path, branch, number })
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

  return (
    <div ref={headerRef} className="pr-panel-host">
      <PullRequestPanelView
        state={state}
        refreshing={refreshing}
        onRefresh={refresh}
        onOpenFile={openFile}
        computerName={viewedIdentity ? null : computerName}
        linked={linked}
        headerActions={row?.merge && confirm === null ? <HeaderActions row={row} running={running} onAsk={ask} /> : undefined}
        headerBelow={
          <>
            {row && confirm && changes && (
              <div className="pr-panel-confirm">
                <PullRequestConfirm
                  key={`${confirm}\u0000${identity}`}
                  row={row}
                  action={confirm}
                  running={running}
                  onChange={changes.change}
                  readMergeMethod={changes.readMergeMethod}
                  onDone={() => setAsked(null)}
                  onDismiss={() => dismiss(confirm)}
                />
              </div>
            )}
            {notice && <p className="pr-panel-note" role="status">{notice}</p>}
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
