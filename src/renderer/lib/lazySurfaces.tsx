import { useEffect } from 'react'
import { create } from 'zustand'
import { LoadFailed, lazyNamed, type LoadFailedProps } from './lazyComponent'
import { Modal } from '../components/ui/Modal'
import { useAppStore } from '../stores/appStore'
import { useBotsStore } from '../stores/botsStore'
import type { RailPage } from './railPages'

/*
 * Pages and panels the main window does not draw on its first paint (rail pages, settings, the panel area's
 * surfaces, Chats). Each loads as its own chunk when first needed, or ahead of click when the person hovers or
 * focuses its trigger (`preloadRailPage`, `preloadSurface`). A chunk that fails to load shows a
 * "Couldn't load. Retry" state where the page or panel would be.
 */

/** Settings is an overlay: a failed load shows in a dialog that also closes it, and nothing while closed. */
function SettingsLoadFailed({ retry, reload }: LoadFailedProps) {
  const open = useAppStore((state) => state.settingsOpen)
  const setSettingsOpen = useAppStore((state) => state.setSettingsOpen)
  return <Modal open={open} title="Settings" onClose={() => setSettingsOpen(false)}><LoadFailed retry={retry} reload={reload} /></Modal>
}

/** The Automations page is mounted while hidden; a failed load keeps its hidden shell. */
function AutomationsLoadFailed({ retry, reload }: LoadFailedProps) {
  const open = useAppStore((state) => state.scheduledOpen)
  return <div className="automations-page" hidden={!open}><LoadFailed retry={retry} reload={reload} /></div>
}

function NewBotLoadFailed({ retry, reload }: LoadFailedProps) {
  const close = useBotsStore((state) => state.closeNewBot)
  return <Modal open title="New bot" onClose={close}><LoadFailed retry={retry} reload={reload} /></Modal>
}

export const SettingsPage = lazyNamed(() => import('../components/SettingsPage'), 'SettingsPage', SettingsLoadFailed)
export const AutomationsPage = lazyNamed(() => import('../components/AutomationsPage'), 'AutomationsPage', AutomationsLoadFailed)
export const SubscriptionUsagePage = lazyNamed(() => import('../components/SubscriptionUsagePage'), 'SubscriptionUsagePage')
export const ChatWorkspace = lazyNamed(() => import('../components/chats/ChatWorkspace'), 'ChatWorkspace')
export const ChatDialogsHost = lazyNamed(() => import('../components/chats/ChatWorkspace'), 'ChatDialogsHost')
export const BotThreadHeader = lazyNamed(() => import('../components/bots/BotThreadHeader'), 'BotThreadHeader')
export const NewBotDialogHost = lazyNamed(() => import('../components/bots/NewBotDialog'), 'NewBotDialogHost', NewBotLoadFailed)

export const FilesPanel = lazyNamed(() => import('../components/FilesPanel'), 'FilesPanel')
export const ProjectTerminalPanel = lazyNamed(() => import('../components/ProjectTerminalPanel'), 'ProjectTerminalPanel')
export const BrowserPanel = lazyNamed(() => import('../components/BrowserPanel'), 'BrowserPanel')
export const ChangesPanel = lazyNamed(() => import('../components/changes/ChangesPanel'), 'ChangesPanel')
export const PullRequestPanel = lazyNamed(() => import('../components/PullRequestPanel'), 'PullRequestPanel')
export const DocumentPanel = lazyNamed(() => import('../components/DocumentPanel'), 'DocumentPanel')
export const SideChatsPanel = lazyNamed(() => import('../components/sideChats/SideChatsPanel'), 'SideChatsPanel')
export const SubagentSidePanel = lazyNamed(() => import('../components/sideChats/SubagentSidePanel'), 'SubagentSidePanel')

/** The panel area's tabs that stay mounted once mounted (their editors, PTYs and browser guests live there). */
export type KeptPanel = 'files' | 'terminal' | 'browser'

/** Which kept panels have mounted. A panel mounts the first time it is needed (opened, restored, or requested). */
export const useKeptPanels = create<Record<KeptPanel, boolean>>(() => ({ files: false, terminal: false, browser: false }))

export function mountKeptPanel(panel: KeptPanel): void {
  if (!useKeptPanels.getState()[panel]) useKeptPanels.setState({ [panel]: true })
}

/** True once `panel` should be mounted: while `needed`, and from then on. */
export function useKeptPanel(panel: KeptPanel, needed: boolean): boolean {
  const mounted = useKeptPanels((state) => state[panel])
  useEffect(() => {
    if (needed) mountKeptPanel(panel)
  }, [panel, needed])
  return mounted || needed
}

/** Starts loading a chunk on user intent without mounting it; failures stay quiet for the real render to retry. */
function warmChunk(preload: () => Promise<unknown>): void {
  void preload().catch(() => undefined)
}

/** Preloads a rail page's chunk on hover or focus so clicking it opens at once. */
export function preloadRailPage(page: RailPage): void {
  switch (page) {
    case 'automations': warmChunk(AutomationsPage.preload); return
    case 'usage': warmChunk(SubscriptionUsagePage.preload); return
    case 'settings': warmChunk(SettingsPage.preload); return
    default: return
  }
}

/** Preloads a panel surface's chunk on hover or focus without mounting hidden panels. */
export function preloadSurface(view: string): void {
  switch (view) {
    case 'files': warmChunk(FilesPanel.preload); return
    case 'terminal': warmChunk(ProjectTerminalPanel.preload); return
    case 'browser': warmChunk(BrowserPanel.preload); return
    case 'git': warmChunk(ChangesPanel.preload); return
    case 'pullRequest': warmChunk(PullRequestPanel.preload); return
    case 'sideChats': warmChunk(SideChatsPanel.preload); return
    case 'documents': warmChunk(DocumentPanel.preload); return
    case 'subagent': warmChunk(SubagentSidePanel.preload); return
    default: return
  }
}
