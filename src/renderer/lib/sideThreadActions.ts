import type { Thread } from '../../shared/types'
import { botThreadShownNow } from './botThread'
import { threadIdOfHere, useComputersStore } from './computers'
import { startedBotIdHere } from './threadFilter'
import { useBotsStore } from '../stores/botsStore'
import { openThread } from './openThread'
import { confirmNavigation } from '../services/navigationGuards'
import { shouldOpenBotThreadInSidePanel, shouldOpenSubagentInSidePanel, type ClickModifiers } from './sidePanelOpen'
import { surfaceTabItems } from './surfaces'
import { openPullRequestTabs } from './openPullRequests'
import { documentTabsForThread, useAppStore } from '../stores/appStore'
import { useChatsStore } from '../stores/chatsStore'
import { fileWorkspaceScope, useFileWorkspaceStore } from '../stores/filesStore'
import { openSideChats } from '../stores/sideChatsStore'
import { useSideThreadStore } from '../stores/sideThreadStore'
import { useNativeSubagentViewStore, type NativeSubagentView } from '../stores/nativeSubagentViewStore'

/** Opens a bot-started thread beside the visible bot chat, when that layout is available. */
export function showBotSideThread(botId: string, linkedThreadId: string, event?: ClickModifiers): boolean {
  const chats = useChatsStore.getState()
  if (useAppStore.getState().sidebarMode !== 'chats' || chats.activeBotId !== botId || chats.botThread ||
      !shouldOpenBotThreadInSidePanel(event)) return false
  useSideThreadStore.getState().openBotThread(botId, threadIdOfHere(linkedThreadId))
  return true
}

/** A bot can link to any thread. Only the ones it started belong beside its chat. */
export function isBotStartedThread(botId: string, threadId: string, thread?: Thread): boolean {
  const local = threadIdOfHere(threadId)
  const row = thread ?? useAppStore.getState().threads.find((entry) => entry.id === local)
  const started = row?.startedByBot
  if (row && started) {
    const self = useComputersStore.getState().devices.find((device) => device.self)?.node
    return startedBotIdHere(row, self) === botId
  }
  const bot = useBotsStore.getState().bots.find((entry) => entry.id === botId)
  if (row?.createdByThreadId && row.createdByThreadId === bot?.homeThreadId) return true
  return bot?.threads?.some((entry) => threadIdOfHere(entry.threadId) === local) ?? false
}

/** Whether `threadId` is a subagent of the currently selected agent thread. */
export function isSubagentOfActiveThread(threadId: string): boolean {
  const app = useAppStore.getState()
  const parentId = app.activeThreadId
  if (!parentId || parentId === threadId) return false
  const listed = app.threads.find((entry) => entry.id === threadId)
  if (listed?.lineage?.parentThreadId === parentId && listed.lineage.relationship === 'subagent') return true
  const subagents = app.subagentsByParent[parentId]
  return Boolean(subagents?.some((entry) => entry.childThreadId === threadId || entry.computer?.ref === threadId))
}

/**
 * Opens a subagent from its parent agent thread.
 * By default (when the setting is on, the window fits two panes, the thread workspace panel is available,
 * and no modifier/middle-click is used), it opens in the right-hand side panel beside the parent thread,
 * swapping any subagent already open there. Otherwise it falls back to opening the subagent in the main view.
 * A subagent on another computer opens there, where its turns run and its questions are answered, not its stand-in.
 */
export async function openSubagentThread(
  subagentThreadId: string,
  event?: ClickModifiers,
  fallback: (id: string) => void | Promise<void> = openThread
): Promise<void> {
  const app = useAppStore.getState()
  const childThreadId = Object.values(app.subagentsByParent).flat().find((row) => row.childThreadId === subagentThreadId)?.computer?.ref ?? subagentThreadId
  const parentId = app.activeThreadId
  const panelAvailable = app.sidebarMode !== 'chats' || botThreadShownNow()
  if (parentId && parentId !== childThreadId && panelAvailable && shouldOpenSubagentInSidePanel(event)) {
    if (app.mainView !== 'subagent' && !await confirmNavigation()) return
    const current = useAppStore.getState()
    if (current.activeThreadId !== parentId || current.profileId !== app.profileId ||
        (current.sidebarMode === 'chats' && !botThreadShownNow())) return
    showSubagentBeside(parentId, childThreadId)
    return
  }
  await fallback(childThreadId)
}

