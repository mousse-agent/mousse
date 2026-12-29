import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { PullRequestComment, PullRequestReview } from '../../shared/pullRequests'
import {
  Check, ChevronDown, ChevronRight, CircleCheck, CircleDot, GitCommitHorizontal, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, MessageSquare, Sliders, SortNewest,
  SortOldest, Tag, type IconComponent
} from '../lib/icons'
import { profilePreferenceKey } from '../lib/profilePreferences'
import { useAppStore } from '../stores/appStore'
import { openExternalUrl } from './PullRequestMarkdown'
import { labelStyle } from './PullRequestPickers'
import { LimitedList, Section } from './PullRequestPanelParts'
import { Age, RemarkView, ThreadView, useOpenFor, useRemarkTools } from './PullRequestRemarks'
import {
  DEFAULT_FILTER, activityEntries, filterActivity, foldActivity, holdsRemark, shownName, type ActivityFilter, type ActivityRow, type HostDetail
} from './pullRequestActivityLogic'
import { JumpContext, useKept } from './pullRequestPanelMemory'
import { CardPopover } from './sideCard/CardPopover'

/** How the list reads, for every page of this person. */
interface ActivityView {
  newest: boolean
  filter: ActivityFilter
}

const VIEW_NAME = 'pull-request-activity'

function savedView(profileId: string): ActivityView {
  try {
    const value = JSON.parse(localStorage.getItem(profilePreferenceKey(profileId, VIEW_NAME)) ?? '{}') as { newest?: unknown; filter?: Partial<Record<keyof ActivityFilter, unknown>> } | null
    const flag = (name: keyof ActivityFilter) => (typeof value?.filter?.[name] === 'boolean' ? value.filter[name] as boolean : DEFAULT_FILTER[name])
    return { newest: value?.newest === true, filter: { remarks: flag('remarks'), commits: flag('commits'), resolved: flag('resolved'), bots: flag('bots') } }
  } catch {
    return { newest: false, filter: DEFAULT_FILTER }
  }
}

function useActivityView(): [ActivityView, (next: Partial<ActivityView>) => void] {
  const profileId = useAppStore((state) => state.profileId)
  const [view, setView] = useState(() => savedView(profileId))
  return [view, (change) => {
    const next = { ...view, ...change }
    setView(next)
    try {
      localStorage.setItem(profilePreferenceKey(profileId, VIEW_NAME), JSON.stringify(next))
    } catch {
      // Storage unavailable: the choice holds while the page is open.
    }
  }]
}

function FilterMenu({ filter, bots, resolved, onChange }: { filter: ActivityFilter; bots: number; resolved: number; onChange: (filter: ActivityFilter) => void }) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const first = useRef<HTMLButtonElement>(null)
  const rows: Array<{ name: keyof ActivityFilter; label: string; note?: string }> = [
    { name: 'remarks', label: 'Comments and reviews' },
    { name: 'commits', label: 'Commits' },
    { name: 'resolved', label: 'Resolved threads', note: resolved > 0 ? `${resolved}, folded` : undefined },
    { name: 'bots', label: 'Bots', note: bots > 0 ? String(bots) : undefined }
  ]
  return (
    <>
      <button ref={anchor} type="button" className="pr-remark-tool" title="Choose what is shown" aria-label="Choose what is shown" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Sliders size={15} strokeWidth={1.8} aria-hidden="true" />
      </button>
      <CardPopover open={open} anchorRef={anchor} placement="below-end" label="Activity filter" className="pr-filter" initialFocusRef={first} onClose={() => setOpen(false)}>
        {rows.map(({ name, label, note }, index) => (
          <button key={name} ref={index === 0 ? first : undefined} type="button" role="checkbox" aria-checked={filter[name]} data-filter={name} className="row-menu-item has-icon" onClick={() => onChange({ ...filter, [name]: !filter[name] })}>
            <span className="pr-picker-tick" aria-hidden="true">{filter[name] && <Check size={14} strokeWidth={2} />}</span>
            {label}
            {note && <span className="pr-picker-note">{note}</span>}
          </button>
        ))}
      </CardPopover>
    </>
  )
}

// ---------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------

/** One line of what happened; with `children` it opens to them. */
function Row({ name, icon: Glyph, children, holds, body }: { name: string; icon: IconComponent; children: ReactNode; holds?: (id: string) => boolean; body?: () => ReactNode }) {
  const [open, setOpen] = useKept(`row:${name}`, false)
  useOpenFor((id) => holds?.(id) === true, () => setOpen(true))
  const line = <><Glyph size={15} strokeWidth={1.8} aria-hidden="true" /><span className="pr-row-text">{children}</span></>
  if (!body) return <div className="pr-row">{line}</div>
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <>
      <button type="button" className="pr-row pr-row-fold" aria-expanded={open} onClick={() => setOpen(!open)}>{line}<Chevron size={14} strokeWidth={2} aria-hidden="true" /></button>
      {open && body()}
    </>
  )
}

