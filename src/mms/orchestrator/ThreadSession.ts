import { AsyncLocalStorage } from 'node:async_hooks'
import type {
  Agent,
  CacheObservation,
  ChatMessage,
  ContextMeasurement,
  QueuedMessage,
  Task,
  Thread,
  ThreadContextState
} from '../../shared/types'
import type { DeliveryController } from './DeliveryController'
import type { ThreadLeaseHandle } from '../queue/ThreadExecutionLease'
import type { WorkspaceExecutionContext } from '../../shared/workspace'
import { AgentRegistry } from '../agents/AgentRegistry'
import { TaskQueue } from '../tasks/TaskQueue'
import { normalizeContextState } from './contextUsage'

/**
 * Where a delegated `shared` child works: its parent's folder. `access: 'write'` is a general-purpose child with every
 * tool its parent has; absent or `'read-only'` is a read-only child (`delegate_task` `readOnly`, and every `shared`
 * child started before the two were separate).
 */
export interface SharedWorkspace {
  path: string
  parentThreadId: string
  access?: 'read-only' | 'write'
}

/** Whether a child working in `shared` is a read-only one. */
export function isReadOnlyShared(shared: SharedWorkspace | null | undefined): boolean {
  return Boolean(shared) && shared!.access !== 'write'
}

export interface ActiveTurnControl {
  abort: AbortController
  /** The Run Engine run this turn executes, so a Stop aimed at one run cannot abort a later turn of the thread. */
  runId?: string
  /** The turn the runtime started on its own that this one shows (`ContinuationInfo.id`). */
  continuationId?: string
  /** Set while the turn is over but for a command its reply waits for (`TurnStatus`): ends that wait, and the turn. */
  endWait?: () => void
  /** The turn's delivery of queued steers, notes and notices (`DeliveryController`), once its provider is called. */
  delivery?: DeliveryController
  /**
   * The provider's turn is over: the model reads nothing more, though the turn still saves its reply and checkpoint.
   * A steer from here on is a follow-up turn at once (first in the queue), never a steer the turn would hold unread.
   */
  inputClosed?: boolean
}

/**
 * Counts transcript changes across every session of this process, so a session made again for the same thread never
 * repeats a revision an earlier one gave out (`ThreadSession.transcriptRevision`).
 */
let transcriptRevisions = 0

/** A thread as async work remembers it: always its id, and its session only while the thread is in memory. */
export interface SessionHandle {
  readonly threadId: string
  session: ThreadSession | null
}

/**
 * The thread the running code works for. Every timer, socket and process started here keeps this context for as long as
 * it lives, often long after the turn. So the context holds a session's handle, never the session: releasing a thread
 * (`ThreadSession.release`) cuts the handle once, whatever still holds it.
 */
export class SessionContext {
  private readonly storage = new AsyncLocalStorage<SessionHandle>()

  run<T>(session: ThreadSession, work: () => T): T {
    return this.storage.run(session.handle, work)
  }

  current(): SessionHandle | undefined {
    return this.storage.getStore()
  }
}

