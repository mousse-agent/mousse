import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { FolderOpen, Globe, MessageSquare, Plus, Settings, Terminal } from '../../lib/icons'
import { BotTerminalView, botTerminalTabLabel, useBotTerminalComputers } from './BotTerminal'
import { botTerminalHome, botTerminalsOf, useBotTerminals } from '../../stores/botTerminalsStore'
import { UNKNOWN_COMPUTER_NAME } from '../../lib/computers'
import type { BotChatMessage, BotSummary } from '../../../shared/bots/personal/chat'
import { registerBrowserChat } from '../../services/browserChat'
import { useBotsStore } from '../../stores/botsStore'
import { useAppStore } from '../../stores/appStore'
import { useOpenBotSideThread, useSideThreadStore } from '../../stores/sideThreadStore'
import { openLinkedThread } from '../../utils/chatLinks'
import { usePanelTargetStore } from '../../stores/panelTargetStore'
import { joinFolder } from '../../utils/filesBrowse'
import { FileTree } from '../FileTree'
import { PanelPicker, PanelPickerRow } from '../OpenSurfaceMenu'
import { PanelTabStrip, type PanelStripTab } from '../PanelTabStrip'
import { BotAboutPanel } from './BotAboutPanel'
import { BotFilePane, fileActions, useBotFiles } from './BotFiles'
import { BotRemoteFiles } from './BotRemoteFiles'
import { RemoteBrowser } from '../RemoteBrowser'
import { panelOwnerKey, useExtensionsStore } from '../../stores/extensionsStore'
import { ExtensionPanelView } from '../extensions/ExtensionPanelView'
import { Puzzle } from '../extensions/extensionIcons'
import { botPanelChoices, followPanelCommandOwners, openExtensionPanel, ownerPanelTabs, panelInputText, useProfilePanelOwners } from '../extensions/panelHosts'
import type { ExtensionPanelTab } from '../../lib/surfaces'
import '../extensions/extensionPanels.css'
import { NativeBrowserPanel } from '../NativeBrowserPanel'
import { closeNativeTab, openNativeTab, registerBotBrowserOpener, selectNativeTab, useNativeBrowserStore, useNativeBrowserTabs } from '../../stores/nativeBrowserStore'
import { nativeTabLabel, nativeTabName } from '../../../shared/nativeBrowser'
import { showToast } from '../ui/Toast'
import '../filesPanel.css'
import './botSidePanel.css'

const SideThreadColumn = lazy(() => import('../sideChats/SideThreadColumn').then((module) => ({ default: module.SideThreadColumn })))

/**
 * A bot's tabs in the app panel (`MainViewPanel`), which serves the bot while its chat shows. It opens
 * on the app panel's empty picker (`PanelPicker`): Browser (a bot of this computer), Terminal, its Files folder and
 * Agent settings (the About content). Each picked opens as a tab in the app panel's tab strip (`PanelTabStrip`), whose + menu offers the same
 * choices.
 */

export type BotSideView = 'browser' | 'terminal' | 'files' | 'settings' | 'thread' | 'extensionPanel'

/**
 * The picker's views. Browser: the native tabs of the bot's home thread, in the bot's own session (main lists them; the
 * panel keeps one Browser place in its tabs and shows each of them there).
 */
const VIEWS: ReadonlyArray<{ view: BotSideView; label: string; icon: typeof Terminal }> = [
  { view: 'browser', label: 'Browser', icon: Globe },
  { view: 'terminal', label: 'Terminal', icon: Terminal },
  { view: 'files', label: 'Files', icon: FolderOpen },
  { view: 'settings', label: 'Agent settings', icon: Settings }
]

/**
 * A bot of another computer: a terminal in its files folder there (that computer's
 * terminal switch for this one decides, and the tab says so when it refuses), its Files, read from its files folder
 * there (that computer answers only as far as it lets this one reach the bot), and Agent settings: to change with Full
 * bot access there, else to read (what it does, and why it can't be changed from here). Extensions connected to it run
 * on its computer, so their panels are not offered here.
 */
export const REMOTE_SIDE_VIEWS: readonly BotSideView[] = ['browser', 'terminal', 'files', 'settings']

/**
 * A tab of the panel: one of its views, or the picker (`view` null) until one is picked in it. A Terminal tab names the
 * terminal it shows (`botTerminalsStore`), which outlives the tab's view: only closing the tab ends it.
 */
