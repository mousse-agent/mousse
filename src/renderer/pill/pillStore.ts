import { create } from 'zustand'
import { DEFAULT_PILL_SETTINGS, type PillContentBounds, type PillSize, type PillSizeRequest } from '../../shared/pill'
import { placePill } from '../../shared/pillPlacement'
import type { MousseSettings } from '../../shared/settings'
import { botIdToStore, botListGroups, type PillBot } from './pillBots'
import { beadBox, botMenuHeight, composerMinHeight, meetingCardSizeRequest, moreMenuHeight, quickChatSizeRequest, restSizeRequest, restToastSizeRequest, sizeKey, type PillMenu } from './pillLayout'

/**
 * What the pill is doing. Each mode shows its own parts, laid out by the page inside the window's fixed frame:
 * - `rest`: the bead; hovered, the capsule with its buttons; the bot list and More above or below it.
 * - `quickChat`: the composer and the reply toast (B3).
 * - `voice`: the voice capsule (C5).
 * - `dictation`: the recorder, in the composer's shape (D2).
 * - `meeting`: the start card beside the bead, then the recording bar in the composer's shape (E5).
 * All five are built.
 */
export type PillMode = 'rest' | 'quickChat' | 'voice' | 'dictation' | 'meeting'

/**
 * The signs the bead carries. Quick chat (B3) sets `working`, `waiting` (an open question or approval in the pill's
 * thread: "Waiting for you") and `replyReady`; meeting notes (E5) sets `recording`.
 */
export interface PillSigns {
  working: boolean
  waiting: boolean
  replyReady: boolean
  recording: boolean
}

export const NO_SIGNS: PillSigns = { working: false, waiting: false, replyReady: false, recording: false }

/** The `settings.pill` fields the bead reads, with their defaults. */
export interface PillLook {
  botId: string | null
  size: PillSize
  restOpacity: number
  /** How long a finished reply's toast stays with nobody on it. */
  toastSeconds: number
}

/**
 * The heights of what the pill draws beside the bead, measured as they change: Quick chat's composer, the reply
 * toast (0 while none shows) and meeting notes' start card (0 while it is closed).
 */
export interface PillPanel {
  composerHeight: number
  toastHeight: number
  cardHeight: number
}

/**
 * How long the pointer rests on the bead before its buttons open, and how long it stays off the pill before they close,
 * in ms. A pass across the pill or a brief slip off its edge then changes nothing: the buttons do not flicker.
 */
export const HOVER_OPEN_DELAY = 130
export const HOVER_CLOSE_DELAY = 280

/** The hover buttons before More: Quick chat, Voice chat and Dictate. */
export const MODE_BUTTONS = 3

export interface PillState {
  mode: PillMode
  signs: PillSigns
  hovered: boolean
  menu: PillMenu | null
  look: PillLook
  /** This computer's bots and those of the owner's other computers (`readPillBots`). */
  bots: PillBot[]
  /** The other computers' bots could not be listed just now (`PillBotList.elsewhereUnread`). */
  elsewhereUnread: boolean
  /**
   * The window's fixed frame, as main last returned it: its size and the bead's spot in it, in CSS pixels. Hover, menus,
   * toasts and modes never change it; only the bead's size, the page's zoom and a drag to a screen's edge do.
   */
  frame: PillContentBounds
  panel: PillPanel
  setMode(mode: PillMode): void
  setPanel(panel: Partial<PillPanel>): void
  setSigns(signs: Partial<PillSigns>): void
  setHovered(hovered: boolean): void
  /** The pointer came onto the bead: its buttons open after `HOVER_OPEN_DELAY`, or at once for keyboard focus. */
  hoverIn(now?: boolean): void
  /** The pointer left the pill: the buttons and any menu close after `HOVER_CLOSE_DELAY`, unless it comes back. */
  hoverOut(): void
  /** Opens a menu, or closes it with null or when it is already open. */
  toggleMenu(menu: PillMenu | null): void
  applySettings(settings: MousseSettings): void
  setBots(bots: PillBot[], elsewhereUnread?: boolean): void
  /** Writes `settings.pill.botId` through the daemon (rule 1); the bead shows the bot at once. */
  chooseBot(bot: PillBot): Promise<void>
}

