import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject, type SyntheticEvent } from 'react'
import { GitMerge, GitPullRequest, GitPullRequestClosed } from '../lib/icons'
import { asListed, pullRequestIdentityKey, type ThreadPullRequestSummary } from '../../shared/pullRequests'
import { FloatingPortal, useFloatingPosition } from '../lib/floatingLayer'
import { openThreadOnScreen } from '../lib/openThread'
import { isQualifiedId } from '../../shared/threadRef'
import { openViewedPullRequest, refreshViewedPullRequest, useGitPullRequestStore } from '../stores/pullRequestStore'
import { openExternalUrl } from './pullRequestPanelLogic'
import { threadAge } from './ThreadRowStatus'
import { pullRequestGroups, pullRequestIdentityOf, pullRequestStateCounts, pullRequestStateLabel, readsLive, type PullRequestLine } from './threadPullRequestLines'

const STATE_WORDS: Record<NonNullable<ThreadPullRequestSummary['state']>, string> = { open: 'open', merged: 'merged', closed: 'closed' }

/** One line of the count's tooltip: `#12 Title · merged`, the repository named when the thread's pull requests span several. */
function pullRequestLine(entry: ThreadPullRequestSummary, withRepository: boolean): string {
  const name = `${withRepository ? entry.nameWithOwner : ''}#${entry.number}`
  const state = entry.isDraft && entry.state === 'open' ? 'draft' : entry.state ? STATE_WORDS[entry.state] : undefined
  return [entry.title ? `${name} ${entry.title}` : name, state].filter(Boolean).join(' · ')
}

/** The count's tooltip: every pull request of the thread with its state as last read. */
export function pullRequestTooltip(pullRequests: readonly ThreadPullRequestSummary[]): string {
  const repositories = new Set(pullRequests.map((entry) => entry.nameWithOwner.toLowerCase()))
  return pullRequests.map((entry) => pullRequestLine(entry, repositories.size > 1)).join('\n')
}

/** How long the pointer rests on the count before its pop-up opens, and how long the pop-up stays once it leaves. */
const OPEN_DELAY_MS = 350
const CLOSE_DELAY_MS = 180

/**
 * A thread's pull requests as a small icon and number; resting the pointer on it opens a pop-up listing them (see
 * `ThreadPullRequestPopover`). The row's own hover card stays closed meanwhile (`data-hover-card-owner`). Nothing when it
 * has none.
 */
export function ThreadPullRequestCount({ threadId, pullRequests, className = '' }: { threadId: string; pullRequests: readonly ThreadPullRequestSummary[]; className?: string }) {
  const anchor = useRef<HTMLSpanElement>(null)
  const timer = useRef<number | undefined>(undefined)
  const [open, setOpen] = useState(false)
  const clear = () => window.clearTimeout(timer.current)
  const close = useCallback(() => { window.clearTimeout(timer.current); setOpen(false) }, [])
  const enter = (event: ReactPointerEvent) => {
    if (event.pointerType !== 'mouse') return
    clear()
    if (!open) timer.current = window.setTimeout(() => setOpen(true), OPEN_DELAY_MS)
  }
  const leave = () => { clear(); timer.current = window.setTimeout(() => setOpen(false), CLOSE_DELAY_MS) }
  useEffect(() => () => window.clearTimeout(timer.current), [])
  if (!pullRequests.length) return null
  const label = `${pullRequests.length} pull request${pullRequests.length === 1 ? '' : 's'}`
  // The one that may still need something: the newest open one, else the newest.
  const { state, isDraft } = [...pullRequests].reverse().find((entry) => entry.state === 'open') ?? pullRequests[pullRequests.length - 1]
  const shown = state === 'open' && isDraft ? 'draft' : state
  const Icon = STATE_ICONS[shown ?? 'open']
  return (
    <span
      ref={anchor}
      className={`threads-sidebar-pr-count ${className}`.trim()}
      role="img"
      aria-label={label}
      aria-description={pullRequestTooltip(pullRequests)}
      data-hover-card-owner=""
      data-open={open || undefined}
      onPointerEnter={enter}
      onPointerLeave={leave}
    >
      <Icon className="threads-sidebar-pr-icon" data-state={shown} size={11} strokeWidth={2} aria-hidden="true" />
      {pullRequests.length}
      {open && <ThreadPullRequestPopover threadId={threadId} pullRequests={pullRequests} anchorRef={anchor} onKeep={clear} onLeave={leave} onClose={close} />}
    </span>
  )
}

/** The most pull requests one hover reads from the host; the rest show what the thread saved. */
const MAX_LIVE_READS = 5

const STATE_ICONS = { open: GitPullRequest, draft: GitPullRequest, merged: GitMerge, closed: GitPullRequestClosed } as const

const stop = (event: SyntheticEvent) => event.stopPropagation()

/**
 * The pop-up of a thread's pull request count: newest first, grouped by repository when they span several. Each line has
 * the state icon, the title, and under it the number, state and, for an open one, its checks, review and age, read from
 * the host (the saved line shows until the read arrives). A line opens the pull request in the thread's Pull request tab,
 * and with Ctrl or Cmd in the person's browser. It sits in the row's React tree, so its events stop here and never reach the row (open, drag, its hover card).
 */