/** Shows a subagent's thread in the side panel beside its parent, whatever the panel setting and the window's width. */
export function showSubagentBeside(parentThreadId: string, childThreadId: string): void {
  useSideThreadStore.getState().openSubagent(parentThreadId, childThreadId)
  closeNativeInPanel(parentThreadId)
  useAppStore.setState({ mainView: 'subagent', mainAreaOpen: true })
}

/** Closes the native subagent open beside `parentThreadId`, if one is: one subagent shows beside a thread at a time. */
function closeNativeInPanel(parentThreadId: string): void {
  const native = useNativeSubagentViewStore.getState()
  if (native.open?.panel && native.open.threadId === parentThreadId) native.close()
}

/**
 * Opens a native subagent (a runtime's own, with no thread) of the selected thread. Like a Mousse subagent it opens in
 * the side panel beside the chat, taking the place of any subagent open there, when the panel can show
 * (`shouldOpenSubagentInSidePanel`); otherwise, or on a modifier click, its page covers the chat.
 */
export async function openNativeSubagent(view: Omit<NativeSubagentView, 'panel'>, event?: ClickModifiers): Promise<void> {
  const app = useAppStore.getState()
  const panelAvailable = app.sidebarMode !== 'chats' || botThreadShownNow()
  if (app.activeThreadId === view.threadId && panelAvailable && shouldOpenSubagentInSidePanel(event)) {
    if (app.mainView !== 'subagent' && !await confirmNavigation()) return
    if (useAppStore.getState().activeThreadId !== view.threadId) return
    showNativeSubagentBeside(view)
    return
  }
  useNativeSubagentViewStore.getState().show(view)
}

/** `showSubagentBeside` for a native subagent. */
export function showNativeSubagentBeside(view: Omit<NativeSubagentView, 'panel'>): void {
  useSideThreadStore.getState().closeSubagent(view.threadId)
  useNativeSubagentViewStore.getState().show({ ...view, panel: true })
  useAppStore.setState({ mainView: 'subagent', mainAreaOpen: true })
}

/** Moves the native subagent open beside its thread to a page over that chat ("Open in main view"). */
export function popOutNativeSubagent(parentThreadId: string): void {
  const open = useNativeSubagentViewStore.getState().open
  if (!open?.panel || open.threadId !== parentThreadId) return
  const { panel: _panel, ...view } = open
  closeSubagentSideTab(parentThreadId)
  useNativeSubagentViewStore.getState().show(view)
}

/** Closes the subagent side tab for `parentThreadId` and closes the panel if no other tabs remain. */
export function closeSubagentSideTab(parentThreadId: string): void {
  useSideThreadStore.getState().closeSubagent(parentThreadId)
  closeNativeInPanel(parentThreadId)
  const app = useAppStore.getState()
  if (app.activeThreadId !== parentThreadId) return
  const projectId = app.threads.find((entry) => entry.id === parentThreadId)?.projectId
  const scope = fileWorkspaceScope(app.profileId, parentThreadId, projectId)
  const files = useFileWorkspaceStore.getState().workspaces[scope]?.openPaths
  const remaining = surfaceTabItems({
    files,
    opened: app.openedSurfaceKinds,
    terminals: app.projectTerminalTabs.filter((tab) => tab.ownerThreadId === parentThreadId || tab.ownerThreadId === null),
    documents: documentTabsForThread(app.documentTabs, parentThreadId),
    sideChats: openSideChats(app, parentThreadId).map(({ id, name }) => ({ id, title: name })),
    pullRequests: openPullRequestTabs(app),
    remoteBrowser: Boolean(app.threads.find((entry) => entry.id === parentThreadId)?.node)
  })
  if (remaining.length === 0 || botThreadShownNow()) {
    app.setMainAreaOpen(false)
    if (app.mainView === 'subagent') useAppStore.setState({ mainView: 'terminal' })
  } else if (app.mainView === 'subagent') {
    useAppStore.setState({ mainView: remaining[0]!.view })
  }
}
