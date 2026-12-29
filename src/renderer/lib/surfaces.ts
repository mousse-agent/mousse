import type { CommandId } from '../../shared/commands'
import type { MainView, ProjectTerminalTab } from '../../shared/types'
import { useAppStore } from '../stores/appStore'
import { fileWorkspaceScope, useFileWorkspaceStore } from '../stores/filesStore'
import type { TerminalLocation } from './folderLabel'
import { nativeTabLabel, nativeTabName, type NativeBrowserTab } from '../../shared/nativeBrowser'
import { openNativeTab, selectNativeTab, threadHasBrowser } from '../stores/nativeBrowserStore'
import { showSideChat } from '../stores/sideChatsStore'
import { showToast } from '../components/ui/Toast'
import { openThreadOnScreen } from './openThread'
import { viewedPullRequestKey, withPullRequestLists, type OpenPullRequest } from './openPullRequests'

export interface SurfaceChoice {
  id: Exclude<MainView, 'subagent' | 'extensionPanel'>
  label: string
  /** The registry command that opens this surface; its binding is what the menu rows show. */
  commandId: CommandId
}

export const SURFACE_CHOICES: SurfaceChoice[] = [
  { id: 'browser', label: 'Browser', commandId: 'surface.browser' },
  { id: 'terminal', label: 'Terminal', commandId: 'surface.terminal' },
  { id: 'files', label: 'Files', commandId: 'surface.files' },
  { id: 'git', label: 'Changes', commandId: 'surface.git' },
  { id: 'pullRequest', label: 'GitHub', commandId: 'surface.pullRequest' },
  { id: 'sideChats', label: 'Side chats', commandId: 'surface.sideChats' }
]

export interface SurfaceTabItem {
  key: string
  view: MainView
  label: string
  resourceId?: string
  closable: boolean
  /** Where the tab works, in short words beside the label: a terminal's folder. */
  detail?: string
  /** The tab's tooltip: the label and the full folder (and computer) it works in. */
  title?: string
  /** The site's icon, for a browser tab that has one. */
  image?: string
  /** An issue, not a pull request. */
  issue?: boolean
}

/** One open extension panel session, as a tab strip names it. */
export interface ExtensionPanelTab {
  sessionKey: string
  extensionId: string
  extensionName: string
  panelId: string
  title: string
}

/** A terminal title the app gave it, rather than a quick action's name. Older builds stored "Terminal N". */
const DEFAULT_TERMINAL_TITLE = /^Terminal( \d+)?$/

