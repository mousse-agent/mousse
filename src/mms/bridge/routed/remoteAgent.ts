import { createHash } from 'node:crypto'
import { NetError, type NodeId } from '../../../shared/net'
import { accessPresetOf } from '../../../shared/net/accessPresets'
import { describePermissionMode, isPermissionMode, isStricter, narrowPermissionMode, normalizePermissionMode, type PermissionMode } from '../../../shared/permissionMode'
import {
  ROUTED_AGENT_BODY_MAX,
  ROUTED_AGENT_BOT_KEY,
  ROUTED_AGENT_CHAIN_KEY,
  ROUTED_AGENT_JOIN_KEY,
  ROUTED_AGENT_KEY,
  ROUTED_AGENT_METHODS,
  ROUTED_AGENT_SCHEDULE_METHODS,
  ROUTED_AGENT_TITLE_MAX,
  ROUTED_DEADLINE_KEY,
  ROUTED_HELD_SEND_METHOD,
  type RoutedAgentMark
} from '../../../shared/bridge/routed'
import { normalizeBotLook, type KnownBotLook } from '../../../shared/bots/personal/look'
import type { Thread } from '../../../shared/types'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { isAgentMessageHeld } from '../../run/AgentChains'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { CommandRejection } from '../../run/db/RunStoreError'
import { cleanRemoteSenderTitle } from '../../run/mcp/appTools/agentMessage'
import type { AgentActor } from '../../run/types'
import type { AgentReach, NodePolicy, SqliteNodePolicy } from '../../net/store/nodePolicy'
import { jobSharedWithComputers, privateThreadOf } from '../../automations/sharedAutomations'
import { refuseAboveDeviceLimit } from '../../scheduled/deviceLimit'

/**
 * The owner side of a routed call another computer marked as an agent's (`ROUTED_AGENT_KEY`, issue #1160).
 *
 * The mark only narrows. This computer cannot tell whether a call really came from an agent (a process that controls
 * the calling computer can send unmarked calls), so a marked call does strictly less than the same call from a person
 * there: it runs as an agent's (source `mcp`, never "Always" rules or `person_turn`), in the narrowest mode, with an
 * envelope this computer builds, inside this computer's own limits, and only on the threads the device's agents may
 * change here (`NodePolicy.agentReach`). The device limit, the block and the audit stay the controls against a computer
 * that is not trusted.
 *
 * Nothing about the sender is looked up as if it were here: the calling computer comes from the authenticated link, its
 * name from this computer's pairing record, and the sender's thread, run, title, hops and mode from the mark, each
 * cleaned and only ever used to narrow (`RemoteAgentActor`).
 */


/** The longest id in a mark. */
const MARK_ID_MAX = 256

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * The mark as the owner takes it: exactly its fields, ids that are short text, a title (cleaned and cut later), a whole
 * hop count of 1 or more, a mode, and whether a webhook request started the sender's work. A mode this version does not
 * know reads as Ask, the strictest.
 */
export function parseRoutedAgentMark(value: unknown): RoutedAgentMark & { mode: PermissionMode } {
  if (!isRecord(value)) throw new NetError('bad_request', `${ROUTED_AGENT_KEY} names the agent that makes the call.`)
  for (const key of Object.keys(value))
    if (!['thread', 'run', 'title', 'hops', 'mode', 'webhookRooted'].includes(key)) throw new NetError('bad_request', `${ROUTED_AGENT_KEY} does not take ${key}.`)
  const id = (key: 'thread' | 'run'): string => {
    const raw = value[key]
    if (typeof raw !== 'string' || !raw || raw.length > MARK_ID_MAX || raw.includes('\0')) throw new NetError('bad_request', `${ROUTED_AGENT_KEY}.${key} is not valid.`)
    return raw
  }
  if (typeof value.title !== 'string' || value.title.length > 4 * ROUTED_AGENT_TITLE_MAX) throw new NetError('bad_request', `${ROUTED_AGENT_KEY}.title is not valid.`)
  if (!Number.isSafeInteger(value.hops) || (value.hops as number) < 1 || (value.hops as number) > 1000) throw new NetError('bad_request', `${ROUTED_AGENT_KEY}.hops is not valid.`)
  if (typeof value.mode !== 'string' || value.mode.length > 32) throw new NetError('bad_request', `${ROUTED_AGENT_KEY}.mode is not valid.`)
  if (typeof value.webhookRooted !== 'boolean') throw new NetError('bad_request', `${ROUTED_AGENT_KEY}.webhookRooted is not valid.`)
  return { thread: id('thread'), run: id('run'), title: value.title, hops: value.hops as number, mode: isPermissionMode(value.mode) ? value.mode : 'ask', webhookRooted: value.webhookRooted }
}

