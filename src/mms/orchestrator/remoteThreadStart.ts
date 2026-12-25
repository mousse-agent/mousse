import { outgoingMessageText, type QualifyContext } from '../../shared/bridge/routedIds'
import { ROUTED_AGENT_BOT_KEY, ROUTED_DEADLINE_KEY, ROUTED_METHODS, type RoutedAgentBot, type RoutedAgentMark } from '../../shared/bridge/routed'
import { isPermissionMode, type PermissionMode } from '../../shared/permissionMode'
import { deviceModeLimit, type DeviceModeLimit } from '../../shared/bridge/deviceLimit'
import { DomainRpcError } from '../protocol/domainRegistry'

/**
 * Starting work in a thread on another of the user's computers: the sequence remote subagents (issue #469) and
 * `thread_create` with `computer` (issue #1160) share. Each step is one routed call to that computer:
 *
 *   threads.create (with its model and mode) → orchestrator.send
 *
 * Every write carries its own idempotency key, made from the start's key, so a step sent again after a lost reply, a
 * restart or a retry reaches the first execution there and never acts twice. Every write carries the agent mark when the
 * start has one (`mark`), and the message's turn runs no looser than the mark's mode.
 *
 * The steps already done are read from the caller's own durable row (`remoteThreadId`), and `created` is called with
 * the far thread's id before anything else happens, so the caller records it first. A failure throws a `DomainRpcError`
 * with what the call said; the caller decides whether it was for good (`REMOTE_START_TRANSIENT`).
 */

/** Codes of failures that say nothing about the call itself: the next attempt tries again. */
export const REMOTE_START_TRANSIENT: ReadonlySet<string> = new Set([
  'computer_offline',
  'computer_connecting',
  'computer_needs_update',
  'deadline_exceeded',
  'rate_limited',
  'cancelled',
  'outcome_uncertain',
  'result_expired',
  'bad_reply',
  'bridge_off'
])

/** The idempotency keys of one start's writes, from its own key (`<key>:create`, `<key>:send`). */
export function remoteStartKeys(key: string) {
  return { create: `${key}:create`, send: `${key}:send` }
}

export interface RemoteThreadStart {
  /** The key every step's idempotency key is made from. */
  key: string
  /** The far thread's name. */
  name: string
  /** The far project that is the same repository; null for a thread with no project. */
  projectId: string | null
  worktree: boolean
  /** Whether that computer keeps the thread out of its sidebar. */
  hidden?: boolean
  /** The thread is the marking agent’s subagent. */
  subagent?: true
  /**
   * The subagent is held read-only there (`threads.create` version 7): sent only with `subagent` and the mark. The caller
   * checks that computer takes it before it starts (`readOnlyOnTheWire`); it is never dropped.
   */
  readOnly?: true
  /** The model chosen with the thread (both, or neither: that computer's default). */
  instanceId: string | null
  model: string | null
  effort?: string
  /** The most the work may run in there, before that computer's limit for this one narrows it. */
  permissionMode: PermissionMode
  /** The far thread when an earlier step made it (or a follow-up on an existing thread); null before. */
  remoteThreadId: string | null
  /** The agent mark of every write; empty for an unmarked start (a remote subagent on an older computer). */
  mark: Record<string, RoutedAgentMark>
  /** What is sent once the thread is set up; none for a thread that only needs to exist. */
  message?: {
    content: string
    clientRequestId: string
    /** A follow-up on a thread that may be paused by a usage limit refuses instead of waiting. */
    refuseWhilePaused?: boolean
    /** The minutes of running time the run may use there (`ROUTED_DEADLINE_KEY`); only to a computer that takes it. */
    deadlineMinutes?: number
    /** The personal bot it is sent as (`ROUTED_AGENT_BOT_KEY`), sent only with the mark. */
    bot?: RoutedAgentBot
  }
}

export interface RemoteThreadStartIo {
  /** One routed call to that computer. */
  call(method: string, params: Record<string, unknown>, idem?: string): Promise<unknown>
  /** The far thread exists: record it before anything else. */
  created(remoteThreadId: string, mode: PermissionMode): void
  /** That computer's name, for messages. */
  computerName: string
  /** That computer and this one: the message's references and thread links are named the way that computer names threads. */
  context: QualifyContext
}

