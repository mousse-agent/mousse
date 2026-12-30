import { shouldCloseSideCardOverlay, useAppStore } from '../../stores/appStore'
import { useChatsStore } from '../../stores/chatsStore'
import { CORNER_CARD_WIDTH } from '../../lib/cornerCardWidth'
import { botThreadShownNow, useShownBotThread } from '../../lib/botThread'

/**
 * Narrowest thread area (px) that still docks the side card beside the
 * conversation. Below this the card would crowd the conversation column,
 * so it opens as an overlay instead.
 */
export const SIDE_CARD_MIN_THREAD_WIDTH = 1000

/** The docked card's width plus the 12px gutter on its left; it sits flush with the pane's right edge. */
const SIDE_CARD_SPACE = CORNER_CARD_WIDTH + 12

/** The conversation column at the default Chat width (736px of text plus its gutters). */
const NORMAL_COLUMN_WIDTH = 784

export interface SideCardVisibilityInput {
  sideCardOn: boolean
  mainAreaOpen: boolean
  settingsOpen: boolean
  usageOpen: boolean
  scheduledOpen: boolean
  sidebarMode: 'projects' | 'chats'
  /** The overlay is open. Only counts in overlay mode; it is never persisted. */
  sideCardOverlayOpen: boolean
  /** The measured full-width thread area has room for the card. Null until the first measurement. */
  sideCardFits: boolean | null
  /** A bot's thread shows in its chat pane: Chats is on screen, but it shows a thread, so the card may too. */
  botThreadShown?: boolean
}

/** Why the card cannot appear right now, as opposed to merely being switched off. */
export type SideCardUnavailableReason = 'view'

/** How the card shows: beside the conversation, or over it when the thread area is too narrow. */
export type SideCardMode = 'docked' | 'overlay'

export interface SideCardState {
  visible: boolean
  mode: SideCardMode
  /** Set when the title-bar button has nothing to bring back; null when a click can show or hide the card. */
  unavailable: SideCardUnavailableReason | null
}

/**
 * One answer for the card and its title-bar button. The card needs a view that
 * shows a thread (not Settings, Usage, Scheduled or Chats). Within
 * that, a thread area wide enough docks it: it shows when switched on and the
 * app panel is closed. A narrower one opens it as an overlay, which shows only
 * while `sideCardOverlayOpen` is set, so a narrow window never opens it by
 * itself. An open app panel does not make the card unavailable: the button
 * closes the panel and brings the card back. Until the width is measured the
 * card stays hidden and docked, and the button is not disabled for it.
 */
export function deriveSideCardState(input: SideCardVisibilityInput): SideCardState {
  const mode: SideCardMode = input.sideCardFits === false ? 'overlay' : 'docked'
  const viewBlocked = input.settingsOpen
    || input.usageOpen
    || input.scheduledOpen
    || (input.sidebarMode === 'chats' && !input.botThreadShown)
  if (viewBlocked) return { visible: false, mode, unavailable: 'view' }
  // Unmeasured never flashes the card; the first measurement lands before the first paint.
  if (input.sideCardFits === null) return { visible: false, mode, unavailable: null }
  const wanted = mode === 'overlay' ? input.sideCardOverlayOpen : input.sideCardOn
  return { visible: wanted && !input.mainAreaOpen, mode, unavailable: null }
}

/** Whether a thread area of this width has room for the card beside the conversation. */
export function sideCardFitsThreadWidth(width: number): boolean {
  return width >= SIDE_CARD_MIN_THREAD_WIDTH
}

/**
 * Width (px) the conversation column gives up on the right for the docked card:
 * none while the centered column (`columnWidth`, Infinity when it fills the pane)
 * clears the card, growing as the area narrows, and never more than the card and
 * its gutters. The overlay reserves nothing.
 */
export function sideCardReservedWidth(threadWidth: number, columnWidth = NORMAL_COLUMN_WIDTH): number {
  return Math.max(0, Math.min(columnWidth + 2 * SIDE_CARD_SPACE - threadWidth, SIDE_CARD_SPACE))
}

/** The threads sidebar's 1px resizer sits inside its reserved width. */
const THREADS_SIDEBAR_RESIZER_WIDTH = 1

/** Width the threads sidebar takes beside the thread view while it is open; it slides, so this is the end state. */
export function threadsSidebarReservedWidth(open: boolean, width: number): number {
  return open ? width + THREADS_SIDEBAR_RESIZER_WIDTH : 0
}

