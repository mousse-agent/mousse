import type { Starter } from '../../shared/accessByPerson'
import { modelFacingReplyText } from '../../shared/applets'
import { qualifyRoutedResult, type QualifyContext } from '../../shared/bridge/routedIds'
import { ROUTED_AGENT_ARCHIVE_SINCE, ROUTED_AGENT_KEY, ROUTED_DEADLINE_KEY, type RoutedAgentMark } from '../../shared/bridge/routed'
import { qualifyId } from '../../shared/threadRef'
import type { ThreadRunsOn } from '../../shared/types'
import type { ModelOverride } from '../../shared/providerInstances'
import { notice } from '../../shared/mousseContext'
import { STAYS_HERE, type WorkExit } from '../access/workExit'
import { lostThere } from '../bridge/routed/computerErrors'
import { DomainRpcError } from '../protocol/domainRegistry'
import { outgoingTo, type ComputerNames, type RemoteComputer, type RemoteComputersPort } from '../protocol/remoteComputersPort'
import type { RemoteSubagentOverlay, RemoteSubagentRecord } from '../run/delegation/remoteSubagents'
import type { RunEngine } from '../run/RunEngine'
import type { RunTerminalStatus } from '../run/terminal'
import { TERMINAL_RUN_STATUSES, type RunOutcome, type RunStatus } from '../run/types'
import { remoteReachRefusal } from './RemoteLaunchedThreads'
import { remoteThreadRefusal } from './remoteThreadRequest'
import { isUnreachedCode } from '../../shared/bridge/computerErrors'
import { readOnlyOnTheWire, REMOTE_START_TRANSIENT, runRemoteThreadStart, sendRefusal, sentRunId } from './remoteThreadStart'

/**
 * Remote subagents (issue #469): a subagent an agent starts on another of the user's computers. That
 * computer runs it as an ordinary thread, under its own provider accounts, in its project that is the
 * same repository as the parent's. This computer keeps a stand-in: the subagent's thread here holds its
 * tasks, and each task's child run stays `queued` (it has no `turn.start`) while a `remote_subagents`
 * row binds it to the run there. This service moves those rows along:
 *
 * - `starting`: create the thread there (once), set its permission mode and model, send the task (the sequence
 *   `runRemoteThreadStart` shares with `thread_create` on another computer);
 * - `running`: read the run there until it ends and the thread there has nothing left for the task (`busy` from
 *   `threads.backgroundWork`: a background command or monitor its agent left will wake it), then end the stand-in with
 *   the status of the last turn there and the last answer, so the task publishes and the parent hears exactly as for a
 *   local subagent;
 * - `stopping`: the task ended here first (a Stop, a cancel, the time limit): tell the run there to stop, or the thread
 *   once that run is over and only the work it left goes on. The row stays until that computer took the Stop, also across
 *   restarts; the subagent's row shows the Stop as requested meanwhile, and says so when that computer left it running.
 *
 * Besides the tasks, it keeps each subagent's thread there expiring with its root thread here (`remote_expiry`, issue
 * #685): the expiry is set there right after the thread is made, and every later change or removal is sent until that
 * computer took it. That computer deletes the thread at expiry itself, also when it was offline then.
 *
 * It also delivers the app's Archive (and Unarchive) of a subagent's stand-in here to its thread there
 * (`remote_archive`): sent as an agent's archive (`threads.archive` with the mark, `ROUTED_AGENT_ARCHIVE_SINCE`), after any
 * Stop of its tasks, and kept until that computer took it, as a Stop is. A computer that will not take it (too old, or its
 * person does not let agents here change that thread) leaves its thread open there, and the row says why. An agent's
 * `thread_archive` of a stand-in does not come here: it waits for that computer's answer before it changes anything here.
 *
 * The owner enforces a task’s `maxMinutes` using running time, excluding time spent waiting on a person.
 * Every new task uses the agent mark so the owner enforces its limits and records the agent identity. The mark is
 * stored before the first request and remains stable across retries. Existing unmarked tasks may finish or stop.
 * A call that fails because that computer is offline is tried again on the next pass; the row says why.
 */

export interface RemoteSubagentsDeps {
  engine: RunEngine
  /** What this computer calls the other ones; undefined while Bridge is off. */
  names: () => ComputerNames | undefined
  /** The way to them, by who started the work; likewise. */
  exit: () => WorkExit | undefined
  /** Whether a webhook request started run `runId`'s work (`RoutedAgentMark.webhookRooted`). */
  webhookRooted: (runId: string) => boolean
  /** The subagent's title, the far thread's name. */
  titleOf: (threadId: string) => string | undefined
  /** Records the stand-in's link to the far thread. */
  setRunsOn: (threadId: string, runsOn: ThreadRunsOn) => void
  /** A task got its mode there; `runsOn.modeLimit` says when that computer's limit made it stricter than was asked. */
  modeSet?: (threadId: string, runsOn: ThreadRunsOn) => void
  /** Records what the far run runs on, as the stand-in's own model (it has none until that computer said). */
  setModel: (threadId: string, model: ModelOverride) => void
  /** Shows what was answered in the stand-in's transcript; never sent to a model. */
  recordMessage: (threadId: string, role: 'user' | 'assistant', text: string) => void
  /** Something a subagent row shows changed (the computer went offline, a question waits there). */
  changed: (childThreadId: string) => void
  /** Whether the subagent's stand-in thread still exists here; a gone one's expiry row goes once it was sent. */
  threadExists?: (childThreadId: string) => boolean
  /** Whether the stand-in here is archived; undefined when there is no such thread here (any more). */
  archivedHere?: (childThreadId: string) => boolean | undefined
  /** How often open tasks are read (default 4 s). */
  pollMs?: number
  now?: () => number
}