export interface BotSideTab { id: number; view: BotSideView | null; terminal?: string; /** An extension panel's session. */ session?: string }

/**
 * One tab of the strip (`PanelTabStrip`, the app panel's own). Choosing and closing are the bot's own (its routes and permissions).
 */
interface StripItem extends Omit<PanelStripTab, 'closable'> {
  select(): void
  close?(): void
}

// ---------------------------------------------------------------------------------------------------------------
// Which tabs show: Agent settings follows the store's `aboutOpen` (the menu, the face and Pick a model open it);
// Files is the panel's own.

export interface BotSidePanelState {
  open: boolean
  tabs: readonly BotSideTab[]
  active: number
  /** The view of the tab in front; null while it is the picker. */
  view: BotSideView | null
  /** Brings `view` to the front: its tab, else the picker in front becomes it, else a new tab. Opens the panel. */
  show(view: BotSideView): void
  /** `view` chosen in the empty panel's picker or the strip's + menu: as `show`, a Terminal each time a new one. */
  pick(view: BotSideView): void
  select(tabId: number): void
  closeTab(tabId: number): void
  /** A new Terminal tab in front, on `node` (null: this computer). */
  openTerminal(node: string | null): void
  close(): void
  toggle(): void
  /** Keeps one tab of `view` while `present` (added behind the tab in front), and none otherwise. */
  keep(view: BotSideView, present: boolean): void
}

interface SideState { open: boolean; tabs: BotSideTab[]; active: number }

const pickerOnly = (id: number): SideState => ({ open: false, tabs: [{ id, view: null }], active: id })
/** The bot's terminals still open, each a tab again (another bot's chat, or this chat opened anew, closed the tabs). */
const terminalTabs = (botId: string, nextId: { current: number }): BotSideTab[] =>
  botTerminalsOf(botId).map((terminal) => ({ id: nextId.current++, view: 'terminal', terminal: terminal.id }))
const sideKey = (profileId: string, botId: string) => `${profileId}\n${botId}`
/** Forgets every bot's saved panel state (tests start fresh). */
export function forgetBotSides(): void { useAppStore.setState({ botPanelById: {} }) }
/** A chat opens its panel from the profile workspace (`appStore.botPanelById`), reconciling live terminals and side threads. */
const opening = (botId: string, nextId: { current: number }): SideState => {
  const saved = useAppStore.getState().botPanelById[botId]
  if (saved?.tabs?.length) {
    const terminals = new Set(botTerminalsOf(botId).map((terminal) => terminal.id))
    const sideThread = Boolean(useSideThreadStore.getState().botThreadByBot[botId])
    const tabs = saved.tabs.filter((tab) => (tab.view !== 'terminal' || terminals.has(tab.terminal!)) && (tab.view !== 'thread' || sideThread))
    const kept = new Set(tabs.flatMap((tab) => (tab.terminal ? [tab.terminal] : [])))
    nextId.current = Math.max(nextId.current, ...saved.tabs.map((tab) => tab.id + 1))
    const all = [...tabs, ...terminalTabs(botId, nextId).filter((tab) => !kept.has(tab.terminal!))]
    if (all.length) return { open: saved.open, tabs: all, active: all.some((tab) => tab.id === saved.active) ? saved.active! : all[0]!.id }
  }
  const tabs = terminalTabs(botId, nextId)
  if (tabs.length) return { open: Boolean(saved?.open), tabs, active: tabs[0]!.id }
  const empty = pickerOnly(nextId.current++)
  return saved?.open ? { ...empty, open: true } : empty
}
const activeView = (state: SideState) => state.tabs.find((tab) => tab.id === state.active)?.view ?? null

/** The bot's open extension panels, read from the extensions store (the same list for the hook and the panel). */
export function useBotPanelTabs(botId: string): ExtensionPanelTab[] {
  const installed = useExtensionsStore((s) => s.installed)
  const sessions = useExtensionsStore((s) => s.openSessions)
  const owners = useProfilePanelOwners((s) => s.owners)
  return useMemo(() => ownerPanelTabs('bot', botId, sessions, installed, owners), [botId, sessions, installed, owners])
}

/**
 * The tabs with one tab per open extension panel of the bot: a new panel joins at the end (a closed panel that shows
 * only the picker opens on it instead), a closed one leaves. Unchanged state when nothing differs.
 */