function Sha({ sha, url }: { sha: string; url: string }) {
  return <button type="button" className="pr-row-sha" title="Open the commit on GitHub" onClick={() => openExternalUrl(`${url}/commit/${sha}`)}><code>{sha.slice(0, 7)}</code></button>
}

const STATES: Record<string, { icon: IconComponent; words: string }> = {
  merged: { icon: GitMerge, words: 'merged this' },
  ready: { icon: GitPullRequest, words: 'marked this ready for review' },
  draft: { icon: GitPullRequestDraft, words: 'made this a draft' }
}

const REASONS = { not_planned: ' as not planned', duplicate: ' as a duplicate' } as const

const VERDICTS = {
  approved: { mark: 'approved', tone: 'passing', words: 'approved' },
  changes_requested: { mark: 'changes', tone: 'failing', words: 'asked for changes' },
  commented: { mark: null, tone: 'neutral', words: 'reviewed' },
  dismissed: { mark: null, tone: 'neutral', words: 'review dismissed' },
  pending: { mark: null, tone: 'neutral', words: 'not sent yet' }
} as const

function ReviewRow({ review, threads, now }: Extract<ActivityRow, { type: 'review' }> & { now: number }) {
  const { mark, tone, words } = VERDICTS[review.state]
  return (
    <>
      <RemarkView remark={review} now={now} mark={mark} verdict={<span className="pr-remark-verdict" data-tone={tone}>{words}</span>} />
      {threads.length > 0 && (
        <LimitedList
          name={`threads:${review.id}`}
          items={threads}
          initial={10}
          noun={{ one: 'thread', many: 'threads' }}
          className="pr-activity-threads"
          holds={(thread, id) => holdsRemark({ type: 'thread', key: '', at: '', thread }, id)}
          render={(thread) => <li key={thread.key}><ThreadView thread={thread} now={now} /></li>}
        />
      )}
    </>
  )
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`

function ActivityRowView({ row, now, repository, kind }: { row: ActivityRow; now: number; repository: string; kind: 'pull' | 'issue' }) {
  switch (row.type) {
    case 'comment':
      return <RemarkView remark={row.comment} now={now} />
    case 'review':
      return <ReviewRow {...row} now={now} />
    case 'thread':
      return <div className="pr-activity-thread"><ThreadView thread={row.thread} now={now} /></div>
    case 'comments':
      return (
        <Row
          name={row.key}
          icon={MessageSquare}
          holds={(id) => holdsRemark(row, id)}
          body={() => (
            <LimitedList<PullRequestComment>
              name={row.key}
              items={row.comments}
              newest
              noun={{ one: 'comment', many: 'comments' }}
              className="pr-activity-run"
              holds={(comment, id) => comment.id === id}
              render={(comment) => <li key={comment.id}><RemarkView remark={comment} now={now} /></li>}
            />
          )}
        >
          {row.people === 1 ? `${plural(row.comments.length, 'comment', 'comments')} from ${shownName(row.comments[0].author)}` : `${row.comments.length} comments from ${row.people} people`} <Age at={row.at} now={now} />
        </Row>
      )
    case 'commits': {
      const [first] = row.commits
      const who = row.actors.length === 1 ? shownName(row.actors[0]) || 'Someone' : `${row.actors.length} people`
      if (row.commits.length === 1) return <Row name={row.key} icon={GitCommitHorizontal}>{who} pushed <Sha sha={first.sha} url={repository} /> {first.title} <Age at={row.at} now={now} /></Row>
      return (
        <Row
          name={row.key}
          icon={GitCommitHorizontal}
          body={() => (
            <LimitedList
              name={row.key}
              items={row.commits}
              newest
              noun={{ one: 'commit', many: 'commits' }}
              className="pr-activity-commits"
              render={(commit) => <li key={commit.sha}><Sha sha={commit.sha} url={repository} /><span className="pr-activity-commit" title={commit.title}>{commit.title}</span><Age at={commit.at} now={now} /></li>}
            />
          )}
        >
          {who} pushed {row.commits.length} commits <Age at={row.at} now={now} />
        </Row>
      )
    }
    case 'labels': {
      const chips = (added: boolean) => row.events.filter((event) => event.added === added).map((event) => (
        <span key={event.id} className="pr-panel-label" style={labelStyle({ name: event.name, color: event.color, description: '' })}><span className="pr-label-dot" aria-hidden="true" /><span className="pr-label-name">{event.name}</span></span>
      ))
      const added = chips(true)
      const removed = chips(false)
      return (
        <Row name={row.key} icon={Tag}>
          {shownName(row.actor) || 'Someone'} {added.length > 0 && <>added {added}</>}{added.length > 0 && removed.length > 0 && ' and '}{removed.length > 0 && <>removed {removed}</>} <Age at={row.at} now={now} />
        </Row>
      )
    }
    case 'event': {
      const { event } = row
      const who = shownName(event.actor) || 'Someone'
      if (event.type === 'force-push') return <Row name={row.key} icon={GitCommitHorizontal}>{who} force-pushed <Sha sha={event.sha} url={repository} /> <Age at={row.at} now={now} /></Row>
      const { icon, words } = STATES[event.to] ?? (event.to === 'closed'
        ? { icon: kind === 'pull' ? GitPullRequestClosed : CircleCheck, words: `closed this${event.reason ? REASONS[event.reason] : ''}` }
        : { icon: kind === 'pull' ? GitPullRequest : CircleDot, words: 'opened this again' })
      return <Row name={row.key} icon={icon}>{who} {words} <Age at={row.at} now={now} /></Row>
    }
  }
}

/** Frames given to the page to open what holds a remark before it is scrolled to. */
const JUMP_FRAMES = 40
const FOUND_MS = 2_400

/** Everything that happened, oldest or newest first, with what the person left out counted. */
export function ActivitySection({ page, kind, now, note }: { page: HostDetail & { reviews?: PullRequestReview[]; commentsTruncated?: boolean }; kind: 'pull' | 'issue'; now: number; note?: ReactNode }) {
  const [{ newest, filter }, setView] = useActivityView()
  const { isBot } = useRemarkTools()
  const jump = useContext(JumpContext)
  const entries = useMemo(() => activityEntries(page), [page.comments, page.reviews, page.activity])
  const shown = useMemo(() => filterActivity(entries, filter, isBot, jump?.id ?? null), [entries, filter, isBot, jump])
  const rows = useMemo(() => {
    const folded = foldActivity(shown.entries)
    return newest ? folded.reverse() : folded
  }, [shown, newest])
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!jump) return
    let frames = 0
    let frame = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const look = () => {
      const found = box.current?.querySelector<HTMLElement>(`[data-remark-id="${CSS.escape(jump.id)}"]`)
      if (!found) {
        if (++frames < JUMP_FRAMES) frame = requestAnimationFrame(look)
        return
      }
      found.scrollIntoView({ block: 'center' })
      found.dataset.found = ''
      timer = setTimeout(() => { delete found.dataset.found }, FOUND_MS)
    }
    frame = requestAnimationFrame(look)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
    }
  }, [jump])

  const repository = `${new URL(page.url).origin}/${page.identity.nameWithOwner}`
  const Order = newest ? SortNewest : SortOldest
  return (
    <Section
      title="Activity"
      fold="activity"
      remarks
      count={shown.count}
      tools={entries.length > 0 && (
        <span className="pr-activity-tools">
          {shown.hidden > 0 && <span className="pr-panel-time">{shown.hidden} hidden</span>}
          <FilterMenu filter={filter} bots={shown.bots} resolved={shown.resolved} onChange={(next) => setView({ filter: next })} />
          <button type="button" className="pr-activity-order" title={newest ? 'Newest first. Show the oldest first' : 'Oldest first. Show the newest first'} onClick={() => setView({ newest: !newest })}>
            <Order size={15} strokeWidth={1.8} aria-hidden="true" />{newest ? 'Newest' : 'Oldest'}
          </button>
        </span>
      )}
    >
      <div ref={box}>
        {note}
        {(page.activity?.eventsTruncated || page.commentsTruncated) && <p className="pr-panel-note">Only the newest {page.commentsTruncated ? 'comments on lines' : 'pushes and changes'} are shown. Open this on GitHub for the rest.</p>}
        {rows.length === 0 && (
          <p className="pr-panel-empty">
            {shown.hidden === 0 ? 'Nothing here yet.' : <>Everything here is hidden. <button type="button" className="pr-panel-action" onClick={() => setView({ filter: { remarks: true, commits: true, resolved: true, bots: true } })}>Show it</button></>}
          </p>
        )}
        <LimitedList
          name="activity"
          items={rows}
          newest={!newest}
          noun={{ one: 'row', many: 'rows' }}
          className="pr-activity"
          label="Activity"
          holds={(row, id) => holdsRemark(row, id)}
          render={(row) => <li key={row.key} data-row={row.type}><ActivityRowView row={row} now={now} repository={repository} kind={kind} /></li>}
        />
      </div>
    </Section>
  )
}