const LOOK_KEYS = ['colour', 'accessory', 'kind', 'eyes', 'eyeColour'] as const

/**
 * The personal bot behind an agent's message (`ROUTED_AGENT_BOT_KEY`), as the owner shows it: an id of short text, a
 * name cleaned and cut like a sender's title, and a look of known values only (`normalizeBotLook`). Display only: it
 * changes how the message is labelled, never what the call may do.
 */
export function parseRoutedAgentBot(value: unknown): { id: string; name: string; look: KnownBotLook } {
  const bad = (): NetError => new NetError('bad_request', `${ROUTED_AGENT_BOT_KEY} is not valid.`)
  if (!isRecord(value)) throw bad()
  for (const key of Object.keys(value)) if (!['id', 'name', 'look'].includes(key)) throw bad()
  if (typeof value.id !== 'string' || !value.id || value.id.length > MARK_ID_MAX || value.id.includes('\0')) throw bad()
  if (typeof value.name !== 'string' || value.name.length > 4 * ROUTED_AGENT_TITLE_MAX) throw bad()
  const name = cleanRemoteSenderTitle(value.name, ROUTED_AGENT_TITLE_MAX)
  if (!name) throw bad()
  const look = value.look
  if (look !== undefined) {
    if (!isRecord(look)) throw bad()
    for (const [key, field] of Object.entries(look))
      if (!(LOOK_KEYS as readonly string[]).includes(key) || typeof field !== 'string' || field.length > 32) throw bad()
  }
  return { id: value.id, name, look: normalizeBotLook(look as Record<string, string> | undefined) }
}

/** The keys a marked call may carry besides the target and the mark; anything else a person's call takes is refused. */
const MARKED_KEYS: Readonly<Record<string, readonly string[]>> = {
  'threads.create': ['name', 'projectId', 'worktreeEnabled', 'startedFromProjectId', 'hidden', 'subagent', 'readOnly', 'inheritDefault', 'model', 'permissionMode'],
  'threads.setModel': ['threadId', 'model', 'ifRevision'],
  'threads.setPermissionMode': ['threadId', 'mode', 'ifRevision'],
  'orchestrator.send': ['threadId', 'content', 'mode', 'clientRequestId', 'requestId', 'refuseWhilePaused', 'forceQueue', ROUTED_DEADLINE_KEY, ROUTED_AGENT_BOT_KEY, ROUTED_AGENT_CHAIN_KEY, ROUTED_AGENT_JOIN_KEY],
  'queue.enqueue': ['threadId', 'content', 'mode', 'requestId'],
  'orchestrator.steer': ['threadId', 'text', 'runId', 'clientRequestId'],
  'orchestrator.abort': ['threadId', 'runId', 'clientRequestId'],
  'threads.archive': ['threadId', 'archived'],
  'thread.fork': ['sourceThreadId', 'atRunOrdinal', 'title', 'clientRequestId'],
  [ROUTED_HELD_SEND_METHOD]: ['threadId', 'clientRequestId']
}

/**
 * Whether `method` takes the mark here: the rows of `ROUTED_AGENT_METHODS`, `threads.archive` (`ROUTED_AGENT_ARCHIVE_SINCE`)
 * and the read of a held message (`ROUTED_HELD_SEND_METHOD`), which a remote subagent never needs.
 */
const takesMark = (method: string): boolean => ROUTED_AGENT_METHODS[method] !== undefined || method === 'threads.archive' || method === 'thread.fork' || method === ROUTED_HELD_SEND_METHOD

/** The keys a marked `scheduled.*` call may carry besides the mark (`ROUTED_AGENT_SCHEDULE_METHODS`). */
const SCHEDULE_KEYS: Readonly<Record<string, readonly string[]>> = {
  'scheduled.list': [],
  'scheduled.create': ['input'],
  'scheduled.update': ['id', 'patch'],
  'scheduled.run': ['id'],
  'scheduled.pause': ['id', 'reason'],
  'scheduled.delete': ['id']
}

