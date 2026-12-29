import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { threadPullRequestsOf } from '../../../shared/pullRequests'
import type { ListedRow, RepositoryListKind } from '../../../shared/repositoryLists'
import { useActiveThreadPullRequest } from '../../hooks/useActiveThreadPullRequest'
import { useProjectComputerName } from '../../hooks/useProjectComputerName'
import { useVisibleNow } from '../../hooks/useVisibleNow'
import { ChevronDown, CircleAlert, CircleDot, Clock, GitPullRequest, Search, X } from '../../lib/icons'
import { shownServiceThread } from '../../lib/newChats'
import type { OpenPullRequest } from '../../lib/openPullRequests'
import { useAppStore } from '../../stores/appStore'
import { openThreadPullRequest, openViewedPullRequest } from '../../stores/pullRequestStore'
import { readMoreRows, refreshRepositoryList, repositoryListKey, useLatestRepositoryRead, useRepositoryList, type RepositoryListEntry, type RepositoryListScope } from '../../stores/repositoryListStore'
import { RefreshButton, pageState } from '../PullRequestHeader'
import { EmptyState, FailedReadNotice } from '../PullRequestNotices'
import { countText } from '../pullRequestHeaderLogic'
import { PanelMemoryContext, panelMemory, useKept } from '../pullRequestPanelMemory'
import { failedRead, retryAfterLine } from '../pullRequestPanelLogic'
import { Spinner } from '../ui/Spinner'
import { ListFilter } from './ListFilter'
import { ListRow, LoadingRows } from './ListRow'
import { NoPullRequestStrip } from './NoPullRequestStrip'
import { ago, filterText, foundGroup, linkedPage, listFilter, listGroups, numberedPage, rowPage, withKind, withoutFilter, type ListGroup, type ListView } from './repositoryListLogic'
import { useListView } from './useListView'
import '../pullRequestPanel.css'
import '../pullRequestFiles/pullRequestFiles.css'
import './repositoryLists.css'

const KINDS: ReadonlyArray<readonly [RepositoryListKind, string]> = [['pulls', 'Pull requests'], ['issues', 'Issues']]
const things = (kind: RepositoryListKind) => (kind === 'pulls' ? 'pull requests' as const : 'issues' as const)

/** Typing stops this long before GitHub is asked. */
const SEARCH_WAIT_MS = 350

const isTyping = (target: EventTarget | null): boolean => target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))

function Kinds({ kind, open, onSelect }: { kind: RepositoryListKind; open: Record<RepositoryListKind, number> | null; onSelect: (kind: RepositoryListKind) => void }) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    event.preventDefault()
    const next = kind === 'pulls' ? 'issues' : 'pulls'
    event.currentTarget.querySelector<HTMLButtonElement>(`[data-kind="${next}"]`)?.focus()
    onSelect(next)
  }
  return (
    <div className="pr-segments" role="tablist" aria-label="GitHub" onKeyDown={onKeyDown}>
      {KINDS.map(([id, label]) => (
        <button key={id} type="button" role="tab" className="pr-segment" data-kind={id} aria-selected={id === kind} tabIndex={id === kind ? 0 : -1} onClick={() => onSelect(id)}>
          {label}
          {open && <span className="pr-segment-count">{countText(open[id])}</span>}
        </button>
      ))}
    </div>
  )
}

