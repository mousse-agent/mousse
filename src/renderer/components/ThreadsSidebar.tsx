import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useOpenRowInPeek, useSectionFocus, useWorkingRoom, type SidebarSection } from './threadsSidebarSectionFocus'
import { createPortal, flushSync } from 'react-dom'

import { openProjectSettings } from '../lib/settingsNavigation'
import { expiresAtAfter } from '../../shared/threadExpiry'
import type { ComponentProps, CSSProperties, KeyboardEvent } from 'react'

import { AlertTriangle, Archive, ChevronRight, Folder, FolderOpen, GitFork, Layers, ListTree, Loader2, Lock, MessagesSquare, MessageSquareDashed, MessageSquarePlus, MoreHorizontal, Pause, Pin, Trash2 } from '../lib/icons'
import '../styles/private-threads.css'
import { useThreadsAwaitingApproval } from '../hooks/useThreadsAwaitingApproval'
import { useSidebarSearchMatches } from '../hooks/useThreadMessageMatches'
import { foldText } from '../commands/paletteRank'
import { openBotMessage } from '../lib/botMessageLink'
import { BotFace } from './bots/face/BotFace'

import type { Project, Thread, ThreadActivitySnapshot, ThreadActivityState } from '../../shared/types'
import { lastMessageFailure } from '../../shared/setupFailure'
import { isDefaultThreadName, isThreadStarted } from '../../shared/threadTitle'
import { arrangeThreadFeed, sortArchivedThreads, sortSidebarThreads, sortThreadFeed } from '../../shared/threadSidebarSort'
import { openSubagentParentRow, rollUpActivities, visibleThreads } from '../../shared/threadLineage'
import { needsMeLabel, threadAttention, threadStatus, worstOf, type ThreadAttention, type ThreadLinkStatus } from '../../shared/threadAttention'
import { needsMeThreads, standingActivity, useOpenQuestionThreads, useSupervisedWaits, useWithOpenSecrets } from '../lib/needsMe'
import { hasMoreBelow, revealDelta } from '../lib/sidebarScroll'
import { SIDEBAR_REVEAL_TIMEOUT_MS, useSidebarRevealStore } from '../lib/sidebarReveal'
import { useSidebarOpenStore } from '../lib/sidebarOpen'
import { useSidebarShowMoreStore } from '../lib/sidebarShowMore'
import { setReferenceDragData } from '../../shared/chatReferences'
import { useAppStore } from '../stores/appStore'
import type { SidebarTab } from '../stores/sidebarTabFollow'
import { useChatsStore } from '../stores/chatsStore'
import { archiveThread, setThreadArchived, createAndSelectNoProjectThread, createAndSelectProjectThread, hideThreads, listProjectAndStartThread, selectThread } from '../lib/threadActions'
import { useShownBotThread } from '../lib/botThread'
import { isLastUsedThread, useLastUsedThread } from '../lib/lastUsedThread'
import { draftedThreadIds, draftedThreadsKey, unsentChatTitle, withUnsentChats } from '../lib/sidebarDrafts'
import { withNewChatActivity } from '../lib/newChats'
import { discardNewChat } from '../lib/newChatSends'
import { runWithToast } from '../lib/actionToast'
import { regenerateThreadTitle, useTitleRegenerationStore } from '../lib/titleRegeneration'
import { showToast } from './ui/Toast'
import { copyThreadReference } from '../lib/threadReference'
import { PillTabs, type PillTab } from './ui/PillTabs'
import { ChatsSidebar } from './chats/ChatsSidebar'
import { ProfileSwitcher } from './profiles/ProfileSwitcher'
import { DeleteArchivedDialog } from './sidebar/DeleteArchivedDialog'
import { ArchivedList } from './sidebar/ArchivedList'
import { ThreadFilterBar, type BotOption, type ComputerOption, type ProjectOption } from './sidebar/ThreadFilterBar'
import { useThreadFilterStore } from '../stores/threadFilterStore'
import { useBotsStore } from '../stores/botsStore'
import { answeredBotIdHere, filterNarrows, lastUsedBy, LOCAL_COMPUTER_ID, queryWords, startedBotIdHere, threadInFilter, type ThreadFilter } from '../lib/threadFilter'
import type { ThreadHide } from '../../shared/threadHide'
import { deleteThreads, type DeleteRequest } from '../lib/archivedThreads'
import { forgetListedDeletes, markPendingDeletes, usePendingDeletes, withoutPendingDeletes } from '../lib/pendingDeletes'
import { threadsForList, useArchiveMotionRows, usePendingArchives, withPendingArchives } from '../lib/archiveMotion'
import { Collapse, COLLAPSE_LONG_LIST, motionAllowed } from './ui/Collapse'
import { scaleMotionMs, useMotionScale, VIEW_SWAP_IN_MS } from '../lib/motion'
import { useOffscreenPause } from '../lib/offscreenMotion'

import {
  ThreadsContextMenu,

  type ProjectOpener,

  type ThreadsContextMenuTarget,
  ThreadsTabMenu,
  UnsentChatMenu
} from './ThreadsContextMenu'
import { openLabel, splitEditors } from './sideCard/openInEditor'
import { loadEditors, useEditorsStore } from '../stores/editorsStore'

import { StartFromPullRequestDialog } from './StartFromPullRequestDialog'
import { AlsoOnBadge, ThreadComputerBadge } from './ComputerBadge'
import { ThreadAnsweredAsTag, ThreadBranchLine, ThreadHoverCard, ThreadModelIcon, type ThreadLineShows } from './ThreadRowDetails'
import { hasTooltipTarget } from './AppTooltip'
import { UNKNOWN_COMPUTER_NAME, offlineLabel, threadComputerState, useComputers, useOfflineComputerName } from '../lib/computers'
import { cannotRunOn, cannotStartIn } from '../lib/cannotRun'
import { groupUnavailable } from '../lib/projectPlace'
import { groupComputers, groupFolderMissing, groupOnSeveralComputers, groupProjects, newThreadCheckout, type ProjectGroup } from '../lib/projectGroups'
import { projectHueColor, projectHues } from '../lib/projectHues'
import { ProjectIcon } from './ProjectIcon'
import { placeProjects } from '../lib/projectPlaces'
import { projectTooltip, thisHomeFolder } from '../lib/projectTooltip'
import { useProjectSort } from '../lib/useProjectSort'
import { useThreadProjectColors } from '../lib/threadProjectColorsSetting'
import { threadPullRequestsOf, type ThreadPullRequestSummary } from '../../shared/pullRequests'
import { ThreadReplyPreview } from './ThreadRowExtras'
import { ThreadSpeechIndicator, ThreadSpeechMark, useSpeakingThreadId } from '../readAloud/ThreadSpeechIndicator'

import { ProjectRunsDot } from './automations/inbox/ProjectRunsDot'
import { countRender } from '../chat/components/agent-elements/render-counts'
import { plainThreads, sameListedActivity, ThreadCardStatus, ThreadExpiryIcon, ThreadHiddenLabel, ThreadMutedIcon, ThreadRowStatusIcon } from './ThreadRowStatus'
import '../styles/threads-sidebar.css'
import '../styles/sidebar-view-motion.css'



interface RenamingTarget {

  type: 'thread' | 'project'

  id: string

  name: string

  /** Started from the row's copy in the "Needs me" group: that copy shows the input, not the one in the list. */
  inNeedsMe?: boolean

  /** The row or button to give focus back to when the rename ends from the keyboard. */
  returnFocus?: HTMLElement | null

}

interface DraggedSidebarItem {
  type: 'thread' | 'project'
  id: string
  projectId?: string
  /** A row drops only among rows of the same kind: pinned ones always list first. */
  pinned?: boolean
  /** A row of the Threads tab, which can go anywhere in that tab's one list, across projects. */
  feed?: boolean
}

/**
 * The threads of each Projects tree group, in list order, from one pass over the list: a group with none has no entry.
 * Reading one group's threads is then a lookup, not a pass over every thread for each project.
 */
export function threadsByListGroup<T extends Pick<Thread, 'projectId'>>(threads: readonly T[], groupOfThread: (projectId: string | undefined) => string): Map<string, T[]> {
  const byGroup = new Map<string, T[]>()
  for (const thread of threads) {
    const groupId = groupOfThread(thread.projectId)
    const held = byGroup.get(groupId)
    if (held) held.push(thread)
    else byGroup.set(groupId, [thread])
  }
  return byGroup
}

const NO_GROUP_THREADS: never[] = []

function reorderProjectOf(thread: Pick<Thread, 'projectId'>, group: ProjectGroup | undefined): string | undefined {
  // The daemon stores order separately inside each local checkout. A cross-device group still interleaves
  // remote rows with its local rows when it has only one local checkout.
  return group && group.members.filter((member) => !member.node).length <= 1 ? group.id : thread.projectId
}

const PROJECT_THREAD_PREVIEW_LIMIT = 5
/** How long rows take to fold away on Show less (threads-sidebar.css, `.threads-sidebar-thread-list`). */
const SHOW_LESS_MOTION_MS = 350
const FEED_LIST_CLASS = 'threads-sidebar-tree threads-sidebar-thread-feed threads-sidebar-feed-list'
/** Lists that draw only the cards in view (`ArchivedList`): the Threads tab's and Archived. */
const WINDOWED_LIST_CLASSES = ['threads-sidebar-feed-list', 'threads-sidebar-archived-list']
/** How long the pointer rests on a thread before its card opens. */
const HOVER_CARD_DELAY_MS = 500
// "No project", the last group of the Projects tree, opens, closes and clips like a project under this id,
// which is no project's.
const OTHER_THREADS_ID = ':other'
const PROJECT_ATTENTION_TITLE: Record<Exclude<ThreadAttention, 'quiet' | 'needs-me'>, string> = {
  working: 'Working',
  paused: 'Paused',
  done: 'Done'
}
// One Threads tab shows the thread list by project (the Projects tree) or as one list of cards; the swap button beside
// the filter switches between the two (`threadsSidebarView` keeps which).
const SIDEBAR_TABS = [
  { id: 'threads', label: 'Threads', icon: ListTree },
  { id: 'chats', label: 'Chats', icon: MessagesSquare }
] as const satisfies readonly PillTab<string>[]
type SidebarView = SidebarTab
type SidebarTabId = (typeof SIDEBAR_TABS)[number]['id']

/** Shift+F10 or the context-menu key: open a row's menu from the keyboard. */
const isMenuKey = (event: KeyboardEvent) => event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)

/**
 * On hover, a title cut off by an ellipsis gets the full text as its tooltip; one that fits gets none. Only for a row
 * without a hover card (an unsent chat, a row the service has not made yet): the card already shows the whole title,
 * and a tooltip on top of it would cover the rows below.
 */
const tooltipIfTruncated = (fullTitle: string) => (event: React.MouseEvent<HTMLElement>) => {
  const element = event.currentTarget
  if (element.scrollWidth > element.clientWidth) element.title = fullTitle
  else element.removeAttribute('title')
}

/**
 * A row's title: it ends in an ellipsis where it does not fit and stays still on hover, the full text in its tooltip
 * unless the row's hover card shows it (`hoverCard`). Shimmers while the first generated title or a regenerated title
 * is pending.
 */
function ThreadTitle({ name, fullTitle, titlePending, hoverCard = false, onDoubleClick }: { name: string; fullTitle?: string; titlePending?: boolean; hoverCard?: boolean; onDoubleClick?: (event: React.MouseEvent<HTMLElement>) => void }) {
  const shimmerAnimations = useAppStore((s) => s.shimmerAnimations)
  const shimmer = Boolean(titlePending) && shimmerAnimations
  const pause = useOffscreenPause<HTMLSpanElement>(shimmer)
  const className = titlePending
    ? shimmer
      ? 'threads-sidebar-thread-name provisional an-text-shimmer an-text-shimmer--active'
      : 'threads-sidebar-thread-name provisional'
    : 'threads-sidebar-thread-name'
  return (
    <span ref={pause} className={className} onMouseEnter={hoverCard ? undefined : tooltipIfTruncated(fullTitle ?? name)} onDoubleClick={onDoubleClick}>
      {name}
    </span>
  )
}

function TitleRegenerationStatus() {
  return <span className="sr-only" role="status" aria-label="Regenerating title">Regenerating title</span>
}



/** An unsent new chat's title, its draft as typed. It reads the draft itself, so typing redraws only the title. */
function UnsentChatTitle({ threadId }: { threadId: string }) {
  const title = useAppStore((s) => unsentChatTitle(s.composerDrafts[threadId]))
  return <ThreadTitle name={title} />
}

/** The same title as a card's text. */
function UnsentChatText({ threadId }: { threadId: string }) {
  return <>{useAppStore((s) => unsentChatTitle(s.composerDrafts[threadId]))}</>
}

interface SidebarRenameInputProps {

  initialName: string

  className?: string

  onSubmit: (name: string) => void

  onCancel: () => void

}



function SidebarRenameInput({

  initialName,

  className = '',

  onSubmit,

  onCancel

}: SidebarRenameInputProps) {

  const [value, setValue] = useState(initialName)

  const inputRef = useRef<HTMLInputElement>(null)

  // Enter ends the rename, and the blur that can follow must not send it twice.
  const done = useRef(false)



  useEffect(() => {

    inputRef.current?.focus()

    inputRef.current?.select()

  }, [])



  const submit = () => {

    if (done.current) return
    done.current = true

    const trimmed = value.trim()

    if (trimmed) {

      onSubmit(trimmed)

    } else {

      onCancel()

    }

  }



  return (

    <input

      ref={inputRef}

      className={`threads-sidebar-rename-input ${className}`.trim()}

      value={value}

      onChange={(event) => setValue(event.target.value)}

      onKeyDown={(event) => {

        event.stopPropagation()

        if (event.key === 'Enter') {

          event.preventDefault()

          submit()

        }

        if (event.key === 'Escape') {

          event.preventDefault()

          done.current = true

          onCancel()

        }

      }}

      onBlur={submit}

      onClick={(event) => event.stopPropagation()}

    />

  )

}



