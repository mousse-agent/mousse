import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { shownServiceThread } from '../../lib/newChats'
import { useAppStore } from '../../stores/appStore'
import { CORNER_CARD_WIDTH } from '../../lib/cornerCardWidth'
import { chatColumnWidth, useChatWidth } from '../../lib/chatWidth'
import { useDialogFocus } from '../ui/Modal'
import { ActionsSection } from './ActionsSection'
import { DeviceSection } from './DeviceSection'
import { GitSection } from './GitSection'
import { LineageSection } from './LineageSection'
import { ScheduledJobsSection } from './ScheduledJobsSection'
import { StartedThreadsSection } from './StartedThreadsSection'
import { TodoSection } from './TodoSection'
import {
  sideCardFitsThreadWidth,
  sideCardReservedWidth,
  threadsSidebarReservedWidth,
  threadViewWidth,
  useSideCardCanPeek,
  useSideCardMode,
  useSideCardVisible
} from './sideCardLogic'
import { useSideCardPeek } from './useSideCardPeek'
import { useSideCardPresence } from './useSideCardPresence'
import './sideCard.css'

interface SideCardSectionsProps {
  /** The chat on screen by its own id, for its draft; `threadId` is null while the service does not have it. */
  chatId: string | null
  threadId: string | null
  projectId: string | null
}

/** The card's sections, in order. */
export function SideCardSections({ chatId, threadId, projectId }: SideCardSectionsProps) {
  return (
    <>
      <DeviceSection threadId={chatId} projectId={projectId} />
      <TodoSection threadId={threadId} projectId={projectId} />
      <GitSection threadId={threadId} projectId={projectId} />
      <ActionsSection threadId={chatId} projectId={projectId} />
      <ScheduledJobsSection threadId={threadId} projectId={projectId} />
      <LineageSection threadId={threadId} projectId={projectId} />
      <StartedThreadsSection threadId={threadId} projectId={projectId} />
    </>
  )
}

/**
 * Floating card on the right of the thread view. Render it inside the thread
 * pane, within the workspace: its layer fills that pane, and the workspace is
 * measured to decide whether there is room. Opening the app panel fades the card
 * out in place instead of letting it jump into the narrower pane.
 *
 * Docked, the card writes `--side-card-reserved` (px) on the pane so the
 * conversation column and the composer step aside for it while the scroller
 * keeps the pane's full width. In a thread area too narrow for that the same
 * card is an overlay: it slides in over the conversation with a scrim, takes
 * focus, closes on Escape or a click on the scrim, and reserves nothing.
 *
 * Closed, it slides in over the conversation while the pointer rests at the right edge (`useSideCardPeek`), drawn as
 * the overlay but with no scrim and without taking focus.
 *
 * Before the window's profile is known (the warm start) the card's room is kept as it will be, so the conversation
 * column has its final width from the first frame; the card itself, whose sections read the service, shows once the
 * profile is known.
 */