/** Searches as one types. A link opens at once, and so does a number that is pasted; one that is typed opens with Enter. */
function SearchBox({ value, onSearch, pageOf, onOpen }: {
  value: string
  onSearch: (text: string) => void
  pageOf: { link: (text: string) => OpenPullRequest | null; number: (text: string) => OpenPullRequest | null }
  onOpen: (page: OpenPullRequest) => void
}) {
  const [typed, setTyped] = useState(value)
  useEffect(() => { setTyped(value) }, [value])
  useEffect(() => {
    if (typed.trim() === value.trim()) return
    const timer = setTimeout(() => onSearch(typed), SEARCH_WAIT_MS)
    return () => clearTimeout(timer)
  }, [typed, value])
  const open = (page: OpenPullRequest) => {
    setTyped(value)
    onOpen(page)
  }
  return (
    <label className="repo-search">
      <Search size={14} strokeWidth={1.8} aria-hidden="true" />
      <input
        type="text"
        value={typed}
        placeholder="Search, or paste a link"
        aria-label="Search, or paste a link"
        spellCheck={false}
        onChange={(event) => {
          const page = pageOf.link(event.target.value)
          if (page) open(page)
          else setTyped(event.target.value)
        }}
        onPaste={(event) => {
          const { value: before, selectionStart, selectionEnd } = event.currentTarget
          const text = event.clipboardData.getData('text')
          const page = pageOf.link(text) ?? ((selectionEnd ?? 0) - (selectionStart ?? 0) === before.length ? pageOf.number(text) : null)
          if (!page) return
          event.preventDefault()
          open(page)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            const page = pageOf.number(typed)
            if (page) open(page)
            else onSearch(typed)
          } else if (event.key === 'Escape' && typed) {
            event.stopPropagation()
            setTyped('')
            onSearch('')
          }
        }}
      />
      {typed && <button type="button" className="repo-search-clear" title="Clear the search" aria-label="Clear the search" onClick={(event) => { setTyped(''); onSearch(''); event.currentTarget.closest('label')?.querySelector('input')?.focus() }}><X size={13} strokeWidth={2} aria-hidden="true" /></button>}
    </label>
  )
}

function Group({ group, entry, scope, now, first, onOpen }: { group: ListGroup; entry: RepositoryListEntry; scope: RepositoryListScope; now: number; first: string | null; onOpen: (row: ListedRow) => void }) {
  const [open, setOpen] = useKept(`open:${group.key}`, !group.folds)
  const { more } = group
  const reading = entry.more !== null && entry.more.error === null
  const failed = entry.more?.error && group.more?.part === entry.more.part ? entry.more.error : null
  const unread = group.folds && group.rows.length === 0
  const toggle = () => {
    setOpen(!open)
    if (!open && unread) void readMoreRows(scope, 'recent')
  }
  const rows = useRef<HTMLUListElement>(null)
  const showMore = async () => {
    if (reading) return
    const { length } = group.rows
    await readMoreRows(scope, more?.part ?? 'recent')
    // After the last page the button is gone: whoever pressed it goes on at the first new row.
    requestAnimationFrame(() => { if (document.activeElement === document.body) rows.current?.querySelectorAll<HTMLElement>('.repo-row')[length]?.focus() })
  }
  const title = <>{group.title}{group.count && <span className="repo-group-count">{group.count}</span>}</>
  return (
    <section className="repo-group" aria-label={group.title}>
      <h3 className="repo-group-title">
        {group.folds
          ? <button type="button" className="repo-group-toggle" data-list-item aria-expanded={open} onClick={toggle}>{title}<ChevronDown className="pr-panel-toggle-chevron" size={14} strokeWidth={2} aria-hidden="true" /></button>
          : title}
      </h3>
      {open && (
        <>
          <ul ref={rows} className="repo-rows" aria-label={group.title}>
            {group.rows.map(({ row, wait }) => <ListRow key={row.url} row={row} wait={wait} now={now} reachable={row.url === first} onOpen={onOpen} />)}
          </ul>
          {unread && reading && <LoadingRows count={3} label={`Reading ${group.title}`} />}
          {(more || (unread && failed)) && !(unread && reading) && (
            <button type="button" className="repo-more" data-list-item aria-disabled={reading || undefined} onClick={() => void showMore()}>
              {reading && entry.more?.part === more?.part && <Spinner size={12} />}
              {failed ? `Couldn’t read more: ${failed} Try again` : `Show ${more?.count ?? 0} more`}
            </button>
          )}
        </>
      )}
    </section>
  )
}

/** What was read before stays when it can't be read again, with how old it is. */
function StaleList({ entry, now, onRetry }: { entry: RepositoryListEntry; now: number; onRetry: () => void }) {
  if (entry.error === null || entry.checkedAt === null) return null
  const limited = entry.errorReason === 'rate-limited'
  const Icon = limited ? Clock : CircleAlert
  return (
    <div className="pr-head-strip repo-strip" data-tone="blocked" role="status" title={entry.error}>
      <Icon size={15} strokeWidth={1.8} aria-hidden="true" />
      <span className="pr-head-strip-text">{limited ? `GitHub’s request limit is used up. ${retryAfterLine(entry.resetAt, now)}` : 'Couldn’t read GitHub.'} This list was read {ago(new Date(entry.checkedAt).toISOString(), now)}.</span>
      <button type="button" className="pr-panel-action" onClick={onRetry}>Try again</button>
    </div>
  )
}