function ThreadPullRequestPopover({ threadId, pullRequests, anchorRef, onKeep, onLeave, onClose }: {
  threadId: string
  pullRequests: readonly ThreadPullRequestSummary[]
  anchorRef: RefObject<HTMLElement | null>
  onKeep: () => void
  onLeave: () => void
  onClose: () => void
}) {
  const content = useRef<HTMLDivElement>(null)
  const viewed = useGitPullRequestStore((state) => state.viewedDetails)
  // At most a few reads per hover, the newest first (a thread saves them oldest first); older ones show as saved.
  const identities = useMemo(() => {
    const live = new Set(pullRequests.filter(readsLive).slice(-MAX_LIVE_READS).map((entry) => entry.url))
    return new Map(pullRequests.map((entry) => [entry.url, live.has(entry.url) ? pullRequestIdentityOf(entry) : null]))
  }, [pullRequests])
  useEffect(() => {
    for (const identity of identities.values()) if (identity) void refreshViewedPullRequest(identity)
  }, [identities])
  const groups = pullRequestGroups(pullRequests, (entry) => {
    const identity = identities.get(entry.url)
    const read = identity && viewed[pullRequestIdentityKey(identity)]
    return read?.detail && asListed(read.detail, [entry], read.askedAt)
  })
  const lines = groups.flatMap((group) => group.lines)
  const openLine = (line: PullRequestLine, inBrowser: boolean) => {
    onClose()
    const entry = pullRequests.find((item) => item.url === line.url)
    const identity = entry ? pullRequestIdentityOf(entry) : null
    if (inBrowser || !identity) return openExternalUrl(line.url)
    // A thread of another computer: its pull request is read there first, with that computer's GitHub login.
    const viewed = isQualifiedId(threadId) ? { ...identity, threadId } : identity
    void openThreadOnScreen(threadId).then((shown) => { if (shown) openViewedPullRequest(viewed) }, () => undefined)
  }
  // What the host's read adds (checks, review, a longer title) changes the height: place it again then.
  const shape = lines.map((line) => [line.title, line.state, line.checks?.label, line.review?.label, line.changedAt].join('\u0000')).join('\u0001')
  const style = useFloatingPosition({ open: true, anchorRef, contentRef: content, placement: 'right-start', gap: 10, deps: [shape] })
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    // Only a scroll that moves the row (the sidebar's list), not one inside the pop-up.
    const scroll = (event: Event) => { if (event.target instanceof Node && !content.current?.contains(event.target)) onClose() }
    document.addEventListener('keydown', escape)
    window.addEventListener('scroll', scroll, true)
    window.addEventListener('blur', onClose)
    return () => { document.removeEventListener('keydown', escape); window.removeEventListener('scroll', scroll, true); window.removeEventListener('blur', onClose) }
  }, [onClose])
  const counts = pullRequestStateCounts(lines)
  return (
    <FloatingPortal>
      <div
        ref={content}
        className="threads-sidebar-pr-popover"
        role="dialog"
        aria-label={`${lines.length} pull request${lines.length === 1 ? '' : 's'}`}
        data-hover-card-owner=""
        style={style}
        onPointerEnter={onKeep}
        onPointerLeave={onLeave}
        onPointerOver={stop}
        onPointerDown={stop}
        onMouseDown={stop}
        onClick={stop}
        onDoubleClick={stop}
        onContextMenu={stop}
        onKeyDown={(event) => {
          // The row never sees a key pressed here, so Escape closes the pop-up here, not through the document.
          event.stopPropagation()
          if (event.key === 'Escape') onClose()
        }}
        onDragStart={stop}
      >
        <div className="threads-sidebar-pr-popover-head">
          <span className="threads-sidebar-pr-popover-title">{lines.length} pull request{lines.length === 1 ? '' : 's'}</span>
          {counts && <span className="threads-sidebar-pr-popover-counts">{counts}</span>}
        </div>
        <div className="threads-sidebar-pr-popover-list">
          {groups.map((group) => (
            <Fragment key={group.repository ?? ''}>
              {group.repository && <div className="threads-sidebar-pr-popover-repo">{group.repository}</div>}
              {group.lines.map((line) => <PullRequestPopoverLine key={line.key} line={line} onOpen={openLine} />)}
            </Fragment>
          ))}
        </div>
      </div>
    </FloatingPortal>
  )
}

function PullRequestPopoverLine({ line, onOpen }: { line: PullRequestLine; onOpen: (line: PullRequestLine, inBrowser: boolean) => void }) {
  const Icon = STATE_ICONS[line.state ?? 'open']
  const state = pullRequestStateLabel(line.state)
  const age = line.changedAt ? threadAge(line.changedAt) : ''
  return (
    <button
      type="button"
      className="threads-sidebar-pr-popover-line"
      onClick={(event) => onOpen(line, event.ctrlKey || event.metaKey)}
    >
      <Icon className="threads-sidebar-pr-popover-icon" data-state={line.state ?? undefined} size={14} strokeWidth={1.8} aria-hidden="true" />
      <span className="threads-sidebar-pr-popover-body">
        <span className="threads-sidebar-pr-popover-name">{line.title}</span>
        <span className="threads-sidebar-pr-popover-meta">
          <span>#{line.number}</span>
          {state && <span>{state}</span>}
          {line.checks && <span data-tone={line.checks.tone}>{line.checks.label}</span>}
          {line.review && <span data-tone={line.review.tone}>{line.review.label}</span>}
          {age && <span>{age}</span>}
        </span>
      </span>
    </button>
  )
}

/** The latest reply under a thread's title: one muted line that ends in an ellipsis. */
export function ThreadReplyPreview({ text, className = '' }: { text: string; className?: string }) {
  return <span className={`threads-sidebar-reply-preview ${className}`.trim()}>{text}</span>
}
