import type { PermissionMode } from '../../shared/permissionMode'
import type {
  Agent,
  AgentOrigin,
  ChatImageAttachment,
  ChatMessage,
  ChatMode,
  NativeLlmContext,
  QueuedMessage,
  Task,
  Thread
} from '../../shared/types'
import type { SubagentNoticeItem } from '../../shared/subagents'
import type { ThreadLeaseHandle } from '../queue/ThreadExecutionLease'
import type { WorkspaceExecutionContext } from '../../shared/workspace'
import { AgentRegistry } from '../agents/AgentRegistry'
import { TaskQueue } from '../tasks/TaskQueue'
import type { MessageEstimate } from './contextEstimate'
import { createNativeContext, hasConversationHistory, isNativeContextBase, isNativeLastTurnUsage, isNativePromptCache, NATIVE_HISTORY_UNAVAILABLE, normalizeNativeContext } from './nativeContext'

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

/**
 * One steer waiting for a live turn to read it. A person's typed steer has only its text. A promoted queue
 * item carries its id, and what the item carried when it was promoted (its permission limit, the agent it came
 * from), so the entry can stand in for the item if the item is gone: a steer the turn never reads becomes a
 * turn of its own with that identity, never merged into a person's text and never under a looser mode. An
 * agent's note that joins a run (`thread_send`) carries the sender and the mode it may run in.
 */
export interface SteerEntry {
  text: string
  itemId?: string
  permissionMode?: PermissionMode
  /** The computer a person sent this from, so a turn it becomes is stopped if that computer is blocked. */
  sentFrom?: { node: string }
  origin?: AgentOrigin
  /** The promoted item's chat mode and images, so a steer the turn never reads comes back as the message it was. */
  mode?: ChatMode
  images?: ChatImageAttachment[]
  /** A voice chat message steered mid-turn: the provider gets the read-aloud instruction for this reply. */
  spoken?: true
  /** An agent promoted the item: nothing here may settle a question or approval the user has been asked. */
  byAgent?: true
  /**
   * The transcript message that shows this steer inside the running turn. A turn that never reads the text hides
   * it again: the text then runs as a turn of its own, whose prompt shows it once.
   */
  echoId?: string
  /**
   * A bot turn's own steer (`BotTurnSteer`): the token the bot engine took it under. Read, it is accepted there; handed
   * back, it goes back to the engine, never to the thread's queue (nothing else is ever steered into a bot's turn).
   */
  botSteer?: string
}

/** The images a drain's steers carry, in the order they were steered: they go to the model with the joined text. */
export function steerImages(entries: readonly SteerEntry[]): ChatImageAttachment[] {
  return entries.flatMap((entry) => entry.images ?? [])
}

export interface ActiveTurnControl {
  abort: AbortController
  /** The Run Engine run this turn executes, so a Stop aimed at one run cannot abort a later turn of the thread. */
  runId?: string
  pendingSteer: SteerEntry[]
  /** Notices (subagent results) the steers in `pendingSteer` carry, until the model reads them or the turn ends. */
  carriedSteers?: Array<{ inboxIds: string[]; effectId: string; text: string; subagentNotice?: SubagentNoticeItem[] }>
  /**
   * The provider's turn is over: the model reads nothing more, though the turn still saves its reply and checkpoint.
   * A steer from here on is a follow-up turn at once (first in the queue), never a steer the turn would hold unread.
   */
  inputClosed?: boolean
  /**
   * A remote turn's steers its provider never took (`RemoteTurnOptions.drainSteer`), taken as the turn ends so they run
   * as follow-ups like the thread's own unread steers. A provider that reads steers only between turns never takes them.
   */
  takeExternalSteers?: () => SteerEntry[]
}

/**
 * Counts transcript changes across every session of this process, so a session made again for the same thread never
 * repeats a revision an earlier one gave out (`ThreadSession.transcriptRevision`).
 */
