import { useActiveFileWorkspace } from '../hooks/useActiveFileWorkspace'
import { useInboxShowsThread } from './automations/inbox/inboxStore'
import { Suspense, useCallback, useEffect, useState } from 'react'
import type { BrowserTabRequests } from '../../shared/browser/tabRequests'
import type { BotBrowserScope } from '../lib/botNativeBrowser'
// Each surface is its own chunk, loaded when the panel first draws it and preloaded once the window has painted.
import { BrowserPanel, ChangesPanel, DocumentPanel, FilesPanel, ProjectTerminalPanel, PullRequestPanel, SideChatsPanel, SubagentSidePanel, mountKeptPanel, useKeptPanel } from '../lib/lazySurfaces'
// Shared markdown rules, once loaded here with the Documents panel: kept in place so the stylesheet's order holds.
import '../styles/chat-markdown.css'
import { KeepMounted, KeepMountedStack } from './KeepMounted'
import { documentTabsForThread, useAppStore } from '../stores/appStore'
import { useOpenSubagent } from '../stores/sideThreadStore'
import { onFileLinkHeld } from '../services/fileLinks'
import { surfaceTabItems } from '../lib/surfaces'
import { OpenSurfacePicker } from './OpenSurfaceMenu'
import { ComputerSurfaceNote } from './ComputerSurfaceNote'
import { panelOwnerKey, useExtensionsStore } from '../stores/extensionsStore'
import { ExtensionPanelView } from './extensions/ExtensionPanelView'
import { followPanelCommandOwners, ownerPanelTabs, panelInputText, sessionPanel, useProfilePanelOwners } from './extensions/panelHosts'

/**
 * An agent's summon of a panel in the thread on screen, with focus, brings the panel forward with that tab in front. One
 * for another thread (or without focus) only joins that thread's tabs (`extensionsStore` keeps it); the thread on
 * screen stays.
 */
function useExtensionPanelSummons() {
  useEffect(() => {
    followPanelCommandOwners()
    const extensions = window.mousse?.extensions
    if (!extensions) return
    return extensions.onPanelCommand((command) => {
      if (command.kind !== 'open' || command.ownerKind !== 'thread' || !command.focus) return
      if (useAppStore.getState().activeThreadId !== command.ownerId) return
      useAppStore.setState({ mainView: 'extensionPanel', mainAreaOpen: true })
    })
  }, [])
}

/**
 * Before the Browser panel first mounts, the window still tells the service it is on screen and asks for the tabs agents
 * wait for (a bot's run opens its tab here with no thread on screen): any request, or deleted bot data to erase, mounts
 * the panel, which then asks itself.
 */
function useBrowserWanted(mounted: boolean): boolean {
  const profileId = useAppStore((s) => s.profileId)
  const [wanted, setWanted] = useState(false)
  useEffect(() => {
    if (mounted || wanted || !window.mousse?.platformRequest) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const state = await window.mousse.platformRequest.request<BrowserTabRequests>('browser.tabRequests', { profileId, visible: document.visibilityState === 'visible' })
        if (!disposed && (state.tabRequests?.length || state.botPurges?.length)) { setWanted(true); return }
      } catch { /* Asked again on the next poll. */ }
      if (!disposed) timer = setTimeout(() => void poll(), 1_000)
    }
    void poll()
    return () => { disposed = true; clearTimeout(timer) }
  }, [mounted, wanted, profileId])
  return wanted
}

/** A file link that the Files tab cannot open yet (services/fileLinks holds it) mounts the tab. */
function useHeldFileLinks() {
  useEffect(() => onFileLinkHeld(() => mountKeptPanel('files')), [])
}

/**
 * The panel area's tabs. `open` is false while the panel is closed: it then stays mounted, faded out, for terminals
 * and browser guests, so every other tab draws nothing until it opens again.
 */
