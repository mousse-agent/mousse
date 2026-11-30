import { isComputerErrorCode } from '../../shared/bridge/computerErrors'
import { describePermissionMode, isPermissionMode, isStricter, narrowPermissionMode, type PermissionMode } from '../../shared/permissionMode'
import { isNetErrorCode, NET_ERRORS, type NodeId } from '../../shared/net'
import { normalizeContextSettings, type ContextSettings, type LlmProviderOption } from '../../shared/settings'
import type { ComposerSkill } from '../../shared/composerCommands'
import type { Project } from '../../shared/types'
import type { ChatReference } from '../../shared/chatReferences'
import { parseQualifiedId } from '../../shared/threadRef'
import { useAppStore } from '../stores/appStore'
import { localProjectIdOf, workspaceOnOtherComputer, workspaceOnThisComputer, type ComposerWorkspace } from './newThread'

const request = <T>(method: Parameters<typeof window.mousse.platformRequest.request>[0], params: unknown) =>
  window.mousse.platformRequest.request<T>(method, params)

/** What the target answered to a request to open a folder as a project. */
export type OpenRemoteProjectResult = { ok: true; project: Project } | { ok: false; error: string }

/**
 * Asks another computer to register a folder on it as a project. That computer checks the path
 * and answers `{ ok: false, error }` when it refuses; a connection failure throws.
 */
export async function openRemoteProject(node: NodeId, path: string): Promise<OpenRemoteProjectResult> {
  const value = await request<Partial<OpenRemoteProjectResult> | undefined>('bridge.hub.openProject', { target: node, path })
  if (value && value.ok === true && (value as { project?: Project }).project) return value as OpenRemoteProjectResult
  return { ok: false, error: (value as { error?: string } | undefined)?.error || 'That computer did not open the folder.' }
}

/** Plain words for a failed request to another computer. */
/** Plain words for a refusal from another computer about its folders or GitHub: its own reason when it gave one. */
export function remoteReason(error: unknown, deviceName: string): string {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown }
  if ((code === 'forbidden' || code === 'project_refused' || code === 'not_found') && typeof message === 'string' && message) return message
  return remoteErrorMessage(error, deviceName)
}

export function remoteErrorMessage(error: unknown, deviceName: string): string {
  const code = (error as { code?: unknown } | null)?.code
  const message = (error as { message?: unknown } | null)?.message
  // The router words its own errors for a person ("<computer> is offline."); they are shown as they are.
  if (isComputerErrorCode(code) && typeof message === 'string' && message) return message
  if (code === 'peer_offline' || code === 'route_unreachable' || code === 'outcome_uncertain') return `${deviceName} is not connected`
  if (code === 'forbidden') return `${deviceName} does not let this computer do that`
  // A refusal the other computer worded comes with its own words; a bare code comes with its fixed message,
  // which is written for logs ("The request is malformed."), not for a person.
  if (isNetErrorCode(code) && message === NET_ERRORS[code].message) {
    if (NET_ERRORS[code].category === 'invalid' || NET_ERRORS[code].category === 'unsupported')
      return `${deviceName} could not do that. Updating Mousse on both computers may fix it.`
    if (NET_ERRORS[code].retryable) return `${deviceName} could not do that right now. Try again in a moment.`
  }
  return typeof message === 'string' && message ? message : `Could not reach ${deviceName}`
}

/**
 * The draft after picking where the chat runs. Going to another computer carries the project over
 * only when that computer lists a project for the same Git repository (`sameAs` on its row, which
 * this computer worked out from root commits and remotes); going back restores the project the
 * draft had here, or this computer's project for the same repository as the one picked there. With
 * none, the chat starts without a project; it does not stop the pick.
 */
