import { useActiveFileWorkspace } from '../hooks/useActiveFileWorkspace'
import { useInboxShowsThread } from './automations/inbox/inboxStore'
import { Suspense, useCallback, useEffect } from 'react'
import { useShallow } from 'zustand/react/shallow'
// Each surface is its own chunk, loaded when the panel first draws it and preloaded once the window has painted.
import { ChangesPanel, DocumentPanel, FilesPanel, ProjectTerminalPanel, PullRequestPanel, SideChatsPanel, SubagentSidePanel, mountKeptPanel, useKeptPanel } from '../lib/lazySurfaces'
// Shared markdown rules, once loaded here with the Documents panel: kept in place so the stylesheet's order holds.
import '../styles/chat-markdown.css'
import { KeepMounted, KeepMountedStack } from './KeepMounted'
import { documentTabsForThread, useAppStore } from '../stores/appStore'
import { openSideChats } from '../stores/sideChatsStore'
import { useOpenSubagent } from '../stores/sideThreadStore'
import { BotPanelSlot } from './bots/BotPanelSlot'
import { onFileLinkHeld } from '../services/fileLinks'
import { surfaceTabItems } from '../lib/surfaces'
import { OpenSurfacePicker } from './OpenSurfaceMenu'
import { ComputerSurfaceNote } from './ComputerSurfaceNote'
import { panelOwnerKey, useExtensionsStore } from '../stores/extensionsStore'
import { ExtensionPanelView } from './extensions/ExtensionPanelView'
import { followPanelCommandOwners, ownerPanelTabs, panelInputText, sessionPanel, useProfilePanelOwners } from './extensions/panelHosts'
import { NativeBrowserPanel } from './NativeBrowserPanel'
import { RemoteThreadBrowser } from './bots/BotRemoteBrowser'
import { threadComputerName } from '../chat/components/agent-elements/remote-attachments'
import { useBrowserThread, useNativeBrowserStore, useNativeBrowserTabs } from '../stores/nativeBrowserStore'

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
 * The panel area's tabs. `open` is false while the panel is closed: it then stays mounted, faded out, for terminals,
 * so every other tab draws nothing until it opens again. `closing`: it slides out, and the native browser page (drawn
 * over the window, not in it) leaves at once rather than float over the slide.
 */
export function MainViewPanel({ open = true, closing = false, botTarget = null }: {
  open?: boolean
  closing?: boolean
  /** The bot the panel serves now (App decides: its chat on screen in Chats), else null for the thread. */
  botTarget?: string | null
}) {
  const selectedView = useAppStore((s) => s.mainView)
  // A bot's panel open state comes from `open` (`botTarget.open`), not the thread panel's `mainAreaOpen`.
  const appMainAreaOpen = useAppStore((s) => s.mainAreaOpen)
  const mainAreaOpen = (botTarget ? true : appMainAreaOpen) && open
  // The Automations page covers the panel, except while it shows a run's thread (the panel then serves that thread).
  const inboxThread = useInboxShowsThread()
  const overlayOpen = useAppStore((s) => s.settingsOpen || s.usageOpen || (s.scheduledOpen && !inboxThread))
  const activeThreadId = useAppStore((s) => s.activeThreadId)
  const opened = useAppStore((s) => s.openedSurfaceKinds)
  const terminals = useAppStore((s) => s.projectTerminalTabs)
  const documentTabs = useAppStore((s) => s.documentTabs)
  const documents = documentTabsForThread(documentTabs, activeThreadId)
  const sideChatIds = useAppStore(useShallow((s) => openSideChats(s, s.activeThreadId).map((thread) => thread.id)))
  const openSubagent = useOpenSubagent(activeThreadId)
  const { workspace } = useActiveFileWorkspace()
  const installedExtensions = useExtensionsStore((s) => s.installed)
  const panelSessions = useExtensionsStore((s) => s.openSessions)
  const profilePanelOwners = useProfilePanelOwners((s) => s.owners)
  const activePanelSession = useExtensionsStore((s) => (activeThreadId ? s.activePanelSessionByOwner[panelOwnerKey('thread', activeThreadId)] : undefined))
  const threadRemote = useAppStore((s) => Boolean(activeThreadId && s.threads.find((thread) => thread.id === activeThreadId)?.node))
  const remoteThreadName = useAppStore((s) => (threadRemote && s.threads.find((thread) => thread.id === activeThreadId)?.name) || 'This thread')
  const extensionPanels = activeThreadId ? ownerPanelTabs('thread', activeThreadId, panelSessions, installedExtensions, profilePanelOwners) : []
  useExtensionPanelSummons()
  const browserThread = useBrowserThread()
  const browsers = useNativeBrowserTabs(browserThread)?.tabs
  const items = surfaceTabItems({
    files: workspace?.openPaths,
    opened,
    terminals: terminals.filter((tab) => tab.ownerThreadId === activeThreadId || tab.ownerThreadId === null),
    documents,
    sideChats: sideChatIds.map((id) => ({ id, title: '' })),
    ...(openSubagent ? { openSubagent: { id: openSubagent.id, title: openSubagent.title } } : {}),
    extensionPanels,
    ...(browsers ? { browsers } : {}),
    remoteBrowser: threadRemote
  })
  // A thread without surfaces shows the picker, while every thread's terminals stay mounted.
  const empty = items.length === 0
  // A bot target (its chat on screen in Chats) shows its own tabs in the slot below; the thread's stay mounted, hidden.
  const mainView = empty || botTarget ? null : selectedView

  // Files and Terminal stay mounted once mounted. Each mounts the first time it shows, has tabs to keep (restored or
  // opened by an agent while hidden), or the idle warm-up after the first paint reaches it.
  const visible = mainAreaOpen && !overlayOpen
  const filesMounted = useKeptPanel('files', (mainView === 'files' && visible) || Boolean(workspace?.openPaths.length))
  const terminalMounted = useKeptPanel('terminal', (mainView === 'terminal' && visible) || terminals.length > 0)
  useHeldFileLinks()
  // A bot's side panel draws in this panel's slot: its browser page shows only while the panel itself does.
  const panelShowing = visible && !closing
  useEffect(() => { useNativeBrowserStore.setState({ panelShowing }) }, [panelShowing])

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
      {/* The browser's pages live in main; this is their toolbar and the place main shows the selected one. */}
      {mainView === 'browser' && browserThread && <NativeBrowserPanel threadId={browserThread} showing={visible && !closing} />}
      {/* A thread of another computer: that computer's browser of it, as a bot's remote browser shows. */}
      {mainView === 'browser' && threadRemote && activeThreadId && (
        <RemoteThreadBrowser threadId={activeThreadId} name={remoteThreadName} computer={threadComputerName(activeThreadId)} visible={visible && !closing} />
      )}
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