function reconcilePanelTabs(state: SideState, sessions: readonly string[], nextId: { current: number }): SideState {
  const live = new Set(sessions)
  let tabs = state.tabs.filter((tab) => tab.view !== 'extensionPanel' || live.has(tab.session!))
  const missing = sessions.filter((session) => !tabs.some((tab) => tab.session === session))
  if (tabs.length === state.tabs.length && missing.length === 0) return state
  let active = state.active
  if (!tabs.some((tab) => tab.id === active)) {
    const index = state.tabs.findIndex((tab) => tab.id === active)
    active = (tabs[Math.max(0, index - 1)] ?? tabs[0])?.id ?? -1
  }
  const onlyPicker = !state.open && tabs.length === 1 && tabs[0]!.view === null
  if (onlyPicker && missing.length) tabs = []
  const added = missing.map((session): BotSideTab => ({ id: nextId.current++, view: 'extensionPanel', session }))
  tabs = [...tabs, ...added]
  if (tabs.length === 0) return pickerOnly(nextId.current++)
  if (!tabs.some((tab) => tab.id === active)) active = tabs[0]!.id
  return { ...state, tabs, active }
}

export function useBotSidePanel(botId: string): BotSidePanelState {
  const profileId = useAppStore((s) => s.profileId)
  const aboutOpen = useBotsStore((s) => s.aboutOpen)
  const nextId = useRef(1)
  const [side, setSide] = useState<SideState>(() => {
    const view: BotSideView | null = aboutOpen ? 'settings' : null
    if (view === null) return opening(botId, nextId)
    return { open: true, tabs: [...terminalTabs(botId, nextId), { id: 0, view }], active: 0 }
  })
  const current = useRef(side)
  current.current = side

  // Persist full ordered live tabs, selection, and open state in `appStore.botPanelById`; serialization strips transient sessions.
  const apply = useCallback((next: SideState) => {
    current.current = next
    setSide(next)
    useAppStore.getState().setBotPanel(botId, { open: next.open, tabs: next.tabs, active: next.active })
    const view = next.open ? activeView(next) : null
    if (useBotsStore.getState().aboutOpen !== (view === 'settings')) useBotsStore.setState({ aboutOpen: view === 'settings' })
  }, [botId])

  const show = useCallback((view: BotSideView) => {
    const state = current.current
    const found = state.tabs.find((tab) => tab.view === view)
    if (found) return apply({ ...state, open: true, active: found.id })
    if (activeView(state) === null && state.tabs.some((tab) => tab.id === state.active))
      return apply({ ...state, open: true, tabs: state.tabs.map((tab) => (tab.id === state.active ? { ...tab, view } : tab)) })
    const id = nextId.current++
    apply({ open: true, tabs: [...state.tabs, { id, view }], active: id })
  }, [apply])

  const pick = useCallback((view: BotSideView) => {
    const state = current.current
    // Each Terminal picked is a terminal of its own, as in a thread's panel: on this computer, or on the computer a bot of
    // another computer lives on, in its files folder there.
    if (view === 'terminal') {
      const terminal = useBotTerminals.getState().open(botId, botTerminalHome(botId))
      if (activeView(state) === null && state.tabs.some((tab) => tab.id === state.active))
        return apply({ ...state, open: true, tabs: state.tabs.map((tab) => (tab.id === state.active ? { ...tab, view, terminal } : tab)) })
      const id = nextId.current++
      return apply({ open: true, tabs: [...state.tabs, { id, view, terminal }], active: id })
    }
    const found = state.tabs.find((tab) => tab.view === view)
    if (!found || activeView(state) !== null) return show(view)
    apply({ open: true, tabs: state.tabs.filter((tab) => tab.id !== state.active), active: found.id })
  }, [apply, show])

  const select = useCallback((tabId: number) => apply({ ...current.current, open: true, active: tabId }), [apply])

  const closeTab = useCallback((tabId: number) => {
    const state = current.current
    const index = state.tabs.findIndex((tab) => tab.id === tabId)
    if (index < 0) return
    // A Terminal tab closing ends its shell; nothing else does.
    const tab = state.tabs[index]!
    if (tab.view === 'thread') useSideThreadStore.getState().closeBotThread(botId)
    if (tab.session) void useExtensionsStore.getState().closePanel(tab.session).catch(() => {})
    const terminal = tab.terminal
    if (terminal) useBotTerminals.getState().close(terminal)
    const tabs = state.tabs.filter((tab) => tab.id !== tabId)
    // The last tab closed closes the panel, which opens on the picker next time.
    if (tabs.length === 0) return apply(pickerOnly(nextId.current++))
    const active = state.active === tabId ? tabs[Math.max(0, index - 1)]!.id : state.active
    apply({ ...state, tabs, active })
  }, [apply, botId])

  const openTerminal = useCallback((node: string | null) => {
    const terminal = useBotTerminals.getState().open(botId, node)
    const state = current.current
    const id = nextId.current++
    apply({ open: true, tabs: [...state.tabs, { id, view: 'terminal', terminal }], active: id })
  }, [apply, botId])

  // A terminal of this bot opened from elsewhere (Install what's missing) comes to the front as a tab of its own.
  const front = useBotTerminals((s) => (s.front && s.terminals[s.front]?.botId === botId ? s.front : null))
  useEffect(() => {
    if (!front) return
    useBotTerminals.setState({ front: null })
    const state = current.current
    const found = state.tabs.find((tab) => tab.terminal === front)
    if (found) return apply({ ...state, open: true, active: found.id })
    // The picker in front becomes it, as picking Terminal there does.
    if (activeView(state) === null && state.tabs.some((tab) => tab.id === state.active))
      return apply({ ...state, open: true, tabs: state.tabs.map((tab) => (tab.id === state.active ? { ...tab, view: 'terminal', terminal: front } : tab)) })
    const id = nextId.current++
    apply({ open: true, tabs: [...state.tabs, { id, view: 'terminal', terminal: front }], active: id })
  }, [front, apply])

  const close = useCallback(() => {
    if (current.current.open) apply({ ...current.current, open: false })
  }, [apply])

  const toggle = useCallback(() => apply({ ...current.current, open: !current.current.open }), [apply])

  const keep = useCallback((view: BotSideView, present: boolean) => {
    const state = current.current
    const found = state.tabs.find((tab) => tab.view === view)
    if (!present) {
      if (found) closeTab(found.id)
      return
    }
    if (found) return
    const id = nextId.current++
    // A closed panel on its picker alone opens on this view next time; anything else keeps its tab in front.
    if (!state.open && state.tabs.length === 1 && activeView(state) === null) return apply({ ...state, tabs: [{ id, view }], active: id })
    apply({ ...state, tabs: [...state.tabs, { id, view }] })
  }, [apply, closeTab])

  const key = sideKey(profileId, botId)
  const shownBot = useRef(key)
  let renderedSide = side
  if (shownBot.current !== key) {
    shownBot.current = key
    renderedSide = opening(botId, nextId)
    current.current = renderedSide
    setSide(renderedSide)
  }

  // Extension panels: each open session of the bot is a tab, those an agent summoned while another chat showed too. One
  // brought to the front (picked here, or summoned with focus) opens the panel on it; the picker in front becomes it.
  const panelSessions = useBotPanelTabs(botId).map((panel) => panel.sessionKey)
  const panelSignature = panelSessions.join('\n')
  const frontSession = useExtensionsStore((s) => s.activePanelSessionByOwner[panelOwnerKey('bot', botId)] ?? null)
  const seenFront = useRef<{ botId: string; session: string | null }>({ botId, session: frontSession })
  const pendingFront = useRef<string | null>(null)
  useEffect(() => { followPanelCommandOwners() }, [])
  useEffect(() => {
    if (seenFront.current.botId !== botId) seenFront.current = { botId, session: frontSession }
    else if (seenFront.current.session !== frontSession) {
      seenFront.current.session = frontSession
      pendingFront.current = frontSession
    }
    const sessions = panelSignature ? panelSignature.split('\n') : []
    let next = current.current
    const focus = pendingFront.current
    if (focus && sessions.includes(focus) && !next.tabs.some((tab) => tab.session === focus)) {
      // The picker in front becomes the new panel, as picking a view there does.
      if (activeView(next) === null && next.tabs.some((tab) => tab.id === next.active))
        next = { ...next, tabs: next.tabs.map((tab) => (tab.id === next.active ? { ...tab, view: 'extensionPanel', session: focus } : tab)) }
    }
    next = reconcilePanelTabs(next, sessions, nextId)
    if (focus) {
      const tab = next.tabs.find((entry) => entry.session === focus)
      if (tab) {
        pendingFront.current = null
        next = { ...next, open: true, active: tab.id }
      }
      // Not listed yet: the refetch after the open brings it, and this runs again.
    }
    if (next !== current.current) apply(next)
  }, [botId, panelSignature, frontSession, apply])

  const threadId = useOpenBotSideThread(botId)
  const threadRequest = useSideThreadStore((s) => s.botThreadSeq[botId])
  useEffect(() => {
    if (threadId) show('thread')
  }, [threadId, threadRequest, show])

  // Opened from elsewhere, the panel shows that view; closed from elsewhere while in front, its tab closes.
  const wasAbout = useRef(aboutOpen)
  useEffect(() => {
    const was = wasAbout.current
    wasAbout.current = aboutOpen
    const state = current.current
    if (aboutOpen && !was) show('settings')
    else if (!aboutOpen && was && state.open && activeView(state) === 'settings') closeTab(state.active)
  }, [aboutOpen, show, closeTab])

  return { open: renderedSide.open, tabs: renderedSide.tabs, active: renderedSide.active, view: activeView(renderedSide), show, pick, select, closeTab, openTerminal, close, toggle, keep }
}

