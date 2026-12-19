import { MarkdownFileSpeechControls } from '../readAloud/MarkdownFileSpeechControls'
import { setReferenceDragData } from '../../shared/chatReferences'
import { filesEntryReference } from '../utils/fileReference'
import { fileTabTarget, useFileWorkspaceStore } from '../stores/filesStore'
import { closeFileTab, fileTabRoot, useFileTabStatus } from '../services/fileTabs'
import { useActiveFileWorkspace } from '../hooks/useActiveFileWorkspace'
import { useEffect, type DragEvent } from 'react'
import { PanelTabStrip, type PanelStripTab } from './PanelTabStrip'
import type { MainView } from '../../shared/types'
import { BrowserTab, ChevronLeft, FileText, FolderOpen, GitCompare, GitPullRequest, Globe, LayoutGrid, MessagesSquare, RowSubagent, Terminal } from '../lib/icons'
import { sideChatTitle, useOpenSideChat, useSideChatsStore } from '../stores/sideChatsStore'
import { useShownBotThread } from '../lib/botThread'
import { useOpenSubagent } from '../stores/sideThreadStore'
import { closeSubagentSideTab } from '../lib/sideThreadActions'
import { documentTabsForThread, shownDocumentTab, useAppStore } from '../stores/appStore'
import { confirmNavigation } from '../services/navigationGuards'
import { surfaceTabItems, tabDevices, type SurfaceTabItem } from '../lib/surfaces'
import { closeAttachedTerminal, terminalRoute } from '../lib/localTabs'
import { terminalLocations } from '../lib/folderLabel'
import { UNKNOWN_COMPUTER_NAME, useComputers } from '../lib/computers'
import { SurfaceChoiceList } from './OpenSurfaceMenu'
import { useThreadBrowserStore } from '../stores/threadBrowserStore'
import { closeSharedBrowserPage, openSharedBrowserPage, showSharedBrowserPage, useBrowserHost, useSharedBrowserPages } from './browser/ThreadBrowserView'
import { panelOwnerKey, useExtensionsStore } from '../stores/extensionsStore'
import { Puzzle } from './extensions/extensionIcons'
import { openExtensionPanel, ownerPanelTabs, threadPanelChoices, useProfilePanelOwners } from './extensions/panelHosts'
import './extensions/extensionPanels.css'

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
export function MainViewTabs({ botTarget = null }: { botTarget?: string | null } = {}) {
  // A bot target draws its own strip into the panel's slot (`BotSidePanel`), with the same tab classes.
  return botTarget ? null : <ThreadViewTabs />
}

