import { useEffect, useId, useMemo, useRef, useState, type FocusEvent, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from 'react'
import { Bot, MessageSquare } from '../lib/icons'
import { UNKNOWN_COMPUTER_NAME, UNPLACED_THREAD_TEXT, linkedThreadIdHere, threadComputerState, unplacedNode, useComputers, type Computer } from '../lib/computers'
import { FloatingPortal, useFloatingPosition } from '../lib/floatingLayer'
import { groupFolderMissing, groupProjects } from '../lib/projectGroups'
import { projectHues } from '../lib/projectHues'
import { useReplyPreviews } from '../lib/replyPreviewSetting'
import { useThreadProjectColors } from '../lib/threadProjectColorsSetting'
import { useThreadsAwaitingApproval } from '../hooks/useThreadsAwaitingApproval'
import { useAppStore } from '../stores/appStore'
import { openLinkedThread, threadMissingText, threadUnreachableText } from '../utils/chatLinks'
import { isBotStartedThread, isSubagentOfActiveThread, openSubagentThread, showBotSideThread } from '../lib/sideThreadActions'
import { useThreadRefTarget, useUnlistedThread, type UnlistedThread } from '../lib/unlistedThreads'
import { showToast } from './ui/Toast'
import { ThreadCardBody } from './ThreadsSidebar'
import { ThreadModelIcon } from './ThreadRowDetails'
import { threadLinkStatus, type ThreadLinkStatus } from '../../shared/threadAttention'
import { useThreadRefMenu } from './ThreadRefMenu'
import { lastMessageFailure } from '../../shared/setupFailure'
import { threadLink } from '../../shared/threadLink'
import { threadPullRequestsOf } from '../../shared/pullRequests'
import { parseQualifiedId } from '../../shared/threadRef'
import { parseRef } from '../../shared/ref'
import type { Thread, ThreadActivityState, TurnPhase } from '../../shared/types'
import '../styles/threads-sidebar.css'
import '../styles/threadChip.css'

/** How long the pointer rests on a link before its card opens. */
const CARD_OPEN_DELAY_MS = 350

/**
 * What a thread chip shows of its thread. `listed`: this window lists it (with its status, `threadLinkStatus`, and whether
 * it is archived, which the link only hints at: an archived thread still shows how its latest run ended). `offline` and
 * `not-shared`: it runs on another computer that is not connected, or no longer shares its threads with this one (a row
 * of the merged lists says so, or, for a thread the window never listed, the device list). `missing`: not listed here,
 * and its service says it no longer has it, so deleted. `unknown`: not listed here, and its service has not said yet
 * (`useUnlistedThread`), or could not: a plain link, never deleted or archived. `unplaced`: an older link that names its
 * computer by an id this computer doesn't know (`unplacedNode`), for a thread it lists nowhere: it can't tell which
 * computer that is, and says so, never that a computer is not connected.
 */
export type ThreadChipState =
  | { kind: 'listed'; title: string; status: ThreadLinkStatus; archived: boolean }
  | { kind: 'offline' | 'not-shared'; title?: string; computer: string }
  | { kind: 'missing' }
  | { kind: 'unknown'; checking: boolean }
  | { kind: 'unplaced' }

/** The words a chip says for a thread's status; a quiet thread says nothing. */
const STATUS_WORDS: Record<ThreadLinkStatus, string | null> = {
  working: 'Working',
  waiting: 'Waiting',
  approval: 'Needs you',
  question: 'Needs you',
  paused: 'Paused',
  done: 'Done',
  failed: 'Failed',
  quiet: null
}

/**
 * The state of the chip for `threadId`, from what this window holds: the thread's row if it lists one, its activity
 * and the phase of its latest turn, whether other rows of its computer say that computer stopped sharing
 * (`notSharing`), and the computers. For a thread it does not list, `lookup` is what its service said of it: the thread
 * it still has reads as listed, and only one it no longer has is `missing`.
 */
export function threadChipState(
  threadId: string,
  listed: Thread | undefined,
  activity: ThreadActivityState | undefined,
  notSharing: boolean,
  computers: Readonly<Record<string, Computer>>,
  lastPhase?: TurnPhase,
  lookup?: UnlistedThread | null,
  unplaced = false
): ThreadChipState {
  const thread = listed ?? (lookup?.kind === 'found' ? lookup.thread : undefined)
  const node = thread?.node ?? parseQualifiedId(threadId)?.node
  const computer = node ? computers[node] : undefined
  const computerName = computer?.name ?? UNKNOWN_COMPUTER_NAME
  if (thread) {
    const title = thread.name.trim() || 'Untitled thread'
    const reach = node ? threadComputerState(thread, computer) : 'online'
    if (reach !== 'online') return { kind: reach, title, computer: computerName }
    return { kind: 'listed', title, status: threadLinkStatus(activity, lastPhase, false, lastMessageFailure(thread) !== undefined, thread.lastRun), archived: thread.archivedAt !== undefined }
  }
  if (node) {
    if (unplaced) return { kind: 'unplaced' }
    // Not listed, but its computer's other rows say it stopped sharing, or the device list says it is not connected.
    if (notSharing) return { kind: 'not-shared', computer: computerName }
    if (!computer || !computer.online) return { kind: 'offline', computer: computerName }
  }
  return lookup?.kind === 'gone' ? { kind: 'missing' } : { kind: 'unknown', checking: lookup?.kind !== 'unknown' }
}

/** What the link's state says: its tooltip, and read as part of its name. */
function stateWords(state: ThreadChipState): string | null {
  switch (state.kind) {
    case 'listed': {
      const words = STATUS_WORDS[state.status]
      if (!state.archived) return words
      return words ? `${words}, archived` : 'Archived'
    }
    case 'offline':
      return `${state.computer} is offline`
    case 'not-shared':
      return `${state.computer} is not sharing`
    case 'missing':
      return 'Deleted'
    case 'unplaced':
      return 'its computer isn’t known here'
    case 'unknown':
      return null
  }
}

/** The card's last line, for a thread its status does not cover: archived, or its computer is away. */
function cardNote(state: ThreadChipState): string | null {
  if (state.kind === 'listed') return state.archived ? 'Archived' : null
  return stateWords(state)
}

/** Keyboard focus, not the focus a click gives: only that opens the card. */
function focusVisible(element: Element): boolean {
  try {
    return element.matches(':focus-visible')
  } catch {
    return true
  }
}

/**
 * A thread link's hover card: the thread as its card in the Threads tab reads (`ThreadCardBody`), with the project,
 * the status its link shows (the spinner while it works) and how long ago, the title and the latest reply. It only
 * shows: the pointer passes through it, so it never takes a click from the link or the text around it.
 */
function ThreadLinkCard({ id, thread, note, anchorRef }: { id: string; thread: Thread; note: string | null; anchorRef: RefObject<HTMLElement | null> }) {
  const content = useRef<HTMLDivElement>(null)
  const projects = useAppStore((state) => state.projects)
  const approvals = useThreadsAwaitingApproval()
  const activity = useAppStore((state) => state.threadActivity[thread.id])
  const lastPhase = useAppStore((state) => state.turnStates[thread.id]?.phase)
  const status = threadLinkStatus(activity, lastPhase, approvals.has(thread.id), lastMessageFailure(thread) !== undefined, thread.lastRun)
  const projectColors = useThreadProjectColors()
  const replyPreviews = useReplyPreviews()
  const { group, hue } = useMemo(() => {
    const { groups, groupOf } = groupProjects(projects)
    const groupId = thread.projectId ? groupOf.get(thread.projectId) ?? thread.projectId : undefined
    const found = groups.find((entry) => entry.id === groupId)
    const hues = found && projectColors !== 'off' ? projectHues(groups.map((entry) => ({ id: entry.id, createdAt: entry.project.createdAt }))) : undefined
    return { group: found, hue: found ? hues?.get(found.id) : undefined }
  }, [projects, thread.projectId, projectColors])
  const style = useFloatingPosition({ open: true, anchorRef, contentRef: content, placement: 'above-start', gap: 6 })
  return (
    <FloatingPortal>
      <div ref={content} id={id} role="tooltip" className="thread-chip-card" style={style}>
        <ThreadCardBody
          thread={thread}
          projectName={group?.project.name}
          project={group?.project}
          folderMissing={groupFolderMissing(group)}
          hue={hue}
          threadId={thread.id}
          liveActivity
          awaitsApproval={approvals.has(thread.id)}
          isRenaming={false}
          renamingName=""
          isGeneratingTitle={false}
          fullTitle={thread.name}
          onRename={() => {}}
          onCancelRename={() => {}}
          preview={replyPreviews ? thread.lastReply : undefined}
          pullRequests={threadPullRequestsOf(thread)}
          statusWithAge
          linkStatus={status}
        />
        {note && <span className="thread-chip-card-note">{note}</span>}
      </div>
    </FloatingPortal>
  )
}

/** What a click says when the thread cannot be opened. */
function unreachableText(state: ThreadChipState, threadId: string): string {
  if (state.kind === 'offline') return `${state.computer} is not connected, so this thread cannot be opened now.`
  if (state.kind === 'not-shared') return `${state.computer} no longer shares its threads with this computer.`
  if (state.kind === 'unplaced') return UNPLACED_THREAD_TEXT
  if (state.kind === 'unknown') return state.checking ? '' : `${threadUnreachableText(threadId)} Click to try again.`
  return threadMissingText(threadId)
}

/**
 * A link to a Mousse thread, drawn as text: a small icon tinted by the thread's status, then its title (or the
 * link's own text). Resting the pointer on it, or keyboard focus, shows the thread's card (`ThreadLinkCard`). A click
 * switches the main view to the thread in this window, and Back returns (the thread history records the switch). A
 * thread this window does not list is read from its service (`useUnlistedThread`): one it still has reads and opens as
 * a listed one, and one that cannot be opened says why instead: deleted, or on a computer that is not connected or not
 * sharing.
 */
export function ThreadChip({ threadId: written, label, botId, sender, modelIcon = false }: {
  threadId: string
  label?: ReactNode
  botId?: string
  sender?: { title?: string }
  /** Lead with the thread's provider logo instead of the status-tinted link icon (a row that says the status in words). */
  modelIcon?: boolean
}) {
  // A reference (`cmp_<computer>:<id>`) is read by the id it resolves to here; the click still opens the reference.
  const isRef = parseRef(written) !== undefined
  const linked = useThreadRefTarget(written, isRef)
  // A link written on another computer names this computer's threads with this computer's node: read it by its id here.
  // An older one that names its computer by an id this computer doesn't know is read by its thread's id
  // (`linkedThreadIdHere`).
  const computers = useComputers(parseQualifiedId(linked) !== undefined || isRef)
  const { byNode } = computers
  const threadId = useAppStore((state) => linkedThreadIdHere(linked, computers, state.threads))
  const unplaced = useAppStore((state) => unplacedNode(threadId, computers, state.threads))
  const listed = useAppStore((state) => state.threads.find((entry) => entry.id === threadId))
  const activity = useAppStore((state) => state.threadActivity[threadId])
  const lastPhase = useAppStore((state) => state.turnStates[threadId]?.phase)
  const node = listed?.node ?? parseQualifiedId(threadId)?.node
  const notSharing = useAppStore((state) => !listed && node !== undefined && state.threads.some((entry) => entry.node === node && entry.notShared === true))
  const checkingComputer = !listed && node !== undefined && !byNode[node] && !notSharing && !computers.loaded
  // A thread this window does not list, on a computer it reaches: its service says whether it still has it. Until it
  // answers, or when it cannot, the link is neither live nor deleted.
  const ask = !checkingComputer && threadChipState(threadId, listed, activity, notSharing, byNode, lastPhase, undefined, unplaced).kind === 'unknown'
  const lookup = useUnlistedThread(threadId, ask)
  const thread = listed ?? (lookup?.kind === 'found' ? lookup.thread : undefined)
  const state: ThreadChipState = checkingComputer
    ? { kind: 'unknown', checking: true }
    : threadChipState(threadId, listed, activity, notSharing, byNode, lastPhase, lookup, unplaced)
  const title = 'title' in state && state.title !== undefined ? state.title : null
  const words = stateWords(state)
  const remote = state.kind === 'offline' || state.kind === 'not-shared' || state.kind === 'unplaced'
  const senderTitle = sender ? sender.title || 'Agent thread' : undefined
  const shown = label ?? title ?? senderTitle ?? (remote ? 'A thread on another computer' : 'A thread')
  const name = [typeof label === 'string' ? label : title ?? senderTitle ?? (remote ? 'Thread on another computer' : 'Thread'), words].filter(Boolean).join(', ')
  // A thread its service has not answered for opens too: the click asks again.
  const openable = state.kind === 'listed' || state.kind === 'unknown' || ((state.kind === 'offline' || state.kind === 'not-shared') && title !== null)
  // A thread this window lists has a card; one it does not says why in a plain tooltip.
  const card = thread !== undefined && state.kind !== 'missing'
  const cardId = useId()
  const anchor = useRef<HTMLAnchorElement>(null)
  const timer = useRef<number | undefined>(undefined)
  const [cardOpen, setCardOpen] = useState(false)
  const hideCard = () => { window.clearTimeout(timer.current); setCardOpen(false) }
  useEffect(() => {
    if (!cardOpen) return
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') hideCard() }
    document.addEventListener('keydown', escape)
    window.addEventListener('blur', hideCard)
    return () => { document.removeEventListener('keydown', escape); window.removeEventListener('blur', hideCard) }
  }, [cardOpen])
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const onPointerEnter = (event: PointerEvent<HTMLAnchorElement>) => {
    if (!card || event.pointerType === 'touch') return
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCardOpen(true), CARD_OPEN_DELAY_MS)
  }
  const onFocus = (event: FocusEvent<HTMLAnchorElement>) => {
    if (!card || !focusVisible(event.currentTarget)) return
    window.clearTimeout(timer.current)
    setCardOpen(true)
  }
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()
    hideCard()
    // A reference says why it can't be opened with `resolve`'s own sentence ("This thread was deleted."), from its click.
    if (!openable && !isRef) {
      showToast({ key: 'thread-link-missing', message: unreachableText(state, threadId) })
      return
    }
    if (botId && isBotStartedThread(botId, threadId, thread) && showBotSideThread(botId, threadId, event)) return
    if (!botId && isSubagentOfActiveThread(threadId)) {
      void openSubagentThread(threadId, event, openLinkedThread)
      return
    }
    // A reference opens as a reference, so a thread missing there is named by its computer's sentence.
    openLinkedThread(isRef ? written : threadId)
  }
  // Right-click: Copy reference, to point another chat's agent at this thread.
  const refMenu = useThreadRefMenu(threadId)
  return (
    <>
    <a
      ref={anchor}
      href={threadLink(isRef ? written : threadId)}
      className="thread-chip"
      data-state={state.kind}
      {...(state.kind === 'listed' ? { 'data-status': state.status, ...(state.archived ? { 'data-archived': '' } : {}) } : {})}
      aria-label={openable ? `Open thread ${name}` : name}
      {...(openable ? {} : { 'aria-disabled': true })}
      {...(card || !unreachableText(state, threadId) ? {} : { title: unreachableText(state, threadId) })}
      {...(cardOpen ? { 'aria-describedby': cardId } : {})}
      onPointerEnter={onPointerEnter}
      onPointerLeave={hideCard}
      onFocus={onFocus}
      onBlur={hideCard}
      onClick={onClick}
      {...refMenu.bind}
    >
      {sender ? <span className="thread-chip-icon">
        {thread ? <ThreadModelIcon thread={thread} fallback={<Bot size={12} aria-hidden />} /> : <Bot size={12} aria-hidden />}
      </span> : modelIcon && thread ? <span className="thread-chip-icon">
        <ThreadModelIcon thread={thread} fallback={<MessageSquare size={12} strokeWidth={2} aria-hidden="true" />} />
      </span> : <MessageSquare size={12} strokeWidth={2} aria-hidden="true" className="thread-chip-icon" />}
      <span className="thread-chip-title">{shown}</span>
    </a>
    {cardOpen && card && <ThreadLinkCard id={cardId} thread={thread} note={cardNote(state)} anchorRef={anchor} />}
    {refMenu.menu}
    </>
  )
}
