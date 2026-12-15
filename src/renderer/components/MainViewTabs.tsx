import { MarkdownFileSpeechControls } from '../readAloud/MarkdownFileSpeechControls'
import { setReferenceDragData } from '../../shared/chatReferences'
import { filesEntryReference } from '../utils/fileReference'
import { useFileWorkspaceStore } from '../stores/filesStore'
import { closeFileTab, fileTabRoot, useFileTabStatus } from '../services/fileTabs'
import { useActiveFileWorkspace } from '../hooks/useActiveFileWorkspace'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import type { MainView } from '../../shared/types'
import { BrowserTab, ChevronLeft, FileText, FolderOpen, GitCompare, GitPullRequest, Globe, LayoutGrid, MessagesSquare, Plus, RowSubagent, Terminal, X } from '../lib/icons'
import { sideChatTitle, useOpenSideChat, useSideChatsStore } from '../stores/sideChatsStore'
import { useShownBotThread } from '../lib/botThread'
import { useOpenSubagent } from '../stores/sideThreadStore'
import { closeSubagentSideTab } from '../lib/sideThreadActions'
import { documentTabsForThread, shownDocumentTab, useAppStore } from '../stores/appStore'
import { confirmNavigation } from '../services/navigationGuards'
import { surfaceTabItems, tabDevices, type SurfaceTabItem } from '../lib/surfaces'
import { closeAttachedTerminal, terminalRoute } from '../lib/localTabs'
import { focusInitialMenuItem, useMenuKeyboard } from '../hooks/useMenuKeyboard'
import { terminalLocations } from '../lib/folderLabel'
import { UNKNOWN_COMPUTER_NAME, useComputers } from '../lib/computers'
import { SurfaceChoiceList } from './OpenSurfaceMenu'
import { useThreadBrowserStore } from '../stores/threadBrowserStore'
import { panelOwnerKey, useExtensionsStore } from '../stores/extensionsStore'
import { Puzzle } from './extensions/extensionIcons'
import { openExtensionPanel, ownerPanelTabs, threadPanelChoices, useProfilePanelOwners } from './extensions/panelHosts'
import './extensions/extensionPanels.css'
import { incognitoTabOwner, tabShownIn, terminalShownIn } from '../lib/incognitoTabs'
import { tabsKeyOf } from '../lib/composerKey'

const TAB_ICONS = {
  browser: Globe,
  terminal: Terminal,
  files: FolderOpen,
  git: GitCompare,
  pullRequest: GitPullRequest,
  sideChats: MessagesSquare,
  documents: FileText,
  subagent: RowSubagent,
  extensionPanel: Puzzle
} as const

/** The panel's tab strip: the active thread's surfaces. */
export function MainViewTabs() {
  return <ThreadViewTabs />
}