/** The schedule tool each marked `scheduled.*` row runs here. */
const SCHEDULE_TOOLS: Readonly<Record<string, string>> = {
  'scheduled.list': 'schedule_list',
  'scheduled.create': 'schedule_create',
  'scheduled.update': 'schedule_update',
  'scheduled.run': 'schedule_run',
  'scheduled.pause': 'schedule_pause',
  'scheduled.delete': 'schedule_delete'
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

export interface RemoteAgentDeps {
  services: MmsProfileServices
  policy: Pick<SqliteNodePolicy, 'get'>
  /** This computer's name for a device, from its pairing record. */
  deviceName: (node: NodeId) => string
}

/** What a marked call runs as: the sender (the calling computer from the authenticated link, the rest from the mark). */
export interface RemoteAgentCall {
  node: NodeId
  mark: RoutedAgentMark & { mode: PermissionMode }
  /** Runs the call the way a person's call from the device runs (`OwnerRoutes`), for what a mark changes nothing in. */
  asPerson: (method: string, params: Record<string, unknown>) => Promise<unknown>
  /** Creates a thread for the device (the backend's `threads.create`), recording who started it and its mode with it. */
  createThread: (params: Record<string, unknown>, started: { agent: NonNullable<NonNullable<Thread['startedFrom']>['agent']>; permissionMode: PermissionMode; readOnly?: true }) => Promise<unknown>
}

/** What a refusal by reach tells the sender: the reach, and the access level this computer's person sees on its row. */
const reachDetails = (policy: NodePolicy) => ({ reach: policy.agentReach, level: accessPresetOf(policy) })

export class RemoteAgentCalls {
  constructor(private readonly deps: RemoteAgentDeps) {}

  /** Runs one marked call. `params` no longer carries the mark. Throws a refusal with its own code. */
  async run(method: string, params: Record<string, unknown>, call: RemoteAgentCall): Promise<unknown> {
    if (ROUTED_AGENT_SCHEDULE_METHODS[method] !== undefined) return this.schedule(method, params, call)
    if (!takesMark(method)) throw new NetError('bad_request', `${method} does not take ${ROUTED_AGENT_KEY}.`)
    for (const key of Object.keys(params))
      if (!MARKED_KEYS[method]!.includes(key))
        throw new DomainRpcError('invalid_params', `An agent's ${method} from another computer does not take ${key}.`)
    const { services } = this.deps
    const policy = this.deps.policy.get(call.node)
    // The most the sender may do here: what it runs in, never more than this computer allows its device.
    const mode = narrowPermissionMode(call.mark.mode, policy.maxPermissionMode)
    if (method === 'threads.create') return this.create(params, call, mode, policy)
    if (method === 'thread.fork') return this.fork(params, call, mode, policy)
    const threadId = String(params.threadId)
    const thread = services.threads.getThread(threadId)
    if (!thread) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
    const launchedBySender = launchedBy(thread, call.node, call.mark.thread)
    // A Stop weighs the reach itself (below): an agent may always stop its own work, and learn what became of its own
    // message.
    if (method !== 'orchestrator.abort' && method !== ROUTED_HELD_SEND_METHOD) this.assertReach(thread, call.node, policy)
    switch (method) {
      case 'threads.setModel':
        return call.asPerson(method, params)
      case 'threads.setPermissionMode': {
        const wanted = params.mode
        if (!isPermissionMode(wanted)) throw new DomainRpcError('invalid_params', 'mode is not a permission mode.')
        // Never above the mode the sender may use, nor above the one the thread was held to when an agent of that device
        // started it, nor (on any other thread) above the mode the thread has now: an agent only narrows.
        const ceiling = narrowPermissionMode(mode, thread.startedFrom?.node === call.node && thread.startedFrom.agent ? thread.startedFrom.agent.mode : services.orchestrator.threadPermissionMode(threadId))
        if (isStricter(ceiling, wanted))
          throw new DomainRpcError('agent_mode_above_thread', `An agent on another computer may set this thread to ${ceiling} at most.`, { ceiling })
        return call.asPerson(method, params)
      }
      case 'orchestrator.send':
      case 'queue.enqueue': {
        const content = String(params.content)
        this.assertBody(content)
        // An older computer asks for `plan` to keep its task read-only; this version has no such mode, so it refuses
        // rather than run the task as an agent that may edit.
        if (params.mode !== undefined && params.mode !== 'agent')
          throw new DomainRpcError('mode_not_supported', 'This computer no longer runs read-only (plan) tasks for another computer. Send it as an agent task.')
        const deadline = params[ROUTED_DEADLINE_KEY]
        if (deadline !== undefined && (method !== 'orchestrator.send' || !Number.isSafeInteger(deadline) || (deadline as number) < 1))
          throw new DomainRpcError('invalid_params', `${ROUTED_DEADLINE_KEY} must be a whole number of minutes, at least 1.`)
        const key = this.requestKey(call, params, method === 'queue.enqueue' ? 'requestId' : 'clientRequestId')
        // A personal bot's message shows its name and face here; anything else it carries is not taken from it.
        const bot = params[ROUTED_AGENT_BOT_KEY] !== undefined ? parseRoutedAgentBot(params[ROUTED_AGENT_BOT_KEY]) : undefined
        // A sender that takes a held answer names its chain: past the limit its message waits here for a person. One that
        // names none (an older retry) and matches a message this computer holds or held for it, by its request or by its
        // target and words, takes that message's chain: it goes only as that hold does, never past Continue or Stop.
        const chain = params[ROUTED_AGENT_CHAIN_KEY] !== undefined
          ? remoteChainId(call.node, threadId, params[ROUTED_AGENT_CHAIN_KEY])
          : this.heldChainOf(call.node, threadId, key, content)
        // A bot there that started this thread (not as its subagent) makes it that bot's here too, for display: the Bot
        // threads filter, its Started-by bar and, while hidden, quiet. Hidden only now, when its create asked: an agent's
        // thread is a handoff and shows (#2004). Before the send, so its first turn is quiet already.
        if (bot && launchedBySender && !thread.startedFrom?.agent?.subagent && !thread.startedByBot) {
          services.threads.setRemoteStartedByBot(threadId, { botId: bot.id, name: bot.name, node: call.node })
          if (thread.startedFrom?.agent?.hidden) services.threads.setThreadHidden(threadId, true)
        }
        const actor = this.actor(call, mode, this.hops(threadId, call, launchedBySender, chain !== undefined), bot, chain)
        try {
          return await services.orchestrator.sendForRemoteAgent(threadId, { content }, {
            clientRequestId: key,
            actor,
            // The agent that started the thread sends its tasks: the guidance before a subagent's task stays out of the chat.
            ...(launchedBySender ? { fromLauncher: true } : {}),
            ...(method === 'queue.enqueue' || params.forceQueue === true ? { forceQueue: true } : {}),
            ...(typeof params[ROUTED_AGENT_JOIN_KEY] === 'boolean' ? { joinRunning: params[ROUTED_AGENT_JOIN_KEY] } : {}),
            ...(params.refuseWhilePaused === true ? { refuseWhilePaused: true } : {}),
            // The running time the run may use here: this computer counts it and stops the run (`RunTimeLimits`).
            ...(deadline !== undefined ? { runningMinutes: deadline as number } : {})
          })
        } catch (error) {
          // Held for a person here (issue #2045): an answer, not a refusal, so the sender ends its turn as on one computer.
          if (!chain || !isAgentMessageHeld(error)) throw error
          // A retry that gets this far after the person answered (past the routed ledger, which answers a call's own retry
          // as it first did) learns what became of it: the sender's computer is told no other way.
          const settled = services.runEngine.chains.getHold(error.held.holdId)?.status
          if (settled === 'stopped') throw new DomainRpcError('message_not_sent', 'The person chose Stop for this message, so it was not sent. Do not send it again unless the person asks.')
          if (settled === 'failed') throw new DomainRpcError('message_not_sent', 'The person chose Continue for this message, but it could not be sent. Nothing more was sent.')
          return { status: 'held', holdId: error.held.holdId, replayed: error.held.replayed, ...(error.held.joined ? { joined: true } : {}), note: error.message }
        }
      }
      case 'orchestrator.steer': {
        const text = String(params.text)
        this.assertBody(text)
        // As on one computer: an agent never answers or skips a question or approval a person is asked.
        if (services.questions.listPendingForThread(threadId).length > 0)
          throw new DomainRpcError('questions_pending', `Thread ${threadId} is waiting for the user to answer a question or approval.`)
        const runId = typeof params.runId === 'string' ? params.runId : services.runEngine.getActiveRun(threadId)?.runId
        if (!runId) return { ok: false, ignored: true, reason: 'run_not_active' }
        const key = this.requestKey(call, params, 'clientRequestId')
        const actor = this.actor(call, mode, this.hops(threadId, call, launchedBySender))
        const result = await services.orchestrator.steerForRemoteAgent(threadId, runId, text, { clientRequestId: key, actor })
        switch (result.status) {
          case 'accepted':
            return { ok: true, ignored: false, runId }
          case 'ceiling_exceeded':
            throw new DomainRpcError('ceiling_exceeded', `The run works in ${result.targetMode}, looser than the agent that sent this (${result.callerMode}).`, { callerMode: result.callerMode, targetMode: result.targetMode })
          case 'rejected':
            throw new DomainRpcError(result.reason, `The steer was refused: ${result.reason}.`)
          default:
            return { ok: false, ignored: true, reason: result.reason, runId }
        }
      }
      case 'threads.archive': {
        if (params.archived !== undefined && typeof params.archived !== 'boolean') throw new DomainRpcError('invalid_params', 'archived must be true or false.')
        const archived = params.archived !== false
        const result = await services.orchestrator.archiveForRemoteAgent(threadId, archived, {
          actor: this.actor(call, mode, 1),
          // The app's own Archive, as a person's call from the device runs it, so every window hears of it. Its own check
          // above decides: it may follow the app's Archive of that subagent's stand-in there, which stops its work.
          archive: () => call.asPerson(method, { threadId, archived, force: true })
        })
        if (result.status === 'rejected') throw new DomainRpcError('thread_running', `Thread ${threadId} is still working, so it was not archived.`, { threadId })
        return { ok: true, threadId, archived, changed: result.changed }
      }
      case ROUTED_HELD_SEND_METHOD: {
        // Looked up under the calling computer's key (`requestKey`): it never finds another computer's message.
        if (typeof params.clientRequestId !== 'string' || !params.clientRequestId) throw new DomainRpcError('invalid_params', 'clientRequestId names the message.')
        return services.orchestrator.remoteSendState(threadId, this.requestKey(call, params, 'clientRequestId'))
      }
      case 'orchestrator.abort': {
        const key = this.requestKey(call, params, 'clientRequestId')
        const actor = this.actor(call, mode, 1)
        const runId = typeof params.runId === 'string' ? params.runId : undefined
        // A Stop that names the run (`thread_stop` names the run it read) on a thread this computer lets that one's agents
        // change stops it whoever started it, as a person's Stop here does. One that names no run (a launcher's Stop
        // reaching what it launched, which here too leaves a thread a person took over), or one on any other thread,
        // stops only work that computer's agents started (even after agents there were turned off). Every Stop ends what
        // runs below the thread too, so it stops nothing while a person's work runs below in a thread they may not change.
        const reaches = (id: string): boolean => {
          const target = id === threadId ? thread : services.threads.getThread(id)
          return target !== null && target !== undefined && this.reaches(target, call.node, policy.agentReach)
        }
        const stopped = await services.orchestrator.stopForRemoteAgent(threadId, runId, { clientRequestId: key, actor, anyRun: runId !== undefined, reaches })
        return { ok: true, ...stopped }
      }
    }
    throw new NetError('bad_request')
  }

  /**
   * A thread an agent on the device starts: held at once, with the thread, to the sender's mode narrowed to the device
   * limit, and marked as started by that agent (`startedFrom.agent`), so a launch cut off after this call has already
   * left a thread no wider than its launcher. `createdByThreadId` stays unset (the sender is not a thread here). With
   * `subagent: true` the thread is recorded as the sender's subagent (`ThreadStartedFrom.agent.subagent`); with
   * `readOnly: true` too, that subagent is held read-only here (`MmsRemoteBackend.createThread`).
   */
  private async create(params: Record<string, unknown>, call: RemoteAgentCall, mode: PermissionMode, policy: NodePolicy): Promise<unknown> {
    this.assertWorksHere(policy)
    if (params.subagent !== undefined && typeof params.subagent !== 'boolean') throw new DomainRpcError('invalid_params', 'subagent must be true or false.')
    if (params.inheritDefault !== undefined && typeof params.inheritDefault !== 'boolean') throw new DomainRpcError('invalid_params', 'inheritDefault must be true or false.')
    if (params.readOnly !== undefined && typeof params.readOnly !== 'boolean') throw new DomainRpcError('invalid_params', 'readOnly must be true or false.')
    // Read-only is a kind of subagent: a thread an agent hands off is never asked to be held read-only.
    if (params.readOnly === true && params.subagent !== true) throw new DomainRpcError('invalid_params', 'readOnly is for a subagent: send subagent: true with it.')
    const title = cleanRemoteSenderTitle(call.mark.title)
    const { subagent, inheritDefault, readOnly, permissionMode: asked, ...create } = params
    if (asked !== undefined && !isPermissionMode(asked)) throw new DomainRpcError('invalid_params', 'permissionMode is not a permission mode.')
    if (asked && isStricter(call.mark.mode, asked))
      throw new DomainRpcError('agent_mode_above_thread', `An agent starts a thread in ${describePermissionMode(call.mark.mode)} at most: the mode it runs in.`, { ceiling: call.mark.mode })
    const threadMode = inheritDefault
      ? narrowPermissionMode(mode, normalizePermissionMode(this.deps.services.settings.get().permissions.defaultMode))
      : narrowPermissionMode(mode, asked)
    return call.createThread(create, {
      agent: { thread: call.mark.thread, title, mode: threadMode, ...(subagent === true ? { subagent: true as const } : {}) },
      permissionMode: threadMode,
      ...(readOnly === true ? { readOnly: true as const } : {})
    })
  }

  /**
   * A fork an agent on the device makes of a thread here (`thread_fork`): a new thread, so held as a thread it starts
   * is (`create`): refused when agents of that device may not work here, recorded as started by that agent, and held to
   * the sender's mode narrowed to the device limit and to the source thread's own mode. The source is only read: any
   * thread here this computer shares with the device may be forked, as any thread may be read. A retry with the same
   * request answers the same fork. The answer names the device limit, so the sender can tell it from the source's mode.
   */
  private async fork(params: Record<string, unknown>, call: RemoteAgentCall, mode: PermissionMode, policy: NodePolicy): Promise<unknown> {
    this.assertWorksHere(policy)
    const { services } = this.deps
    const sourceThreadId = String(params.sourceThreadId)
    if (!services.threads.getThread(sourceThreadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId: sourceThreadId })
    const at = params.atRunOrdinal
    if (at !== undefined && at !== 'latest_stable' && !(Number.isSafeInteger(at) && (at as number) >= 1))
      throw new DomainRpcError('invalid_params', "atRunOrdinal must be a run's number (1 or more) or 'latest_stable'.")
    if (params.title !== undefined && (typeof params.title !== 'string' || params.title.length > 256)) throw new DomainRpcError('invalid_params', 'title must be a string of 256 characters at most.')
    let forked: Awaited<ReturnType<MmsProfileServices['runEngine']['forkThread']>>
    try {
      forked = await services.runEngine.forkThread({
        sourceThreadId,
        atRunOrdinal: (at as number | 'latest_stable' | undefined) ?? 'latest_stable',
        ...(typeof params.title === 'string' ? { title: params.title } : {}),
        clientRequestId: this.requestKey(call, params, 'clientRequestId'),
        // The fork thread is written with its starter and its narrowed mode, before the fork is committed or shown, so no
        // fork of this agent's (a restart's recovery included) is ever without them. A retry replays the same fork.
        remoteAgent: { node: call.node, agent: { thread: call.mark.thread, title: cleanRemoteSenderTitle(call.mark.title) }, mode }
      })
    } catch (error) {
      if (error instanceof CommandRejection) throw new DomainRpcError(error.reason, error.message)
      throw error
    }
    return { threadId: forked.threadId, transferId: forked.transferId, replayed: forked.replayed, permissionMode: services.orchestrator.threadPermissionMode(forked.threadId), limit: policy.maxPermissionMode }
  }

  /** Whether agents of `node` may change `thread` here, by the reach this computer's person gave that computer. */
  private reaches(thread: Thread, node: NodeId, reach: AgentReach): boolean {
    return reach === 'all' || (reach === 'launched' && thread.startedFrom?.node === node && Boolean(thread.startedFrom.agent))
  }

  private assertReach(thread: Thread, node: NodeId, policy: NodePolicy): void {
    if (this.reaches(thread, node, policy.agentReach)) return
    this.assertWorksHere(policy, thread.id)
    throw new DomainRpcError('agent_reach', 'Agents on that computer may change only the threads they started here.', { ...reachDetails(policy), threadId: thread.id })
  }

  private assertWorksHere(policy: NodePolicy, threadId?: string): void {
    if (policy.agentReach === 'none')
      throw new DomainRpcError('agent_reach', 'This computer does not let agents on that computer work here.', { ...reachDetails(policy), ...(threadId ? { threadId } : {}) })
  }

  /**
   * An agent's schedule tool on this computer's jobs: this computer's own schedule tools run it, with the rules an agent
   * here has (every job it shares with that device, a person's too; no webhook or pull request trigger; the shortest
   * interval a person set; a job no wider than the sender's mode narrowed to the device limit). Only a list is answered
   * when agents of that device may not work here. A thread a job is bound to, or that a started job runs in, is held to
   * the same reach as the agent's own messages to it.
   */
  private async schedule(method: string, params: Record<string, unknown>, call: RemoteAgentCall): Promise<unknown> {
    for (const key of Object.keys(params))
      if (!SCHEDULE_KEYS[method]!.includes(key))
        throw new DomainRpcError('invalid_params', `An agent's ${method} from another computer does not take ${key}.`)
    const policy = this.deps.policy.get(call.node)
    // The most the sender may do here: what it runs in, never more than this computer allows its device.
    const mode = narrowPermissionMode(call.mark.mode, policy.maxPermissionMode)
    if (method !== 'scheduled.list') this.assertWorksHere(policy)
    if (method === 'scheduled.create' && !isPlainRecord(params.input)) throw new DomainRpcError('invalid_params', 'input carries the job.')
    if (method === 'scheduled.update' && !isPlainRecord(params.patch)) throw new DomainRpcError('invalid_params', 'patch carries the change.')
    if (params.reason !== undefined && typeof params.reason !== 'string') throw new DomainRpcError('invalid_params', 'reason must be a string.')
    const jobId = typeof params.id === 'string' ? params.id : undefined
    const args = method === 'scheduled.list'
      ? {}
      : method === 'scheduled.create'
        ? (params.input as Record<string, unknown>)
        : method === 'scheduled.update'
          ? { ...(params.patch as Record<string, unknown>), jobId }
          : { jobId, ...(method === 'scheduled.pause' && params.reason !== undefined ? { reason: params.reason } : {}) }
    const { services } = this.deps
    const isPrivate = privateThreadOf(services.threads)
    return services.orchestrator.scheduleForRemoteAgent(SCHEDULE_TOOLS[method]!, args, {
      node: call.node,
      mark: call.mark,
      mode,
      actor: this.actor(call, mode, 1),
      checkThread: (threadId) => {
        const thread = services.threads.getThread(threadId)
        if (thread) this.assertReach(thread, call.node, policy)
      },
      // What another computer sees of the jobs here, as a person's routed list does.
      shares: (job) => jobSharedWithComputers(job, isPrivate),
      // A job it starts runs no wider than this computer lets that device run, as a person's Run now from it.
      checkStart: (job) => refuseAboveDeviceLimit(services, policy.maxPermissionMode, job)
    })
  }

  private assertBody(text: string): void {
    if (text.length > ROUTED_AGENT_BODY_MAX)
      throw new DomainRpcError('agent_message_too_long', `A message from an agent on another computer is ${ROUTED_AGENT_BODY_MAX.toLocaleString('en-US')} characters at most.`, { max: ROUTED_AGENT_BODY_MAX })
  }

  /**
   * The count of agent messages in a row this one is. The caller's number only adds: this computer takes the larger of
   * it and its own count, one more than the agent messages in a row the thread's latest run ended. A follow-up from the
   * agent that started the thread is its own work there, as a follow-up to a subagent is on one computer: the owner adds
   * none of its own count, so a remote subagent's tasks do not run into the limit one after another. Past the limit it
   * is refused, unless the sender takes a held answer (`holds`): then its message is held here instead.
   */
  private hops(threadId: string, call: RemoteAgentCall, launchedBySender: boolean, holds = false): number {
    let own = 0
    if (!launchedBySender) {
      const latest = this.deps.services.runEngine.listRuns(threadId, { limit: 1 })[0]
      own = (latest?.outcome?.agentHops ?? 0) + 1
    }
    const hops = Math.max(call.mark.hops, own, 1)
    // This computer's chain pause limit (Settings → Agents → Guardrails); 0: none, so nothing is refused for its length.
    const limit = this.deps.services.runEngine.chains.limits().pauseAt
    // A sender that takes a held answer is not refused: its chain decides here whether the message waits (`AgentChains`).
    if (limit > 0 && hops > limit && !holds)
      throw new DomainRpcError('agent_hops_exceeded', `This message would be agent message number ${hops} in a row without a person in between; the limit is ${limit}. Wait for a person to reply before going on.`, { hops, max: limit })
    return hops
  }

  private actor(call: RemoteAgentCall, mode: PermissionMode, hops: number, bot?: { id: string; name: string; look: KnownBotLook }, chain?: string): AgentActor {
    const computerId = this.deps.services.netEngine?.computers()?.computerOf(call.node)
    return {
      kind: 'agent',
      threadId: call.mark.thread,
      runId: call.mark.run,
      toolCallId: `routed:${call.node}`,
      hops,
      remote: {
        node: call.node,
        computer: cleanRemoteSenderTitle(this.deps.deviceName(call.node)) || 'another computer',
        ...(computerId ? { computerId } : {}),
        title: cleanRemoteSenderTitle(call.mark.title),
        mode,
        ...(bot ? { bot } : {}),
        ...(chain ? { chain } : {}),
        webhookRooted: call.mark.webhookRooted
      }
    }
  }

  /**
   * The key the call is kept under here, named after the calling computer so it can never match (and replay or conflict
   * with) a key of this computer or of another device. A call without one is keyed by its sender's run and words.
   */
  private requestKey(call: RemoteAgentCall, params: Record<string, unknown>, field: 'clientRequestId' | 'requestId'): string {
    const given = typeof params[field] === 'string' && params[field] ? (params[field] as string) : typeof params.requestId === 'string' && params.requestId ? params.requestId : undefined
    if (given) return `routed-agent:${call.node}:${given}`
    const digest = createHash('sha256').update(JSON.stringify([call.mark.thread, call.mark.run, params.threadId, params.content ?? params.text ?? null, params.runId ?? null])).digest('hex').slice(0, 24)
    return `routed-agent:${call.node}:${digest}`
  }

  /** The chain of a message from `node` this computer holds or held for a person, by its request or its target and words. */
  private heldChainOf(node: NodeId, threadId: string, key: string, content: string): string | undefined {
    const chains = this.deps.services.runEngine.chains
    const same = chains.holdByRequestKey(key) ?? chains.holdsTo(threadId, remoteChainPrefix(node)).find((hold) =>
      hold.kind === 'work' && (hold.payload as { input?: { content?: unknown } } | null)?.input?.content === content)
    return same?.chainId
  }
}

/** The start of every chain id this computer gives a sender on computer `node` (`remoteChainId`). */
export const remoteChainPrefix = (node: NodeId): string => `remote:${node}:`

/**
 * The chain of a sender on computer `node` as this computer names it (`ROUTED_AGENT_CHAIN_KEY`), for its messages to
 * thread `threadId`: always under that computer's authenticated name, so a sender can never name, count in or hold a
 * chain of this computer or of another one. The thread is part of it, so a budget a person renewed with Continue on one
 * thread is never spent by the same sender's messages to another. Its id there is hashed in, so every id this computer
 * gives has one short length, which the answer (`threads.chainHold`) takes.
 */
export function remoteChainId(node: NodeId, threadId: string, value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > MARK_ID_MAX || value.includes('\0'))
    throw new NetError('bad_request', `${ROUTED_AGENT_CHAIN_KEY} is not valid.`)
  return `${remoteChainPrefix(node)}${createHash('sha256').update(`${threadId}\0${value}`).digest('hex').slice(0, 32)}`
}

/** Whether an agent of `node` started the thread here, and (with `sender`) that agent's own thread did. */
export function launchedBy(thread: Pick<Thread, 'startedFrom'>, node: string, sender?: string): boolean {
  const agent = thread.startedFrom?.node === node ? thread.startedFrom.agent : undefined
  return Boolean(agent) && (sender === undefined || agent!.thread === sender)
}