export function surfaceTabItems(input: {
  opened: readonly MainView[]
  terminals: ProjectTerminalTab[]
  documents: Array<{ id: string; title: string }>
  files?: readonly string[]
  /** Each terminal's folder, by tab id (see `terminalLocations`). */
  terminalLocations?: Record<string, TerminalLocation>
  /**
   * The computer a terminal tab runs on, by tab id, where a thread of another computer shows tabs of both
   * computers (`tabDevices`). Absent: every tab runs where its thread does, which needs no saying.
   */
  devices?: Record<string, string>
  /** The side chats open in the active thread, each a tab of its own beside the Side chats list. */
  sideChats?: ReadonlyArray<{ id: string; title: string }>
  /** A subagent open beside the active thread in the side panel, when one is open. */
  openSubagent?: { id: string; title: string }
  /** Extension panels open in the active thread, each a tab of its own (`extensionPanel`, by session). */
  extensionPanels?: ReadonlyArray<ExtensionPanelTab>
  /** The thread's native browser tabs, as main lists them. */
  browsers?: ReadonlyArray<NativeBrowserTab>
  /** The thread runs on another computer: its browser is one tab, that computer's (`RemoteThreadBrowser`). */
  remoteBrowser?: boolean
  /** The pull requests and issues open in the thread, each a tab of its own beside the lists. */
  pullRequests?: readonly OpenPullRequest[]
}): SurfaceTabItem[] {
  const items: SurfaceTabItem[] = []
  input.browsers?.forEach((tab) => {
    const label = nativeTabLabel(tab)
    items.push({ key: `browser:${tab.id}`, view: 'browser', label: nativeTabName(tab), resourceId: tab.id, closable: true, title: tab.url ? `${label} · ${tab.url}` : label, ...(tab.icon ? { image: tab.icon } : {}) })
  })
  const appendFiles = () => input.files?.forEach((path) => items.push({
    key: `files:${path}`, view: 'files', label: path.replace(/\\/g, '/').split('/').pop() || path,
    title: path, resourceId: path, closable: true
  }))
  const appendSideChats = () => input.sideChats?.forEach(({ id, title }) => items.push({
    key: `sideChats:${id}`, view: 'sideChats', label: title, resourceId: id, closable: true
  }))
  const appendPullRequests = () => input.pullRequests?.forEach((page) => {
    const label = [`#${page.number}`, page.title].filter(Boolean).join(' ')
    items.push({ key: `pullRequest:${viewedPullRequestKey(page)}`, view: 'pullRequest', label, title: `${label} · ${page.nameWithOwner}`, resourceId: viewedPullRequestKey(page), closable: true, ...(page.kind ? { issue: true } : {}) })
  })
  // Terminal can have tabs created while their thread is in the background.
  const kinds = [...input.opened]
  if (input.terminals.length && !kinds.includes('terminal')) kinds.push('terminal')
  for (const kind of kinds) {
    if (kind === 'terminal') {
      // Numbered by position from the second: "Terminal", "Terminal 2", ...
      let plain = 0
      input.terminals.forEach((tab) => {
        const named = tab.title && !DEFAULT_TERMINAL_TITLE.test(tab.title)
        const label = named ? tab.title : plain === 0 ? 'Terminal' : `Terminal ${plain + 1}`
        if (!named) plain += 1
        const location = input.terminalLocations?.[tab.id]
        const device = input.devices?.[tab.id]
        const detail = [location?.label, device].filter(Boolean).join(' · ')
        items.push({
          key: `terminal:${tab.id}`,
          view: 'terminal',
          label,
          resourceId: tab.id,
          closable: true,
          ...(detail ? { detail, title: [label, location?.title, device].filter(Boolean).join(' · ') } : {})
        })
      })
    } else if (kind === 'files') {
      items.push({ key: 'files', view: 'files', label: 'Files', closable: true })
      appendFiles()
    } else if (kind === 'browser' && input.remoteBrowser) {
      items.push({ key: 'browser', view: 'browser', label: 'Browser', closable: true })
    } else if (kind === 'git') {
      items.push({ key: 'git', view: 'git', label: 'Changes', closable: true })
    } else if (kind === 'pullRequest') {
      items.push({ key: 'pullRequest', view: 'pullRequest', label: 'GitHub', closable: true })
      appendPullRequests()
    } else if (kind === 'sideChats') {
      items.push({ key: 'sideChats', view: 'sideChats', label: 'Side chats', closable: true })
      appendSideChats()
    }
  }
  if (!input.opened.includes('files')) appendFiles()
  if (!input.opened.includes('sideChats')) appendSideChats()
  if (!input.opened.includes('pullRequest')) appendPullRequests()
  input.documents.forEach((tab) => {
    items.push({
      key: `documents:${tab.id}`,
      view: 'documents',
      label: tab.title || 'Document',
      resourceId: tab.id,
      closable: true
    })
  })
  input.extensionPanels?.forEach((panel) => {
    items.push({
      key: `extensionPanel:${panel.sessionKey}`,
      view: 'extensionPanel',
      label: panel.title,
      title: `${panel.title} · ${panel.extensionName}`,
      resourceId: panel.sessionKey,
      closable: true
    })
  })
  if (input.openSubagent) {
    items.push({
      key: 'subagent',
      view: 'subagent',
      label: input.openSubagent.title,
      title: input.openSubagent.title,
      resourceId: input.openSubagent.id,
      closable: true
    })
  }
  return items
}

/**
 * The computer each terminal tab of a thread of another computer runs on, by tab id: this computer's tabs
 * ("New local ...") beside the thread's own. None while every tab runs where the thread does.
 */
