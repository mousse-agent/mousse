import type { CommandId } from '../../shared/commands'
import type { MainView } from '../../shared/types'
import type { BrowserTabState, ProjectTerminalTab } from '../../shared/types'
import { useAppStore } from '../stores/appStore'
import { fileWorkspaceScope, useFileWorkspaceStore } from '../stores/filesStore'
import type { TerminalLocation } from './folderLabel'
import { isPrivateBrowserTab } from './localTabs'
import { browserTabOwner, incognitoTabOwner, tabShownIn } from './incognitoTabs'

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
  { id: 'pullRequest', label: 'Pull request', commandId: 'surface.pullRequest' },
  { id: 'sideChats', label: 'Side chats', commandId: 'surface.sideChats' }
]

export interface SurfaceTabItem {
  key: string
  view: MainView
  label: string
  resourceId?: string
  closable: boolean
  /** A browser tab kept in every thread rather than owned by one. */
  everyThread?: boolean
  /** Where the tab works, in short words beside the label: a terminal's folder. */
  detail?: string
  /** The tab's tooltip: the label and the full folder (and computer) it works in. */
  title?: string
  /** Side chats with one open: the tab reads its title, and a click on the shown tab goes back to the list. */
  back?: boolean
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
  browsers: BrowserTabState[]
  documents: Array<{ id: string; title: string }>
  files?: readonly string[]
  /** Each terminal's folder, by tab id (see `terminalLocations`). */
  terminalLocations?: Record<string, TerminalLocation>
  /**
   * The computer a terminal or browser tab runs on, by tab id, where a thread of another computer shows tabs of both
   * computers (`tabDevices`). Absent: every tab runs where its thread does, which needs no saying.
   */
  devices?: Record<string, string>
  /** The title of the side chat the Side chats tab shows, when one is open. */
  openSideChat?: string
  /** A subagent open beside the active thread in the side panel, when one is open. */
  openSubagent?: { id: string; title: string }
  /** Extension panels open in the active thread, each a tab of its own (`extensionPanel`, by session). */
  extensionPanels?: ReadonlyArray<ExtensionPanelTab>
}): SurfaceTabItem[] {
  const items: SurfaceTabItem[] = []
  const appendFiles = () => input.files?.forEach((path) => items.push({
    key: `files:${path}`, view: 'files', label: path.replace(/\\/g, '/').split('/').pop() || path,
    title: path, resourceId: path, closable: true
  }))
  // Browser and Terminal can have tabs created while their thread is in the background.
  const kinds = [...input.opened]
  if (input.browsers.length && !kinds.includes('browser')) kinds.push('browser')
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
    } else if (kind === 'browser') {
      input.browsers.forEach((tab, index) => {
        const label = browserTabLabel(tab, index, input.browsers.length)
        const device = input.devices?.[tab.id]
        items.push({
          key: `browser:${tab.id}`,
          view: 'browser',
          label,
          resourceId: tab.id,
          closable: true,
          ...(tab.ownerThreadId === null ? { everyThread: true } : {}),
          ...(device ? { detail: device, title: `${label} · ${device}` } : {})
        })
      })
    } else if (kind === 'files') {
      items.push({ key: 'files', view: 'files', label: 'Files', closable: true })
      appendFiles()
    } else if (kind === 'git') {
      items.push({ key: 'git', view: 'git', label: 'Changes', closable: true })
    } else if (kind === 'pullRequest') {
      items.push({ key: 'pullRequest', view: 'pullRequest', label: 'Pull request', closable: true })
    } else if (kind === 'sideChats') {
      const open = input.openSideChat
      items.push({ key: 'sideChats', view: 'sideChats', label: open ?? 'Side chats', closable: true, ...(open ? { back: true, title: `${open} (back to side chats)` } : {}) })
    }
  }
  if (!input.opened.includes('files')) appendFiles()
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
 * The computer each terminal and browser tab of a thread of another computer runs on, by tab id: this computer's tabs
 * ("New local ...") beside the thread's own. None while every tab runs where the thread does.
 */