export function workspaceOnDevice(
  workspace: ComposerWorkspace,
  projects: readonly Pick<Project, 'id' | 'node' | 'sameAs'>[],
  node: NodeId | undefined
): ComposerWorkspace {
  // The project here the draft stands for, as `draftLocalProject` reads it: a project picked on another computer
  // stands for this computer's project of the same repository.
  const there = workspace.node && workspace.projectId ? projects.find((project) => project.id === workspace.projectId) : undefined
  const source = there?.sameAs ?? localProjectIdOf(workspace)
  const from = workspace.node && source ? { ...workspace, localProjectId: source } : workspace
  if (!node) return workspaceOnThisComputer(from, projects.filter((project) => !project.node))
  const matched = source ? projects.find((project) => project.node === node && project.sameAs === source)?.id : undefined
  return workspaceOnOtherComputer(from, node, matched)
}

/** The model a computer would use for a new chat, in the shape `threads.setModel` takes. */
export interface RemoteDefaultModel {
  instanceId?: string
  llmProvider?: string
  /** The model as its agent lists it; the reasoning level is `effort`. */
  model: string
  effort?: string
  name?: string
}

/** What a turn written from this computer runs in on the other one: its default mode, and the most it lets this device have. */
export interface RemotePermission {
  defaultMode: PermissionMode
  limit?: PermissionMode
}

/**
 * What another computer's composer offers: its models, the one it would pick by default, its permission rules for this
 * device, its skills and where its threads compact.
 */
