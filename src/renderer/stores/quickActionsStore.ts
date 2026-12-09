import { useMemo } from 'react'
import { create } from 'zustand'
import {
  builtInQuickActions,
  combineQuickActions,
  readProjectQuickAction,
  readQuickAction,
  type ProjectQuickActionChange,
  type ProjectQuickActionsSnapshot,
  type QuickActionChange,
  type QuickActionsSnapshot
} from '../../shared/quickActions'
import {
  createQuickAction,
  markQuickActionsMoved,
  preProfileQuickActionsWaiting,
  quickActionsMoved,
  readStoredQuickActions,
  sanitizeQuickAction,
  saveQuickActions,
  type QuickAction,
  type QuickActionKind
} from '../lib/quickActions'
import { executeQuickAction } from '../lib/executeQuickAction'
import { migrateLegacyProfilePreferences } from '../lib/profilePreferences'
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
  /** This window's older entries made for a project, kept in its own storage until each is moved to its project. */
  legacy: QuickAction[]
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
   * Read the active profile's actions for every project from the service again (it said they changed, say). Until it
   * has, this window first hands the service the list it kept in its own storage, merged in by id.
   */
  refresh: () => Promise<void>
  /**
   * Edits take the profile they were opened for and do nothing once another profile is
   * active: ids such as the built-in action's are shared between profiles.
   */
  add: (input: QuickActionInput, profileId: string) => Promise<void>
  update: (id: string, input: QuickActionInput, profileId: string, projectId?: string) => Promise<void>
  remove: (id: string, profileId: string, projectId?: string) => Promise<void>
  /** Add an action published by the agent for every project; ignores malformed payloads and ids already present. */
  receiveCreated: (raw: unknown) => void
}