export function tabDevices(input: {
  threadId: string | null
  /** The name of the thread's computer; absent for a thread of this computer. */
  threadComputer: string | undefined
  terminals: readonly Pick<ProjectTerminalTab, 'id' | 'local' | 'ownerThreadId'>[]
  browsers: readonly Pick<BrowserTabState, 'id' | 'local' | 'ownerThreadId'>[]
}): Record<string, string> | undefined {
  if (!input.threadId || input.threadComputer === undefined) return undefined
  const devices: Record<string, string> = {}
  const terminalsHere = input.terminals.some((tab) => tab.local && tab.ownerThreadId === input.threadId)
  if (terminalsHere)
    for (const tab of input.terminals)
      if (tab.ownerThreadId === input.threadId) devices[tab.id] = tab.local ? THIS_COMPUTER : input.threadComputer
  // Every browser tab of such a thread browses here for now (`isPrivateBrowserTab`), whichever entry opened it.
  for (const tab of input.browsers) if (tab.ownerThreadId === input.threadId && isPrivateBrowserTab(tab)) devices[tab.id] = THIS_COMPUTER
  return Object.keys(devices).length ? devices : undefined
}

const THIS_COMPUTER = 'This computer'

/**
 * Opens `url` in a new tab of the incognito chat on screen (`incognitoTabOwner`), shown in its place. False when the chat
 * on screen is not incognito: the caller opens it as before.
 */
export function openIncognitoPage(url: string): boolean {
  const store = useAppStore.getState()
  const owner = incognitoTabOwner(store)
  if (!owner) return false
  const tabId = store.addBrowserTab(owner)
  store.updateBrowserTab(tabId, { url, title: url })
  store.openSurfaceKind('browser')
  return true
}

/** Tells main whether the window shows an incognito chat (`inAppBrowser.setIncognito`). Returns what stops it. */
export function watchIncognitoBrowsing(): () => void {
  let on = Boolean(incognitoTabOwner(useAppStore.getState()))
  const tell = (value: boolean) => void window.mousse?.inAppBrowser?.setIncognito?.(value)?.catch(() => undefined)
  if (on) tell(true)
  return useAppStore.subscribe((state) => {
    const next = Boolean(incognitoTabOwner(state))
    if (next === on) return
    on = next
    tell(next)
  })
}

/**
 * Opens a panel of the active thread, or adds a tab to it (`another`). `local` opens this computer's terminal or browser
 * tab in a thread of another computer, beside the thread's own.
 */
export function openSurface(kind: MainView, another = false, options: { local?: boolean } = {}): void {
  const store = useAppStore.getState()
  const threadId = store.activeThreadId
  if (kind === 'files') {
    const projectId = store.threads.find((thread) => thread.id === threadId)?.projectId
    useFileWorkspaceStore.getState().deactivateFile(fileWorkspaceScope(store.profileId, threadId, projectId))
  }
  if (kind === 'terminal') {
    const visible = store.projectTerminalTabs.filter(
      (tab) => tab.ownerThreadId === threadId || tab.ownerThreadId === null
    )
    if (another || visible.length === 0) store.addProjectTerminalTab(threadId, options.local ? { local: true } : undefined)
  }
  if (kind === 'browser') {
    const visible = store.browserTabs.filter((tab) => tabShownIn(tab, threadId))
    // An incognito chat's new tab is its own, never one kept in every thread (`browserTabOwner`).
    if (another || visible.length === 0) store.addBrowserTab(options.local ? threadId : browserTabOwner(store), options.local ? { local: true } : undefined)
  }
  store.openSurfaceKind(kind)
}

/**
 * A browser tab's name in a tab strip (a thread's panel, a bot's side panel): the page's title; a page without one (its
 * title is then its address) shows its host; a blank one is "Browser", numbered by place when there are several.
 */
export function browserTabLabel(tab: { title: string; url: string }, index: number, count: number): string {
  const named = tab.title && tab.title !== 'New tab' && tab.title !== 'about:blank' && tab.title !== tab.url ? tab.title : browserHost(tab.url)
  return named || (count > 1 ? `Browser ${index + 1}` : 'Browser')
}

/** A web page's host without www., for a browser tab with no title; nothing for a blank tab or an address that is not one. */
function browserHost(url: string): string {
  if (!/^https?:/i.test(url)) return ''
  try { return new URL(url).hostname.replace(/^www\./, '') } catch { return '' }
}