/** The outcome of starting a task there right away (`launch`). */
export type RemoteLaunch =
  | { ok: true; remoteThreadId: string; remoteRunId: string }
  /** The far run may or may not exist yet; the next passes find out. */
  | { ok: 'pending'; message: string }
  /** Nothing runs there; the caller ends the task here. */
  | { ok: false; code: string; message: string }

/** A pass waits for one call at most this long, so one slow computer does not hold the others. */
const CALL_TIMEOUT_MS = 20_000
/**
 * What became of the app's Archive of a stand-in still waiting to be sent, when its turn came: `none` (nothing waited),
 * `sent` (that computer took it), `refused` (that computer answered no; nothing of it is on its way), `unsent` (not
 * reached, or its answer lost: it may still land there).
 */
export type RemoteArchiveSend = 'none' | 'sent' | 'refused' | 'unsent'
/** The soonest expiry sent to another computer: it takes none less than a minute away (`expiryRefusal`). */
const EXPIRY_SOONEST_MS = 90_000
/**
 * How long an archive waits for the thread there to stop working (its Stop is on its way, or the run there is ending)
 * before it is left open: past it, a person there is taken to be working in it.
 */
export const REMOTE_ARCHIVE_WAIT_MS = 2 * 60_000
/**
 * How often in a row the answer of a finished task may fail to be read, while its computer answers the other reads,
 * before the task ends without it and says so.
 */
const ANSWER_READS = 5

function codeOf(error: unknown): string {
  return error instanceof DomainRpcError ? error.code : 'remote_error'
}
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
/** Not reached, or no answer that says what happened: asked again on a later pass. */
const isTransient = (error: unknown): boolean => !(error instanceof DomainRpcError) || REMOTE_START_TRANSIENT.has(error.code)
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** The far run's status as the stand-in's terminal status. */
function terminalStatus(status: RunStatus): RunTerminalStatus {
  return status === 'completed' || status === 'cancelled' || status === 'interrupted' || status === 'failed' ? status : 'failed'
}

/**
 * The final message of a far run: the last assistant message after the run's own user message, with each applet it
 * published, or failed to publish, as one line (`modelFacingReplyText`), as a local run's result has it.
 */
export function finalAssistantText(messages: unknown, userMessageId: string | null | undefined): string | undefined {
  if (!Array.isArray(messages)) return undefined
  const from = userMessageId ? messages.findIndex((message) => isRecord(message) && message.id === userMessageId) : -1
  for (let at = messages.length - 1; at > from; at -= 1) {
    const message: unknown = messages[at]
    if (!isRecord(message) || message.role !== 'assistant') continue
    const text = modelFacingReplyText(message)
    if (text.trim()) return text
  }
  return undefined
}

export class RemoteSubagents {
  private timer: ReturnType<typeof setTimeout> | undefined
  private passing: Promise<void> | undefined
  private again = false
  private closed = true
  /** No pass runs by itself while set; `pass` still runs when called. */
  private paused = false
  /** What each open task's far run was doing when last read, by delegation id. */
  private readonly seen = new Map<string, RemoteSubagentOverlay['activity']>()
  /** Tasks a call is working on now (a launch, or a pass): one at a time each, so nothing is sent twice. */
  private readonly inFlight = new Set<string>()
  /** Per stand-in, the archive change on its way there: each one waits for the one before it (`inArchiveOrder`). */
  private readonly archiveQueue = new Map<string, Promise<unknown>>()
  /** How often in a row the answer of an ended task could not be read (`ANSWER_READS`), by delegation id. */
  private readonly answerReads = new Map<string, number>()

  constructor(private readonly deps: RemoteSubagentsDeps) {}

  private get records() {
    return this.deps.engine.remoteSubagents
  }

  /** The way out for `starter`. Every call through it asks again whether that work may leave. */
  private port(starter: Starter): RemoteComputersPort | undefined {
    return this.deps.exit()?.forStarter(starter).computers
  }

