import { ROUTED_AGENT_ARCHIVE_SINCE, ROUTED_AGENT_FORK_SINCE, ROUTED_AGENT_BOT_KEY, ROUTED_AGENT_CHAIN_KEY, ROUTED_AGENT_KEY, ROUTED_HELD_SEND_METHOD, ROUTED_AGENT_READ, ROUTED_RUN_WAIT_MAX_MS, type RoutedAgentBot, type RoutedAgentMark } from '../../shared/bridge/routed'
import type { ComputerStatusKind } from '../../shared/netEngine/computerStatus'
import { outgoingMessageText, qualifyRoutedResult, ROUTED_THREAD_ID_KEYS, type QualifyContext } from '../../shared/bridge/routedIds'
import { ensureQualified, parseQualifiedId, qualifyId } from '../../shared/threadRef'
import { DomainRpcError } from '../protocol/domainRegistry'
import type { RemoteComputersPort } from '../protocol/remoteComputersPort'
import type { RemoteLaunchRecord, RemoteLaunchRecords, RemoteLaunchStop } from '../run/delegation/remoteLaunches'
import type { RunWaitReply, RunWaitRun } from '../run/runWait'
import { TERMINAL_RUN_STATUSES, type RunRecord, type RunStatus, type ThreadEvent } from '../run/types'
import type { MessageRow } from '../run/mcp/appTools/messageRows'
import type { GitStatusSnapshot, ThreadActivityState } from '../../shared/types'
import { archivedAtOf } from '../../shared/archivedAt'
import { computerFailureLine, isUnreachedCode, notUsedMessage } from '../../shared/bridge/computerErrors'

/**
 * The thread tools on a thread of another of the user's computers (issue #1160): `thread_read`, `thread_wait`,
 * `thread_send`, `thread_stop` and `thread_archive` with a qualified id (`<node>:<id>`), `thread_list` and
 * `thread_search` with `computer`, and the Stop a person's Stop (or the deletion or expiry) of a launcher sends there.
 *
 * - **Which threads.** `reach` is the one place that decides. A thread `remote_launches` records as launched by the
 *   calling thread or a thread of its lineage is reached as before. Any other thread there is reached when agents here
 *   may work on that computer (`computerRefusal`): read as that computer shares it, and changed only by a marked call
 *   that computer decides by the reach its person gave this one ("Agents on … may change"). A refusal names why; never
 *   a bare not-found.
 * - **Calls.** Every call is a routed call through Bridge (`RoutedClient`), the writes marked as the calling agent's.
 *   The client alone decides whether it goes (the computer's status: a computer connecting is waited for, an offline one
 *   refused at once), and owns its deadlines and its retries after a lost link. A refusal names which it was (offline,
 *   needs an update, not shared, outdated, not allowed) from the call's own failure, never from a status read here.
 * - **Ids.** Results are named the way this computer names things before a tool sees them: that computer's threads
 *   qualified, this computer's own plain, and an agent sender (`origin.from`) named by its thread on its computer.
 * - **Stops.** A Stop that cannot be delivered is kept in its row (`remote_launches.stop_*`), survives a restart and is
 *   sent once that computer answers, however long that takes; it is given up only when that computer is no longer one of
 *   the user's computers. The launcher's transcript says when it is still on its way.
 */

/** How long a search waits for the computer (reaching it, then its answer) before it is named as not searched. */
export const SEARCH_MS = 10_000
/** Without `runs.wait`, how often a wait asks the run's status. */
export const REMOTE_WAIT_POLL_MS = 4_000
/**
 * The deadline a kept Stop records (`stop_deadline`), for an older version that reads it. This one keeps the Stop until it
 * is delivered, or that computer is no longer one of the user's computers.
 */
export const REMOTE_STOP_DEADLINE_MS = 24 * 60 * 60_000

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const codeOf = (error: unknown): string => (error instanceof DomainRpcError ? error.code : (error as { code?: unknown } | null)?.code === undefined ? 'remote_error' : String((error as { code: unknown }).code))
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** A thread on another computer the caller may reach, or why not. */
export type RemoteReach =
  /** `record`: this thread (or its lineage) launched it there; absent for any other thread there. */
  | { ok: true; record?: RemoteLaunchRecord; node: string; remoteThreadId: string; computer: string; threadId: string }
  | { ok: false; code: string; message: string; computer?: string }

/** A computer the caller may list and search now, or why not. */
export type RemoteComputerReach =
  | { ok: true; node: string; computer: string; status: ComputerStatusKind }
  | { ok: false; code: string; message: string; computer?: string; computers?: Array<{ id: string; name: string }> }


/**
 * The refusal while this computer cannot read the list of the user's other computers (`RemoteComputersPort.computers`
 * undefined): never taken as a list with none of them.
 */
export const COMPUTERS_UNREADABLE = {
  code: 'computers_unreadable',
  message: "This computer can't read the list of your other computers right now (Settings → Devices), so it can't tell which one that is. Try again shortly."
} as const

/** One thread of `threads.list` there, its ids named the way this computer names things. */
export interface RemoteListedThread {
  id: string
  name: string
  projectId?: string | null
  startedAt?: string | null
  updatedAt: string
  archivedAt?: string | null
  parentThreadId?: string
  subagent: boolean
  /** That computer says an agent of this computer started it there (any thread of this computer, not only the caller's). */
  startedByAgentHere: boolean
  /** The caller, or a thread of its lineage, launched it there (`remote_launches`). */
  launchedByYou: boolean
}

/** What a search there found, or why that computer was not searched. */
export type RemoteSearchResult =
  | { searched: true; results: Array<Record<string, unknown>> }
  | { searched: false; code: string; message: string }

export type RemoteTarget = Extract<RemoteReach, { ok: true }>

/** A refusal the tool returns as it is: its code says which reason it was, its message names the computer. */
export class RemoteThreadRefusal extends DomainRpcError {
  constructor(code: string, message: string, readonly computer?: string, details?: Record<string, unknown>) {
    super(code, message, { ...(computer ? { computer } : {}), ...(details ?? {}) })
  }
}

/** A write that computer may or may not have done: never reported as done or as failed. */
export interface RemoteUncertain {
  status: 'uncertain'
  computer: string
  message: string
}

export type RemoteWaitResult = RunWaitReply & {
  /** How the wait learned it: `runs.wait` there, or asking the run's status every few seconds (an older computer). */
  via: 'wait' | 'poll'
  /** The caller's own run ended (or its call was cancelled) before the wait did. */
  callerEnded?: true
}

export interface RemoteLaunchedThreadsDeps {
  records: RemoteLaunchRecords
  /** The Bridge side; undefined while Bridge is off. */
  port: () => RemoteComputersPort | undefined

  /** Whether a thread of the caller's lineage is `launcherThreadId` (the caller itself, an ancestor or a descendant). */
  related: (callerThreadId: string, launcherThreadId: string) => boolean
  /** Whether the thread is private (it stays on this computer). */
  localOnly: (threadId: string) => boolean

  /**
   * The thread on `node` that a subagent of this computer runs in, when `threadId` is that subagent's id here (the
   * childThreadId its parent knows it by). Undefined for any other id.
   */
  remoteSubagentThread?: (node: string, threadId: string) => string | undefined
  /** A note in the launcher's transcript; skipped for a launcher that is gone. */
  note: (launcherThreadId: string, text: string) => void
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** How often kept Stops are tried again (default 5 s). */
  stopPollMs?: number
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms).unref?.())