export function ThreadSideCard() {
  const visible = useSideCardVisible()
  const profileReady = useAppStore((s) => s.profileReady)
  const overlay = useSideCardMode() === 'overlay'
  const canPeek = useSideCardCanPeek()
  const mainAreaOpen = useAppStore((s) => s.mainAreaOpen)
  const setSideCardFits = useAppStore((s) => s.setSideCardFits)
  const chatId = useAppStore((s) => s.activeThreadId)
  const threadId = useAppStore(shownServiceThread)
  const projectId = useAppStore((s) => s.threads.find((thread) => thread.id === s.activeThreadId)?.projectId ?? null)

  const layerRef = useRef<HTMLDivElement>(null)
  const cardRef = useRef<HTMLElement>(null)
  // The thread view's width with the app panel closed: the whole workspace less
  // the threads sidebar that stays beside it. Opening the panel narrows the aside
  // the card sits in, so the aside says nothing about whether the card fits; the
  // workspace holds still and keeps reporting while the panel is open.
  const threadsReserved = useAppStore((s) => threadsSidebarReservedWidth(s.threadsSidebarOpen, s.threadsSidebarWidth))
  const [workspaceWidth, setWorkspaceWidth] = useState<number | null>(null)
  const threadWidth = workspaceWidth === null ? null : threadViewWidth(workspaceWidth, threadsReserved)

  // The first reading lands before the first paint, so a wide window shows the
  // card at launch without waiting for the observer and a narrow one never flashes it.
  useLayoutEffect(() => {
    const workspace = layerRef.current?.closest<HTMLElement>('.app-workspace')
    if (!workspace) return
    // Zero means the workspace is hidden (Scheduled, Channels), not narrow.
    const measure = (width: number) => {
      if (width > 0) setWorkspaceWidth(width)
    }
    measure(workspace.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      measure(entries[entries.length - 1]?.contentRect.width ?? 0)
    })
    observer.observe(workspace)
    return () => observer.disconnect()
  }, [])

  // Whether the width is enough lives in the store so the title-bar button can share it.
  useLayoutEffect(() => {
    if (threadWidth !== null) setSideCardFits(sideCardFitsThreadWidth(threadWidth))
  }, [threadWidth, setSideCardFits])

  // The launch cascade (measure, then present) happens within the first frame
  // and skips the fade-in; everything after it fades.
  const [launched, setLaunched] = useState(false)
  useEffect(() => {
    const frame = requestAnimationFrame(() => setLaunched(true))
    return () => cancelAnimationFrame(frame)
  }, [])

  const peeking = useSideCardPeek(canPeek && profileReady, cardRef)
  const { mounted, shown, reserved } = useSideCardPresence((visible || peeking) && profileReady, launched)
  // A peek keeps its look while it slides out.
  const peekedRef = useRef(false)
  if (visible) peekedRef.current = false
  else if (peeking) peekedRef.current = true
  const floating = overlay || peekedRef.current
  // A card wanted but not in the layout yet (the warm start, or the update before its fade-in starts) already has its
  // room, so the column never steps back in between.
  const keepsRoom = reserved || (visible && !mounted)

  // Written on the pane, not passed up: the width follows the window while it is
  // resized, and nothing above the pane needs to render for it.
  const columnWidth = chatColumnWidth(useChatWidth())
  const cardRoom = !floating && threadWidth !== null ? sideCardReservedWidth(threadWidth, columnWidth) : 0
  const reservedWidth = keepsRoom ? cardRoom : 0
  // The panel's slide, in or out, passes the column's place beside the card, and the column stays there until the panel
  // reaches it. Opening, that is while the card fades out.
  const besideRoom = keepsRoom || (mounted && mainAreaOpen) ? cardRoom : 0
  useLayoutEffect(() => {
    const pane = layerRef.current?.parentElement
    if (!pane) return
    // The widths the composer and the transcript will have beside the card: the pane has a margin at its right edge, and
    // the transcript also gives up its scrollbar. Read here, before anything is written, as the panel starts to move.
    const beside = threadWidth !== null && besideRoom > 0
      ? threadWidth - (parseFloat(getComputedStyle(pane).marginRight) || 0) - besideRoom
      : null
    const transcript = beside === null ? null : pane.querySelector<HTMLElement>('.an-message-list')
    const scrollbar = transcript ? transcript.offsetWidth - transcript.clientWidth : 0
    pane.style.setProperty('--side-card-reserved', `${reservedWidth}px`)
    pane.style.setProperty('--side-card-column-width', beside === null ? '' : `${beside}px`)
    pane.style.setProperty('--side-card-scrollbar', `${scrollbar}px`)
  }, [reservedWidth, besideRoom, threadWidth])
  useLayoutEffect(() => {
    const pane = layerRef.current?.parentElement
    return () => {
      pane?.style.removeProperty('--side-card-reserved')
      pane?.style.removeProperty('--side-card-column-width')
      pane?.style.removeProperty('--side-card-scrollbar')
      pane?.removeAttribute('data-side-card-launch')
    }
  }, [])
  // The room kept at launch is there in the first frame, with no slide: the conversation (the warm start's) may have
  // been laid out a moment before this card measured, which would start the column's width transition.
  useLayoutEffect(() => {
    const pane = layerRef.current?.parentElement
    if (!pane) return
    if (launched) pane.removeAttribute('data-side-card-launch')
    else pane.setAttribute('data-side-card-launch', '')
  }, [launched])

  const closeOverlay = useCallback(() => useAppStore.getState().setSideCardOverlayOpen(false), [])
  // Focus moves into the overlay once it has faded in and returns to the control that opened it
  // when it starts to fade out. Docked, the card is a plain part of the page.
  const dialog = overlay && visible
  useDialogFocus(cardRef, dialog && shown, closeOverlay)
  // The dialog helper lands on the first control, which would show the focus fill on a row the user
  // did not pick. The card itself takes focus instead; Tab moves on to its first control.
  useEffect(() => {
    if (dialog && shown) cardRef.current?.focus({ preventScroll: true })
  }, [dialog, shown])

  // Pin the layer to the full thread width so the fading card stays where it was.
  // The aside lifts above the incoming app panel while a card is mounted there
  // (see the .sidebar rule in sideCard.css), so the pinned card is not painted under it.
  const pinned = mainAreaOpen && threadWidth !== null
  return (
    <div
      ref={layerRef}
      className={`thread-side-card-layer${floating ? ' thread-side-card-layer--overlay' : ''}`}
      style={{ '--side-card-width': `${CORNER_CARD_WIDTH}px`, ...(pinned ? { right: 'auto', width: threadWidth } : {}) } as CSSProperties}
    >
      {mounted && overlay && !peekedRef.current && (
        <div className="thread-side-card-scrim" data-shown={shown} aria-hidden="true" onClick={closeOverlay} />
      )}
      {mounted && (
        <section
          ref={cardRef}
          data-mousse="side-card"
          className="thread-side-card"
          aria-label="Thread details"
          role={dialog ? 'dialog' : undefined}
          tabIndex={dialog ? -1 : undefined}
          data-shown={shown}
          inert={!shown}
        >
          <SideCardSections chatId={chatId} threadId={threadId} projectId={projectId} />
        </section>
      )}
    </div>
  )
}
