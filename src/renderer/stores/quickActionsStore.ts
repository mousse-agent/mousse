import { useMemo } from 'react'
import { create } from 'zustand'
import {
  combineQuickActions,
  readProjectQuickAction,
  readQuickAction,
  type ProjectQuickActionChange,
  type ProjectQuickActionsSnapshot,
  type QuickActionChange,
  type QuickActionsSnapshot
} from '../../shared/quickActions'
import { createQuickAction, type QuickAction, type QuickActionKind } from '../lib/quickActions'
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
  /** The profile's actions for every project, as this computer's service keeps them; empty until read. */
  actions: QuickAction[]
  /** The service's version of `actions`; -1 before the first read. */
  version: number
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
  /** Reset the store when the active profile changes. */
  syncProfile: () => void
  /** Reads the active profile's actions for every project from the service. */
  refresh: () => Promise<void>
  /**
   * Edits take the profile they were opened for and do nothing once another profile is
   * active: ids such as the built-in action's are shared between profiles.
   */
  add: (input: QuickActionInput, profileId: string) => Promise<void>
  update: (id: string, input: QuickActionInput, profileId: string, projectId?: string) => Promise<void>
  remove: (id: string, profileId: string, projectId?: string) => Promise<void>
}

export const useQuickActionsStore = create<QuickActionsState>((set, get) => {
  const requestOf = () => (typeof window === 'undefined' ? undefined : window.mousse?.platformRequest?.request)

  /** Takes the service's list for a profile, if it is still the active one and the list is newer than the one held. */
  const acceptOwn = (profileId: string, snapshot: QuickActionsSnapshot) => {
    if (get().profileId !== profileId || useAppStore.getState().profileId !== profileId || !snapshot ||
        !Number.isSafeInteger(snapshot.version) || !Array.isArray(snapshot.actions) || snapshot.version <= get().version) return
    const actions = snapshot.actions.flatMap((raw) => {
      const action = readQuickAction(raw)
      return action && !action.projectId ? [action] : []
    })
    set({ version: snapshot.version, actions })
  }

  /** A change to the profile's actions for every project, made in the service, unless another profile is active now. */
  const changeOwn = async (profileId: string, change: QuickActionChange) => {
    if (useAppStore.getState().profileId !== profileId) return
    const request = requestOf()
    if (!request) throw new Error('Mousse is not connected to its service.')
    // The profile goes with the change: the service refuses it if this window's connection is on another one now.
    acceptOwn(profileId, await request<QuickActionsSnapshot>('quickActions.change', { profileId, change }))
  }

  type Request = NonNullable<ReturnType<typeof requestOf>>
  /** Reads are numbered: one answered after a newer one is dropped, so a change told meanwhile is never undone. */
  let readsAsked = 0
  let newestRead = 0
  const readOwn = async (profileId: string, request: Request) => {
    const read = ++readsAsked
    const snapshot = await request<QuickActionsSnapshot>('quickActions.get', { profileId })
    if (read < newestRead) return
    newestRead = read
    acceptOwn(profileId, snapshot)
  }

  const loadOwn = async (profileId: string): Promise<void> => {
    const request = requestOf()
    if (!request || !useAppStore.getState().profileReady || useAppStore.getState().profileId !== profileId) return
    await readOwn(profileId, request)
  }

  const reads = new Map<string, Promise<void>>()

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
    version: -1,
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
      set({ profileId, actions: [], version: -1, projectActions: {}, editor: null, draft: null })
      get().syncProjects()
    },
    refresh: async () => {
      get().syncProfile()
      const profileId = get().profileId
      if (profileId) await loadOwn(profileId)
    },
    syncProjects: () => {
      const { profileId, projectActions } = get()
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
      }
    },
    add: async (input, profileId) => {
      const action = createQuickAction(input)
      if (input.projectId) await changeProject(profileId, input.projectId, { op: 'save', action })
      else await changeOwn(profileId, { op: 'save', action })
    },
    update: async (id, input, profileId, projectId) => {
      if (useAppStore.getState().profileId !== profileId) return
      const draft = { label: input.label.trim(), kind: input.kind, payload: input.payload, updatedAt: new Date().toISOString() }
      if (projectId) {
        const existing = get().projectActions[projectId]?.actions.find((action) => action.id === id)
        if (!existing) throw new Error('This action was removed.')
        await changeProject(profileId, projectId, { op: 'edit', action: { ...existing, ...draft } })
      } else {
        const existing = get().actions.find((action) => action.id === id)
        if (!existing) throw new Error('This action was removed.')
        // Saved as it was: nothing changes, so a built-in action stays built in rather than becoming a changed copy.
        if (existing.label === draft.label && existing.kind === draft.kind && existing.payload === draft.payload) return
        await changeOwn(profileId, { op: 'edit', action: { ...existing, ...draft } })
      }
    },
    remove: async (id, profileId, projectId) => {
      if (projectId) {
        await changeProject(profileId, projectId, { op: 'remove', id })
      } else {
        await changeOwn(profileId, { op: 'remove', id })
      }
    }
  }
})

let stopSync: (() => void) | null = null

/** Keeps quick actions current for the active profile, including changes made by agents and other windows. */
export function startQuickActionsSync(): () => void {
  if (stopSync) return stopSync
  const refreshOwn = () => void useQuickActionsStore.getState().refresh().catch(() => undefined)
  const unsubscribeProfile = useAppStore.subscribe((state, previous) => {
    if (state.profileId !== previous.profileId) {
      refreshOwn()
      return
    }
    const becameReady = state.profileReady && !previous.profileReady
    if (state.projects !== previous.projects || becameReady) useQuickActionsStore.getState().syncProjects()
    if (becameReady) refreshOwn()
  })
  // Another window, or an agent, changed the profile's actions for every project in the service.
  const onUpdated = typeof window === 'undefined' ? undefined : window.mousse?.quickActions?.onUpdated
  const unsubscribeUpdated = onUpdated?.(refreshOwn)
  const refresh = () => {
    useQuickActionsStore.getState().syncProjects()
    refreshOwn()
  }
  if (typeof window !== 'undefined') window.addEventListener?.('focus', refresh)
  refreshOwn()
  const stop = () => {
    if (typeof window !== 'undefined') window.removeEventListener?.('focus', refresh)
    unsubscribeProfile()
    unsubscribeUpdated?.()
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
