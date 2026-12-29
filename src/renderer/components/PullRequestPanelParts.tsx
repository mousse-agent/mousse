import { memo, useLayoutEffect, useMemo, useRef, type FocusEvent, type MouseEvent, type ReactNode } from 'react'
import type { PullRequestComment } from '../../shared/pullRequests'
import { ArrowLeft, ExternalLink, RefreshCw, type GitPullRequest } from '../lib/icons'
import { PullRequestMarkdown, openExternalUrl } from './PullRequestMarkdown'
import { useKept } from './pullRequestPanelMemory'
import { PANEL_LIMITS, commentText, relativeTime, showFirst, showLast } from './pullRequestPanelLogic'

/**
 * A list that draws some of its items and gives the rest on request, so a pull request with thousands of remarks stays
 * light. With `newest` it starts at the end: the last items show, in their order, and the button above adds earlier ones.
 */
export function LimitedList<T>({
  name,
  items,
  initial = PANEL_LIMITS.listed,
  newest = false,
  noun,
  className,
  label,
  render
}: {
  /** Unique in the panel; how many show is remembered under it. */
  name: string
  items: readonly T[]
  initial?: number
  newest?: boolean
  noun: { one: string; many: string }
  className: string
  label?: string
  render: (item: T, index: number) => ReactNode
}) {
  const [shown, setShown] = useKept<number>(`shown:${name}`, initial)
  const visible = newest ? showLast(items, shown) : showFirst(items, shown)
  const next = Math.min(PANEL_LIMITS.step, visible.hidden)
  const more = visible.hidden > 0 && (
    <button type="button" className="pr-panel-more" onClick={() => setShown(shown + PANEL_LIMITS.step)}>
      Show {next} {newest ? 'earlier' : 'more'} {next === 1 ? noun.one : noun.many}
      {visible.hidden > next && <span className="pr-panel-more-count">{visible.hidden} not shown</span>}
    </button>
  )
  return (
    <>
      {newest && more}
      <ul className={className} aria-label={label}>
        {visible.items.map((item, index) => render(item, index))}
      </ul>
      {!newest && more}
    </>
  )
}

/** The panel's heading, of a pull request and of an issue alike: number, title, Refresh and Open on GitHub, with `children` under them. */
export function PanelHeader({ page, icon: Glyph, checked, refreshing, onRefresh, onBack, actions, children }: {
  page: { number: number; title: string; url: string }
  icon: typeof GitPullRequest
  /** "checked 4m ago": how old what is shown is. */
  checked: string | null
  refreshing: boolean
  onRefresh: () => void
  /** Back to the thread's own pull request, for one opened from a link. */
  onBack: (() => void) | null
  /** Merge… and the overflow menu of an open pull request. */
  actions?: ReactNode
  children: ReactNode
}) {
  return (
    <header className="pr-panel-header">
      <div className="pr-panel-title-row">
        {onBack ? (
          <button
            type="button"
            className="pr-panel-icon-btn"
            onClick={onBack}
            title="Back to this thread’s pull request"
            aria-label="Back to this thread’s pull request"
          >
            <ArrowLeft size={14} strokeWidth={2} aria-hidden="true" />
          </button>
        ) : (
          <Glyph size={15} strokeWidth={1.8} aria-hidden="true" className="pr-panel-title-icon" />
        )}
        <span className="pr-panel-number">#{page.number}</span>
        <h2 className="pr-panel-title" title={page.title}>{page.title}</h2>
        {checked && <span className="pr-panel-time pr-panel-checked">{checked}</span>}
        <button
          type="button"
          className="pr-panel-icon-btn"
          onClick={onRefresh}
          disabled={refreshing}
          aria-busy={refreshing}
          title={refreshing ? 'Refreshing…' : checked ? `Refresh (${checked})` : 'Refresh'}
          aria-label={refreshing ? 'Refreshing' : 'Refresh'}
        >
          <RefreshCw size={14} strokeWidth={2} aria-hidden="true" {...(refreshing ? { className: 'pr-panel-spin' } : {})} />
        </button>
        <button
          type="button"
          className="pr-panel-icon-btn"
          onClick={() => openExternalUrl(page.url)}
          title="Open on GitHub"
          aria-label="Open on GitHub"
        >
          <ExternalLink size={14} strokeWidth={2} aria-hidden="true" />
        </button>
        {actions}
      </div>
      {children}
    </header>
  )
}

