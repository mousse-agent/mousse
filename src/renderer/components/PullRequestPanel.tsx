import { Suspense, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { pullRequestIdentityKey, sameLinkedPullRequest, type PullRequestComment, type PullRequestDetail, type ViewedPullRequest } from '../../shared/pullRequests'
import type { IssueDetail } from '../../shared/issues'
import type { PullRequestTarget } from '../../shared/pullRequestChanges'
import { isQualifiedId, parseQualifiedId } from '../../shared/threadRef'
import { useActiveThreadPullRequest } from '../hooks/useActiveThreadPullRequest'
import { useProjectComputerName } from '../hooks/useProjectComputerName'
import { useTransientError } from '../hooks/useTransientError'
import { useVisibleNow } from '../hooks/useVisibleNow'
import { useComputersStore } from '../lib/computers'
import { GitCommitHorizontal, GitMerge, Link2, Unlink } from '../lib/icons'
import { lazyNamed } from '../lib/lazyComponent'
import { viewedPullRequestKey } from '../lib/openPullRequests'
import { levelThere } from '../lib/levelThere'
import { shownServiceThread } from '../lib/newChats'
import { useAppStore } from '../stores/appStore'
import {
  changePullRequest,
  changePullRequestTab,
  refreshPullRequest,
  refreshPullRequestDetail,
  refreshViewedPullRequest,
  usePullRequestDetail,
  useViewedIssue,
  useViewedPullRequestDetail,
  useWithPendingChanges
} from '../stores/pullRequestStore'
import { forgetTaken } from '../stores/pullRequestDrafts'
import { clearPullRequestPlace, usePullRequestFilesStore } from '../stores/pullRequestFilesStore'
import type { PullRequestPlace } from './pullRequestFiles/pullRequestPlace'
import { formatMousseFileLink } from '../../shared/chatReferences'
import { parseGitHubPage, routeLink } from '../utils/chatLinks'
import { useGitActionRunner } from './git/useGitActionRunner'
import type { RowMenuItem } from './integrations/RowMenu'
import { isWatchOnlyThread } from './NativeHelperNotice'
import { RemarkLinksContext, type RemarkLinks } from './PullRequestMarkdown'
import { RemarkMediaProvider } from './PullRequestMedia'
import { IssueBody } from './IssuePanel'
import { DescriptionEditor, TitleInput, useTextEditing, type TextDraft } from './PullRequestEdit'
import { MergeStateStrip, PageBar, PageHeader, type HeaderTools, type HostPage } from './PullRequestHeader'
import type { PageActions } from './PullRequestPickers'
import { ActivitySection } from './PullRequestActivity'
import { AskContext, usePageAsk, type AskTools } from './PullRequestAsk'
import { CommentDock, ReviewBar } from './PullRequestDock'
import { ChecksSection } from './PullRequestChecks'
import { FailedReadNotice } from './PullRequestNotices'
import { Description, savesTasks } from './PullRequestPanelParts'
import { WatchButton } from './PullRequestWatch'
import { RemarkToolsContext, SelectedThreadContext, usePageTools } from './PullRequestRemarks'
import type { SuggestionCheckout } from './applySuggestion'
import { JumpContext, PanelMemoryContext, panelMemory, useKept, useKeptRef } from './pullRequestPanelMemory'
import { remarkHash, takePanelMerge, tookPanelRemark, useAskedRemark } from './pullRequestPanelRequests'
import { PageSegments, type PageSegment } from './pullRequestFiles/PageSegments'
import { PeopleHostContext, rememberPhotos } from './peoplePhotos'
import { PullRequestCommitsView } from './pullRequestFiles/PullRequestCommitsView'
import { usePlacedLines } from './pullRequestFiles/placeLines'
import './pullRequestFiles/pullRequestFiles.css'
import { useShownHead } from './useShownHead'
import { PullRequestConfirm, pullRequestActions } from './sideCard/PullRequestConfirm'
import { pageThreads, remarkAt, sameAddress, threadHolds } from './pullRequestActivityLogic'
import {
  commentFileLink,
  openExternalUrl,
  pullRequestPanelState,
  pullRequestQuestionIdentity,
  relativeTime,
  viewedIssuePanelState,
  viewedPullRequestPanelState,
  type PullRequestPanelState,
  type RemarkLink
} from './pullRequestPanelLogic'
import {
  GIT_BUSY_REASON,
  elsewherePullRequestRow,
  gitErrorCode,
  gitErrorMessage,
  pullRequestRows,
  type GitAction,
  type PullRequestFoundRow
} from './sideCard/gitSectionLogic'
import './pullRequestPanel.css'
import './pullRequestActivity.css'
import { DelayedLoader } from './ui/DelayedLoader'

/** Its own chunk, with the diff viewer in it: a pull request opens without waiting for either. */
const PullRequestFilesView = lazyNamed(() => import('./pullRequestFiles/PullRequestFilesView'), 'PullRequestFilesView')
const PullRequestGuideView = lazyNamed(() => import('./pullRequestFiles/PullRequestGuideView'), 'PullRequestGuideView')

/** The overview of a pull request that was read. */
function PullRequestPanelDetail({ detail, actions, now, description, strip, refreshing, onRefresh }: {
  detail: PullRequestDetail
  actions: PageActions | null
  description: ReactNode
  strip: ReactNode
  now: number
  refreshing: boolean
  onRefresh: () => void
}) {
  return (
    <RemarkMediaProvider copies={detail.imageProxies} refreshing={refreshing} onRefresh={onRefresh}>
      {strip}
      {description}
      <ChecksSection detail={detail} actions={actions} />
      <ActivitySection
        page={detail}
        kind="pull"
        now={now}
        note={detail.lineCommentsError && (
          <p className="pr-panel-note pr-panel-retry" role="status" title={detail.lineCommentsError}>
            Couldn’t load the line comments.
            <button type="button" className="pr-panel-action" onClick={onRefresh} disabled={refreshing}>Retry</button>
          </p>
        )}
      />
    </RemarkMediaProvider>
  )
}

/** More was pushed while the page was open: what is shown stays until this is pressed. */
function NewCommits({ line, onShow }: { line: string; onShow: () => void }) {
  return (
    <div className="pr-head-strip" data-tone="new" role="status">
      <GitCommitHorizontal size={15} strokeWidth={1.8} aria-hidden="true" />
      <span className="pr-head-strip-text">{line}</span>
      <button type="button" className="pr-panel-action" onClick={onShow}>{line.startsWith('1 ') ? 'Show it' : 'Show them'}</button>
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
  /** The bell, for a pull request the thread can watch. */
  watch?: ReactNode
  /** Links the pull request to the thread, or takes the link away. */
  link?: RowMenuItem | null
  /** What an agent can be asked from the page. */
  ask?: AskTools | null
  /** Changes the pull request or issue; without it the page is only read. */
  actions?: PageActions | null
  /** Asks before the pull request is closed. */
  onClose?: () => void
  /** Under the header: the confirmation Merge… or Close opened, and what the last one did. */
  headerBelow?: ReactNode
  /** The computer that reads the pull request, when it is another of the user's computers. */
  computerName?: string | null
  /** The repository, for a page of another one than the thread's project. */
  repo?: string | null
  /** An issue is viewed, also while it loads or can't be read. */
  issue?: boolean
  /** The pull request's or issue's address when it is known, for Open on GitHub where it could not be read. */
  url?: string | null
  /** When what is shown was read (ms). */
  checkedAt?: number | null
  /** What a click on a link in a description or comment does. */
  onOpenLink?: (link: RemarkLink) => void
  /** Commits came in since the page was opened, and it still shows the ones from then. */
  newCommits?: { line: string; onShow: () => void } | null
  /** The checkout suggested changes can be written into, for the thread's own pull request. */
  checkout?: SuggestionCheckout | null
}

/**
 * A pull request or issue that was read: its head, the question or notice under it, and its text and conversation, or a
 * pull request's files, commits or guide. `frame` is the panel's scroller; the comment box stands under it.
 */
function PanelPage({ of, tools: given, now, compact, below, staleError, newCommits, frame, scroller, onScrolled, onJump }: {
  of: HostPage
  tools: Omit<HeaderTools, 'onEdit' | 'segments'>
  now: number
  /** The title scrolled away. */
  compact: boolean
  below: ReactNode
  staleError: string | null
  newCommits: { line: string; onShow: () => void } | null
  frame: (content: ReactNode) => ReactNode
  scroller: RefObject<HTMLDivElement | null>
  /** The scroller is at another place, also when no scroll said so. */
  onScrolled: (panel: HTMLElement) => void
  /** Goes to a remark of the page, or, with null, is done with the one that was gone to. */
  onJump: (remark: string | null) => void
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
    if (!scroller.current) return
    scroller.current.scrollTop = scrolls.current.get(segment) ?? 0
    onScrolled(scroller.current)
  }, [segment])
  const [selectedThread, selectThread] = useKept<string | null>('selected', null)
  const selected = useMemo(() => ({ key: selectedThread, select: selectThread }), [selectedThread])
  const edit = (focus: TextDraft['focus']) => {
    show('overview')
    if (draft) return
    setDraft({ title: page.title, body: page.body, from: { title: page.title, body: page.body }, focus: page.bodyTruncated ? 'title' : focus })
    scroller.current?.scrollTo({ top: 0 })
  }
  // Where a clicked link leads in this pull request.
  const place = usePullRequestFilesStore((state) => (of.kind === 'pull' ? state.places[pullRequestIdentityKey(page.identity)] ?? null : null))
  const [linked, setLinked] = useState<PullRequestPlace | null>(null)
  const go = (to: PullRequestPlace) => {
    setLinked(to)
    show(to.view)
  }
  useEffect(() => {
    if (!place) return
    clearPullRequestPlace(page.identity)
    go(place)
  }, [place])
  const files = useMemo(() => (of.kind === 'pull' ? pageThreads(of.page) : []), [page])
  // Comments that wait for a review follow their lines after a push, and ones that were sent are the page's own once it has them.
  const words = useContext(RemarkToolsContext)?.draft ?? null
  usePlacedLines(words, of.kind === 'pull' ? actions?.target ?? null : null, of.kind === 'pull' ? of.page.headSha : '')
  useLayoutEffect(() => { if (words) forgetTaken(words, page.comments) }, [words, page.comments])
  // A link to a comment stays in Files when that shows it; the Overview has every one.
  const jump = useContext(JumpContext)
  useEffect(() => {
    if (!jump || segment === 'overview') return
    if (segment === 'files' && files.some((file) => file.threads.some((thread) => threadHolds(thread, jump.id)))) go({ view: 'files', commit: null, comment: jump.id })
    else show('overview')
  }, [jump])
  const segments = of.kind === 'pull' && actions
    ? (
      <PageSegments
        value={segment}
        files={of.page.changedFiles}
        commits={of.page.commitCount}
        onSelect={(next) => { onJump(null); show(next) }}
      />
    )
    : undefined
  const tools: HeaderTools = { ...given, segments, onEdit: () => edit('title') }
  const notices = (
    <>
      {staleError && (
        <p className="pr-panel-error" role="alert" title={staleError}>
          Could not refresh: {staleError}
        </p>
      )}
      {newCommits && <NewCommits {...newCommits} />}
    </>
  )
  const { viewer, canWrite } = page.activity ?? { viewer: null, canWrite: false }
  const saveTasks = actions && (canWrite || viewer?.toLowerCase() === page.author.toLowerCase()) ? savesTasks(actions, (body) => ({ type: 'text', body })) : null
  const description = editing ? <DescriptionEditor editing={editing} /> : <Description of={page} onEdit={actions && (() => edit('body'))} saveTasks={saveTasks} />
  return (
    <SelectedThreadContext.Provider value={selected}>
      {frame(of.kind === 'pull' && actions && segment === 'files' ? (
        <RemarkMediaProvider copies={of.page.imageProxies} refreshing={given.refreshing} onRefresh={given.onRefresh}>
          <PageBar fixed of={of} tools={tools} below={<>{below}{notices}</>} />
          <Suspense fallback={null}>
            <PullRequestFilesView
              target={actions.target}
              headSha={of.page.headSha}
              remarks={files}
              now={now}
              place={linked?.view === 'files' ? linked : null}
              onPlaceTaken={() => setLinked(null)}
              onNotHere={onJump}
              onShowCommits={() => show('commits')}
              footer={<ReviewBar page={of.page} />}
            />
          </Suspense>
        </RemarkMediaProvider>
      ) : (
        <>
          {compact && <PageBar of={of} tools={tools} below={below} />}
          <PageHeader of={of} tools={tools} now={now} title={editing ? <TitleInput editing={editing} /> : undefined} />
          <div className="pr-panel-column">
            {!compact && below}
            {notices}
            {of.kind === 'pull'
              ? actions && segment === 'commits'
                ? <PullRequestCommitsView target={actions.target} headSha={of.page.headSha} now={now} onOpen={(commit) => go({ view: 'files', commit })} />
                : actions && segment === 'guide'
                  ? <Suspense fallback={null}><PullRequestGuideView target={actions.target} headSha={of.page.headSha} fileCount={of.page.changedFiles} onOpen={(path, line) => go({ view: 'files', commit: null, file: { path, line } })} /></Suspense>
                : <PullRequestPanelDetail detail={of.page} actions={actions} now={now} description={description} strip={<MergeStateStrip detail={of.page} actions={actions} />} refreshing={given.refreshing} onRefresh={given.onRefresh} />
              : <IssueBody issue={of.page} now={now} description={description} refreshing={given.refreshing} onRefresh={given.onRefresh} />}
          </div>
        </>
      ))}
      {segment === 'overview' && <CommentDock of={of} />}
    </SelectedThreadContext.Provider>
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
  watch,
  link = null,
  ask = null,
  actions = null,
  onClose = () => undefined,
  headerBelow,
  computerName = null,
  repo = null,
  issue = false,
  url = null,
  checkedAt = null,
  onOpenLink = openLinkOutside,
  newCommits = null,
  checkout = null
}: PullRequestPanelViewProps) {
  const shown = state.kind === 'ready' ? state.detail : state.kind === 'issue' ? state.issue : null
  const shownUrl = shown?.url ?? null
  useMemo(() => { if (shown) rememberPhotos(shown.identity.host, shown.activity?.photos) }, [shown?.activity?.photos])
  const memory = useMemo(() => (shownUrl ? panelMemory(shownUrl) : null), [shownUrl])
  const scroller = useRef<HTMLDivElement>(null)
  // Coming back to a pull request finds it where it was left; another one starts where that one was.
  useLayoutEffect(() => {
    if (memory && scroller.current) scroller.current.scrollTop = memory.scrollTop
  }, [memory])
  const pageTools = usePageTools(shown, actions, onOpenFile, checkout)
  // A link to a comment or review, from this page or from anywhere else, goes to it.
  const [jump, setJump] = useState<{ url: string | null; id: string } | null>(null)
  const asked = useAskedRemark(shown?.identity ?? null)
  useEffect(() => {
    const id = asked && shown ? remarkAt(shown, asked.hash) : null
    if (!asked || !id) return
    setJump({ url: shownUrl, id })
    tookPanelRemark(asked)
  }, [asked, shown])
  const openLink = useRef(onOpenLink)
  openLink.current = (link) => {
    const hash = remarkHash(link.url)
    const id = hash && shown && sameAddress(link.url, shown.url) ? remarkAt(shown, hash) : null
    if (id) setJump({ url: shownUrl, id })
    else onOpenLink(link)
  }
  const repository = shown?.identity.nameWithOwner ?? ''
  const ref = (state.kind === 'ready' && state.detail.headSha) || 'HEAD'
  const links = useMemo((): RemarkLinks | null => (
    shownUrl ? { url: shownUrl, repository, ref, onOpen: (link) => openLink.current(link) } : null
  ), [shownUrl, repository, ref])
  const [compact, setCompact] = useState(false)
  const scrolled = (panel: HTMLElement) => {
    if (memory) memory.scrollTop = panel.scrollTop
    // The bar takes over where the switch between the parts would leave, so there is one of it at any time.
    const parts = panel.querySelector<HTMLElement>('.pr-panel-header > .pr-segments')
    const top = panel.querySelector<HTMLElement>('.pr-head-top')
    setCompact(parts ? panel.scrollTop > parts.offsetTop - 8 : top !== null && panel.scrollTop > top.offsetTop + top.offsetHeight)
  }
  const age = checkedAt === null ? '' : relativeTime(new Date(checkedAt).toISOString(), now)
  const tools: Omit<HeaderTools, 'onEdit' | 'segments'> = {
    checked: age ? (age === 'now' ? 'checked just now' : `checked ${age} ago`) : null,
    refreshing,
    onRefresh,
    repo,
    merge,
    watch,
    link,
    actions,
    onClose,
    onOpenLink
  }
  const frame = (content: ReactNode) => (
    <div ref={scroller} className="pr-panel" data-state={state.kind} onScroll={(event) => scrolled(event.currentTarget)}>{content}</div>
  )
  if (state.kind === 'ready' || state.kind === 'issue') {
    const of: HostPage = state.kind === 'ready' ? { kind: 'pull', page: state.detail } : { kind: 'issue', page: state.issue }
    return (
      <PeopleHostContext.Provider value={of.page.identity.host}>
      <AskContext.Provider value={ask}>
      <RemarkToolsContext.Provider value={pageTools}>
        <PanelMemoryContext.Provider value={memory}>
          <RemarkLinksContext.Provider value={links}>
            <JumpContext.Provider value={jump && jump.url === shownUrl ? jump : null}>
              <PanelPage
                key={shownUrl}
                of={of}
                tools={tools}
                now={now}
                compact={compact}
                below={headerBelow}
                staleError={state.staleError}
                newCommits={newCommits}
                frame={frame}
                scroller={scroller}
                onScrolled={scrolled}
                onJump={(id) => setJump(id === null ? null : { url: shownUrl, id })}
              />
            </JumpContext.Provider>
          </RemarkLinksContext.Provider>
        </PanelMemoryContext.Provider>
      </RemarkToolsContext.Provider>
      </AskContext.Provider>
      </PeopleHostContext.Provider>
    )
  }
  return frame(state.kind === 'loading'
    ? <div className="pr-panel-notice"><DelayedLoader label={issue ? 'Loading the issue' : 'Loading the pull request'} /></div>
    : <FailedReadNotice failure={state} what={issue ? 'the issue' : 'the pull request'} url={url} computerName={computerName} now={now} onRetry={onRefresh} />)
}

/** How long a merge or close notice stays. */
const NOTICE_MS = 15_000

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

/** An open pull request or issue: reviews and comments grouped by file and line, read through the daemon. */
export function PullRequestPanel({ viewed }: { viewed: ViewedPullRequest }) {
  const threadId = useAppStore(shownServiceThread)
  const source = useActiveThreadPullRequest(threadId)
  const { path, branch, projectId, folderThreadId, lookup } = source
  const { running, begin, end } = useGitActionRunner()
  // The open Merge or Close question, with the thread, folder and pull request it was asked about.
  const [asked, setAsked] = useState<{ action: 'merge' | 'close'; identity: string } | null>(null)
  const [notice, setNotice] = useTransientError(NOTICE_MS)
  const headerRef = useRef<HTMLDivElement>(null)
  const number = lookup?.state === 'found' ? lookup.pullRequest.number : null
  // Any state is read in full here; the side card reads only open ones. Same entry, same flight, when it is open.
  const entry = usePullRequestDetail(path, number, projectId, folderThreadId)
  const threadIdentity = entry?.detail?.identity ?? source.detail?.identity ?? null
  // The one the thread is linked to, until it is known whether the thread's folder has it.
  const looking = path !== null || (source.location.loading && !source.location.provisioning)
  const undecided = looking && !threadIdentity && !source.elsewhere && !source.unread && sameLinkedPullRequest(viewed, source.link ?? undefined)
  // The thread's own pull request is read in the thread's folder, where it can be merged.
  const viewedIdentity = viewed.kind || !(undecided || sameLinkedPullRequest(viewed, threadIdentity ?? undefined)) ? viewed : null
  const viewedEntry = useViewedPullRequestDetail(viewedIdentity)
  const issueEntry = useViewedIssue(viewedIdentity)
  const issue = viewedIdentity?.kind === 'issue'
  const [refreshing, setRefreshing] = useState(false)
  const read = viewedIdentity
    ? issue ? viewedIssuePanelState(issueEntry) : viewedPullRequestPanelState(viewedEntry)
    : pullRequestPanelState(lookup, entry)
  const latest = useWithPendingChanges<PullRequestDetail | IssueDetail>(read.kind === 'ready' ? read.detail : read.kind === 'issue' ? read.issue : null)
  const title = latest?.title
  useEffect(() => { if (title) changePullRequestTab(viewed, { ...viewed, title }) }, [title])
  const { page, line: newCommits, showLatest, expectCommits } = useShownHead(latest)
  const state = page && (read.kind === 'ready' || read.kind === 'issue') ? { ...read, [read.kind === 'ready' ? 'detail' : 'issue']: page } as PullRequestPanelState : read
  const shownEntry = viewedIdentity ? (issue ? issueEntry : viewedEntry) : entry
  const computerName = useProjectComputerName(projectId)
  // A read that ended after the last tick must not look like it is from the future.
  const now = Math.max(useVisibleNow(), shownEntry?.fetchedAt ?? 0)

  const readAgain = (force: boolean): Promise<unknown> => {
    if (viewedIdentity) return refreshViewedPullRequest(viewedIdentity, { force })
    if (!path) return Promise.resolve()
    const options = { force, projectId: projectId ?? undefined, threadId: folderThreadId ?? undefined }
    const reads = branch ? [refreshPullRequest(path, branch, options)] : []
    if (number !== null) reads.push(refreshPullRequestDetail(path, number, options))
    return Promise.all(reads)
  }
  const refresh = () => {
    if (refreshing) return
    setRefreshing(true)
    void readAgain(true).finally(() => {
      setRefreshing(false)
      showLatest()
    })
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
      if (change.type === 'update-branch') expectCommits(true)
      try {
        await changePullRequest(target, change, labels)
        return null
      } catch (error) {
        if (change.type === 'update-branch') expectCommits(false)
        const reason = gitErrorMessage(error)
        // The form that holds the text says it itself.
        if (!onRefused?.(reason, gitErrorCode(error)) && change.type !== 'text') setRefused({ key: targetKey, reason })
        return reason
      }
    }
  }

  // Only the thread's own pull request is about the files in its folder. A computer that gives less than Full takes no change.
  const { ownThreadId } = source
  const mayWrite = useComputersStore(({ devices }) => {
    const node = ownThreadId ? parseQualifiedId(ownThreadId)?.node : undefined
    const there = node ? devices.find((device) => device.node === node)?.there : undefined
    return there === undefined || levelThere(there) === 'full'
  })
  const { status } = source.git
  const checkout = !viewedIdentity && ownThreadId && mayWrite && status?.isRepo && !status.missing && status.folder !== undefined
    ? { threadId: ownThreadId, folder: status.folder }
    : null

  // What this thread's agent can be asked about the page, and the thread's link to it and watch of it.
  const thread = useAppStore((app) => app.threads.find(({ id }) => id === threadId))
  const pageAsk = usePageAsk({ page, target, here: checkout !== null, projectId, composer: mayWrite && !(thread && isWatchOnlyThread(thread)) })
  const pull = state.kind === 'ready' ? state.detail : null
  const isLinked = pull !== null && sameLinkedPullRequest(pull.identity, source.link ?? undefined)
  const mayLink = pull !== null && ownThreadId !== null && mayWrite && (isLinked || !viewedIdentity || pageAsk.ofProject)
  const relink = (change: Promise<void>) => {
    setRefused(null)
    change.catch((error: unknown) => setRefused({ key: targetKey, reason: gitErrorMessage(error) }))
  }
  const link: RowMenuItem | null = !mayLink ? null : isLinked
    ? { label: 'Unlink from this thread', icon: Unlink, action: 'unlink', onSelect: () => {
        relink(window.mousse.pullRequests.unlink(ownThreadId))
      } }
    : { label: 'Link to this thread', icon: Link2, action: 'link', onSelect: () => relink(window.mousse.pullRequests.link(ownThreadId, pull.number)) }
  // The thread's watch saw a change: the open page has it too.
  const reread = useRef(readAgain)
  reread.current = readAgain
  useEffect(() => ownThreadId === null ? undefined : window.mousse.pullRequests.onUpdated((event) => {
    if (event.threadId === ownThreadId && event.changes.length > 0) void reread.current(true)
  }), [ownThreadId])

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
  // Each look at newer commits asks anew, about what is then shown.
  const [looks, setLooks] = useState(0)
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

  // Known even when it can't be read.
  const knownUrl = viewedIdentity
    ? `https://${viewedIdentity.host}/${viewedIdentity.nameWithOwner}/${issue ? 'issues' : 'pull'}/${viewedIdentity.number}`
    : lookup?.state === 'found' ? lookup.pullRequest.url : null

  return (
    <div ref={headerRef} className="pr-panel-host">
      <PullRequestPanelView
        state={state}
        now={now}
        issue={issue}
        url={knownUrl}
        checkedAt={shownEntry?.checkedAt ?? null}
        onOpenLink={openLink}
        newCommits={newCommits ? { line: newCommits, onShow: showLatest } : null}
        checkout={checkout}
        refreshing={refreshing}
        onRefresh={() => { setRefused(null); refresh() }}
        onOpenFile={openFile}
        computerName={viewedIdentity ? null : computerName}
        repo={viewedIdentity && !pageAsk.ofProject ? viewedIdentity.nameWithOwner : null}
        merge={row?.merge && confirm === null ? <MergeButton row={row} running={running} onAsk={() => ask('merge')} /> : undefined}
        watch={mayLink && pull.state === 'open' ? <WatchButton key={ownThreadId} threadId={ownThreadId} number={isLinked ? null : pull.number} /> : undefined}
        link={link}
        ask={pageAsk.tools}
        actions={actions}
        onClose={() => { if (row) ask('close') }}
        headerBelow={
          <>
            {row && confirm && (
              <div className="pr-panel-confirm">
                <PullRequestConfirm
                  key={`${confirm}\u0000${identity}\u0000${looks}`}
                  row={row}
                  action={confirm}
                  running={running}
                  onChange={changes?.change ?? closeViewed}
                  readMergeMethod={changes?.readMergeMethod}
                  onDone={() => setAsked(null)}
                  onDismiss={() => dismiss(confirm)}
                  onShowNewest={newCommits ? () => { showLatest(); setLooks(looks + 1) } : undefined}
                />
              </div>
            )}
            {pageAsk.below}
            {notice && <p className="pr-panel-note" role="status">{notice}</p>}
            {refused && refused.key === targetKey && <p className="pr-panel-error" role="alert">{refused.reason}</p>}
          </>
        }
      />
    </div>
  )
}