/** Mutable per-thread execution state owned by MMS. */
export class ThreadSession {
  readonly threadId: string
  /**
   * Changes whenever the transcript or the queue may have changed what a window shows: the arrays are replaced, or a
   * row is added, updated or removed (`noteTranscriptChanged`). Read for `thread.snapshot` `messagesMark` without
   * walking the messages.
   */
  transcriptRevision = ++transcriptRevisions
  private transcriptRows: ChatMessage[] = []
  get messages(): ChatMessage[] {
    return this.transcriptRows
  }
  set messages(value: ChatMessage[]) {
    this.transcriptRows = value
    this.noteTranscriptChanged()
  }
  /** Last authoritative provider context measurement for this thread. */
  contextMeasurement: ContextMeasurement = { kind: 'unknown' }
  /** Last prompt-cache observation for this thread. */
  cacheObservation: CacheObservation = { kind: 'unknown' }
  /**
   * Only on a copy read for the context gauge (`measuredSession`): the thread's latest model-delivered
   * `headEntryId` computed in the read worker without loading the full transcript.
   */
  gaugeHeadEntryId?: string | null
  /** Per-thread model selection; absent means use global settings. */
  modelOverride: Thread['modelOverride'] | undefined
  activeTurn: ActiveTurnControl | null = null
  /**
   * Set synchronously when a turn is admitted and cleared only once the whole turn (post-turn
   * actions, checkpoint, execution-lease release) has settled. `activeTurn` alone is not enough:
   * it is assigned after several awaits and cleared before the post-turn phase.
   */
  turnAdmitted = false
  /** The run that owns the admission, recorded by `startTurn` when the `turn.start` effect carries it, whoever reserved it (a send or a queue drain); absent before that, and for a turn that does not run through the engine. */
  admissionRunId: string | undefined
  /** A queue drain requested while the turn was still settling; run once admission is cleared. */
  drainAfterSettle = false
  /**
   * The provider instance a running turn is on, when the thread was switched to another one meanwhile. The turn
   * finishes there; once it has settled its process and Mousse credentials end, unless the thread switched back.
   */
  switchedFromInstance: string | undefined
  /** Stop requested after admission but before the turn created its abort controller. */
  abortRequested = false
  /**
   * A person's Stop ended this thread's turn, which is still ending (its checkpoint and cleanup). The thread already
   * shows stopped; the turn's own late phases are not shown, and a message sent meanwhile goes first and runs as soon
   * as the turn has ended. Cleared with the admission.
   */
  stopping = false
  /**
   * Who stopped the thread's last turn: a person (their Stop, or the Stop of the thread that launched this one) or an
   * agent. Kept while the thread shows stopped, so its end is not announced to the person who stopped it.
   */
  stoppedBy?: 'person' | 'agent'
  /** What the thread showed when its turn was admitted, if that was a stopped turn (`OrchestratorService.showStopped`). */
  stoppedTurnBefore?: import('../../shared/types').TurnState
  /**
   * Ends a turn that has not started when a Stop comes then, the waits of its setup too (its worktree, the snapshot it
   * starts from), so a repository another operation holds cannot keep a stopped thread busy. Made by the setup, or by a
   * Stop that comes before it. Cleared once the turn runs, and with the admission.
   */
  setupStop: AbortController | null = null
  /** The wait the windows were last told the queue's pending messages have (`QueuedMessage.waitsFor`). */
  queueWaitShown: import('../../shared/types').QueuedMessageWait | null = null
  activeToolCallMessageIds = new Map<string, string>()
  /** Provider tool call id → timeline message id for the turn's calls, finished ones too (parents of later children). */
  callToMessage = new Map<string, string>()
  activeThinkingMessageId: string | null = null
  activeAssistantMessageId: string | null = null
  lastCompletedAssistantMessageId: string | null = null
  lastCompletedAssistantContent = ''
  failedConnectionRequest: import('../../shared/types').OrchestratorSendInput | null = null
  /** Who started the run whose connection failed. */
  failedConnectionStarter: import('../../shared/access').Starter = 'unknown'
  private queueRows: QueuedMessage[] = []
  get queue(): QueuedMessage[] {
    return this.queueRows
  }
  set queue(value: QueuedMessage[]) {
    this.queueRows = value
    this.noteTranscriptChanged()
  }
  /** When true, no further turns/drain may execute for this thread. */
  deleted = false
  /** What async work started for this thread keeps of it (`SessionContext`). */
  readonly handle: SessionHandle
  /** Released from memory (`ThreadResidency`): a use of this object is re-resolved to the thread's current session. */
  get released(): boolean {
    return this.handle.session === null
  }
  /** Project cwd for this thread (resolved path; never process.chdir). */
  projectCwd: string | null = null
  workspace: WorkspaceExecutionContext | null = null
  /** The `workspace.workspaceNote` the agent was last told, so the next turns in the project folder do not repeat it. */
  workspaceNoteGiven: string | null = null
  /**
   * A delegated child with `workspace: 'shared'` runs in its parent's workspace path instead of provisioning its own
   * (SPEC §14.2). `access: 'write'` has every tool its parent has; any other value (a child saved before `access`
   * existed included) is a read-only child, held to read-only tool access.
   */
  sharedWorkspace: SharedWorkspace | null = null
  /**
   * A scheduled run's thread works on the project's own checkout (`workspaceBinding.policy ===
   * 'primary'`): its turns never provision a worktree.
   */
  primaryCheckout: { path: string } | null = null
  /** Execution lease held while a main-thread turn runs. */
  executionLease: ThreadLeaseHandle | null = null
  /** Takes the running turn's agent out of its folder (`enterFolder`). */
  leaveFolder?: () => void
  /**
   * Per-thread agent/task registries (Phase 4 multi-tenant).
   * Selection must never swap these between threads.
   */
  agents: AgentRegistry = new AgentRegistry()
  tasks: TaskQueue = new TaskQueue()

  constructor(threadId: string) {
    this.threadId = threadId
    this.handle = { threadId, session: this }
  }

  /** A message or queued item was added, updated or removed in place. */
  noteTranscriptChanged(): void {
    this.transcriptRevision = ++transcriptRevisions
  }

  /** The thread left memory (`releaseIfIdle`), saved: work that still runs in this session's context lets it go. */
  release(): void {
    this.handle.session = null
  }

  isTurnActive(): boolean {
    return this.activeTurn !== null && !this.activeTurn.abort.signal.aborted
  }

  /** A live turn whose model still reads steers: running, not stopped, and its provider's turn not over yet. */
  takesSteer(): boolean {
    return this.isTurnActive() && !this.activeTurn!.inputClosed
  }

  isTurnRunning(): boolean {
    return this.turnAdmitted || this.activeTurn !== null
  }

  load(
    messages: ChatMessage[],
    contextState?: ThreadContextState,
    queue?: QueuedMessage[],
    agents?: Agent[],
    tasks?: Task[],
    modelOverride?: Thread['modelOverride']
  ): void {
    this.messages = [...messages]
    this.modelOverride = modelOverride ? structuredClone(modelOverride) : undefined
    const normalized = normalizeContextState(contextState)
    this.contextMeasurement = normalized.measurement
    this.cacheObservation = normalized.cache
    this.gaugeHeadEntryId = undefined
    this.queue = queue ? structuredClone(queue) : []
    if (agents) this.agents.load(agents)
    if (tasks) this.tasks.load(tasks)
    this.activeToolCallMessageIds.clear()
    this.callToMessage.clear()
    this.activeThinkingMessageId = null
    this.activeAssistantMessageId = null
    this.lastCompletedAssistantMessageId = null
    this.lastCompletedAssistantContent = ''
    this.failedConnectionRequest = null
  }
}