  private starterOf(record: Pick<RemoteSubagentRecord, 'childRunId'>): Starter {
    return this.deps.engine.store.starterOf(record.childRunId)
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /** Starts following the open tasks (boot, or Bridge coming up). */
  start(): void {
    this.closed = false
    this.schedule(0)
  }

  /** Stops the passes that run by themselves; a caller runs them with `pass` (tests). */
  pause(): void {
    this.paused = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  close(): void {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  /** Runs a pass soon: a task was added, stopped or cancelled here. */
  kick(): void {
    this.schedule(0)
  }

  /** Resolves once the pass in progress (if any) has finished. For tests and shutdown. */
  async settled(): Promise<void> {
    while (this.passing) await this.passing
  }

  /** The user's other computers, as the device list has them now. */
  computers(): RemoteComputer[] {
    return this.listed() ?? []
  }

  /** The user's other computers, or undefined while the list can't be read (an unreadable list is not an empty one). */
  listed(): RemoteComputer[] | undefined {
    return this.deps.names()?.computers()
  }

  computerName(node: string): string {
    return this.computers().find((computer) => computer.node === node)?.name ?? 'the other computer'
  }

  /** The computer a stand-in names (`Thread.runsOn`), by this computer's name for it and by its public id. */
  runsOn(node: string): Pick<ThreadRunsOn, 'node' | 'computerName' | 'computer'> {
    const computer = this.computers().find((entry) => entry.node === node)
    return { node, computerName: computer?.name ?? 'the other computer', ...(computer?.computer ? { computer: computer.computer } : {}) }
  }

  /** What the stand-in `childThreadId` shows: the computer, and what its latest open task does there. */
  overlay(childThreadId: string): RemoteSubagentOverlay | undefined {
    const tasks = this.records.listForChildThread(childThreadId)
    const latest = tasks.at(-1)
    if (!latest) return undefined
    const open = [...tasks].reverse().find((task) => task.state === 'starting' || task.state === 'running')
    const computer = this.computers().find((entry) => entry.node === latest.node)
    const remoteThreadId = tasks.find((task) => task.remoteThreadId)?.remoteThreadId
    const activity = open ? (open.waitingInput ? 'needs_input' : this.seen.get(open.delegationId) ?? (open.remoteRunId ? undefined : 'starting')) : undefined
    const stopping = tasks.find((task) => task.state === 'stopping')
    const lastError = (open ?? stopping ?? latest).lastError
    return {
      ...this.runsOn(latest.node),
      online: computer?.status === 'online',
      ...(remoteThreadId ? { ref: qualifyId(latest.node, remoteThreadId) } : {}),
      ...(activity ? { activity } : {}),
      ...(stopping ? { stopRequested: true as const } : {}),
      ...(lastError ? { lastError } : {})
    }
  }

  /**
   * Starts a task that was just committed (`delegate_task`, `continue_subagent`): the first pass of its row,
   * awaited, so the caller hears at once when the other computer refused it.
   */
  async launch(delegationId: string): Promise<RemoteLaunch> {
    const record = this.records.get(delegationId)
    if (!record) return { ok: false, code: 'unknown_task', message: `Unknown remote task ${delegationId}.` }
    // A pass that picked the new row up first finishes its own start; this one reads what it did.
    while (this.inFlight.has(delegationId)) await (this.passing ?? new Promise((resolve) => setTimeout(resolve, 50)))
    const current = this.records.get(delegationId)
    if (!current || current.state !== 'starting') {
      this.kick()
      return current?.remoteRunId && current.remoteThreadId
        ? { ok: true, remoteThreadId: current.remoteThreadId, remoteRunId: current.remoteRunId }
        : { ok: 'pending', message: current?.lastError ?? 'The other computer has not confirmed the task yet.' }
    }
    this.inFlight.add(delegationId)
    try {
      return await this.advanceStart(current, 'leave')
    } finally {
      this.inFlight.delete(delegationId)
      this.kick()
    }
  }

  private schedule(ms: number): void {
    if (this.closed || this.paused) return
    if (this.passing) {
      this.again = true
      return
    }
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.passing = this.pass()
        .then(() => this.records.hasOpen() || this.expiry.hasPending() || this.archives.hasPending())
        .catch((error: unknown) => {
          // A read of the database failed: what is open is followed on, or its end would never be heard.
          console.warn('a pass over the subagents on other computers failed; it runs again', { error: messageOf(error) })
          return true
        })
        .then((open) => {
          this.passing = undefined
          const next = this.again ? 0 : this.deps.pollMs ?? 4_000
          this.again = false
          if (open) this.schedule(next)
        })
    }, ms)
    this.timer.unref?.()
  }

  private get expiry() {
    return this.deps.engine.remoteExpiry
  }

  private get archives() {
    return this.deps.engine.remoteArchive
  }

  /** One pass over every open task, then every expiry still to send. Throws only when the database cannot be read or written. */
  async pass(): Promise<void> {
    for (const listed of this.records.listOpen()) {
      if (this.closed) return
      if (this.inFlight.has(listed.delegationId)) continue
      // Read again: a launch may have moved it on while the pass was busy with another task.
      const record = this.records.get(listed.delegationId)
      if (!record || record.state === 'done') continue
      this.inFlight.add(record.delegationId)
      try {
        await this.step(record)
      } catch (error) {
        this.records.update(record.delegationId, { lastError: messageOf(error) })
      } finally {
        this.inFlight.delete(record.delegationId)
      }
    }
    for (const row of this.expiry.listPending()) {
      if (this.closed) return
      await this.sendExpiry(row.childThreadId)
    }
    // After the Stops above: an agent's archive there refuses a thread that still works.
    for (const row of this.archives.listPending()) {
      if (this.closed) return
      await this.sendArchive(row.childThreadId)
    }
  }

  /**
   * Runs `work` once every archive change of this stand-in before it is over there, and before any after it starts: so
   * the last change asked here is the last one that computer takes. The app's Archive still waiting to be sent goes
   * first; `work` (an agent's `thread_archive`) learns what became of it (`RemoteArchiveSend`).
   */
  inArchiveOrder<T>(childThreadId: string, work: (queued: RemoteArchiveSend) => Promise<T>): Promise<T> {
    return this.archiveSerial(childThreadId, async () => work(await this.sendArchiveNow(childThreadId)))
  }

  private archiveSerial<T>(childThreadId: string, work: () => Promise<T>): Promise<T> {
    const before = this.archiveQueue.get(childThreadId) ?? Promise.resolve()
    const next = before.then(work, work)
    const settled = next.catch(() => undefined)
    this.archiveQueue.set(childThreadId, settled)
    void settled.then(() => {
      if (this.archiveQueue.get(childThreadId) === settled) this.archiveQueue.delete(childThreadId)
    })
    return next
  }

  /** A pass's send of a stand-in's archive change, in its turn (`inArchiveOrder`). Never throws. */
  private async sendArchive(childThreadId: string): Promise<void> {
    await this.archiveSerial(childThreadId, () => this.sendArchiveNow(childThreadId))
  }

  /**
   * Sends the archive (or unarchive) the app's Archive of a stand-in here wants for its thread there: an agent's archive,
   * marked as the subagent's parent's, under one key per change (`generation`), so a resend after a lost answer never
   * acts twice there. A resend after that computer refused it for now (still working there) is a new request (`attempt`),
   * since that computer keeps its refusal under the old key. Never the plain `threads.archive` of a person: a computer
   * from before the marked archive, or a subagent whose computer never took the mark, leaves its thread open there, and
   * the row says why. Called only in the stand-in's turn (`archiveSerial`). Never throws.
   */
  private async sendArchiveNow(childThreadId: string): Promise<RemoteArchiveSend> {
    const row = this.archives.get(childThreadId)
    if (!row || row.state !== 'pending') return 'none'
    // The change here never happened (the process ended between recording it and making it): nothing to send.
    const here = this.deps.archivedHere?.(childThreadId)
    if (here !== undefined && here !== row.archived) {
      this.archives.superseded(childThreadId, row.generation, here)
      return 'none'
    }
    const name = this.computerName(row.node)
    const what = row.archived ? 'archive' : 'unarchive'
    const tasks = this.records.listForChildThread(childThreadId)
    try {
      const marked = tasks.find((task) => task.marked === true)
      if (!marked) {
        this.archives.markLeftOpen(childThreadId, row.generation, `${name} took this subagent before agents could be marked there, so its thread was not ${what}d there.`)
        return 'refused'
      }
      const port = this.port(row.starter)
      if (!port) {
        this.archives.noteError(childThreadId, row.generation, 'Connecting to your other computers is turned off on this computer.')
        return 'unsent'
      }
      if (port.versions) {
        const versions = await port.versions(row.node)
        if ((versions?.['threads.archive'] ?? 0) < ROUTED_AGENT_ARCHIVE_SINCE) {
          this.archives.markLeftOpen(childThreadId, row.generation, `Update Mousse on ${name}: it is too old to ${what} a thread for an agent on this computer, so its thread was not ${what}d there.`)
          return 'refused'
        }
      }
      await this.call({ node: row.node, childThreadId, starter: row.starter }, 'threads.archive', {
        threadId: row.remoteThreadId,
        archived: row.archived,
        ...this.markOf(marked)
      }, `remote-archive:${childThreadId}:${row.generation}.${row.attempt}`)
      this.archives.markSent(childThreadId, row.generation)
      return 'sent'
    } catch (error) {
      const code = codeOf(error)
      // Not reached, or no answer that says what happened: tried again on a later pass, under the same key.
      if (!(error instanceof DomainRpcError) || REMOTE_START_TRANSIENT.has(code) || code === 'bridge_off' || code === 'outcome_uncertain') {
        this.archives.noteError(childThreadId, row.generation, messageOf(error))
        return 'unsent'
      }
      // Gone there: nothing is left to change.
      if (code === 'thread_not_found') {
        this.archives.markSent(childThreadId, row.generation)
        return 'sent'
      }
      if (code === 'thread_running') {
        // Its Stop is on its way or the run there is ending: tried again for a while, as a new request. Still working
        // after that, a person there is working in it, and it is left as it is.
        const stopping = tasks.some((task) => task.state !== 'done')
        if (stopping || this.now() - Date.parse(row.updatedAt) < REMOTE_ARCHIVE_WAIT_MS) this.archives.noteRefused(childThreadId, row.generation, `It is still working on ${name}.`)
        else this.archives.markLeftOpen(childThreadId, row.generation, `It is still working on ${name}, so it was not ${what}d there.`)
        return 'refused'
      }
      // That computer's answer for good: too old, or its person does not let agents here change that thread.
      this.archives.markLeftOpen(childThreadId, row.generation, remoteReachRefusal(error, name, `the ${what}`).message)
      return 'refused'
    }
  }

  /**
   * Sets the expiry the subagent's thread there must have (`remote_expiry`). Kept pending while that computer cannot be
   * reached. An expiry less than a minute away (or past: the root here expired while that computer was offline) is
   * sent as a minute and a half from now, the soonest that computer takes, so its thread still goes. Never throws.
   */
  private async sendExpiry(childThreadId: string): Promise<void> {
    const row = this.expiry.get(childThreadId)
    if (!row || row.state !== 'pending' || !row.remoteThreadId) return
    let expiresAt = row.expiresAt
    if (expiresAt !== null) {
      const soonest = this.now() + EXPIRY_SOONEST_MS
      if (!(Date.parse(expiresAt) >= soonest)) expiresAt = new Date(soonest).toISOString()
    }
    try {
      await this.call({ node: row.node, childThreadId, starter: row.starter }, 'threads.setExpiry', {
        threadId: row.remoteThreadId,
        expiresAt,
        ...(expiresAt !== null && row.stopsRun ? { stopsRun: true } : {})
      }, `remote-expiry:${childThreadId}:${row.generation}:${expiresAt ?? 'none'}`)
      this.expiry.markSent(childThreadId, row.generation)
    } catch (error) {
      const code = codeOf(error)
      // Not reached, or no answer that says what happened: tried again on a later pass.
      if (!(error instanceof DomainRpcError) || REMOTE_START_TRANSIENT.has(code)) return this.expiry.noteError(childThreadId, row.generation, messageOf(error))
      // Gone there, or already expired and being archived there: nothing is left to set. Any other refusal is that
      // computer's answer for good (it does not let this one change its threads): kept as the reason, not asked again.
      this.expiry.markSent(childThreadId, row.generation, code === 'thread_not_found' || code === 'thread_expired' ? undefined : messageOf(error))
    }
    if (this.deps.threadExists && !this.deps.threadExists(childThreadId)) this.expiry.remove(childThreadId)
  }

  private async step(record: RemoteSubagentRecord): Promise<void> {
    const local = this.deps.engine.getRun(record.childRunId)
    // The task ended here first: a Stop, a cancel, a failed start, or the time limit.
    if ((!local || TERMINAL_RUN_STATUSES.has(local.status)) && record.state !== 'stopping') {
      if (!record.remoteThreadId) return this.setState(record, 'done')
      this.setState(record, 'stopping')
      return this.stopThere({ ...record, state: 'stopping' })
    }
    if (record.state === 'stopping') return this.stopThere(record)
    if (record.deadlineAt && this.now() >= Date.parse(record.deadlineAt)) {
      const minutes = record.limitMinutes ?? Math.round((Date.parse(record.deadlineAt) - Date.parse(record.createdAt)) / 60_000)
      const where = this.computerName(record.node)
      await this.deps.engine.settleRemoteRun(record.childRunId, 'interrupted', {
        error: record.waitingInput
          ? `Stopped after its ${minutes}-minute limit while it waited for an answer on ${where}.`
          : `Stopped after its ${minutes}-minute limit on ${where}.`
      })
      // The next pass sees the stand-in ended and stops the run there.
      return this.kick()
    }
    if (record.state === 'starting') {
      await this.advanceStart(record, 'settle')
      return
    }
    await this.follow(record)
  }

  private setState(record: RemoteSubagentRecord, state: RemoteSubagentRecord['state']): void {
    this.records.update(record.delegationId, { state })
    if (state === 'done') {
      this.seen.delete(record.delegationId)
      this.answerReads.delete(record.delegationId)
    }
    this.deps.changed(record.childThreadId)
  }

  /** Require a marked start before creating a thread or adding work to it. */
  private async requireAgentMark(record: RemoteSubagentRecord): Promise<void> {
    if (record.marked === true) return
    const earlier = this.records.listForChildThread(record.childThreadId).find((task) => task.marked !== null)
    const marked = record.marked ?? earlier?.marked
    if (marked !== true) {
      const port = this.port(this.starterOf(record))
      if (!port) throw new DomainRpcError('bridge_off', 'Connecting to your other computers is turned off on this computer.')
      if (marked === false || record.remoteThreadId || !(await port.takesAgentMark(record.node)))
        throw new DomainRpcError('computer_outdated', `${this.computerName(record.node)} cannot accept this task as an agent’s call.`)
    }
    this.records.update(record.delegationId, { marked: true })
    record.marked = true
  }

  /**
   * The mark of the task's calls: the parent thread and the run that sent the task, the parent's title, the count of
   * agent messages in a row this task is, and the mode the task runs in. Undefined for an unmarked task.
   */
  private markOf(record: RemoteSubagentRecord): Record<string, RoutedAgentMark> {
    if (record.marked !== true) return {}
    const delegation = this.deps.engine.delegations.get(record.delegationId)
    const thread = delegation?.parentThreadId ?? record.childThreadId
    const run = delegation?.parentRunId ?? record.childRunId
    const hops = (this.deps.engine.getRun(run)?.outcome?.agentHops ?? 0) + 1
    return { [ROUTED_AGENT_KEY]: { thread, run, title: this.deps.titleOf(thread) ?? '', hops, mode: record.permissionMode, webhookRooted: this.deps.webhookRooted(run) } }
  }

  /** A call to the task's computer for whoever started the task, or for `starter`, bounded; it notes whether the computer answered. */
  private async call(record: RemoteSubagentRecord | (Pick<RemoteSubagentRecord, 'node' | 'childThreadId'> & { starter: Starter }), method: string, params: Record<string, unknown>, idem?: string): Promise<unknown> {
    const port = this.port('starter' in record ? record.starter : this.starterOf(record))
    if (!port) throw new DomainRpcError('bridge_off', 'Connecting to your other computers is turned off on this computer.')
    try {
      const result = await port.call(record.node, method, params, { ...(idem ? { idem } : {}), signal: AbortSignal.timeout(CALL_TIMEOUT_MS) })
      // Some answers carry their refusal (`{ ok: false, error }`) instead of failing the call.
      if (isRecord(result) && result.ok === false && typeof result.error === 'string')
        throw new DomainRpcError('remote_refused', result.error)
      return result
    } catch (error) {
      // Its card reads the computer's status again: a call that did not reach it may have seen it go.
      if (isUnreachedCode(codeOf(error))) this.deps.changed(record.childThreadId)
      throw error
    }
  }

  /**
   * Create (once), set the mode and model, send. Stops at the first failure and says what it means. A
   * refusal that leaves nothing running there ends the row; `settle` also ends the task here with the
   * reason, `leave` lets the caller end it (a tool call that refuses instead of starting).
   */
  private async advanceStart(record: RemoteSubagentRecord, onRefusal: 'settle' | 'leave'): Promise<RemoteLaunch> {
    const name = this.computerName(record.node)
    let remoteThreadId = record.remoteThreadId
    try {
      if (record.legacyReadOnly)
        throw new DomainRpcError('read_only_legacy', 'This task was started read-only by an older version, which that computer did not hold read-only. Start a new subagent.')
      await this.requireAgentMark(record)
      const deadlineMinutes = record.limitMinutes ?? undefined
      const port = this.port(this.starterOf(record))
      // A read-only task's thread there is made held read-only, or not at all: an older computer would run it as an
      // ordinary subagent. A follow-up sends to the thread already made.
      if (record.readOnly && !record.remoteThreadId) {
        const takes = port && record.subagent ? await readOnlyOnTheWire(port, record.node) : false
        if (takes === undefined) throw new DomainRpcError('computer_offline', `${name} can't be reached right now.`)
        if (!takes) throw new DomainRpcError('update_needed', `${name} runs an older version of Mousse that can't hold a subagent read-only. Update Mousse there, or leave out readOnly.`)
      }
      const started = await runRemoteThreadStart({
        key: `remote-subagent:${record.delegationId}`,
        name: this.deps.titleOf(record.childThreadId) ?? 'Subagent',
        projectId: record.projectId,
        worktree: record.worktree,
        ...(record.hidden !== null ? { hidden: record.hidden } : {}),
        ...(record.subagent ? { subagent: true as const } : {}),
        ...(record.readOnly ? { readOnly: true as const } : {}),
        instanceId: record.instanceId,
        model: record.model,
        effort: record.effort,
        permissionMode: record.permissionMode,
        remoteThreadId: record.remoteThreadId,
        modelPending: !!record.instanceId,
        mark: this.markOf(record),
        message: {
          content: record.prompt,
          clientRequestId: `remote-subagent:${record.delegationId}`,
          // A follow-up on a thread that may be paused by a usage limit refuses, as a follow-up on one computer does.
          ...(record.remoteThreadId ? { refuseWhilePaused: true } : {}),
          ...(deadlineMinutes ? { deadlineMinutes } : {})
        }
      }, {
        computerName: name,
        context: this.context(record.node),
        call: (method, params, idem) => this.call(record, method, params, idem),
        created: (id) => {
          remoteThreadId = id
          this.records.update(record.delegationId, { remoteThreadId: id })
          this.expiry.setRemoteThread(record.childThreadId, id)
          this.deps.setRunsOn(record.childThreadId, { ...this.runsOn(record.node), ref: qualifyId(record.node, id) })
        }
      })
      // The person sees it on the subagent and in the chat that started it; the agent, in the answer of its call.
      const runsOn: ThreadRunsOn = { ...this.runsOn(record.node), ref: qualifyId(record.node, started.remoteThreadId), ...(started.modeLimit ? { modeLimit: started.modeLimit } : {}) }
      this.deps.setRunsOn(record.childThreadId, runsOn)
      this.deps.modeSet?.(record.childThreadId, runsOn)
      const runId = sentRunId(started.sent)
      if (!runId) {
        const refused = sendRefusal(started.sent, name)
        throw new DomainRpcError(refused.code, refused.message)
      }
      // That computer took the limit and stops the run itself, by its running time: this one no longer stops it by the clock.
      const limitTaken = deadlineMinutes !== undefined && isRecord(started.sent) && started.sent[ROUTED_DEADLINE_KEY] === deadlineMinutes
      this.records.update(record.delegationId, { remoteRunId: runId, state: 'running', lastError: null, lastSeenAt: new Date(this.now()).toISOString(), ...(limitTaken ? { deadlineAt: null } : {}) })
      this.seen.set(record.delegationId, 'starting')
      this.deps.changed(record.childThreadId)
      // A new thread there gets its expiry now; one that cannot be set yet is sent on a later pass.
      await this.sendExpiry(record.childThreadId)
      return { ok: true, remoteThreadId: started.remoteThreadId, remoteRunId: runId }
    } catch (error) {
      const code = codeOf(error)
      const message = code === 'agent_reach' ? remoteThreadRefusal(error, name).message : messageOf(error)
      this.records.update(record.delegationId, { lastError: message })
      if (REMOTE_START_TRANSIENT.has(code)) return { ok: 'pending', message }
      // Refused for good: the task ends here with the reason, and a thread made for it there is archived. Deleting
      // is that computer's own choice; nothing is lost there without it.
      this.setState(record, 'done')
      if (remoteThreadId && !record.remoteThreadId)
        await this.call(record, 'threads.archive', { threadId: remoteThreadId, archived: true, force: true }).catch(() => undefined)
      if (onRefusal === 'settle') await this.deps.engine.settleRemoteRun(record.childRunId, 'failed', { error: `${name} refused the task: ${message}` })
      return { ok: false, code, message }
    }
  }

  /** Reads the far run; once it ended, ends the stand-in with its status and final message. */
  private async follow(record: RemoteSubagentRecord): Promise<void> {
    const name = this.computerName(record.node)
    let run: Record<string, unknown>
    try {
      const got = await this.call(record, 'runs.get', { threadId: record.remoteThreadId, runId: record.remoteRunId })
      if (!isRecord(got) || !isRecord(got.run)) throw new DomainRpcError('bad_reply', `${name} sent an unreadable run.`)
      run = got.run
      this.noteModel(record.childThreadId, got.model)
    } catch (error) {
      const code = codeOf(error)
      if (code === 'run_not_found' || code === 'thread_not_found') {
        this.setState(record, 'done')
        await this.deps.engine.settleRemoteRun(record.childRunId, 'failed', { error: `The task's thread on ${name} is gone.` })
        return
      }
      this.records.update(record.delegationId, { lastError: messageOf(error) })
      // Its starter may not have it followed any more, or this computer may do nothing there any more: the task ends here.
      if (code === STAYS_HERE || lostThere(error)) await this.deps.engine.settleRemoteRun(record.childRunId, 'failed', { error: messageOf(error) })
      return
    }
    const status = String(run.status) as RunStatus
    const stamp = { lastError: null, lastSeenAt: new Date(this.now()).toISOString() }
    if (status === 'paused') this.notifyUsageLimit(record, run)
    if (!TERMINAL_RUN_STATUSES.has(status)) return this.stillWorking(record, status, stamp)
    // The run ended, but the thread there may not be done with the task: work its agent left running (a background
    // command, a monitor) tells it when it ends, and the task's result is the answer of the turn that ends with nothing
    // left, as for a subagent on this computer.
    const after = await this.workAfterRun(record, run)
    if (after === 'retry') return
    if (after === 'busy' || after.status === 'paused') {
      if (await this.pastLimitWhileWaiting(record)) return
      if (after !== 'busy') {
        this.notifyUsageLimit(record, after)
        return this.stillWorking(record, 'paused', stamp)
      }
      return this.stillWorking(record, 'running', stamp)
    }
    const final = String(after.status) as RunStatus
    // The text after the task's own message: the last answer, of whichever turn gave it.
    let text: string | undefined
    try {
      text = await this.resultText(record, run)
    } catch (error) {
      const reads = (this.answerReads.get(record.delegationId) ?? 0) + 1
      if (isTransient(error) && reads < ANSWER_READS) {
        // Its end is known and its answer is not: the task stays open until both are, or the answer would be lost.
        this.answerReads.set(record.delegationId, reads)
        this.records.update(record.delegationId, { ...stamp, lastError: messageOf(error) })
        return
      }
      text = `[The task ended, but its answer could not be read from ${name} (${messageOf(error)}). Read it in its thread there: ${qualifyId(record.node, record.remoteThreadId!)}.]`
    }
    const outcome = isRecord(after.outcome) ? after.outcome : {}
    const ended: RunOutcome = {
      ...(typeof outcome.error === 'string' ? { error: `On ${name}: ${outcome.error}` } : {}),
      // A person who stopped it there stopped it; anything else that cut it off did not.
      ...(outcome.interruptedBy === 'user' ? { interruptedBy: 'user' } : {})
    }
    this.records.update(record.delegationId, { ...stamp, waitingInput: false })
    await this.deps.engine.settleRemoteRun(record.childRunId, terminalStatus(final), Object.keys(ended).length ? ended : undefined, text)
    if (text) this.deps.recordMessage(record.childThreadId, 'assistant', text)
    this.setState(record, 'done')
  }

  /** Keeps what that computer says the task's run runs on, once it says it (the run has a model from its first turn on). */
  private noteModel(childThreadId: string, model: unknown): void {
    if (!isRecord(model) || typeof model.instanceId !== 'string' || typeof model.model !== 'string' || !model.model) return
    this.deps.setModel(childThreadId, {
      instanceId: model.instanceId,
      llmProvider: typeof model.llmProvider === 'string' ? model.llmProvider : '',
      model: model.model,
      ...(typeof model.effort === 'string' ? { effort: model.effort } : {}),
      ...(typeof model.name === 'string' ? { name: model.name } : {})
    })
  }

  /** Wake the parent once for this pause and keep following the remote run. */
  private notifyUsageLimit(record: RemoteSubagentRecord, run: Record<string, unknown>): void {
    const { delegations, inbox } = this.deps.engine
    const task = delegations.get(record.delegationId)
    if (task?.status !== 'running' || typeof run.runId !== 'string') return
    const inboxId = `inbox:remote-usage-limit:${record.delegationId}:${run.runId}`
    if (inbox.get(inboxId)) return
    const outcome = isRecord(run.outcome) ? run.outcome : undefined
    const pause = isRecord(outcome?.pause) ? outcome.pause : undefined
    const reset = pause?.estimated === false && typeof pause.until === 'string' ? Date.parse(pause.until) : NaN
    const title = this.deps.titleOf(record.childThreadId) ?? record.childThreadId
    const computer = this.computerName(record.node)
    const text = notice({ kind: 'work_wait', ref: task.delegationId }, [
      `Subagent "${title}" on ${computer} paused after reaching a usage limit.`,
      ...(Number.isFinite(reset) ? [`The provider reports a reset at ${new Date(reset).toISOString()}.`] : []),
      'If you need to keep going while it is paused, you can stop it with thread_stop using the subagent title. Check that work on the remote thread has stopped before starting a replacement. If the user allows a different model, use model_list on that computer and start a replacement with thread_create.'
    ])
    inbox.append({
      inboxId,
      threadId: task.parentThreadId,
      starter: this.deps.engine.store.starterOf(task.childRunId),
      runId: task.parentRunId,
      kind: 'reconcile_notice',
      payload: { childRunId: task.childRunId, text }
    })
  }

  /** The task still works there (`status`, the run's or `running` for a turn after it): what the subagent's row shows. */
  private async stillWorking(record: RemoteSubagentRecord, status: RunStatus, stamp: { lastError: null; lastSeenAt: string }): Promise<void> {
    // A question or approval there is not stored in its runs; it is read on its own.
    const pending = await this.call(record, 'orchestrator.pendingQuestions', { threadId: record.remoteThreadId }).catch(() => undefined)
    const waitingInput = isRecord(pending) && Array.isArray(pending.pending) ? pending.pending.length > 0 : record.waitingInput
    const activity: RemoteSubagentOverlay['activity'] = waitingInput ? 'needs_input' : status === 'paused' ? 'paused' : status === 'queued' || status === 'starting' ? 'starting' : 'working'
    const before = this.seen.get(record.delegationId)
    this.seen.set(record.delegationId, activity)
    this.records.update(record.delegationId, { ...stamp, waitingInput })
    if (before !== activity || waitingInput !== record.waitingInput || record.lastError) this.deps.changed(record.childThreadId)
  }

  /**
   * After the task's run there ended: `busy` while the thread there still works for it (`ThreadBackgroundWork.busy`: a
   * turn runs, a notice waits to start one, or something its agent left will tell it), else the newest run there, whose
   * end is the task's. A paused continuation is returned while the thread is busy so its parent can hear about the
   * pause. `retry` when that computer did not answer: nothing is settled on a guess. A computer too old to
   * say `busy` is read by what it lists (its agent's monitors, commands and holds, its provider's work).
   */
  private async workAfterRun(record: RemoteSubagentRecord, run: Record<string, unknown>): Promise<'busy' | 'retry' | Record<string, unknown>> {
    let work: unknown
    try {
      work = await this.call(record, 'threads.backgroundWork', { threadId: record.remoteThreadId })
    } catch (error) {
      if (isTransient(error)) {
        this.records.update(record.delegationId, { lastError: messageOf(error) })
        return 'retry'
      }
      // A refusal of this read says nothing about the work: the run's end settles the task, as before.
      return run
    }
    let busy = false
    if (isRecord(work)) {
      const listed = Array.isArray(work.items) ? work.items : []
      busy = typeof work.busy === 'boolean'
        ? work.busy
        : work.providerWork === true || listed.some((item) => isRecord(item) && item.kind !== 'wake')
    }
    const outcome = isRecord(run.outcome) ? run.outcome : undefined
    const pause = isRecord(outcome?.pause) ? outcome.pause : undefined
    const resumed = pause?.endedBy === 'resume' || pause?.endedBy === 'resume_now'
    if (busy && !resumed) return 'busy'
    try {
      const got = await this.call(record, 'runs.list', { threadId: record.remoteThreadId, limit: resumed ? 20 : 1 })
      const runs = isRecord(got) && Array.isArray(got.runs) ? got.runs.filter(isRecord) : []
      if (resumed) {
        // A person's run may be queued behind the pause. Follow only runs that continue the task's own run.
        let previous = record.remoteRunId
        for (let index = runs.length - 1; index >= 0; index -= 1) {
          const next = runs[index]
          if (typeof next.runId !== 'string' || !isRecord(next.outcome) || next.outcome.continuationOf !== previous) continue
          if (next.status === 'paused') return next
          previous = next.runId
        }
      }
      if (busy) return 'busy'
      const newest = runs[0]
      if (newest && typeof newest.ordinal === 'number' && typeof run.ordinal === 'number' && newest.ordinal > run.ordinal) {
        // A turn after the task's own that has not ended (an older computer, between the work's end and the turn).
        if (!TERMINAL_RUN_STATUSES.has(String(newest.status) as RunStatus)) return 'busy'
        return newest
      }
    } catch (error) {
      if (!busy && isTransient(error)) {
        this.records.update(record.delegationId, { lastError: messageOf(error) })
        return 'retry'
      }
      /* refused: the task's own run stands */
    }
    return busy ? 'busy' : run
  }

  /**
   * A task whose limit that computer counts (`limitMinutes` taken there) is no longer counted there once its run ended:
   * while it waits on its background work, the limit runs here as wall time from the task's start. Past it, the task
   * ends here, and the next pass stops the thread there.
   */
  private async pastLimitWhileWaiting(record: RemoteSubagentRecord): Promise<boolean> {
    if (!record.limitMinutes || record.deadlineAt) return false
    if (this.now() < Date.parse(record.createdAt) + record.limitMinutes * 60_000) return false
    await this.deps.engine.settleRemoteRun(record.childRunId, 'interrupted', {
      error: `Stopped after its ${record.limitMinutes}-minute limit on ${this.computerName(record.node)} while it waited on its background work.`
    })
    this.kick()
    return true
  }

  /** The task's computer and this one, which name the threads in what is sent there and read from there. */
  private context(node: string): QualifyContext {
    return outgoingTo(this.deps.names(), node)
  }

  /**
   * The far run's final message, with where its work is when it had a worktree there. Throws when that computer did not
   * give the message; a workspace it refuses to name is left out.
   */
  private async resultText(record: RemoteSubagentRecord, run: Record<string, unknown>): Promise<string | undefined> {
    // Named as a window here reads that thread: its links open here, and a parent that sends one back names it there.
    const snapshot = qualifyRoutedResult('thread.snapshot', await this.call(record, 'thread.snapshot', { threadId: record.remoteThreadId, transcript: true }), this.context(record.node))
    const text = finalAssistantText(isRecord(snapshot) ? snapshot.messages : undefined, typeof run.userMessageId === 'string' ? run.userMessageId : null)
    if (!record.worktree) return text
    try {
      const status = await this.call(record, 'workspace.getStatus', { threadId: record.remoteThreadId })
      const metadata = isRecord(status) && isRecord(status.metadata) ? status.metadata : undefined
      if (typeof metadata?.branch === 'string') {
        const head = typeof metadata.headSha === 'string' ? ` at ${metadata.headSha.slice(0, 12)}` : ''
        return `${text ?? ''}\n\n[The work is on branch ${metadata.branch}${head} on ${this.computerName(record.node)}.]`.trim()
      }
    } catch (error) {
      // Not read this time: tried again like the message, and at last left out.
      if (isTransient(error) && (this.answerReads.get(record.delegationId) ?? 0) + 1 < ANSWER_READS) throw error
      /* no workspace to name */
    }
    return text
  }

  /**
   * Tells the far run to stop, then the thread when that run is over: what it left running there (its background work, a
   * turn that work started) is the task's too, whether or not this computer had read the run's end. `done` once that
   * computer answered; when it left the work running (a person there works in the thread), the row says so. The Stop is
   * whoever's asked for it here, which need not be who started the task.
   */
  private async stopThere(record: RemoteSubagentRecord): Promise<void> {
    if (!record.remoteThreadId) return this.setState(record, 'done')
    const starter = this.deps.engine.getRun(record.childRunId)?.outcome?.stoppedBy ?? this.starterOf(record)
    const stop = (runId?: string): Promise<unknown> => this.call({ node: record.node, childThreadId: record.childThreadId, starter }, 'orchestrator.abort', {
      threadId: record.remoteThreadId,
      ...(runId ? { runId } : {}),
      clientRequestId: `remote-subagent:${record.delegationId}:stop${runId ? '' : '-thread'}`,
      ...this.markOf(record)
    })
    const leftBecause = (answer: unknown): unknown => isRecord(answer) && answer.stopped === false ? answer.left : undefined
    try {
      let left = record.remoteRunId ? leftBecause(await stop(record.remoteRunId)) : 'run_not_active'
      // A later task on the same thread is its own: only the run named above was this task's.
      if (left === 'run_not_active' && !this.hasLaterTask(record)) left = leftBecause(await stop())
      if (left === 'not_started_by_this_computer')
        this.records.update(record.delegationId, { lastError: `${this.computerName(record.node)} did not stop it: someone there is working in its thread, or in one below it.` })
      this.setState(record, 'done')
    } catch (error) {
      const code = codeOf(error)
      // A run or thread that is gone there has nothing left to stop.
      if (code === 'run_not_found' || code === 'thread_not_found') return this.setState(record, 'done')
      this.records.update(record.delegationId, { lastError: messageOf(error) })
      if (code === STAYS_HERE || lostThere(error)) this.setState(record, 'done')
    }
  }

  /** Whether the parent gave the subagent another task after this one, which now works in the same thread there. */
  private hasLaterTask(record: RemoteSubagentRecord): boolean {
    const tasks = this.records.listForChildThread(record.childThreadId)
    return tasks.slice(tasks.findIndex((task) => task.delegationId === record.delegationId) + 1).some((task) => task.state !== 'done')
  }
}
