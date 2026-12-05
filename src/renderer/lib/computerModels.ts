import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import { computerFailureKind, computerFailureKindOfCode, type ComputerFailureKind } from '../../shared/bridge/computerErrors'
import type { ComposerSkill } from '../../shared/composerCommands'
import type { NodeId } from '../../shared/net'
import { isPermissionMode } from '../../shared/permissionMode'
import { normalizeContextSettings } from '../../shared/settings'
import { useAppStore } from '../stores/appStore'
import { followComputerProjects, useComputerProjectsStore } from './computerProjects'
import { useComputersStore } from './computers'
import { profileBound } from './readAfterBinding'
import type { RemoteComposerOptions, RemoteDefaultModel, RemotePermission } from './remoteComputers'

/**
 * Each other computer's models as this window holds them (stage 8 of #2287): what a composer for a chat there offers
 * (`composer.options`). The composer, the side chats and Quick actions read them only here.
 *
 * - `unknown`: nothing asked for it yet.
 * - `loading`: the first read, or a read after one failed, is on its way.
 * - `ready`: its answer (`options`), and `revision`, that computer's model-list revision when the read began (none from
 *   an older Mousse). A read again keeps it on screen until the answer.
 * - `failed`: reading it failed and nothing is held (`failure`, the error's kind).
 *
 * That computer puts its model-list revision in its lists, and the service hands it to windows with that computer's
 * project list state (`ComputerProjectList.models`). It is read again when that revision moves away from the one held,
 * and when the computer comes online; never on a timer. A composer opening, the window coming back into focus while
 * one shows it, and a send there refused because its rules changed also read it: its skills and this device's
 * permission limit there have no change signal yet, and an older computer sends no revision.
 */
export type ComputerModels =
  | { kind: 'unknown' }
  | { kind: 'loading' }
  | { kind: 'ready'; options: RemoteComposerOptions; revision?: string }
  | { kind: 'failed'; failure: ComputerModelsFailure }

/** Why a computer's models could not be read: a kind of `computerErrors`, or `error` for anything else. */
export type ComputerModelsFailure = ComputerFailureKind | 'error'

export type ComputerModelsEvent =
  | { type: 'read' }
  | { type: 'answered'; options: RemoteComposerOptions; revision?: string }
  | { type: 'failed'; failure: ComputerModelsFailure }

const UNKNOWN: ComputerModels = { kind: 'unknown' }

/**
 * The one rule from a computer's models and what happened to them to what it shows next. A read keeps a held list
 * on screen; a failed read again keeps it too, except a refusal (that computer no longer lets this device in).
 */
export function nextComputerModels(state: ComputerModels, event: ComputerModelsEvent): ComputerModels {
  switch (event.type) {
    case 'read':
      return state.kind === 'ready' ? state : { kind: 'loading' }
    case 'answered':
      return { kind: 'ready', options: event.options, ...(event.revision ? { revision: event.revision } : {}) }
    case 'failed':
      return state.kind === 'ready' && event.failure !== 'denied' ? state : { kind: 'failed', failure: event.failure }
  }
}

/**
 * Whether a computer's models are read again after its model-list revision (`pushed`) or its status changed. One
 * nobody asked for stays unknown; a read on its way checks the revision again when it ends.
 */
export function readsAgain(state: ComputerModels, cause: { revision: string | undefined } | 'online'): boolean {
  if (state.kind === 'unknown' || state.kind === 'loading') return false
  if (cause === 'online') return true
  if (!cause.revision) return false
  return state.kind === 'failed' || state.revision !== cause.revision
}

export interface ComputerModelsState {
  /** Each computer's models, by node. */
  byNode: Readonly<Record<string, ComputerModels>>
  /**
   * The skills last read for a thread there, or for a new chat in one of its projects (`skillsKey`), with that project's
   * own. Null when that computer answered without them: it could not list them.
   */
  threadSkills: Readonly<Record<string, ComposerSkill[] | null>>
}

const EMPTY: ComputerModelsState = { byNode: {}, threadSkills: {} }

export const useComputerModelsStore = create<ComputerModelsState>(() => EMPTY)

/** What a composer there reads its skills for: one of its threads, or a new chat in one of its projects (ids there). */
export interface ComputerChatScope {
  threadId?: string
  projectId?: string
}

/** The key of a scope's skills; none for a new chat in no project, whose skills are the computer's own. */
function skillsKey(node: string, scope: ComputerChatScope | undefined): string | undefined {
  if (scope?.threadId) return `${node}\u0000${scope.threadId}`
  if (scope?.projectId) return `${node}\u0000project:${scope.projectId}`
  return undefined
}