let transcriptRevisions = 0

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
  private modelHistory: NativeLlmContext | undefined = createNativeContext()

  get nativeContextIfAvailable(): NativeLlmContext | undefined {
    return this.modelHistory
  }

  get nativeContext(): NativeLlmContext {
    if (!this.modelHistory) throw new Error(NATIVE_HISTORY_UNAVAILABLE)
    return this.modelHistory
  }

  set nativeContext(context: NativeLlmContext) {
    this.modelHistory = context
  }
  /**
   * Only on a copy read for the context gauge (`measuredSession`): the estimate of each active message, made in the
   * read worker. Its `nativeContext` then holds no messages, and the gauge sums these instead.
   */
  gaugeEstimates?: MessageEstimate[]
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
  /** The messages a person sent while the stopped turn still ended, in the order sent (`stopping`). */
  sentAfterStop: string[] = []
  /**
   * Who stopped the thread's last turn: a person (their Stop, or the Stop of the thread that launched this one) or an
   * agent. Kept while the thread shows stopped, so its end is not announced to the person who stopped it.
   */
  stoppedBy?: 'person' | 'agent'
  /**
   * Queued messages sent now (Steer) while the turn was still being set up, in the order sent. They wait at the
   * front of the queue and join the turn as soon as it runs; a turn that ends before it runs leaves them to go
   * first. Cleared with the admission.
   */
  steerOnStart: string[] = []
  /**
   * Ends the waits of a turn that is still being set up (its worktree, the snapshot it starts from) when a Stop comes
   * then, so a repository another operation holds cannot keep a stopped thread busy. Cleared once the turn runs.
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
  lastMeasuredInput: number | null = null
  lastMeasuredCacheRead: number | null = null
  lastMeasuredCacheWrite: number | null = null
  lastMeasuredContextSignature: string | null = null
  measuredAtHistoryLength = 0
  failedConnectionRequest: import('../../shared/types').OrchestratorSendInput | null = null
  /** The mode limit the failed request was sent under (a device's), so its Retry runs under it too. */
  failedConnectionLimit: import('../../shared/permissionMode').PermissionMode | null = null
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
  /** Released from memory (`ThreadResidency`): a use of this object is re-resolved to the thread's current session. */
  released = false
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
  /** Cross-process execution lease held while a main-thread turn runs. */
  executionLease: ThreadLeaseHandle | null = null
  /** Steer item ids already injected this turn (one-time drain). */
  drainedExternalSteerIds = new Set<string>()
  /**
   * Per-thread agent/task registries (Phase 4 multi-tenant).
   * Selection must never swap these between threads.
   */
  agents: AgentRegistry = new AgentRegistry()
  tasks: TaskQueue = new TaskQueue()

  constructor(threadId: string) {
    this.threadId = threadId
  }

  /** A message or queued item was added, updated or removed in place. */
  noteTranscriptChanged(): void {
    this.transcriptRevision = ++transcriptRevisions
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
    nativeContext?: NativeLlmContext,
    queue?: QueuedMessage[],
    agents?: Agent[],
    tasks?: Task[],
    modelOverride?: Thread['modelOverride']
  ): void {
    this.messages = [...messages]
    this.modelOverride = modelOverride ? structuredClone(modelOverride) : undefined
    const context = nativeContext
      ? normalizeNativeContext(nativeContext)
      : hasConversationHistory(messages) ? undefined : createNativeContext()
    this.modelHistory = context
    this.queue = queue ? structuredClone(queue) : []
    if (agents) this.agents.load(agents)
    if (tasks) this.tasks.load(tasks)
    const savedUsage = context?.lastTurnUsage
    const lastTurnUsage = isNativeLastTurnUsage(savedUsage) ? savedUsage : undefined
    this.lastMeasuredInput = lastTurnUsage?.input ?? null
    this.lastMeasuredCacheRead = lastTurnUsage?.cacheRead ?? null
    this.lastMeasuredCacheWrite = lastTurnUsage?.cacheWrite ?? null
    this.lastMeasuredContextSignature = lastTurnUsage?.signature ?? null
    this.measuredAtHistoryLength = lastTurnUsage?.measuredAtHistoryLength ?? 0
    if (!lastTurnUsage && context?.lastTurnUsage) {
      delete context.lastTurnUsage
    }
    if (context?.promptCache !== undefined && !isNativePromptCache(context.promptCache)) {
      delete context.promptCache
    }
    if (context?.contextBase !== undefined && !isNativeContextBase(context.contextBase)) {
      delete context.contextBase
    }
    this.activeToolCallMessageIds.clear()
    this.callToMessage.clear()
    this.activeThinkingMessageId = null
    this.activeAssistantMessageId = null
    this.lastCompletedAssistantMessageId = null
    this.lastCompletedAssistantContent = ''
    this.failedConnectionRequest = null
    this.failedConnectionLimit = null
  }
}
