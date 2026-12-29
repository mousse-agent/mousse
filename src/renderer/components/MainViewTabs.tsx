import { MarkdownFileSpeechControls } from '../readAloud/MarkdownFileSpeechControls'
import { setReferenceDragData } from '../../shared/chatReferences'
import { filesEntryReference } from '../utils/fileReference'
import { fileTabTarget, useFileWorkspaceStore } from '../stores/filesStore'
import { closeFileTab, fileTabRoot, useFileTabStatus } from '../services/fileTabs'
import { useActiveFileWorkspace } from '../hooks/useActiveFileWorkspace'
import { useEffect, useRef, useState, type DragEvent } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { PanelTabStrip, type PanelStripTab } from './PanelTabStrip'
import type { MainView } from '../../shared/types'
import { CircleDot, FileText, FolderOpen, GitCompare, GitPullRequest, Globe, LayoutGrid, MessageSquare, MessagesSquare, RowSubagent, Terminal } from '../lib/icons'
import { closeSideChat, newSideChat, openSideChat, openSideChats, listedSideChats, showSideChat, shownSideChat, sideChatTitle } from '../stores/sideChatsStore'
import { useShownBotThread } from '../lib/botThread'
import { useOpenSubagent } from '../stores/sideThreadStore'
import { rememberClosedTab, takeClosedTab, useClosedPanelTabs, type ClosedPanelTab } from '../stores/closedPanelTabs'
import { showToast } from './ui/Toast'
import { closeSubagentSideTab, showNativeSubagentBeside, showSubagentBeside } from '../lib/sideThreadActions'
import { documentTabsForThread, shownDocumentTab, useAppStore } from '../stores/appStore'
import { confirmNavigation } from '../services/navigationGuards'
import { viewedPullRequestKey, withPullRequestLists, withPullRequestOpen, withoutPullRequest, withoutPullRequestLists } from '../lib/openPullRequests'
import { useOpenPullRequests } from '../stores/pullRequestStore'
import { openSurface, surfaceTabItems, tabDevices, type SurfaceTabItem } from '../lib/surfaces'
import { closeAttachedTerminal, terminalRoute } from '../lib/localTabs'
import { terminalLocations } from '../lib/folderLabel'
import { UNKNOWN_COMPUTER_NAME, useComputers } from '../lib/computers'
import { SurfaceChoiceList } from './OpenSurfaceMenu'
import { panelOwnerKey, useExtensionsStore } from '../stores/extensionsStore'
import { Puzzle } from './extensions/extensionIcons'
import { openExtensionPanel, ownerPanelTabs, threadPanelChoices, useProfilePanelOwners } from './extensions/panelHosts'
import './extensions/extensionPanels.css'
import { closeNativeTab, openNativeTab, selectNativeTab, useBrowserThread, useNativeBrowser } from '../stores/nativeBrowserStore'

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
  const shownPullRequest = useAppStore((state) => (state.viewedPullRequest ? viewedPullRequestKey(state.viewedPullRequest) : undefined))
  const pullRequests = useOpenPullRequests()
  const terminals = useAppStore((state) => state.projectTerminalTabs)
  const threads = useAppStore((state) => state.threads)
  const documentTabs = useAppStore((state) => state.documentTabs)
  const documents = documentTabsForThread(documentTabs, activeThreadId)
  const activeTerminalId = useAppStore((state) => state.activeProjectTerminalTabByThread[state.activeThreadId ?? '__standalone__'])
  const activeDocumentId = useAppStore((state) => shownDocumentTab(state)?.id)
  const sideChats = useAppStore(useShallow((state) => openSideChats(state, activeThreadId)))
  const shownSideChatId = useAppStore((state) => shownSideChat(state, activeThreadId)?.id)
  const openSubagent = useOpenSubagent(activeThreadId)
  const subagentOnly = useShownBotThread() !== null
  const installedExtensions = useExtensionsStore((state) => state.installed)
  const panelSessions = useExtensionsStore((state) => state.openSessions)
  const extensionConnections = useExtensionsStore((state) => state.connections)
  const profilePanelOwners = useProfilePanelOwners((state) => state.owners)
  const activePanelSession = useExtensionsStore((state) => (activeThreadId ? state.activePanelSessionByOwner[panelOwnerKey('thread', activeThreadId)] : undefined))
  const extensionPanels = activeThreadId ? ownerPanelTabs('thread', activeThreadId, panelSessions, installedExtensions, profilePanelOwners) : []
  const browserThread = useBrowserThread()
  const browserState = useNativeBrowser(browserThread)
  // Until main answered, a Browser view (restored, or kept across a reload) is not taken for a closed one.
  const browserPending = Boolean(browserThread) && browserState === undefined
  const visibleTerminals = terminals.filter(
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
  const devices = tabDevices({ threadId: activeThreadId, threadComputer, terminals: visibleTerminals })
  const { scope, workspace } = useActiveFileWorkspace()
  const dirtyPaths = useFileTabStatus((s) => s.dirtyPaths[scope])
  const items = surfaceTabItems({
    files: workspace?.openPaths,
    opened,
    terminals: visibleTerminals,
    documents,
    sideChats: sideChats.map((chat) => ({ id: chat.id, title: sideChatTitle(chat) })),
    ...(openSubagent ? { openSubagent: { id: openSubagent.id, title: openSubagent.title } } : {}),
    ...(devices ? { devices } : {}),
    extensionPanels,
    ...(browserState ? { browsers: browserState.tabs } : {}),
    remoteBrowser: Boolean(threadNode),
    pullRequests,
    terminalLocations: terminalLocations(terminalNodes.map(({ tab, node }) => ({
      id: tab.id,
      cwd: tab.cwd,
      node,
      computerName: node ? byNode[node]?.name ?? UNKNOWN_COMPUTER_NAME : undefined
    })))
  }).filter((item) => !subagentOnly || item.view === 'subagent')
  const visibleViews = items.map((item) => item.view).join(',')
  const closingAll = useRef(false)
  // The tabs open now, for a close that waited (a file asking to be saved) while others were closed.
  const openKeys = useRef<ReadonlySet<string>>(new Set())
  openKeys.current = new Set(items.map((item) => item.key))
  const closedTabsKey = `${profileId}\n${activeThreadId ?? ''}`
  const canReopen = useClosedPanelTabs((state) => Boolean(state.byThread[closedTabsKey]?.length))
  const [closedFor, setClosedFor] = useState<{ profileId: string; threadId: string | null } | null>(null)

  useEffect(() => {
    if (!closedFor) return
    setClosedFor(null)
    if (!visibleViews && closedFor.profileId === profileId && closedFor.threadId === activeThreadId) {
      useAppStore.getState().setMainAreaOpen(false)
    }
  }, [activeThreadId, closedFor, profileId, visibleViews])

  useEffect(() => {
    if (!visibleViews || subagentOnly) return
    const views = visibleViews.split(',')
    if (views.includes(mainView) || (mainView === 'browser' && browserPending)) return
    useAppStore.setState({ mainView: views[0] as SurfaceTabItem['view'] })
  }, [visibleViews, mainView, subagentOnly, browserPending])

  /** Shows a tab. False when the view shown now would not be left, or the thread changed meanwhile. */
  const select = async (item: SurfaceTabItem): Promise<boolean> => {
    // Leaving the current view may discard an unsaved agent draft.
    if (item.view !== useAppStore.getState().mainView && !await confirmNavigation()) return false
    const store = useAppStore.getState()
    if (store.activeThreadId !== activeThreadId || store.profileId !== profileId) return false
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
    if (item.view === 'sideChats' && activeThreadId) showSideChat(activeThreadId, item.resourceId ?? null)
    if (item.view === 'pullRequest') {
      const page = pullRequests.find((tab) => viewedPullRequestKey(tab) === item.resourceId)
      useAppStore.setState((state) => (page ? withPullRequestOpen(state, page) : withPullRequestLists(state)))
    }
    if (item.view === 'terminal' && item.resourceId) {
      store.setActiveProjectTerminalTab(store.activeThreadId, item.resourceId)
    }
    if (item.view === 'documents' && item.resourceId) {
      store.setActiveDocumentTab(item.resourceId)
    }
    if (item.view === 'browser' && item.resourceId && browserThread) {
      void selectNativeTab(browserThread, item.resourceId).catch(() => {})
    }
    return true
  }

  /** What opens a tab again once it is closed. None for a terminal: closing it ended its shell. */
  const reopenerOf = (item: SurfaceTabItem): ClosedPanelTab['reopen'] | undefined => {
    const id = item.resourceId
    const show = (view: MainView) => useAppStore.setState({ mainView: view, mainAreaOpen: true })
    if (item.view === 'terminal') return undefined
    if (item.view === 'files' && id) {
      const target = fileTabTarget(workspace, id)
      return () => { useFileWorkspaceStore.getState().openFile(scope, id, target); show('files') }
    }
    if (item.view === 'documents') {
      const tab = documents.find((entry) => entry.id === id)
      return tab && (() => {
        useAppStore.setState((state) => ({ documentTabs: [...state.documentTabs, tab] }))
        useAppStore.getState().setActiveDocumentTab(tab.id)
        show('documents')
      })
    }
    if (item.view === 'browser' && id) {
      const url = browserState?.tabs.find((tab) => tab.id === id)?.url
      return browserThread ? async () => {
        await openNativeTab(browserThread, url || undefined)
        const store = useAppStore.getState()
        if (store.activeThreadId === activeThreadId && store.profileId === profileId) show('browser')
      } : undefined
    }
    if (item.view === 'subagent') {
      if (!openSubagent || !activeThreadId) return undefined
      const { id: childId, native } = openSubagent
      return () => native ? showNativeSubagentBeside(native) : showSubagentBeside(activeThreadId, childId)
    }
    if (item.view === 'extensionPanel') {
      const panel = extensionPanels.find((entry) => entry.sessionKey === id)
      return panel && (() => openPanelChoice(panel.extensionId, panel.panelId))
    }
    if (item.view === 'sideChats' && id && activeThreadId) {
      // One nobody wrote in went with its tab: a new one takes its place.
      return () => {
        if (listedSideChats(useAppStore.getState(), activeThreadId).some((chat) => chat.id === id)) openSideChat(activeThreadId, id)
        else newSideChat(activeThreadId)
      }
    }
    if (item.view === 'pullRequest' && id) {
      const page = pullRequests.find((tab) => viewedPullRequestKey(tab) === id)
      return page && (() => {
        useAppStore.setState((state) => withPullRequestOpen(state, page))
        show('pullRequest')
      })
    }
    return () => openSurface(item.view)
  }

  const close = async (item: SurfaceTabItem, last = items.length === 1): Promise<boolean> => {
    if (!openKeys.current.has(item.key)) return true
    const reopen = reopenerOf(item)
    const closed = await closeItem(item, last)
    if (closed && reopen) rememberClosedTab(closedTabsKey, { label: item.label, reopen })
    return closed
  }

  const reopenLast = async () => {
    // Leaving the current view may discard an unsaved agent draft.
    if (!await confirmNavigation()) return
    const store = useAppStore.getState()
    if (store.activeThreadId !== activeThreadId || store.profileId !== profileId) return
    const tab = takeClosedTab(closedTabsKey)
    if (!tab) return
    const reopened = await Promise.resolve().then(tab.reopen).then((result) => result !== false, () => false)
    if (!reopened) {
      // Kept, so it can be tried again.
      rememberClosedTab(closedTabsKey, tab)
      showToast({ key: 'panel-tab-reopen-failed', tone: 'error', message: `Could not reopen ${tab.label}` })
    }
  }

  const closeItem = async (item: SurfaceTabItem, last: boolean): Promise<boolean> => {
    const store = useAppStore.getState()
    // Closing the last tab closes the panel with it.
    const closePanelIfLast = () => {
      const current = useAppStore.getState()
      if (last && current.activeThreadId === activeThreadId && current.profileId === profileId) current.setMainAreaOpen(false)
    }
    if (item.view === 'files' && item.resourceId) {
      const closed = await closeFileTab(scope, item.resourceId)
      if (closed) closePanelIfLast()
      return closed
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
      return true
    }
    if (item.view === 'documents' && item.resourceId) {
      store.closeDocumentTab(item.resourceId)
      closePanelIfLast()
      return true
    }
    if (item.view === 'browser' && item.resourceId) {
      if (!browserThread || !await closeNativeTab(browserThread, item.resourceId)) return false
      closePanelIfLast()
      return true
    }
    if (item.view === 'subagent') {
      if (activeThreadId) closeSubagentSideTab(activeThreadId)
      return true
    }
    if (item.view === 'sideChats' && activeThreadId && (item.resourceId || sideChats.length)) {
      if (item.resourceId) closeSideChat(activeThreadId, item.resourceId)
      else {
        // The list closes; the side chats open beside it stay, and one of them shows in its place.
        if (!shownSideChatId) showSideChat(activeThreadId, sideChats[0]!.id)
        const { mainView: view } = useAppStore.getState()
        store.closeSurfaceKind('sideChats')
        useAppStore.setState({ mainView: view })
      }
      closePanelIfLast()
      return true
    }
    if (item.view === 'pullRequest' && pullRequests.length > 0) {
      const page = pullRequests.find((tab) => viewedPullRequestKey(tab) === item.resourceId)
      if (page) useAppStore.setState((state) => withoutPullRequest(state, page))
      else {
        useAppStore.setState(withoutPullRequestLists)
        const { mainView: view } = useAppStore.getState()
        store.closeSurfaceKind('pullRequest')
        useAppStore.setState({ mainView: view })
      }
      closePanelIfLast()
      return true
    }
    if (item.view === 'extensionPanel' && item.resourceId) {
      await useExtensionsStore.getState().closePanel(item.resourceId)
      closePanelIfLast()
      return true
    }
    store.closeSurfaceKind(item.view)
    closePanelIfLast()
    return true
  }

  /** Closes every tab, or every tab but `keep`, which is then the one shown. */
  const closeAll = async (keep?: SurfaceTabItem) => {
    if (closingAll.current) return
    closingAll.current = true
    try {
      if (keep && !active(keep) && !await select(keep)) return
      // Let the editor reject a close before the file browser is removed or terminals are stopped.
      const isFile = (item: SurfaceTabItem) => item.view === 'files' && Boolean(item.resourceId)
      const closable = items.filter((item) => item.closable && item !== keep)
      for (const item of [...closable.filter(isFile), ...closable.filter((item) => !isFile(item))]) {
        const current = useAppStore.getState()
        if (current.profileId !== profileId || current.activeThreadId !== activeThreadId || !await close(item, false)) return
      }
      if (!keep) setClosedFor({ profileId, threadId: activeThreadId })
      // Closing a subagent's tab can close the panel with it.
      else if (useAppStore.getState().activeThreadId === activeThreadId) useAppStore.getState().setMainAreaOpen(true)
    } finally {
      closingAll.current = false
    }
  }

  const active = (item: SurfaceTabItem) => {
    if (item.view !== mainView) return false
    if (item.view === 'terminal') return item.resourceId === activeTerminalId || (!activeTerminalId && item === items.find((entry) => entry.view === 'terminal'))
    if (item.view === 'files') return (item.resourceId ?? null) === (workspace?.activePath ?? null)
    if (item.view === 'sideChats') return item.resourceId === shownSideChatId
    if (item.view === 'pullRequest') return item.resourceId === shownPullRequest
    if (item.view === 'documents') return item.resourceId === activeDocumentId
    if (item.view === 'browser') return item.resourceId === undefined || item.resourceId === browserState?.selectedId
    if (item.view === 'extensionPanel') return item.resourceId === activePanelSession || (!extensionPanels.some((panel) => panel.sessionKey === activePanelSession) && item === items.find((entry) => entry.view === 'extensionPanel'))
    return true
  }

  const isChatTab = (item: SurfaceTabItem) => item.view === 'sideChats' && Boolean(item.resourceId)
  // The list's own row in the menu: the tab of a side chat, pull request or issue is not it.
  const isListed = (item: SurfaceTabItem) => isChatTab(item) || (item.view === 'pullRequest' && Boolean(item.resourceId))
  const openViews = new Set<MainView>(items.filter((item) => !isListed(item)).map((item) => item.view))
  // The + menu's Extensions: panels of extensions on for this thread. A thread of another computer runs its own.
  const activeProjectId = threads.find((thread) => thread.id === activeThreadId)?.projectId ?? null
  const panelChoices = activeThreadId && !threadNode ? threadPanelChoices(installedExtensions, extensionConnections, { id: activeThreadId, projectId: activeProjectId }) : []
  /** False when the panel did not open. */
  const openPanelChoice = async (extensionId: string, panelId: string): Promise<boolean> => {
    if (!activeThreadId) return false
    if (useAppStore.getState().mainView !== 'extensionPanel' && !await confirmNavigation()) return false
    const sessionKey = await openExtensionPanel({ extensionId, panelId, ownerKind: 'thread', ownerId: activeThreadId }).catch(() => null)
    const store = useAppStore.getState()
    if (!sessionKey || store.activeThreadId !== activeThreadId || store.profileId !== profileId) return false
    useAppStore.setState({ mainView: 'extensionPanel', mainAreaOpen: true })
    return true
  }
  // An open panel's menu row focuses its tab.
  const focusOpen = (view: MainView) => {
    const item = items.find((entry) => entry.view === view && !isListed(entry))
    if (item) void select(item)
  }

  const tabs = items.map((item) => {
    const shownDocument = item.view === 'documents' ? documents.find((tab) => tab.id === item.resourceId) : undefined
    // A document says what it is, as the Documents view's own strip did: an applet, a turn's diff, or Markdown.
    const icon = isChatTab(item) ? MessageSquare : item.view === 'files' && item.resourceId ? FileText
      : shownDocument?.applet ? LayoutGrid : shownDocument?.turnFile ? GitCompare : item.issue ? CircleDot : TAB_ICONS[item.view]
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
      title: handed ? handed.path : dirty ? `${item.title} (unsaved)` : item.title ?? item.label,
      icon,
      ...(item.image ? { image: item.image } : {}),
      selected: active(item),
      closable: Boolean(item.closable),
      // Files, documents, side chats, pull requests and issues close with Delete; a terminal does not by a stray key.
      closesWithDelete: (item.view === 'files' || item.view === 'documents' || isListed(item)) && Boolean(item.resourceId),
      className: isListed(item) || item.view === 'subagent' ? 'is-side-chat' : item.view === 'browser' ? 'is-browser' : '',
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
    <PanelTabStrip tabs={tabs} label="Main area view" onSelect={(tab) => void select(tab.item)}
      onClose={(tab) => { void close(tab.item).catch(() => {}) }} onCloseAll={() => { void closeAll().catch(() => {}) }}
      onCloseOthers={(tab) => { void closeAll(tab.item).catch(() => {}) }} onReopen={canReopen ? () => void reopenLast() : undefined}
      {...(subagentOnly ? {} : { menu: (closeMenu: () => void) => <>
        <SurfaceChoiceList menu openViews={openViews} threadComputer={threadComputer} browser={browserThread !== null || Boolean(threadNode)} onFocusOpen={focusOpen} onPick={closeMenu} />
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