export function MainViewPanel({ open = true, botBrowser = null }: {
  open?: boolean
  /** The bot whose own browser the panel shows, beside its chat: the Browser alone, with that bot's tabs. */
  botBrowser?: BotBrowserScope | null
}) {
  const selectedView = useAppStore((s) => s.mainView)
  // A bot's browser shows while it is chosen, whatever the active thread's panel was (`botBrowserPanel`).
  const mainAreaOpen = (useAppStore((s) => s.mainAreaOpen) || botBrowser !== null) && open
  // The Automations page covers the panel, except while it shows a run's thread (the panel then serves that thread).
  const inboxThread = useInboxShowsThread()
  const overlayOpen = useAppStore((s) => s.settingsOpen || s.usageOpen || (s.scheduledOpen && !inboxThread))
  const activeThreadId = useAppStore((s) => s.activeThreadId)
  const opened = useAppStore((s) => s.openedSurfaceKinds)
  const terminals = useAppStore((s) => s.projectTerminalTabs)
  const browsers = useAppStore((s) => s.browserTabs)
  const documentTabs = useAppStore((s) => s.documentTabs)
  const documents = documentTabsForThread(documentTabs, activeThreadId)
  const openSubagent = useOpenSubagent(activeThreadId)
  const { workspace } = useActiveFileWorkspace()
  const installedExtensions = useExtensionsStore((s) => s.installed)
  const panelSessions = useExtensionsStore((s) => s.openSessions)
  const profilePanelOwners = useProfilePanelOwners((s) => s.owners)
  const activePanelSession = useExtensionsStore((s) => (activeThreadId ? s.activePanelSessionByOwner[panelOwnerKey('thread', activeThreadId)] : undefined))
  const threadRemote = useAppStore((s) => Boolean(activeThreadId && s.threads.find((thread) => thread.id === activeThreadId)?.node))
  const extensionPanels = activeThreadId ? ownerPanelTabs('thread', activeThreadId, panelSessions, installedExtensions, profilePanelOwners) : []
  useExtensionPanelSummons()
  const items = surfaceTabItems({
    files: workspace?.openPaths,
    opened,
    terminals: terminals.filter((tab) => tab.ownerThreadId === activeThreadId || tab.ownerThreadId === null),
    browsers: browsers.filter((tab) => tab.ownerThreadId === activeThreadId || tab.ownerThreadId === null),
    documents,
    ...(openSubagent ? { openSubagent: { id: openSubagent.id, title: openSubagent.title } } : {}),
    extensionPanels
  })
  // A thread without surfaces shows the picker, but every thread's terminals and
  // browser guests stay mounted: an agent's tab must load and attach while hidden.
  const empty = items.length === 0 && !botBrowser
  const mainView = botBrowser ? 'browser' : empty ? null : selectedView

  // Files, Terminal and Browser stay mounted once mounted. Each mounts the first time it shows, has tabs to keep
  // (restored or opened by an agent while hidden), or the idle warm-up after the first paint reaches it.
  const visible = mainAreaOpen && !overlayOpen
  const filesMounted = useKeptPanel('files', (mainView === 'files' && visible) || Boolean(workspace?.openPaths.length))
  const terminalMounted = useKeptPanel('terminal', (mainView === 'terminal' && visible) || terminals.length > 0)
  const browserKept = useKeptPanel('browser', (mainView === 'browser' && visible) || browsers.length > 0)
  const browserWanted = useBrowserWanted(browserKept)
  const browserMounted = useKeptPanel('browser', (mainView === 'browser' && visible) || browsers.length > 0 || browserWanted)
  useHeldFileLinks()

  // The extension panel in front: the one last chosen in this thread, else its first.
  const frontPanel = extensionPanels.find((panel) => panel.sessionKey === activePanelSession) ?? extensionPanels[0]
  // What a panel offers the conversation goes to this thread's draft, while it is still the thread on screen.
  const addPanelInput = useCallback((threadId: string, title: string, text: string) => {
    const state = useAppStore.getState()
    if (state.activeThreadId !== threadId) return
    const draft = state.composerDrafts[threadId] ?? ''
    const line = panelInputText(title, text)
    state.setComposerDraft(threadId, draft ? `${draft}\n\n${line}` : line)
  }, [])

  const transientPanel = (() => {
    if (!mainAreaOpen || overlayOpen) return null
    if (empty) return <OpenSurfacePicker />
    switch (mainView) {
      case 'git': return <ChangesPanel />
      case 'pullRequest': return <PullRequestPanel />
      case 'sideChats': return <SideChatsPanel />
      case 'documents': return <DocumentPanel />
      case 'subagent': return <SubagentSidePanel />
      default: return null
    }
  })()

  return (
    <KeepMountedStack>
      {/* xterm keeps its scrollback while another tab shows. The Files tab keeps open files and their edits, but its
          tree and editor unmount until it shows again; they come back with their open folders, scroll and selection.
          While a surface's chunk loads its pane stays empty: the pane itself keeps its size. */}
      <KeepMounted active={mainView === 'files'} className="keep-mounted-pane">
        {filesMounted && <Suspense fallback={null}><FilesPanel showing={mainView === 'files' && visible} /></Suspense>}
      </KeepMounted>
      <KeepMounted active={mainView === 'terminal'} className="keep-mounted-pane">
        {terminalMounted && <Suspense fallback={null}><ProjectTerminalPanel /></Suspense>}
      </KeepMounted>
      <KeepMounted active={mainView === 'browser'} preserveLayout className="keep-mounted-pane">
        {(browserMounted || botBrowser) && <Suspense fallback={null}><BrowserPanel active={mainView === 'browser' && visible} botBrowser={botBrowser} /></Suspense>}
      </KeepMounted>
      {/* An extension panel mounts while in front; one that keeps running (`keepAlive`) stays mounted behind the others. */}
      {activeThreadId && !botBrowser && extensionPanels.map((panel) => {
        const front = mainView === 'extensionPanel' && panel.sessionKey === frontPanel?.sessionKey
        if (!front && !sessionPanel(installedExtensions, panel.extensionId, panel.panelId)?.keepAlive) return null
        return (
          <KeepMounted key={`${activeThreadId}:${panel.sessionKey}`} active={front} preserveLayout className="keep-mounted-pane">
            <ExtensionPanelView sessionKey={panel.sessionKey} extensionId={panel.extensionId} panelId={panel.panelId} ownerKind="thread" ownerId={activeThreadId}
              visible={front && visible} isRemote={threadRemote} onConversationInput={(text) => addPanelInput(activeThreadId, panel.title, text)} />
          </KeepMounted>
        )
      })}
      {mainView !== 'files' && mainView !== 'terminal' && mainView !== 'browser' && mainView !== 'extensionPanel' && (
        <div key={activeThreadId} className="keep-mounted-pane"><Suspense fallback={null}>{transientPanel}</Suspense></div>
      )}
      {!empty && !botBrowser && <ComputerSurfaceNote />}
    </KeepMountedStack>
  )
}