/**
 * A refusal for a failed call, named for which reason it was: offline, not sharing its threads with this computer,
 * outdated, not letting this computer's agents work there, or the thread gone there. Any other code is that computer's own.
 *
 * That computer answers `thread_not_found` alike for a thread it never had, one it keeps private and one deleted there.
 * For a thread `known` to have been there (one this computer launched, or followed after a message reached it) it is
 * `remote_thread_gone`: it is no longer shared with this computer, deleted there or made private, which this computer
 * cannot tell apart; what follows it (a watch, a stand-in's archive) ends as for a deleted thread. Otherwise it is
 * `remote_thread_not_found`, which says no more.
 */
export function remoteReachRefusal(error: unknown, computer: string, what: string, options: { known?: boolean } = {}): RemoteThreadRefusal {
  const code = codeOf(error)
  const message = messageOf(error)
  switch (code) {
    case 'computer_offline':
    case 'computer_connecting':
    case 'peer_offline':
    case 'route_unreachable':
    case 'bridge_off':
      return new RemoteThreadRefusal('computer_offline', `${computerFailureLine('offline', computer)}, so ${what} did not reach it.`, computer)
    case 'computer_needs_update':
      // Cut off for its version until one of the two computers is updated; its message says which.
      return new RemoteThreadRefusal('computer_needs_update', `${message} ${what[0]!.toUpperCase()}${what.slice(1)} did not reach it.`, computer)
    case 'computer_not_used':
      // Paired one way: it uses this computer, and this one never calls it until the person turns the other direction on.
      return new RemoteThreadRefusal('computer_not_used', `${notUsedMessage(computer)} ${what[0]!.toUpperCase()}${what.slice(1)} did not reach it.`, computer)
    case 'computer_forbidden': {
      // Why it refused (it blocked this device, turned sharing off), for a settle notice that says so.
      const reason = error instanceof DomainRpcError && isRecord(error.details) && typeof error.details.reason === 'string' ? error.details.reason : undefined
      return new RemoteThreadRefusal('computer_not_shared', `${computer} does not share its threads with this computer (${message}), so ${what} did not reach it.`, computer, reason ? { reason } : undefined)
    }
    case 'computer_outdated':
      return new RemoteThreadRefusal('computer_outdated', `Update Mousse on ${computer}: it is too old for ${what} from an agent on this computer.`, computer)
    case 'agent_reach': {
      // That computer's person decided it, for this device: told as such, with where it is changed, and never retried.
      // The reach is in the refusal's details; a computer from before it says so only in words.
      const given = isRecord((error as { details?: unknown }).details) ? (error as { details: Record<string, unknown> }).details.reach : undefined
      const reach = given === 'none' || given === 'launched' ? given : /work here/.test(message) ? 'none' : 'launched'
      const limit = reach === 'none'
        ? `the person on ${computer} does not let this computer's agents change any thread there`
        : `the person on ${computer} lets this computer's agents change only the threads they started there`
      return new RemoteThreadRefusal(
        'outside_agent_reach',
        `${what[0]!.toUpperCase()}${what.slice(1)} was refused: ${limit}, so nothing was changed. This is their choice; do not try again. They can change it on ${computer} in Settings → Devices, under this computer's limits ("Agents on … may change": All threads). Tell the user, or ask them to make the change themselves.`,
        computer,
        { reach }
      )
    }
    case 'thread_not_found':
      if (options.known === false)
        return new RemoteThreadRefusal('remote_thread_not_found', `${computer} has no thread by that id that it shares with this computer: it may be private there, deleted, or on another of the user's computers.`, computer)
      return new RemoteThreadRefusal('remote_thread_gone', `${computer} no longer shares this thread with this computer: it was deleted there, or made private there.`, computer)
    case 'deadline_exceeded':
      return new RemoteThreadRefusal('computer_slow', `${computer} did not answer ${what} in time; it is connected, so try again in a moment.`, computer)
    default:
      return new RemoteThreadRefusal(code, message || `${computer} refused ${what}.`, computer)
  }
}

/** A message that computer took. */
export type RemoteSent = { status: 'sent'; runId?: string; queued: boolean; replayed: boolean; mode?: string }
/** A message that computer keeps at its chain's limit for a person there to Continue or Stop (issue #2045). */
export type RemoteHeld = { status: 'held'; holdId: string; replayed: boolean; joined?: true; note: string }
/** What became of a held message there (`ROUTED_HELD_SEND_METHOD`): sent by Continue, still held, stopped, failed, or unknown. */
export type RemoteHeldState =
  | { status: 'sent'; runId?: string; queued: boolean }
  | { status: 'held'; holdId: string }
  | { status: 'stopped' }
  | { status: 'failed'; reason: string }
  | { status: 'unknown' }

export class RemoteLaunchedThreads {
  private timer: ReturnType<typeof setTimeout> | undefined
  private passing: Promise<void> | undefined
  /** No pass runs by itself until `start`; `pass` still runs when called (a test, a restart's first pass). */
  private started = false
  private closed = false

