import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { Bot, FolderOpen, Globe, MessageSquare, Plus, Settings, Terminal, X } from '../../lib/icons'
import { BotTerminalView, botTerminalTabLabel, useBotTerminalComputers } from './BotTerminal'
import { botTerminalHome, botTerminalsOf, useBotTerminals } from '../../stores/botTerminalsStore'
import { UNKNOWN_COMPUTER_NAME } from '../../lib/computers'
import { browserTabLabel } from '../../lib/surfaces'
import type { BotChatMessage, BotLaunchedThread, BotSummary } from '../../../shared/bots/personal/chat'
import type { BotBrowserView } from '../../../shared/bots/personal/browser'
import type { ThreadBrowserView } from '../../../shared/browser/threadView'
import { useBotBrowserStore } from '../../stores/botBrowserStore'
import { useThreadBrowser, useThreadBrowserStore } from '../../stores/threadBrowserStore'
import { useBotsStore } from '../../stores/botsStore'
import { useAppStore } from '../../stores/appStore'
import { useOpenBotSideThread, useSideThreadStore } from '../../stores/sideThreadStore'
import { openLinkedThread } from '../../utils/chatLinks'
import { profilePreferenceKey } from '../../lib/profilePreferences'
import { conversationMinWidth } from '../../lib/panelSplit'
import { motionOff, scaleMotionMs } from '../../lib/motion'
import { joinFolder } from '../../utils/filesBrowse'
import { FileTree } from '../FileTree'
import { PanelPicker, PanelPickerRow } from '../OpenSurfaceMenu'
import { BotAboutPanel } from './BotAboutPanel'
import { BotBrowserPane } from './BotBrowser'
import { botSetupBlock } from './botSetup'
import { botBrowserTabs, botHasNativeBrowser, botLastTabClosed, botTabHolderLabel } from '../../lib/botNativeBrowser'
import './botTabHandover.css'
import { BrowserDockSlot } from '../BrowserDock'
import { closeThreadBrowser, threadBrowserClosable, ThreadBrowserPane } from '../browser/ThreadBrowserView'
import { BotFilePane, fileActions, useBotFiles } from './BotFiles'
import { BotRemoteFiles } from './BotRemoteFiles'
import type { WatchedBrowserFullScreen } from '../browser/WatchedBrowserPane'
import { panelOwnerKey, useExtensionsStore } from '../../stores/extensionsStore'
import { ExtensionPanelView } from '../extensions/ExtensionPanelView'
import { Puzzle } from '../extensions/extensionIcons'
import { botPanelChoices, followPanelCommandOwners, openExtensionPanel, ownerPanelTabs, panelInputText, useProfilePanelOwners } from '../extensions/panelHosts'
import type { ExtensionPanelTab } from '../../lib/surfaces'
import '../extensions/extensionPanels.css'
import '../filesPanel.css'
import './botSidePanel.css'

const SideThreadColumn = lazy(() => import('../sideChats/SideThreadColumn').then((module) => ({ default: module.SideThreadColumn })))

/**
 * A bot's side panel: its own column docked right of the chat pane, as the app panel docks beside a thread. It opens
 * on the app panel's empty picker (`PanelPicker`): the bot's Browser, its Files folder and Agent settings (the About
 * content). Each picked opens as a tab in the app panel's tab strip (`.main-view-tabs`), whose + opens the picker again
 * as a new tab. As in a thread's panel, each page of the bot's browser is a tab of its own in that strip, named by its
 * page, and Browser in the picker opens another (the owner's own); a thread the bot started whose agent has a browser
 * has a tab there too. The panel slides in from the right edge as it fades in; the chat pane gives it room as it
 * opens. The browser can go full screen: the panel then takes the chat pane's place, the browser alone, until it leaves.
 */

export type BotSideView = 'browser' | 'terminal' | 'files' | 'settings' | 'thread' | 'extensionPanel'

const VIEWS: ReadonlyArray<{ view: BotSideView; label: string; icon: typeof Globe }> = [
  { view: 'browser', label: 'Browser', icon: Globe },
  { view: 'terminal', label: 'Terminal', icon: Terminal },
  { view: 'files', label: 'Files', icon: FolderOpen },
  { view: 'settings', label: 'Agent settings', icon: Settings }
]