export function pillLookOf(settings: MousseSettings | undefined): PillLook {
  const pill = settings?.pill
  return {
    botId: pill?.botId ?? DEFAULT_PILL_SETTINGS.botId,
    size: pill?.size ?? DEFAULT_PILL_SETTINGS.size,
    restOpacity: pill?.restOpacity ?? DEFAULT_PILL_SETTINGS.restOpacity,
    toastSeconds: pill?.toastSeconds ?? DEFAULT_PILL_SETTINGS.toastSeconds
  }
}

function initialState(): Pick<PillState, 'mode' | 'signs' | 'hovered' | 'menu' | 'look' | 'bots' | 'elsewhereUnread' | 'frame' | 'panel'> {
  const look = pillLookOf(undefined)
  const box = beadBox(look.size)
  return {
    mode: 'rest',
    signs: NO_SIGNS,
    hovered: false,
    menu: null,
    look,
    bots: [],
    elsewhereUnread: false,
    frame: { width: box, height: box, beadX: 0, beadY: 0 },
    panel: { composerHeight: composerMinHeight(look.size), toastHeight: 0, cardHeight: 0 }
  }
}

let hoverTimer: ReturnType<typeof setTimeout> | undefined
function cancelHover(): void {
  clearTimeout(hoverTimer)
  hoverTimer = undefined
}

export const usePillStore = create<PillState>()((set, get) => ({
  ...initialState(),
  setMode: (mode) => {
    cancelHover()
    set({ mode, hovered: false, menu: null })
  },
  setPanel: (panel) => set((state) => ({ panel: { ...state.panel, ...panel } })),
  setSigns: (signs) => set((state) => ({ signs: { ...state.signs, ...signs } })),
  setHovered: (hovered) => {
    cancelHover()
    set({ hovered })
  },
  hoverIn(now = false) {
    cancelHover()
    if (get().hovered) return
    if (now) set({ hovered: true })
    else hoverTimer = setTimeout(() => { hoverTimer = undefined; set({ hovered: true }) }, HOVER_OPEN_DELAY)
  },
  hoverOut() {
    cancelHover()
    if (!get().hovered && get().menu === null) return
    hoverTimer = setTimeout(() => { hoverTimer = undefined; set({ hovered: false, menu: null }) }, HOVER_CLOSE_DELAY)
  },
  toggleMenu: (menu) => set((state) => ({ menu: menu === null || state.menu === menu ? null : menu })),
  applySettings: (settings) => set({ look: pillLookOf(settings) }),
  setBots: (bots, elsewhereUnread = false) => set({ bots, elsewhereUnread }),
  async chooseBot(bot) {
    const before = get().look.botId
    const botId = botIdToStore(bot)
    set((state) => ({ menu: null, look: { ...state.look, botId } }))
    try {
      await window.mousse.settings.set({ pill: { botId } })
    } catch (error) {
      console.error('The pill\'s bot could not be saved:', error)
      // Put the earlier choice back unless a newer one replaced this one meanwhile.
      if (get().look.botId === botId) set((state) => ({ look: { ...state.look, botId: before } }))
    }
  }
}))

/** Resets the store, for tests. */
export function resetPillStore(): void {
  cancelHover()
  usePillStore.setState(initialState())
}

/** The open menu's height: the bot list grows with the bots. */
export function pillMenuHeight(state: Pick<PillState, 'menu' | 'bots'>): number {
  if (state.menu === 'more') return moreMenuHeight()
  const { own, builtIn, elsewhere } = botListGroups(state.bots)
  const groups = [own, builtIn, elsewhere].filter((group) => group.length > 0).length
  return botMenuHeight(state.bots.length, Math.max(groups - 1, 0))
}