function ThreadViewTabs() {
  const mainView = useAppStore((state) => state.mainView)
  const profileId = useAppStore((state) => state.profileId)
  const activeThreadId = useAppStore((state) => state.activeThreadId)
  // An incognito chat shows only its own browser tabs, never one kept in every thread nor an ordinary thread's.
  const incognitoOwner = useAppStore((state) => incognitoTabOwner(state))
  const opened = useAppStore((state) => state.openedSurfaceKinds)
  const terminals = useAppStore((state) => state.projectTerminalTabs)
  const threads = useAppStore((state) => state.threads)
  const browsers = useAppStore((state) => state.browserTabs)
  const documentTabs = useAppStore((state) => state.documentTabs)
  const documents = documentTabsForThread(documentTabs, activeThreadId)
  // A new chat with Incognito on keeps its selected tabs under its own key, never the blank composer's `__standalone__`.
  const activeTerminalId = useAppStore((state) => state.activeProjectTerminalTabByThread[tabsKeyOf(state)])
  const activeBrowserId = useAppStore((state) => state.browserActiveTabByThread[tabsKeyOf(state)])
  // The thread agent's browser shows over the Browser view's tabs: none of the person's own tabs is the one on screen.
  const agentView = useThreadBrowserStore((state) => activeThreadId !== null && state.pane === activeThreadId && Boolean(state.views[activeThreadId]))
  const activeDocumentId = useAppStore((state) => shownDocumentTab(state)?.id)
  const openSideChat = useOpenSideChat(activeThreadId)
  const openSubagent = useOpenSubagent(activeThreadId)
  const subagentOnly = useShownBotThread() !== null
  const installedExtensions = useExtensionsStore((state) => state.installed)
  const panelSessions = useExtensionsStore((state) => state.openSessions)
  const extensionConnections = useExtensionsStore((state) => state.connections)
  const profilePanelOwners = useProfilePanelOwners((state) => state.owners)
  const activePanelSession = useExtensionsStore((state) => (activeThreadId ? state.activePanelSessionByOwner[panelOwnerKey('thread', activeThreadId)] : undefined))
  const extensionPanels = activeThreadId ? ownerPanelTabs('thread', activeThreadId, panelSessions, installedExtensions, profilePanelOwners) : []
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuPosition, setMenuPosition] = useState({ top: 0, left: 0 })
  const addRef = useRef<HTMLDivElement>(null)
  const stripRef = useRef<HTMLElement>(null)
  // The tab being closed while focus was in it: once it is gone, focus goes to the tab shown next.
  const closingKey = useRef<string | null>(null)
  const addButtonRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const closeMenu = useCallback(() => {
    setMenuOpen(false)
    addButtonRef.current?.focus()
  }, [])
  const onMenuKeyDown = useMenuKeyboard(menuRef, closeMenu)

  const visibleTerminals = terminals.filter((tab) => terminalShownIn(tab, activeThreadId, incognitoOwner))
  const visibleBrowsers = browsers.filter((tab) => tabShownIn(tab, activeThreadId, incognitoOwner))
  // A terminal runs on its thread's computer, unless it was opened as this computer's; its folder is the one the app
  // started it in.
  const terminalNodes = visibleTerminals.map((tab) => ({
    tab,
    node: tab.ownerThreadId && !tab.local ? threads.find((thread) => thread.id === tab.ownerThreadId)?.node : undefined
  }))
  const threadNode = activeThreadId ? threads.find((thread) => thread.id === activeThreadId)?.node : undefined
  const { byNode } = useComputers(Boolean(threadNode) || terminalNodes.some((entry) => entry.node))
  const threadComputer = threadNode ? byNode[threadNode]?.name ?? UNKNOWN_COMPUTER_NAME : undefined
  const devices = tabDevices({ threadId: activeThreadId, threadComputer, terminals: visibleTerminals, browsers: visibleBrowsers })
  const { scope, workspace } = useActiveFileWorkspace()
  const dirtyPaths = useFileTabStatus((s) => s.dirtyPaths[scope])
  const items = surfaceTabItems({
    files: workspace?.openPaths,
    opened,
    terminals: visibleTerminals,
    browsers: visibleBrowsers,
    documents,
    ...(openSideChat ? { openSideChat: sideChatTitle(openSideChat) } : {}),
    ...(openSubagent ? { openSubagent: { id: openSubagent.id, title: openSubagent.title } } : {}),
    ...(devices ? { devices } : {}),
    extensionPanels,
    terminalLocations: terminalLocations(terminalNodes.map(({ tab, node }) => ({
      id: tab.id,
      cwd: tab.cwd,
      node,
      computerName: node ? byNode[node]?.name ?? UNKNOWN_COMPUTER_NAME : undefined
    })))
  }).filter((item) => !subagentOnly || item.view === 'subagent')
  const visibleViews = items.map((item) => item.view).join(',')

  useEffect(() => {
    if (!visibleViews || subagentOnly) return
    const views = visibleViews.split(',')
    if (views.includes(mainView)) return
    useAppStore.setState({ mainView: views[0] as SurfaceTabItem['view'] })
  }, [visibleViews, mainView, subagentOnly])

  useEffect(() => {
    if (!menuOpen) return
    const dismiss = (event: PointerEvent) => {
      if (!addRef.current?.contains(event.target as Node) && !menuRef.current?.contains(event.target as Node)) setMenuOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeMenu()
    }
    const onResize = () => setMenuOpen(false)
    window.addEventListener('pointerdown', dismiss)
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', onResize)
    focusInitialMenuItem(menuRef.current)
    return () => {
      window.removeEventListener('pointerdown', dismiss)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onResize)
    }
  }, [menuOpen, closeMenu])

  const select = async (item: SurfaceTabItem) => {
    // The open side chat's tab, shown: back to the list.
    if (item.back && item.view === useAppStore.getState().mainView && activeThreadId) {
      useSideChatsStore.getState().open(activeThreadId, null)
      return
    }
    // Leaving the current view may discard an unsaved agent draft.
    if (item.view !== useAppStore.getState().mainView && !await confirmNavigation()) return
    const store = useAppStore.getState()
    if (store.activeThreadId !== activeThreadId || store.profileId !== profileId) return
    if (item.view === 'subagent' || item.view === 'extensionPanel') useAppStore.setState({ mainView: item.view })
    else store.setMainView(item.view)
    if (item.view === 'extensionPanel' && item.resourceId && activeThreadId)
      useExtensionsStore.getState().setActivePanelSession(panelOwnerKey('thread', activeThreadId), item.resourceId)
    store.setMainAreaOpen(true)
    if (item.view === 'files') {
      const files = useFileWorkspaceStore.getState()
      if (item.resourceId) files.activateFile(scope, item.resourceId)
      else files.deactivateFile(scope)
    }
    if (item.view === 'terminal' && item.resourceId) {
      store.setActiveProjectTerminalTab(store.activeThreadId, item.resourceId)
    }
    if (item.view === 'browser' && item.resourceId) {
      // Any tab, the one last shown too, comes out from under the agent's browser.
      if (activeThreadId && useThreadBrowserStore.getState().pane === activeThreadId) useThreadBrowserStore.getState().closePane(activeThreadId)
      store.setActiveBrowserTab(store.activeThreadId, item.resourceId)
    }
    if (item.view === 'documents' && item.resourceId) {
      store.setActiveDocumentTab(item.resourceId)
    }
  }

  const close = (item: SurfaceTabItem) => {
    const store = useAppStore.getState()
    // Closing the last tab closes the panel with it.
    const last = items.length === 1
    const closePanelIfLast = () => {
      const current = useAppStore.getState()
      if (last && current.activeThreadId === activeThreadId && current.profileId === profileId) current.setMainAreaOpen(false)
    }
    if (item.view === 'files' && item.resourceId) {
      void closeFileTab(scope, item.resourceId).then((closed) => { if (closed) closePanelIfLast() })
      return
    }
    if (item.view === 'terminal' && item.resourceId) {
      const tab = store.projectTerminalTabs.find((entry) => entry.id === item.resourceId)
      // A terminal this window found running on the thread's computer is only let go of here: it keeps running there,
      // and this computer stops reading it.
      if (tab?.attached && tab.ptyId && tab.ownerThreadId) {
        closeAttachedTerminal(tab.ownerThreadId, tab.ptyId)
        void window.mousse.pty.detach(tab.ptyId, terminalRoute(tab)).catch(() => {})
      } else if (tab?.ptyId) void window.mousse.pty.kill(tab.ptyId, terminalRoute(tab)).catch(() => {})
      store.closeProjectTerminalTab(item.resourceId)
      const remaining = store.projectTerminalTabs.filter(
        (tab) => tab.id !== item.resourceId && terminalShownIn(tab, store.activeThreadId, incognitoTabOwner(store))
      )
      if (remaining.length === 0) store.closeSurfaceKind('terminal')
      closePanelIfLast()
      return
    }
    if (item.view === 'browser' && item.resourceId) {
      store.closeBrowserTab(item.resourceId)
      const remaining = store.browserTabs.filter((tab) => tab.id !== item.resourceId && tabShownIn(tab, store.activeThreadId, incognitoTabOwner(store)))
      if (remaining.length === 0) store.closeSurfaceKind('browser')
      closePanelIfLast()
      return
    }
    if (item.view === 'documents' && item.resourceId) {
      store.closeDocumentTab(item.resourceId)
      closePanelIfLast()
      return
    }
    if (item.view === 'subagent') {
      if (activeThreadId) closeSubagentSideTab(activeThreadId)
      return
    }
    if (item.view === 'extensionPanel' && item.resourceId) {
      void useExtensionsStore.getState().closePanel(item.resourceId).then(closePanelIfLast, () => {})
      return
    }
    store.closeSurfaceKind(item.view)
    closePanelIfLast()
  }

  const active = (item: SurfaceTabItem) => {
    if (item.view !== mainView) return false
    if (item.view === 'terminal') return item.resourceId === activeTerminalId || (!activeTerminalId && item === items.find((entry) => entry.view === 'terminal'))
    if (item.view === 'browser') return !agentView && (item.resourceId === activeBrowserId || (!activeBrowserId && item === items.find((entry) => entry.view === 'browser')))
    if (item.view === 'files') return (item.resourceId ?? null) === (workspace?.activePath ?? null)
    if (item.view === 'documents') return item.resourceId === activeDocumentId
    if (item.view === 'extensionPanel') return item.resourceId === activePanelSession || (!extensionPanels.some((panel) => panel.sessionKey === activePanelSession) && item === items.find((entry) => entry.view === 'extensionPanel'))
    return true
  }

  const openViews = new Set<MainView>(items.map((item) => item.view))
  // The + menu's Extensions: panels of extensions on for this thread. A thread of another computer runs its own.
  const activeProjectId = threads.find((thread) => thread.id === activeThreadId)?.projectId ?? null
  const panelChoices = activeThreadId && !threadNode ? threadPanelChoices(installedExtensions, extensionConnections, { id: activeThreadId, projectId: activeProjectId }) : []
  const openPanelChoice = async (extensionId: string, panelId: string) => {
    setMenuOpen(false)
    if (!activeThreadId) return
    if (useAppStore.getState().mainView !== 'extensionPanel' && !await confirmNavigation()) return
    const sessionKey = await openExtensionPanel({ extensionId, panelId, ownerKind: 'thread', ownerId: activeThreadId }).catch(() => null)
    const store = useAppStore.getState()
    if (!sessionKey || store.activeThreadId !== activeThreadId || store.profileId !== profileId) return
    useAppStore.setState({ mainView: 'extensionPanel', mainAreaOpen: true })
  }
  // An open panel's menu row focuses its tab; of several browser tabs, the one last selected.
  const focusOpen = (view: MainView) => {
    const tabs = items.filter((item) => item.view === view)
    const item = tabs.find((entry) => entry.view === 'browser' && entry.resourceId === activeBrowserId) ?? tabs[0]
    if (item) void select(item)
  }

  const tabSelect = (key: string) =>
    [...(stripRef.current?.querySelectorAll<HTMLElement>('[data-tab-key]') ?? [])]
      .find((element) => element.dataset.tabKey === key)?.querySelector<HTMLButtonElement>('.main-view-tab-select')
  const activeKey = items.find((item) => active(item))?.key
  // Files and documents close with Delete; a terminal or browser is not closed by a stray key.
  const closesWithDelete = (item: SurfaceTabItem) => (item.view === 'files' || item.view === 'documents') && Boolean(item.resourceId)
  const closeFocused = (item: SurfaceTabItem) => {
    closingKey.current = item.key
    close(item)
  }
  const itemKeys = items.map((item) => item.key).join('\n')

  useLayoutEffect(() => {
    const key = closingKey.current
    if (!key || itemKeys.split('\n').includes(key)) return
    closingKey.current = null
    const next = activeKey ? tabSelect(activeKey) : undefined
    if (next) next.focus()
    else stripRef.current?.focus()
  }, [itemKeys, activeKey])

  // Keep the shown tab in view (an applet opened from the transcript) by scrolling the strip only, without moving focus.
  useEffect(() => {
    const strip = stripRef.current
    const tab = activeKey ? tabSelect(activeKey)?.parentElement : undefined
    if (!strip || !tab) return
    const outer = strip.getBoundingClientRect()
    const inner = tab.getBoundingClientRect()
    if (inner.left < outer.left) strip.scrollLeft -= outer.left - inner.left
    else if (inner.right > outer.right) strip.scrollLeft += inner.right - outer.right
  }, [activeKey])

  // Arrow keys, Home and End move between the tabs and show the one reached; Delete closes a file or document.
  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = items.length - 1
    const target = event.key === 'ArrowRight' ? (index === last ? 0 : index + 1)
      : event.key === 'ArrowLeft' ? (index === 0 ? last : index - 1)
      : event.key === 'Home' ? 0
      : event.key === 'End' ? last
      : null
    if (target !== null) {
      event.preventDefault()
      const item = items[target]!
      void select(item)
      tabSelect(item.key)?.focus()
    } else if (event.key === 'Delete' && closesWithDelete(items[index]!)) {
      event.preventDefault()
      closeFocused(items[index]!)
    }
  }

  if (items.length === 0) return null

  return (
    <div className="header">
    <nav ref={stripRef} className="main-view-tabs" aria-label="Main area view" tabIndex={-1}>
      {items.map((item, index) => {
        const shownDocument = item.view === 'documents' ? documents.find((tab) => tab.id === item.resourceId) : undefined
        // A document says what it is, as the Documents view's own strip did: an applet, a turn's diff, or Markdown.
        const Icon = item.everyThread ? BrowserTab : item.back ? ChevronLeft : item.view === 'files' && item.resourceId ? FileText
          : shownDocument?.applet ? LayoutGrid : shownDocument?.turnFile ? GitCompare : TAB_ICONS[item.view]
        const dirty = item.view === 'files' && item.resourceId && dirtyPaths?.includes(item.resourceId)
        const selected = active(item)
        const name = item.detail ? `${item.label} · ${item.detail}` : item.label
        return (
          <div
            key={item.key}
            className={`main-view-tab${selected ? ' active' : ''}${item.back || item.view === 'subagent' ? ' is-side-chat' : ''}${item.view === 'browser' ? ' is-browser' : ''}`}
            data-tab-key={item.key}
            // Middle-click closes a tab; stopping the press keeps Chromium's autoscroll away.
            onMouseDown={item.closable ? (event) => { if (event.button === 1) event.preventDefault() } : undefined}
            onAuxClick={item.closable ? (event) => { if (event.button === 1) close(item) } : undefined}
          >
            <button
              type="button"
              className="main-view-tab-select"
              aria-current={selected ? 'page' : undefined}
              aria-label={item.detail ? name : undefined}
              title={dirty ? `${item.title} (unsaved)` : item.title ?? (item.everyThread ? 'Kept in every thread' : item.label)}
              draggable={item.view === 'files' && Boolean(item.resourceId)}
              onDragStart={item.view === 'files' && item.resourceId ? (event) => {
                setReferenceDragData(event.dataTransfer, filesEntryReference({
                  path: item.resourceId!, name: item.label, kind: 'file', filesRoot: fileTabRoot(scope),
                  threadId: activeThreadId, projectId: threads.find((thread) => thread.id === activeThreadId)?.projectId ?? null
                }))
                event.dataTransfer.setData('text/plain', item.resourceId!)
              } : undefined}
              onClick={() => void select(item)}
              onKeyDown={(event) => onTabKeyDown(event, index)}
            >
              <Icon size={14} strokeWidth={2} className="main-view-tab-icon" />
              <span className="main-view-tab-label">{item.label}{dirty ? ' •' : ''}</span>
              {item.detail && <span className="main-view-tab-detail">{item.detail}</span>}
            </button>
            {item.view === 'files' && item.resourceId && <MarkdownFileSpeechControls scope={scope} path={item.resourceId} />}
            {item.closable && (
              <button
                type="button"
                className="main-view-tab-close"
                aria-label={`Close ${name}`}
                onClick={(event) => {
                  // Focus in the tab (its close button pressed by keyboard, or clicked) moves to the tab shown next.
                  if (event.currentTarget.closest('.main-view-tab')?.contains(document.activeElement)) closeFocused(item)
                  else close(item)
                }}
              >
                <X size={12} strokeWidth={2} />
              </button>
            )}
          </div>
        )
      })}
      {!subagentOnly && <div className="main-view-tab-add-wrap" ref={addRef}>
        <button
          ref={addButtonRef}
          type="button"
          className="main-view-tab-add"
          aria-label="Add panel"
          title="Add panel"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => {
            const bounds = addRef.current?.getBoundingClientRect()
            if (bounds) setMenuPosition({
              top: bounds.bottom + 6,
              left: Math.max(8, Math.min(bounds.left, window.innerWidth - 248))
            })
            setMenuOpen((open) => !open)
          }}
        >
          <Plus size={14} strokeWidth={2} />
        </button>
        {menuOpen && createPortal(
          <div ref={menuRef} className="surface-menu-popover" role="menu" aria-label="Add panel"
            style={{ position: 'fixed', ...menuPosition }} onKeyDown={onMenuKeyDown}>
            <SurfaceChoiceList menu openViews={openViews} threadComputer={threadComputer} onFocusOpen={focusOpen} onPick={() => setMenuOpen(false)} />
            {panelChoices.length > 0 && <>
              <p className="surface-menu-heading" role="presentation">Extensions</p>
              <ul className="surface-menu-list" role="none">
                {panelChoices.map((choice) => (
                  <li key={`${choice.extensionId}:${choice.panel.id}`} role="none">
                    <button type="button" role="menuitem" className="surface-menu-row" title={`${choice.panel.title} · ${choice.extensionName}`}
                      onClick={() => void openPanelChoice(choice.extensionId, choice.panel.id)}>
                      <span className="surface-menu-row-label"><Puzzle size={16} strokeWidth={1.8} />{choice.panel.title}</span>
                      {choice.panel.title !== choice.extensionName && <span className="surface-menu-state">{choice.extensionName}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            </>}
          </div>,
          document.body
        )}
      </div>}
    </nav>
    </div>
  )
}
