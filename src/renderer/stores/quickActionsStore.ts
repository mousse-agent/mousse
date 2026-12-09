import { useMemo } from 'react'
import { create } from 'zustand'
import { combineQuickActions, readProjectQuickAction, WINDOW_QUICK_ACTIONS_MAX, windowCopyParts, type ProjectQuickActionChange, type ProjectQuickActionsSnapshot } from '../../shared/quickActions'
import {
  createQuickAction,
  loadQuickActions,
  sanitizeQuickAction,
  saveQuickActions,
  type QuickAction,
  type QuickActionKind
} from '../lib/quickActions'
import { executeQuickAction } from '../lib/executeQuickAction'
import { createRunController, type RunController, type RunFeedback } from '../components/sideCard/actionsRunLogic'
import { useAppStore } from './appStore'

export interface QuickActionInput {
  label: string
  kind: QuickActionKind
  payload: string
  projectId?: string
}

/** What the editor dialog is open for: a new action, or the action being edited. */
export type QuickActionEditorTarget = { mode: 'add' } | { mode: 'edit'; action: QuickAction }

/** What the person has typed into the "new action" editor so far; kept until the action is saved. */
export interface QuickActionDraft {
  label: string
  kind: QuickActionKind
  payload: string
}

interface QuickActionsState {
  /** Profile the list was loaded for; null until the first load. */
  profileId: string | null
  actions: QuickAction[]
  projectActions: Record<string, ProjectQuickActionsSnapshot>
  syncProjects: () => void
  /**
   * Run feedback per profile (running, done or error for the action last run). Held here
   * rather than in the card so it survives the card unmounting, for example when running
   * an action opens the app panel.
   */
  runs: Record<string, RunFeedback>
  /** Run an action for the active profile; does nothing while one of that profile's actions is running. */
  runAction: (action: QuickAction, profileId: string) => Promise<void>
  /** The open editor, kept here so it survives the card unmounting. Closes on a profile switch. */
  editor: { profileId: string; target: QuickActionEditorTarget } | null
  openEditor: (target: QuickActionEditorTarget, profileId: string) => void
  closeEditor: () => void
  /**
   * The half-typed draft of a new action, so closing the editor without saving (a stray
   * outside click, a Cancel) does not lose it and "Add action" picks up where it left off.
   * Cleared once the action is saved, and on a profile switch.
   */
  draft: QuickActionDraft | null
  setDraft: (draft: QuickActionDraft | null) => void
  /** Load the active profile's list when it is not the one already held. */
  syncProfile: () => void
  /**
   * Edits take the profile they were opened for and do nothing once another profile is
   * active: ids such as the built-in action's are shared between profiles.
   */
  add: (input: QuickActionInput, profileId: string) => Promise<void>
  update: (id: string, input: QuickActionInput, profileId: string, projectId?: string) => Promise<void>
  remove: (id: string, profileId: string, projectId?: string) => Promise<void>
  /** Add an action published by the agent; ignores malformed payloads and ids already present. */
  receiveCreated: (raw: unknown) => void
}