/**
 * Width the thread view has when the app panel is closed: the whole workspace
 * less what stays beside it. Null when the workspace is hidden (zero width, as
 * under a rail page) or nothing would be left, which says nothing about fit.
 */
export function threadViewWidth(workspaceWidth: number, reservedBesideThread: number): number | null {
  const width = workspaceWidth - reservedBesideThread
  return workspaceWidth > 0 && width > 0 ? width : null
}

/** Tooltip for the title-bar button; explains a disabled button, otherwise just names it. */
export function sideCardButtonTitle(unavailable: SideCardUnavailableReason | null): string {
  if (unavailable === 'view') return 'Open a thread to show thread details'
  return 'Thread details'
}

export interface SideCardToggleState {
  sideCardOn: boolean
  mainAreaOpen: boolean
  sideCardOverlayOpen: boolean
}

/**
 * Title-bar button click. When the card is not showing, the click brings it
 * back (closing the app panel that was in its place); when it is showing, the
 * click hides it and leaves the panel state alone. Docked, that switches the
 * card off; as an overlay it only closes the overlay and leaves the switch
 * alone, so the card docks again when the window widens.
 */
export function nextSideCardToggleState(
  visible: boolean,
  current: SideCardToggleState,
  mode: SideCardMode = 'docked'
): SideCardToggleState {
  if (mode === 'overlay') {
    return visible
      ? { ...current, sideCardOverlayOpen: false }
      : { sideCardOn: current.sideCardOn, mainAreaOpen: false, sideCardOverlayOpen: true }
  }
  if (visible) return { sideCardOn: false, mainAreaOpen: current.mainAreaOpen, sideCardOverlayOpen: false }
  return { sideCardOn: true, mainAreaOpen: false, sideCardOverlayOpen: false }
}

/** Writes a toggle result to the store. The app panel closes first: opening it is what clears the overlay. */
export function applySideCardToggle(next: SideCardToggleState): void {
  const state = useAppStore.getState()
  if (next.mainAreaOpen !== state.mainAreaOpen) state.setMainAreaOpen(next.mainAreaOpen)
  if (next.sideCardOn !== state.sideCardOn) state.setSideCardOn(next.sideCardOn)
  if (next.sideCardOverlayOpen !== state.sideCardOverlayOpen) state.setSideCardOverlayOpen(next.sideCardOverlayOpen)
}

// The overlay closes by `shouldCloseSideCardOverlay`, with the same bot-thread test the card's visibility uses: an app
// change (width, panel, thread, page) is checked against the change, and a chats change (back from a bot's thread to
// its chat) against the app as it is.
useAppStore.subscribe((state, previous) => {
  if (shouldCloseSideCardOverlay(state, previous, botThreadShownNow())) state.setSideCardOverlayOpen(false)
})
useChatsStore.subscribe(() => {
  const state = useAppStore.getState()
  if (shouldCloseSideCardOverlay(state, state, botThreadShownNow())) state.setSideCardOverlayOpen(false)
})

/** Store-backed visibility, shared by the card and its title-bar button. */
export function useSideCardVisible(): boolean {
  const botThreadShown = Boolean(useShownBotThread())
  return useAppStore((state) => deriveSideCardState({ ...state, botThreadShown }).visible)
}

/** Store-backed mode: docked beside the conversation, or an overlay in a narrow thread area. */
export function useSideCardMode(): SideCardMode {
  const botThreadShown = Boolean(useShownBotThread())
  return useAppStore((state) => deriveSideCardState({ ...state, botThreadShown }).mode)
}

/** Store-backed reason the title-bar button is disabled, or null while it works. */
export function useSideCardUnavailable(): SideCardUnavailableReason | null {
  const botThreadShown = Boolean(useShownBotThread())
  return useAppStore((state) => deriveSideCardState({ ...state, botThreadShown }).unavailable)
}

/** Whether resting at the right edge may show the closed card: a thread is on screen, with no app panel at that edge. */
export function useSideCardCanPeek(): boolean {
  const botThreadShown = Boolean(useShownBotThread())
  return useAppStore((state) => {
    const { visible, unavailable } = deriveSideCardState({ ...state, botThreadShown })
    return !visible && unavailable === null && !state.mainAreaOpen
  })
}