/** A thread's card: its project mark, project and status, title, latest reply and computer. Also a thread link's hover card. */
export function ThreadCardBody({
  thread,
  projectName,
  project,
  hue,
  threadId,
  activity,
  liveActivity,
  awaitsApproval,
  isRenaming,
  renamingName,
  isGeneratingTitle,
  isRegeneratingTitle,
  fullTitle,
  onRename,
  onCancelRename,
  onStartRename,
  preview,
  pullRequests,
  statusWithAge = false,
  linkStatus,
  terseStatus = false,
  lineShows = 'branch',
  unsent = false,
  hoverCard = false,
  folderMissing = false
}: {
  thread: Pick<Thread, 'name' | 'projectId' | 'updatedAt' | 'pinnedAt' | 'node' | 'offline' | 'notShared' | 'localOnly' | 'expiresAt' | 'expiryStopsRun' | 'setupFailure' | 'archiveKept' | 'worktreeEnabled' | 'modelOverride' | 'answeredAs' | 'openSecretRequests' | 'muted' | 'hide' | 'hidden'> & { titleSource?: Thread['titleSource'] }
  projectName?: string
  /** The thread's project, for its own icon in the mark. */
  project?: Project
  /** The project's hue (`--hue-N`), shared with the row's tint. */
  hue?: number
  threadId: string
  /** The activity the list shows for the thread; with `liveActivity`, its status reads the thread's own (`ThreadCardStatus`). */
  activity?: ThreadActivityState
  liveActivity: boolean
  /** The input it waits for is a permission request. */
  awaitsApproval: boolean

  isRenaming: boolean
  renamingName: string
  isGeneratingTitle: boolean
  isRegeneratingTitle?: boolean
  /** The tooltip of a title that does not fit, when nothing else shows it whole (`hoverCard`). */
  fullTitle: string
  onRename: (name: string) => void
  onCancelRename: () => void
  /** Double-click on the title starts a rename. */
  onStartRename?: (event: React.MouseEvent<HTMLElement>) => void
  /** The latest reply, shown under the title (a thread link's card); absent when it has none or previews are off. */
  preview?: string
  pullRequests: readonly ThreadPullRequestSummary[]
  /** The status says how long ago too when it is Done or waits for the person (`ThreadCardStatus`'s `withAge`). */
  statusWithAge?: boolean
  /** A thread link's card: the status its link shows (`threadLinkStatus`), so the two never differ. */
  linkStatus?: ThreadLinkStatus
  /**
   * The Threads list's card: Working, Waiting, Paused and Done are the icon alone, named in its title. A thread link's
   * card keeps the words, since the pointer passes through it and could never show the title.
   */
  terseStatus?: boolean
  /** What its lower line names: the branch (the default), the computer, or both on two lines. */
  lineShows?: ThreadLineShows
  /** A new chat not sent yet: titled by its draft, with the draft's mark in place of a status. */
  unsent?: boolean
  /** The row opens a hover card that shows the whole title, so a cut-off title gets no tooltip of its own. */
  hoverCard?: boolean
  /** Its project's folder is gone: a warning mark in place of the project's icon, as on the project's row. */
  folderMissing?: boolean
}) {
  const titlePending = !unsent && (isRegeneratingTitle || thread.titleSource === 'provisional')
  const shimmerAnimations = useAppStore((s) => s.shimmerAnimations)
  const offline = useOfflineComputerName(thread) !== undefined
  const pause = useOffscreenPause<HTMLSpanElement>(titlePending && shimmerAnimations)
  return (
    <>
      <span className="threads-sidebar-card-body">
        <span className="threads-sidebar-card-meta">
          {projectName && folderMissing ? (
            <span className="threads-sidebar-card-mark threads-sidebar-card-mark-missing" role="img" aria-label="Folder not found"><AlertTriangle size={14} strokeWidth={1.8} aria-hidden="true" /></span>
          ) : projectName ? (
            <span className="threads-sidebar-card-mark" style={hue ? { color: projectHueColor(hue) } : undefined} aria-hidden="true"><ProjectIcon project={project} size={14} fallback={<Folder size={14} strokeWidth={1.8} />} /></span>
          ) : (
            <span className="threads-sidebar-card-mark threads-sidebar-card-mark-empty" aria-hidden="true">
              <Folder size={14} strokeWidth={1.8} />
            </span>
          )}
          <span className="threads-sidebar-card-project" data-folder-missing={(projectName && folderMissing) || undefined} title={projectName && folderMissing ? `Folder not found · ${projectName}` : undefined}>{projectName ?? 'No project'}</span>
          <ThreadAnsweredAsTag answeredAs={thread.answeredAs} />
          {thread.pinnedAt && <Pin size={11} strokeWidth={2} className="threads-sidebar-card-pin" aria-label="Pinned" />}
          {unsent ? (
            <ThreadRowStatusIcon threadId={threadId} live={false} awaitsApproval={false} draft />
          ) : (
            <ThreadCardStatus threadId={threadId} activity={activity} live={liveActivity} awaitsApproval={awaitsApproval} updatedAt={thread.updatedAt} withAge={statusWithAge} setupFailed={lastMessageFailure(thread)} archiveKept={thread.archiveKept} secretWaiting={Boolean(thread.openSecretRequests)} linkStatus={linkStatus} terse={terseStatus} offline={offline} />
          )}
          <ThreadModelIcon thread={thread} />
        </span>
        {isRenaming ? (
          <SidebarRenameInput initialName={renamingName} onSubmit={onRename} onCancel={onCancelRename} />
        ) : isGeneratingTitle ? (
          <span className="threads-sidebar-skeleton" aria-label="Generating title" />
        ) : (
          <span className="threads-sidebar-card-title" onDoubleClick={onStartRename} onMouseEnter={unsent || hoverCard ? undefined : tooltipIfTruncated(fullTitle)}>
            {/* One inline run: a link's card cuts the title at three lines, and there every child of the title would
                stack on a line of its own, so the lock and clock flow before the text inside this one. */}
            <span className="threads-sidebar-card-title-run">
              {isRegeneratingTitle && <TitleRegenerationStatus />}
              {thread.localOnly && <Lock size={11} strokeWidth={2} className="thread-private-icon" aria-label="Private" />}
              {thread.expiresAt && <ThreadExpiryIcon expiresAt={thread.expiresAt} size={11} />}
              {thread.muted && <ThreadMutedIcon size={11} />}
              {titlePending ? (
                <span ref={pause} className={shimmerAnimations ? 'threads-sidebar-card-title-text provisional an-text-shimmer an-text-shimmer--active' : 'threads-sidebar-card-title-text provisional'}>{thread.name}</span>
              ) : unsent ? (
                <UnsentChatText threadId={threadId} />
              ) : (
                thread.name
              )}
            </span>
          </span>
        )}
        {preview && !isRenaming && !isGeneratingTitle && <ThreadReplyPreview text={preview} className="threads-sidebar-card-preview" />}
        <ThreadHiddenLabel hide={thread.hide} hidden={thread.hidden} />
        <ThreadBranchLine thread={thread} threadId={threadId} pullRequests={pullRequests} model={false} hideEmpty shows={lineShows} className="threads-sidebar-card-sub" />
      </span>
    </>
  )
}

/** What a thread row does on its events: the sidebar's handlers, read when the event happens (`SidebarThreadRow`). */
interface SidebarRowActions {
  focusTreeRow: (key: string) => void
  openHoverCardSoon: (threadId: string, anchor: HTMLElement) => void
  closeHoverCard: () => void
  startDrag: (event: React.DragEvent, item: DraggedSidebarItem) => void
  canDropOn: (target: DraggedSidebarItem) => boolean
  showDropLine: (id: string, after: boolean) => void
  dropFeedThread: (target?: string, after?: boolean) => void
  reorderAt: (target: DraggedSidebarItem, after: boolean) => Promise<void>
  endDrag: () => void
  open: (threadId: string) => void
  openDraftMenu: (threadId: string, anchor: HTMLElement, at?: { x: number; y: number }) => void
  startRename: (target: RenamingTarget) => void
  submitRename: (name: string) => void
  endRename: () => void
  openMenuBelow: (anchor: HTMLElement, target: ThreadsContextMenuTarget, inNeedsMe?: boolean) => void
  openContextMenu: (event: React.MouseEvent<HTMLElement>, target: ThreadsContextMenuTarget, inNeedsMe?: boolean) => void
  toggleMenuFrom: (event: React.MouseEvent<HTMLElement>, target: ThreadsContextMenuTarget, anchorKey: string, inNeedsMe?: boolean) => void
  askDelete: (request: DeleteRequest) => void
  setPinned: (threadId: string, pinned: boolean) => void
  setArchived: (threadId: string, archived: boolean) => void
}

/** The lower half of a row drops after it, so a row can also go last. */
const dropsInLowerHalf = (event: React.DragEvent) => {
  const rect = event.currentTarget.getBoundingClientRect()
  return event.clientY > rect.top + rect.height / 2
}

/**
 * A tree row's mark (`ThreadRowStatusIcon`) that reads whether its own thread has an unsent draft, so the first
 * character typed into a draft redraws this mark and nothing else of the list.
 */
function TreeRowStatusIcon(props: Omit<ComponentProps<typeof ThreadRowStatusIcon>, 'draft'>) {
  const draft = useAppStore((s) => Boolean(s.composerDrafts[props.threadId]?.trim()))
  return <ThreadRowStatusIcon {...props} draft={draft} />
}

interface SidebarThreadRowProps {
  thread: Thread
  /** A row at the top level of its list (Needs me, the Threads tab, Archived). */
  root: boolean
  layout: 'row' | 'card'
  /** A copy of the row in the "Needs me" group, which filters rows and so does not reorder them. */
  inNeedsMe: boolean
  /** A thread row of the Projects tree: a tree item with a roving tab stop. */
  inTree: boolean
  /** Past a group's preview of 5 and not shown: keyboard and screen readers skip it until it is. */
  clipped: boolean
  actions: { readonly current: SidebarRowActions }
  /** While the thread moves between its list and Archived: the row leaving (not clickable) or the one arriving. */
  archiveMotion?: string
  /** A pending row whose thread the service has not made or started yet: it has nothing to act on but opening it. */
  unmade: boolean
  /** A new chat not sent yet, listed by its draft: it opens, and has nothing to rename, pin, archive or move yet. */
  unsentChat: boolean
  activity?: ThreadActivityState
  live: boolean
  awaitsApproval: boolean
  /** The name in the rename input, while this row is renamed. */
  renamingName: string | null
  generatingTitle: boolean
  regeneratingTitle: boolean
  group?: ProjectGroup
  lineShows: ThreadLineShows
  hue?: number
  projectColors: string
  /** The name of the computer that holds the thread, for one of another computer. */
  computerName?: string
  active: boolean
  /** The thread used last, beside the open one: its row has a faint fill. */
  lastUsed: boolean
  hasOpenSubagent: boolean
  tabStop: boolean
  dropLine: '' | ' drop-after' | ' drop-before'
  menuOpen: boolean
  menuExpanded: boolean
  speaking: boolean
}

/**
 * One thread's row or card. Its props are what it shows, and its handlers are read from `actions` when an event
 * happens, so a change to the sidebar (a tab, the open thread, a draft) redraws only the rows it changes.
 */