export const useQuickActionsStore = create<QuickActionsState>((set, get) => {
  const requestOf = () => (typeof window === 'undefined' ? undefined : window.mousse?.platformRequest?.request)

  /** Takes the service's list for a profile, if it is still the active one and the list is newer than the one held. */
  const acceptOwn = (profileId: string, snapshot: QuickActionsSnapshot | undefined) => {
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
  const moves = new Map<string, Promise<void>>()
  /**
   * Hands the service this window's own list for a profile, once (see `refresh`): the service merges it in by id, never
   * over an action it keeps or one removed there. The window marks the move done only once the service has merged all
   * of it for that same profile, and lets go of its copy only once that mark is saved; a move that stopped partway is
   * sent again whole on the next read, adding nothing twice. Never throws.
   */
  const moveOwn = (profileId: string, request: Request): Promise<void> => {
    if (quickActionsMoved(profileId)) return Promise.resolve()
    const running = moves.get(profileId)
    if (running) return running
    const moving = (async () => {
      // An installation from before profiles kept the list under one key, which the profile menu copies to the
      // default profile's, perhaps only after this runs: copied here first, so it is never taken for no list. Until
      // that is done (the service could not say which profile is the default, or storage refused the copy), nothing is
      // marked and the move is tried again on the next read.
      if (preProfileQuickActionsWaiting(profileId)) {
        const profile = await Promise.resolve().then(() => window.mousse.profiles.list())
          .then((listed) => listed.profiles.find((entry) => entry.id === profileId))
          .catch(() => undefined)
        if (!profile) return
        if (profile.isDefault) {
          migrateLegacyProfilePreferences(profile, ['quickActions.v1'])
          if (preProfileQuickActionsWaiting(profileId)) return
        }
      }
      const stored = readStoredQuickActions(profileId)
      if (!stored) {
        markQuickActionsMoved(profileId)
        return
      }
      const own = stored.filter((action) => !action.projectId)
      // This window's list began with the built-in actions: one it lacks was removed here.
      const removed = builtInQuickActions('').map((action) => action.id).filter((id) => !own.some((action) => action.id === id))
      try {
        // In parts that each fit well inside a request.
        let answer: QuickActionsSnapshot | undefined
        for (const [index, part] of adoptionParts(own).entries()) {
          answer = await request<QuickActionsSnapshot>('quickActions.change', {
            profileId,
            change: { op: 'adopt', actions: part, ...(index === 0 && removed.length ? { removed } : {}) }
          })
        }
        // The copy goes only once the mark is saved: a window that found the emptied list unmarked (storage full, say)
        // would take it for one that removed the built-in actions. Without the mark the list stays, and is sent again
        // on the next read, adding nothing. From now on this window keeps only its older entries made for a project.
        if (markQuickActionsMoved(profileId)) saveQuickActions(stored.filter((action) => action.projectId), profileId)
        acceptOwn(profileId, answer)
      } catch (error) {
        // A list the service can never take (too large for a request, or a newer Mousse's list there) stays here,
        // unused; anything else is tried again.
        const code = (error as { code?: unknown } | null)?.code
        if (code === 'platform_params_too_large' || code === 'read_only') markQuickActionsMoved(profileId)
      }
    })().finally(() => { moves.delete(profileId) })
    moves.set(profileId, moving)
    return moving
  }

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

  /** Moves this window's own list to the service if it has not yet (see `moveOwn`), then always reads the service's. */
  const loadOwn = async (profileId: string): Promise<void> => {
    const request = requestOf()
    if (!request || !useAppStore.getState().profileReady || useAppStore.getState().profileId !== profileId) return
    await moveOwn(profileId, request)
    await readOwn(profileId, request)
  }

  /** This window's older entries made for a project, from its own storage. */
  const legacyOf = (profileId: string) => (readStoredQuickActions(profileId) ?? []).filter((action) => action.projectId)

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

  /** Drops an older entry once its project has it, from this window's storage (and nothing else kept there). */
  const forgetLegacy = (profileId: string, projectId: string, id: string) => {
    const kept = (entry: QuickAction) => entry.id !== id || entry.projectId !== projectId
    const stored = readStoredQuickActions(profileId)
    if (stored) saveQuickActions(stored.filter(kept), profileId)
    if (get().profileId === profileId) set({ legacy: get().legacy.filter(kept) })
  }

  const lookup = (id: string, projectId: string) => {
    const fromProject = get().projectActions[projectId]?.actions.find((action) => action.id === id)
    return fromProject ?? get().legacy.find((action) => action.projectId === projectId && action.id === id)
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
    legacy: [],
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
      set({ profileId, actions: [], version: -1, legacy: legacyOf(profileId), projectActions: {}, editor: null, draft: null })
      void loadOwn(profileId).catch(() => undefined)
      get().syncProjects()
    },
    refresh: async () => {
      get().syncProfile()
      const profileId = get().profileId
      if (profileId) await loadOwn(profileId)
    },
    syncProjects: () => {
      const { profileId, legacy, projectActions } = get()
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
        const older = legacy.filter((action) => action.projectId === projectId)
        if (!older.length || imports.has(key)) continue
        const importing = (async () => {
          for (const action of older) {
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
      else await changeOwn(profileId, { op: 'save', action })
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
        if (useAppStore.getState().profileId !== profileId) return
        const existing = get().actions.find((action) => action.id === id)
        if (!existing) throw new Error('This action was removed.')
        // Saved as it was: nothing changes, so a built-in action stays built in rather than becoming a changed copy.
        if (existing.label === draft.label && existing.kind === draft.kind && existing.payload === draft.payload) return
        await changeOwn(profileId, { op: 'edit', action: { ...existing, ...draft } })
      }
    },
    remove: async (id, profileId, projectId) => {
      if (projectId) {
        await imports.get(JSON.stringify([profileId, projectId]))
        await changeProject(profileId, projectId, { op: 'remove', id })
        forgetLegacy(profileId, projectId, id)
      } else {
        await changeOwn(profileId, { op: 'remove', id })
      }
    },
    receiveCreated: (raw) => {
      // The service keeps an agent's action itself and says so (`quickActions:updated`); this is for one it handed to
      // the windows instead.
      get().syncProfile()
      const action = sanitizeQuickAction(raw)
      const profileId = get().profileId
      if (!action || action.projectId || !profileId || get().actions.some((entry) => entry.id === action.id)) return
      void changeOwn(profileId, { op: 'save', action }).catch(() => undefined)
    }
  }
})

/** The most JSON a part of a window's handed-over list carries: half a request's limit (512 KiB). */
const ADOPTION_PART_BYTES = 256 * 1024

/** A window's list in parts of at most `ADOPTION_PART_BYTES` of JSON each, in order; an empty list is one empty part. */
export function adoptionParts(actions: readonly QuickAction[]): QuickAction[][] {
  const parts: QuickAction[][] = [[]]
  let bytes = 2
  for (const action of actions) {
    const size = new TextEncoder().encode(JSON.stringify(action)).length + 1
    const last = parts[parts.length - 1]!
    if (last.length && bytes + size > ADOPTION_PART_BYTES) {
      parts.push([action])
      bytes = 2 + size
    } else {
      last.push(action)
      bytes += size
    }
  }
  return parts
}

let stopSync: (() => void) | null = null

/**
 * Keep the store on the active profile and feed it agent-created actions. The
 * agent publishes approved actions over `quickActions:created` whether or not
 * the side card is on screen, so this runs for the life of the app. Safe to call
 * more than once. Returns a function that stops the subscriptions.
 */
export function startQuickActionsSync(): () => void {
  if (stopSync) return stopSync
  const unsubscribeProfile = useAppStore.subscribe((state, previous) => {
    if (state.profileId !== previous.profileId) useQuickActionsStore.getState().syncProfile()
    else if (state.projects !== previous.projects || (state.profileReady && !previous.profileReady)) useQuickActionsStore.getState().syncProjects()
    if (state.profileReady && !previous.profileReady) void useQuickActionsStore.getState().refresh().catch(() => undefined)
  })
  // Guarded for stale preloads that predate the bridge.
  const subscribe = typeof window === 'undefined' ? undefined : window.mousse?.quickActions?.onCreated
  const unsubscribeCreated =
    typeof subscribe === 'function'
      ? subscribe((raw: unknown) => useQuickActionsStore.getState().receiveCreated(raw))
      : undefined
  // Another window, or an agent, changed the profile's actions for every project in the service.
  const onUpdated = typeof window === 'undefined' ? undefined : window.mousse?.quickActions?.onUpdated
  const unsubscribeUpdated =
    typeof onUpdated === 'function'
      ? onUpdated(() => void useQuickActionsStore.getState().refresh().catch(() => undefined))
      : undefined
  const refresh = () => {
    useQuickActionsStore.getState().syncProjects()
    void useQuickActionsStore.getState().refresh().catch(() => undefined)
  }
  if (typeof window !== 'undefined') window.addEventListener?.('focus', refresh)
  useQuickActionsStore.getState().syncProfile()
  const stop = () => {
    if (typeof window !== 'undefined') window.removeEventListener?.('focus', refresh)
    unsubscribeProfile()
    unsubscribeCreated?.()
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
  const legacy = useQuickActionsStore((state) => state.legacy)
  const projectActions = useQuickActionsStore((state) => state.projectActions)
  const combined = useMemo(
    () => combineQuickActions(legacy.length ? [...actions, ...legacy] : actions, Object.fromEntries(Object.entries(projectActions).map(([projectId, snapshot]) => [projectId, snapshot.actions]))),
    [actions, legacy, projectActions]
  )
  return { profileId, actions: loadedFor === profileId ? combined : NO_ACTIONS }
}

if (typeof window !== 'undefined' && window.mousse) startQuickActionsSync()