export const useQuickActionsStore = create<QuickActionsState>((set, get) => {
  /** Apply a change to the active profile's list and persist it under that profile. */
  const commit = (change: (current: QuickAction[]) => QuickAction[]) => {
    get().syncProfile()
    const { profileId, actions } = get()
    if (!profileId) return
    const next = change(actions)
    if (next === actions) return
    set({ actions: next })
    saveQuickActions(next, profileId)
  }

  /** `commit`, unless the profile the edit was made for is no longer the active one. */
  const commitFor = (profileId: string, change: (current: QuickAction[]) => QuickAction[]) => {
    if (useAppStore.getState().profileId !== profileId) return
    commit(change)
  }

  const reads = new Map<string, Promise<void>>()
  const imports = new Map<string, Promise<void>>()

  const accept = (profileId: string, projectId: string, snapshot: ProjectQuickActionsSnapshot) => {
    if (get().profileId !== profileId || useAppStore.getState().profileId !== profileId || !snapshot ||
        !Number.isSafeInteger(snapshot.version) || !Array.isArray(snapshot.actions) ||
        !useAppStore.getState().projects.some((project) => project.id === projectId && !project.notShared)) return
    set((state) => {
      if ((state.projectActions[projectId]?.version ?? -1) >= snapshot.version) return state
      const actions = snapshot.actions.flatMap((raw) => {
        const action = readProjectQuickAction(raw)
        return action ? [action] : []
      })
      return { projectActions: { ...state.projectActions, [projectId]: { version: snapshot.version, actions } } }
    })
  }

  const changeProject = async (profileId: string, projectId: string, quickAction: ProjectQuickActionChange) => {
    if (useAppStore.getState().profileId !== profileId) return
    const snapshot = await window.mousse.platformRequest.request<ProjectQuickActionsSnapshot>('projects.setSettings', { projectId, quickAction })
    accept(profileId, projectId, snapshot)
  }

  const forgetLegacy = (profileId: string, projectId: string, id: string) => {
    commitFor(profileId, (current) => current.filter((action) => action.id !== id || action.projectId !== projectId))
  }

  const lookup = (id: string, projectId: string) => {
    const fromProject = get().projectActions[projectId]?.actions.find((action) => action.id === id)
    return fromProject ?? get().actions.find((action) => action.projectId === projectId && action.id === id)
  }

  // One controller per profile: a run belongs to the profile it started in.
  const controllers = new Map<string, RunController>()
  const controllerFor = (profileId: string): RunController => {
    let controller = controllers.get(profileId)
    if (!controller) {
      controller = createRunController({
        execute: executeQuickAction,
        onFeedback: (feedback) =>
          set((state) => {
            const runs = { ...state.runs }
            if (feedback) runs[profileId] = feedback
            else delete runs[profileId]
            return { runs }
          })
      })
      controllers.set(profileId, controller)
    }
    return controller
  }

  return {
    profileId: null,
    actions: [],
    projectActions: {},
    runs: {},
    editor: null,
    draft: null,
    setDraft: (draft) => set({ draft }),
    runAction: async (action, profileId) => {
      if (useAppStore.getState().profileId !== profileId) return
      await controllerFor(profileId).run(action, profileId)
    },
    openEditor: (target, profileId) => {
      if (useAppStore.getState().profileId === profileId) set({ editor: { profileId, target } })
    },
    closeEditor: () => set({ editor: null }),
    syncProfile: () => {
      const profileId = useAppStore.getState().profileId
      if (!profileId || get().profileId === profileId) return
      const previous = get().profileId
      // The departing profile's open editor and run feedback do not carry over; a run
      // that finishes later reports nothing.
      if (previous) controllers.get(previous)?.cancel()
      set({ profileId, actions: loadQuickActions(profileId), projectActions: {}, editor: null, draft: null })
      get().syncProjects()
    },
    syncProjects: () => {
      const { profileId, actions, projectActions } = get()
      if (!profileId || typeof window === 'undefined' || !window.mousse?.platformRequest?.request || !useAppStore.getState().profileReady) return
      const projects = useAppStore.getState().projects.filter((project) => !project.notShared)
      const available = new Set(projects.map((project) => project.id))
      if (Object.keys(projectActions).some((id) => !available.has(id))) {
        set({ projectActions: Object.fromEntries(Object.entries(projectActions).filter(([id]) => available.has(id))) })
      }
      for (const project of projects) {
        if (project.offline) continue
        const projectId = project.id
        const key = JSON.stringify([profileId, projectId])
        if ((project.quickActionsVersion ?? 0) > (projectActions[projectId]?.version ?? 0) && !reads.has(key)) {
          const read = window.mousse.platformRequest.request<ProjectQuickActionsSnapshot>('projects.quickActions', { projectId })
            .then((snapshot) => accept(profileId, projectId, snapshot))
            .catch(() => undefined)
            .finally(() => {
              reads.delete(key)
              const newest = useAppStore.getState().projects.find((entry) => entry.id === projectId)
              if (get().profileId === profileId && (newest?.quickActionsVersion ?? 0) > (project.quickActionsVersion ?? 0)) get().syncProjects()
            })
          reads.set(key, read)
        }
        const legacy = actions.filter((action) => action.projectId === projectId)
        if (!legacy.length || imports.has(key)) continue
        const importing = (async () => {
          for (const action of legacy) {
            if (useAppStore.getState().profileId !== profileId) break
            const compatible = readProjectQuickAction(action)
            if (!compatible) continue
            await changeProject(profileId, projectId, { op: 'import', action: compatible })
            forgetLegacy(profileId, projectId, action.id)
          }
        })().catch(() => undefined).finally(() => { imports.delete(key) })
        imports.set(key, importing)
      }
    },
    add: async (input, profileId) => {
      const action = createQuickAction(input)
      if (input.projectId) await changeProject(profileId, input.projectId, { op: 'save', action })
      else {
        // The window's own list stays small enough to reach other devices whole (`windowCopyParts`).
        if (useAppStore.getState().profileId === profileId && get().profileId === profileId && get().actions.length >= WINDOW_QUICK_ACTIONS_MAX)
          throw new Error(`You already have ${WINDOW_QUICK_ACTIONS_MAX} quick actions for every project. Remove one first.`)
        commitFor(profileId, (current) => [...current, action])
      }
    },
    update: async (id, input, profileId, projectId) => {
      const draft = { label: input.label.trim(), kind: input.kind, payload: input.payload, updatedAt: new Date().toISOString() }
      if (projectId) {
        await imports.get(JSON.stringify([profileId, projectId]))
        const existing = lookup(id, projectId)
        if (!existing) throw new Error('This action was removed.')
        await changeProject(profileId, projectId, { op: 'edit', action: { ...existing, ...draft } })
        forgetLegacy(profileId, projectId, id)
      } else {
        commitFor(profileId, (current) => current.map((action) => action.id === id ? { ...action, ...draft } : action))
      }
    },
    remove: async (id, profileId, projectId) => {
      if (projectId) {
        await imports.get(JSON.stringify([profileId, projectId]))
        await changeProject(profileId, projectId, { op: 'remove', id })
        forgetLegacy(profileId, projectId, id)
      } else {
        commitFor(profileId, (current) => current.filter((action) => action.id !== id))
      }
    },
    receiveCreated: (raw) => {
      const action = sanitizeQuickAction(raw)
      if (!action) return
      commit((current) => (current.some((entry) => entry.id === action.id) || current.length >= WINDOW_QUICK_ACTIONS_MAX ? current : [...current, action]))
    }
  }
})