/** The room the pill's current state needs around the bead, which the page lays out inside the frame (`pillLayoutIn`). */
export function pillSizeRequest(state: Pick<PillState, 'mode' | 'hovered' | 'menu' | 'look' | 'bots' | 'panel'>): PillSizeRequest {
  const size = state.look.size
  const { composerHeight, toastHeight } = state.panel
  if (state.mode === 'quickChat') return quickChatSizeRequest({ size, composerHeight, toastHeight })
  // Voice chat's bar is the composer's shape, one line high, with Quick chat's toast.
  if (state.mode === 'voice') return quickChatSizeRequest({ size, composerHeight: 0, toastHeight })
  // The dictation recorder is the composer's shape, one line high. Its toast shows once it ends, at rest.
  if (state.mode === 'dictation') return quickChatSizeRequest({ size, composerHeight: 0, toastHeight: 0 })
  // Meeting notes: the start card beside the bead while it is open; then the recording bar, the voice bar's shape, with
  // its notice beside it.
  if (state.mode === 'meeting') {
    const { cardHeight } = state.panel
    return cardHeight > 0 ? meetingCardSizeRequest({ size, cardHeight }) : quickChatSizeRequest({ size, composerHeight: 0, toastHeight })
  }
  const expanded = state.hovered || state.menu !== null
  // A reply toast at rest gives way to an open menu.
  if (toastHeight > 0 && !state.menu) return restToastSizeRequest({ size, expanded, modeButtons: MODE_BUTTONS, toastHeight })
  return restSizeRequest({
    size,
    expanded,
    menu: state.menu,
    modeButtons: MODE_BUTTONS,
    menuHeight: state.menu ? pillMenuHeight(state) : 0
  })
}

/**
 * Where the current state's parts go inside the frame: a box at (`left`, `top`) in the frame, and the parts' layout in
 * that box (`content`, as main once returned it for a window of that size). The side with more room, as main chose it,
 * and the bead at its frame spot whatever the state. At a fractional `ratio` the box's edges are on whole device pixels.
 */
export function pillLayoutIn(frame: PillContentBounds, request: PillSizeRequest, ratio = 1): { left: number; top: number; content: PillContentBounds } {
  const area = { x: 0, y: 0, width: frame.width, height: frame.height, scaleFactor: ratio }
  const { bounds, content } = placePill({ x: frame.beadX, y: frame.beadY }, request, [area])
  return { left: bounds.x, top: bounds.y, content }
}

/**
 * Sends main the bead's size, and again when the page's zoom changes, and keeps the frame main returns and any frame
 * main sends after a drag to a screen's edge. Nothing else the pill shows asks main for anything: the window stays put.
 */
export function startPillSizing(
  resize: (size: PillSizeRequest) => Promise<PillContentBounds>,
  onFrame?: (cb: (frame: PillContentBounds) => void) => () => void
): () => void {
  let sentKey: string | null = null
  let sequence = 0
  const sync = (state: PillState) => {
    const box = beadBox(state.look.size)
    const request: PillSizeRequest = { layout: 'bead', width: box, height: box, beadSize: box }
    const key = sizeKey(request)
    if (key === sentKey) return
    sentKey = key
    const mine = ++sequence
    void resize(request).then((frame) => {
      if (mine === sequence) usePillStore.setState({ frame })
    }).catch((error: unknown) => {
      if (mine === sequence) sentKey = null
      console.error('Pill size could not be applied:', error)
    })
  }
  sync(usePillStore.getState())
  const unsubscribe = usePillStore.subscribe(sync)
  const stopFrame = onFrame?.((frame) => usePillStore.setState({ frame }))
  // Main sizes the frame for the page's zoom, which can change under the same request (the main window's zoom reaches
  // this page when both share a host), so a new pixel ratio asks again.
  let ratio: MediaQueryList | undefined
  const onRatio = () => {
    watchRatio()
    sentKey = null
    sync(usePillStore.getState())
  }
  const watchRatio = () => {
    ratio?.removeEventListener('change', onRatio)
    ratio = window.matchMedia?.(`(resolution: ${window.devicePixelRatio}dppx)`)
    ratio?.addEventListener('change', onRatio)
  }
  watchRatio()
  return () => {
    unsubscribe()
    stopFrame?.()
    ratio?.removeEventListener('change', onRatio)
  }
}