/** The pull requests and issues of the project's repository. */
function ProjectLists({ source, projectId }: { source: ReturnType<typeof useActiveThreadPullRequest>; projectId: string }) {
  const profileId = useAppStore((state) => state.profileId)
  const [view, setView] = useListView(profileId, projectId)
  const { kind } = view
  const filter = listFilter(view)
  const scope: RepositoryListScope = { projectId, kind, filter }
  const key = repositoryListKey(scope)
  const entry = useRepositoryList(scope)
  const latest = useLatestRepositoryRead(projectId)
  const read = entry?.read ?? null
  const repository = latest?.repository ?? null
  const now = Math.max(useVisibleNow(), entry?.checkedAt ?? 0)
  const [refreshing, setRefreshing] = useState(false)
  const refresh = () => {
    setRefreshing(true)
    void refreshRepositoryList(scope, true).finally(() => setRefreshing(false))
  }

  const groups = useMemo(() => (read ? filter ? [foundGroup(read)] : listGroups(read, kind) : []), [read, key])
  const rows = useMemo(() => groups.flatMap((group) => group.rows.map(({ row }) => row)), [groups])
  const [reached, setReached] = useState<string | null>(null)
  const first = rows.some(({ url }) => url === reached) ? reached : rows[0]?.url ?? null
  const open = useCallback((row: ListedRow) => {
    const page = rowPage(row)
    if (page) openViewedPullRequest(page)
  }, [])

  // Each list is found again as it was left.
  const memory = panelMemory(`lists:${key}`)
  const scroller = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { if (scroller.current) scroller.current.scrollTop = memory.scrollTop }, [memory, read === null])

  const root = useRef<HTMLDivElement>(null)
  const search = () => root.current?.querySelector<HTMLInputElement>('.repo-search input')
  useEffect(() => {
    // Also from the panel's tabs, where a person is who just opened the lists.
    const panel = root.current?.closest<HTMLElement>('[data-mousse="panel"]') ?? root.current
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || isTyping(event.target)) return
      event.preventDefault()
      search()?.focus()
      search()?.select()
    }
    panel?.addEventListener('keydown', onKeyDown)
    return () => panel?.removeEventListener('keydown', onKeyDown)
  }, [])
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowDown: 1, ArrowUp: -1, Home: -Infinity, End: Infinity }[event.key]
    const fromSearch = event.target === search()
    if (step === undefined || event.ctrlKey || event.metaKey || event.altKey || (fromSearch ? event.key !== 'ArrowDown' : !(event.target as HTMLElement).closest('[data-list-item]'))) return
    const items = [...scroller.current?.querySelectorAll<HTMLElement>('[data-list-item]') ?? []]
    const at = items.indexOf((event.target as HTMLElement).closest<HTMLElement>('[data-list-item]')!) + step
    event.preventDefault()
    if (at < 0 && step === -1) return search()?.focus()
    items[Math.max(0, Math.min(at, items.length - 1))]?.focus()
  }

  const typedNumber = numberedPage(view.text, repository, rows)
  const filtered = filterText(view)
  let content: ReactNode
  if (read && groups.some((group) => group.rows.length > 0 || group.folds)) {
    content = groups.map((group) => <Group key={`${key}${group.key}`} group={group} entry={entry!} scope={scope} now={now} first={first} onOpen={open} />)
  } else if (read) {
    content = filter
      ? <EmptyState icon={Search} title="Nothing found" />
      : <EmptyState icon={kind === 'pulls' ? GitPullRequest : CircleDot} title={`No open ${things(kind)}`} />
  } else if (entry?.error) {
    content = <FailedReadNotice failure={failedRead({ ...entry, error: entry.error })} what={`the ${things(kind)}`} now={now} onRetry={refresh} />
  } else content = <LoadingRows count={8} label={`Reading the ${things(kind)}`} />

  return (
    <div ref={root} className="repo-lists" onKeyDown={move} onFocus={(event) => { const { url } = (event.target as HTMLElement).dataset; if (url) setReached(url) }}>
      <header className="repo-lists-head">
        <Kinds kind={kind} open={latest?.open ?? null} onSelect={(next) => setView(withKind(view, next))} />
        <SearchBox
          value={view.text}
          onSearch={(text) => setView({ ...view, text })}
          pageOf={{ link: (text) => linkedPage(text, repository), number: (text) => numberedPage(text, repository, rows) }}
          onOpen={openViewedPullRequest}
        />
        <span className="repo-lists-tools">
          <ListFilter view={view} repository={repository} onChange={setView} />
          <RefreshButton tools={{ checked: entry?.checkedAt ? `checked ${ago(new Date(entry.checkedAt).toISOString(), now)}` : null, refreshing, onRefresh: refresh }} />
        </span>
        {filtered && (
          <button type="button" className="repo-filter-chip" title="Clear the filter" onClick={() => { setView(withoutFilter(view)); root.current?.querySelector<HTMLElement>('.repo-filter-button')?.focus() }}>
            <span>{filtered}</span><X size={12} strokeWidth={2} aria-hidden="true" />
          </button>
        )}
      </header>
      <PanelMemoryContext.Provider value={memory}>
        <div ref={scroller} className="repo-lists-body pr-panel scrollbar-ultra-thin" onScroll={(event) => { memory.scrollTop = event.currentTarget.scrollTop }}>
          {!filter && kind === 'pulls' && <NoPullRequestStrip source={source} />}
          {read && entry && <StaleList entry={entry} now={now} onRetry={refresh} />}
          {typedNumber && (
            <button type="button" className="repo-more" data-list-item onClick={() => openViewedPullRequest(typedNumber)}>Open #{typedNumber.number}</button>
          )}
          {content}
        </div>
      </PanelMemoryContext.Provider>
    </div>
  )
}