let stopSync: (() => void) | null = null

/** The window's own list as this computer took it, or is taking it now, so the same list is not sent twice. */
let sharedCopy: { profileId: string; json: string } | null = null
/** The number of the last copy sent: each copy is numbered upward, so the computer never mixes the parts of two. */
let copyNumber = 0
/**
 * The last copy's generation: from this window's clock, and always above the one before, so the computer keeps the
 * newest list of any window's and never one sent earlier that arrives later.
 */
let lastGeneration = 0
/** A copy on its way, and whether the list changed meanwhile, which sends it again once that copy is done. */
let sendingCopy: Promise<void> | null = null
let changedWhileSending = false
/** The list whose copy failed to send, sent once more at once (and again only with the next change or focus). */
let resentFor: string | null = null

/**
 * Hands this window's own actions (those for every project, the built-in ones among them) to this computer, which keeps
 * the latest copy for the profile: other devices read them with the projects' actions (`quickActions.list`), even while
 * no window is open. It is sent whenever the list changes and whenever this window binds to a profile. The copy goes in
 * numbered parts, each within a request's limit, one copy at a time. A copy that did not arrive is sent again with the
 * next change, or when the window gets focus.
 */
function shareWindowCopy(): void {
  const { profileId, actions } = useQuickActionsStore.getState()
  const app = useAppStore.getState()
  const request = typeof window === 'undefined' ? undefined : window.mousse?.platformRequest?.request
  if (!profileId || app.profileId !== profileId || !app.profileReady || !request) return
  const json = JSON.stringify(actions)
  if (sharedCopy?.profileId === profileId && sharedCopy.json === json) return
  if (sendingCopy) {
    changedWhileSending = true
    return
  }
  const sending = { profileId, json }
  sharedCopy = sending
  const copy = ++copyNumber
  const generation = (lastGeneration = Math.max(Date.now(), lastGeneration + 1))
  const parts = windowCopyParts(actions)
  sendingCopy = (async () => {
    // Every part names its profile: the computer refuses a part for another profile than the one this window is on
    // there, and keeps the copy only if this window is still on it when the last part arrives. A copy older than the
    // one the computer has (`saved: false`) is not sent again.
    for (const [part, partActions] of parts.entries())
      await request('quickActions.setWindowCopy', { profileId, generation, copy, part, parts: parts.length, actions: partActions })
    resentFor = null
  })()
    .catch(() => {
      if (sharedCopy !== sending) return
      sharedCopy = null
      // Once at once; after that, with the next change or focus.
      if (resentFor === json) return
      resentFor = json
      changedWhileSending = true
    })
    .finally(() => {
      sendingCopy = null
      if (!changedWhileSending) return
      changedWhileSending = false
      shareWindowCopy()
    })
}