const SidebarThreadRow = memo(function SidebarThreadRow({
  thread, root, layout, inNeedsMe, inTree, clipped, actions, archiveMotion, unmade, unsentChat, activity, live, awaitsApproval,
  renamingName, generatingTitle, regeneratingTitle, group, lineShows, hue, projectColors, computerName, active, lastUsed, hasOpenSubagent, tabStop, dropLine,
  menuOpen, menuExpanded, speaking
}: SidebarThreadRowProps) {
  countRender(`SidebarRow:${thread.id}`)
  const isArchived = Boolean(thread.archivedAt)
  const actionless = unmade || unsentChat
  // The row opens a hover card with its whole title (onPointerOver below), so its title needs no tooltip of its own.
  const hoverCard = !actionless
  const isRenaming = renamingName !== null
  const pullRequests = threadPullRequestsOf(thread)
  const offline = useOfflineComputerName(thread) !== undefined
  // A tree row's time (5m, until 3:40 PM), with a word only for what needs the person; its icon is in the gap. A chat
  // not sent yet has no status or age.
  const statusNode = layout === 'row' && !unsentChat ? (
    <ThreadCardStatus threadId={thread.id} activity={activity} live={live} awaitsApproval={awaitsApproval} updatedAt={thread.updatedAt} setupFailed={lastMessageFailure(thread)} archiveKept={thread.archiveKept} secretWaiting={Boolean(thread.openSecretRequests)} terse icon={false} offline={offline} />
  ) : null
  // A tree row's status has words (Approval, Input, until 3:40 PM, Didn't start, Not archived · npm test running), so its
  // row keeps a second line for them.
  const wordy = !!statusNode && (!!lastMessageFailure(thread) || !!thread.archiveKept || ['approval', 'question', 'paused'].includes(threadStatus(activity, awaitsApproval)))
  const menuTarget: ThreadsContextMenuTarget = {
    type: 'thread', id: thread.id, name: thread.name, pinned: Boolean(thread.pinnedAt), archived: isArchived,
    ...(thread.node ? { node: thread.node, computerName: computerName ?? UNKNOWN_COMPUTER_NAME } : {}),
    ...(thread.expiresAt ? { expiresAt: thread.expiresAt, ...(thread.expiryStopsRun ? { expiryStopsRun: true } : {}) } : {}),
    canExpire: !thread.lineage,
    muted: Boolean(thread.muted),
    hide: thread.hide,
    hidden: Boolean(thread.hidden),
    canHide: !thread.lineage
  }
  const menuKey = `thread:${thread.id}${inNeedsMe ? ':needs-me' : ''}`
  // The tooltip of a title that does not fit. The project is the row's parent or on the card; a row names its
  // computer only by icon, so the tooltip adds the name.
  const rowComputerName = layout === 'row' && thread.node ? computerName ?? UNKNOWN_COMPUTER_NAME : undefined
  const fullTitle = rowComputerName ? `${thread.name} · ${rowComputerName}` : thread.name
  // Double-click on the title renames; focus goes back to the row afterwards.
  const renameFromTitle = (event: React.MouseEvent<HTMLElement>) => {
    event.stopPropagation()
    if (actionless) return
    actions.current.startRename({ type: 'thread', id: thread.id, name: thread.name, inNeedsMe, returnFocus: event.currentTarget.closest('button') })
  }
  // In the tree the row's own buttons leave the Tab order: the tree is one stop, and the row menu has them all.
  const actionTabIndex = inTree ? -1 : undefined
  // Cards in the Threads tab can be dragged into an order of their own (archived and Needs me rows cannot).
  const feed = layout === 'card' && !isArchived && !inNeedsMe
  const dragItem: DraggedSidebarItem = { type: 'thread', id: thread.id, projectId: reorderProjectOf(thread, group), pinned: Boolean(thread.pinnedAt), ...(feed ? { feed } : {}) }
  const treeKey = `thread:${thread.id}`

  return (

    <div
      className={`threads-sidebar-thread-container${lastUsed ? ' last-used' : ''}${speaking ? ' speaking' : ''}${dropLine}`}
      data-pinned={(Boolean(thread.pinnedAt) && !isArchived) || undefined}
      inert={clipped || archiveMotion === 'leave' || undefined}
      // Past a group's preview of 5: folded away until Show more (threads-sidebar.css).
      data-clipped={clipped || undefined}
      aria-hidden={archiveMotion === 'leave' || undefined}
      data-archive-motion={archiveMotion}
      data-archive-thread={archiveMotion ? thread.id : undefined}
      // The row whose menu is open, however it was opened: an archived row stays lit while it is (threads-sidebar.css).
      data-menu-open={menuOpen || undefined}
    >

    <button

      type="button"

      className={`threads-sidebar-thread${layout === 'card' ? ' threads-sidebar-card' : ''}${root ? ' threads-sidebar-thread-root' : ''}${

        active ? ' active' : hasOpenSubagent ? ' has-open-subagent' : ''

      }${thread.pinnedAt ? ' pinned' : ''}${isArchived ? ' archived' : ''}${unsentChat ? ' unsent-chat' : ''}${hue ? ` project-tinted project-color-${projectColors}` : ''}`}

      style={hue ? ({ '--project-tint': projectHueColor(hue) } as CSSProperties) : undefined}

      aria-current={active ? 'page' : undefined}

      {...(inTree ? {
        role: 'treeitem',
        'aria-level': 2,
        'aria-selected': active || hasOpenSubagent,
        tabIndex: tabStop ? 0 : -1,
        'data-tree-key': treeKey,
        onFocus: () => actions.current.focusTreeRow(treeKey)
      } : {})}

      data-thread-id={thread.id}

      draggable={!isRenaming && !isArchived && !inNeedsMe && !actionless}

      // Give badges with their own tooltip the pointer, even when it moves there from inside the row.
      onPointerOver={(event) => {
        if (event.pointerType !== 'mouse' || isRenaming || unmade || unsentChat) return
        if (hasTooltipTarget(event.target)) actions.current.closeHoverCard()
        else if (!event.currentTarget.contains(event.relatedTarget as Node) || hasTooltipTarget(event.relatedTarget)) {
          actions.current.openHoverCardSoon(thread.id, event.currentTarget)
        }
      }}

      onPointerLeave={() => actions.current.closeHoverCard()}

      onPointerDown={() => actions.current.closeHoverCard()}

      onDragStart={(event) => {
        event.stopPropagation()
        actions.current.closeHoverCard()
        actions.current.startDrag(event, dragItem)
      }}

      onDragOver={(event) => {
        // Nothing drops onto a row the service has not made yet, or a chat not sent yet.
        if (inNeedsMe || actionless || !actions.current.canDropOn(dragItem)) return
        event.preventDefault()
        event.stopPropagation()
        actions.current.showDropLine(thread.id, dropsInLowerHalf(event))
      }}

      onDrop={(event) => {
        event.stopPropagation()
        event.preventDefault()
        if (inNeedsMe || actionless) return
        if (feed) actions.current.dropFeedThread(thread.id, dropsInLowerHalf(event))
        else void actions.current.reorderAt(dragItem, dropsInLowerHalf(event))
      }}

      onDragEnd={() => actions.current.endDrag()}

      onClick={() => {

        if (!isRenaming) actions.current.open(thread.id)

      }}

      onKeyDown={(event) => {
        if (actionless && isMenuKey(event)) {
          event.preventDefault()
          actions.current.openDraftMenu(thread.id, event.currentTarget)
          return
        }
        if (isRenaming || actionless) return
        if (event.key === 'F2') {
          event.preventDefault()
          actions.current.startRename({ type: 'thread', id: thread.id, name: thread.name, inNeedsMe, returnFocus: event.currentTarget })
        } else if (isMenuKey(event)) {
          event.preventDefault()
          actions.current.openMenuBelow(event.currentTarget, menuTarget, inNeedsMe)
        } else if (event.key === 'Delete' && isArchived) {
          // Delete on an archived row asks first, like its Delete…; a thread in use is archived first.
          event.preventDefault()
          actions.current.askDelete({ kind: 'one', thread: { id: thread.id, name: thread.name } })
        }
      }}

      onContextMenu={(event) => {
        if (actionless) {
          event.preventDefault()
          event.stopPropagation()
          actions.current.openDraftMenu(thread.id, event.currentTarget, { x: event.clientX, y: event.clientY })
        } else actions.current.openContextMenu(event, menuTarget, inNeedsMe)
      }}

    >

      {layout === 'card' ? (
        <ThreadCardBody
          terseStatus
          thread={thread}
          projectName={group?.project.name}
          project={group?.project}
          folderMissing={groupFolderMissing(group)}
          hue={hue}
          threadId={thread.id}
          activity={activity}
          liveActivity={live}
          awaitsApproval={awaitsApproval}
          isRenaming={isRenaming}
          renamingName={renamingName ?? ''}
          isGeneratingTitle={generatingTitle}
          isRegeneratingTitle={regeneratingTitle}
          fullTitle={fullTitle}
          onRename={(name) => actions.current.submitRename(name)}
          onCancelRename={() => actions.current.endRename()}
          onStartRename={renameFromTitle}
          pullRequests={pullRequests}
          lineShows={lineShows}
          unsent={unsentChat}
          hoverCard={hoverCard}
        />
      ) : (
        <>
      {/* The status (or draft) in the gap before the title. Two lines: the title across the row, then the computer,
          the bots, the pull requests, the time and the model; a thread with none of the first three has one line,
          with its time and model after the title (ThreadBranchLine's data-single). The gap shows that it is read
          aloud, else its status, else its unsent draft. */}
      <span className="threads-sidebar-thread-gutter">{speaking ? <ThreadSpeechMark /> : (
        <TreeRowStatusIcon threadId={thread.id} activity={activity} live={live} awaitsApproval={awaitsApproval} setupFailed={lastMessageFailure(thread)} archiveKept={thread.archiveKept} secretWaiting={Boolean(thread.openSecretRequests)} offline={offline} />
      )}</span>
      <span className="threads-sidebar-thread-text">
        <span className="threads-sidebar-thread-line">
          {thread.pinnedAt && <Pin size={12} strokeWidth={2} className="threads-sidebar-pin-icon" aria-hidden="true" />}

          {thread.localOnly && (
            <span className="thread-private-icon" title="Private: stays on this computer">
              <Lock size={12} strokeWidth={2} aria-label="Private" />
            </span>
          )}

          {thread.expiresAt && <ThreadExpiryIcon expiresAt={thread.expiresAt} size={12} />}
          {thread.muted && <ThreadMutedIcon size={12} />}

          {regeneratingTitle && !isRenaming && <TitleRegenerationStatus />}
          {isRenaming ? (
            <SidebarRenameInput initialName={renamingName} onSubmit={(name) => actions.current.submitRename(name)} onCancel={() => actions.current.endRename()} />
          ) : generatingTitle ? (
            <span className="threads-sidebar-skeleton" aria-label="Generating title" />
          ) : unsentChat ? (
            <UnsentChatTitle threadId={thread.id} />
          ) : (
            <ThreadTitle name={thread.name} fullTitle={fullTitle} titlePending={regeneratingTitle || thread.titleSource === 'provisional'} hoverCard={hoverCard} onDoubleClick={renameFromTitle} />
          )}
          {!isRenaming && <ThreadAnsweredAsTag answeredAs={thread.answeredAs} />}
        </span>
        {!isRenaming && <ThreadHiddenLabel hide={thread.hide} hidden={thread.hidden} />}
        <ThreadBranchLine
          thread={thread}
          threadId={thread.id}
          pullRequests={pullRequests}
          end={statusNode}
          wordy={wordy}
          shows={lineShows}
          className="threads-sidebar-thread-sub"
        />
      </span>
        </>
      )}

    </button>

    {speaking && <ThreadSpeechIndicator wave={layout === 'card'} />}

    {!isRenaming && !actionless && (
      <span className="threads-sidebar-thread-actions">
        <button
          type="button"
          className={`threads-sidebar-thread-action${thread.pinnedAt ? ' active' : ''}`}
          aria-label={thread.pinnedAt ? `Unpin ${thread.name}` : `Pin ${thread.name}`}
          title={thread.pinnedAt ? 'Unpin' : 'Pin'}
          tabIndex={actionTabIndex}
          onClick={(event) => {
            event.stopPropagation()
            actions.current.setPinned(thread.id, !thread.pinnedAt)
          }}
        >
          <Pin size={13} strokeWidth={2} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="threads-sidebar-thread-action"
          aria-label={isArchived ? `Unarchive ${thread.name}` : `Archive ${thread.name}`}
          title={isArchived ? 'Unarchive' : 'Archive'}
          tabIndex={actionTabIndex}
          onClick={(event) => {
            event.stopPropagation()
            actions.current.setArchived(thread.id, !isArchived)
          }}
        >
          <Archive size={13} strokeWidth={2} aria-hidden="true" />
        </button>
        {isArchived && (
          <button
            type="button"
            className="threads-sidebar-thread-action danger"
            data-action="delete"
            aria-label={`Delete ${thread.name}…`}
            title="Delete…"
            tabIndex={actionTabIndex}
            onClick={(event) => {
              event.stopPropagation()
              actions.current.askDelete({ kind: 'one', thread: { id: thread.id, name: thread.name } })
            }}
          >
            <Trash2 size={13} strokeWidth={2} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          className="threads-sidebar-thread-action"
          aria-label={`More actions for ${thread.name}`}
          title="More"
          aria-haspopup="menu"
          aria-expanded={menuExpanded}
          tabIndex={actionTabIndex}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => actions.current.toggleMenuFrom(event, menuTarget, menuKey, inNeedsMe)}
        >
          <MoreHorizontal size={13} strokeWidth={2} aria-hidden="true" />
        </button>
      </span>
    )}

    </div>

  )

})

/** Why none of a project's computers lets a thread start in it. Not said of one that is away: a press there offers Retry. */
function startRefused(group: ProjectGroup): string | undefined {
  const why = groupUnavailable(group)
  return why?.fix && why.reason
}

export function ThreadsSidebar({ className = '' }: { className?: string }) {
  countRender('ThreadsSidebar')

  const tabsId = useId()
  const projects = useAppStore((s) => s.projects)

  // An archive asked for here shows from the click on, before the service's update arrives (archiveMotion.ts).
  const storeThreads = useAppStore((s) => s.threads)
  const pendingArchives = usePendingArchives((s) => s.pending)
  // A delete confirmed here hides its rows from then on, until the service's list no longer has them (pendingDeletes.ts).
  const pendingDeletes = usePendingDeletes((s) => s.pending)
  useEffect(() => forgetListedDeletes(storeThreads), [storeThreads])
  const listedInStore = useMemo(() => withoutPendingDeletes(withPendingArchives(storeThreads, pendingArchives), pendingDeletes), [storeThreads, pendingArchives, pendingDeletes])

  // A thread being opened is highlighted from the click on, while the chat still shows the one before (`openingThreadId`).
  // Only a thread on screen is: the list looked at from a bot's chat marks none, unless that chat shows the thread.
  const selectedThreadId = useAppStore((s) => s.openingThreadId ?? s.activeThreadId)
  const threadWorkspace = useAppStore((s) => s.sidebarMode === 'projects')
  const shownBotThread = useShownBotThread()
  const storeActiveThreadId = threadWorkspace || shownBotThread ? selectedThreadId : null
  const speakingThreadId = useSpeakingThreadId()

  // The activity the list is drawn from. A push that only swaps Working and Waiting on a plain thread keeps the one
  // held, so the list and its other rows stay as they are; that thread's status reads its own (`ThreadRowStatus`).
  const plainThreadIds = useMemo(() => plainThreads(listedInStore), [listedInStore])
  const plainRef = useRef(plainThreadIds)
  plainRef.current = plainThreadIds
  const listedRef = useRef(listedInStore)
  listedRef.current = listedInStore
  const heldActivity = useRef<ThreadActivitySnapshot | null>(null)
  const storeActivity = useAppStore((s) => {
    const held = heldActivity.current
    if (held && sameListedActivity(held, s.threadActivity, plainRef.current, listedRef.current)) return held
    heldActivity.current = s.threadActivity
    return s.threadActivity
  })
  const shownProfileId = useAppStore((s) => s.profileId)
  const threads = listedInStore
  const activeThreadId = storeActiveThreadId
  // A new chat is listed from the click on Send, before the service has made it (`newChats.ts`).
  const newChats = useAppStore((s) => s.newChats)
  const unmadeRows = useMemo(() => new Set(Object.keys(newChats).filter((id) => !newChats[id]!.made)), [newChats])
  const newChatTurns = useAppStore((s) => Object.keys(s.newChats).length ? s.turnStates : undefined)
  const threadActivity = useMemo(() => withNewChatActivity(storeActivity, newChats, newChatTurns ?? {}), [storeActivity, newChats, newChatTurns])
  const approvalThreads = useThreadsAwaitingApproval()

  // Open projects and Archived, like Show more below, survive the sidebar closing and the hover peek.
  const expandedProjects = useSidebarOpenStore((s) => s.groups)
  const setExpandedProjects = useSidebarOpenStore((s) => s.setGroups)
  // The project the user last opened or closed. Only that group animates; one revealed for the thread
  // being opened (or a project just added) appears at once.
  const toggledProjectRef = useRef<string | null>(null)

  // Show more survives the sidebar closing and the hover peek (a separate mount).
  const expandedProjectThreadLists = useSidebarShowMoreStore((s) => s.groups)
  const setExpandedProjectThreadLists = useSidebarShowMoreStore((s) => s.setGroups)
  // The groups whose rows past the first 5 stay drawn while Show less folds them away (threads-sidebar.css). A folded
  // row is otherwise not drawn, so a long project costs only the rows it shows.
  const [foldingLists, setFoldingLists] = useState<Set<string>>(() => new Set())
  const foldTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  useEffect(() => {
    const timers = foldTimers.current
    return () => {
      for (const timer of timers.values()) clearTimeout(timer)
    }
  }, [])
  /** Show more (`showAll`) or Show less for a group, in this update, so a row it shows can take focus at once. */
  const setGroupShowAll = (groupId: string, showAll: boolean) => {
    clearTimeout(foldTimers.current.get(groupId))
    foldTimers.current.delete(groupId)
    const toggle = (prev: Set<string>, on: boolean) => {
      if (prev.has(groupId) === on) return prev
      const next = new Set(prev)
      if (on) next.add(groupId)
      else next.delete(groupId)
      return next
    }
    flushSync(() => {
      setFoldingLists((prev) => toggle(prev, !showAll))
      setExpandedProjectThreadLists((prev) => toggle(prev, showAll))
    })
    if (!showAll) {
      foldTimers.current.set(groupId, setTimeout(() => {
        foldTimers.current.delete(groupId)
        setFoldingLists((prev) => toggle(prev, false))
      }, scaleMotionMs(SHOW_LESS_MOTION_MS) + 50))
    }
  }

  const archivedExpanded = useSidebarOpenStore((s) => s.archived)
  const setArchivedExpanded = useSidebarOpenStore((s) => s.setArchived)
  // Auto-expanded Archived while searching can still be collapsed by clicking its heading without overwriting saved state.
  const [searchArchivedOpen, setSearchArchivedOpen] = useState<boolean | null>(null)
  // The archived threads waiting on a delete confirmation, and how that delete is going.
  const [deleteRequest, setDeleteRequest] = useState<DeleteRequest | null>(null)
  const archivedHeadingRef = useRef<HTMLButtonElement>(null)
  // The row of the Projects tree that last had focus (`project:<id>` or `thread:<id>`): its Tab stop.
  const [treeFocus, setTreeFocus] = useState<string | null>(null)
  // The list above the footer. `moreBelow` marks it while rows sit below its fold; `revealProject` is the project
  // just opened by the person, scrolled into view once its rows render.
  const scrollRef = useRef<HTMLDivElement>(null)
  const [moreBelow, setMoreBelow] = useState(false)
  const revealProject = useRef<string | null>(null)
  // The project whose "start from a pull request" dialog is open.
  const [pullRequestProject, setPullRequestProject] = useState<{ id: string; name: string } | null>(null)

  const sidebarView = useAppStore((s) => s.threadsSidebarView)
  // A tab only swaps the list: the workspace beside the sidebar stays as it is until a row is opened
  // (`tabFollowsWorkspace`).
  const setSidebarView = (view: SidebarView) => useAppStore.getState().setThreadsSidebarView(view)

  // Tab switch motion (sidebar-view-motion.css). The content follows the tabs at once: the new view shows in
  // the click's own update and settles in with a short lift as its panel unhides. With motion off (the setting,
  // the OS, or no renderer) it does not move.
  const sidebarAnimations = useAppStore((s) => s.sidebarAnimations)
  const instantViews = useMotionScale() === 0 || !sidebarAnimations || !motionAllowed()
  const contentView = sidebarView

  // The Archived footer is not under Chats: it is hidden as Chats shows and unfolds as another view comes in,
  // so the list above it gives the room smoothly.
  const footerRef = useRef<HTMLDivElement>(null)
  // Archived's list scrolls under its heading, so the heading stays in view however far the list is scrolled.
  const archivedScrollRef = useRef<HTMLDivElement>(null)
  // The filter's Archived lists archived threads in place of the others, so the footer has nothing to add.
  const filterArchived = useThreadFilterStore((s) => s.archived)
  const filterHidden = useThreadFilterStore((s) => s.hidden)
  const footerHidden = contentView === 'chats' || filterArchived
  const footerWasHidden = useRef(footerHidden)
  useLayoutEffect(() => {
    const footer = footerRef.current
    const wasHidden = footerWasHidden.current
    footerWasHidden.current = footerHidden
    if (!footer || typeof footer.animate !== 'function') return
    for (const animation of footer.getAnimations()) if (animation.id === 'footer-swap') animation.cancel()
    if (footerHidden || instantViews || !wasHidden) return
    const height = footer.getBoundingClientRect().height
    if (height < 0.5) return
    const frame = (at: { height: number; opacity: number }) => ({ blockSize: `${at.height}px`, opacity: at.opacity, overflow: 'hidden' })
    const animation = footer.animate([frame({ height: 0, opacity: 0 }), frame({ height, opacity: 1 })], {
      duration: scaleMotionMs(VIEW_SWAP_IN_MS),
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
    })
    animation.id = 'footer-swap'
  }, [footerHidden, instantViews])

  const [contextMenu, setContextMenu] = useState<{

    x: number

    y: number

    target: ThreadsContextMenuTarget

    inNeedsMe?: boolean

    /** The row or "…" button the menu was opened from: focus goes back to it when the menu closes. */
    returnFocus?: HTMLElement | null

    /** Set when a "…" button opened the menu, so that button reports itself expanded. */
    anchorKey?: string

  } | null>(null)



  const [renaming, setRenaming] = useState<RenamingTarget | null>(null)
  // The thread whose card shows beside the row the pointer rests on (`ThreadHoverCard`), and that row.
  const [hoverCardId, setHoverCardId] = useState<string | null>(null)
  const hoverCardAnchor = useRef<HTMLElement | null>(null)
  const hoverCardTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const openHoverCardSoon = (threadId: string, anchor: HTMLElement) => {
    clearTimeout(hoverCardTimer.current)
    hoverCardTimer.current = setTimeout(() => {
      hoverCardAnchor.current = anchor
      setHoverCardId(threadId)
    }, HOVER_CARD_DELAY_MS)
  }
  const closeHoverCard = () => {
    clearTimeout(hoverCardTimer.current)
    setHoverCardId(null)
  }
  useEffect(() => () => clearTimeout(hoverCardTimer.current), [])
  const [pendingTitleIds, setPendingTitleIds] = useState<Set<string>>(new Set())
  const regeneratingTitleIds = useTitleRegenerationStore((state) => state.ids)
  const pendingTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())

  const draggedItem = useRef<DraggedSidebarItem | null>(null)
  const [draggedFeedId, setDraggedFeedId] = useState<string | null>(null)
  const suppressClick = useRef(false)
  // Where a dragged project or thread would land: before or after this row, shown as a line.
  const [rowDrop, setRowDrop] = useState<{ type: DraggedSidebarItem['type']; id: string; after: boolean } | null>(null)
  const threadFeedOrder = useAppStore((s) => s.threadFeedOrder)
  const setThreadFeedOrder = useAppStore((s) => s.setThreadFeedOrder)

  const threadsSidebarWidth = useAppStore((s) => s.threadsSidebarWidth)



  // A project that several computers hold for the same repository is one group; the others' projects that
  // match none of this computer's stay groups of their own, named with their computer.
  const { groups, groupOf } = useMemo(() => groupProjects(projects), [projects])
  useProjectSort()
  const projectOrder = useAppStore((s) => s.projectPlaces.order)
  const projectGroups = useMemo(() => placeProjects(groups, projectOrder), [groups, projectOrder])
  // Threads without a project and those whose project was removed share one group in the tree and filters.
  const listGroupOf = useCallback((projectId: string | undefined) =>
    projectId ? groupOf.get(projectId) ?? OTHER_THREADS_ID : OTHER_THREADS_ID, [groupOf])
  const groupById = useMemo(() => new Map(projectGroups.map((group) => [group.id, group])), [projectGroups])

  // The filter row's (ThreadFilterBar): Show, a bot, a project, a computer, Archived and what is typed; the Projects
  // tab's unticked projects. Show and the unticked projects are this profile's.
  // Before the window's profile is known the list is the warm start's (showWarmView): shown as it was, not acted on.
  const warmOnly = useAppStore((s) => !s.profileReady && s.warmView !== null)
  // The filter saved on this computer for the profile shown, the warm start's one included.
  const filterProfileId = useAppStore((s) => (s.profileReady ? s.profileId : s.warmView?.profileId ?? s.profileId))
  useEffect(() => { useThreadFilterStore.getState().load(filterProfileId) }, [filterProfileId])
  const filterQuery = useThreadFilterStore((s) => s.query)
  const filterShow = useThreadFilterStore((s) => s.show)
  const savedFilterProjectIds = useThreadFilterStore((s) => s.projectIds)
  // The projects the Threads tab keeps, as their groups. Only that tab reads them: the Projects tab has its own
  // unticked projects (hiddenProjectIds), so its tree, Archived and "Needs me" never follow the Threads tab's choice.
  const filterProjectIds = useMemo(
    () => (contentView !== 'threads' || savedFilterProjectIds === null
      ? null
      : [...new Set(savedFilterProjectIds.map((id) => groupOf.get(id) ?? id))]),
    [contentView, savedFilterProjectIds, groupOf]
  )
  const filterBotIds = useThreadFilterStore((s) => s.botIds)
  const filterComputerIds = useThreadFilterStore((s) => s.computerIds)
  const hiddenProjectIds = useThreadFilterStore((s) => s.hiddenProjects)
  const filter = useMemo<ThreadFilter>(
    () => ({ query: filterQuery, show: filterShow, projectIds: filterProjectIds, botIds: filterBotIds, computerIds: filterComputerIds, archived: filterArchived, hidden: filterHidden }),
    [filterQuery, filterShow, filterProjectIds, filterBotIds, filterComputerIds, filterArchived, filterHidden]
  )
  const filtering = filterNarrows(filter)
  const bots = useBotsStore((s) => s.bots)
  const hasRemoteProjects = projects.some((project) => project.node)
  const hasRemoteThreads = threads.some((thread) => thread.node)
  const { byNode: computers, devices } = useComputers(
    hasRemoteProjects || hasRemoteThreads || filterComputerIds.some((id) => id !== LOCAL_COMPUTER_ID)
  )
  const hasOtherComputers = hasRemoteProjects || hasRemoteThreads || Object.keys(computers).length > 0
  // A thread's bot is named as the Bots list names it: a bot of another computer by `<node>:<botId>`.
  const selfNode = devices.find((device) => device.self)?.node
  // What is typed also finds the threads and personal bot chats whose messages hold it.
  const { threadIds: messageMatches, botMatches } = useSidebarSearchMatches(filterQuery)
  const searchQueryWords = useMemo(() => queryWords(filterQuery), [filterQuery])
  const hasQuery = searchQueryWords.length > 0
  useEffect(() => { setSearchArchivedOpen(null) }, [filterQuery])
  const matchingBotChats = useMemo(() => {
    if (!hasQuery || filterArchived || filterHidden || filterProjectIds !== null) return []
    return bots
      .filter((bot) => {
        if (filterBotIds.length > 0 && !filterBotIds.includes(bot.id)) return false
        if (filterComputerIds.length > 0) {
          const computer = bot.lives?.node ?? LOCAL_COMPUTER_ID
          if (!filterComputerIds.includes(computer)) return false
        }
        if (botMatches.has(bot.id)) return true
        const haystack = foldText([bot.name, bot.description, bot.last?.text, bot.lives?.name].filter(Boolean).join('\n'))
        return searchQueryWords.every((word) => haystack.includes(word))
      })
      .map((bot) => ({ bot, match: botMatches.get(bot.id) }))
  }, [hasQuery, filterArchived, filterHidden, filterProjectIds, bots, filterBotIds, filterComputerIds, botMatches, searchQueryWords])
  const inFilter = useMemo(() => {
    const projectById = new Map(projects.map((project) => [project.id, project]))
    const botById = new Map(bots.map((bot) => [bot.id, bot]))
    const context = {
      groupOf: listGroupOf,
      projectName: (projectId: string) => projectById.get(projectId)?.name,
      botName: (botId: string) => botById.get(botId)?.name,
      computerName: hasOtherComputers
        ? (node: string | undefined) => (node ? (computers[node]?.name ?? UNKNOWN_COMPUTER_NAME) : 'This computer')
        : undefined,
      messageMatches,
      self: selfNode
    }
    return (thread: Thread) => threadInFilter(thread, filter, context)
  }, [filter, projects, bots, listGroupOf, computers, hasOtherComputers, messageMatches, selfNode])

  // Subagent threads sit under their parent, not beside it: the list holds the threads people started. A thread one of
  // the owner's bots keeps out of the sidebar (`Thread.hidden`, how a bot's threads start) is listed in its chat instead,
  // and under Archived once it is archived; the filter's Bot threads, All or a bot lists it here too.
  const workspaceDrafts = useAppStore((s) => s.composerWorkspaceDrafts)
  const listedThreads = useMemo(() => visibleThreads(threads).map((thread) => {
    // The composer can pick a different project or computer before the first send creates the conversation there.
    const draft = workspaceDrafts[thread.id]
    if (!draft || isThreadStarted(thread) || (draft.projectId === thread.projectId && draft.node === thread.node)) return thread
    return { ...thread, projectId: draft.projectId, node: draft.node }
  }), [threads, workspaceDrafts])
  // A thread archived or unarchived, by any means, leaves its list and arrives in its new place with motion: for a
  // moment its old row stays in the old list (`threadsForList`) while it fades and closes (archiveMotion.ts).
  const asideRef = useRef<HTMLElement>(null)
  const { moves: archiveMoves, motionOf: archiveMotionOfRow } = useArchiveMotionRows(asideRef, listedThreads, sidebarAnimations)
  const unarchivedListThreads = useMemo(() => threadsForList(listedThreads, archiveMoves, false).filter(inFilter), [listedThreads, archiveMoves, inFilter])
  const archivedListThreads = useMemo(() => threadsForList(listedThreads, archiveMoves, true).filter(inFilter), [listedThreads, archiveMoves, inFilter])
  // What each thread is doing as the list shows it: a wait the bot that started it answers is work, and a question
  // asked without waiting that is still open for the person waits on them, though its turn runs on (`standingActivity`).
  const supervisedWaits = useSupervisedWaits()
  // A thread with a secret card open waits on the person too, after its agent stopped waiting on it.
  const openQuestionThreads = useWithOpenSecrets(threads, useOpenQuestionThreads())
  const listedActivity = useMemo(
    () => standingActivity(threadActivity, supervisedWaits, openQuestionThreads),
    [threadActivity, supervisedWaits, openQuestionThreads]
  )
  // A parent row shows what its subagents are doing, however deep they are nested.
  const rolledUpActivity = useMemo(() => rollUpActivities(threads, listedActivity), [threads, listedActivity])
  // A closed project's mark reads its threads' own activity, with their open questions (supervised waits are not set
  // apart there).
  const groupActivity = useMemo(() => standingActivity(threadActivity, undefined, openQuestionThreads), [threadActivity, openQuestionThreads])
  const rolledUpGroupActivity = useMemo(() => rollUpActivities(threads, groupActivity), [threads, groupActivity])
  // While a subagent's thread is open, the row it sits under is highlighted instead.
  const openSubagentParentId = useMemo(
    () => (activeThreadId ? openSubagentParentRow(activeThreadId, threads) : null),
    [activeThreadId, threads]
  )
  const lastUsedThread = useLastUsedThread(openSubagentParentId ?? activeThreadId)

  // A new chat is composer state, not a conversation, until its first message is sent: before that it is listed
  // only by its draft (`unsentChats`).
  const availableThreads = useMemo(
    () => sortSidebarThreads(unarchivedListThreads.filter((thread) => !thread.archivedAt && isThreadStarted(thread))),
    [unarchivedListThreads]
  )
  // New chats whose composer holds unsent text. One not sent yet is listed once it has some, in both tabs: in its
  // project, and in the Threads tab where a chat sent from it would land. A started thread's draft only marks its own
  // row (`TreeRowStatusIcon`), so typing into it does not redraw the list.
  const unstartedIds = useMemo(() => new Set(threads.flatMap((thread) => (isThreadStarted(thread) ? [] : [thread.id]))), [threads])
  const draftedKey = useAppStore((s) => draftedThreadsKey(s.composerDrafts, unstartedIds))
  const draftedIds = useMemo(() => new Set([...draftedThreadIds(draftedKey), ...unmadeRows]), [draftedKey, unmadeRows])
  const unsentChats = useMemo(
    () => sortSidebarThreads(unarchivedListThreads.filter((thread) => !thread.archivedAt && !isThreadStarted(thread) && draftedIds.has(thread.id))),
    [unarchivedListThreads, draftedIds]
  )
  const projectListThreads = useMemo(() => withUnsentChats(availableThreads, unsentChats), [availableThreads, unsentChats])
  // The listed threads the owner's bots started, which the Threads tab's menu and a project's menu hide. A thread of
  // another computer is hidden by that computer (`threads.setHidden` routes there).
  const shownBotThreads = useMemo(() => availableThreads.filter((thread) => thread.startedByBot && !thread.hidden), [availableThreads])
  // The Projects tree's unticked projects are left out of Archived too, so the footer lists what the tree above it does.
  const archivedThreads = useMemo(() => {
    const hidden = contentView === 'projects' ? new Set(hiddenProjectIds) : undefined
    return sortArchivedThreads(archivedListThreads.filter((thread) => Boolean(thread.archivedAt) && isThreadStarted(thread) &&
      !hidden?.has(listGroupOf(thread.projectId))))
  }, [archivedListThreads, contentView, hiddenProjectIds, listGroupOf])
  // The Threads tab: in the order its rows were dragged into, with threads started since on top, newest
  // first. Later messages do not move a row. With the filter's Archived on, both tabs list the archived threads instead.
  const feedThreads = useMemo(
    () => (filterArchived ? archivedThreads : sortThreadFeed(availableThreads, threadFeedOrder)),
    [filterArchived, archivedThreads, availableThreads, threadFeedOrder]
  )
  const treeThreads = filterArchived ? archivedThreads : projectListThreads
  const attentionOf = (threadId: string) => threadAttention(rolledUpGroupActivity[threadId] ?? groupActivity[threadId])
  // Threads that wait for an answer or an approval, from every project and computer, at the top of the list.
  const notifyBotThreads = useAppStore((s) => s.notifyBotThreads)
  const needsMe = useMemo(() => needsMeThreads(threads, listedActivity, notifyBotThreads), [threads, listedActivity, notifyBotThreads])
  // With one thread in all, its own row already says it: a group of it would only repeat it.
  // While the filter narrows the list, the threads it keeps list in it, Needs me or not.
  const showNeedsMe = needsMe.length > 0 && availableThreads.length > 1 && !filtering
  // The Threads tab lists a thread in one place: while "Needs me" shows it, the list below leaves it out.
  // Dragging still arranges `feedThreads`, so the thread comes back where it was. Unsent new chats list after the
  // pinned threads, where a new thread lands once sent; they are not part of the dragged order.
  // With "Group by status" on, the threads at work (Working or Waiting, their subagents' too) fold into a Working
  // section under the others, so the list leads with the threads that are free for a next task. A thread moves back
  // up, to its own place in the order, as soon as its work ends. Pinned threads never fold: they stay on top.
  const feedByStatus = useAppStore((s) => s.threadFeedGroupByStatus)
  const groupByStatus = feedByStatus && !filterArchived && !filterHidden
  // A thread being renamed stays in the section it was in, so its row (and the text typed into it) is not remounted.
  const heldRenameId = renaming?.type === 'thread' && !renaming.inNeedsMe ? renaming.id : null
  // The open thread, while at work, stays in the section it was in: a send from it does not fold it away into a
  // closed Working section. It folds once another thread is opened, and leaves Working as soon as its work ends.
  const heldOpenId = openSubagentParentId ?? activeThreadId
  const lastWorkingIds = useRef<ReadonlySet<string>>(new Set())
  const { feedRows, workingRows, waitingIds } = useMemo(() => {
    const waiting = new Set(showNeedsMe ? needsMe.map((thread) => thread.id) : [])
    const listed = waiting.size ? feedThreads.filter((thread) => !waiting.has(thread.id)) : feedThreads
    if (filterArchived) return { feedRows: listed, workingRows: [] as Thread[], waitingIds: waiting }
    if (!groupByStatus) return { feedRows: withUnsentChats(listed, unsentChats), workingRows: [] as Thread[], waitingIds: waiting }
    // As in Needs me (`needsMeThreads`): a wait the starting bot answers counts as work, and a question open for the
    // person counts as waiting on them, a subagent's included (`listedActivity`).
    const idle: Thread[] = []
    const working: Thread[] = []
    for (const thread of listed) {
      const attention = threadAttention(rolledUpActivity[thread.id] ?? listedActivity[thread.id])
      const needsInput = attention === 'needs-me' || Boolean(thread.archiveKept)
      if (needsInput) waiting.add(thread.id)
      // A pin moves the open thread up at once; a row being renamed waits for the rename to end.
      const held = thread.id === heldRenameId || (thread.id === heldOpenId && !needsInput && !thread.pinnedAt && attention === 'working')
      const atWork = held ? lastWorkingIds.current.has(thread.id) : !thread.pinnedAt && !needsInput && attention === 'working'
      ;(atWork ? working : idle).push(thread)
    }
    return { feedRows: withUnsentChats(idle, unsentChats), workingRows: working, waitingIds: waiting }
  }, [feedThreads, needsMe, showNeedsMe, filterArchived, unsentChats, groupByStatus, rolledUpActivity, listedActivity, heldRenameId, heldOpenId])
  // A thread that waits on the person for a while (a question asked without waiting, while its turn runs on) keeps the
  // section it came from, so the open thread goes back to Working, not up into the list, once it is answered.
  useEffect(() => {
    const previous = lastWorkingIds.current
    lastWorkingIds.current = new Set([...workingRows.map((thread) => thread.id), ...[...previous].filter((threadId) => waitingIds.has(threadId))])
  }, [workingRows, waitingIds])
  const workingOpen = useAppStore((s) => s.threadFeedWorkingOpen)
  // The open Working section rests as a peek of two rows beside the list and grows only while pointed at or reached
  // with the keyboard (threadsSidebarSectionFocus).
  const openedSection: SidebarSection | null = heldOpenId
    ? (workingRows.some((thread) => thread.id === heldOpenId) ? 'working' : feedRows.some((thread) => thread.id === heldOpenId) ? 'list' : null)
    : null
  const workingShown = contentView === 'threads' && workingOpen && workingRows.length > 0 && feedRows.length > 0
  const { crowded: workingCrowded, rest: workingRest, full: workingFull, reach: workingReach } = useWorkingRoom(asideRef, workingShown)
  const sectionFocus = useSectionFocus(asideRef, workingShown && workingCrowded, openedSection, contextMenu !== null)
  // At rest it hides threads: its foot fades, and the open thread, when it is one of them, scrolls into the peek.
  const workingClipped = workingShown && workingCrowded && sectionFocus !== 'working'
  useOpenRowInPeek(asideRef, workingClipped && openedSection === 'working' ? heldOpenId : null, workingRest)

  const threadProjectColors = useThreadProjectColors()
  const hueByGroup = useMemo(
    () => projectHues(projectGroups.map((group) => ({ id: group.id, createdAt: group.project.createdAt }))),
    [projectGroups]
  )
  // What the filter row offers: each project group with its icon or coloured folder, each bot with its face; "Recent"
  // in their lists is by their newest thread.
  const projectOptions = useMemo((): ProjectOption[] => {
    const lastUsed = lastUsedBy(threads, (thread) => listGroupOf(thread.projectId))
    const options: ProjectOption[] = projectGroups.map((group) => ({
      id: group.id,
      name: group.project.name,
      project: group.project,
      color: projectHueColor(hueByGroup.get(group.id)),
      lastUsed: lastUsed.get(group.id)
    }))
    options.push({ id: OTHER_THREADS_ID, name: 'No project', lastUsed: lastUsed.get(OTHER_THREADS_ID) })
    return options
  }, [threads, projectGroups, listGroupOf, hueByGroup])
  const botOptions = useMemo((): BotOption[] => {
    // A bot is used by the threads it starts and those answered as it (a Quick chat).
    const lastUsed = lastUsedBy(threads, (thread) => startedBotIdHere(thread, selfNode) ?? answeredBotIdHere(thread, selfNode))
    return bots.map((bot) => ({ id: bot.id, name: bot.name, look: bot.look, lastUsed: lastUsed.get(bot.id) }))
  }, [threads, bots, selfNode])
  const computerOptions = useMemo((): ComputerOption[] => {
    const nodes = new Set<string>()
    for (const thread of listedThreads) if (thread.node) nodes.add(thread.node)
    for (const project of projects) if (project.node) nodes.add(project.node)
    for (const node of Object.keys(computers)) nodes.add(node)
    for (const id of filterComputerIds) if (id !== LOCAL_COMPUTER_ID) nodes.add(id)
    if (nodes.size === 0 && filterComputerIds.length === 0) return []
    const lastUsed = lastUsedBy(threads, (thread) => thread.node ?? LOCAL_COMPUTER_ID)
    return [
      { id: LOCAL_COMPUTER_ID, name: 'This computer', local: true, lastUsed: lastUsed.get(LOCAL_COMPUTER_ID) },
      ...[...nodes].map((node): ComputerOption => ({
        id: node,
        name: computers[node]?.name ?? UNKNOWN_COMPUTER_NAME,
        lastUsed: lastUsed.get(node)
      }))
    ]
  }, [listedThreads, projects, computers, filterComputerIds, threads])
  const nameOfComputer = (node: string): string => computers[node]?.name ?? UNKNOWN_COMPUTER_NAME
  // With projects of several computers, a project's tooltip names this one too.
  const selfName = hasRemoteProjects ? devices.find((device) => device.self)?.name : undefined
  // This computer's home folder: its projects' paths read `~/…` in their tooltip.
  const homeFolder = thisHomeFolder()
  // The editors and file manager this computer has, for the project menu's "Open in" and "Show in" items.
  const editors = useEditorsStore((s) => s.editors)
  const hasLocalProjects = projects.some((project) => !project.node)
  useEffect(() => {
    if (hasLocalProjects) void loadEditors()
  }, [hasLocalProjects])
  const groupIdOf = (projectId: string | undefined): string | undefined => (projectId ? groupOf.get(projectId) ?? projectId : undefined)
  const treeThreadsByGroup = useMemo(
    () => threadsByListGroup(treeThreads, listGroupOf),
    [treeThreads, listGroupOf]
  )
  const otherThreads = treeThreadsByGroup.get(OTHER_THREADS_ID) ?? NO_GROUP_THREADS
  // The group in focus: the open thread's (a draft's project too), whose header stays bright while the other
  // groups dim (threads-sidebar.css). None for a Chats thread or with nothing open, and then nothing dims.
  const focusedThread = listedThreads.find((thread) => thread.id === (openSubagentParentId ?? activeThreadId))
  const activeGroupId = focusedThread && inFilter(focusedThread) ? listGroupOf(focusedThread.projectId) : undefined
  // The Threads tab dims its other cards only while the open thread has a card there.
  const feedHasActive = Boolean(focusedThread && feedRows.some((thread) => thread.id === focusedThread.id))

  // Reveal the highlighted row once per thread: open its group, show the group's whole list when it is past
  // the first 5, or open "Archived". A draft is revealed when it is started and gets its row. Before the frame is
  // drawn, so a row a send just listed shows in the frame that lists it.
  const revealedRow = useRef<string | null>(null)
  useLayoutEffect(() => {
    // The row to reveal is the highlighted one, which for a subagent is its parent's.
    const shownId = openSubagentParentId ?? activeThreadId
    if (!shownId || revealedRow.current === shownId) return
    const shown = threads.find((thread) => thread.id === shownId)
    // A hidden bot thread has no row to reveal.
    if (!shown || !isThreadStarted(shown) || !inFilter(shown)) return
    revealedRow.current = shownId
    if (shown.archivedAt) {
      setArchivedExpanded(true)
      return
    }
    const groupId = listGroupOf(shown.projectId)
    setExpandedProjects((prev) => {
      if (prev.has(groupId)) return prev
      // A group opened for the thread being shown appears at once; only a group the user toggles animates.
      if (toggledProjectRef.current === groupId) toggledProjectRef.current = null
      return new Set(prev).add(groupId)
    })
    const position = availableThreads.filter((thread) => listGroupOf(thread.projectId) === groupId).findIndex((thread) => thread.id === shownId)
    if (position >= PROJECT_THREAD_PREVIEW_LIMIT) {
      setExpandedProjectThreadLists((prev) => (prev.has(groupId) ? prev : new Set(prev).add(groupId)))
    }
  }, [activeThreadId, openSubagentParentId, threads, availableThreads, listGroupOf, inFilter])

  const toggleProject = (projectId: string) => {
    toggledProjectRef.current = projectId

    setExpandedProjects((prev) => {

      const next = new Set(prev)

      if (next.has(projectId)) {

        next.delete(projectId)

      } else {

        next.add(projectId)
        revealProject.current = projectId

      }

      return next

    })

  }

  // The open thread's row (its parent's for a subagent) is scrolled into view once per thread, in the list the sidebar
  // shows, in the frame that lists it: a thread opened from a link, or one a send is starting. A row already in view
  // does not move the list. The Threads tab's list and Archived draw only the cards in view and reveal the open row
  // themselves (`ArchivedList` `revealId`), so their rows are left to them.
  const scrolledRow = useRef<string | null>(null)
  useLayoutEffect(() => {
    const id = openSubagentParentId ?? activeThreadId
    if (!id || scrolledRow.current === id) return
    const scroller = scrollRef.current
    const row = scroller ? [...scroller.querySelectorAll<HTMLElement>('.threads-sidebar-thread[data-thread-id]')].find((item) => item.dataset.threadId === id && item.offsetParent !== null && !item.closest(`.${WINDOWED_LIST_CLASSES.join(', .')}`)) : undefined
    if (!scroller || !row) return
    scrolledRow.current = id
    const delta = revealDelta(scroller.getBoundingClientRect(), row.getBoundingClientRect())
    if (delta) scroller.scrollTop += delta
  }, [activeThreadId, openSubagentParentId, unmadeRows, expandedProjects, expandedProjectThreadLists, archivedExpanded, sidebarView])

  // A project opened by the person shows its first rows, even under a tall "Needs me".
  useEffect(() => {
    const id = revealProject.current
    revealProject.current = null
    const scroller = scrollRef.current
    const target = id ? [...scroller?.querySelectorAll<HTMLElement>('[data-project-id]') ?? []].find((item) => item.dataset.projectId === id) : undefined
    if (!scroller || !target) return
    const delta = revealDelta(scroller.getBoundingClientRect(), target.getBoundingClientRect())
    if (delta) scroller.scrollTop += delta
  }, [expandedProjects])

  // A project the title bar's path asked to show (`showProjectInSidebar`): its group opens and scrolls into view.
  const revealRequest = useSidebarRevealStore((s) => s.project)
  const handledReveal = useRef(0)
  useEffect(() => {
    if (!revealRequest || revealRequest.seq === handledReveal.current) return
    handledReveal.current = revealRequest.seq
    if (Date.now() - revealRequest.at > SIDEBAR_REVEAL_TIMEOUT_MS) return
    const groupId = listGroupOf(revealRequest.projectId)
    toggledProjectRef.current = groupId
    revealProject.current = groupId
    // A new set even when the group is open already, so the scroll above runs.
    setExpandedProjects((prev) => new Set(prev).add(groupId))
  }, [revealRequest, listGroupOf])

  // Marks the list while rows sit below its fold, for the fade and the drawn scrollbar.
  useEffect(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    const update = () => setMoreBelow(hasMoreBelow(scroller))
    update()
    scroller.addEventListener('scroll', update, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    observer?.observe(scroller)
    for (const section of scroller.children) observer?.observe(section)
    return () => {
      scroller.removeEventListener('scroll', update)
      observer?.disconnect()
    }
  }, [])



  const openProjectFolder = () => runWithToast('open a project', async () => {
    const project = await window.mousse.projects.open()
    if (project) await listProjectAndStartThread(project)
  })
  const cloneProject = () => useAppStore.getState().setNewProjectOpen(true, 'clone')

  const createProjectThread = (projectId: string) => {
    // Retry keeps the checkout once an attempt has picked one.
    let checkoutId: string | undefined
    return runWithToast('start a thread', async () => {
      const { projects, threads } = useAppStore.getState()
      const { groups, groupOf } = groupProjects(projects)
      const groupId = groupOf.get(checkoutId ?? projectId)
      const group = groups.find((entry) => entry.id === groupId)
      const checkout = checkoutId
        ? group?.members.find((entry) => entry.id === checkoutId && !cannotStartIn(entry))
        : group && newThreadCheckout(group, threads)
      if (!group || !checkout) throw new Error(checkoutId
        ? 'The selected checkout is unavailable.'
        : 'No checkout for this project is available.')
      checkoutId = checkout.id
      setExpandedProjects((prev) => new Set(prev).add(group.id))
      await createAndSelectProjectThread(checkout.id)
    }, { retry: true })
  }

  // The Projects tree's rows in order, as the keyboard walks them: each group (the projects, then "No project"
  // when it has threads), and the shown threads of an open one.
  const projectThreadsOf = (groupId: string) => treeThreadsByGroup.get(groupId) ?? NO_GROUP_THREADS
  // The filter leaves out the projects unticked in its menu and, while it narrows to some threads, the projects with none
  // of them; those it keeps show open.
  const treeNarrowed = filter.show === 'bots' || filter.botIds.length > 0 || filter.computerIds.length > 0 || filter.archived || filter.hidden || queryWords(filter.query).length > 0
  const hiddenProjectSet = new Set(hiddenProjectIds)
  const shownGroups = projectGroups.filter((group) => !hiddenProjectSet.has(group.id) &&
    (!treeNarrowed || projectThreadsOf(group.id).length > 0))
  // A group with no threads has nothing to open: a press on its row starts one (`openGroupRow`).
  const groupOpen = (groupId: string) => projectThreadsOf(groupId).length > 0 && (treeNarrowed || expandedProjects.has(groupId))
  const startNoProjectThread = () => {
    setExpandedProjects((prev) => new Set(prev).add(OTHER_THREADS_ID))
    void runWithToast('start a thread', createAndSelectNoProjectThread, { retry: true })
  }
  const openGroupRow = (groupId: string) => {
    if (projectThreadsOf(groupId).length > 0) toggleProject(groupId)
    else if (groupId === OTHER_THREADS_ID) startNoProjectThread()
    else if (!startRefused(groupById.get(groupId)!)) void createProjectThread(groupId)
  }
  // "No project" is always listed once there is a project, like a project with no threads, unless the filter narrows
  // to threads it has none of. With no project at all it waits for a thread (the empty state says "No projects").
  const showOtherThreads = !hiddenProjectSet.has(OTHER_THREADS_ID) && (otherThreads.length > 0 || (!treeNarrowed && projectGroups.length > 0))
  const treeGroupIds = [...shownGroups.map((group) => group.id), ...(showOtherThreads ? [OTHER_THREADS_ID] : [])]
  const treeKeys = treeGroupIds.flatMap((groupId) => {
    const key = `project:${groupId}`
    if (!groupOpen(groupId)) return [key]
    const shown = projectThreadsOf(groupId)
    const visible = hasQuery || expandedProjectThreadLists.has(groupId) ? shown : shown.slice(0, PROJECT_THREAD_PREVIEW_LIMIT)
    return [key, ...visible.map((thread) => `thread:${thread.id}`)]
  })
  const highlightedKey = `thread:${openSubagentParentId ?? activeThreadId}`
  // The tree is one Tab stop: the row last focused in it, else the open thread's row, else its first row.
  const treeTabStop = treeFocus && treeKeys.includes(treeFocus)
    ? treeFocus
    : treeKeys.includes(highlightedKey) ? highlightedKey : treeKeys[0]

  /** Up and Down move between the tree's shown rows, Home and End to its ends, Right and Left open and close a project. */
  const onTreeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const row = event.target as HTMLElement
    const key = row.dataset.treeKey
    if (!key || event.altKey || event.ctrlKey || event.metaKey) return
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="treeitem"]')].filter((item) => !item.closest('[inert]'))
    const index = rows.indexOf(row)
    const isProject = key.startsWith('project:')
    const id = key.slice(key.indexOf(':') + 1)
    const focusRow = (target: HTMLElement | undefined) => target?.focus()
    switch (event.key) {
      case 'ArrowDown': {
        // Past the 5 shown threads of a project, the rest of its list opens. Its rows are not drawn while folded, so the
        // fifth row is the last of a folded list that has Show more after it.
        const container = row.closest('.threads-sidebar-thread-container')
        const list = container?.parentElement
        const next = container?.nextElementSibling
        const folded = !!list && !list.classList.contains('expanded') &&
          (next ? next.hasAttribute('data-clipped') : !!list.nextElementSibling?.classList.contains('threads-sidebar-show-more'))
        if (!isProject && container && folded) {
          setGroupShowAll(listGroupOf(treeThreads.find((thread) => thread.id === id)?.projectId), true)
          focusRow(container.nextElementSibling?.querySelector<HTMLElement>('[role="treeitem"]') ?? undefined)
          break
        }
        focusRow(rows[index + 1])
        break
      }
      case 'ArrowUp':
        focusRow(rows[index - 1])
        break
      case 'Home':
        focusRow(rows[0])
        break
      case 'End':
        focusRow(rows[rows.length - 1])
        break
      case 'ArrowRight':
        if (!isProject) break
        if (projectThreadsOf(id).length === 0) break
        if (!groupOpen(id)) toggleProject(id)
        else if (rows[index + 1]?.getAttribute('aria-level') === '2') focusRow(rows[index + 1])
        break
      case 'ArrowLeft':
        if (isProject) {
          if (groupOpen(id)) toggleProject(id)
        } else if (row.getAttribute('aria-level') === '2') {
          focusRow(rows.slice(0, index).reverse().find((item) => item.getAttribute('aria-level') === '1'))
        }
        break
      default:
        return
    }
    event.preventDefault()
  }

  const startDrag = (event: React.DragEvent, item: DraggedSidebarItem) => {
    if (renaming) {
      event.preventDefault()
      return
    }
    draggedItem.current = item
    // A card dragged in the Threads tab stays drawn while the list scrolls under it, so its drag ends where it started.
    if (item.feed) setDraggedFeedId(item.id)
    event.dataTransfer.effectAllowed = 'copyMove'
    event.dataTransfer.setData('text/plain', item.id)
    if (item.type === 'project') {
      const project = projects.find((entry) => entry.id === item.id)
      if (project) setReferenceDragData(event.dataTransfer, {
        kind: 'project', title: project.name, projectId: project.id
      })
    } else {
      const thread = threads.find((entry) => entry.id === item.id)
      if (thread) setReferenceDragData(event.dataTransfer, {
        kind: 'thread', title: thread.name, threadId: thread.id,
        projectId: thread.projectId
      })
    }
  }

  const canDropOn = (target: DraggedSidebarItem) => {
    const dragged = draggedItem.current
    return Boolean(
      dragged &&
        dragged.type === target.type &&
        dragged.id !== target.id &&
        Boolean(dragged.feed) === Boolean(target.feed) &&
        !(dragged.feed && filtering) &&
        // Rows drop only among rows of the same kind (pinned ones list first); a Threads tab row may cross projects.
        Boolean(dragged.pinned) === Boolean(target.pinned) &&
        (dragged.type === 'project' || dragged.feed || dragged.projectId === target.projectId)
    )
  }

  /** Moves the row dragged in the Threads tab before or after `target`, or to the end without one. */
  const dropFeedThread = (target?: string, after = false) => {
    const dragged = draggedItem.current
    setRowDrop(null)
    // A filtered list holds only some threads: its order is not the tab's.
    if (!dragged?.feed || dragged.id === target || filtering) return
    suppressClick.current = true
    window.setTimeout(() => { suppressClick.current = false }, 0)
    setThreadFeedOrder(arrangeThreadFeed(feedThreads.flatMap((thread) => (unmadeRows.has(thread.id) ? [] : [thread.id])), dragged.id, target, after))
  }

  /** Moves the dragged project, or thread within its project, before or after `target`. */
  const reorderAt = async (target: DraggedSidebarItem, after: boolean) => {
    const dragged = draggedItem.current
    setRowDrop(null)
    if (!dragged || !canDropOn(target)) return
    suppressClick.current = true
    window.setTimeout(() => { suppressClick.current = false }, 0)
    if (dragged.type === 'project') {
      // One entry per group: a project on several computers is dragged as one.
      const order = arrangeThreadFeed(projectGroups.map((group) => group.id), dragged.id, target.id, after)
      const { projectPlaces, setProjectPlaces } = useAppStore.getState()
      setProjectPlaces({ ...projectPlaces, order, dragged: order.filter((id) => id === dragged.id || projectPlaces.dragged.includes(id)) })
      await window.mousse.projects.reorder(order.flatMap((id) => groupById.get(id)!.members.map((member) => member.id)))
      return
    }
    const group = threads.filter((thread) =>
      reorderProjectOf(thread, groupById.get(groupIdOf(thread.projectId) ?? '')) === dragged.projectId && !unmadeRows.has(thread.id)
    )
    const ids = group.map((thread) => thread.id)
    ids.splice(ids.indexOf(dragged.id), 1)
    ids.splice(ids.indexOf(target.id) + (after ? 1 : 0), 0, dragged.id)
    await window.mousse.threads.reorder(dragged.projectId, ids)
  }

  const endDrag = () => {
    draggedItem.current = null
    setDraggedFeedId(null)
    setRowDrop(null)
  }



  const openContextMenu = (event: React.MouseEvent<HTMLElement>, target: ThreadsContextMenuTarget, inNeedsMe = false) => {
    if (window.getSelection()?.toString()) return
    event.preventDefault()
    event.stopPropagation()
    setContextMenu({ x: event.clientX, y: event.clientY, target, inNeedsMe, returnFocus: event.currentTarget })
  }

  /** Opens the menu below an element: a "…" button, or a row from the keyboard. */
  const openMenuBelow = (anchor: HTMLElement, target: ThreadsContextMenuTarget, inNeedsMe = false, anchorKey?: string) => {
    const rect = anchor.getBoundingClientRect()
    setContextMenu({ x: rect.left, y: rect.bottom + 4, target, inNeedsMe, returnFocus: anchor, anchorKey })
  }

  /** A "…" button: opens the menu, or closes it when this button opened it. */
  const toggleMenuFrom = (event: React.MouseEvent<HTMLElement>, target: ThreadsContextMenuTarget, anchorKey: string, inNeedsMe = false) => {
    event.stopPropagation()
    if (contextMenu?.anchorKey === anchorKey) closeContextMenu()
    else openMenuBelow(event.currentTarget, target, inNeedsMe, anchorKey)
  }

  /** Closes the menu and gives focus back to the row or button it was opened from. */
  const closeContextMenu = () => {
    const returnTo = contextMenu?.returnFocus
    setContextMenu(null)
    if (returnTo?.isConnected) returnTo.focus({ preventScroll: true })
  }

  // The Threads tab's menu, while bot threads are listed: Hide all bot threads. From the keyboard (the menu key) it
  // opens below the tab.
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; returnFocus: HTMLElement } | null>(null)
  const openTabMenu = (tab: SidebarTabId, event: React.MouseEvent<HTMLButtonElement>) => {
    if (tab !== 'threads' || !shownBotThreads.length) return
    event.preventDefault()
    event.stopPropagation()
    const anchor = event.currentTarget
    const rect = anchor.getBoundingClientRect()
    const fromKeyboard = event.clientX === 0 && event.clientY === 0
    setTabMenu({ x: fromKeyboard ? rect.left : event.clientX, y: fromKeyboard ? rect.bottom + 4 : event.clientY, returnFocus: anchor })
  }
  const closeTabMenu = () => {
    const returnTo = tabMenu?.returnFocus
    setTabMenu(null)
    if (returnTo?.isConnected) returnTo.focus({ preventScroll: true })
  }
  // An unsent new chat's menu: Discard draft. From the keyboard (the menu key) it opens below the row.
  const [draftMenu, setDraftMenu] = useState<{ x: number; y: number; threadId: string; returnFocus: HTMLElement } | null>(null)
  const openDraftMenu = (threadId: string, anchor: HTMLElement, at?: { x: number; y: number }) => {
    const rect = anchor.getBoundingClientRect()
    setDraftMenu({ x: at?.x ?? rect.left, y: at?.y ?? rect.bottom + 4, threadId, returnFocus: anchor })
  }
  const closeDraftMenu = () => {
    const returnTo = draftMenu?.returnFocus
    setDraftMenu(null)
    if (returnTo?.isConnected) returnTo.focus({ preventScroll: true })
  }
  // The chat stays an empty thread, which the next New thread reuses; its row goes with its text. One not made yet goes.
  const handleDiscardDraft = () => {
    if (!draftMenu) return
    const store = useAppStore.getState()
    discardNewChat(draftMenu.threadId)
    store.clearComposerDraft(draftMenu.threadId)
    store.clearComposerReferences(draftMenu.threadId)
    setDraftMenu(null)
  }
  const handleHideAllBotThreads = () => {
    const ids = shownBotThreads.map((thread) => thread.id)
    closeTabMenu()
    void hideThreads(ids)
  }
  // A project's listed bot threads, for its menu's Hide bot threads.
  const botThreadsOfProject = (projectId: string) => {
    const groupId = listGroupOf(projectId)
    return shownBotThreads.filter((thread) => listGroupOf(thread.projectId) === groupId)
  }
  const handleHideProjectBotThreads = () => {
    if (!contextMenu || contextMenu.target.type !== 'project') return
    const ids = botThreadsOfProject(contextMenu.target.id).map((thread) => thread.id)
    closeContextMenu()
    void hideThreads(ids)
  }

  // Mute/unmute a thread's notifications (routes to the computer running it).
  const handleMute = () => {
    if (!contextMenu || contextMenu.target.type !== 'thread') return
    const { target } = contextMenu
    const nextMuted = !target.muted
    closeContextMenu()
    void runWithToast(
      nextMuted ? 'mute the thread' : 'unmute the thread',
      async () => {
        const updated = await window.mousse.threads.setMute(target.id, nextMuted)
        if (updated) useAppStore.getState().upsertThread(updated)
      },
      { retry: true }
    )
  }

  // Hide or unhide a thread from the default sidebar (routes to the computer running it).
  const handleHide = (hide: ThreadHide | null) => {
    if (!contextMenu || contextMenu.target.type !== 'thread') return
    const { target } = contextMenu
    closeContextMenu()
    void runWithToast(
      hide === null ? 'unhide the thread' : 'hide the thread',
      async () => {
        const updated = await window.mousse.threads.setHide(target.id, hide)
        if (updated) useAppStore.getState().upsertThread(updated)
      },
      { retry: true }
    )
  }

  const startRename = (target: RenamingTarget) => setRenaming(target)

  /** After a rename ends, focus goes back to its row, unless the person already moved it somewhere else. */
  const endRename = () => {
    const returnTo = renaming?.returnFocus
    setRenaming(null)
    if (!returnTo) return
    window.setTimeout(() => {
      const active = document.activeElement
      if (returnTo.isConnected && (!active || active === document.body)) returnTo.focus({ preventScroll: true })
    }, 0)
  }

  const setPinned = (type: 'thread' | 'project', id: string, pinned: boolean) =>
    runWithToast(pinned ? 'pin' : 'unpin', () => (type === 'thread' ? window.mousse.threads.pin(id, pinned) : window.mousse.projects.pin(id, pinned)), { retry: true })

  // Archiving shows no toast: the row moving to Archived says it. Only a failure toasts.
  const setArchived = (threadId: string, archived: boolean) =>
    runWithToast(archived ? 'archive' : 'unarchive', () => (archived ? archiveThread(threadId) : setThreadArchived(threadId, false)), { retry: true })

  // A thread is archived first; deleting an archived thread is permanent, so it asks first and has no Undo.
  const askDelete = (request: DeleteRequest) => setDeleteRequest(request)

  const cancelDelete = () => setDeleteRequest(null)

  // Confirmed: the dialog closes and the rows go at once, before the service answers. A refusal brings back what it
  // kept, and a toast says why, with Retry asking again for just those.
  const confirmDelete = async () => {
    if (!deleteRequest) return
    const request = deleteRequest
    const targets = request.kind === 'one' ? [request.thread] : request.threads
    const pending = markPendingDeletes(targets.map((thread) => thread.id))
    setDeleteRequest(null)
    // The row the delete started from is gone; keyboard focus goes to the Archived heading, not the page.
    requestAnimationFrame(() => {
      const active = document.activeElement
      if (!active || active === document.body || !active.isConnected) archivedHeadingRef.current?.focus()
    })
    const { deleted, error } = await deleteThreads(targets, async (threadId) => {
      await window.mousse.threads.delete(threadId)
      const current = useAppStore.getState()
      if (current.profileId === shownProfileId) current.forgetThreadPanel(threadId)
    })
    pending.settle(deleted)
    if (!error) return
    const left = targets.filter((thread) => !deleted.includes(thread.id))
    showToast({
      key: 'delete-refused', tone: 'error',
      // With several threads the reason already names the one kept.
      message: targets.length === 1 ? `Couldn't delete "${targets[0]!.name}": ${error}` : error,
      action: { label: 'Retry', run: () => askDelete(left.length === 1 ? { kind: 'one', thread: left[0]! } : { kind: 'all', threads: left }) }
    })
  }

  const handlePin = () => {
    if (!contextMenu) return
    const { target } = contextMenu
    closeContextMenu()
    void setPinned(target.type, target.id, !target.pinned)
  }

  // A refusal is shown like Pin's: on a thread of another computer it is common (offline, an older Mousse there, a
  // device that may only view). Retry counts the time from when it runs.
  const handleSetExpiry = (ms: number | null) => {
    if (!contextMenu || contextMenu.target.type !== 'thread') return
    const { target } = contextMenu
    closeContextMenu()
    void runWithToast(
      'change when the thread is archived',
      () => window.mousse.threads.setExpiry(target.id, ms === null ? null : expiresAtAfter(ms), target.expiryStopsRun === true),
      { retry: true }
    )
  }

  const handleArchive = () => {
    if (!contextMenu || contextMenu.target.type !== 'thread') return
    const { target } = contextMenu
    closeContextMenu()
    void setArchived(target.id, !target.archived)
  }

  const handleRegenerateTitle = () => {
    if (!contextMenu || contextMenu.target.type !== 'thread') return
    const threadId = contextMenu.target.id
    closeContextMenu()
    void regenerateThreadTitle(threadId)
  }

  const handleNewProjectThread = () => {
    if (!contextMenu || contextMenu.target.type !== 'project') return
    const projectId = contextMenu.target.id
    closeContextMenu()
    void createProjectThread(projectId)
  }

  const handleNewThreadFromPullRequest = () => {
    if (!contextMenu || contextMenu.target.type !== 'project') return
    const { id, name } = contextMenu.target
    closeContextMenu()
    setPullRequestProject({ id, name })
  }

  const handleTrustGitSettings = () => {
    if (!contextMenu || contextMenu.target.type !== 'project') return
    const projectId = contextMenu.target.id
    closeContextMenu()
    void runWithToast('trust Git settings', () => window.mousse.projects.trustGitSettings(projectId), { retry: true })
  }

  const projectFileManager = (target: ThreadsContextMenuTarget): ProjectOpener | undefined => {
    const path = target.path
    if (target.type !== 'project' || target.node || !path || !editors) return
    const [fileManager] = splitEditors(editors).files
    if (!fileManager) return
    return {
      label: openLabel(fileManager),
      onSelect: () => {
        closeContextMenu()
        void runWithToast('open the folder', () => window.mousse.editors.open(fileManager.id, path))
      }
    }
  }

  const handleCopyPath = () => {
    if (!contextMenu?.target.path) return
    const { path } = contextMenu.target
    closeContextMenu()
    void runWithToast('copy the path', () => navigator.clipboard.writeText(path))
  }
  const handleCopyReference = () => {
    if (contextMenu?.target.type !== 'thread') return
    const { id, node } = contextMenu.target
    closeContextMenu()
    void runWithToast('copy the reference', () => copyThreadReference(id, node))
  }
  const handleRename = () => {
    if (!contextMenu) return
    const { target, inNeedsMe, returnFocus } = contextMenu
    closeContextMenu()
    startRename({ type: target.type, id: target.id, name: target.name, inNeedsMe, returnFocus })
  }

  const showProjectSettings = () => {
    if (contextMenu?.target.type !== 'project') return
    openProjectSettings(contextMenu.target.id)
    closeContextMenu()
  }

  // Only an archived thread is deleted, after its confirmation, on the computer that runs it; a project is removed at once.
  const handleRemove = () => {
    if (!contextMenu) return
    const { target } = contextMenu
    closeContextMenu()
    if (target.type === 'thread') {
      if (target.archived) askDelete({ kind: 'one', thread: { id: target.id, name: target.name } })
    } else removeProject(target.id)
  }

  // From an archived row's menu: every archived thread listed, after the same confirmation.
  const handleDeleteAllArchived = () => {
    closeContextMenu()
    askDelete({ kind: 'all', threads: archivedThreads.map((thread) => ({ id: thread.id, name: thread.name })) })
  }

  // Its folder and threads stay; only the sidebar entry goes.
  const removeProject = (projectId: string) => {
    void runWithToast('remove the project', () => window.mousse.projects.remove(projectId), { retry: true })
  }

  const submitRename = (name: string) => {
    if (!renaming) return
    const { type, id } = renaming
    endRename()
    return runWithToast('rename', () => (type === 'thread' ? window.mousse.threads.rename(id, name) : window.mousse.projects.rename(id, name)), { retry: true })
  }

  /**
   * The activity a row shows: rolled up over its subagents, or Working for a send that is starting it. A wait the bot
   * that started the thread answers shows as Working: it waits on no one the row speaks to. A question open for the
   * person shows as Input, as in Needs me, though the turn runs on (`listedActivity`).
   */
  const shownActivityOf = (threadId: string) => rolledUpActivity[threadId] ?? listedActivity[threadId]
  /**
   * A plain thread's row reads its own activity: the list's may be one push behind on Working and Waiting. One with
   * subagents, one a starting send shows Working, or one the list shows otherwise (`listedActivity`) shows what the list
   * computed.
   */
  const liveActivityOf = (threadId: string) =>
    plainThreadIds.has(threadId) && rolledUpActivity[threadId] === undefined && listedActivity[threadId] === threadActivity[threadId] && threadActivity[threadId] === storeActivity[threadId]

  useEffect(() => {
    if (pendingTitleIds.size === 0) return
    const stillPending = threads.filter((t) => pendingTitleIds.has(t.id) && !isDefaultThreadName(t.name))
    if (stillPending.length === 0) return
    setPendingTitleIds((prev) => {
      const next = new Set(prev)
      let changed = false
      for (const t of stillPending) {
        if (next.delete(t.id)) {
          changed = true
          const timer = pendingTimers.current.get(t.id)
          if (timer) {
            clearTimeout(timer)
            pendingTimers.current.delete(t.id)
          }
        }
      }
      return changed ? next : prev
    })
  }, [threads, pendingTitleIds])

  useEffect(() => {
    const now = Date.now()
    for (const thread of threads) {
      if (pendingTitleIds.has(thread.id)) continue
      if (!isDefaultThreadName(thread.name) || !thread.startedAt) continue
      const age = now - new Date(thread.startedAt).getTime()
      if (Number.isNaN(age) || age < 0 || age > 15000) continue
      if (pendingTimers.current.has(thread.id)) continue
      setPendingTitleIds((prev) => new Set(prev).add(thread.id))
      const remaining = Math.max(1000, 15000 - age)
      const timer = setTimeout(() => {
        setPendingTitleIds((prev) => {
          const next = new Set(prev)
          next.delete(thread.id)
          return next
        })
        pendingTimers.current.delete(thread.id)
      }, remaining)
      pendingTimers.current.set(thread.id, timer)
    }
    return () => {}
  }, [threads, pendingTitleIds])

  useEffect(() => {
    return () => {
      for (const timer of pendingTimers.current.values()) clearTimeout(timer)
      pendingTimers.current.clear()
    }
  }, [])

  // The composer's `/rename` with no title: rename the thread in its row, when the row is on screen.
  // Handling it cancels the event, so the composer knows not to show its hint instead.
  useEffect(() => {
    const onRename = (event: Event) => {
      const threadId = (event as CustomEvent<{ threadId?: string }>).detail?.threadId
      const thread = threadId ? threads.find((entry) => entry.id === threadId) : undefined
      if (!thread) return
      // Other panels mark elements with the thread id too: only a sidebar row on screen counts.
      const rows = document.querySelectorAll<HTMLElement>(`.threads-sidebar-thread[data-thread-id="${CSS.escape(thread.id)}"]`)
      const visible = [...rows].filter((row) => row.offsetParent !== null)
      if (visible.length === 0) return
      // The thread's own row first; its copy in "Needs me" only when that is the one on screen.
      const row = visible.find((entry) => !entry.closest('.threads-sidebar-needs-me')) ?? visible[0]
      event.preventDefault()
      startRename({ type: 'thread', id: thread.id, name: thread.name, inNeedsMe: Boolean(row.closest('.threads-sidebar-needs-me')), returnFocus: row.closest('button') ?? row })
    }
    window.addEventListener('mousse:rename-thread', onRename)
    return () => window.removeEventListener('mousse:rename-thread', onRename)
  }, [threads])

  // The rows' handlers, the ones of this render: a row reads them when an event happens, so they are not its props.
  const rowActions = useRef<SidebarRowActions>(null as unknown as SidebarRowActions)
  rowActions.current = {
    focusTreeRow: setTreeFocus,
    openHoverCardSoon,
    closeHoverCard,
    startDrag,
    canDropOn,
    showDropLine: (id, after) => setRowDrop((drop) => (drop?.type === 'thread' && drop.id === id && drop.after === after ? drop : { type: 'thread', id, after })),
    dropFeedThread,
    reorderAt,
    endDrag,
    open: (threadId) => {
      if (!suppressClick.current) void selectThread(threadId)
    },
    openDraftMenu,
    startRename,
    submitRename: (name) => void submitRename(name),
    endRename,
    openMenuBelow: (anchor, target, inNeedsMe) => openMenuBelow(anchor, target, inNeedsMe),
    openContextMenu: (event, target, inNeedsMe) => openContextMenu(event, target, inNeedsMe),
    toggleMenuFrom: (event, target, anchorKey, inNeedsMe) => toggleMenuFrom(event, target, anchorKey, inNeedsMe),
    askDelete,
    setPinned: (threadId, pinned) => void setPinned('thread', threadId, pinned),
    setArchived: (threadId, archived) => void setArchived(threadId, archived)
  }

  /**
   * A thread's row. `inNeedsMe`: its copy in the "Needs me" group, which filters rows and so does not reorder them.
   * `inTree`: a thread row of the Projects tree, a tree item with a roving tab stop; `clipped` marks one past a
   * group's preview of 5 that is not shown, which keyboard and screen readers skip until it is.
   */
  const renderThreadRow = (thread: (typeof threads)[number], { root = false, layout = 'row', inNeedsMe = false, inTree = false, clipped = false }: {
    root?: boolean
    layout?: 'row' | 'card'
    inNeedsMe?: boolean
    inTree?: boolean
    clipped?: boolean
  } = {}) => {
    const groupId = groupIdOf(thread.projectId)
    const group = groupId ? groupById.get(groupId) : undefined
    const isRenaming = renaming?.type === 'thread' && renaming.id === thread.id && Boolean(renaming.inNeedsMe) === inNeedsMe
    return (
      <SidebarThreadRow
        key={thread.id}
        thread={thread}
        root={root}
        layout={layout}
        inNeedsMe={inNeedsMe}
        inTree={inTree}
        clipped={clipped}
        actions={rowActions}
        archiveMotion={inNeedsMe ? undefined : archiveMotionOfRow(thread)}
        unmade={unmadeRows.has(thread.id)}
        unsentChat={!isThreadStarted(thread) && draftedIds.has(thread.id)}
        activity={shownActivityOf(thread.id)}
        live={liveActivityOf(thread.id)}
        awaitsApproval={approvalThreads.has(thread.id)}
        renamingName={isRenaming ? renaming.name : null}
        // A row already named (a pending send's, from its prompt) shows its name, not a placeholder.
        generatingTitle={pendingTitleIds.has(thread.id) && isDefaultThreadName(thread.name) && !regeneratingTitleIds.has(thread.id)}
        regeneratingTitle={regeneratingTitleIds.has(thread.id)}
        group={group}
        // A tree row names the computer in its branch's place when its project is on several computers (the branch is in
        // its hover card); a card names both, the computer on a line of its own, once there are other computers.
        lineShows={layout === 'card' ? (hasOtherComputers ? 'both' : 'branch') : group && groupOnSeveralComputers(group) ? 'device' : 'branch'}
        // Only the Threads tab's cards carry the project's tint, unless Appearance turns it off; a thread without a
        // project has none.
        hue={layout === 'card' && threadProjectColors !== 'off' && group ? hueByGroup.get(group.id) : undefined}
        projectColors={threadProjectColors}
        computerName={thread.node ? nameOfComputer(thread.node) : undefined}
        active={activeThreadId === thread.id}
        lastUsed={isLastUsedThread(lastUsedThread, thread)}
        hasOpenSubagent={openSubagentParentId === thread.id}
        tabStop={inTree && treeTabStop === `thread:${thread.id}`}
        dropLine={!inNeedsMe && rowDrop?.type === 'thread' && rowDrop.id === thread.id ? (rowDrop.after ? ' drop-after' : ' drop-before') : ''}
        menuOpen={contextMenu?.target.type === 'thread' && contextMenu.target.id === thread.id && Boolean(contextMenu.inNeedsMe) === inNeedsMe}
        menuExpanded={contextMenu?.anchorKey === `thread:${thread.id}${inNeedsMe ? ':needs-me' : ''}`}
        speaking={speakingThreadId === thread.id}
      />
    )
  }

  const renderNeedsMe = () => showNeedsMe && (
    <section className="threads-sidebar-needs-me" aria-label={needsMeLabel(needsMe.length)}>
      <div className="threads-sidebar-heading">
        <span className="threads-sidebar-heading-label">Needs me · {needsMe.length}</span>
      </div>
      <div className="threads-sidebar-tree threads-sidebar-thread-feed">
        {needsMe.map((thread) => renderThreadRow(thread, { root: true, layout: 'card', inNeedsMe: true }))}
      </div>
    </section>
  )

  /** "Group by status": the threads at work, pinned under the list above Archived, in a section that starts closed. */
  const renderWorking = () => workingRows.length > 0 && (
    <section className={`threads-sidebar-working${workingOpen ? ' expanded' : ''}`} aria-label={`Working · ${workingRows.length}`}>
      <div className="threads-sidebar-heading">
        <button
          type="button"
          className="threads-sidebar-heading-toggle"
          aria-expanded={workingOpen}
          aria-controls={`${tabsId}-working`}
          onClick={() => useAppStore.getState().setThreadFeedWorkingOpen(!workingOpen)}
        >
          <span>Working · {workingRows.length}</span>
          <ChevronRight size={12} strokeWidth={2} className="threads-sidebar-working-chevron" aria-hidden="true" />
        </button>
      </div>
      <div className="threads-sidebar-working-scroll">
        <Collapse open={workingOpen} id={`${tabsId}-working`} itemCount={workingRows.length} animate={sidebarAnimations && workingRows.length <= COLLAPSE_LONG_LIST}>
          <div className="threads-sidebar-tree threads-sidebar-thread-feed">
            {workingRows.map((thread) => renderThreadRow(thread, { root: true, layout: 'card' }))}
          </div>
        </Collapse>
      </div>
    </section>
  )

  /**
   * A group row carries its threads' state: how many finished that nobody has looked at yet, as a muted count after
   * the name (the row then stays bright, threads-sidebar.css); and, while it is closed, the worst state above that in
   * the chevron's slot: a spinner while threads work, how many need the person, or a pause mark. Hover and focus give
   * the slot back to the chevron; an open group shows its threads' own marks instead.
   */
  const renderGroupStatus = (groupThreads: Thread[], expanded: boolean) => {
    const levels = groupThreads.map((thread) => attentionOf(thread.id))
    const attention = worstOf(levels.filter((level) => level !== 'done'))
    const finishedCount = levels.filter((level) => level === 'done').length
    const needsMeCount = levels.filter((level) => level === 'needs-me').length
    const finishedLabel = `${finishedCount} finished`
    const title = attention === 'quiet' ? '' : attention === 'needs-me' ? needsMeLabel(needsMeCount) : PROJECT_ATTENTION_TITLE[attention]
    return (
      <>
        {/* Right after the name (the name's :has(+ …) rule); the mark is placed in the chevron's slot, so its order is free. */}
        {finishedCount > 0 && (
          <span className="threads-sidebar-project-finished" role="img" aria-label={finishedLabel} title={finishedLabel}>{finishedCount}</span>
        )}
        {!expanded && attention !== 'quiet' && (
          <span
            className={`threads-sidebar-project-mark threads-sidebar-project-status--${attention}`}
            role="img"
            aria-label={title}
          >
            {attention === 'working' ? (
              <Loader2 size={10} strokeWidth={2.2} className={sidebarAnimations ? 'icon-spin' : undefined} aria-hidden="true" />
            ) : attention === 'paused' ? (
              <Pause size={11} strokeWidth={2.2} aria-hidden="true" />
            ) : needsMeCount}
          </span>
        )}
      </>
    )
  }

  /**
   * A group's thread rows: the first 5, and Show more for the rest. The rows past the first 5 are drawn only while
   * shown, or while they fold away (`foldingLists`).
   */
  const renderGroupThreads = (groupId: string, groupThreads: Thread[]) => {
    const showAll = hasQuery || expandedProjectThreadLists.has(groupId)
    const drawn = showAll || foldingLists.has(groupId) ? groupThreads : groupThreads.slice(0, PROJECT_THREAD_PREVIEW_LIMIT)
    return (
      <>
        <div
          className={`threads-sidebar-thread-list ui-collapse-items${showAll ? ' expanded' : ''}`}
          role="none"
        >
          {drawn.map((thread, index) => renderThreadRow(thread, {
            inTree: true,
            clipped: !showAll && index >= PROJECT_THREAD_PREVIEW_LIMIT
          }))}
        </div>
        {!hasQuery && groupThreads.length > PROJECT_THREAD_PREVIEW_LIMIT && (
          <button
            type="button"
            className="threads-sidebar-show-more"
            tabIndex={-1}
            onClick={() => setGroupShowAll(groupId, !showAll)}
          >
            {showAll ? 'Show less' : 'Show more'}
          </button>
        )}
      </>
    )
  }

  const renderMatchingBotChats = () => {
    if (!matchingBotChats.length) return null
    return (
      <div className="threads-sidebar-bot-hits" aria-label="Matching bot chats">
        <div className="threads-sidebar-bot-hits-heading">Bot chats</div>
        {matchingBotChats.map(({ bot, match }) => (
          <button
            key={bot.id}
            type="button"
            className="threads-sidebar-bot-hit"
            onClick={() => {
              if (match?.messageId) void openBotMessage(bot.id, match.messageId)
              else void useChatsStore.getState().openBot(bot.id)
            }}
          >
            <span className="threads-sidebar-bot-hit-face" aria-hidden="true">
              <BotFace look={bot.look} state="idle" size={20} view="head" still />
            </span>
            <span className="threads-sidebar-bot-hit-text">
              <span className="threads-sidebar-bot-hit-name">{bot.name}</span>
              {(match?.snippet || bot.last?.text) && (
                <span className="threads-sidebar-bot-hit-snippet">{match?.snippet ?? bot.last?.text}</span>
              )}
            </span>
          </button>
        ))}
      </div>
    )
  }

  /** A group row's New thread. Without threads it rests as a dotted bubble, and is the usual icon while the row is in use. */
  const renderNewThreadIcon = (empty: boolean) => (
    <>
      {empty && <MessageSquareDashed size={14} strokeWidth={2} className="threads-sidebar-no-threads-icon" aria-hidden="true" />}
      <MessageSquarePlus size={14} strokeWidth={2} aria-hidden="true" />
    </>
  )

  /** "No project", the Projects tree's last group: the threads of no project, with no project actions. */
  const renderOtherThreads = () => {
    const expanded = groupOpen(OTHER_THREADS_ID)
    const empty = otherThreads.length === 0
    const treeKey = `project:${OTHER_THREADS_ID}`
    const childrenId = `${tabsId}-other-threads`
    return (
      <div className="threads-sidebar-project threads-sidebar-other-threads" data-project-id={OTHER_THREADS_ID} data-active-project={activeGroupId === OTHER_THREADS_ID || undefined}>
        {/* Its tooltips sit beside the sidebar like a project row's, never over the rows above. */}
        <div className={`threads-sidebar-project-row${expanded ? ' expanded' : ''}${empty ? ' empty' : ''}`} data-tooltip-placement="outside-left">
          <button
            type="button"
            className="threads-sidebar-project-toggle"
            role="treeitem"
            aria-level={1}
            aria-expanded={empty ? undefined : expanded}
            aria-owns={expanded ? childrenId : undefined}
            tabIndex={treeTabStop === treeKey ? 0 : -1}
            data-tree-key={treeKey}
            title={empty ? 'No threads' : undefined}
            onFocus={() => setTreeFocus(treeKey)}
            onClick={() => openGroupRow(OTHER_THREADS_ID)}
          >
            {!empty && <ChevronRight size={12} strokeWidth={2} className="threads-sidebar-project-chevron" aria-hidden="true" />}
            <Layers size={16} strokeWidth={1.8} className="threads-sidebar-project-icon" aria-hidden="true" />
            <span className="threads-sidebar-project-name">No project</span>
            {renderGroupStatus(otherThreads, expanded)}
          </button>
          {/* The global new thread: no project, as "No project" in the composer's picker. */}
          <button
            type="button"
            className="threads-sidebar-icon-btn threads-sidebar-project-new-chat"
            title="New thread"
            aria-label="New thread"
            tabIndex={-1}
            onClick={startNoProjectThread}
          >
            {renderNewThreadIcon(empty)}
          </button>
        </div>
        <Collapse
          open={expanded}
          animate={sidebarAnimations && toggledProjectRef.current === OTHER_THREADS_ID}
          id={childrenId}
          role="group"
          className="threads-sidebar-children"
          itemCount={otherThreads.length}
        >
          {renderGroupThreads(OTHER_THREADS_ID, otherThreads)}
        </Collapse>
      </div>
    )
  }

  // Not while a menu is open or a row is renamed; gone with its thread.
  // The Threads tab: below the last card the dragged card goes last; in the gap between two cards, where the line shows.
  const feedListProps = {
    'data-has-active': feedHasActive || undefined,
    onDragOver: (event: React.DragEvent<HTMLDivElement>) => {
      if (!draggedItem.current?.feed || filtering) return
      event.preventDefault()
      // The last card, or the room of the cards after the drawn ones (ArchivedList).
      const bottom = event.currentTarget.lastElementChild?.getBoundingClientRect().bottom
      const last = [...feedRows].reverse().find((thread) => !unmadeRows.has(thread.id) && isThreadStarted(thread))
      if (last && bottom !== undefined && event.clientY > bottom && (rowDrop?.type !== 'thread' || rowDrop.id !== last.id || !rowDrop.after)) {
        setRowDrop({ type: 'thread', id: last.id, after: true })
      }
    },
    onDrop: (event: React.DragEvent<HTMLDivElement>) => {
      if (!draggedItem.current?.feed) return
      event.preventDefault()
      if (rowDrop?.type === 'thread') dropFeedThread(rowDrop.id, rowDrop.after)
    }
  }
  // Cards kept drawn wherever they are scrolled to: the open thread's, the one whose menu is open or that is renamed,
  // and the one dragged.
  const feedKeepIds = [
    ...(activeThreadId ? [activeThreadId] : []),
    ...(contextMenu?.target.type === 'thread' && !contextMenu.inNeedsMe ? [contextMenu.target.id] : []),
    ...(renaming?.type === 'thread' && !renaming.inNeedsMe ? [renaming.id] : []),
    ...(draggedFeedId ? [draggedFeedId] : [])
  ]

  const menuGroup = contextMenu?.target.type === 'project' ? groupById.get(contextMenu.target.id) : undefined
  const hoverCardShown = hoverCardId && !contextMenu && !tabMenu && !draftMenu && !renaming ? threads.find((thread) => thread.id === hoverCardId) : undefined

  return (

    // While a menu is open, the rows under the pointer do not light their actions (see threads-sidebar.css).
    <aside ref={asideRef} data-mousse="sidebar" data-section-focus={sectionFocus ?? undefined} data-working-clipped={workingClipped || undefined} inert={warmOnly || undefined} className={`threads-sidebar${contextMenu || tabMenu || draftMenu ? ' menu-open' : ''}${className ? ` ${className}` : ''}`} style={{
      width: threadsSidebarWidth,
      ...(workingRest === null ? {} : { '--working-rest': `${workingRest}px` }),
      ...(workingFull === null ? {} : { '--working-full': `${workingFull}px` }),
      ...(workingReach === null ? {} : { '--working-reach': `${workingReach}px` }),
    } as CSSProperties}>

      <div className="threads-sidebar-tabs-row">
        <PillTabs
          tabs={SIDEBAR_TABS}
          value={sidebarView === 'chats' ? 'chats' : 'threads'}
          // Threads comes back in the view used last.
          onSelect={(tab) => setSidebarView(tab === 'chats' ? 'chats' : useAppStore.getState().lastThreadListView)}
          onTabContextMenu={openTabMenu}
          ariaLabel="Sidebar"
          idPrefix={tabsId}
        />
      </div>

      {contentView !== 'chats' && (
        <ThreadFilterBar view={contentView} projectIds={filterProjectIds} projectGroupOf={groupOf} projects={projectOptions} bots={botOptions} computers={computerOptions} onSwapView={() => setSidebarView(contentView === 'projects' ? 'threads' : 'projects')} byStatus={feedByStatus} onByStatusChange={(on) => useAppStore.getState().setThreadFeedGroupByStatus(on)} />
      )}

      <div ref={scrollRef} className="threads-sidebar-scroll" data-view={contentView} data-fill={footerHidden || undefined} data-more-below={moreBelow || undefined}>

      <div className="threads-sidebar-section threads-sidebar-section-projects" role="tabpanel" id={`${tabsId}-${contentView === 'projects' ? 'threads' : 'projects'}-panel`} aria-labelledby={`${tabsId}-threads-tab`} hidden={contentView !== 'projects'}>

        {contentView === 'projects' && renderNeedsMe()}
        {contentView === 'projects' && renderMatchingBotChats()}

        {projectGroups.length === 0 && (

          <div className="threads-sidebar-tree">
            <div className="threads-sidebar-empty-projects">
              <button type="button" className="threads-sidebar-inline-action" onClick={() => void openProjectFolder()}>
                <FolderOpen size={14} aria-hidden="true" />
                <span>Open folder…</span>
              </button>
              <button type="button" className="threads-sidebar-inline-action" onClick={cloneProject}>
                <GitFork size={14} aria-hidden="true" />
                <span>Clone repository…</span>
              </button>
            </div>
          </div>

        )}

        {projectGroups.length > 0 && treeGroupIds.length === 0 && !(hasQuery && (matchingBotChats.length > 0 || archivedThreads.length > 0)) && (
          <div className="threads-sidebar-tree">
            <div className="threads-sidebar-empty">{filtering ? 'No matching threads' : 'No projects shown'}</div>
          </div>
        )}

        {treeGroupIds.length > 0 && (

        <div className="threads-sidebar-tree" role="tree" aria-label="Projects" data-has-active={activeGroupId !== undefined || undefined} onKeyDown={onTreeKeyDown}>

          {shownGroups.map((group) => {

              // The group is named by one project: this computer's when it has one.
              const project = group.project
              const alsoOn = groupComputers(group).filter((node) => node !== project.node)

              const expanded = groupOpen(project.id)

              const projectThreads = projectThreadsOf(group.id)
              const projectThreadCount = projectThreads.length
              const empty = projectThreadCount === 0

              const isRenaming = renaming?.type === 'project' && renaming.id === project.id
              const menuTarget: ThreadsContextMenuTarget = {
                type: 'project',
                id: project.id,
                name: project.name,
                pinned: Boolean(project.pinnedAt),
                path: project.path,
                // The menu acts on the project that names the group, on the computer that holds it.
                ...(project.node ? { node: project.node, computerName: computers[project.node]?.name ?? UNKNOWN_COMPUTER_NAME } : {}),
                ...(alsoOn.length ? { alsoOn: alsoOn.map((node) => computers[node]?.name ?? UNKNOWN_COMPUTER_NAME) } : {})
              }
              // "name · ~/path · computer" on one line: the computer only when projects of several computers are listed.
              const projectTitle = projectTooltip({
                name: project.name,
                path: project.path,
                computerName: menuTarget.computerName,
                selfName,
                home: homeFolder
              })
              const refused = startRefused(group)
              // No computer of the group has its folder any more (deleted, or on a drive that is not connected).
              const folderMissing = groupFolderMissing(group)
              const notice = folderMissing ? 'Folder not found · ' : empty ? 'No threads · ' : ''
              const projectLabel = { text: notice + projectTitle.text, full: notice + projectTitle.full }
              const dragItem: DraggedSidebarItem = { type: 'project', id: project.id, pinned: Boolean(project.pinnedAt) }
              const menuKey = `project:${project.id}`
              const treeKey = `project:${project.id}`
              const childrenId = `${tabsId}-project-${project.id}`



              return (

                <div
                  key={project.id}
                  className={`threads-sidebar-project${rowDrop?.type === 'project' && rowDrop.id === project.id ? (rowDrop.after ? ' drop-after' : ' drop-before') : ''}`}
                  data-project-id={project.id}
                  data-active-project={activeGroupId === group.id || undefined}
                  // Dims the group under its warning mark (threads-sidebar.css).
                  data-folder-missing={folderMissing || undefined}
                  // The folder icon's color: the group's hue, as on its threads' cards (polish.css).
                  style={{ '--project-hue': projectHueColor(hueByGroup.get(group.id)) } as CSSProperties}
                  draggable={!isRenaming}
                  onDragStart={(event) => startDrag(event, dragItem)}
                  onDragOver={(event) => {
                    if (!canDropOn(dragItem)) {
                      // Over a row it cannot drop on, no line promises a place.
                      if (rowDrop) setRowDrop(null)
                      return
                    }
                    event.preventDefault()
                    // The lower half of the group drops after it, so a project can also go last.
                    const after = dropsInLowerHalf(event)
                    if (rowDrop?.type !== 'project' || rowDrop.id !== project.id || rowDrop.after !== after) setRowDrop({ type: 'project', id: project.id, after })
                  }}
                  onDrop={(event) => {
                    event.preventDefault()
                    void reorderAt(dragItem, dropsInLowerHalf(event))
                  }}
                  onDragEnd={endDrag}
                >

                  <div

                    className={`threads-sidebar-project-row${expanded ? ' expanded' : ''}${empty ? ' empty' : ''}${project.pinnedAt ? ' pinned' : ''}`}
                    // The row whose menu is open stays lit while the other groups dim (threads-sidebar.css).
                    data-menu-open={(contextMenu?.target.type === 'project' && contextMenu.target.id === project.id) || undefined}
                    // The row's tooltips sit beside the sidebar, level with the row, never over the rows around it.
                    data-tooltip-placement="outside-left"

                  >

                    <button

                      type="button"

                      className="threads-sidebar-project-toggle"

                      role="treeitem"

                      aria-level={1}

                      aria-expanded={empty ? undefined : expanded}

                      aria-owns={expanded ? childrenId : undefined}

                      tabIndex={treeTabStop === treeKey ? 0 : -1}

                      data-tree-key={treeKey}

                      title={isRenaming ? undefined : projectLabel.text}
                      data-tooltip-one-line=""
                      aria-description={isRenaming ? undefined : projectLabel.full}

                      onFocus={() => setTreeFocus(treeKey)}

                      onClick={() => {

                        if (!isRenaming) openGroupRow(project.id)

                      }}

                      onKeyDown={(event) => {
                        if (isRenaming) return
                        if (event.key === 'F2') {
                          event.preventDefault()
                          startRename({ type: 'project', id: project.id, name: project.name, returnFocus: event.currentTarget })
                        } else if (isMenuKey(event)) {
                          event.preventDefault()
                          openMenuBelow(event.currentTarget, menuTarget)
                        } else if (event.key === 'Delete') {
                          event.preventDefault()
                          removeProject(menuTarget.id)
                        }
                      }}

                      onContextMenu={(event) => openContextMenu(event, menuTarget)}

                    >

                      {/* Says the row opens: shown on hover and focus, turned down while open. */}
                      {!empty && <ChevronRight size={12} strokeWidth={2} className="threads-sidebar-project-chevron" aria-hidden="true" />}

                      {folderMissing ? (
                        <AlertTriangle size={16} strokeWidth={1.8} className="threads-sidebar-project-icon threads-sidebar-project-missing" aria-hidden="true" />
                      ) : (
                        <ProjectIcon
                          project={project}
                          // A closed project's icon fades; one with no threads is not closed and keeps its color.
                          expanded={expanded || empty}
                          className="threads-sidebar-project-icon"
                          fallback={expanded ? (
                            <FolderOpen size={16} strokeWidth={1.8} className="threads-sidebar-project-icon" aria-hidden="true" />
                          ) : (
                            <Folder size={16} strokeWidth={1.8} className="threads-sidebar-project-icon" aria-hidden="true" />
                          )}
                        />
                      )}

                      {project.pinnedAt && (

                        <Pin

                          size={12}

                          strokeWidth={2}

                          className="threads-sidebar-pin-icon"

                          aria-hidden="true"

                        />

                      )}

                      {isRenaming ? (

                        <SidebarRenameInput

                          className="threads-sidebar-project-rename"

                          initialName={renaming.name}

                          onSubmit={(name) => void submitRename(name)}

                          onCancel={endRename}

                        />

                      ) : (

                        // No double-click rename: clicks on a project open and close it. Rename is in its menu and on F2.
                        <span className="threads-sidebar-project-name">{project.name}</span>

                      )}

                      {renderGroupStatus(projectThreads, expanded)}

                    </button>

                    {/* Its automations' runs that need the person, on every computer's projects in the group. */}
                    <ProjectRunsDot name={project.name} projectIds={group.members.map((member) => member.id)} />

                    <button
                      type="button"
                      className="threads-sidebar-icon-btn threads-sidebar-project-more"
                      title="More"
                      aria-label={`More actions for ${project.name}`}
                      aria-haspopup="menu"
                      aria-expanded={contextMenu?.anchorKey === menuKey}
                      tabIndex={-1}
                      onMouseDown={(event) => event.stopPropagation()}
                      onClick={(event) => toggleMenuFrom(event, menuTarget, menuKey)}
                    >
                      <MoreHorizontal size={14} strokeWidth={2} aria-hidden="true" />
                    </button>

                    {/* The computers that hold it, after the "…" so that showing it on hover moves neither these nor
                        New thread. A click here opens and closes the project, as on the rest of the row. */}
                    <span className="threads-sidebar-project-computers" onClick={() => { if (!isRenaming) openGroupRow(project.id) }} onContextMenu={(event) => openContextMenu(event, menuTarget)}>
                      <ThreadComputerBadge thread={project} withName of="project" className="threads-sidebar-project-computer" />
                      {/* A project this computer has too: one icon for the other computers that hold it, listed on hover. */}
                      <AlsoOnBadge
                        className="threads-sidebar-project-also"
                        computers={alsoOn.map((node) => {
                          const computer = computers[node]
                          return {
                            name: computer?.name ?? UNKNOWN_COMPUTER_NAME,
                            state: threadComputerState(group.members.find((member) => member.node === node) ?? {}, computer),
                            offline: offlineLabel(computer, Date.now())
                          }
                        })}
                      />
                    </span>

                    <button
                      type="button"
                      className="threads-sidebar-icon-btn threads-sidebar-project-new-chat"
                      title={refused ?? 'New thread in project'}
                      aria-label={`New thread in ${project.name}`}
                      aria-disabled={refused ? true : undefined}
                      tabIndex={-1}
                      onClick={() => {
                        if (!refused) void createProjectThread(project.id)
                      }}
                    >
                      {renderNewThreadIcon(empty)}
                    </button>

                  </div>

                  <Collapse
                    open={expanded}
                    animate={sidebarAnimations && toggledProjectRef.current === project.id}
                    id={childrenId}
                    role="group"
                    className="threads-sidebar-children"
                    itemCount={projectThreadCount}
                  >

                      {renderGroupThreads(project.id, projectThreads)}

                  </Collapse>

                </div>

              )

            })}

          {showOtherThreads && renderOtherThreads()}

        </div>

        )}

      </div>



      <div className="threads-sidebar-section threads-sidebar-section-feed" role="tabpanel" id={`${tabsId}-${contentView === 'projects' ? 'feed' : 'threads'}-panel`} aria-labelledby={`${tabsId}-threads-tab`} hidden={contentView !== 'threads'}>
        {contentView === 'threads' && renderNeedsMe()}
        {contentView === 'threads' && renderMatchingBotChats()}
        {/* Cards render only while the tab shows (or is coming in), so a change to the list does not redraw a hidden copy
            of it; and only the cards in view, as Archived draws its own (ArchivedList). */}
        {(contentView === 'threads' || sidebarView === 'threads') && feedRows.length > 0 ? (
          <ArchivedList
            threads={feedRows}
            renderRow={(thread) => renderThreadRow(thread, { root: true, layout: 'card' })}
            scrollRef={scrollRef}
            keepIds={feedKeepIds}
            revealId={heldOpenId ?? undefined}
            className={FEED_LIST_CLASS}
            listProps={feedListProps}
          />
        ) : (
          <div className={FEED_LIST_CLASS} {...feedListProps}>
            {(contentView === 'threads' || sidebarView === 'threads') && feedThreads.length === 0 && !(hasQuery && (matchingBotChats.length > 0 || archivedThreads.length > 0)) && (
              <div className="threads-sidebar-empty">{filtering ? 'No matching threads' : 'No threads'}</div>
            )}
          </div>
        )}
      </div>

      <div className="threads-sidebar-section threads-sidebar-section-chats" role="tabpanel" id={`${tabsId}-chats-panel`} aria-labelledby={`${tabsId}-chats-tab`} hidden={contentView !== 'chats'}>
        {contentView === 'chats' && <ChatsSidebar />}
      </div>

      </div>

      {/* Outside the scroll, so it stays in view however far the list is scrolled. */}
      {contentView === 'threads' && renderWorking()}

      {/* The same footer under Projects and Threads: one "Archived" disclosure; the whole heading opens and closes it.
          Auto-opens while searching when archived threads match, while still letting an explicit click collapse it. */}
      {(() => {
        const searchAutoArchived = hasQuery && !filterArchived && archivedThreads.length > 0
        const showArchived = searchAutoArchived ? (searchArchivedOpen ?? true) : archivedExpanded
        return (
      <div ref={footerRef} className="threads-sidebar-footer" hidden={footerHidden}>

        <section className={`threads-sidebar-section threads-sidebar-section-archived${showArchived ? ' expanded' : ' collapsed'}`} aria-label="Archived">

          <div className="threads-sidebar-heading">
            <button
              ref={archivedHeadingRef}
              type="button"
              className="threads-sidebar-heading-toggle"
              onClick={() => {
                // How far below the footer's top the list starts: its motion is capped to the room under it (threads-sidebar.css).
                const footer = footerRef.current
                const heading = archivedHeadingRef.current?.parentElement
                if (footer && heading) footer.style.setProperty('--threads-sidebar-archived-head', `${heading.getBoundingClientRect().bottom - footer.getBoundingClientRect().top}px`)
                if (searchAutoArchived) setSearchArchivedOpen(!showArchived)
                else setArchivedExpanded((expanded) => !expanded)
              }}
              aria-expanded={showArchived}
            >
              <Archive size={14} strokeWidth={2} className="threads-sidebar-archived-icon" aria-hidden="true" />
              <span>Archived</span>
              {archivedThreads.length > 0 && <span className="threads-sidebar-archived-count">{archivedThreads.length}</span>}
              <ChevronRight size={12} strokeWidth={2} className="threads-sidebar-archived-chevron" aria-hidden="true" />
            </button>
          </div>

          {/* Built only while open, and only the cards in view (ArchivedList). A long list opens at once: its height
              motion would lay out the footer on every frame. */}
          <div ref={archivedScrollRef} className="threads-sidebar-archived-scroll">
          <Collapse open={showArchived} itemCount={archivedThreads.length} animate={sidebarAnimations && archivedThreads.length <= COLLAPSE_LONG_LIST}>
            {archivedThreads.length === 0 ? (
              <div className="threads-sidebar-tree threads-sidebar-thread-feed threads-sidebar-archived-list">
                <div className="threads-sidebar-empty">No archived threads</div>
              </div>
            ) : (
              <ArchivedList
                threads={archivedThreads}
                renderRow={(thread) => renderThreadRow(thread, { root: true, layout: 'card' })}
                scrollRef={archivedScrollRef}
                keepIds={[
                  ...(contextMenu?.target.type === 'thread' && !contextMenu.inNeedsMe ? [contextMenu.target.id] : []),
                  ...(renaming?.type === 'thread' && !renaming.inNeedsMe ? [renaming.id] : []),
                ]}
                revealId={openSubagentParentId ?? activeThreadId ?? undefined}
              />
            )}
          </Collapse>
          </div>

        </section>

      </div>
        )
      })()}

      {deleteRequest && (
        <DeleteArchivedDialog
          request={deleteRequest}
          onConfirm={() => void confirmDelete()}
          onCancel={cancelDelete}
        />
      )}

      <ProfileSwitcher onSwitched={(profile) => useAppStore.getState().activateProfile(profile.id)} />

      {contextMenu && (

        <ThreadsContextMenu

          x={contextMenu.x}

          y={contextMenu.y}

          target={contextMenu.target}

          onClose={closeContextMenu}

          onPin={handlePin}

          onArchive={handleArchive}

          onRegenerateTitle={() => void handleRegenerateTitle()}
          regeneratingTitle={regeneratingTitleIds.has(contextMenu.target.id)}

          onRename={handleRename}

          onRemove={handleRemove}
          onProjectSettings={contextMenu.target.type === 'project' ? showProjectSettings : undefined}
          onTrustGitSettings={handleTrustGitSettings}
          onNewThread={handleNewProjectThread}
          newThreadRefused={menuGroup && startRefused(menuGroup)}
          onNewThreadFromPullRequest={handleNewThreadFromPullRequest}
          pullRequestRefused={cannotRunOn(menuGroup?.project.node)?.reason}
          reveal={projectFileManager(contextMenu.target)}
          onCopyPath={contextMenu.target.path ? handleCopyPath : undefined}
          onCopyReference={contextMenu.target.type === 'thread' ? handleCopyReference : undefined}

          onSetExpiry={(ms) => void handleSetExpiry(ms)}
          onDeleteAllArchived={archivedThreads.length > 0 ? handleDeleteAllArchived : undefined}
          onHideBotThreads={contextMenu.target.type === 'project' && botThreadsOfProject(contextMenu.target.id).length > 0 ? handleHideProjectBotThreads : undefined}
          onMute={contextMenu.target.type === 'thread' && !contextMenu.target.archived ? handleMute : undefined}
          onHide={contextMenu.target.type === 'thread' && !contextMenu.target.archived ? handleHide : undefined}

        />

      )}

      {tabMenu && <ThreadsTabMenu x={tabMenu.x} y={tabMenu.y} onClose={closeTabMenu} onHideAllBotThreads={handleHideAllBotThreads} />}
      {draftMenu && <UnsentChatMenu x={draftMenu.x} y={draftMenu.y} onClose={closeDraftMenu} onDiscard={handleDiscardDraft} />}

      {pullRequestProject && (
        <StartFromPullRequestDialog
          projectId={pullRequestProject.id}
          projectName={pullRequestProject.name}
          onClose={() => setPullRequestProject(null)}
        />
      )}

      {hoverCardShown && (
        <ThreadHoverCard thread={hoverCardShown} project={projects.find((project) => project.id === hoverCardShown.projectId)} anchorRef={hoverCardAnchor} />
      )}

    </aside>

  )

}