function ThreadViewTabs() {
  const mainView = useAppStore((state) => state.mainView)
  const profileId = useAppStore((state) => state.profileId)
  const activeThreadId = useAppStore((state) => state.activeThreadId)
  const opened = useAppStore((state) => state.openedSurfaceKinds)
  const terminals = useAppStore((state) => state.projectTerminalTabs)
  const threads = useAppStore((state) => state.threads)
  const browsers = useAppStore((state) => state.browserTabs)
  const documentTabs = useAppStore((state) => state.documentTabs)
  const documents = documentTabsForThread(documentTabs, activeThreadId)
  const activeTerminalId = useAppStore((state) => state.activeProjectTerminalTabByThread[state.activeThreadId ?? '__standalone__'])
  const activeBrowserId = useAppStore((state) => state.browserActiveTabByThread[state.activeThreadId ?? '__standalone__'])
  // The thread agent's browser shows over the Browser view's tabs: none of the person's own tabs is the one on screen.
  const agentView = useThreadBrowserStore((state) => activeThreadId !== null && state.pane === activeThreadId && Boolean(state.views[activeThreadId]))
  // The thread browser's pages on its host, as tabs of this strip (read from what the chat's preview keeps fresh).
  const sharedPages = useSharedBrowserPages(activeThreadId)
  const sharedHost = useBrowserHost(activeThreadId)
  const sharedBusy = useThreadBrowserStore((state) => state.busy)
  const sharedNew = useThreadBrowserStore((state) => activeThreadId !== null && Boolean(state.views[activeThreadId]?.tabOperations?.includes('new')))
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
  const visibleTerminals = terminals.filter(
    (tab) => tab.ownerThreadId === activeThreadId || tab.ownerThreadId === null
  )
  const visibleBrowsers = browsers.filter(
    (tab) => tab.ownerThreadId === activeThreadId || tab.ownerThreadId === null
  )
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
    sharedPages,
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
    if (item.sharedPage && activeThreadId) {
      // The agent's view opens over the panel's tabs on that page; the host shows it only if it follows another.
      showSharedBrowserPage(activeThreadId, item.sharedPage)
      return
    }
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
        (tab) => tab.id !== item.resourceId && (tab.ownerThreadId === store.activeThreadId || tab.ownerThreadId === null)
      )
      if (remaining.length === 0) store.closeSurfaceKind('terminal')
      closePanelIfLast()
      return
    }
    if (item.sharedPage) {
      // Close asks the host; the tab leaves once the host lists it gone (Stay keeps it). Never the panel with it.
      if (activeThreadId) closeSharedBrowserPage(activeThreadId, item.sharedPage)
      return
    }
    if (item.view === 'browser' && item.resourceId) {
      store.closeBrowserTab(item.resourceId)
      const remaining = store.browserTabs.filter(
        (tab) => tab.id !== item.resourceId && (tab.ownerThreadId === store.activeThreadId || tab.ownerThreadId === null)
      )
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
    // A shared page is the one on screen while the agent's view shows it; the window's own tab is while it does not.
    if (item.sharedPage) return agentView && Boolean(sharedPages.find((page) => page.tabId === item.sharedPage)?.current)
    if (item.view === 'browser') return !agentView && (item.resourceId === activeBrowserId || (!activeBrowserId && item === items.find((entry) => !entry.sharedPage && entry.view === 'browser')))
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

  const tabs = items.map((item) => {
    const shownDocument = item.view === 'documents' ? documents.find((tab) => tab.id === item.resourceId) : undefined
    // A document says what it is, as the Documents view's own strip did: an applet, a turn's diff, or Markdown.
    const icon = item.everyThread ? BrowserTab : item.back ? ChevronLeft : item.view === 'files' && item.resourceId ? FileText
      : shownDocument?.applet ? LayoutGrid : shownDocument?.turnFile ? GitCompare : TAB_ICONS[item.view]
    const dirty = Boolean(item.view === 'files' && item.resourceId && dirtyPaths?.includes(item.resourceId))
    // A handed file of another computer's thread is named by its path there, and is not a file here to drag or read aloud.
    const handed = item.view === 'files' && item.resourceId ? fileTabTarget(workspace, item.resourceId)?.handed : undefined
    const file = item.view === 'files' && item.resourceId && !handed ? item.resourceId : null
    const tab: PanelStripTab & { item: SurfaceTabItem } = {
      item,
      key: item.key,
      label: item.label,
      dirty,
      ...(item.detail ? { detail: item.detail } : {}),
      title: handed ? handed.path : dirty ? `${item.title} (unsaved)` : item.title ?? (item.everyThread ? 'Kept in every thread' : item.label),
      icon,
      selected: active(item),
      closable: Boolean(item.closable),
      // Files, documents and shared pages close with Delete; a terminal or the window's own page not by a stray key.
      closesWithDelete: ((item.view === 'files' || item.view === 'documents') && Boolean(item.resourceId)) || Boolean(item.sharedPage),
      // A shared page is chosen only while its host offers Show and is not busy with another operation.
      ...(item.sharedPage && (item.unshowable || sharedBusy) ? { disabled: true } : {}),
      ...(item.sharedPage ? { manual: true } : {}),
      className: `${item.back || item.view === 'subagent' ? 'is-side-chat' : ''}${item.view === 'browser' ? ' is-browser' : ''}${item.sharedPage ? ' is-shared' : ''}${item.closing ? ' is-closing' : ''}`.trim(),
      ...(file ? {
        extra: <MarkdownFileSpeechControls scope={scope} path={file} />,
        onDragStart: (event: DragEvent<HTMLButtonElement>) => {
          setReferenceDragData(event.dataTransfer, filesEntryReference({
            path: file, name: item.label, kind: 'file', filesRoot: fileTabRoot(scope),
            threadId: activeThreadId, projectId: threads.find((thread) => thread.id === activeThreadId)?.projectId ?? null
          }))
          event.dataTransfer.setData('text/plain', file)
        }
      } : {})
    }
    return tab
  })

  return (
    <PanelTabStrip tabs={tabs} label="Main area view" onSelect={(tab) => void select(tab.item)} onClose={(tab) => close(tab.item)}
      {...(subagentOnly ? {} : { menu: (closeMenu: () => void) => <>
        <SurfaceChoiceList menu openViews={openViews} threadComputer={threadComputer} onFocusOpen={focusOpen} onPick={closeMenu} />
        {/* A new page of the agent's shared browser, on its host: only where the host offers New, only on this click. */}
        {sharedNew && activeThreadId && <ul className="surface-menu-list" role="none">
          <li role="none">
            <button type="button" role="menuitem" className="surface-menu-row" title={`A page the agent can use too, on ${sharedHost}`}
              onClick={() => {
                closeMenu()
                const threadId = activeThreadId
                // The Browser view shows once the host lists the new page as a tab of this strip.
                void openSharedBrowserPage(threadId).then(() => {
                  const store = useAppStore.getState()
                  if (store.activeThreadId !== threadId || store.profileId !== profileId) return
                  store.setMainView('browser')
                  store.setMainAreaOpen(true)
                })
              }}>
              <span className="surface-menu-row-label"><Globe size={16} strokeWidth={1.8} />Shared page</span>
              <span className="surface-menu-state">{sharedHost}</span>
            </button>
          </li>
        </ul>}
        {panelChoices.length > 0 && <>
          <p className="surface-menu-heading" role="presentation">Extensions</p>
          <ul className="surface-menu-list" role="none">
            {panelChoices.map((choice) => (
              <li key={`${choice.extensionId}:${choice.panel.id}`} role="none">
                <button type="button" role="menuitem" className="surface-menu-row" title={`${choice.panel.title} · ${choice.extensionName}`}
                  onClick={() => { closeMenu(); void openPanelChoice(choice.extensionId, choice.panel.id) }}>
                  <span className="surface-menu-row-label"><Puzzle size={16} strokeWidth={1.8} />{choice.panel.title}</span>
                  {choice.panel.title !== choice.extensionName && <span className="surface-menu-state">{choice.extensionName}</span>}
                </button>
              </li>
            ))}
          </ul>
        </>}
      </> })} />
  )
}