/**
 * A bot of another computer: its browser, watched from here, a terminal in its files folder there (that computer's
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

/** One tab of the strip: a panel tab, or one browser the Browser tab shows (a page of the bot's, a started thread's). */
interface StripItem {
  key: string
  label: string
  /** Its tooltip, when more than its label (a page's address). */
  title?: string
  icon: typeof Globe
  browser?: boolean
  /** Who has the bot's page: "You" or the bot's name (`botTabHolderLabel`). */
  owner?: string
  selected: boolean
  select(): void
  /** None: nothing here closes it (a started thread's browser that is no longer open). */
  close?(): void
}

// ---------------------------------------------------------------------------------------------------------------
// Which tabs show: Agent settings follows the store's `aboutOpen` (the menu, the face and Pick a model open it), the
// Browser the browser store's split view (a preview's Expand opens it); Files is the panel's own.

export interface BotSidePanelState {
  open: boolean
  tabs: readonly BotSideTab[]
  active: number
  /** The view of the tab in front; null while it is the picker. */
  view: BotSideView | null
  /** Counts each time the bot's own browser was asked for from elsewhere (the chat preview's Expand). */
  ownBrowserAsked?: number
  /** Brings `view` to the front: its tab, else the picker in front becomes it, else a new tab. Opens the panel. */
  show(view: BotSideView): void
  /** The picker in front chose `view`: as `show`, and a picker whose view has a tab already gives way to it. */
  pick(view: BotSideView): void
  select(tabId: number): void
  closeTab(tabId: number): void
  /** The + of the tab strip: the picker as a new tab (the one already open, when there is one). */
  addPicker(): void
  /** A new Terminal tab in front, on `node` (null: this computer). */
  openTerminal(node: string | null): void
  close(): void
  toggle(): void
}

interface SideState { open: boolean; tabs: BotSideTab[]; active: number }

const pickerOnly = (id: number): SideState => ({ open: false, tabs: [{ id, view: null }], active: id })
/** The bot's terminals still open, each a tab again (another bot's chat, or this chat opened anew, closed the tabs). */
const terminalTabs = (botId: string, nextId: { current: number }): BotSideTab[] =>
  botTerminalsOf(botId).map((terminal) => ({ id: nextId.current++, view: 'terminal', terminal: terminal.id }))
