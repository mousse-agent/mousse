import { useCallback, useState } from 'react'
import { create } from 'zustand'
import { profilePreferenceKey } from '../lib/profilePreferences'
import { useAppStore } from './appStore'

/**
 * What the one app panel (`MainViewPanel` in the workspace's panel area) serves: the thread on screen, or a personal
 * bot whose chat shows in Chats. A bot's chat binds the panel while it shows (`useBindBotPanel`) and draws its tabs into
 * the panel's slot; leaving the chat hands the panel back to the thread, whose tabs never changed meanwhile.
 */
export type PanelTarget =
  | { kind: 'thread'; threadId: string | null }
  | { kind: 'bot'; botId: string; homeThreadId: string | null; remote: boolean }

/** What a bot's chat tells the panel: who, whether its panel is open, and whether its browser is full screen. */
export interface BotPanelBinding {
  botId: string
  homeThreadId: string | null
  remote: boolean
  open: boolean
  fullScreen: boolean
}

interface PanelTargetState {
  bot: BotPanelBinding | null
  /** The element in the panel area a bot's chat draws its panel into (null while no bot target is bound). */
  slot: HTMLElement | null
  bind(binding: BotPanelBinding): void
  unbind(botId: string): void
  setSlot(slot: HTMLElement | null): void
}

const same = (a: BotPanelBinding | null, b: BotPanelBinding) =>
  a !== null && a.botId === b.botId && a.homeThreadId === b.homeThreadId && a.remote === b.remote && a.open === b.open && a.fullScreen === b.fullScreen

export const usePanelTargetStore = create<PanelTargetState>((set, get) => ({
  bot: null,
  slot: null,
  bind: (binding) => { if (!same(get().bot, binding)) set({ bot: binding }) },
  unbind: (botId) => { if (get().bot?.botId === botId) set({ bot: null }) },
  setSlot: (slot) => { if (get().slot !== slot) set({ slot }) }
}))

/** The panel's target now: a bound bot, else the active thread. */
export function currentPanelTarget(): PanelTarget {
  const bot = usePanelTargetStore.getState().bot
  if (bot) return { kind: 'bot', botId: bot.botId, homeThreadId: bot.homeThreadId, remote: bot.remote }
  return { kind: 'thread', threadId: useAppStore.getState().activeThreadId }
}

/** The key saved panel state and tabs use for a target: the thread's id, or `bot:<botId>`. */
export function panelTargetKey(target: PanelTarget): string {
  return target.kind === 'bot' ? `bot:${target.botId}` : target.threadId ?? '__standalone__'
}

/** Whether a bot is the panel's target (the thread's tabs stay mounted and hidden meanwhile). */
export function useBotPanelTarget(): string | null {
  return usePanelTargetStore((s) => s.bot?.botId ?? null)
}

// ---------------------------------------------------------------------------------------------------------------
// A bot target remembers its own panel width per profile (the key Agent settings used before, so a width set there
// carries over); a thread keeps the app's `mainAreaWidth`.

const BOT_WIDTH_KEY = 'mousse:bot-about-width'
export const DEFAULT_BOT_PANEL_WIDTH = 380

const widthKey = (profileId: string) => (profileId ? profilePreferenceKey(profileId, BOT_WIDTH_KEY) : BOT_WIDTH_KEY)

function readBotWidth(profileId: string): number | null {
  const stored = Number.parseInt(window.localStorage.getItem(widthKey(profileId)) ?? '', 10)
  return Number.isFinite(stored) && stored > 0 ? stored : null
}

/** The bot target's width (null: the bot default) and its setter, which saves it. */
export function useBotPanelWidth(profileId: string): [number | null, (width: number | null) => void] {
  const [width, setWidth] = useState(() => readBotWidth(profileId))
  const [forProfile, setForProfile] = useState(profileId)
  if (forProfile !== profileId) {
    setForProfile(profileId)
    setWidth(readBotWidth(profileId))
  }
  const update = useCallback((next: number | null) => {
    const value = next === null ? null : Math.round(next)
    setWidth(value)
    const key = widthKey(profileId)
    if (value === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, String(value))
  }, [profileId])
  return [width ?? DEFAULT_BOT_PANEL_WIDTH, update]
}