  constructor(private readonly deps: RemoteLaunchedThreadsDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private sleep(ms: number): Promise<void> {
    return (this.deps.sleep ?? defaultSleep)(ms)
  }

  /** Starts delivering kept Stops (boot, or Bridge coming up). */
  start(): void {
    this.started = true
    this.closed = false
    this.kick()
  }

  close(): void {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  /** Waits for a pass under way (tests). */
  async settled(): Promise<void> {
    while (this.passing) await this.passing
  }

  // ------------------------------------------------------------------ reach

  /**
   * Whether `callerThreadId` may reach `threadId`, a qualified id. The one place that decides it:
   * - a thread `remote_launches` says the caller, or a thread of its lineage, launched there (`record` set);
   * - any other thread of a computer agents here may work on now (`computerRefusal`), with no `record`. What it may
   *   change there that computer decides at each marked call; what it reads is what that computer shares with this one.
   */
  reach(callerThreadId: string, threadId: string): RemoteReach {
    const parsed = parseQualifiedId(threadId)
    if (!parsed) return { ok: false, code: 'invalid_thread_id', message: `${threadId} does not name a thread on another computer.` }
    // A remote subagent named by its id here (its childThreadId with that computer's id) means its thread there.
    const there = this.deps.remoteSubagentThread?.(parsed.node, parsed.id)
    const ref = there ? { ...parsed, id: there } : parsed
    const port = this.deps.port()
    const self = port?.self?.()
    if (self && ref.node === self) return { ok: false, code: 'invalid_thread_id', message: `That thread is on this computer: use its own id, ${ref.id}.` }
    const found = this.deps.records.getByRemoteThread(ref.node, ref.id)
    const listed = port?.computers()?.find((entry) => entry.node === ref.node)
    const computer = found?.computerName ?? listed?.name ?? 'that computer'
    if (this.deps.localOnly(callerThreadId))
      return { ok: false, code: 'private_thread', message: 'This is a private thread: it stays on this computer, so it cannot reach threads on other computers.', computer }
    const record = found && this.deps.related(callerThreadId, found.launcherThreadId) ? found : undefined
    if (record) {
      if (record.state === 'abandoned')
        return { ok: false, code: 'launch_abandoned', message: `The launch of «${record.title}» on ${computer} was given up (${record.lastError ?? 'refused'}); the thread there was archived.`, computer }
      return { ok: true, record, node: ref.node, remoteThreadId: ref.id, computer, threadId: qualifyId(ref.node, ref.id) }
    }
    // A device list that cannot be read is not a list without that computer: say so, never "not one of yours".
    if (!listed && !found && port?.computers() === undefined) return { ok: false, ...COMPUTERS_UNREADABLE, computer }
    if (!listed && !found)
      return { ok: false, code: 'unknown_computer', message: `${ref.node} is not one of the user's other computers (computer_list names them), so thread ${threadId} cannot be reached.` }
    const refused = this.computerRefusal(callerThreadId, ref.node, computer)
    if (refused) return { ok: false, ...refused, computer }
    return { ok: true, node: ref.node, remoteThreadId: ref.id, computer, threadId: qualifyId(ref.node, ref.id) }
  }

  /** Whether the thread is private, by itself or by the thread its tree started from (`isLocalOnlyThread`). */
  localOnly(threadId: string): boolean {
    return this.deps.localOnly(threadId)
  }

  /** This computer's node, when it has one: an id qualified with it names a thread here. */
  self(): string | undefined {
    return this.deps.port()?.self?.()
  }

  /**
   * A thread here as its link names it, so the link still finds it when it is read on another computer: qualified with
   * this computer while it has another of the user's computers, else its plain id. A qualified id stays as it is.
   */
  homeId(threadId: string): string {
    const self = parseQualifiedId(threadId) || !this.paired() ? undefined : this.self()
    return self ? qualifyId(self, threadId) : threadId
  }

  /** Whether this computer has its node and another of the user's computers now. */
  paired(): boolean {
    const port = this.deps.port()
    const self = port?.self?.()
    return Boolean(self && port?.computers()?.some((entry) => entry.node !== self))
  }

  /**
   * Where the user's other computers list a thread whose id there is `id` (a plain link written on one of them), from
   * the lists they share with this one: nothing is asked of any computer, and no private thread of theirs is listed.
   */
  homes(id: string): Array<{ threadId: string; computer: string }> {
    const port = this.deps.port()
    if (!port?.locate || parseQualifiedId(id)) return []
    let found: string[]
    try {
      found = port.locate(id)
    } catch {
      return []
    }
    const computers = port.computers()
    return found.flatMap((threadId) => {
      const ref = parseQualifiedId(threadId)
      if (!ref || ref.id !== id) return []
      return [{ threadId, computer: computers?.find((entry) => entry.node === ref.node)?.name ?? 'that computer' }]
    })
  }

  /**
   * Why the caller may not work on `node` beyond the threads it launched there, read at every call: a private caller,
   * or a computer paired one way that this one never calls (`not_used`). Anything else is that computer's to decide,
   * by the access level it gives this one and its agent reach.
   */
  private computerRefusal(callerThreadId: string, node: string, computer: string): { code: string; message: string } | undefined {
    if (this.deps.localOnly(callerThreadId))
      return { code: 'private_thread', message: 'This is a private thread: it stays on this computer, so it cannot reach threads on other computers.' }
    if (this.deps.port()?.computers()?.find((entry) => entry.node === node)?.status === 'not_used')
      return { code: 'computer_not_used', message: notUsedMessage(computer) }
    return undefined
  }

  /**
   * `thread_list` and `thread_search` with `computer`: the computer `ref` names (a name or id from `computer_list`), as
   * the caller may list and search it now, or why not.
   */
  computerFor(callerThreadId: string, ref: string): RemoteComputerReach {
    const port = this.deps.port()
    if (!port) return { ok: false, code: 'remote_unavailable', message: 'Threads on other computers need Mousse to be connected to your other computers (Settings → Devices).' }
    const listed = port.computers()
    if (!listed) return { ok: false, ...COMPUTERS_UNREADABLE }
    const computers = listed
    const wanted = ref.trim()
    const byNode = computers.find((entry) => entry.node === wanted)
    const byName = computers.filter((entry) => entry.name.trim().toLowerCase() === wanted.toLowerCase())
    if (!byNode && byName.length > 1)
      return { ok: false, code: 'ambiguous_computer', message: `Several of the user's computers are called "${wanted}"; name one by its id from computer_list.`, computers: byName.map(({ node, name }) => ({ id: node, name })) }
    const found = byNode ?? byName[0]
    if (!found) {
      const names = computers.filter((entry) => entry.status !== 'not_used').map((entry) => entry.name)
      return { ok: false, code: 'unknown_computer', message: names.length ? `No computer is called "${wanted}". The user's other computers: ${names.join(', ')}.` : 'This computer is not connected to any other computer of the user.' }
    }
    const refused = this.computerRefusal(callerThreadId, found.node, found.name)
    if (refused) return { ok: false, ...refused, computer: found.name }
    return { ok: true, node: found.node, computer: found.name, status: found.status }
  }


  // ------------------------------------------------------------------ calls

  /**
   * One routed call. Whether it goes, how long it may wait for the computer, its deadline and its retry after a lost link
   * are the routed client's; a write carries `idem`, so a retry never acts twice there. `signal` is this caller's own
   * give-up (a search's deadline, the caller's run ending).
   */
  private async call(
    target: { node: string; computer: string },
    method: string,
    params: Record<string, unknown>,
    options: { idem?: string; what: string; signal?: AbortSignal }
  ): Promise<unknown> {
    const port = this.deps.port()
    if (!port) throw new RemoteThreadRefusal('computer_offline', `Connecting to your other computers is turned off on this computer, so ${options.what} did not reach ${target.computer}.`, target.computer)
    return port.call(target.node, method, params, { ...(options.idem ? { idem: options.idem } : {}), ...(options.signal ? { signal: options.signal } : {}) })
  }

  /** The versions of the routed rows `node` takes, as the routed client keeps them for its session (never a probe of its own). */
  private async versions(node: string, signal?: AbortSignal): Promise<Record<string, number> | undefined> {
    return this.deps.port()?.versions?.(node, signal)
  }

  /** A result named as this computer names things: that computer's threads qualified, this computer's own plain. */
  private named(node: string, method: string, value: unknown): unknown {
    const self = this.deps.port()?.self?.()
    const names = this.deps.port()?.names?.(node)
    return localized(qualifyRoutedResult(method, value, { node, ...(self ? { self } : {}), ...(names ? { names } : {}) }), self)
  }

  /**
   * This computer and `node`, for `text` sent there: how `node` names computers is read first, and again when they lack a
   * computer `text` names (`outgoingMessageText`).
   */
  private async sendContext(node: string, text: string): Promise<QualifyContext> {
    const port = this.deps.port()
    const self = port?.self?.()
    const names = await port?.namesFor?.(node, text)
    return { node, ...(self ? { self } : {}), ...(names ? { names } : {}) }
  }

  private async read(target: Pick<RemoteTarget, 'node' | 'computer' | 'remoteThreadId' | 'record'>, method: string, params: Record<string, unknown>, what: string, options: { signal?: AbortSignal; known?: boolean } = {}): Promise<{ value: unknown }> {
    try {
      const result = await this.call(target, method, { threadId: target.remoteThreadId, ...params }, { what, ...(options.signal ? { signal: options.signal } : {}) })
      return { value: this.named(target.node, method, result) }
    } catch (error) {
      throw remoteReachRefusal(error, target.computer, what, { known: options.known ?? true })
    }
  }

  /**
   * One read of the thread there, named as this computer names things; a failure is the refusal that says why. The
   * settle notice's follower finds a watched message with it (`runs.list`, `runs.get`, `queue.list`).
   */
  async readThread(target: Pick<RemoteTarget, 'node' | 'computer' | 'remoteThreadId'>, method: string, params: Record<string, unknown>, what: string, signal?: AbortSignal): Promise<unknown> {
    return (await this.read(target, method, params, what, signal ? { signal } : {})).value
  }

  /**
   * `terminal_read` of a thread there: that computer's own read of the thread's terminals (`pty.agentRead`, behind its
   * terminal switch for this computer), its secrets hidden there; the ids in it come back qualified. A computer too old
   * for it is refused as needing an update.
   */
  async terminals(target: RemoteTarget, args: { terminalId?: string; lines?: number; before?: number }): Promise<{ read: Record<string, unknown>; isError?: true }> {
    let value: unknown
    try {
      value = (await this.read(target, 'pty.agentRead', args, 'reading its terminals', { known: Boolean(target.record) })).value
    } catch (error) {
      // That computer could not read its own secrets, so it sent nothing rather than output it could not check.
      if (error instanceof RemoteThreadRefusal && error.code === 'secrets_unreadable')
        throw new RemoteThreadRefusal('secrets_unreadable', `${target.computer} can't check its saved secrets right now, so it won't send its terminal output.`, target.computer)
      throw error
    }
    if (!isRecord(value) || !isRecord(value.read)) throw new RemoteThreadRefusal('remote_error', `${target.computer} sent a terminal read this computer cannot read.`, target.computer)
    return { read: value.read, ...(value.isError === true ? { isError: true as const } : {}) }
  }

  // ------------------------------------------------------------------ reading

  /** `thread_read` view `events`: one page of the run events there, `limit` at most (the tool's own page). */
  async events(target: RemoteTarget, page: { afterSeq: number; limit: number }): Promise<{ events: ThreadEvent[]; maxSeq: number }> {
    const { value } = await this.read(target, 'runs.events', { afterSeq: page.afterSeq, limit: page.limit }, 'reading the thread', { known: Boolean(target.record) })
    const events = isRecord(value) && Array.isArray(value.events) ? (value.events as ThreadEvent[]) : []
    const maxSeq = isRecord(value) && typeof value.maxSeq === 'number' ? value.maxSeq : events.at(-1)?.seq ?? page.afterSeq
    return { events, maxSeq }
  }

  /**
   * `thread_read` view `messages`: the rows of one page, built there from `afterIndex` with each text cut to the tool's
   * limit, so only what the tool returns crosses.
   */
  async messages(target: RemoteTarget, page: { afterIndex: number; limit: number; textOffset: number; textMax: number }): Promise<{ messages: MessageRow[]; total: number }> {
    const { value } = await this.read(target, 'thread.messages', {
      index: page.afterIndex,
      limit: page.limit,
      ...(page.textOffset > 0 ? { textOffset: page.textOffset } : {}),
      textMax: Math.min(page.textMax, ROUTED_AGENT_READ.textMax)
    }, 'reading its messages', { known: Boolean(target.record) })
    const raw = isRecord(value) && Array.isArray(value.messages) ? value.messages : []
    const messages = raw.filter(isRecord).map(({ content, ...row }) => ({ ...row, text: typeof content === 'string' ? content : '' }) as unknown as MessageRow)
    return { messages, total: isRecord(value) && typeof value.total === 'number' ? value.total : messages.length }
  }

  /**
   * `thread_read` view `summary`: the thread record there (`threads.get`) and its newest runs (`runs.list`), one after the
   * other: a summary holds at most one of the link's few streams at a time, so it never fills them by itself, and a thread
   * that computer does not have costs one call.
   */
  async summary(target: RemoteTarget): Promise<{ thread: Record<string, unknown>; runs: Array<Record<string, unknown>> }> {
    const known = Boolean(target.record)
    const got = await this.read(target, 'threads.get', {}, 'reading the thread', { known })
    const listed = await this.read(target, 'runs.list', { limit: 20 }, 'reading its runs', { known })
    const thread = isRecord(got.value) && isRecord(got.value.thread) ? got.value.thread : {}
    const runs = isRecord(listed.value) && Array.isArray(listed.value.runs) ? listed.value.runs.filter(isRecord) : []
    return { thread, runs }
  }

  /**
   * `git_status` with a thread there: the Git panel's own read of its checkout (`git.status`), so that computer applies
   * the same device access and folder rules as for its Git panel seen from here.
   */
  async gitStatus(target: RemoteTarget): Promise<GitStatusSnapshot> {
    const { value } = await this.read(target, 'git.status', {}, 'reading its Git status', { known: Boolean(target.record) })
    if (!isRecord(value) || !isRecord(value.status)) throw new RemoteThreadRefusal('remote_error', `${target.computer} sent a Git status this computer cannot read.`, target.computer)
    return value.status as unknown as GitStatusSnapshot
  }

  /** `git_diff` with a thread there: the Git panel's diff of one file of its checkout (`git.diff`). */
  async gitDiff(target: RemoteTarget, path: string, staged: boolean): Promise<string> {
    const { value } = await this.read(target, 'git.diff', { path, ...(staged ? { staged: true } : {}) }, 'reading its Git diff', { known: Boolean(target.record) })
    return isRecord(value) && typeof value.diff === 'string' ? value.diff : ''
  }

  /**
   * A schedule tool on the jobs of a computer there (`schedule_*` with `computer`, or a job's qualified id): a marked
   * `scheduled.*` call (`ROUTED_AGENT_SCHEDULE_METHODS`). That computer runs its own schedule tool for the agent, with the
   * rules an agent has there, and answers what that tool returns, its thread, project and job ids qualified here. A
   * computer from before it is refused as outdated before anything is sent. A change whose answer the link lost is
   * `uncertain`; the same `idem` learns what became of it and never acts twice.
   */
  async schedule(
    target: { node: string; computer: string },
    method: string,
    params: Record<string, unknown>,
    options: { mark: RoutedAgentMark; idem?: string }
  ): Promise<{ status: 'done'; value: Record<string, unknown> } | RemoteUncertain> {
    const what = method === 'scheduled.list' ? 'the list of its scheduled jobs' : 'the change to its scheduled jobs'
    let result: unknown
    try {
      result = await this.call(target, method, { ...params, [ROUTED_AGENT_KEY]: options.mark }, { ...(options.idem ? { idem: options.idem } : {}), what })
    } catch (error) {
      if (error instanceof RemoteThreadRefusal) throw error
      const code = codeOf(error)
      if (method !== 'scheduled.list' && (code === 'outcome_uncertain' || code === 'cancelled'))
        return { status: 'uncertain', computer: target.computer, message: `${target.computer} has not confirmed ${what}. Call the tool again with the same clientRequestId to learn what became of it; it never acts twice there.` }
      throw remoteReachRefusal(error, target.computer, what)
    }
    const named = this.named(target.node, method, result)
    if (!isRecord(named)) throw new RemoteThreadRefusal('remote_error', `${target.computer} sent an answer this computer cannot read.`, target.computer)
    const self = this.deps.port()?.self?.()
    // A job's id and the thread that made it, named as this computer names them: that computer's qualified, this one's plain.
    const idHere = (id: unknown): unknown => {
      if (typeof id !== 'string') return id
      const qualified = ensureQualified(target.node, id)
      const ref = parseQualifiedId(qualified)
      return ref && self && ref.node === self ? ref.id : qualified
    }
    const job = (row: unknown): unknown => (isRecord(row) ? { ...row, ...(row.id !== undefined ? { id: ensureQualified(target.node, String(row.id)) } : {}), ...(row.createdByThread !== undefined ? { createdByThread: idHere(row.createdByThread) } : {}) } : row)
    return {
      status: 'done',
      value: {
        ...named,
        ...(named.job !== undefined ? { job: job(named.job) } : {}),
        ...(Array.isArray(named.jobs) ? { jobs: named.jobs.map(job) } : {})
      }
    }
  }

  // ------------------------------------------------------------------ waiting

  /**
   * `thread_wait`: waits up to `timeoutMs` for the run (`runId`, else the one active or paused now) to end there, or to
   * wait on a person there. On a computer that has `runs.wait` it waits there, 40 s at a time; on an older one it asks the
   * run's status every few seconds. A thread with a run preparing or a message waiting in its queue is never idle.
   *
   * Also the follower a watch on a thread there uses (`notify` across computers): call it until it returns `finished`, or
   * `needs_input` the first time. `known: false`: a thread nothing here launched or sent to (`remoteReachRefusal`).
   */
  async follow(target: Pick<RemoteTarget, 'node' | 'computer' | 'remoteThreadId'>, request: { runId?: string; timeoutMs: number; signal?: AbortSignal; known?: boolean }): Promise<RemoteWaitResult> {
    const until = this.now() + request.timeoutMs
    let runId = request.runId
    let continuedFrom: string | undefined
    let via: RemoteWaitResult['via'] = 'wait'
    let last: RunWaitReply | undefined
    for (;;) {
      if (request.signal?.aborted) return { ...(last ?? { status: 'timeout' }), via, callerEnded: true }
      const left = until - this.now()
      if (left <= 0) return { ...(last ?? {}), status: 'timeout', via }
      let reply: RunWaitReply
      try {
        const waited = await this.waitOnce(target, { ...(runId ? { runId } : {}), timeoutMs: Math.min(left, ROUTED_RUN_WAIT_MAX_MS), ...(request.signal ? { signal: request.signal } : {}) })
        via = waited.via
        reply = waited.reply
      } catch (error) {
        if (request.signal?.aborted) return { ...(last ?? { status: 'timeout' }), via, callerEnded: true }
        throw remoteReachRefusal(error, target.computer, 'the wait', { known: request.known ?? true })
      }
      if (reply.continuedFrom) continuedFrom ??= reply.continuedFrom
      if (reply.run?.runId) runId = reply.run.runId
      last = { ...reply, ...(continuedFrom ? { continuedFrom } : {}) }
      if (reply.status !== 'timeout') return { ...last, via }
    }
  }

  /** One wait of at most 40 s: `runs.wait` there, or a poll of its status on a computer without it. */
  private async waitOnce(target: Pick<RemoteTarget, 'node' | 'computer' | 'remoteThreadId'>, request: { runId?: string; timeoutMs: number; signal?: AbortSignal }): Promise<{ reply: RunWaitReply; via: RemoteWaitResult['via'] }> {
    const port = this.deps.port()
    if (!port) throw new DomainRpcError('bridge_off', 'Connecting to your other computers is turned off on this computer.')
    const versions = await this.versions(target.node, request.signal)
    if (versions?.['runs.wait'] !== undefined) {
      const result = await this.call(target, 'runs.wait', {
        threadId: target.remoteThreadId,
        ...(request.runId ? { runId: request.runId } : {}),
        timeoutMs: request.timeoutMs
      }, { what: 'the wait', ...(request.signal ? { signal: request.signal } : {}) })
      return { reply: this.named(target.node, 'runs.wait', result) as RunWaitReply, via: 'wait' }
    }
    return { reply: await this.pollOnce(target, request), via: 'poll' }
  }

  /**
   * A wait on a computer that has no `runs.wait`: the run's status every `REMOTE_WAIT_POLL_MS`, until it ends, waits on a
   * person, or `timeoutMs` passes. The final text is not read here (that computer's messages hold it).
   */
  private async pollOnce(target: Pick<RemoteTarget, 'node' | 'computer' | 'remoteThreadId'>, request: { runId?: string; timeoutMs: number; signal?: AbortSignal }): Promise<RunWaitReply> {
    const until = this.now() + request.timeoutMs
    let runId = request.runId
    const ask = async (method: string, params: Record<string, unknown>): Promise<unknown> =>
      this.named(target.node, method, await this.call(target, method, { threadId: target.remoteThreadId, ...params }, { what: 'the wait', ...(request.signal ? { signal: request.signal } : {}) }))
    for (;;) {
      let run: RunRecord | undefined
      if (runId) {
        const got = await ask('runs.get', { runId })
        run = isRecord(got) && isRecord(got.run) ? (got.run as unknown as RunRecord) : undefined
        // A run a pause handed on: the run that continues it answers.
        if (run && TERMINAL_RUN_STATUSES.has(run.status) && (run.outcome?.pause?.endedBy === 'resume' || run.outcome?.pause?.endedBy === 'resume_now')) {
          const listed = await ask('runs.list', { limit: 20 })
          const next = (isRecord(listed) && Array.isArray(listed.runs) ? (listed.runs as RunRecord[]) : []).find((entry) => entry.outcome?.continuationOf === run!.runId)
          if (next) {
            runId = next.runId
            continue
          }
        }
      } else {
        const listed = await ask('runs.list', { limit: 5 })
        const runs = isRecord(listed) && Array.isArray(listed.runs) ? (listed.runs as RunRecord[]) : []
        run = runs.find((entry) => !TERMINAL_RUN_STATUSES.has(entry.status) && entry.status !== 'queued') ?? runs.find((entry) => entry.status === 'queued')
        if (run && run.status !== 'queued') runId = run.runId
      }
      if (run && TERMINAL_RUN_STATUSES.has(run.status)) return { status: 'finished', run: runView(run) }
      const pending = await ask('orchestrator.pendingQuestions', {})
      const requests = isRecord(pending) && Array.isArray(pending.pending) ? pending.pending.length : 0
      if (run && requests > 0) return { status: 'needs_input', run: runView(run), needsInput: { requests } }
      let queued = 0
      if (!run) {
        const queue = await ask('queue.list', {})
        queued = isRecord(queue) && Array.isArray(queue.items) ? queue.items.length : 0
        if (queued === 0) return { status: 'idle', ...(requests > 0 ? { needsInput: { requests } } : {}) }
      }
      const left = until - this.now()
      if (left <= 0 || request.signal?.aborted)
        return run ? { status: 'timeout', run: runView(run), ...(run.status === 'queued' ? { pending: 'preparing' as const } : {}) } : { status: 'timeout', pending: 'queued_message' }
      await this.sleep(Math.min(REMOTE_WAIT_POLL_MS, left))
    }
  }

  // ------------------------------------------------------------------ messaging

  /**
   * `thread_send`: a marked `orchestrator.send` there, keyed by the caller's request key, so a retry reaches the first
   * send and never makes a second run. A send that computer may or may not have taken is `uncertain`. With the sender's
   * `chain`, a message past the limit is held there for a person (`held`, issue #2045); without it, it is refused.
   */
  async send(target: RemoteTarget, input: { content: string }, options: { clientRequestId: string; mark: RoutedAgentMark; bot?: RoutedAgentBot; chain?: string }): Promise<RemoteSent | RemoteHeld | RemoteUncertain> {
    // A later message from here is new work: a Stop still on its way there from before must not end it.
    if (target.record?.stop?.state === 'pending') this.deps.records.settleStop(target.record.creationKey, target.record.stop.key, 'expired', 'A later message from this computer superseded it.')
    let result: unknown
    try {
      result = await this.call(target, 'orchestrator.send', {
        threadId: target.remoteThreadId,
        content: outgoingMessageText(input.content, await this.sendContext(target.node, input.content)),
        clientRequestId: options.clientRequestId,
        // A personal bot's message: that computer shows its name and face (one from before it, the agent label).
        ...(options.bot ? { [ROUTED_AGENT_BOT_KEY]: options.bot } : {}),
        // A computer from before it drops it (`ROUTED_DROPPABLE_KEYS`), and refuses past the limit as it always did.
        ...(options.chain ? { [ROUTED_AGENT_CHAIN_KEY]: options.chain } : {}),
        [ROUTED_AGENT_KEY]: options.mark
      }, { idem: options.clientRequestId, what: 'the message' })
    } catch (error) {
      if (codeOf(error) === 'outcome_uncertain' || codeOf(error) === 'cancelled')
        return { status: 'uncertain', computer: target.computer, message: `${target.computer} has not confirmed the message. Call thread_send again with the same clientRequestId to learn what became of it; it is never sent twice.` }
      throw remoteReachRefusal(error, target.computer, 'the message', { known: Boolean(target.record) })
    }
    const sent = isRecord(result) ? result : {}
    if (sent.status === 'held' && typeof sent.holdId === 'string')
      return { status: 'held', holdId: sent.holdId, replayed: sent.replayed === true, ...(sent.joined === true ? { joined: true as const } : {}), note: typeof sent.note === 'string' ? sent.note : '' }
    return {
      status: 'sent',
      ...(typeof sent.runId === 'string' ? { runId: sent.runId } : {}),
      queued: sent.queued === true,
      replayed: sent.replayed === true,
      ...(typeof sent.mode === 'string' ? { mode: sent.mode } : {})
    }
  }

  /**
   * What became of a message from here that computer held for a person (issue #2045), sent with `clientRequestId`: a read
   * marked as the agent's, so that computer looks it up under this computer's own name. A failure is the refusal that
   * says why (an older computer: `computer_outdated`).
   */
  async heldSend(target: Pick<RemoteTarget, 'node' | 'computer' | 'remoteThreadId'>, clientRequestId: string, mark: RoutedAgentMark, signal?: AbortSignal): Promise<RemoteHeldState> {
    let result: unknown
    try {
      result = await this.call(target, ROUTED_HELD_SEND_METHOD, { threadId: target.remoteThreadId, clientRequestId, [ROUTED_AGENT_KEY]: mark }, { what: 'reading what became of the message', ...(signal ? { signal } : {}) })
    } catch (error) {
      throw remoteReachRefusal(error, target.computer, 'reading what became of the message')
    }
    const state = isRecord(result) ? result : {}
    switch (state.status) {
      case 'sent':
        return { status: 'sent', ...(typeof state.runId === 'string' ? { runId: state.runId } : {}), queued: state.queued === true }
      case 'held':
        return { status: 'held', holdId: typeof state.holdId === 'string' ? state.holdId : '' }
      case 'stopped':
        return { status: 'stopped' }
      case 'failed':
        return { status: 'failed', reason: typeof state.reason === 'string' ? state.reason : 'it could not be sent' }
      default:
        return { status: 'unknown' }
    }
  }

  /** A note (`thread_send` intent note): a marked `orchestrator.steer` there. What the owner refuses is thrown with its code. */
  async steer(target: RemoteTarget, runId: string, text: string, options: { clientRequestId: string; mark: RoutedAgentMark }): Promise<{ status: 'accepted'; runId: string } | { status: 'ignored'; reason: string; runId?: string } | RemoteUncertain> {
    let result: unknown
    try {
      result = await this.call(target, 'orchestrator.steer', {
        threadId: target.remoteThreadId,
        text: outgoingMessageText(text, await this.sendContext(target.node, text)),
        runId,
        clientRequestId: options.clientRequestId,
        [ROUTED_AGENT_KEY]: options.mark
      }, { idem: options.clientRequestId, what: 'the steer' })
    } catch (error) {
      const code = codeOf(error)
      if (code === 'outcome_uncertain' || code === 'cancelled')
        return { status: 'uncertain', computer: target.computer, message: `${target.computer} has not confirmed the steer. Call thread_send again with the same clientRequestId to learn what became of it; it is never sent twice.` }
      if (code === 'run_not_found') return { status: 'ignored', reason: 'run_not_found', runId }
      // A refusal of that computer about the run or the thread (a looser run, a question waiting) keeps its own code and details.
      if (error instanceof DomainRpcError && !isUnreachedCode(code) && !['computer_forbidden', 'computer_outdated', 'computer_needs_update', 'agent_reach', 'thread_not_found', 'deadline_exceeded', 'bridge_off'].includes(code))
        throw new RemoteThreadRefusal(code, error.message, target.computer, isRecord(error.details) ? error.details : undefined)
      throw remoteReachRefusal(error, target.computer, 'the steer', { known: Boolean(target.record) })
    }
    const steered = isRecord(result) ? result : {}
    if (steered.ok === true) return { status: 'accepted', runId: typeof steered.runId === 'string' ? steered.runId : runId }
    return { status: 'ignored', reason: typeof steered.reason === 'string' ? steered.reason : 'run_not_active', ...(typeof steered.runId === 'string' ? { runId: steered.runId } : {}) }
  }

  /**
   * `thread_stop`: a marked `orchestrator.abort` there. A Stop that names the run stops it whoever started it on a
   * thread that computer lets this one's agents change; one that names none (a launcher's Stop), or one on any other
   * thread, stops it only when an agent of this computer started it. A run left running is said so in the answer.
   */
  async interrupt(target: RemoteTarget, runId: string | undefined, options: { clientRequestId: string; mark: RoutedAgentMark }): Promise<{ status: 'stopped' | 'left'; runId?: string; left?: string } | RemoteUncertain> {
    // An agent may always stop work it launched, even after the user turned agents on that computer off; any other
    // thread there only while it may work there.
    let result: unknown
    try {
      result = await this.call(target, 'orchestrator.abort', {
        threadId: target.remoteThreadId,
        ...(runId ? { runId } : {}),
        clientRequestId: options.clientRequestId,
        [ROUTED_AGENT_KEY]: options.mark
      }, { idem: options.clientRequestId, what: 'the Stop' })
    } catch (error) {
      const code = codeOf(error)
      if (code === 'outcome_uncertain' || code === 'cancelled')
        return { status: 'uncertain', computer: target.computer, message: `${target.computer} has not confirmed the Stop. Call thread_stop again with the same clientRequestId to learn what became of it.` }
      if (code === 'run_not_found') return { status: 'left', left: 'run_not_active', ...(runId ? { runId } : {}) }
      throw remoteReachRefusal(error, target.computer, 'the Stop', { known: Boolean(target.record) })
    }
    const stopped = isRecord(result) ? result : {}
    return {
      status: stopped.stopped === true ? 'stopped' : 'left',
      ...(typeof stopped.runId === 'string' ? { runId: stopped.runId } : runId ? { runId } : {}),
      ...(typeof stopped.left === 'string' ? { left: stopped.left } : {})
    }
  }

  /**
   * `thread_archive` there: a marked `threads.archive` (`ROUTED_AGENT_ARCHIVE_SINCE`), for a thread there by its qualified
   * id or for a subagent's thread there when its stand-in here is archived (`own`). That computer decides it by the reach
   * its person gave this one, and, as here, refuses to archive a thread that still works (`thread_running`). A computer
   * from before the marked archive is refused here as outdated, before anything is sent: an agent's archive is never sent
   * as a person's. One `idem` per request, so a retry never acts twice there; a call the link dropped is `uncertain`.
   */
  async archive(
    target: Pick<RemoteTarget, 'node' | 'computer' | 'remoteThreadId' | 'threadId' | 'record'>,
    archived: boolean,
    options: { idem: string; mark: RoutedAgentMark; own?: boolean }
  ): Promise<{ status: 'done'; archived: boolean; changed: boolean } | RemoteUncertain> {
    // As a Stop: an agent may always tidy away its own work there (a thread it launched, its subagent's); any other
    // thread there only while it may work there.
    const what = archived ? 'the archive' : 'the unarchive'
    let result: unknown
    try {
      if (this.deps.port()?.versions) {
        const versions = await this.versions(target.node)
        if ((versions?.['threads.archive'] ?? 0) < ROUTED_AGENT_ARCHIVE_SINCE)
          throw new RemoteThreadRefusal('computer_outdated', `Update Mousse on ${target.computer}: it is too old to ${archived ? 'archive' : 'unarchive'} a thread for an agent on this computer, so nothing was changed there or here.`, target.computer)
      }
      result = await this.call(target, 'threads.archive', { threadId: target.remoteThreadId, archived, [ROUTED_AGENT_KEY]: options.mark }, { idem: options.idem, what })
    } catch (error) {
      if (error instanceof RemoteThreadRefusal) throw error
      const code = codeOf(error)
      if (code === 'outcome_uncertain' || code === 'cancelled')
        return { status: 'uncertain', computer: target.computer, message: `${target.computer} has not confirmed ${what} of ${target.threadId}, so nothing was changed here. Call thread_archive again with the same clientRequestId to learn what became of it; it never acts twice there.` }
      if (code === 'thread_running')
        throw new RemoteThreadRefusal('thread_running', `Thread ${target.threadId} on ${target.computer} is still working, so it was not archived there or here. If the user wants it archived anyway, stop it first with thread_stop, then archive it with a new clientRequestId (that computer keeps this answer under the old one).`, target.computer)
      throw remoteReachRefusal(error, target.computer, what, { known: options.own === true || Boolean(target.record) })
    }
    const done = isRecord(result) ? result : {}
    return { status: 'done', archived, changed: done.changed !== false }
  }

  /**
   * `thread_fork` of a thread there: a marked `thread.fork` (`ROUTED_AGENT_FORK_SINCE`). That computer makes the fork, records
   * it as started by the calling agent and holds it to its "agents may work here" setting and its limit for this computer.
   * A computer from before the marked fork is refused here as outdated, before anything is sent: an agent's fork is never
   * sent as a person's. One `idem` per request, so a retry never forks twice there; a call the link dropped is `uncertain`.
   */
  async fork(
    target: Pick<RemoteTarget, 'node' | 'computer' | 'remoteThreadId' | 'threadId' | 'record'>,
    input: { atRunOrdinal?: number | 'latest_stable'; title?: string; seedFrom?: 'checkpoint' | 'current_head'; clientRequestId: string },
    options: { idem: string; mark: RoutedAgentMark }
  ): Promise<{ status: 'done'; remoteThreadId: string; transferId?: string; permissionMode?: string; replayed: boolean } | RemoteUncertain> {
    const what = 'the fork'
    let result: unknown
    try {
      // An agent's fork goes only to a computer known to take it: one whose version cannot be read is not sent the mark.
      const versions = this.deps.port()?.versions ? await this.versions(target.node) : undefined
      if (!versions)
        throw new RemoteThreadRefusal('computer_version_unknown', `This computer can't check ${target.computer}'s version of Mousse, so it did not ask it to fork the thread. Try again in a moment; if it keeps happening, update Mousse on ${target.computer}.`, target.computer)
      if ((versions['thread.fork'] ?? 0) < ROUTED_AGENT_FORK_SINCE)
        throw new RemoteThreadRefusal('computer_outdated', `Update Mousse on ${target.computer}: it is too old to fork a thread for an agent on this computer, so nothing was made there.`, target.computer)
      result = await this.call(target, 'thread.fork', {
        sourceThreadId: target.remoteThreadId,
        ...(input.atRunOrdinal !== undefined ? { atRunOrdinal: input.atRunOrdinal } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.seedFrom !== undefined ? { seedFrom: input.seedFrom } : {}),
        clientRequestId: input.clientRequestId,
        [ROUTED_AGENT_KEY]: options.mark
      }, { idem: options.idem, what })
    } catch (error) {
      if (error instanceof RemoteThreadRefusal) throw error
      const code = codeOf(error)
      if (code === 'outcome_uncertain' || code === 'cancelled')
        return { status: 'uncertain', computer: target.computer, message: `${target.computer} has not confirmed the fork of ${target.threadId}. Call thread_fork again with the same clientRequestId to learn what became of it; it never forks twice there.` }
      throw remoteReachRefusal(error, target.computer, what, { known: Boolean(target.record) })
    }
    const done = isRecord(result) ? result : {}
    if (typeof done.threadId !== 'string' || !done.threadId) throw new RemoteThreadRefusal('remote_error', `${target.computer} sent a fork this computer cannot read.`, target.computer)
    return {
      status: 'done',
      remoteThreadId: done.threadId,
      ...(typeof done.transferId === 'string' ? { transferId: done.transferId } : {}),
      ...(typeof done.permissionMode === 'string' ? { permissionMode: done.permissionMode } : {}),
      replayed: done.replayed === true
    }
  }

  // ------------------------------------------------------------------ listing and searching

  /**
   * `thread_list` with `computer`: the threads that computer shares with this one (`threads.list`, which never answers
   * a private thread or a bot's), their projects and what each is doing, named the way this computer names things.
   */
  async list(callerThreadId: string, target: { node: string; computer: string }, filter: { projectId?: string }): Promise<{ threads: RemoteListedThread[]; projects: Array<{ id: string; name: string }>; activity: Record<string, ThreadActivityState> }> {
    const what = 'the list'
    const ask = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      try {
        return this.named(target.node, method, await this.call(target, method, params, { what }))
      } catch (error) {
        throw remoteReachRefusal(error, target.computer, what)
      }
    }
    const projectId = filter.projectId === undefined ? undefined : parseQualifiedId(filter.projectId)?.node === target.node ? parseQualifiedId(filter.projectId)!.id : filter.projectId
    const [listed, projectsValue, activityValue] = await Promise.all([
      ask('threads.list', projectId ? { projectId } : {}),
      ask('projects.list', {}),
      ask('activity.snapshot', {})
    ])
    const raw = isRecord(listed) && Array.isArray(listed.threads) ? listed.threads.filter(isRecord) : []
    const self = this.deps.port()?.self?.()
    const launchedByCaller = (plain: string): boolean => {
      const record = this.deps.records.getByRemoteThread(target.node, plain)
      return Boolean(record && this.deps.related(callerThreadId, record.launcherThreadId))
    }
    const threads: RemoteListedThread[] = []
    for (const thread of raw) {
      if (typeof thread.id !== 'string' || thread.localOnly === true || thread.botOwned === true || thread.automationManager === true) continue
      const plain = parseQualifiedId(thread.id)?.id ?? thread.id
      const lineage = isRecord(thread.lineage) ? thread.lineage : undefined
      const startedFrom = isRecord(thread.startedFrom) ? thread.startedFrom : undefined
      // `node` is that computer's name for the one that started it: this one when it translates to a plain id.
      const names = this.deps.port()?.names?.(target.node)
      const startedHere = typeof startedFrom?.node === 'string' && (names ? names.incoming(startedFrom.node) === null : !!self && startedFrom.node === self)
      const startedByAgentHere = Boolean(startedHere && isRecord(startedFrom?.agent))
      threads.push({
        id: qualifyId(target.node, plain),
        name: typeof thread.name === 'string' ? thread.name : '',
        projectId: typeof thread.projectId === 'string' ? thread.projectId : null,
        startedAt: typeof thread.startedAt === 'string' ? thread.startedAt : null,
        updatedAt: typeof thread.updatedAt === 'string' ? thread.updatedAt : '',
        // A computer that runs an older Mousse sends it as `settledAt`.
        archivedAt: archivedAtOf(thread) ?? null,
        ...(lineage && typeof lineage.parentThreadId === 'string' ? { parentThreadId: lineage.parentThreadId } : {}),
        subagent: lineage?.relationship === 'subagent',
        startedByAgentHere,
        // Only a thread an agent here started can be one this caller launched.
        launchedByYou: startedByAgentHere && launchedByCaller(plain)
      })
    }
    const projects = (isRecord(projectsValue) && Array.isArray(projectsValue.projects) ? projectsValue.projects.filter(isRecord) : [])
      .flatMap((project) => (typeof project.id === 'string' ? [{ id: project.id, name: typeof project.name === 'string' ? project.name : '' }] : []))
    const activity = isRecord(activityValue) && isRecord(activityValue.activity) ? (activityValue.activity as Record<string, ThreadActivityState>) : {}
    return { threads, projects, activity }
  }

  /**
   * `thread_search` with `computer`: that computer's own search (`threads.search`: titles, project names and the
   * transcripts of its newest threads only, never a private thread or a bot's), within `SEARCH_MS`. A computer whose call
   * is refused (offline, needs an update, not sharing), or that does not answer in time, is named as not searched, with why.
   */
  async search(target: { node: string; computer: string }, query: string, limit: number): Promise<RemoteSearchResult> {
    // One deadline for the whole search, a wait for a computer connecting included.
    const deadline = AbortSignal.timeout(SEARCH_MS)
    try {
      const result = await this.call(target, 'threads.search', { query, limit }, { what: 'the search', signal: deadline })
      const found = this.named(target.node, 'threads.search', result)
      const results = isRecord(found) && Array.isArray(found.results) ? found.results.filter(isRecord) : []
      return { searched: true, results }
    } catch (error) {
      if (deadline.aborted) return { searched: false, code: 'computer_slow', message: `${target.computer} did not answer the search within ${SEARCH_MS / 1000} s, so it was not searched.` }
      const refused = remoteReachRefusal(error, target.computer, 'the search')
      return { searched: false, code: refused.code, message: refused.message }
    }
  }

  // ------------------------------------------------------------------ Stops

  /**
   * A person stopped these launchers, or they are deleted or expired: their threads on other computers are stopped there
   * too. Each Stop is kept before it is sent, so one that cannot be delivered now is sent once that computer answers.
   * `only`: just those it accepts (by their thread id there or qualified as `<node>:<thread id>`, and when the launch was
   * made); the others carry on.
   */
  stopLaunchedBy(launcherThreadIds: readonly string[], reason: RemoteLaunchStop['reason'], only?: (threadId: string, createdAt: string | undefined) => boolean): void {
    let kept = 0
    const deadline = new Date(this.now() + REMOTE_STOP_DEADLINE_MS).toISOString()
    for (const launcherThreadId of new Set(launcherThreadIds)) {
      for (const row of this.deps.records.listForLauncher(launcherThreadId)) {
        if (!row.remoteThreadId || row.state === 'abandoned') continue
        if (only && !only(row.remoteThreadId, row.createdAt) && !only(`${row.node}:${row.remoteThreadId}`, row.createdAt)) continue
        this.deps.records.requestStop(row.creationKey, { key: `${row.creationKey}:stop:${this.now()}`, reason, deadline })
        kept += 1
      }
    }
    if (kept) this.kick()
  }

  /** Runs a pass now (and keeps passing while Stops wait). */
  kick(): void {
    if (!this.started || this.closed) return
    if (this.passing) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.passing = this.pass().finally(() => {
        this.passing = undefined
        if (!this.closed && this.deps.records.listPendingStops().length) {
          this.timer = setTimeout(() => this.kick(), this.deps.stopPollMs ?? 5_000)
          this.timer.unref?.()
        }
      })
    }, 0)
    this.timer.unref?.()
  }

  /** One attempt at every kept Stop. Never throws. */
  async pass(): Promise<void> {
    for (const row of this.deps.records.listPendingStops()) {
      if (this.closed) return
      const stop = row.stop!
      // A computer that left the user's device list can never take it. Any other is called at every pass: the routed
      // client refuses one offline at once, sending nothing, and the Stop goes once that computer answers.
      const listed = this.deps.port()?.computers()
      const computer = listed?.find((entry) => entry.node === row.node)
      if (listed && !computer) {
        this.deps.records.settleStop(row.creationKey, stop.key, 'expired', stop.result)
        if (stop.reason === 'stopped')
          this.safeNote(row.launcherThreadId, `The Stop cannot reach «${row.title}»: ${row.computerName} is no longer one of your computers, so Mousse stopped trying. Its run there may still be going.`)
        continue
      }
      try {
        const target: RemoteTarget = { ok: true, record: row, node: row.node, remoteThreadId: row.remoteThreadId!, computer: row.computerName, threadId: qualifyId(row.node, row.remoteThreadId!) }
        const done = await this.interrupt(target, undefined, { clientRequestId: stop.key, mark: { ...row.mark, hops: 1 } })
        if (done.status === 'uncertain') throw new DomainRpcError('outcome_uncertain', done.message)
        const said = done.status === 'stopped' ? `stopped run ${done.runId ?? ''}`.trim() : done.left === 'not_started_by_this_computer' ? 'left alone: a person there works in it or below it' : 'nothing was running'
        this.deps.records.settleStop(row.creationKey, stop.key, 'sent', said)
        // The launcher was told the Stop had not arrived: it is told when it does.
        if (stop.reason === 'stopped' && stop.result?.startsWith('undelivered'))
          this.safeNote(row.launcherThreadId, `The Stop reached «${row.title}» on ${row.computerName}: ${said}.`)
      } catch (error) {
        const current = this.deps.records.get(row.creationKey)?.stop
        if (!current || current.state !== 'pending' || current.key !== stop.key) continue
        const first = !current.result?.startsWith('undelivered')
        const result = `undelivered: ${messageOf(error)}`
        if (current.result !== result) this.deps.records.updateStopResult(row.creationKey, stop.key, result)
        if (first && stop.reason === 'stopped')
          this.safeNote(row.launcherThreadId, `The Stop has not reached «${row.title}» on ${row.computerName} yet (${messageOf(error)}), so its run there may still be going. Mousse sends it when ${row.computerName} answers.`)
      }
    }
  }

  private safeNote(launcherThreadId: string, text: string): void {
    try {
      this.deps.note(launcherThreadId, text)
    } catch (error) {
      console.warn('a note about a Stop on another computer could not be written', { error: messageOf(error) })
    }
  }
}

