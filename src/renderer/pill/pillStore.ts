import { create } from 'zustand'
import { DEFAULT_PILL_SETTINGS, type PillContentBounds, type PillSize, type PillSizeRequest } from '../../shared/pill'
import type { MousseSettings } from '../../shared/settings'
import { botIdToStore, botListGroups, type PillBot } from './pillBots'
import { beadBox, botMenuHeight, moreMenuHeight, restSizeRequest, sizeKey, type PillMenu } from './pillLayout'

/**
 * What the pill is doing. Each mode shows its own parts and asks main for its own size:
 * - `rest`: the bead; hovered, the capsule with its buttons; the bot list and More above or below it.
 * - `quickChat`: the composer and the reply toast (B3).
 * - `voice`: the voice capsule (C5).
 * - `dictation`: the dictation capsule (D2).
 * - `meeting`: the meeting card and the recording capsule (E5).
 * Only `rest` is built; the others draw as `rest` until their slice adds them.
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
}

export interface PillState {
  mode: PillMode
  signs: PillSigns
  hovered: boolean
  menu: PillMenu | null
  look: PillLook
  /** This profile's bots on this computer (`pillBotsOf`). */
  bots: PillBot[]
  /** The window main last returned: its size and where the bead sits in it. */
  content: PillContentBounds
  setMode(mode: PillMode): void
  setSigns(signs: Partial<PillSigns>): void
  setHovered(hovered: boolean): void
  /** Opens a menu, or closes it with null or when it is already open. */
  toggleMenu(menu: PillMenu | null): void
  applySettings(settings: MousseSettings): void
  setBots(bots: PillBot[]): void
  /** Writes `settings.pill.botId` through the daemon (rule 1); the bead shows the bot at once. */
  chooseBot(bot: PillBot): Promise<void>
}

export function pillLookOf(settings: MousseSettings | undefined): PillLook {
  const pill = settings?.pill
  return {
    botId: pill?.botId ?? DEFAULT_PILL_SETTINGS.botId,
    size: pill?.size ?? DEFAULT_PILL_SETTINGS.size,
    restOpacity: pill?.restOpacity ?? DEFAULT_PILL_SETTINGS.restOpacity
  }
}

function initialState(): Pick<PillState, 'mode' | 'signs' | 'hovered' | 'menu' | 'look' | 'bots' | 'content'> {
  const look = pillLookOf(undefined)
  const box = beadBox(look.size)
  return { mode: 'rest', signs: NO_SIGNS, hovered: false, menu: null, look, bots: [], content: { width: box, height: box, beadX: 0, beadY: 0 } }
}

export const usePillStore = create<PillState>()((set, get) => ({
  ...initialState(),
  setMode: (mode) => set({ mode, hovered: false, menu: null }),
  setSigns: (signs) => set((state) => ({ signs: { ...state.signs, ...signs } })),
  setHovered: (hovered) => set({ hovered }),
  toggleMenu: (menu) => set((state) => ({ menu: menu === null || state.menu === menu ? null : menu })),
  applySettings: (settings) => set({ look: pillLookOf(settings) }),
  setBots: (bots) => set({ bots }),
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
  usePillStore.setState(initialState())
}

/** The open menu's height: the bot list grows with the bots. */
export function pillMenuHeight(state: Pick<PillState, 'menu' | 'bots'>): number {
  if (state.menu === 'more') return moreMenuHeight()
  const { own, builtIn } = botListGroups(state.bots)
  return botMenuHeight(state.bots.length, own.length > 0 && builtIn.length > 0 ? 1 : 0)
}

/** The size the pill asks main for in its current state. */
export function pillSizeRequest(state: Pick<PillState, 'mode' | 'hovered' | 'menu' | 'look' | 'bots'>): PillSizeRequest {
  // Quick chat (B3), voice (C5), dictation (D2) and meeting notes (E5) add their own sizes and their hover buttons.
  return restSizeRequest({
    size: state.look.size,
    expanded: state.hovered || state.menu !== null,
    menu: state.menu,
    modeButtons: 0,
    menuHeight: state.menu ? pillMenuHeight(state) : 0
  })
}

/**
 * Sends main one size request whenever what the pill shows changes size, and keeps the window main returns. A reply to
 * an older request is dropped, so a quick hover in and out ends at the latest size.
 */
export function startPillSizing(resize: (size: PillSizeRequest) => Promise<PillContentBounds>): () => void {
  let sentKey: string | null = null
  let sequence = 0
  const sync = (state: PillState) => {
    const request = pillSizeRequest(state)
    const key = sizeKey(request)
    if (key === sentKey) return
    sentKey = key
    const mine = ++sequence
    void resize(request).then((content) => {
      if (mine === sequence) usePillStore.setState({ content })
    }).catch((error: unknown) => {
      if (mine === sequence) sentKey = null
      console.error('Pill size could not be applied:', error)
    })
  }
  sync(usePillStore.getState())
  return usePillStore.subscribe(sync)
}
