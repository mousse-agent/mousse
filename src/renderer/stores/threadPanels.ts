import type { StateCreator, StoreMutatorIdentifier } from 'zustand'
import type { MainView } from '../../shared/types'
import type { ViewedPullRequest } from '../../shared/pullRequests'
import type { OpenPullRequest } from '../lib/openPullRequests'

/** The side panel as one thread left it. Older workspaces saved only `open` and `view`. */
export interface SavedThreadPanel {
  open: boolean
  view: MainView
  openedSurfaceKinds?: MainView[]
  viewedPullRequest?: ViewedPullRequest | null
  openPullRequests?: OpenPullRequest[]
  /** Remembered panel width in pixels for this thread (`null`/absent = default). */
  width?: number | null
  /** Remembered info card preference for this thread (absent = `true`). */
  sideCardOn?: boolean
}

export interface ThreadPanelFields {
  activeThreadId: string | null
  profileReady: boolean
  workspaceReady: boolean
  mainAreaOpen: boolean
  mainAreaWidth: number | null
  mainView: MainView
  openedSurfaceKinds: MainView[]
  viewedPullRequest: ViewedPullRequest | null
  openPullRequests: OpenPullRequest[]
  sideCardOn: boolean
  /** Each thread's side panel, by thread id. */
  panelByThread: Record<string, SavedThreadPanel>
}

/** Threads remembered; the least recently left are forgotten first. */
export const MAX_SAVED_THREAD_PANELS = 300

export function hasThreadPanel(state: Pick<ThreadPanelFields, 'mainAreaOpen' | 'mainAreaWidth' | 'mainView' | 'openedSurfaceKinds' | 'viewedPullRequest' | 'openPullRequests' | 'sideCardOn'>): boolean {
  return state.mainAreaOpen
    || state.mainAreaWidth !== null
    || state.mainView !== 'browser'
    || state.openedSurfaceKinds.length > 0
    || state.viewedPullRequest !== null
    || state.openPullRequests.length > 0
    || state.sideCardOn === false
}

/**
 * Completes an update that switches threads: the thread being left keeps its panel as it was, and the thread
 * being opened gets back the panel it had. A thread never opened before and the blank composer start with the panel closed.
 * Fields the update sets itself (opening a thread straight into a panel tab) win over
 * the saved ones, and an update that brings a different `panelByThread` (a saved workspace restored) is left alone.
 */
export function withThreadPanel<T extends ThreadPanelFields>(before: T, patch: Partial<T>): Partial<T> {
  if (!('activeThreadId' in patch) || patch.activeThreadId === before.activeThreadId) return patch
  if (patch.panelByThread !== undefined && patch.panelByThread !== before.panelByThread) return patch
  const leaving = before.activeThreadId
  const entering = patch.activeThreadId ?? null
  let panelByThread = before.panelByThread
  const keepPanel = hasThreadPanel(before)
  if (leaving !== null && (keepPanel || before.panelByThread[leaving])) {
    panelByThread = { ...before.panelByThread }
    delete panelByThread[leaving]
    if (keepPanel) panelByThread[leaving] = {
      open: before.mainAreaOpen,
      view: before.mainView,
      openedSurfaceKinds: before.openedSurfaceKinds,
      viewedPullRequest: before.viewedPullRequest,
      openPullRequests: before.openPullRequests,
      width: before.mainAreaWidth,
      sideCardOn: before.sideCardOn
    }
    const keys = Object.keys(panelByThread)
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_SAVED_THREAD_PANELS))) delete panelByThread[key]
  }
  const saved = entering === null ? undefined : before.panelByThread[entering]
  // The cold start loads the last active panel before it knows which thread to show.
  if (!saved && entering !== null && leaving === null && before.profileReady && !before.workspaceReady) return patch
  const view = saved?.view ?? 'browser'
  const openedSurfaceKinds = saved?.openedSurfaceKinds
    ?? (saved?.open && view !== 'documents' && view !== 'subagent' && view !== 'extensionPanel' ? [view] : [])
  // An update that spreads the whole state names every field (and the same map): only a changed value is its own.
  const spread = patch.panelByThread === before.panelByThread
  const own = (key: 'mainAreaOpen' | 'mainAreaWidth' | 'mainView' | 'openedSurfaceKinds' | 'viewedPullRequest' | 'openPullRequests' | 'sideCardOn') =>
    patch[key] !== undefined && (!spread || patch[key] !== before[key])
  return {
    ...patch,
    ...(panelByThread !== before.panelByThread ? { panelByThread } : {}),
    ...(!own('mainAreaOpen') ? { mainAreaOpen: saved?.open ?? false } : {}),
    ...(!own('mainAreaWidth') ? { mainAreaWidth: saved?.width ?? null } : {}),
    ...(!own('mainView') ? { mainView: view } : {}),
    ...(!own('openedSurfaceKinds') ? { openedSurfaceKinds } : {}),
    ...(!own('viewedPullRequest') ? { viewedPullRequest: saved?.viewedPullRequest ?? null } : {}),
    ...(!own('openPullRequests') ? { openPullRequests: saved?.openPullRequests ?? [] } : {}),
    ...(!own('sideCardOn') ? { sideCardOn: typeof saved?.sideCardOn === 'boolean' ? saved.sideCardOn : true } : {})
  }
}

type ThreadPanels = <
  T extends ThreadPanelFields,
  Mps extends [StoreMutatorIdentifier, unknown][] = [],
  Mcs extends [StoreMutatorIdentifier, unknown][] = []
>(config: StateCreator<T, Mps, Mcs>) => StateCreator<T, Mps, Mcs>

type ThreadPanelsImpl = <T extends ThreadPanelFields>(config: StateCreator<T, [], []>) => StateCreator<T, [], []>

const threadPanelsImpl: ThreadPanelsImpl = (config) => (set, get, api) => {
  const switching: typeof set = (partial, replace?: boolean) => {
    const before = get()
    const patch = typeof partial === 'function' ? partial(before) : partial
    if (patch === before) return
    const next = withThreadPanel(before, patch as Partial<typeof before>)
    if (replace) set(next as typeof before, true)
    else set(next)
  }
  api.setState = switching
  return config(switching, get, api)
}

/**
 * Store middleware that runs every update, from inside the store or `setState` outside it, through
 * `withThreadPanel`, so every way of switching threads keeps each thread's side panel.
 */
export const threadPanels = threadPanelsImpl as unknown as ThreadPanels