export function Section({ title, count, children }: { title: string; count?: string | number; children?: ReactNode }) {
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

export function ExternalButton({ url, label }: { url: string; label: string }) {
  return (
    <button type="button" className="pr-panel-link" title={label} aria-label={label} onClick={() => openExternalUrl(url)}>
      <ExternalLink size={12} strokeWidth={2} aria-hidden="true" />
    </button>
  )
}

/** The height a long remark is cut at (`.pr-panel-clip` in the stylesheet), and how much longer one may be and still show whole. */
const CLIP_HEIGHT = 240
const CLIP_SLACK = 60

/** A remark cut at `CLIP_HEIGHT` with a fade when it is longer, and a button for all of it. */
function Clipped({ name, children }: { name: string; children: ReactNode }) {
  // Whether it is long is remembered too, so the panel has the same height, and place, when it comes back.
  const [long, setLong] = useKept(`long:${name}`, false)
  const [full, setFull] = useKept(`full:${name}`, false)
  const box = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const clipped = long && !full

  useLayoutEffect(() => {
    const element = content.current
    if (!element) return
    const measure = () => setLong(element.offsetHeight > CLIP_HEIGHT + CLIP_SLACK)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    // An image that loads or a narrower panel can make it long later.
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  // A link reached by keyboard under the fade is shown.
  const showFocused = (event: FocusEvent<HTMLElement>) => {
    if (clipped && box.current && event.target.getBoundingClientRect().bottom > box.current.getBoundingClientRect().bottom) setFull(true)
  }
  // A part folded in it opens to its end, not under the fade.
  const showOpened = (event: MouseEvent<HTMLElement>) => {
    if (!full && (event.target as Element).closest('summary')) setFull(true)
  }
  const toggle = () => {
    setFull(!full)
    // Its start stays on screen when the end the button was at goes away.
    if (full) requestAnimationFrame(() => box.current?.scrollIntoView({ block: 'nearest' }))
  }
  return (
    <>
      <div ref={box} className="pr-panel-clip" data-clipped={clipped || undefined} onFocus={showFocused} onClick={showOpened}>
        <div ref={content}>{children}</div>
      </div>
      {long && (
        <button type="button" className="pr-panel-rest" aria-expanded={full} onClick={toggle}>
          {full ? 'Show less' : 'Show full comment'}
        </button>
      )}
    </>
  )
}

/** The description, whole; nothing for one with no words. */
export function Description({ of }: { of: { body: string; bodyTruncated?: boolean; url: string } }) {
  if (!commentText(of.body)) return null
  return (
    <Section title="Description">
      <Body text={of.body} truncated={of.bodyTruncated === true} url={of.url} />
    </Section>
  )
}

/** A remark's text: markdown without HTML comments. `clip` names a comment's, which is cut when it is long; a description shows whole. */
export function Body({ text, truncated, url, clip }: { text: string; truncated: boolean; url: string; clip?: string }) {
  const prepared = useMemo(() => commentText(text), [text])
  if (!prepared) return null
  const content = (
    <>
      <PullRequestMarkdown text={prepared} name={clip} />
      {truncated && (
        <button type="button" className="pr-panel-rest" onClick={() => openExternalUrl(url)}>
          … open the full text on the host
        </button>
      )}
    </>
  )
  return clip ? <Clipped name={clip}>{content}</Clipped> : content
}

export const CommentView = memo(function CommentView({ comment, now }: { comment: PullRequestComment; now: number }) {
  const age = relativeTime(comment.createdAt, now)
  return (
    <article className="pr-panel-comment" data-comment-id={comment.id}>
      <header className="pr-panel-comment-head">
        <span className="pr-panel-author">{comment.author}</span>
        {age && <span className="pr-panel-time" title={comment.createdAt}>{age}</span>}
        {comment.edited && <span className="pr-panel-time">edited</span>}
        <ExternalButton url={comment.url} label="Open this comment" />
      </header>
      <Body text={comment.body} truncated={comment.bodyTruncated} url={comment.url} clip={comment.id} />
    </article>
  )
})

/** The comments under the description, oldest first; a long conversation starts at its newest ones. */
export function Conversation({ comments, now }: { comments: readonly PullRequestComment[]; now: number }) {
  return (
    <Section title="Conversation" count={comments.length}>
      <LimitedList
        name="conversation"
        items={comments}
        newest
        noun={{ one: 'comment', many: 'comments' }}
        className="pr-panel-conversation"
        label="Conversation"
        render={(comment) => (
          <li key={comment.id}>
            <CommentView comment={comment} now={now} />
          </li>
        )}
      />
    </Section>
  )
}