/** Text an extension panel offered, added to the bot's composer as an applet's is. */
function addToBotDraft(botId: string, text: string) {
  const store = useBotsStore.getState()
  const draft = store.drafts[botId] ?? ''
  store.setDraft(botId, draft ? `${draft}\n\n${text}` : text)
}

// ---------------------------------------------------------------------------------------------------------------

/**
 * The bot's files folder (`…/bots/files/<botId>`), from a path its chat named: an attachment, else a path in a
 * message. The window is never told the folder itself, so a bot that has named no file yet has none here.
 */
export function botFilesFolder(messages: readonly BotChatMessage[], botId: string): string | null {
  const id = botId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const inPath = new RegExp(`^(.*?[\\\\/]bots[\\\\/]files[\\\\/]${id})(?:[\\\\/]|$)`)
  const inText = new RegExp(`(?:[A-Za-z]:[\\\\/]|\\\\\\\\|/|~[\\\\/])[^\\s\`<>"|*?()\\[\\]]*?[\\\\/]bots[\\\\/]files[\\\\/]${id}(?=[\\\\/\\s\`'")]|$)`)
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    for (const file of message.attachments ?? []) {
      const found = inPath.exec(file.path)?.[1]
      if (found) return found
    }
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const found = inText.exec(messages[index]!.text)?.[0]
    if (found) return found
  }
  return null
}