/** A thread of another computer may only ask about what it links; its lists are read there. */
function LinkedOnly({ threadId, computerName }: { threadId: string | null; computerName: string }) {
  const thread = useAppStore((state) => state.threads.find(({ id }) => id === threadId))
  const linked = thread ? threadPullRequestsOf(thread) : []
  return (
    <div className="repo-lists">
      <div className="repo-lists-body pr-panel scrollbar-ultra-thin">
        {linked.length > 0 && (
          <section className="repo-group" aria-label="This thread">
            <h3 className="repo-group-title">This thread</h3>
            <ul className="repo-rows">
              {linked.map(({ number, title, url, nameWithOwner, state = 'open', isDraft = false }) => {
                const { label, tone, Icon } = pageState({ kind: 'pull', page: { state, isDraft } })
                return (
                  <li key={url} className="repo-row-item">
                    <button type="button" className="repo-row" title={title} onClick={() => openThreadPullRequest(url)}>
                      <span className="repo-row-icon pr-head-state" data-tone={tone}><Icon size={16} strokeWidth={1.8} role="img" aria-label={label} /></span>
                      <span className="repo-row-main">
                        <span className="repo-row-top"><span className="repo-row-title">{title ?? nameWithOwner}</span><span className="repo-row-number">#{number}</span></span>
                        <span className="repo-row-sub"><span className="repo-row-detail">{nameWithOwner}</span></span>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </section>
        )}
        <p className="repo-lists-elsewhere">The full lists are on {computerName}.</p>
      </div>
    </div>
  )
}

/** The GitHub tab with no page open: the pull requests and issues of the thread's project, each opened in a tab of its own. */
export function RepositoryLists() {
  const threadId = useAppStore(shownServiceThread)
  const source = useActiveThreadPullRequest(threadId)
  const computerName = useProjectComputerName(source.projectId)
  if (computerName !== null) return <LinkedOnly threadId={threadId} computerName={computerName} />
  if (!source.projectId) return <EmptyState icon={GitPullRequest} title="No repository">Open a project to see its pull requests and issues.</EmptyState>
  return <ProjectLists key={source.projectId} source={source} projectId={source.projectId} />
}