/** A chat opens its panel closed, on its terminals when it has any, else on the picker. */
const opening = (botId: string, nextId: { current: number }): SideState => {
  const tabs = terminalTabs(botId, nextId)
  return tabs.length ? { open: false, tabs, active: tabs[0]!.id } : pickerOnly(nextId.current++)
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

/**
 * `browserInUse`: the bot's browser is open (a run of it opened a page, or left one open). Its strip then lists the
 * browser, so the owner sees it and can switch to it whatever they opened the panel on. `browserPages`: the ids of the
 * browser's pages (its in-app tabs, or the pages of a browser watched as pictures): a new one lists it again.
 */
export function useBotSidePanel(botId: string, browserInUse = false, browserPages: readonly string[] = []): BotSidePanelState {
  const aboutOpen = useBotsStore((s) => s.aboutOpen)
  const paneOpen = useBotBrowserStore((s) => s.pane === botId)
  const nextId = useRef(1)
  const wasPane = useRef(paneOpen)
  // How many times the bot's browser was asked for from elsewhere (the chat preview's Expand): it shows the bot's own.
  const [ownBrowserAsked, setOwnBrowserAsked] = useState(0)
  const [side, setSide] = useState<SideState>(() => {
    const view: BotSideView | null = aboutOpen ? 'settings' : paneOpen ? 'browser' : null
    if (view === null) return opening(botId, nextId)
    return { open: true, tabs: [...terminalTabs(botId, nextId), { id: 0, view }], active: 0 }
  })
  const current = useRef(side)
  current.current = side

  // The stores follow the tab in front of an open panel: Agent settings is `aboutOpen`, the Browser the split view.
  const apply = useCallback((next: SideState) => {
    current.current = next
    setSide(next)
    const view = next.open ? activeView(next) : null
    if (useBotsStore.getState().aboutOpen !== (view === 'settings')) useBotsStore.setState({ aboutOpen: view === 'settings' })
    const browser = useBotBrowserStore.getState()
    if (view === 'browser' && browser.pane !== botId) browser.openPane(botId)
    if (view !== 'browser' && browser.pane === botId) browser.closePane()
    // The panel's own change: the effect below follows only changes made elsewhere.
    wasPane.current = view === 'browser'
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

  const addPicker = useCallback(() => {
    const state = current.current
    const picker = state.tabs.find((tab) => tab.view === null)
    if (picker) return apply({ ...state, open: true, active: picker.id })
    const id = nextId.current++
    apply({ open: true, tabs: [...state.tabs, { id, view: null }], active: id })
  }, [apply])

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

  // Another bot's chat opens on the picker, closed.
  const shownBot = useRef(botId)
  useEffect(() => {
    if (shownBot.current === botId) return
    shownBot.current = botId
    const reset = opening(botId, nextId)
    current.current = reset
    setSide(reset)
  }, [botId])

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
  useEffect(() => {
    const was = wasPane.current
    wasPane.current = paneOpen
    const state = current.current
    if (paneOpen && !was) {
      setOwnBrowserAsked((count) => count + 1)
      show('browser')
    }
    else if (!paneOpen && was && state.open && activeView(state) === 'browser') closeTab(state.active)
  }, [paneOpen, show, closeTab])

  // The bot's browser comes into use (or is in use when its chat opens), or opens a page it did not have: the strip gets
  // a Browser tab. A panel with only the picker opens on the browser; a panel with other tabs keeps the one in front, the
  // picker the owner just added too. A Browser tab the owner closes stays closed until the browser is used again.
  const browserSeen = useRef<{ botId: string; inUse: boolean; pages: ReadonlySet<string> }>({ botId, inUse: false, pages: new Set() })
  const pagesKey = browserPages.join('\n')
  useEffect(() => {
    const pages = pagesKey ? pagesKey.split('\n') : []
    const seen = browserSeen.current.botId === botId ? browserSeen.current : { inUse: false, pages: new Set<string>() }
    const fresh = pages.some((page) => !seen.pages.has(page))
    browserSeen.current = { botId, inUse: browserInUse, pages: new Set(pages) }
    if (!browserInUse || (seen.inUse && !fresh)) return
    const state = current.current
    if (state.tabs.some((tab) => tab.view === 'browser')) return
    if (state.tabs.length === 1 && activeView(state) === null)
      return apply({ ...state, tabs: [{ ...state.tabs[0]!, view: 'browser' }] })
    apply({ ...state, tabs: [...state.tabs, { id: nextId.current++, view: 'browser' }] })
  }, [botId, browserInUse, pagesKey, apply])

  return { open: side.open, tabs: side.tabs, active: side.active, view: activeView(side), ownBrowserAsked, show, pick, select, closeTab, addPicker, openTerminal, close, toggle }
}

/** Text an extension panel offered, added to the bot's composer as an applet's is. */
function addToBotDraft(botId: string, text: string) {
  const store = useBotsStore.getState()
  const draft = store.drafts[botId] ?? ''
  store.setDraft(botId, draft ? `${draft}\n\n${text}` : text)
}

// ---------------------------------------------------------------------------------------------------------------
// Width, kept per profile like the sidebars' widths (the key About used, so a width set there carries over).

const WIDTH_KEY = 'mousse:bot-about-width'
const DEFAULT_WIDTH = 380
const MIN_WIDTH = 300
/**
 * The chat keeps at least this much beside the panel, and never less than the threads sidebar's width (lib/panelSplit);
 * the panel takes the rest, as the app's side panel does (a browser there is used at nearly the window's width). Full
 * screen is for the whole pane. Keep in sync with `--bot-chat-room` in bots.css.
 */
const MIN_CHAT_WIDTH = 240
/** The gutter right of the chat pane (`.bot-chat-pane` margin, bots.css). */
const CHAT_GUTTER = 8

function usePanelWidth(profileId: string) {
  const key = profileId ? profilePreferenceKey(profileId, WIDTH_KEY) : WIDTH_KEY
  const [width, setWidth] = useState(() => {
    const stored = Number.parseInt(window.localStorage.getItem(key) ?? '', 10)
    return Number.isFinite(stored) ? Math.max(MIN_WIDTH, stored) : DEFAULT_WIDTH
  })
  const update = useCallback((next: number, rowWidth?: number) => {
    const chatMin = conversationMinWidth(useAppStore.getState().threadsSidebarWidth, window.innerWidth, MIN_CHAT_WIDTH)
    const max = rowWidth ? rowWidth - chatMin - CHAT_GUTTER : Infinity
    // No room for the panel's minimum beside the chat's: the panel already shows only what is left (bots.css), so the
    // edge stays put and the saved width is kept for a wider window.
    if (max < MIN_WIDTH) return
    const value = Math.round(Math.min(max, Math.max(MIN_WIDTH, next)))
    setWidth(value)
    window.localStorage.setItem(key, String(value))
  }, [key])
  return [width, update] as const
}

/** The width of the row the panel shares with the chat pane, which bounds its width. */
const rowWidthOf = (handle: HTMLElement) => handle.closest('.bot-side-slide')?.parentElement?.getBoundingClientRect().width

/**
 * The panel's width on screen: its saved width, or less where the row keeps the chat's minimum (bots.css). A drag or key
 * starts from it, so the edge moves at once rather than first working through width the panel does not show.
 */
const shownWidthOf = (handle: HTMLElement, saved: number) => {
  const shown = handle.closest('.bot-side')?.getBoundingClientRect().width ?? 0
  return shown > 0 ? Math.min(saved, Math.round(shown)) : saved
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
 * The threads the bot started whose agent has a browser open (or one that stopped by itself), in the order its header
 * lists them: each is a tab of the panel's strip after the bot's own pages. Their state is the threads' own
 * (`browser.view.*`), read only while the Browser view is in front.
 */
export function botBrowserThreadTabs(threads: readonly BotLaunchedThread[] | undefined, views: Readonly<Record<string, ThreadBrowserView | undefined>>): BotLaunchedThread[] {
  return (threads ?? []).filter((thread) => {
    const view = views[thread.threadId]
    return Boolean(view && (view.open || view.stopped))
  })
}

/** What the owner chose in the strip: the bot's own browser (`OWN_BROWSER`), a started thread's id, or nothing yet (null). */
export const OWN_BROWSER = ''

/**
 * The browser the Browser view shows: the bot's own when chosen, the thread tab chosen while it is there, else the bot's
 * own when it has used it, else the first thread's. Null is the bot's own.
 */
export function shownBrowserTab(chosen: string | null, tabs: readonly Pick<BotLaunchedThread, 'threadId'>[], own: boolean): string | null {
  if (chosen === OWN_BROWSER) return null
  if (chosen !== null && tabs.some((tab) => tab.threadId === chosen)) return chosen
  if (own || tabs.length === 0) return null
  return tabs[0]!.threadId
}

/** Keeps one started thread's browser state read while the Browser view is in front; draws nothing. */
function ThreadBrowserProbe({ threadId }: { threadId: string }) {
  useThreadBrowser(threadId)
  return null
}

/**
 * The pages of the bot's own browser the strip shows as tabs: each open tab, while the browser is open and this window
 * may use it (a bot of another computer at Use, or out of reach, shows one Browser tab instead).
 */
export function botBrowserPages(view: BotBrowserView | undefined, blocked: string | undefined): NonNullable<BotBrowserView['tabs']> {
  if (!view?.open || blocked) return []
  return view.tabs ?? []
}

function BrowserView({ bot, view, native, fullScreen, tabs, shown, threadView }: {
  bot: BotSummary
  view: BotBrowserView | undefined
  /** A bot of this computer: its own browser is its in-app tabs (`botHasNativeBrowser`), unless it browses in the background. */
  native: boolean
  fullScreen: WatchedBrowserFullScreen
  tabs: readonly BotLaunchedThread[]
  shown: string | null
  threadView: ThreadBrowserView | undefined
}) {
  const busy = useBotBrowserStore((state) => state.busy)
  // A bot of another computer opens its browser from here only with Full bot access there, while it is reached.
  const blocked = botSetupBlock(bot)
  const thread = shown === null ? undefined : tabs.find((tab) => tab.threadId === shown)
  let pane: ReactNode
  if (native && !thread) pane = <BotNativeBrowserSlot bot={bot} homeThreadId={bot.homeThreadId!} fullScreen={fullScreen} />
  else if (thread && threadView) pane = <ThreadBrowserPane threadId={thread.threadId} view={threadView} label={`${thread.title}: the agent's browser`} fullScreen={fullScreen} />
  else if (view) pane = <BotBrowserPane bot={bot} view={view} fullScreen={fullScreen} />
  else pane = <div className="bot-side-empty">
    <Globe size={20} strokeWidth={1.6} aria-hidden />
    <p>{bot.name} hasn’t used its browser yet.</p>
    <button type="button" className="settings-btn" disabled={busy || Boolean(blocked)} title={blocked} onClick={() => void useBotBrowserStore.getState().open(bot.id, undefined)}>Open it</button>
  </div>
  return <>
    {/* The browsers of the threads it started are this computer's alone to show. */}
    {!bot.lives && (bot.threads ?? []).map((item) => <ThreadBrowserProbe key={item.threadId} threadId={item.threadId} />)}
    {pane}
  </>
}

/** Bots' home threads whose last in-app tab the owner closed: showing Browser again opens none until they open one. */
const lastTabClosed = botLastTabClosed

/**
 * A bot of this computer browses in in-app tabs: the one Browser panel is laid over this view with that bot's tabs
 * (`BrowserDockSlot`), the pages themselves (typing, menus, file pickers, passkeys). Shown with no tab yet, it opens one
 * in the bot's partition, ready to sign in to a site; the owner closing the last tab leaves it closed.
 */
function BotNativeBrowserSlot({ bot, homeThreadId, fullScreen }: { bot: BotSummary; homeThreadId: string; fullScreen: WatchedBrowserFullScreen }) {
  useEffect(() => {
    const store = useAppStore.getState()
    if (lastTabClosed.has(homeThreadId) || botBrowserTabs(store.browserTabs, homeThreadId).length > 0) return
    store.addBrowserTab(homeThreadId, { bot: true })
  }, [homeThreadId])
  return <BrowserDockSlot className="bot-native-browser-slot" botBrowser={{ botId: bot.id, homeThreadId }} fullScreen={fullScreen} />
}

/**
 * The panel itself: the tab strip, the view (each switch fades and slides in from the side of its tab), and the left
 * edge that drags the width. It mounts while open and for the slide out.
 */
export function BotSidePanel({ bot, state, browser, folder, file, opened = 0, onFile, views }: {
  bot: BotSummary
  state: BotSidePanelState
  browser: BotBrowserView | undefined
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
  const [width, setWidth] = usePanelWidth(profileId)
  const [mounted, setMounted] = useState(open)
  const [shown, setShown] = useState(open)
  const [settled, setSettled] = useState(open)
  useEffect(() => {
    if (open) {
      setMounted(true)
      if (motionOff()) { setShown(true); setSettled(true); return }
      // Two frames: the closed state is laid out first, so the change to open is a transition.
      let inner = 0
      const outer = requestAnimationFrame(() => { inner = requestAnimationFrame(() => setShown(true)) })
      return () => { cancelAnimationFrame(outer); cancelAnimationFrame(inner) }
    }
    setShown(false)
    setSettled(false)
    if (motionOff()) { setMounted(false); return }
    // transitionend, or this backstop when it never comes (a tab hidden mid-slide).
    const timer = window.setTimeout(() => setMounted(false), scaleMotionMs(200) + 80)
    return () => window.clearTimeout(timer)
  }, [open])

  // The browsers the Browser tab shows: the bot's own (each of its pages a tab of the strip), and one per thread it
  // started whose agent has a browser. The threads' state is read only while the view is in front.
  const browserFront = open && view === 'browser'
  const [chosen, setChosen] = useState<string | null>(null)
  useEffect(() => { setChosen(null) }, [bot.id])
  useEffect(() => { if (state.ownBrowserAsked) setChosen(OWN_BROWSER) }, [state.ownBrowserAsked])
  const tabIds = useThreadBrowserStore((s) => botBrowserThreadTabs(bot.threads, s.views).map((thread) => thread.threadId).join('\n'))
  // The started threads whose browser the owner can close from here (it is open, on this computer).
  const closableIds = useThreadBrowserStore((s) => (bot.threads ?? []).filter((thread) => threadBrowserClosable(thread.threadId, s.views[thread.threadId])).map((thread) => thread.threadId).join('\n'))
  const tabs = useMemo(() => {
    const ids = new Set(tabIds ? tabIds.split('\n') : [])
    return (bot.threads ?? []).filter((thread) => ids.has(thread.threadId))
  }, [tabIds, bot.threads])
  const shownThread = shownBrowserTab(chosen, tabs, Boolean(browser))
  const blocked = botSetupBlock(bot)
  // A bot of this computer browses in in-app tabs of its home thread, each a tab of this strip, the same list its chat's
  // preview reads; only a bot working in its browser without a window (`background`) is still watched as pictures. Its
  // open tabs show at once; with none, the panel waits for its browser's state, so a bot working in the background
  // never gets a tab opened for nothing.
  const allBrowserTabs = useAppStore((s) => s.browserTabs)
  const homeTabs = bot.homeThreadId ? botBrowserTabs(allBrowserTabs, bot.homeThreadId) : []
  const native = (browser !== undefined || homeTabs.length > 0) && botHasNativeBrowser(bot, browser, profileId)
  const nativeActiveId = useAppStore((s) => (bot.homeThreadId ? s.browserActiveTabByThread[bot.homeThreadId] : undefined))
  const nativeTabs = native ? homeTabs : []
  const activeNativeTab = nativeTabs.find((tab) => tab.id === nativeActiveId) ?? nativeTabs[0]
  const pages = native ? [] : botBrowserPages(browser, blocked)
  const shownPage = pages.find((page) => page.id === browser?.tabId)?.id ?? pages[0]?.id
  const threadView = useThreadBrowserStore((s) => (shownThread ? s.views[shownThread] : undefined))

  // A Terminal tab is named by the computer its terminal runs on.
  const terminals = useBotTerminals((s) => s.terminals)
  const terminalComputers = useBotTerminalComputers()
  const computerName = (terminal: string | undefined): string | null => {
    const node = terminal ? terminals[terminal]?.node : null
    return node ? terminalComputers.find((entry) => entry.node === node)?.name ?? UNKNOWN_COMPUTER_NAME : null
  }

  // Full screen holds while a browser is the view in front of an open panel; anything else leaves it.
  const [full, setFull] = useState(false)
  // The bot's in-app browser with no tab left (its last closed elsewhere) has no toolbar to leave full screen from.
  const fullScreen = full && browserFront && (shownThread ? Boolean(threadView) : native ? nativeTabs.length > 0 : Boolean(browser))
  useEffect(() => { if (full && !fullScreen) setFull(false) }, [full, fullScreen])

  // The way a switch moves: from the side of the tab picked.
  const order = state.tabs.findIndex((tab) => tab.id === state.active)
  const previous = useRef(order)
  const from = useRef<'left' | 'right' | null>(null)
  if (previous.current !== order) {
    from.current = order > previous.current ? 'right' : 'left'
    previous.current = order
  }

  const startResize = (event: PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = shownWidthOf(event.currentTarget, width)
    const rowWidth = rowWidthOf(event.currentTarget)
    event.currentTarget.setPointerCapture(event.pointerId)
    const before = [document.body.style.cursor, document.body.style.userSelect] as const
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    const move = (moveEvent: globalThis.PointerEvent) => setWidth(startWidth - (moveEvent.clientX - startX), rowWidth)
    const stop = () => {
      ;[document.body.style.cursor, document.body.style.userSelect] = before
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
  }
  const resizeKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    setWidth(shownWidthOf(event.currentTarget, width) + (event.key === 'ArrowLeft' ? 16 : -16), rowWidthOf(event.currentTarget))
  }

  const extensionTabs = useBotPanelTabs(bot.id)
  const installedExtensions = useExtensionsStore((s) => s.installed)
  // Extensions connected to this bot offer their panels in the picker; a bot of another computer has none here.
  const panelChoices = views ? [] : botPanelChoices(installedExtensions, bot.id)
  const sideThreadId = useOpenBotSideThread(bot.id)
  const threadTitle = useAppStore((s) => s.threads.find((thread) => thread.id === sideThreadId)?.name)
    ?? bot.threads?.find((thread) => thread.threadId === sideThreadId)?.title
    ?? 'Thread'
  if (!mounted) return null

  const browsers = useBotBrowserStore.getState
  // Browser in the picker, as a thread panel's: shows the browser the first time; once the Browser tab is there, it opens
  // another page of the owner's own (the browser opens for them on it when it is closed).
  const pickView = (entry: BotSideView) => {
    const hadBrowser = entry === 'browser' && state.tabs.some((tab) => tab.view === 'browser')
    state.pick(entry)
    // Picking Browser asks for the bot's own browser: it opens a tab again, though the owner closed the last one.
    if (entry === 'browser' && native) {
      lastTabClosed.delete(bot.homeThreadId!)
      setChosen(OWN_BROWSER)
    }
    if (!hadBrowser || blocked) return
    setChosen(OWN_BROWSER)
    // Shown the first time, the bot's own browser opens a tab when it has none (`BotNativeBrowserSlot`).
    if (native) useAppStore.getState().addBrowserTab(bot.homeThreadId!, { bot: true })
    else if (pages.length) void browsers().tab(bot.id, { op: 'new' })
    else void browsers().open(bot.id, undefined)
  }
  /** The strip's tabs: each panel tab, the Browser one as each page of the bot's browser and each started thread's browser. */
  const stripItems = (panelTabs: readonly BotSideTab[]): StripItem[] => panelTabs.flatMap((tab): StripItem[] => {
    const front = tab.id === state.active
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
    if (tab.view !== 'browser') {
      const entry = VIEWS.find((item) => item.view === tab.view)
      const label = tab.view === 'terminal' ? botTerminalTabLabel(computerName(tab.terminal)) : entry?.label ?? 'New tab'
      return [{ key: `panel:${tab.id}`, label, icon: entry?.icon ?? Plus, selected: front, select: () => state.select(tab.id), close: () => state.closeTab(tab.id) }]
    }
    const own: StripItem[] = nativeTabs.length
      ? nativeTabs.map((page, index) => {
        const label = browserTabLabel(page, index, nativeTabs.length)
        const owner = botTabHolderLabel(page, bot.name)
        return {
          key: `tab:${page.id}`, label, owner, title: `${page.url && page.url !== 'about:blank' ? `${label}\n${page.url}` : label}\n${owner === 'You' ? 'You have this tab' : `${owner} has this tab`}`, icon: Globe, browser: true,
          selected: front && shownThread === null && page.id === activeNativeTab?.id,
          select: () => {
            state.select(tab.id)
            setChosen(OWN_BROWSER)
            useAppStore.getState().setActiveBrowserTab(bot.homeThreadId!, page.id)
          },
          close: () => {
            const store = useAppStore.getState()
            store.closeBrowserTab(page.id)
            if (botBrowserTabs(useAppStore.getState().browserTabs, bot.homeThreadId!).length > 0) return
            lastTabClosed.add(bot.homeThreadId!)
            // The last page closed: with no thread's browser beside it, the Browser tab goes too.
            // A started thread's browser still being looked up may yet need the tab.
            const views = useThreadBrowserStore.getState().views
            const pending = !bot.lives && (bot.threads ?? []).some((thread) => views[thread.threadId] === undefined)
            if (tabs.length === 0 && !pending) state.closeTab(tab.id)
          }
        }
      })
      : pages.length
      ? pages.map((page, index) => {
        const label = browserTabLabel(page, index, pages.length)
        return {
          key: `page:${page.id}`, label, title: page.url && page.url !== 'about:blank' ? `${label}\n${page.url}` : label, icon: Globe, browser: true,
          selected: front && shownThread === null && page.id === shownPage,
          select: () => {
            state.select(tab.id)
            setChosen(OWN_BROWSER)
            if (page.id !== browser?.tabId) void browsers().tab(bot.id, { op: 'show', tabId: page.id })
          },
          close: () => {
            const last = pages.length === 1
            void browsers().tab(bot.id, { op: 'close', tabId: page.id }).then(() => {
              // A close that did not go through is never silent: the browser shows, its line saying why.
              const { error, errorDetail } = browsers()
              if (error) {
                // Showing the browser opens its pane, which clears the line: it is put back.
                state.select(tab.id)
                setChosen(OWN_BROWSER)
                useBotBrowserStore.setState({ error, errorDetail })
                return
              }
              // The browser's last page closed the browser: with no thread's browser beside it, its tab goes too.
              if (last && tabs.length === 0) state.closeTab(tab.id)
            })
          }
        }
      })
      : [{ key: `panel:${tab.id}`, label: 'Browser', icon: Globe, browser: true, selected: front && shownThread === null,
        select: () => { state.select(tab.id); setChosen(OWN_BROWSER) }, close: () => state.closeTab(tab.id) }]
    const threads = tabs.map((thread): StripItem => ({
      key: `thread:${thread.threadId}`, label: thread.title, title: `${thread.title}: the agent's browser`, icon: Bot, browser: true,
      selected: front && shownThread === thread.threadId,
      select: () => { state.select(tab.id); setChosen(thread.threadId) },
      // The owner closes the browser a thread the bot started left open, whichever of its turns opened it.
      ...(closableIds.split('\n').includes(thread.threadId)
        ? { close: () => void closeThreadBrowser(thread.threadId) }
        : {})
    }))
    return [...own, ...threads]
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
  // The browser is watched only while the panel is open: sliding out, it asks for no more pictures.
  else if (view === 'browser') body = open ? <BrowserView bot={bot} view={browser} native={native} fullScreen={{ on: fullScreen, toggle: () => setFull(!fullScreen) }}
    tabs={tabs} shown={shownThread} threadView={threadView} /> : null
  else if (view === 'terminal') {
    const terminal = state.tabs.find((tab) => tab.id === state.active)?.terminal
    body = terminal ? <BotTerminalView terminalId={terminal} onOpenElsewhere={state.openTerminal} /> : null
  }
  // A bot of another computer: its files folder there, read from that computer (`BotRemoteFiles`).
  else if (view === 'files') body = bot.lives
    ? <BotRemoteFiles bot={bot} file={file} opened={opened} onFile={onFile} />
    : <FilesView bot={bot} folder={folder} file={file} opened={opened} onFile={onFile} />
  else body = <PanelPicker>
    {VIEWS.filter((entry) => !views || views.includes(entry.view)).map(({ view: entry, label, icon }) => <li key={entry}><PanelPickerRow icon={icon} label={label} onPick={() => pickView(entry)} /></li>)}
    {panelChoices.length > 0 && <li role="presentation" className="surface-menu-heading">Extensions</li>}
    {panelChoices.map((choice) => <li key={`${choice.extensionId}:${choice.panel.id}`}>
      <PanelPickerRow icon={Puzzle} label={choice.panel.title}
        onPick={() => void openExtensionPanel({ extensionId: choice.extensionId, panelId: choice.panel.id, ownerKind: 'bot', ownerId: bot.id }).catch(() => {})} />
    </li>)}
  </PanelPicker>
  // The picker alone has no tab: as the app panel's, it shows by itself.
  const strip = stripItems(state.tabs.length === 1 && view === null ? [] : state.tabs)

  return <div className={`bot-side-slide${shown ? ' is-open' : ''}${settled ? ' is-settled' : ''}${fullScreen ? ' is-fullscreen' : ''}`} inert={!open || undefined}
    onTransitionEnd={(event) => {
      if (event.target !== event.currentTarget || event.propertyName !== 'width') return
      if (open) setSettled(true)
      else setMounted(false)
    }}>
    <aside className="bot-side" style={fullScreen ? undefined : { width }} aria-label={`${bot.name}'s side panel`} data-view={view ?? 'picker'}>
      <div className="panel-sidebar-resize-handle bot-side-resize" role="separator" aria-orientation="vertical" aria-label="Resize side panel" tabIndex={0}
        onPointerDown={startResize} onKeyDown={resizeKey} />
      <div className="header bot-side-header">
        <nav className="main-view-tabs bot-side-tabs" aria-label={`${bot.name}'s side panel view`}>
          {strip.map((item) => {
            const Icon = item.icon
            // Middle-click closes a tab; stopping the press keeps Chromium's autoscroll away.
            return <div key={item.key} className={`main-view-tab${item.selected ? ' active' : ''}${item.browser ? ' is-browser' : ''}`}
              onMouseDown={item.close ? (event) => { if (event.button === 1) event.preventDefault() } : undefined}
              onAuxClick={item.close ? (event) => { if (event.button === 1) item.close!() } : undefined}>
              <button type="button" className="main-view-tab-select" aria-current={item.selected ? 'page' : undefined} title={item.title ?? item.label} onClick={item.select}>
                <Icon size={14} strokeWidth={2} className="main-view-tab-icon" />
                <span className="main-view-tab-label">{item.label}</span>
                {item.owner && <span className="main-view-tab-owner">{item.owner}</span>}
              </button>
              {item.close && <button type="button" className="main-view-tab-close" aria-label={`Close ${item.label}`} onClick={item.close}><X size={12} strokeWidth={2} /></button>}
            </div>
          })}
          {strip.length > 0 && <div className="main-view-tab-add-wrap">
            <button type="button" className="main-view-tab-add" aria-label="New tab" title="New tab" onClick={state.addPicker}><Plus size={14} strokeWidth={2} /></button>
          </div>}
        </nav>
        <button type="button" className="main-view-tab-add bot-side-close" aria-label="Close side panel" title="Close" onClick={state.close}><X size={14} strokeWidth={2} /></button>
      </div>
      <div key={state.active} className={`bot-side-view${from.current ? ` from-${from.current}` : ''}`}>{body}</div>
    </aside>
  </div>
}