function dispatch(node: string, event: ComputerModelsEvent): void {
  const state = useComputerModelsStore.getState()
  const next = nextComputerModels(state.byNode[node] ?? UNKNOWN, event)
  if (next !== state.byNode[node]) useComputerModelsStore.setState({ byNode: { ...state.byNode, [node]: next } })
}

/** That computer's model-list revision as the service last said; none from an older computer. */
function pushedRevision(node: string): string | undefined {
  return useComputerProjectsStore.getState().lists[node]?.models
}

const SKILL_SCOPES = new Set<unknown>(['global', 'project', 'generated'])

/** The skills another computer listed, each with an id and a name; what it says of their origin when it says it. */
function remoteSkills(value: unknown): ComposerSkill[] | undefined {
  if (!Array.isArray(value)) return undefined
  const skills: ComposerSkill[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue
    const { id, name, description, scope, source, managed } = entry as Record<string, unknown>
    if (typeof id !== 'string' || !id || typeof name !== 'string' || !name) continue
    skills.push({
      id,
      name,
      description: typeof description === 'string' ? description : '',
      ...(SKILL_SCOPES.has(scope) ? { scope: scope as ComposerSkill['scope'] } : {}),
      ...(typeof source === 'string' && source ? { source: source as ComposerSkill['source'] } : {}),
      ...(managed === true ? { managed: true } : {})
    })
  }
  return skills
}

/** A computer's answer to `composer.options`, checked: anything it left out or got wrong is left out. */
function optionsOf(value: Partial<Record<keyof RemoteComposerOptions, unknown>> | undefined): RemoteComposerOptions {
  const permission = value?.permission as Partial<RemotePermission> | undefined
  const context = value?.context
  const skills = remoteSkills(value?.skills)
  return {
    providers: Array.isArray(value?.providers) ? value.providers : [],
    defaultModel: (value?.defaultModel as RemoteDefaultModel | null | undefined) ?? null,
    ...(permission && isPermissionMode(permission.defaultMode)
      ? { permission: { defaultMode: permission.defaultMode, ...(isPermissionMode(permission.limit) ? { limit: permission.limit } : {}) } }
      : {}),
    ...(skills ? { skills } : {}),
    ...(context && typeof context === 'object' ? { context: normalizeContextSettings(context) } : {})
  }
}

function failureOf(error: unknown): ComputerModelsFailure {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  return computerFailureKind(error) ?? (typeof code === 'string' ? computerFailureKindOfCode(code) : undefined) ?? 'error'
}

/**
 * What `node` offers a composer there, as this window holds it: for one of its threads or a new chat in one of its
 * projects (`scope`, ids there) with the skills last read for it, else a new chat's. Undefined until it has answered.
 */
export function computerComposerOptions(node: string, scope?: ComputerChatScope): RemoteComposerOptions | undefined {
  const { byNode, threadSkills } = useComputerModelsStore.getState()
  const key = skillsKey(node, scope)
  return withScopeSkills(byNode[node], key ? threadSkills[key] : undefined)
}

/**
 * A computer's options with the skills read for a scope: those it listed, none when it could not list them (`null`),
 * and the computer's own until the scope's are read.
 */
function withScopeSkills(state: ComputerModels | undefined, skills: ComposerSkill[] | null | undefined): RemoteComposerOptions | undefined {
  if (state?.kind !== 'ready') return undefined
  if (skills === undefined) return state.options
  if (skills) return { ...state.options, skills }
  const { skills: _computers, ...rest } = state.options
  return rest
}

/** The read on its way per profile, computer and scope: a second caller shares it. */
const reads = new Map<string, Promise<RemoteComposerOptions>>()

/**
 * Asks `node` what its composer offers now, and keeps the answer. For one of its threads (`scope.threadId`) or a new
 * chat in one of its projects (`scope.projectId`), by their ids there, the skills are that project's too; the rest is
 * the same for every chat there. An answer without skills means that computer could not list them. When the
 * computer's model-list revision moved while the read was on its way, it is read again.
 */
