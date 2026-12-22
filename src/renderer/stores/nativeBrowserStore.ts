import { useEffect } from 'react'
import { create } from 'zustand'
import { browserThreadRefusal, type NativeBrowserEvent, type NativeBrowserState, type NativeBrowserTab, type NativeTabControlOp } from '../../shared/nativeBrowser'
import type { Thread } from '../../shared/types'
import { addToBrowserChat } from '../services/browserChat'
import { showToast } from '../components/ui/Toast'
import { useAppStore } from './appStore'

/** Key for per-thread PiP state (`pipDismissed`): scoped by profile and thread. */
export const nativeBrowserTargetKey = (profileId: string, threadId: string) => `${profileId}\n${threadId}`

const withoutKey = <T,>(record: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> => {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

/**
 * What main last told this window about each thread's native browser tabs. Main owns the tabs and the selection; this
 * is only its latest answer, dropped when the window switches profile.
 */
interface NativeBrowserStore {
  profileId: string | null
  byThread: Record<string, NativeBrowserState>
  /**
   * The app panel is on screen: open, not closing, not under a page of the app (`MainViewPanel` says). A bot's side
   * panel draws in it too, and its page is drawn over the window, so it shows only while this holds.
   */
  panelShowing: boolean
  /**
   * Thread targets whose collapsed-sidebar PiP the person dismissed. Holds until that thread's panel opens and closes
   * again (`noteThreadPanelState`). Bot targets keep their dismissal in `panelTargetStore.previewDismissed`.
   */
  pipDismissed: Readonly<Record<string, true>>
  /** Last observed thread panel state for detecting an open -> closed cycle on the same profile/thread. */
  threadPanel: { profileId: string; threadId: string; open: boolean } | null
  /** Active bot side panel's opener so PiP can reopen the bot's Browser tab directly. */
  botBrowserOpener: { profileId: string; botId: string; open: (threadId: string, tabId?: string) => void } | null
  /** The tab whose page the person pressed while someone else controls it: its control says "Take control" for a moment. */
  nudge: { tabId: string; count: number } | null
}

export const useNativeBrowserStore = create<NativeBrowserStore>(() => ({
  profileId: null,
  byThread: {},
  panelShowing: false,
  pipDismissed: {},
  threadPanel: null,
  botBrowserOpener: null,
  nudge: null
}))

const api = () => (typeof window === 'undefined' ? undefined : window.mousse?.nativeBrowser)

function apply(state: NativeBrowserState): NativeBrowserState | undefined {
  const { profileId } = state
  if (profileId !== useAppStore.getState().profileId) return undefined
  useNativeBrowserStore.setState(current => ({
    profileId,
    byThread: { ...(current.profileId === profileId ? current.byThread : {}), [state.threadId]: state }
  }))
  return state
}

/** How long a tab's control stays lit after a press that could not reach the page. */
export const NUDGE_MS = 4000
let nudgeEnd: ReturnType<typeof setTimeout> | undefined

/** Lights up the tab's "Take control" for a moment: the person tried to use a page someone else controls. */
export function nudgeNativeTab(tabId: string): void {
  clearTimeout(nudgeEnd)
  useNativeBrowserStore.setState((state) => ({ nudge: { tabId, count: (state.nudge?.count ?? 0) + 1 } }))
  nudgeEnd = setTimeout(() => useNativeBrowserStore.setState({ nudge: null }), NUDGE_MS)
}

function heard(event: NativeBrowserEvent): void {
  if (event.kind === 'blocked') nudgeNativeTab(event.tabId)
  else if (event.kind === 'notice') showToast({ key: `browser-notice:${event.message}`, tone: event.tone, message: event.message })
  else if (!addToBrowserChat(event)) showToast({ key: 'browser-chat', tone: 'error', message: 'Open the chat of this browser first' })
}

let listening = false

/** Starts following main's updates; once per window page. */
export function followNativeBrowser(): void {
  const browser = api()
  if (listening || !browser) return
  listening = true
  browser.onState(apply)
  browser.onEvent?.(heard)
  useAppStore.subscribe((state, previous) => {
    if (state.profileId !== previous.profileId) {
      useNativeBrowserStore.setState({ profileId: state.profileId, byThread: {}, threadPanel: null })
    }
  })
}

/** Picks the tab PiP shows: the live agent target when present, else the panel's selected tab. */
export function resolveNativePipTab(
  state: NativeBrowserState | undefined,
  targetId = state?.agentTarget?.tabId
): { tab: NativeBrowserTab; isAgentTarget: boolean } | null {
  if (!state || state.tabs.length === 0) return null
  if (targetId) {
    const targetTab = state.tabs.find((entry) => entry.id === targetId)
    if (targetTab) return { tab: targetTab, isAgentTarget: true }
  }
  const selected = state.tabs.find((entry) => entry.id === state.selectedId) ?? state.tabs[0]
  return selected ? { tab: selected, isAgentTarget: false } : null
}

/** Dismisses PiP for a thread until that thread's panel opens and closes again. Never closes a tab. */
export function dismissThreadPip(profileId: string, threadId: string): void {
  const key = nativeBrowserTargetKey(profileId, threadId)
  useNativeBrowserStore.setState((state) => (
    state.pipDismissed[key] ? state : { pipDismissed: { ...state.pipDismissed, [key]: true } }
  ))
}

/** Records a thread panel's open/closed state; clears its PiP dismissal only on an open -> closed cycle. */
export function noteThreadPanelState(profileId: string, threadId: string, open: boolean): void {
  useNativeBrowserStore.setState((state) => {
    const before = state.threadPanel
    if (before?.profileId === profileId && before.threadId === threadId && before.open === open) return state
    const cycled = before?.profileId === profileId && before.threadId === threadId && before.open && !open
    const key = nativeBrowserTargetKey(profileId, threadId)
    return {
      threadPanel: { profileId, threadId, open },
      ...(cycled ? { pipDismissed: withoutKey(state.pipDismissed, key) } : {})
    }
  })
}

/** Registers the mounted bot panel's Browser opener so PiP and browser-ask cards can reopen it (optionally on one tab). */
export function registerBotBrowserOpener(profileId: string, botId: string, open: (threadId: string, tabId?: string) => void): () => void {
  const entry = { profileId, botId, open }
  useNativeBrowserStore.setState({ botBrowserOpener: entry })
  return () => {
    useNativeBrowserStore.setState((state) => (
      state.botBrowserOpener === entry ? { botBrowserOpener: null } : state
    ))
  }
}

/**
 * Shows the bot's own browser (its home thread's tabs) in its mounted side panel, not a started thread's browser the panel
 * showed before. False when no side panel of that bot is mounted.
 */
export function showBotOwnBrowser(botId: string, homeThreadId: string, tabId?: string): boolean {
  const opener = useNativeBrowserStore.getState().botBrowserOpener
  if (opener?.botId !== botId) return false
  opener.open(homeThreadId, tabId)
  return true
}

/** The thread's tabs as main last said, or undefined before it answered. */
export function useNativeBrowser(threadId: string | null): NativeBrowserState | undefined {
  return useNativeBrowserStore((state) => (threadId ? state.byThread[threadId] : undefined))
}

/** The thread's tabs, read from main again whenever the thread or the profile changes. */
export function useNativeBrowserTabs(threadId: string | null): NativeBrowserState | undefined {
  const profileId = useAppStore((state) => state.profileId)
  useEffect(() => {
    if (threadId) void loadNativeBrowser(threadId).catch(() => {})
  }, [threadId, profileId])
  return useNativeBrowser(threadId)
}

/**
 * Whether a listed thread may have a browser here: this computer's, not archived. A thread a bot started for the person
 * has its own; a bot's own threads are never listed (their browser is the bot's side panel).
 */
export function threadHasBrowser(thread: Pick<Thread, 'id' | 'node' | 'runsOn' | 'botOwned' | 'archivedAt'> | undefined): boolean {
  return Boolean(thread && browserThreadRefusal(thread) === null)
}

/** The active thread, when it may have a browser here. */
export function useBrowserThread(): string | null {
  return useAppStore((state) => {
    const thread = state.activeThreadId ? state.threads.find((entry) => entry.id === state.activeThreadId) : undefined
    return thread && threadHasBrowser(thread) ? thread.id : null
  })
}

export async function loadNativeBrowser(threadId: string): Promise<void> {
  const browser = api()
  if (!browser) return
  followNativeBrowser()
  apply(await browser.state(threadId))
}

export async function openNativeTab(threadId: string): Promise<NativeBrowserState | undefined> {
  const browser = api()
  if (!browser) return undefined
  followNativeBrowser()
  return apply(await browser.open(threadId))
}

/** Opens a new tab of the thread on `url`: main selects it, so it is the tab the panel shows. */
export async function openNativeWebTab(threadId: string, url: string): Promise<NativeBrowserState | undefined> {
  const browser = api()
  if (!browser) return undefined
  followNativeBrowser()
  const opened = await browser.open(threadId)
  if (!opened.selectedId) return apply(opened)
  await browser.navigate(threadId, opened.selectedId, url)
  return apply(await browser.state(threadId))
}

export async function selectNativeTab(threadId: string, tabId: string): Promise<void> {
  const browser = api()
  if (browser) apply(await browser.select(threadId, tabId))
}

export async function closeNativeTab(threadId: string, tabId: string): Promise<NativeBrowserState | undefined> {
  const browser = api()
  return browser ? apply(await browser.close(threadId, tabId)) : undefined
}

/** Takes a tab over from the agent or another device, or hands it back, at the control epoch this window shows. */
export async function controlNativeTab(threadId: string, tabId: string, op: NativeTabControlOp, epoch: number): Promise<void> {
  const browser = api()
  if (browser) apply(await browser.control(threadId, tabId, op, epoch))
}