function FilesView({ bot, folder, file, opened, onFile }: { bot: BotSummary; folder: string | null; file: string | null; opened: number; onFile(path: string | null): void }) {
  const host = useBotFiles()
  if (file) return <BotFilePane key={`${opened}:${file}`} botId={bot.id} path={file} onClose={() => onFile(null)} />
  if (!folder) return <div className="bot-side-empty">
    <FolderOpen size={20} strokeWidth={1.6} aria-hidden />
    <p>No files yet. What {bot.name} makes, and what you send it, shows here.</p>
  </div>
  return <div className="bot-side-files">
    <div className="bot-side-files-head">
      <span className="bot-side-files-name" title={folder}>{bot.name}’s files</span>
      <button type="button" className="bot-file-button" title="Show in folder" aria-label="Show the files folder" onClick={() => fileActions.showInFolder(folder, host?.failed)}>
        <FolderOpen size={15} aria-hidden />
      </button>
    </div>
    <FileTree filesRoot={folder} listRoot={folder} threadId={null} selectedPath={null} refreshKey={0}
      onSelectFile={(path) => onFile(joinFolder(folder, path))} />
  </div>
}

/**
 * The bot's tabs in the one app panel: the tab strip and the view (each switch fades and slides in from the side of its
 * tab), drawn into the panel area's slot while this bot is the panel's target. The panel area itself (its width, the
 * divider that drags it, opening and closing) is the app's, as for a thread.
 */