export function readComputerModels(node: NodeId, scope?: ComputerChatScope): Promise<RemoteComposerOptions> {
  const profile = useAppStore.getState().profileId
  const scoped = skillsKey(node, scope)
  const key = `${profile}\u0000${scoped ?? node}`
  const pending = reads.get(key)
  if (pending) return pending
  const revision = pushedRevision(node)
  const asked = scope?.threadId ? { threadId: scope.threadId } : scope?.projectId ? { projectId: scope.projectId } : {}
  dispatch(node, { type: 'read' })
  const read = (async () => {
    let value: Partial<Record<keyof RemoteComposerOptions, unknown>> | undefined
    try {
      value = await window.mousse.platformRequest.request<typeof value>('bridge.hub.composerOptions', { target: node, ...asked })
    } catch (error) {
      if (useAppStore.getState().profileId === profile) dispatch(node, { type: 'failed', failure: failureOf(error) })
      throw error
    }
    const options = optionsOf(value)
    if (useAppStore.getState().profileId !== profile) return options
    if (scoped) {
      // A thread's or a project's skills are its own; a new chat there in no project keeps the computer's last read.
      const held = useComputerModelsStore.getState().byNode[node]
      const { skills, ...rest } = options
      const kept = held?.kind === 'ready' ? held.options.skills : undefined
      dispatch(node, { type: 'answered', options: { ...rest, ...(kept ? { skills: kept } : {}) }, revision })
      useComputerModelsStore.setState({ threadSkills: { ...useComputerModelsStore.getState().threadSkills, [scoped]: skills ?? null } })
    } else dispatch(node, { type: 'answered', options, revision })
    return computerComposerOptions(node, scope) ?? options
  })().finally(() => {
    reads.delete(key)
    // The revision moved while the read was on its way: what came back may be older than it.
    if (useAppStore.getState().profileId !== profile) return
    const now = pushedRevision(node)
    const state = useComputerModelsStore.getState().byNode[node] ?? UNKNOWN
    if (now !== revision && readsAgain(state, { revision: now })) void readComputerModels(node).catch(() => undefined)
  })
  reads.set(key, read)
  return read
}

/** Reads a computer's models once, so picking it shows them at once; one already asked for is left as it is. */
export function prefetchComputerModels(node: NodeId): void {
  followComputerModels()
  if ((useComputerModelsStore.getState().byNode[node] ?? UNKNOWN).kind === 'unknown') void readComputerModels(node).catch(() => undefined)
}

let following = false

/**
 * Follows what moves the models for the window's lifetime: each computer's model-list revision (with its project list
 * state, `followComputerProjects`), each computer coming online, and a profile switch. Safe to call more than once.
 */
export function followComputerModels(): void {
  if (following || typeof window === 'undefined') return
  following = true
  followComputerProjects()
  useComputerProjectsStore.subscribe((state, previous) => {
    if (state.lists === previous.lists || !profileBound()) return
    const { byNode } = useComputerModelsStore.getState()
    for (const [node, list] of Object.entries(state.lists))
      if (list.models !== previous.lists[node]?.models && readsAgain(byNode[node] ?? UNKNOWN, { revision: list.models }))
        void readComputerModels(node as NodeId).catch(() => undefined)
  })
  useComputersStore.subscribe((state, previous) => {
    if (state.statuses === previous.statuses || !profileBound()) return
    const { byNode } = useComputerModelsStore.getState()
    for (const [node, status] of Object.entries(state.statuses))
      if (status.kind === 'online' && previous.statuses[node]?.kind !== 'online' && readsAgain(byNode[node] ?? UNKNOWN, 'online'))
        void readComputerModels(node as NodeId).catch(() => undefined)
  })
  useAppStore.subscribe((state, previous) => {
    if (state.profileId !== previous.profileId) useComputerModelsStore.setState(EMPTY)
  })
}

/** Forgets what the window holds and stops nothing: for tests that start over. */
export function resetComputerModelsForTest(): void {
  useComputerModelsStore.setState(EMPTY)
  reads.clear()
}

/**
 * The models another computer offers a chat that runs there (a new one, or a thread of it), from the one store. With
 * `scope` (one of its threads, or the project a new chat there is drafted in, by their ids there) the skills are that
 * project's too. Opening reads them, and so does the window coming back into focus; until that computer has answered
 * once, `loaded` is false. Once loaded, no `skills` means that computer could not list them.
 */
export function useComputerComposerOptions(node: NodeId | undefined, scope?: ComputerChatScope): RemoteComposerOptions & { loaded: boolean; models: ComputerModels['kind'] } {
  const threadId = scope?.threadId
  const projectId = scope?.projectId
  useEffect(() => {
    followComputerModels()
    if (!node) return
    const read = () => void readComputerModels(node, { threadId, projectId }).catch(() => undefined)
    read()
    // What that computer lets this device do can change while the chat is open, with no signal: coming back asks again.
    window.addEventListener('focus', read)
    return () => window.removeEventListener('focus', read)
  }, [node, threadId, projectId])
  const state = useComputerModelsStore((store) => (node ? store.byNode[node] : undefined))
  const key = node ? skillsKey(node, { threadId, projectId }) : undefined
  const skills = useComputerModelsStore((store) => (key ? store.threadSkills[key] : undefined))
  return useMemo(() => {
    const options = withScopeSkills(state, skills)
    const models = state?.kind ?? 'unknown'
    return node && options ? { ...options, loaded: true, models } : { providers: [], defaultModel: null, loaded: false, models }
  }, [node, state, skills])
}
