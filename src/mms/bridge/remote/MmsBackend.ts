import { readStarter, type Starter } from '../../../shared/accessByPerson'
import { PastedKeyError, checkPastedKey, keepPastedKey } from '../../secrets/keepPasted'
import { checkoutLinkWithinPermission, readCheckoutLink } from '../../../shared/projectCheckoutLink'
import { realpathSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { turnRunOf } from './turnRun'
import { isLocalOnlyThread } from '../../../shared/threadLineage'
import { otherComputersSee } from '../../data/localOnlyThreads'
import { dirname, isAbsolute, resolve } from 'node:path'
import { currentFolderEnvironment, type FolderRuleEnvironment } from '../../files/sensitiveFolders'
import { isNetworkOrDevicePath, remoteFolderProblem } from './remoteFolders'
import { matchProjectWithEvidence, possibleProjects, type ProjectIdentity } from './projectMatch'
import { repositoryIdentitiesFor } from './repositoryIdentity'
import { withoutStandingRules } from '../../orchestrator/UserQuestionService'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { dispatchMethod, prepareNewThreadCheckout } from '../../protocol/handlers'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { NetError, type NodeId } from '../../../shared/net'
import { REMOTE_MESSAGE_IMAGES_MAX_CHARS } from './RemoteApi'
import { isPermissionMode, isStricter, narrowPermissionMode, normalizePermissionMode, type PermissionMode } from '../../../shared/permissionMode'
import type { ModelOverride } from '../../../shared/providerInstances'
import { lastUsedChatModel } from '../../../shared/settings'
import { deviceModeRefusal } from '../../scheduled/deviceLimit'
import { keepImagesWithin, messagesBefore, newestPage, type EarlierMessages } from '../../protocol/transcriptPaging'
import { cursorAt } from '../../../shared/pageCursor'
import { isOpenActivityRow } from '../../run/restartNote'
import { listVisibleQueue, personSteerRefusal, QueueConflictError } from '../../queue/ThreadMessageQueue'
import type { MessagePageResult } from '../../data/ThreadDataStore'
import {
  PHONE_MESSAGES_PAGE_BYTES,
  PHONE_SNAPSHOT_MESSAGE_BYTES,
  PHONE_SNAPSHOT_MESSAGES_MAX,
  ROUTED_SNAPSHOT_MESSAGE_BYTES,
  ROUTED_SNAPSHOT_MESSAGES_MAX
} from '../../../shared/bridge/routed'
import type { RemoteBackendPort, RemoteChatExtras } from './RemoteApi'
import { mmsJson } from './jsonOutput'
import { SecretRequestError } from '../../secrets/SecretRequests'
import { BRIDGE_REMOTE_METHODS, type BridgeOrdinaryMethod } from './capabilities'
import { validateRemoteParams } from './dto'
import { COMPOSER_COMMANDS } from '../../../shared/composerCommands'
import { withHiddenBots } from './botReach'
import { withLegacySettledAtIn } from './legacySettledAt'
import { resolveThreadProjectPath } from '../../data/resolveActiveProjectPath'
import type { ChatMessage, OrchestratorSendRequest, QueuedMessage, SubagentWorkspaceBinding, Thread, ThreadStartedFrom } from '../../../shared/types'
import { defaultIntegrationActor } from '../../../shared/integrations/actor'
import { resolveEffectiveSkills } from '../../integrations/catalog/EffectiveIntegrationResolver'
import { profileUsageLimits } from './deviceUsageLimits'

/** Chat modes a remote composer offers, as in the desktop composer's mode menu. */
const REMOTE_CHAT_MODES = ['agent', 'build'] as const

/** A queued message without its image data, which can be megabytes. */
function queueRow(item: QueuedMessage): Record<string, unknown> {
  return {
    id: item.id,
    content: item.content,
    ...(item.mode !== undefined ? { mode: item.mode } : {}),
    images: (item.images ?? []).map((image) => ({ name: image.name, mimeType: image.mimeType })),
    enqueuedAt: item.enqueuedAt,
    order: item.order,
    intent: item.intent,
    state: item.state,
    // As the queue's snapshot and updates have it: a device reads the list after its own change to the queue.
    ...(item.heldAfterStop ? { heldAfterStop: true } : {}),
    ...(item.source ? { source: item.source } : {}),
    ...(item.origin ? { origin: item.origin } : {})
  }
}

type RemoteImage = { name: string; mimeType: string; data?: string }

/**
 * A queued item as a remote reader sees it: images keep their name and type but not their data,
 * which can be megabytes each.
 */
export function withoutImageData<T extends { images?: unknown }>(item: T): T {
  if (!Array.isArray(item?.images)) return item
  return {
    ...item,
    images: (item.images as RemoteImage[]).map((image) => ({
      name: image.name,
      mimeType: image.mimeType
    }))
  }
}

/**
 * Messages as a remote reader sees them: the newest images keep their data until
 * `REMOTE_MESSAGE_IMAGES_MAX_CHARS` is used up, and every older image keeps only its name and
 * type, so a remote snapshot or event stays small however many images the thread holds.
 */
export function withImageBudget<T extends { images?: unknown }>(items: readonly T[]): T[] {
  let remaining = REMOTE_MESSAGE_IMAGES_MAX_CHARS
  const trimmed = items.slice()
  for (let index = trimmed.length - 1; index >= 0; index -= 1) {
    const kept = keepImagesWithin(trimmed[index] as { images?: RemoteImage[] }, remaining)
    trimmed[index] = kept.message as T
    remaining = kept.remaining
  }
  return trimmed
}

/** Trims image data from a thread event's payload before it is shown to a remote reader. */
export function remoteThreadEventData(data: unknown): unknown {
  const body = data as {
    message?: { images?: unknown }
    messages?: Array<{ images?: unknown }>
    items?: Array<{ images?: unknown }>
  }
  if (!body || typeof body !== 'object') return data
  return {
    ...body,
    ...(body.message ? { message: withImageBudget([body.message])[0] } : {}),
    ...(Array.isArray(body.messages) ? { messages: withImageBudget(body.messages) } : {}),
    ...(Array.isArray(body.items) ? { items: body.items.map(withoutImageData) } : {})
  }
}

/** Newest pages read ahead by `warm` and not yet taken by a snapshot; each is at most 16 MiB. */
const WARM_PAGES_MAX = 4
/**
 * How long a page read ahead may wait for its snapshot. The snapshot follows the read at once; a page left over (an open
 * that was refused) is not used later, when another process may have written the thread meanwhile.
 */
const WARM_PAGE_MAX_AGE_MS = 2000

/** Projects looked at for one match; a profile with more is matched against the first ones. */
const MATCH_PROJECT_LIMIT = 256
/** Folders read at once for a match. */
const MATCH_CONCURRENCY = 4
/** At most this many candidates are named when no single project matches. */
const MATCH_CANDIDATES_SHOWN = 10
/**
 * The longest `composer.options` waits for its skills. Its permission rules and models decide what a first message
 * there runs on; a skill lookup that stalls must not hold them up, so past this the answer goes without skills, which
 * a window shows as not read (not as none), and the next read asks again.
 */
export const COMPOSER_SKILLS_WAIT_MS = 3000


/**
 * The messages a snapshot holds: for another computer of the user (`newestOnly`) the newest 200 at most, within 16 MiB;
 * for a phone, or a stream any device may read, the newest 40 at most, within 256 KiB.
 */
function snapshotLimits(options: { newestOnly?: boolean }): { maxBytes: number; limit: number } {
  return options.newestOnly
    ? { maxBytes: ROUTED_SNAPSHOT_MESSAGE_BYTES, limit: ROUTED_SNAPSHOT_MESSAGES_MAX }
    : { maxBytes: PHONE_SNAPSHOT_MESSAGE_BYTES, limit: PHONE_SNAPSHOT_MESSAGES_MAX }
}

/**
 * The newest messages of a loaded transcript, at most `limit` within `maxBytes`, as a remote reader sees them
 * (`withImageBudget`), and where the older ones begin. Only the newest `limit` are budgeted and measured; of the older
 * ones only the ids are compared, for the cursor. The same result as budgeting the whole transcript first: the image
 * budget runs from the newest message back.
 */
export function newestForSnapshot(
  messages: readonly ChatMessage[],
  limits: { maxBytes: number; limit: number }
): { messages: ChatMessage[]; earlier?: EarlierMessages } {
  const tail = messages.length > limits.limit ? messages.slice(messages.length - limits.limit) : messages
  const kept = newestPage(withImageBudget(tail), limits.limit, limits.maxBytes).messages
  const left = messages.length - kept.length
  return left > 0 ? { messages: kept, earlier: { before: cursorAt(messages, left), count: left } } : { messages: kept }
}

function failure(error: unknown): { ok: false; error: string } {
  return { ok: false, error: error instanceof Error ? error.message : String(error) }
}

/** Adapts the actual profile services, never a client-supplied ingress/profile/path. */
/** The workspace binding of a read-only subagent another computer's agent started here, in the project's own folder. */
function readOnlyBinding(services: MmsProfileServices, projectId: string | undefined): SubagentWorkspaceBinding {
  const path = projectId ? services.projects.getProject(projectId)?.path : undefined
  return { policy: 'shared', access: 'read-only', ...(path ? { sharedPath: path } : {}) }
}

export class MmsRemoteBackend implements RemoteBackendPort {
  /** The newest page of a thread `warm` read from its database, by thread and byte budget, for the next snapshot. */
  private readonly pages = new Map<string, { page: MessagePageResult; saves: number; readAt: number }>()
  constructor(
    private readonly services: MmsProfileServices,
    private readonly revision: () => number = () => 0,
    /** Where this computer keeps credentials and settings (the user's home, the platform, tool folders). */
    private readonly folderRules: () => FolderRuleEnvironment = currentFolderEnvironment,
    /** The highest permission mode this computer lets a device run a turn in (`net_node_policy`); absent for a build without limits. */
    private readonly deviceLimit?: (node: NodeId) => PermissionMode,
    /**
     * Whether this computer gives the device Full control (`accessPresetOf(policy) === 'full'`): it already has shell
     * access as the owner here, so the hidden, credential, home and Mousse-data folder rules don't hold it back. The
     * network and device path refusal stays for every device. Absent: no device has it.
     */
    private readonly fullControl?: (node: NodeId) => boolean
  ) {}
  /**
   * The thread a caller on another device may reach: one of this profile's, and never a private one
   * (`Thread.localOnly`) or a personal bot's (`Thread.botOwned`), which answer as if they did not exist.
   * Every call that names a thread checks here.
   */
  private remoteThread(threadId: string): Thread | undefined {
    const inventory = this.services.threads.listAllThreads()
    const thread = inventory.find((candidate) => candidate.id === threadId)
    // The one check (`otherComputersSee`): it also finds a private root in the trash, and fails closed.
    return thread && !thread.botOwned && !isLocalOnlyThread(thread, inventory) && otherComputersSee(this.services.threads)(threadId, thread) ? thread : undefined
  }
  async execute(method: BridgeOrdinaryMethod, params: Record<string, unknown>, caller?: { node: NodeId }): Promise<unknown> {
    const result = await this.executeFor(method, params, caller)
    // A thread a bot started names that bot only to a device that reaches it ("Started by a bot" otherwise).
    // The phone app reads a thread's archive time only as `settledAt` (`withLegacySettledAt`).
    const reach = this.services.botReach
    // A mutation's result can be replayed from the ledger after a bot's Reach changes.
    const omitAnsweredAs = !reach || !caller || BRIDGE_REMOTE_METHODS[method].mutating
    const shown = withLegacySettledAtIn(withHiddenBots(result, reach?.hiddenFor(caller?.node), omitAnsweredAs))
    return method === 'storage.usage' ? this.withoutBotThreadNames(shown) : shown
  }
  /**
   * Disk usage as another device sees it: a personal bot's threads are its chat, never listed to a device, and are
   * named after the bot and its work, so their space is counted without a thread (as a private thread's is).
   */
  private withoutBotThreadNames(usage: unknown): unknown {
    const value = usage as { entries?: Array<{ threadId?: string }>; names?: { threads?: Record<string, string> } } | null
    if (!value || !Array.isArray(value.entries)) return usage
    const bots = new Set(this.services.threads.listAllThreads().filter((thread) => thread.botOwned).map((thread) => thread.id))
    if (!bots.size) return usage
    return {
      ...value,
      entries: value.entries.map((entry) => {
        if (!entry.threadId || !bots.has(entry.threadId)) return entry
        const { threadId: _bot, ...unattributed } = entry
        return unattributed
      }),
      ...(value.names ? { names: { ...value.names, threads: Object.fromEntries(Object.entries(value.names.threads ?? {}).filter(([id]) => !bots.has(id))) } } : {})
    }
  }
  /**
   * `threads.create` for an agent on another of the user's computers (a routed call marked as an agent's, `remoteAgent.ts`):
   * the thread records the agent that started it and is held to `permissionMode` from the start. Only the owner's routed
   * API calls it; a phone's call never carries the mark (`dto.ts` takes exact keys, and `executeFor` refuses it).
   */
  async createThreadForAgent(
    params: Record<string, unknown>,
    caller: { node: NodeId },
    started: { agent: NonNullable<ThreadStartedFrom['agent']>; permissionMode: PermissionMode; readOnly?: true }
  ): Promise<unknown> {
    if (typeof params.projectId === 'string' && !this.services.projects.listProjects().some((project) => project.id === params.projectId))
      throw new NetError('bad_request', 'Project is outside this profile inventory.')
    return mmsJson(await this.createThread(params, caller, started))
  }
  private async executeFor(method: BridgeOrdinaryMethod, params: Record<string, unknown>, caller?: { node: NodeId }): Promise<unknown> {
    // The mark of an agent's call is set only by another computer's daemon, through the routed API, never by a phone.
    // `usage.history` uses `agent` for its provider filter, validated by `dto.ts` against `USAGE_AGENT_LABELS`.
    if (method === 'usage.history') validateRemoteParams('usage.history', params)
    else if (Object.hasOwn(params, 'agent')) throw new NetError('bad_request', `${method} does not take agent.`)
    // A thread outside what this device may see is refused like any unknown thread, in words, as `not_found`.
    if (method === 'secrets.keepPasted') return this.keepPasted(params, caller)
    if (typeof params.threadId === 'string' && !this.remoteThread(params.threadId))
      throw new NetError('stream_unknown', 'Thread is outside this profile inventory.')
    if (
      typeof params.projectId === 'string' &&
      !this.services.projects.listProjects().some((project) => project.id === params.projectId)
    )
      throw new NetError('bad_request', 'Project is outside this profile inventory.')
    if (method === 'orchestrator.answerQuestions' || method === 'orchestrator.dismissQuestions') {
      // A remote caller may only settle a question that belongs to the thread it names. A saved
      // request another client already settled still names its thread, so the caller learns who
      // answered first instead of a bare refusal; any other thread or an unknown id gets no detail.
      if (
        this.services.questions.getRequest(params.requestId as string)?.threadId !== params.threadId
      )
        return { ok: false }
    }
    if (method.startsWith('secrets.requests.')) return this.secretRequest(method, params)
    if (method === 'projects.open') return mmsJson(this.openProject(params.path, caller, params.checkoutLink))
    if (method === 'projects.setPath') {
      // An expected refusal (another project's folder) reaches the device in words, as the folder checks' do.
      try {
        return mmsJson(this.setProjectPath(params.projectId as string, params.path, caller))
      } catch (error) {
        if (error instanceof DomainRpcError) return failure(error)
        throw error
      }
    }
    if (method === 'projects.match') return mmsJson(await this.matchProject(params))
    if (method === 'usage.limits') return mmsJson(await profileUsageLimits(this.services))
    const composer = await this.composer(method, params, caller)
    if (composer !== undefined) return mmsJson(composer)
    if (method === 'threads.create') {
      // Phones need the new thread to send its first message. The full inventory travels over
      // the live lists and can make this reply too large for the phone to read inline.
      const { thread } = await this.createThread(params, caller)
      return mmsJson({ thread })
    }
    if (method === 'threads.regenerateTitle' || method === 'threads.setExpiry' || method === 'threads.setMute' || method === 'threads.setHide' || method === 'threads.delete') {
      // An expected refusal (no title came back, an expired thread, a time out of range, a thread not archived) reaches
      // the phone in words, as `{ ok: false, error }`: a mutating call that throws reports only that it may have happened.
      try {
        const result = await this.dispatch(method, params, method === 'threads.delete' ? caller : undefined)
        // The lists travel on their own stream; a delete answers what became of the thread.
        if (method === 'threads.delete') return mmsJson({ lifecycle: (result as { lifecycle?: unknown }).lifecycle })
        return mmsJson(result)
      } catch (error) {
        if (error instanceof DomainRpcError) return failure(error)
        throw error
      }
    }
    return mmsJson(await this.dispatch(method, params))
  }
  /**
   * A thread's secret requests, answered by the device's person as at a window here. The service finds a request only
   * in the thread named, so another thread's is `not_found`. An expected refusal comes back as `{ ok: false, code }`
   * (a thrown mutating error reaches a phone only as maybe done); no reply, refusal or log line holds the value.
   */
  private secretRequest(method: BridgeOrdinaryMethod, params: Record<string, unknown>): unknown {
    const requests = this.services.secretRequests
    const threadId = params.threadId as string
    const requestId = params.requestId as string
    try {
      switch (method) {
        case 'secrets.requests.list': return mmsJson({ requests: requests.list(threadId) })
        case 'secrets.requests.answer': return { ok: true, name: requests.answer(threadId, requestId, params.value, params.keep).name }
        case 'secrets.requests.useSaved': return { ok: true, name: requests.useSaved(threadId, requestId).name }
        case 'secrets.requests.decline': requests.decline(threadId, requestId); return { ok: true }
        default: throw new NetError('bad_request')
      }
    } catch (error) {
      if (error instanceof SecretRequestError) return { ok: false, code: error.code, error: error.message }
      if (error instanceof NetError) throw error
      // Anything else (a disk error while saving) is reported by kind only.
      throw new NetError('internal', 'The secret could not be saved. Nothing was stored.')
    }
  }
  /**
   * A key pasted on the device, kept as at a window here: granted to the thread named, or to the bot's home. Every
   * refusal is `{ ok: false, code, error }` in words that never repeat the key; nothing of it is logged.
   */
  private keepPasted(params: Record<string, unknown>, caller?: { node: NodeId }): unknown {
    try {
      const checked = checkPastedKey(params)
      // A bot takes a key only from a device that may reach its bots and this bot, as the bot API checks.
      if (typeof checked.botId === 'string') {
        const reach = this.services.botReach
        let level: string
        try { level = caller && reach ? reach.level(caller.node) : 'off' } catch { level = 'off' }
        if (level === 'off') return { ok: false, code: 'forbidden', error: "This computer doesn't let this device reach its bots." }
        if (!reach!.canReach(checked.botId, caller!.node)) return { ok: false, code: 'not_found', error: 'This bot is no longer here.' }
      }
      const bots = this.services.personalBots
      return { ok: true, name: keepPastedKey({
        vault: this.services.secretVault,
        homeFor: (botId) => {
          if (!bots) throw new PastedKeyError('not_found', 'Bots are not available here.')
          try { return bots.service.secretHome(botId) }
          catch { throw new PastedKeyError('not_found', 'This bot is no longer here.') }
        },
        threadExists: (threadId) => Boolean(this.remoteThread(threadId))
      }, checked).name }
    } catch (error) {
      if (error instanceof PastedKeyError) return { ok: false, code: error.code, error: error.message }
      throw new NetError('internal', 'The secret could not be saved. Nothing was stored.')
    }
  }
  /** `person`: the device whose person asked, for a call the handler holds to a person's confirmation (a delete). */
  private dispatch(method: BridgeOrdinaryMethod, params: Record<string, unknown>, person?: { node: NodeId }): Promise<unknown> {
    return dispatchMethod(
      {
        mms: this.services,
        globalSequence: this.revision,
        ...(person ? { connection: { id: `device:${person.node}`, capabilities: new Set<string>(), clientType: 'bridge' as const } } : {}),
        emitEvent: (type, data) => {
          if (type === 'threads.updated') this.services.events.emit({ channel: 'threads:updated', data })
        }
      },
      method,
      params
    )
  }
  /**
   * Creates the thread as the local protocol does, then records the device that asked (and its own
   * project id) on it, so every device that lists this machine's threads can show where it began.
   */
  private async createThread(
    params: Record<string, unknown>,
    caller?: { node: NodeId },
    started?: { agent: NonNullable<ThreadStartedFrom['agent']>; permissionMode: PermissionMode; readOnly?: true }
  ): Promise<{ thread: { id: string } } & Record<string, unknown>> {
    // `subagent` and `readOnly` are read only from an agent's call, which brings them in `started`; a person's are left out.
    const { startedFromProjectId, hidden, subagent: _subagent, readOnly: _readOnly, prepare, ...create } = params
    // A read-only subagent works in the project's own folder, never a worktree of its own.
    if (started?.readOnly) create.worktreeEnabled = false
    const project = typeof create.projectId === 'string' ? this.services.projects.getProject(create.projectId) : undefined
    // The device's limit goes with pull request 4 of docs/plans/access-by-person.md.
    const limit = caller ? this.deviceLimit?.(caller.node) ?? 'ask' : undefined
    if (limit && isPermissionMode(create.permissionMode) && isStricter(limit, create.permissionMode)) throw deviceModeRefusal(limit)
    if (caller && !started && project?.threadDefaults) create.rememberedChoices = true
    const defaultMode = create.permissionMode === undefined ? project?.threadDefaults?.permissionMode : undefined
    // A mode nobody picked for this model: the agent's own, or the project's default.
    const given = started?.permissionMode ?? (isPermissionMode(defaultMode) ? narrowPermissionMode(defaultMode, limit) : undefined)
    const result = (await dispatchMethod({ mms: this.services, globalSequence: this.revision, ...(started ? { routedAgent: true as const } : {}) }, 'threads.create', create)) as
      { thread: { id: string; modelOverride?: ModelOverride } } & Record<string, unknown>
    if (!caller) return result
    // A thread an agent of the device started holds who started it and its mode from this same write on. It starts in the
    // sidebar: an agent's thread is a handoff (#2004), whatever a computer from before that asks. Only a personal bot's is
    // hidden here, and the bot is named by its first message (`remoteAgent.ts`), so `hidden: true` is kept with the
    // agent until then. A subagent is the other exception: it is reached through its parent, so one its create asks to
    // hide stays out of the sidebar here from the start. A person's thread from a phone never is hidden.
    const agent = started ? { ...started.agent, ...(hidden === true ? { hidden: true as const } : {}) } : undefined
    const updated = this.services.threads.updateThreadMeta(
      result.thread.id,
      {
        startedFrom: { node: caller.node, ...(typeof startedFromProjectId === 'string' ? { projectId: startedFromProjectId } : {}), ...(agent ? { agent } : {}) },
        ...(given ? { permissionMode: this.services.harness?.fitPermissionMode(result.thread.modelOverride?.instanceId, given, project?.path) ?? given } : {}),
        // A read-only subagent of another computer's agent: held to the read-only tools in its project's folder, as a
        // read-only subagent here is in its parent's (`OrchestratorService.restoreDelegatedWorkspace`). With no project
        // there is no folder to hold it in, and its turn is refused (`read_only_needs_folder`) rather than run with every tool.
        ...(started?.readOnly && agent?.subagent ? { workspaceBinding: readOnlyBinding(this.services, typeof create.projectId === 'string' ? create.projectId : undefined) } : {})
      },
      { touch: false }
    )
    const thread = agent?.subagent && agent.hidden ? this.services.threads.setThreadHidden(updated.id, true) : updated
    this.services.events.emit({ channel: 'threads:updated', data: { threads: this.services.threads.listAllThreads() } })
    if (prepare === true && !started) this.prepareFor(caller.node, thread.id)
    return { ...result, thread, ...(started ? { limit } : {}) }
  }

  /** The thread whose worktree each computer's person had made while typing a first message, until it is sent. */
  private readonly preparedFor = new Map<NodeId, string>()

  /**
   * Makes the worktree of a chat another computer's person is typing the first message of, as a window here does for
   * the empty chat it shows (`prepareNewThreadCheckout`). Each computer has one such worktree at a time: a newer one
   * removes the older one's while that chat is still unsent. One nobody sends to goes after a day, as a window's does.
   */
  private prepareFor(node: NodeId, threadId: string): void {
    const previous = this.preparedFor.get(node)
    if (!prepareNewThreadCheckout(this.services, threadId)) return
    this.preparedFor.set(node, threadId)
    if (previous && previous !== threadId)
      void this.services.orchestrator.releaseUnstartedPreparation(previous).catch((error) =>
        console.warn('[worktree-prep] an earlier unsent chat\'s worktree was kept', { threadId: previous, error: error instanceof Error ? error.message : String(error) }))
  }
  /**
   * Which of this machine's projects is the same Git repository as the one described: an id, or
   * nothing. Read-only; only ids leave this machine, never a path. Identities are cached by path
   * for a few minutes, so a profile's repositories are read once per window of use.
   */
  private async matchProject(
    params: Record<string, unknown>
  ): Promise<{ projectId?: string; weak?: true; candidates?: Array<{ projectId: string; name: string; weak?: true }> }> {
    // Projects are matched by the repository they are in, not by their folder: a project that is a
    // subfolder, or is reached through a link, has the identity of its repository. When two projects are
    // the same repository, the one at its top folder stands for it (else the first), so they do not
    // make each other ambiguous.
    const repositories = repositoryIdentitiesFor(this.services)
    const byRoot = new Map<string, { id: string; atTop: boolean; identity: ProjectIdentity }>()
    const candidates: Array<{ id: string; identity: ProjectIdentity | null }> = []
    const projects = this.services.projects.listProjects().slice(0, MATCH_PROJECT_LIMIT)
    // A few folders at a time: each is a Git call, and a profile may hold hundreds of projects.
    const scanned: Array<{ project: (typeof projects)[number]; identity: Awaited<ReturnType<typeof repositories.of>> }> = []
    for (let at = 0; at < projects.length; at += MATCH_CONCURRENCY)
      scanned.push(
        ...(await Promise.all(
          projects
            .slice(at, at + MATCH_CONCURRENCY)
            .map(async (project) => ({ project, identity: await repositories.of(project.path) }))
        ))
      )
    for (const { project, identity } of scanned) {
      if (!identity) {
        // Not a Git repository, or not readable: it never matches.
        candidates.push({ id: project.id, identity: null })
        continue
      }
      const atTop = await repositories.isTop(project.path, identity.root)
      const known = byRoot.get(identity.root)
      if (!known || (atTop && !known.atTop))
        byRoot.set(identity.root, { id: project.id, atTop, identity: { roots: identity.roots, remotes: identity.remotes } })
    }
    for (const entry of byRoot.values()) candidates.push({ id: entry.id, identity: entry.identity })
    const found = matchProjectWithEvidence(
      { roots: params.roots as string[], remotes: (params.remotes as string[] | undefined) ?? [] },
      candidates
    )
    // A match that rests on the root commit alone says so: the caller does not group by it.
    if (found) return { projectId: found.id, ...(found.weak ? { weak: true as const } : {}) }
    // No single answer: the projects that may be it, by id and name, so an agent can be told which to name.
    const names = new Map(projects.map((project) => [project.id, project.name]))
    const possible = possibleProjects(
      { roots: params.roots as string[], remotes: (params.remotes as string[] | undefined) ?? [] },
      candidates
    ).slice(0, MATCH_CANDIDATES_SHOWN)
    return possible.length
      ? { candidates: possible.map(({ id, weak }) => ({ projectId: id, name: names.get(id) ?? '', ...(weak ? { weak: true as const } : {}) })) }
      : {}
  }
  /**
   * Registers an existing directory on this machine as a project. The path comes from another
   * machine, so it must be absolute, exist, be a directory, and not lie inside the Mousse home
   * (which holds keys and every profile's data) or contain it (a user's home folder holds it). A
   * directory is never created. Refusals answer `{ ok: false, error }` so the reason survives a
   * mutating RPC.
   */
  private openProject(path: unknown, caller?: { node: NodeId }, rawLink?: unknown): { ok: true; project: unknown } | { ok: false; error: string } {
    const folder = this.allowedFolder(path, caller)
    if (!folder.ok) return folder
    const s = this.services
    const link = readCheckoutLink(rawLink)
    if (rawLink !== undefined && !link) return { ok: false, error: 'Invalid checkout link.' }
    try {
      const project = s.projects.openProject(folder.real, checkoutLinkWithinPermission(link, caller ? this.deviceLimit?.(caller.node) ?? 'ask' : undefined))
      s.events.emit({ channel: 'projects:updated', data: s.projects.listProjects() })
      return { ok: true, project }
    } catch (error) {
      if (error instanceof DomainRpcError) return { ok: false, error: error.message }
      throw error
    }
  }
  /** A project's folder moved to another folder here, picked from another device: the folder `projects.open` would take. */
  private setProjectPath(projectId: string, path: unknown, caller?: { node: NodeId }): { ok: true; project: unknown } | { ok: false; error: string } {
    const folder = this.allowedFolder(path, caller)
    if (!folder.ok) return folder
    const s = this.services
    const project = s.projects.setProjectPath(projectId, folder.real)
      s.events.emit({ channel: 'projects:updated', data: s.projects.listProjects() })
    return { ok: true, project }
  }
  /**
   * The folder another device may make a project of, as its real path, or why not. A device with Full control here
   * skips the folder rules (`fullControl`); every device is held to a local, absolute, existing folder that is not a
   * network or device path.
   */
  private allowedFolder(path: unknown, caller?: { node: NodeId }): { ok: true; real: string } | { ok: false; error: string } {
    const refuse = (error: string) => ({ ok: false as const, error })
    if (typeof path !== 'string' || !path.trim() || path.includes('\0'))
      return refuse('Enter the full path of a folder.')
    if (isNetworkOrDevicePath(path.trim()))
      return refuse('Network and device paths cannot be opened from another computer.')
    if (!isAbsolute(path)) return refuse('Enter the full path of a folder, starting from the root.')
    const lexical = resolve(path)
    if (dirname(lexical) === lexical) return refuse('Pick a folder, not the root of the disk.')
    let real: string
    try {
      real = realpathSync.native(lexical)
      if (isNetworkOrDevicePath(real))
        return refuse('Network and device paths cannot be opened from another computer.')
      if (!statSync(real).isDirectory()) return refuse('That path is a file, not a folder.')
    } catch {
      return refuse('That folder does not exist on this computer.')
    }
    if (caller && this.fullControl?.(caller.node) === true) return { ok: true, real }
    const s = this.services
    // Inside the data folder, or a folder that holds it: file tools may edit anything below the project folder, so a
    // thread there could change the keys and databases without asking. The same for the user's credentials and
    // settings (SSH keys, cloud sign-ins, keychains, browser profiles), and so the home folder and everything above it.
    const problem = remoteFolderProblem([lexical, real], [s.getProfileHomeDir(), s.getHomeDir()], this.folderRules())
    if (problem?.kind === 'data') return refuse('That folder is part of the Mousse data folder, or contains it.')
    if (problem)
      return refuse(
        `That folder holds ${problem.holds}, or is inside or above a folder that does, so it cannot be opened from another computer.`
      )
    return { ok: true, real }
  }
  /**
   * Composer methods answer here rather than through the local protocol handlers: remote callers
   * get trimmed rows (no paths, no image data), never change global settings, and receive expected
   * refusals as `{ ok: false, error }` so the reason survives a mutating RPC.
   */
  private async composer(
    method: BridgeOrdinaryMethod,
    params: Record<string, unknown>,
    caller?: { node: NodeId }
  ): Promise<unknown> {
    const s = this.services,
      threadId = params.threadId as string
    switch (method) {
      case 'composer.options':
        return this.composerOptions(params.threadId as string | undefined, params.projectId as string | undefined, caller)
      case 'threads.setModel': {
        const model = params.model as { instanceId: string; model: string; effort?: string }
        try {
          // Unknown or disabled instances are refused before anything is stored.
          const override = s.providerInstances.overrideFor(model)
          // As the local handler does: a model hidden, or an instance the thread's project turned off, is refused.
          const projectId = s.threads.getThread(threadId)?.projectId
          s.harness?.resolveStored(override, {
            purpose: 'composer',
            scope: projectId ? { kind: 'project', projectId } : { kind: 'device' }
          })
          const modelOverride = s.orchestrator.setThreadModelOverride(threadId, override)
          s.events.emit({ channel: 'threads:updated', data: { threads: s.threads.listAllThreads() } })
          return { ok: true, modelOverride: modelOverride ?? null }
        } catch (error) {
          return failure(error)
        }
      }
      case 'queue.list':
        return { items: s.orchestrator.listQueue(threadId).map(queueRow) }
      case 'queue.enqueue': {
        const input: OrchestratorSendRequest = {
          content: params.content as string,
          ...(params.mode !== undefined
            ? { mode: params.mode as OrchestratorSendRequest['mode'] }
            : {}),
          ...(Array.isArray(params.images)
            ? { images: params.images as OrchestratorSendRequest['images'] }
            : {}),
          ...(params.spoken === true ? { spoken: true as const } : {})
        }
        try {
          await this.assertSkillMode(threadId, input.mode)
          const item = await s.orchestrator.enqueueAndDrain(threadId, input, { source: 'remote', starter: readStarter(caller?.node), sentFrom: caller })
          return {
            ok: true,
            item: queueRow(s.orchestrator.queueAsShown(threadId, [item])[0]!),
            items: s.orchestrator.listQueue(threadId).map(queueRow)
          }
        } catch (error) {
          return failure(error)
        }
      }
      case 'queue.remove': {
        let removed
        try {
          removed = s.orchestrator.removeQueuedItem(threadId, params.itemId as string)
        } catch (error) {
          return failure(error)
        }
        return removed
          ? { ok: true, items: s.orchestrator.listQueue(threadId).map(queueRow) }
          : { ok: false, error: 'This message already started or is no longer queued.' }
      }
      case 'queue.reorder':
        try {
          s.orchestrator.reorderQueue(threadId, params.orderedIds as string[])
          return { ok: true, items: s.orchestrator.listQueue(threadId).map(queueRow) }
        } catch (error) {
          return failure(error)
        }
      case 'queue.promoteToSteer':
        try {
          const { ok } = s.orchestrator.promoteQueueItem(threadId, params.itemId as string, { sender: { sentFrom: caller } })
          return { ok, items: s.orchestrator.listQueue(threadId).map(queueRow) }
        } catch (error) {
          // Why, in plain words, with its stable code for the app to act on.
          const refusal = personSteerRefusal(error)
          return { ...failure(refusal), ...(refusal instanceof QueueConflictError ? { code: refusal.code } : {}) }
        }
      default:
        return undefined
    }
  }
  /**
   * The models, default model, modes, skills and slash commands a composer offers: for one of this computer's threads
   * (`threadId`), or a new chat drafted in one of its projects (`projectId`), with that project's skills and its scope's
   * models. `executeFor` has refused a thread or project outside this profile already.
   */
  private async composerOptions(threadId?: string, projectId?: string, caller?: { node: NodeId }): Promise<unknown> {
    const s = this.services
    await s.providerAuth.init()
    const settings = s.settings.get()
    const project = threadId ? s.threads.getThread(threadId)?.projectId : projectId
    const projectRow = project ? s.projects.getProject(project) : undefined
    const projectPath = projectRow?.path
    // Read together: skills are optional and must not hold back the models or the permission rules.
    let timer: ReturnType<typeof setTimeout> | undefined
    const skillsLate = new Promise<undefined>((resolve) => {
      timer = setTimeout(resolve, COMPOSER_SKILLS_WAIT_MS, undefined)
      timer.unref?.()
    })
    const [skills, providers] = await Promise.all([
      Promise.race([
        this.effectiveSkills(projectPath).then(
          // Where each comes from (project or personal, Mousse's or another app's) for the picker's icon.
          (found) => found.map((skill) => ({ id: skill.id, name: skill.name, description: skill.description, scope: skill.scope, source: skill.source, ...(skill.managed ? { managed: true } : {}) })),
          // Skills are optional in the composer; models still load. Left out, so the window says they could not be read
          // rather than that there are none.
          () => undefined
        ),
        skillsLate
      ]).finally(() => clearTimeout(timer)),
      // In the scope `threads.setModel` and a first send check a pick in, so the picker offers what they take.
      s.harness?.llmProviders(project ? { kind: 'project', projectId: project } : { kind: 'device' })
    ])
    return {
      providers: providers ?? [],
      defaultModel: lastUsedChatModel(settings) ?? null,
      modes: REMOTE_CHAT_MODES,
      // What a turn written from here runs in: this computer's default mode (for a new chat in a project, the
      // project's own when it has one), and the most it lets the asking device have. A window shows the stricter of the two for a thread that has no mode of its own.
      permission: {
        defaultMode: normalizePermissionMode((threadId ? undefined : projectRow?.threadDefaults?.permissionMode) ?? settings.permissions?.defaultMode),
        ...(caller && this.deviceLimit ? { limit: this.deviceLimit(caller.node) } : {})
      },
      ...(skills ? { skills } : {}),
      commands: COMPOSER_COMMANDS.filter((command) => !command.desktopOnly).map((command) => ({
        name: command.name,
        description: command.description,
        ...(command.aliases ? { aliases: command.aliases } : {}),
        ...(command.argsHint ? { argsHint: command.argsHint } : {})
      }))
    }
  }
  /** The skills the desktop composer offers: the same resolution a turn applies. */
  private async effectiveSkills(projectPath?: string) {
    const snapshot = await this.services.skillsRegistry.discover({ projectPath })
    return resolveEffectiveSkills({
      snapshot,
      settings: this.services.settings.get().integrations.skills,
      actor: defaultIntegrationActor(false)
    })
  }
  /** Refuses a skill mode whose skill this composer would not offer, before anything is stored. */
  private async assertSkillMode(threadId: string, mode: unknown): Promise<void> {
    if (!mode || typeof mode !== 'object') return
    const skillId = (mode as { skillId: string }).skillId,
      s = this.services
    let skills: Awaited<ReturnType<MmsRemoteBackend['effectiveSkills']>> = []
    try {
      skills = await this.effectiveSkills(resolveThreadProjectPath(s.projects, s.threads, threadId))
    } catch {
      // Treated as no skills: the mode is refused below.
    }
    if (!skills.some((skill) => skill.id === skillId || skill.installationId === skillId))
      throw new Error('That skill is not available.')
  }
  /**
   * Reads what the next `snapshot` of the thread needs off the event loop. A thread that is not loaded and keeps its
   * history in thread.db has its newest messages read in the read worker, as a window's newest page is, and is not
   * loaded. Any other is read whole, so the snapshot finds it in memory. `newestOnly` as for `snapshot`.
   */
  async warm(threadId: string, options: { newestOnly?: boolean } = {}): Promise<void> {
    const s = this.services
    if (!this.remoteThread(threadId) || s.orchestrator.hasSession(threadId)) return
    const { maxBytes: budget, limit } = snapshotLimits(options)
    // Counted before the read: a save by this process after it means the page may miss what was saved.
    const saves = s.threads.threadDbSaveCount(threadId)
    // An index range of the newest rows: the older ones are not read.
    const page = await s.threads.readMessagePage(threadId, {
      limit,
      maxBytes: budget,
      images: true,
      imageBudget: REMOTE_MESSAGE_IMAGES_MAX_CHARS
    })
    // A page showing work still running loads the thread after all: loading it settles work a previous daemon
    // left running.
    if (page && !page.messages.some(isOpenActivityRow)) {
      const key = `${budget}:${threadId}`
      this.pages.delete(key)
      this.pages.set(key, { page, saves, readAt: Date.now() })
      for (const stale of this.pages.keys()) {
        if (this.pages.size <= WARM_PAGES_MAX) break
        this.pages.delete(stale)
      }
      return
    }
    await s.threads.warmThread(threadId)
  }

  /**
   * The page `warm` read for this snapshot, while it is still the thread's newest: the thread was not loaded since
   * (a loaded thread may hold what its database does not yet), this process has not saved it since, and the read is
   * recent. Checked from memory: asking the database where it is now would load a thread that is not in memory, on
   * the event loop, which is what reading ahead avoids. Its messages are masked as a loaded thread's are
   * (`maskThreadMessages`): a value registered as a secret after they were saved is masked too.
   */
  private warmPage(threadId: string, budget: number): MessagePageResult | undefined {
    const key = `${budget}:${threadId}`
    const held = this.pages.get(key)
    if (!held) return undefined
    this.pages.delete(key)
    const s = this.services
    if (s.orchestrator.hasSession(threadId)) return undefined
    if (s.threads.threadDbSaveCount(threadId) !== held.saves || Date.now() - held.readAt > WARM_PAGE_MAX_AGE_MS)
      return undefined
    s.orchestrator.maskThreadMessages(threadId, held.page.messages)
    return held.page
  }

  /**
   * A phone's page of the messages before the cursor `before`, images included (within the budget a snapshot has),
   * read the way a window reads one: an index range of thread.db in the read worker when the thread is not loaded.
   * A page showing work still running loads the thread, which settles work a previous service left running.
   */
  async messagesBefore(threadId: string, before: string, limit: number): Promise<unknown> {
    if (!this.remoteThread(threadId)) throw new NetError('stream_unknown', 'Thread not found.')
    const s = this.services
    const fromDatabase = !s.orchestrator.hasSession(threadId)
    let page: { messages: ChatMessage[]; earlier?: EarlierMessages } | undefined = fromDatabase
      ? await s.threads.readMessagePage(threadId, { before, limit, maxBytes: PHONE_MESSAGES_PAGE_BYTES, images: true })
      : undefined
    const settle = page !== undefined && page.messages.some(isOpenActivityRow)
    if (!fromDatabase || settle) {
      await s.threads.warmThread(threadId)
      if (settle) s.orchestrator.getOrCreateSession(threadId)
      page = messagesBefore(s.orchestrator.getMessages(threadId), before, limit, PHONE_MESSAGES_PAGE_BYTES)
    } else if (page) s.orchestrator.maskThreadMessages(threadId, page.messages)
    if (!page) throw new NetError('snapshot_required', 'That message is no longer in this thread.')
    return mmsJson({ messages: withImageBudget(page.messages), ...(page.earlier ? { earlier: page.earlier } : {}) })
  }

  /**
   * What a reader is given on opening a thread: the newest part of a long transcript, so a thread of any
   * length opens. `newestOnly` is for another computer of the user, which gets the newest 200 messages at most,
   * within 16 MiB, and pages the rest with `thread.messages`; a phone gets the newest 40 within 256 KiB. `earlier` says where the rest
   * begins and how much is left.
   */
  snapshot(
    threadId: string,
    options: { newestOnly?: boolean; deviceLimit?: PermissionMode; reader?: string } = {}
  ): unknown {
    const s = this.services,
      found = this.remoteThread(threadId)
    // A thread a bot started names that bot to a reader that reaches it; with no reader (a stream any device may read),
    // only when every device does.
    const thread = found && withHiddenBots(found, s.botReach?.hiddenFor(options.reader), !s.botReach || !options.reader)
    if (!thread) throw new NetError('stream_unknown', 'Thread not found.')
    const pause = s.orchestrator.getTurnState(threadId).pause
    const limits = snapshotLimits(options)
    // The newest page `warm` read is the same messages, image budget and `earlier` as the loaded thread would give.
    const page = this.warmPage(threadId, limits.maxBytes)
    const kept = page
      ? { messages: page.messages, ...(page.earlier ? { earlier: page.earlier } : {}) }
      : newestForSnapshot(s.orchestrator.getMessages(threadId), limits)
    const queue = page
      ? s.orchestrator.queueAsShown(threadId, listVisibleQueue(s.runEngine.queue.list(threadId)))
      : s.orchestrator.listQueue(threadId)
    return mmsJson(
      {
        thread,
        messages: kept.messages,
        ...(kept.earlier ? { earlier: kept.earlier } : {}),
        queue: queue.map(withoutImageData),
        // A phone's cards have no "Always for this thread"; another computer's keep it where its limit allows the rule.
        pendingQuestions: options.deviceLimit
          ? s.questions.listPendingForDevice(threadId, options.deviceLimit)
          : s.questions.listPendingForThread(threadId).map(withoutStandingRules),
        activeTurn: {
          active: s.orchestrator.isTurnActive(threadId),
          running: s.orchestrator.isActiveTurnRunning(threadId),
          // The run the turn is, for a Stop of that run alone (`orchestrator.abort`'s `runId`). Absent while none is.
          ...turnRunOf(s.runEngine, threadId),
          // A run that hit a usage limit: when it resets and whether it continues by itself. Absent otherwise.
          ...(pause ? { paused: { runId: pause.runId, until: pause.until, estimated: pause.estimated, autoResume: pause.autoResume, ...(pause.stale ? { stale: true } : {}), ...(pause.limitKind ? { limitKind: pause.limitKind } : {}) } } : {})
        },
        // The turn as now, with a held chain's card or without one: a stream that starts again shows it, or clears it.
        turnState: s.orchestrator.getTurnState(threadId),
        revision: this.revision()
      }
    )
  }
  isActive(threadId: string): boolean {
    const o = this.services.orchestrator
    const engine = this.services.runEngine
    // A turn counts from the moment it is admitted (before it marks its run starting), and a queued run counts
    // once its `turn.start` is claimed: the person's turn is on its way even when no check below sees it running.
    return (
      o.isTurnActive(threadId) ||
      o.isActiveTurnRunning(threadId) ||
      engine.getActiveRun(threadId) !== null ||
      // A run paused by a usage limit is still the turn that runs: it goes on by itself.
      engine.store.getPausedRun(threadId) != null ||
      engine.store.listQueuedRuns(threadId).some((run) => engine.outbox.listForRun(run.runId).some((effect) => effect.kind === 'turn.start' && effect.status === 'running'))
    )
  }
  async stop(threadId: string, caller: Starter, options: { runId?: string; key?: string } = {}): Promise<unknown> {
    // The same inventory check as `execute`: a remote caller reaches only this profile's threads.
    if (!this.remoteThread(threadId))
      throw new NetError('stream_unknown', 'Thread is outside this profile inventory.')
    try {
      // A person's Stop on a device, as one in the window (`orchestrator.abort`): with the run the device saw, that run
      // alone (one that ended or was replaced is left, `ok: false`); without, the thread.
      if (options.runId) {
        const result = await this.services.orchestrator.abortRun(options.runId, options.key ?? randomUUID(), threadId, caller)
        return { ok: result.status === 'accepted' }
      }
      return await this.services.orchestrator.stopThread(threadId, 'user', { starter: caller })
    } catch (error) {
      // The remote run was aborted already; a failure to reach the subagents is not the caller's error.
      console.warn('remote stop could not reach the subagents of a thread', { threadId, error: error instanceof Error ? error.message : String(error) })
      return undefined
    }
  }
  steerRefusal(threadId: string, caller: NodeId): string | undefined {
    return this.services.orchestrator.answeredAsSteerRefusal(threadId, { sentFrom: { node: caller } })
  }

  steer(threadId: string, text: string, options: { caller: NodeId; spoken?: true }): boolean {
    if (!this.remoteThread(threadId) || !text.trim()) return false
    try {
      const result = this.services.orchestrator.steerThreadOrEnqueue(threadId, text, { source: 'remote', starter: options.caller, sentFrom: { node: options.caller }, ...(options.spoken ? { spoken: true as const } : {}) })
      return result.steered || result.queued
    } catch (error) {
      console.warn('a remote steer could not reach its turn', { threadId, error: error instanceof Error ? error.message : String(error) })
      return false
    }
  }

  async run(
    threadId: string,
    content: string,
    control: Parameters<RemoteBackendPort['run']>[2],
    extras: RemoteChatExtras = {}
  ): Promise<unknown> {
    if (!this.remoteThread(threadId))
      throw new NetError('stream_unknown', 'Thread not found.')
    try {
      await this.assertSkillMode(threadId, extras.mode)
    } catch (error) {
      return { text: '', silent: false, error: failure(error).error }
    }
    // Existing MMS takes an owned cross-process lease and binds this exact signal to executeTurn.
    return mmsJson(
      await this.services.orchestrator.runRemoteTurn(threadId, content, this.services.threads, {
        signal: control.signal,
        onUserInputAccepted: control.onAccepted,
        ...(control.caller ? { sentFrom: { node: control.caller } } : {}),
        ...(control.verifiedOwner === true ? { verifiedOwner: true as const } : {}),
        ...(extras.mode !== undefined ? { mode: extras.mode } : {}),
        ...(extras.images?.length ? { images: extras.images } : {}),
        ...(extras.spoken ? { spoken: true as const } : {})
      })
    )
  }
}