export function BotSidePanel({ bot, state, folder, file, opened = 0, onFile, views }: {
  bot: BotSummary
  state: BotSidePanelState
  folder: string | null
  file: string | null
  /** How many times the chat opened a file: each open reads `file` again, a copy replaced at the same place included. */
  opened?: number
  onFile(path: string | null): void
  /**
   * The views the picker offers; all of them when absent (a bot of another computer: `REMOTE_SIDE_VIEWS`). A file opened
   * from the chat shows in a Files tab either way.
   */
  views?: readonly BotSideView[]
}) {
  const { open, view } = state
  const profileId = useAppStore((s) => s.profileId)
  const slot = usePanelTargetStore((s) => s.slot)

  // A Terminal tab is named by the computer its terminal runs on.
  const terminals = useBotTerminals((s) => s.terminals)
  const terminalComputers = useBotTerminalComputers()
  const computerName = (terminal: string | undefined): string | null => {
    const node = terminal ? terminals[terminal]?.node : null
    return node ? terminalComputers.find((entry) => entry.node === node)?.name ?? UNKNOWN_COMPUTER_NAME : null
  }

  // The way a switch moves: from the side of the tab picked.
  const order = state.tabs.findIndex((tab) => tab.id === state.active)
  const previous = useRef(order)
  const from = useRef<'left' | 'right' | null>(null)
  if (previous.current !== order) {
    from.current = order > previous.current ? 'right' : 'left'
    previous.current = order
  }

  // A bot of this computer browses in its own session, as its home thread (main asks the service whose thread it is).
  const home = !bot.lives && bot.homeThreadId ? bot.homeThreadId : null
  const [openedFromPip, setOpenedFromPip] = useState<{ home: string; thread: string }>()
  const browserThread = home && openedFromPip?.home === home ? openedFromPip.thread : home
  const browser = useNativeBrowserTabs(browserThread)
  const panelShowing = useNativeBrowserStore((s) => s.panelShowing)
  const browserTabs = browser?.tabs
  const keep = state.keep
  // The Browser place follows main's tabs: there while the thread has any, gone with the last.
  const hasBrowserTabs = browserTabs === undefined ? undefined : browserTabs.length > 0
  useEffect(() => {
    if (hasBrowserTabs === false && browserThread !== home) setOpenedFromPip(undefined)
    else if (hasBrowserTabs !== undefined) keep('browser', hasBrowserTabs)
  }, [hasBrowserTabs, browserThread, home, keep])

  const extensionTabs = useBotPanelTabs(bot.id)
  const installedExtensions = useExtensionsStore((s) => s.installed)
  // Extensions connected to this bot offer their panels in the picker; a bot of another computer has none here.
  const panelChoices = views ? [] : botPanelChoices(installedExtensions, bot.id)
  const sideThreadId = useOpenBotSideThread(bot.id)
  const threadTitle = useAppStore((s) => s.threads.find((thread) => thread.id === sideThreadId)?.name)
    ?? bot.threads?.find((thread) => thread.threadId === sideThreadId)?.title
    ?? 'Thread'

  // The one app panel serves this bot while its chat shows: it opens and closes with this panel's state.
  const binding = { profileId, botId: bot.id, homeThreadId: bot.homeThreadId ?? null, remote: Boolean(bot.lives), open, fullScreen: false }
  const bind = usePanelTargetStore((s) => s.bind)
  useLayoutEffect(() => { bind(binding) })
  const boundBot = useRef(bot.id)
  boundBot.current = bot.id
  const showSideView = state.show
  useEffect(() => registerBotBrowserOpener(profileId, bot.id, (thread, tabId) => {
    if (home) setOpenedFromPip({ home, thread })
    if (tabId) void selectNativeTab(thread, tabId).catch(() => {})
    showSideView('browser')
  }), [profileId, bot.id, home, showSideView])
  // What the person picks on this browser's page goes to the bot's chat.
  useEffect(() => (browserThread ? registerBrowserChat(browserThread, ({ text, file }) => {
    addToBotDraft(bot.id, text)
    const store = useBotsStore.getState()
    if (file) store.setAttachments(bot.id, [...(store.attachments[bot.id] ?? []), file])
  }) : undefined), [browserThread, bot.id])
  useLayoutEffect(() => () => usePanelTargetStore.getState().unbind(boundBot.current), [])

  // The panel's target now (profile and bot); a mounted chat shows one at a time.
  const liveTarget = useRef('')
  liveTarget.current = `${profileId}\n${bot.id}`
  const pickView = (entry: BotSideView) => {
    if (entry !== 'browser' || bot.lives) return state.pick(entry)
    if (!home) return
    // Each Browser picked is a new tab, opened in main; the panel shows it once main has it. Main's push of the new tab
    // can arrive first and add the Browser place behind the picker, so the picker picked from gives way to it (`pick`).
    const target = liveTarget.current
    void openNativeTab(home).then((opened) => {
      if (opened && liveTarget.current === target) {
        setOpenedFromPip(undefined)
        state.pick('browser')
      }
    }, (error: unknown) => {
      const message = (error as { message?: unknown } | null)?.message
      showToast({ key: 'browser-open-failed', tone: 'error', message: typeof message === 'string' && message ? message : 'The browser could not open' })
    })
  }
  /** The strip's tabs: each panel tab. */
  const stripItems = (panelTabs: readonly BotSideTab[]): StripItem[] => panelTabs.flatMap((tab): StripItem[] => {
    const front = tab.id === state.active
    // The Browser place: one strip tab per native tab for local bots, or one remote view tab for remote bots.
    if (tab.view === 'browser') return bot.lives
      ? [{ key: `panel:${tab.id}`, label: 'Browser', icon: Globe, selected: front, select: () => state.select(tab.id), close: () => state.closeTab(tab.id) }]
      : browserThread ? (browserTabs ?? []).map((page) => {
      const holder = browser?.controls?.[page.id]?.holder
      const activity = holder === 'asked' ? 'asked' : holder === 'agent' ? 'working' : undefined
      const baseTitle = page.url ? `${nativeTabLabel(page)} · ${page.url}` : nativeTabLabel(page)
      const title = activity === 'asked'
        ? `${baseTitle} · Waiting for you`
        : activity === 'working' ? `${baseTitle} · ${bot.name} is using this tab` : baseTitle
      return {
        key: `browser:${page.id}`, label: nativeTabName(page), title, icon: Globe, className: 'is-browser',
        ...(page.icon ? { image: page.icon } : {}),
        ...(activity ? { activity } : {}),
        selected: front && page.id === browser?.selectedId,
        select: () => { state.select(tab.id); void selectNativeTab(browserThread, page.id).catch(() => {}) },
        close: () => { void closeNativeTab(browserThread, page.id).catch(() => {}) }
      }
    }) : []
    if (tab.view === 'thread') return [{
      key: `panel:${tab.id}`, label: threadTitle, icon: MessageSquare, selected: front,
      select: () => state.select(tab.id), close: () => state.closeTab(tab.id)
    }]
    if (tab.view === 'extensionPanel') {
      const panel = extensionTabs.find((entry) => entry.sessionKey === tab.session)
      const label = panel?.title ?? 'Extension'
      return [{
        key: `panel:${tab.id}`, label, title: panel ? `${panel.title} · ${panel.extensionName}` : label, icon: Puzzle, selected: front,
        select: () => state.select(tab.id), close: () => state.closeTab(tab.id)
      }]
    }
    const entry = VIEWS.find((item) => item.view === tab.view)
    const label = tab.view === 'terminal' ? botTerminalTabLabel(computerName(tab.terminal)) : entry?.label ?? 'New tab'
    return [{ key: `panel:${tab.id}`, label, icon: entry?.icon ?? Plus, selected: front, select: () => state.select(tab.id), close: () => state.closeTab(tab.id) }]
  })

  let body: ReactNode
  const frontPanel = view === 'extensionPanel' ? extensionTabs.find((entry) => entry.sessionKey === state.tabs.find((tab) => tab.id === state.active)?.session) : undefined
  // A view no longer offered (a bot of another computer down to Use) shows nothing until another is picked.
  if (view === 'extensionPanel') body = frontPanel ? <ExtensionPanelView sessionKey={frontPanel.sessionKey} extensionId={frontPanel.extensionId} panelId={frontPanel.panelId}
    ownerKind="bot" ownerId={bot.id} visible={open} onConversationInput={(text) => addToBotDraft(bot.id, panelInputText(frontPanel.title, text))} /> : null
  else if (view === 'thread') body = open && sideThreadId ? (
    <Suspense fallback={null}>
      <SideThreadColumn key={sideThreadId} threadId={sideThreadId} kind="botThread" fallbackTitle={threadTitle}
        onOpenFull={() => { state.closeTab(state.active); openLinkedThread(sideThreadId) }} />
    </Suspense>
  ) : null
  // A file a bot of another computer handed over shows from its copy here, though its files folder there is not
  // offered to browse; closed, its tab goes with it.
  else if (view === 'files' && file && views && !views.includes('files')) body = <BotFilePane key={`${opened}:${file}`} botId={bot.id} path={file} onClose={() => { onFile(null); state.closeTab(state.active) }} />
  else if (view !== null && views && !views.includes(view)) body = null
  else if (view === 'settings') body = <BotAboutPanel bot={bot} inPanel />
  else if (view === 'browser') body = bot.lives
    ? <RemoteBrowser on={{ botId: bot.id }} follow="Follow bot" name={bot.name} computer={bot.lives.name} visible={open && panelShowing} />
    : browserThread ? <NativeBrowserPanel threadId={browserThread} showing={open && panelShowing} /> : null
  else if (view === 'terminal') {
    const terminal = state.tabs.find((tab) => tab.id === state.active)?.terminal
    body = terminal ? <BotTerminalView terminalId={terminal} onOpenElsewhere={state.openTerminal} /> : null
  }
  // A bot of another computer: its files folder there, read from that computer (`BotRemoteFiles`).
  else if (view === 'files') body = bot.lives
    ? <BotRemoteFiles bot={bot} file={file} opened={opened} onFile={onFile} />
    : <FilesView bot={bot} folder={folder} file={file} opened={opened} onFile={onFile} />
  else body = <PanelPicker>
    {VIEWS.filter((entry) => (!views || views.includes(entry.view)) && (entry.view !== 'browser' || browserThread || Boolean(bot.lives))).map(({ view: entry, label, icon }) => <li key={entry}><PanelPickerRow icon={icon} label={label} onPick={() => pickView(entry)} /></li>)}
    {panelChoices.length > 0 && <li role="presentation" className="surface-menu-heading">Extensions</li>}
    {panelChoices.map((choice) => <li key={`${choice.extensionId}:${choice.panel.id}`}>
      <PanelPickerRow icon={Puzzle} label={choice.panel.title}
        onPick={() => void openExtensionPanel({ extensionId: choice.extensionId, panelId: choice.panel.id, ownerKind: 'bot', ownerId: bot.id }).catch(() => {})} />
    </li>)}
  </PanelPicker>
  // The picker alone has no tab: as the app panel's, it shows by itself.
  const strip = stripItems(state.tabs.length === 1 && view === null ? [] : state.tabs)
    .map((item) => ({ ...item, closable: Boolean(item.close) }))
  const closeAll = async () => {
    const target = liveTarget.current
    if (browserThread && !bot.lives) {
      for (const page of browserTabs ?? []) {
        if (target !== liveTarget.current) return
        await closeNativeTab(browserThread, page.id)
      }
    }
    if (target === liveTarget.current) state.tabs.forEach((tab) => state.closeTab(tab.id))
  }

  // Drawn into the app panel's slot (a portal keeps the chat's file and gallery contexts); kept there while closed, so
  // settings and files come back as they were, while a thread is watched only while open.
  if (!slot) return null
  const choices = VIEWS.filter((entry) => (!views || views.includes(entry.view)) && (entry.view !== 'browser' || browserThread || Boolean(bot.lives)))
  return createPortal(<aside className="bot-side" aria-label={`${bot.name}'s side panel`} data-view={view ?? 'picker'} inert={!open || undefined}>
      <PanelTabStrip key={liveTarget.current} active={open} className="bot-side-tabs" label={`${bot.name}'s side panel view`} tabs={strip}
        onSelect={(item) => item.select()} onClose={(item) => item.close?.()} onCloseAll={() => { void closeAll().catch(() => {}) }}
        menu={(closeMenu) => <>
          <ul className="surface-menu-list" role="none">
            {choices.map(({ view: entry, label, icon: Icon }) => <li key={entry} role="none">
              <button type="button" role="menuitem" className="surface-menu-row" onClick={() => { closeMenu(); pickView(entry) }}>
                <span className="surface-menu-row-label"><Icon size={16} strokeWidth={1.8} />{entry === 'browser' && !bot.lives ? 'New browser tab' : label}</span>
              </button>
            </li>)}
          </ul>
          {panelChoices.length > 0 && <>
            <p className="surface-menu-heading" role="presentation">Extensions</p>
            <ul className="surface-menu-list" role="none">
              {panelChoices.map((choice) => <li key={`${choice.extensionId}:${choice.panel.id}`} role="none">
                <button type="button" role="menuitem" className="surface-menu-row" title={`${choice.panel.title} · ${choice.extensionName}`}
                  onClick={() => { closeMenu(); void openExtensionPanel({ extensionId: choice.extensionId, panelId: choice.panel.id, ownerKind: 'bot', ownerId: bot.id }).catch(() => {}) }}>
                  <span className="surface-menu-row-label"><Puzzle size={16} strokeWidth={1.8} />{choice.panel.title}</span>
                </button>
              </li>)}
            </ul>
          </>}
        </>} />
      <div key={state.active} className={`bot-side-view${from.current ? ` from-${from.current}` : ''}`}>{body}</div>
    </aside>, slot)
}