export interface RemoteComposerOptions {
  providers: LlmProviderOption[]
  defaultModel: RemoteDefaultModel | null
  /** Absent from a computer that predates it; the window then shows the strictest mode, never a looser one than will run. */
  permission?: RemotePermission
  /**
   * The skills a turn there would load: for one of its threads, with that thread's project's own. They are that
   * computer's, never this one's: a skill it does not have would be left out of the turn without a word.
   */
  skills?: ComposerSkill[]
  /** Its Compact context setting; absent from a computer that predates it, which then shows no compaction point. */
  context?: ContextSettings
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

/**
 * The permission mode a thread of another computer will run its next turn in, and the most this device may pick
 * there. A thread with a mode of its own has it; one without follows that computer's default, not this one's. The
 * device limit caps both. While that computer's rules are not known the mode is the strictest, since showing a looser
 * one than will run would misreport what the agent may do.
 */
export function remotePermissionView(input: { threadMode?: PermissionMode; permission?: RemotePermission }): { mode: PermissionMode; limit?: PermissionMode } {
  const { permission } = input
  const base = input.threadMode ?? permission?.defaultMode ?? 'ask'
  const limit = permission?.limit
  return { mode: limit ? narrowPermissionMode(base, limit) : base, ...(limit ? { limit } : {}) }
}

/**
 * The highest mode the picker offers: the stricter of a subagent's lineage ceiling and the device limit, with the
 * words that say which one holds it down.
 */
export function remotePermissionCeiling(lineage: PermissionMode | undefined, limit: PermissionMode | undefined, computer: string): { ceiling?: PermissionMode; reason?: string } {
  if (limit === undefined) return lineage === undefined ? {} : { ceiling: lineage }
  if (lineage !== undefined && isStricter(lineage, limit)) return { ceiling: lineage }
  return { ceiling: limit, reason: `${computer} lets this device use ${describePermissionMode(limit)} at most. Raise the limit for this device on ${computer}, in Settings, Devices.` }
}

/** The last answer of each computer, per profile, so picking it again shows its models at once. */
const composerOptionsCache = new Map<string, Omit<RemoteComposerOptions, 'skills'>>()
/** The skills each computer last listed, per profile: for a new chat there, and for each of its threads read. */
const composerSkillsCache = new Map<string, ComposerSkill[]>()
/** The read in flight per computer, thread and profile: a second caller shares it instead of racing it. */
const composerOptionsReads = new Map<string, Promise<RemoteComposerOptions>>()
const composerOptionsKey = (node: NodeId, threadId?: string) => `${useAppStore.getState().profileId}\u0000${node}\u0000${threadId ?? ''}`

/**
 * What `node` last answered to `readRemoteComposerOptions` for this profile, while this window is open. For one of its
 * threads (`threadId`, its id there), the skills last read for that thread, else a new chat's there until it is read.
 */
export function cachedRemoteComposerOptions(node: NodeId, threadId?: string): RemoteComposerOptions | undefined {
  const options = composerOptionsCache.get(composerOptionsKey(node))
  if (!options) return undefined
  const skills = (threadId ? composerSkillsCache.get(composerOptionsKey(node, threadId)) : undefined) ?? composerSkillsCache.get(composerOptionsKey(node))
  return skills ? { ...options, skills } : options
}

/** Composers showing a computer's options hear when they are read again (`refreshRemoteComposerOptions`). */
const composerOptionsListeners = new Set<(node: NodeId, options: RemoteComposerOptions) => void>()

/** Calls `listener` with a computer's options each time they are read again on purpose; returns the unsubscribe. */
export function onRemoteComposerOptionsRead(listener: (node: NodeId, options: RemoteComposerOptions) => void): () => void {
  composerOptionsListeners.add(listener)
  return () => { composerOptionsListeners.delete(listener) }
}

/**
 * Reads a computer's composer options again now (its default permission mode and this device's limit, among others)
 * and hands them to every composer showing them: after a send there was refused because they changed.
 */
export async function refreshRemoteComposerOptions(node: NodeId): Promise<void> {
  const options = await readRemoteComposerOptions(node)
  for (const listener of composerOptionsListeners) listener(node, options)
}

/**
 * Asks `node` what its composer offers. With `threadId` (one of its threads, by its id there) the skills are that
 * thread's, its project's included; the rest is the same for every chat there.
 */
export function readRemoteComposerOptions(node: NodeId, threadId?: string): Promise<RemoteComposerOptions> {
  const key = composerOptionsKey(node, threadId)
  const pending = composerOptionsReads.get(key)
  if (pending) return pending
  const read = (async () => {
    const value = await request<Partial<Record<keyof RemoteComposerOptions, unknown>> | undefined>('bridge.hub.composerOptions', { target: node, ...(threadId ? { threadId } : {}) })
    const permission = value?.permission as Partial<RemotePermission> | undefined
    const context = value?.context
    composerOptionsCache.set(composerOptionsKey(node), {
      providers: Array.isArray(value?.providers) ? value.providers : [],
      defaultModel: (value?.defaultModel as RemoteDefaultModel | null | undefined) ?? null,
      ...(permission && isPermissionMode(permission.defaultMode)
        ? { permission: { defaultMode: permission.defaultMode, ...(isPermissionMode(permission.limit) ? { limit: permission.limit } : {}) } }
        : {}),
      ...(context && typeof context === 'object' ? { context: normalizeContextSettings(context) } : {})
    })
    const skills = remoteSkills(value?.skills)
    if (skills) composerSkillsCache.set(key, skills)
    else composerSkillsCache.delete(key)
    return cachedRemoteComposerOptions(node, threadId)!
  })().finally(() => composerOptionsReads.delete(key))
  composerOptionsReads.set(key, read)
  return read
}

/**
 * Why a file, folder or project reference can't go to a chat that runs on `node` (another computer; none for this one):
 * it was taken from a different computer (the thread or project it came from says which), and its path means nothing
 * to the agent there. Null for one of that computer's own, and for every other kind of reference. `nameOf` names a
 * computer.
 */
export function referenceRefusal(reference: Pick<ChatReference, 'kind' | 'threadId' | 'projectId'>, node: NodeId | undefined, nameOf: (node: NodeId) => string): string | null {
  if (reference.kind !== 'file' && reference.kind !== 'folder' && reference.kind !== 'project') return null
  const on = parseQualifiedId(reference.threadId ?? reference.projectId)?.node as NodeId | undefined
  if (on === node) return null
  const where = (computer: NodeId | undefined) => (computer ? nameOf(computer) : 'this computer')
  return `That ${reference.kind} is on ${where(on)}; ${where(node)} can't open it.`
}