function runView(run: RunRecord): RunWaitRun {
  const outcome = run.outcome
  const pause = outcome?.pause
  return {
    runId: run.runId,
    status: run.status as RunStatus,
    ...(outcome?.error ? { error: String(outcome.error).slice(0, 1_000) } : {}),
    ...(outcome?.interruptedBy ? { interruptedBy: outcome.interruptedBy } : {}),
    ...(outcome?.restartCause ? { restartCause: outcome.restartCause } : {}),
    ...(run.status === 'paused' && pause ? { pause: { reason: pause.reason, until: pause.until, estimated: pause.estimated } } : {})
  }
}

/**
 * A qualified result as an agent here reads it: an id this computer's own (`<self>:<id>`, a thread here that thread
 * names) is plain again, and an agent sender (`origin.from { node, thread, run }`) names its thread qualified unless it
 * is this computer's, so no id of another computer resolves to a thread here.
 */
export function localized(value: unknown, self: string | undefined, depth = 0): unknown {
  if (depth > 64) return value
  if (Array.isArray(value)) return value.map((item) => localized(item, self, depth + 1))
  if (!isRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [key, inner] of Object.entries(value)) {
    if (typeof inner === 'string' && ROUTED_THREAD_ID_KEYS.includes(key)) {
      const ref = parseQualifiedId(inner)
      out[key] = ref && self && ref.node === self ? ref.id : inner
      continue
    }
    if (key === 'from' && value.kind === 'agent' && isRecord(inner) && typeof inner.node === 'string' && typeof inner.thread === 'string') {
      out[key] = { ...inner, thread: inner.node === self ? inner.thread : qualifyId(inner.node, inner.thread) }
      continue
    }
    out[key] = localized(inner, self, depth + 1)
  }
  return out
}