export function tabDevices(input: {
  threadId: string | null
  /** The name of the thread's computer; absent for a thread of this computer. */
  threadComputer: string | undefined
  terminals: readonly Pick<ProjectTerminalTab, 'id' | 'local' | 'ownerThreadId'>[]
}): Record<string, string> | undefined {
  if (!input.threadId || input.threadComputer === undefined) return undefined
  const devices: Record<string, string> = {}
  const terminalsHere = input.terminals.some((tab) => tab.local && tab.ownerThreadId === input.threadId)
  if (terminalsHere)
    for (const tab of input.terminals)
      if (tab.ownerThreadId === input.threadId) devices[tab.id] = tab.local ? THIS_COMPUTER : input.threadComputer
  return Object.keys(devices).length ? devices : undefined
}

const THIS_COMPUTER = 'This computer'

/**
 * Opens a panel of the active thread, or adds a tab to it (`another`). `local` opens this computer's terminal
 * tab in a thread of another computer, beside the thread's own. Browser always opens a new tab in main.
 */
export function openSurface(kind: MainView, another = false, options: { local?: boolean } = {}): void {
  if (kind === 'browser') {
    void openBrowserTab()
    return
  }
  const store = useAppStore.getState()
  const threadId = store.activeThreadId
  if (kind === 'files') {
    const projectId = store.threads.find((thread) => thread.id === threadId)?.projectId
    useFileWorkspaceStore.getState().deactivateFile(fileWorkspaceScope(store.profileId, threadId, projectId))
  }
  if (kind === 'sideChats' && threadId) showSideChat(threadId, null)
  if (kind === 'pullRequest') useAppStore.setState(withPullRequestLists)
  if (kind === 'terminal') {
    const visible = store.projectTerminalTabs.filter(
      (tab) => tab.ownerThreadId === threadId || tab.ownerThreadId === null
    )
    if (another || visible.length === 0) store.addProjectTerminalTab(threadId, options.local ? { local: true } : undefined)
  }
  store.openSurfaceKind(kind)
}

/**
 * Shows a thread's browser beside its chat on `tabId`; a thread of another computer shows that computer's. The panel
 * shows only the open thread's browser, so a thread shown beside the open one (a subagent, a side chat) opens first.
 */
export async function showBrowserTab(threadId: string, tabId: string): Promise<void> {
  // The panel is each thread's own, so it waits until this one is on screen (or another was opened instead).
  if (!await openThreadOnScreen(threadId)) return
  const store = useAppStore.getState()
  const thread = store.threads.find((entry) => entry.id === threadId)
  if (!thread) return
  if (thread.node) return store.openSurfaceKind('browser')
  void selectNativeTab(thread.id, tabId).catch(() => {})
  store.setMainView('browser')
  store.setMainAreaOpen(true)
}

/**
 * A new native tab of the active thread, blank or on `url`, shown in the panel once main has it. A thread of another
 * computer shows that computer's browser of it instead (`RemoteThreadBrowser`): its tabs are that computer's.
 */
export async function openBrowserTab(url?: string): Promise<void> {
  const { activeThreadId: threadId, profileId, threads } = useAppStore.getState()
  const thread = threads.find((entry) => entry.id === threadId)
  if (thread?.node && threadId?.includes(':')) {
    useAppStore.getState().openSurfaceKind('browser')
    return
  }
  if (!threadId || !threadHasBrowser(threads.find((thread) => thread.id === threadId))) return
  try {
    await openNativeTab(threadId, url)
  } catch (error) {
    // Main's refusal arrives as plain data with its message (`ipcResult`).
    const message = (error as { message?: unknown } | null)?.message
    showToast({ key: 'browser-open-failed', tone: 'error', message: typeof message === 'string' && message ? message : 'The browser could not open' })
    return
  }
  const store = useAppStore.getState()
  if (store.activeThreadId !== threadId || store.profileId !== profileId) return
  store.setMainView('browser')
  store.setMainAreaOpen(true)
}