/**
 * Keep the store on the active profile and feed it agent-created actions. The
 * agent publishes approved actions over `quickActions:created` whether or not
 * the side card is on screen, so this runs for the life of the app. Safe to call
 * more than once. Returns a function that stops the subscriptions.
 */
export function startQuickActionsSync(): () => void {
  if (stopSync) return stopSync
  const unsubscribeProfile = useAppStore.subscribe((state, previous) => {
    // Bound to a profile: its list is sent then even if it did not change, so the computer has it from this window.
    const bound = state.profileReady && (!previous.profileReady || state.profileId !== previous.profileId)
    if (bound || state.profileId !== previous.profileId) sharedCopy = null
    if (state.profileId !== previous.profileId) useQuickActionsStore.getState().syncProfile()
    else if (state.projects !== previous.projects || (state.profileReady && !previous.profileReady)) useQuickActionsStore.getState().syncProjects()
    if (bound) shareWindowCopy()
  })
  const unsubscribeCopy = useQuickActionsStore.subscribe((state, previous) => {
    if (state.actions !== previous.actions || state.profileId !== previous.profileId) shareWindowCopy()
  })
  // Guarded for stale preloads that predate the bridge.
  const subscribe = typeof window === 'undefined' ? undefined : window.mousse?.quickActions?.onCreated
  const unsubscribeCreated =
    typeof subscribe === 'function'
      ? subscribe((raw: unknown) => useQuickActionsStore.getState().receiveCreated(raw))
      : undefined
  const refresh = () => {
    useQuickActionsStore.getState().syncProjects()
    shareWindowCopy()
  }
  if (typeof window !== 'undefined') window.addEventListener?.('focus', refresh)
  useQuickActionsStore.getState().syncProfile()
  shareWindowCopy()
  const stop = () => {
    if (typeof window !== 'undefined') window.removeEventListener?.('focus', refresh)
    unsubscribeProfile()
    unsubscribeCopy()
    unsubscribeCreated?.()
    stopSync = null
  }
  stopSync = stop
  return stop
}

const NO_ACTIONS: QuickAction[] = []

/** Feedback for the action last run in a profile; null once it has cleared. */
export function useRunFeedback(profileId: string): RunFeedback | null {
  return useQuickActionsStore((state) => state.runs[profileId] ?? null)
}

/** The active profile's quick actions; empty for the instant a profile switch has not loaded yet. */
export function useQuickActions(): { profileId: string; actions: QuickAction[] } {
  const profileId = useAppStore((state) => state.profileId)
  const loadedFor = useQuickActionsStore((state) => state.profileId)
  const actions = useQuickActionsStore((state) => state.actions)
  const projectActions = useQuickActionsStore((state) => state.projectActions)
  const combined = useMemo(
    () => combineQuickActions(actions, Object.fromEntries(Object.entries(projectActions).map(([projectId, snapshot]) => [projectId, snapshot.actions]))),
    [actions, projectActions]
  )
  return { profileId, actions: loadedFor === profileId ? combined : NO_ACTIONS }
}

if (typeof window !== 'undefined' && window.mousse) startQuickActionsSync()
