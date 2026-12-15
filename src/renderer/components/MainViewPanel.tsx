import { useActiveFileWorkspace } from '../hooks/useActiveFileWorkspace'
import { useInboxShowsThread } from './automations/inbox/inboxStore'
import { Suspense, useCallback, useEffect } from 'react'
import { BrowserDockSlot } from './BrowserDock'
// Each surface is its own chunk, loaded when the panel first draws it and preloaded once the window has painted.
import { ChangesPanel, DocumentPanel, FilesPanel, ProjectTerminalPanel, PullRequestPanel, SideChatsPanel, SubagentSidePanel, mountKeptPanel, useKeptPanel } from '../lib/lazySurfaces'
// Shared markdown rules, once loaded here with the Documents panel: kept in place so the stylesheet's order holds.
import '../styles/chat-markdown.css'
import { KeepMounted, KeepMountedStack } from './KeepMounted'
import { documentTabsForThread, useAppStore } from '../stores/appStore'
import { useOpenSubagent } from '../stores/sideThreadStore'
import { BotPanelSlot } from './bots/BotPanelSlot'
import { onFileLinkHeld } from '../services/fileLinks'
import { surfaceTabItems } from '../lib/surfaces'
import { OpenSurfacePicker } from './OpenSurfaceMenu'
import { SharedPagePickerRow, useSharedBrowserPages } from './browser/ThreadBrowserView'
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

/** A file link that the Files tab cannot open yet (services/fileLinks holds it) mounts the tab. */
function useHeldFileLinks() {
  useEffect(() => onFileLinkHeld(() => mountKeptPanel('files')), [])
}

/**
 * The panel area's tabs. `open` is false while the panel is closed: it then stays mounted, faded out, for terminals
 * and browser guests, so every other tab draws nothing until it opens again. `closing`: it slides out; the browser
 * (laid over its slot from the workspace, `BrowserPanelDock`) leaves at once rather than float over the slide.
 */
export function MainViewPanel({ open = true, closing = false, botTarget = null }: {
  open?: boolean
  closing?: boolean
  /** The bot the panel serves now (App decides: its chat on screen in Chats), else null for the thread. */
  botTarget?: string | null
}) {
  const selectedView = useAppStore((s) => s.mainView)
  const mainAreaOpen = useAppStore((s) => s.mainAreaOpen) && open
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
  // The thread browser's pages on its host are Browser tabs too: a panel with only those is not empty.
  const sharedPages = useSharedBrowserPages(activeThreadId)
  const items = surfaceTabItems({
    files: workspace?.openPaths,
    opened,
    terminals: terminals.filter((tab) => tab.ownerThreadId === activeThreadId || tab.ownerThreadId === null),
    browsers: browsers.filter((tab) => tab.ownerThreadId === activeThreadId || tab.ownerThreadId === null),
    documents,
    ...(openSubagent ? { openSubagent: { id: openSubagent.id, title: openSubagent.title } } : {}),
    sharedPages,
    extensionPanels
  })
  // A thread without surfaces shows the picker, but every thread's terminals and
  // browser guests stay mounted: an agent's tab must load and attach while hidden.
  const empty = items.length === 0
  // A bot target (its chat on screen in Chats) shows its own tabs in the slot below; the thread's stay mounted, hidden.
  const mainView = empty || botTarget ? null : selectedView

  // Files and Terminal stay mounted once mounted. Each mounts the first time it shows, has tabs to keep (restored or
  // opened by an agent while hidden), or the idle warm-up after the first paint reaches it. The Browser panel lives in
  // the workspace (`BrowserPanelDock`): its tab here is only the place it shows.
  const visible = mainAreaOpen && !overlayOpen
  const filesMounted = useKeptPanel('files', (mainView === 'files' && visible) || Boolean(workspace?.openPaths.length))
  const terminalMounted = useKeptPanel('terminal', (mainView === 'terminal' && visible) || terminals.length > 0)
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
    if (!mainAreaOpen || overlayOpen || botTarget) return null
    if (empty) return <OpenSurfacePicker>{activeThreadId && <SharedPagePickerRow threadId={activeThreadId} />}</OpenSurfacePicker>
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
      {mainView === 'browser' && visible && !closing && <BrowserDockSlot className="keep-mounted-pane" />}
      {/* An extension panel mounts while in front; one that keeps running (`keepAlive`) stays mounted behind the others. */}
      {activeThreadId && extensionPanels.map((panel) => {
        const front = mainView === 'extensionPanel' && panel.sessionKey === frontPanel?.sessionKey
        if (!front && !sessionPanel(installedExtensions, panel.extensionId, panel.panelId)?.keepAlive) return null
        return (
          <KeepMounted key={`${activeThreadId}:${panel.sessionKey}`} active={front} preserveLayout className="keep-mounted-pane">
            <ExtensionPanelView sessionKey={panel.sessionKey} extensionId={panel.extensionId} panelId={panel.panelId} ownerKind="thread" ownerId={activeThreadId}
              visible={front && visible} isRemote={threadRemote} onConversationInput={(text) => addPanelInput(activeThreadId, panel.title, text)} />
          </KeepMounted>
        )
      })}
      {!botTarget && mainView !== 'files' && mainView !== 'terminal' && mainView !== 'browser' && mainView !== 'extensionPanel' && (
        <div key={activeThreadId} className="keep-mounted-pane"><Suspense fallback={null}>{transientPanel}</Suspense></div>
      )}
      {!empty && !botTarget && <ComputerSurfaceNote />}
      {botTarget && <BotPanelSlot />}
    </KeepMountedStack>
  )
}
