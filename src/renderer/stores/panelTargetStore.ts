import { useCallback, useState } from 'react'
import { create } from 'zustand'
import { profilePreferenceKey } from '../lib/profilePreferences'
import { useAppStore } from './appStore'
import { botThreadShownNow, useShownBotThread } from '../lib/botThread'
import { inboxShowsThread, useInboxShowsThread, useInboxStore } from '../components/automations/inbox/inboxStore'

/**
 * What the one app panel (`MainViewPanel` in the workspace's panel area) serves: the thread on screen, or a personal
 * bot whose chat shows in Chats. A bot's chat binds the panel while it is mounted (`BotSidePanel`) and, while it is the
 * target, draws its tabs into the panel's slot; leaving the chat hands the panel back to the thread, whose tabs never changed meanwhile.
 */
export type PanelTarget =
  | { kind: 'thread'; threadId: string | null }
  | { kind: 'bot'; botId: string; homeThreadId: string | null; remote: boolean }

/** What a bot's chat tells the panel: who, whether its panel is open, and whether its browser is full screen. */
export interface BotPanelBinding {
  /** The profile the chat shows in: a bot's panel and its preview's dismissal are that profile's own. */
  profileId: string
  botId: string
  homeThreadId: string | null
  remote: boolean
  open: boolean
  fullScreen: boolean
}

interface PanelTargetState {
  /** The bot whose chat is mounted (it may be in the background: see `botPanelTargetShown`). */
  bot: BotPanelBinding | null
  /** The element in the panel area a bot's chat draws its panel into (null while no bot target is bound). */
  slot: HTMLElement | null
  /**
   * Bots whose floating browser preview the owner dismissed on this desktop. A dismissal holds for the whole target,
   * whatever page or tab it showed, until the bot's side panel opens and closes again. It never closes a page.
   */
  previewDismissed: Readonly<Record<string, true>>
  bind(binding: BotPanelBinding): void
  unbind(botId: string): void
  setSlot(slot: HTMLElement | null): void
  /** By profile and bot (`previewKey`): another profile's dismissal of the same bot is its own. */
  dismissPreview(profileId: string, botId: string): void
  showPreview(profileId: string, botId: string): void
}

const same = (a: BotPanelBinding | null, b: BotPanelBinding) =>
  a !== null && a.profileId === b.profileId && a.botId === b.botId && a.homeThreadId === b.homeThreadId && a.remote === b.remote && a.open === b.open && a.fullScreen === b.fullScreen

/** A dismissal's key: the profile and the bot. */
export const previewKey = (profileId: string, botId: string) => `${profileId}\n${botId}`

const without = (record: Readonly<Record<string, true>>, key: string) => {
  if (!record[key]) return record
  const next = { ...record }
  delete next[key]
  return next
}

export const usePanelTargetStore = create<PanelTargetState>((set, get) => ({
  bot: null,
  slot: null,
  previewDismissed: {},
  bind: (binding) => {
    const before = get().bot
    if (same(before, binding)) return
    // The panel closing after it was open ends the bot's dismissal: the preview follows the bot again.
    // Only that profile's own panel cycle counts: a switch of profile or bot is not one.
    const cycled = before?.botId === binding.botId && before.profileId === binding.profileId && before.open && !binding.open
    set({ bot: binding, ...(cycled ? { previewDismissed: without(get().previewDismissed, previewKey(binding.profileId, binding.botId)) } : {}) })
  },
  unbind: (botId) => { if (get().bot?.botId === botId) set({ bot: null }) },
  setSlot: (slot) => { if (get().slot !== slot) set({ slot }) },
  dismissPreview: (profileId, botId) => {
    const key = previewKey(profileId, botId)
    if (!get().previewDismissed[key]) set({ previewDismissed: { ...get().previewDismissed, [key]: true } })
  },
  showPreview: (profileId, botId) => { const next = without(get().previewDismissed, previewKey(profileId, botId)); if (next !== get().previewDismissed) set({ previewDismissed: next }) }
}))

/**
 * Whether a bound bot is the panel's target: its chat is on screen in Chats, not a thread it started (that thread's
 * panel serves it), and not a run's thread on the Automations page. One rule for App, the panel and every action.
 * `inboxThread` is the run the Automations inbox has open (`inboxShowsThread`), which it keeps after its page closes:
 * it counts only while that page is on screen (`scheduledOpen`), as App's own check does.
 */
export function botPanelTargetShown(binding: BotPanelBinding | null, app: { sidebarMode: string; scheduledOpen: boolean }, botThreadShown: boolean, inboxThread: boolean): binding is BotPanelBinding {
  return binding !== null && app.sidebarMode === 'chats' && !botThreadShown && !(app.scheduledOpen && inboxThread)
}

/** The panel's target now: the bot on screen, else the active thread. */
export function currentPanelTarget(): PanelTarget {
  const bot = usePanelTargetStore.getState().bot
  const app = useAppStore.getState()
  if (botPanelTargetShown(bot, app, botThreadShownNow(), inboxShowsThread(useInboxStore.getState())))
    return { kind: 'bot', botId: bot.botId, homeThreadId: bot.homeThreadId, remote: bot.remote }
  return { kind: 'thread', threadId: app.activeThreadId }
}

/** The key saved panel state and tabs use for a target: the thread's id, or `bot:<botId>`. */
export function panelTargetKey(target: PanelTarget): string {
  return target.kind === 'bot' ? `bot:${target.botId}` : target.threadId ?? '__standalone__'
}

/** The bot the panel serves now (`botPanelTargetShown`), or null when it serves the thread. */
export function useBotPanelTarget(): BotPanelBinding | null {
  const binding = usePanelTargetStore((s) => s.bot)
  const sidebarMode = useAppStore((s) => s.sidebarMode)
  const scheduledOpen = useAppStore((s) => s.scheduledOpen)
  const botThread = useShownBotThread() !== null
  const inboxThread = useInboxShowsThread()
  return botPanelTargetShown(binding, { sidebarMode, scheduledOpen }, botThread, inboxThread) ? binding : null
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
