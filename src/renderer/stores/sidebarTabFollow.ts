import type { StateCreator, StoreMutatorIdentifier } from 'zustand'

export type SidebarTab = 'projects' | 'threads' | 'chats'
export type WorkspaceMode = 'projects' | 'chats'
export type ThreadListTab = Exclude<SidebarTab, 'chats'>

/** The sidebar's tab, the workspace beside it, and the thread list tab (Projects or Threads) the person used last. */
export interface SidebarTabPair {
  threadsSidebarView: SidebarTab
  sidebarMode: WorkspaceMode
  lastThreadListView: ThreadListTab
}

export function workspaceModeFor(tab: SidebarTab): WorkspaceMode {
  return tab === 'chats' ? 'chats' : 'projects'
}

/**
 * The sidebar tab only chooses the list the sidebar shows: a tab click never changes the workspace, so the person can
 * look at the threads from a bot's chat, or at the bots from a thread, and stay where they are. The workspace changes
 * only when something is opened (a thread, the new-thread screen or a panel surface sets `sidebarMode: 'projects'`; a
 * bot or chat sets `'chats'`), and then the tab follows it to the list of what is now open: off Chats to the thread
 * list tab used last, or onto Chats. An update that names the workspace without changing it (a panel opening in the
 * thread on screen) leaves the tab where the person put it, and so does one that names both (a saved pair restored at
 * launch or on a profile switch).
 *
 * `lastThreadListView` follows the tab whenever it is Projects or Threads, unless the update names `lastThreadListView`
 * itself (a temporary reveal that keeps the person's saved list view).
 */
export function tabFollowsWorkspace<T extends SidebarTabPair>(before: T, patch: Partial<T>): Partial<T> {
  const mode = patch.sidebarMode ?? before.sidebarMode
  const last = patch.lastThreadListView ?? before.lastThreadListView
  let tab = patch.threadsSidebarView ?? before.threadsSidebarView
  let fixed: Partial<SidebarTabPair> | null = null
  if (mode !== before.sidebarMode && !('threadsSidebarView' in patch) && workspaceModeFor(tab) !== mode) {
    tab = mode === 'chats' ? 'chats' : last
    fixed = { threadsSidebarView: tab }
  }
  if (tab !== 'chats' && tab !== last && !('lastThreadListView' in patch)) fixed = { ...fixed, lastThreadListView: tab }
  return fixed ? { ...patch, ...fixed } : patch
}

type TabFollowing = <
  T extends SidebarTabPair,
  Mps extends [StoreMutatorIdentifier, unknown][] = [],
  Mcs extends [StoreMutatorIdentifier, unknown][] = []
>(config: StateCreator<T, Mps, Mcs>) => StateCreator<T, Mps, Mcs>

type TabFollowingImpl = <T extends SidebarTabPair>(config: StateCreator<T, [], []>) => StateCreator<T, [], []>

const tabFollowingImpl: TabFollowingImpl = (config) => (set, get, api) => {
  const following: typeof set = (partial, replace?: boolean) => {
    const before = get()
    const patch = typeof partial === 'function' ? partial(before) : partial
    if (patch === before) return
    const followed = tabFollowsWorkspace(before, patch as Partial<typeof before>)
    if (replace) set(followed as typeof before, true)
    else set(followed)
  }
  api.setState = following
  return config(following, get, api)
}

/**
 * Store middleware that runs every update, from inside the store or `setState` outside it, through
 * `tabFollowsWorkspace`, so whatever opens a thread or a bot brings the sidebar to its list, and nothing but a tab
 * click or a "show in sidebar" moves the tab otherwise.
 */
export const tabFollowing = tabFollowingImpl as unknown as TabFollowing