export interface RemoteThreadStarted {
  remoteThreadId: string
  /** The mode the thread got there; absent when an earlier step made it. */
  mode?: PermissionMode
  /** Set when that computer's limit for this one made the mode stricter than the start asked for. */
  modeLimit?: DeviceModeLimit
  /** `orchestrator.send`'s answer as it came: the caller reads `runId`, `queued` or a refusal from it. */
  sent?: unknown
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** The far run `orchestrator.send` answered with, or undefined (queued, or refused in its answer). */
export function sentRunId(sent: unknown): string | undefined {
  return isRecord(sent) && typeof sent.runId === 'string' ? sent.runId : undefined
}

/** Why `orchestrator.send` started nothing, from its answer. */
export function sendRefusal(sent: unknown, name: string, what = 'the task'): { code: string; message: string } {
  const message = isRecord(sent) && isRecord(sent.error) && typeof sent.error.message === 'string' ? sent.error.message : `${name} did not start ${what}.`
  return { code: isRecord(sent) && sent.queued ? 'subagent_busy' : 'remote_refused', message }
}

/**
 * Whether `node` holds a subagent read-only (`threads.create` from version 7, `readOnly`). A computer that does not would
 * run it as an ordinary subagent, so the caller refuses the task instead. Undefined while its versions can't be read.
 */
export async function readOnlyOnTheWire(port: VersionsPort, node: string, signal?: AbortSignal): Promise<boolean | undefined> {
  if (!port.versions) return false
  const versions = await port.versions(node, signal)
  if (!versions) return undefined
  return (versions['threads.create'] ?? 0) >= (ROUTED_METHODS['threads.create']?.since?.readOnly ?? Number.MAX_SAFE_INTEGER)
}

type VersionsPort = { versions?(node: string, signal?: AbortSignal): Promise<Record<string, number> | undefined> }

/** Runs the steps not yet done. */
export async function runRemoteThreadStart(start: RemoteThreadStart, io: RemoteThreadStartIo): Promise<RemoteThreadStarted> {
  const keys = remoteStartKeys(start.key)
  let remoteThreadId = start.remoteThreadId
  let made: Pick<RemoteThreadStarted, 'mode' | 'modeLimit'> = {}
  if (!remoteThreadId) {
    const created = await io.call('threads.create', {
      name: start.name,
      ...(start.projectId ? { projectId: start.projectId } : {}),
      worktreeEnabled: start.worktree,
      ...(start.hidden !== undefined ? { hidden: start.hidden } : {}),
      ...(start.subagent && Object.keys(start.mark).length > 0 ? { subagent: true } : {}),
      ...(start.readOnly && start.subagent && Object.keys(start.mark).length > 0 ? { readOnly: true } : {}),
      ...(start.instanceId ? { model: { instanceId: start.instanceId, model: start.model ?? '', ...(start.effort ? { effort: start.effort } : {}) } } : {}),
      permissionMode: start.permissionMode,
      ...start.mark
    }, keys.create)
    const thread = isRecord(created) && isRecord(created.thread) ? created.thread : undefined
    if (typeof thread?.id !== 'string') throw new DomainRpcError('bad_reply', `${io.computerName} did not say which thread it created.`)
    if (!isPermissionMode(thread.permissionMode)) throw new DomainRpcError('bad_reply', `${io.computerName} did not say which permission mode the thread has.`)
    remoteThreadId = thread.id
    const mode = thread.permissionMode
    // Stricter because of that computer's limit for this one, not because the model there lacks the mode.
    const modeLimit = isRecord(created) && created.limit === mode ? deviceModeLimit(start.permissionMode, mode) : undefined
    made = { mode, ...(modeLimit ? { modeLimit } : {}) }
    io.created(remoteThreadId, mode)
  }
  const started = { remoteThreadId, ...made }
  if (!start.message) return started
  const sent = await io.call('orchestrator.send', {
    threadId: remoteThreadId,
    content: outgoingMessageText(start.message.content, io.context),
    clientRequestId: start.message.clientRequestId,
    ...(start.message.refuseWhilePaused ? { refuseWhilePaused: true } : {}),
    ...(start.message.deadlineMinutes ? { [ROUTED_DEADLINE_KEY]: start.message.deadlineMinutes } : {}),
    ...(start.message.bot && Object.keys(start.mark).length > 0 ? { [ROUTED_AGENT_BOT_KEY]: start.message.bot } : {}),
    ...start.mark
  }, keys.send)
  return { ...started, sent }
}
