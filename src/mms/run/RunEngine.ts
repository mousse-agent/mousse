import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { SQLOutputValue } from 'node:sqlite'
import { commonStarter, readStarter, type Starter } from '../../shared/access'
import type { ExecutionBinding, TurnOrigin } from '../../shared/harness/types'
import type { PermissionMode } from '../../shared/permissionMode'
import { narrowAgentAccess, type AgentAccessLevel } from '../../shared/settings'
import type { ModelOverride } from '../../shared/providerInstances'
import type { SubagentForkOrigin } from '../../shared/subagents'
import { DaemonEpoch } from './DaemonEpoch'
import { CommandRejection, fail, reject, RunStoreError } from './db/RunStoreError'
import { reservedAddressTitle } from './addressing'
import { inheritedAgentChain, inheritedAgentHops } from './agentHops'
import { ProviderBackgroundWork } from './ProviderBackgroundWork'
import { MovedCommands } from './MovedCommands'
import { chainAllowsContinuation, continuationPrompt, RESTART_CONTINUATION_CAP, RESTART_SOURCE, restartContinuesWork, type NotContinuedReason } from './restartContinuation'
import { AgentChains, chainIdOf, holdAsksNotify } from './AgentChains'
import { isFencedSource, isFollowUpSource, isPauseHeldSource, isResumeSource } from './delegation/sources'
import { cancelAcknowledgedWakes, recoverWakesOnBoot } from './delegation/wake'
import { runEngineTreeFacts, webhookRootToKeep } from './webhookProvenance'
import { deliverBotResults, withoutBotParentRows, type BotExecutionPort, type BotWorkHold } from './delegation/botPort'
import { botWorkInto } from './delegation/botWork'
import { DIRECT_FORK_DELEGATION_PREFIX, isDirectForkDelegation, putTakeaway, TAKEAWAY_KIND } from './delegation/forkedSubagent'
import { RemoteLaunchRecords } from './delegation/remoteLaunches'
import { RemoteSubagentRecords } from './delegation/remoteSubagents'
import { RemoteExpiryRecords } from './delegation/remoteExpiry'
import { RemoteArchiveRecords } from './delegation/remoteArchive'
import { RunTimeLimitRecords } from './runTimeLimits'
import { Delegations } from './Delegations'
import { EffectOutbox } from './EffectOutbox'
import { ContextTransfers } from './handoff/Transfers'
import { Inbox } from './Inbox'
import { MessageQueue } from './MessageQueue'
import { enqueueMessage, holdQueueAfterStop, insertQueuedMessage, type EnqueueMessageInput } from '../queue/ThreadMessageQueue'
import type { QueuedMessage } from '../../shared/types'
import type { Answerer } from './approvalRights'
import { DEFAULT_HEARTBEAT_MS } from './Reconciler'
import type { RestartNote } from './restartNote'
import type { RunStore } from './RunStore'
import { bumpStopGenerations, currentStopGeneration, isRunAdmissionStale } from './stopGeneration'
import { strandedQueuedRuns } from './strandedRuns'
import { recordRunResultText } from './delegation/hold'
import { writeTerminalRun, type RunTerminalStatus } from './terminal'
import { OpenQuestions } from './OpenQuestions'
import { ThreadApprovals, type BootRecovery } from './ThreadApprovals'
import { ThreadMutex } from './ThreadMutex'
import { ToolInvocations } from './ToolInvocations'
import {
  LOCAL_ACTION_SOURCES,
  stoppedByPerson,
  TERMINAL_EFFECT_STATUSES,
  TERMINAL_RUN_STATUSES,
  isSendTurnPayload,
  leaseOwner,
  type AgentActor,
  type AttemptRecord,
  type BotDelegation,
  type BotTurnPayload,
  type DelegationRecord,
  type DelegationWake,
  type DelegationWorkspace,
  type EffectRecord,
  type ProviderCheckpoint,
  type ProviderRef,
  type ReceiptRecord,
  type DaemonEndCause,
  type RestartCause,
  type RunOutcome,
  type RunPause,
  type RunPauseEnd,
  type RunRecord,
  type RunResumePayload,
  type RunStatus,
  type SteerTurnPayload,
  type ThreadEvent,
  type TransferRecord,
  type TransferType
} from './types'

/** Why text can't go into a running turn: it isn't known where one of them came from (`RunStore.sharesRun`). */
const OTHER_STARTER = 'other_starter'

export type RunCommand =
  | {
      kind: 'send'
      threadId: string
      /** The devices it came from: the one that sent it, or for work a run makes, those of that run. */
      starter: Starter
      clientRequestId: string
      source: string
      userMessageId?: string
      /** SPEC §16.4: the terminal run this send continues; recorded as `outcome.continuationOf`. */
      continuationOfRunId?: string
      /** Required with `continuationOfRunId` when that run is `uncertain`. */
      acknowledgeUncertain?: boolean
      /**
       * With `continuationOfRunId`: the send recovers work a restart cut off (a bot's assigned recovery), so it is
       * refused unless the continued run was cut off by the daemon's stop and no Stop of the thread came after it was
       * admitted (`continuationRefusal`).
       */
      restartRecovery?: boolean
      /** A restart the owner tapped: refused unless this ended run is still the thread's latest (`continuationRefusal`). */
      predecessorRunId?: string
      /**
       * A follow-up on a subagent's thread (`continue_subagent`): the run and its delegation row are
       * written in one transaction. Without it, a run a person makes on a subagent's thread is
       * tracked the same way (`FOLLOW_UP_SOURCES`).
       */
      delegation?: SendDelegation
      /**
       * The message text; kept only as digests: of a tracked delegation, and on the send's receipt, so a
       * repeated `clientRequestId` with other text is refused instead of answered with another message's run.
       */
      prompt?: string
      /** A Steer target supplied by the caller must match the receipt on retry. */
      explicitSteerRunId?: string
      /** Recoverable queue payload of a person's Steer, written with the send's receipt. */
      steer?: { runId: string; message: Omit<EnqueueMessageInput, 'threadId' | 'runId' | 'clientRequestId' | 'steerRunId' | 'intent'> }
      /**
       * With `steer`: an agent's message that joins the thread's running reply when it may (`thread_send`), and is an
       * ordinary send when it may not. Decided inside the transaction, so no start, binding or pause slips in between:
       * the run must be the thread's active one with its turn bound. `refusal` is the host's part (a waiting question, a turn that takes
       * nothing more), read in the same transaction. Why it did not join is the result's `notJoined`.
       */
      agentJoin?: { refusal: () => string | undefined }
      /**
       * SPEC §17.3: the run takes the answers of a dead run's approval requests that no turn was given yet, inside the
       * send's own admission, when no request of the thread still waits. A send never answers a request.
       */
      deliverApprovals?: true
      /**
       * SPEC §17.4: the answered approval requests this send is the continue turn of; handed to the
       * run it creates in the same transaction, so the answers cannot be delivered twice or lost.
       */
      bindDelivery?: { requestIds: string[] }
      /**
       * Another thread's agent sent it (`thread_send`): the `agent.action` event is written with the run,
       * and on a paused thread it waits behind the pause (`heldByPause`) instead of ending it.
       */
      actor?: AgentActor
      /**
       * The run is for a message an agent queued earlier (its audit event was written when it was queued): it is
       * remembered as an agent's, with the count of agent messages in a row, exactly as a send with an `actor`, but
       * writes no event and waits behind a pause like any agent's message (the queue holds such an item while a pause lasts).
       */
      agentOrigin?: { hops: number; chain?: string; runId?: string; webhookRooted?: boolean }
      /**
       * The run delivers settle notices (SPEC §15.1): it carries the count of agent messages in a row of the runs the
       * notices are about and adds none of its own. It is not an agent's message.
       */
      noticeHops?: number
      /** With `noticeHops`: the chain of the messages the notices are about; the turn stays in it (issue #1442). */
      noticeChain?: string
      /**
       * With `noticeHops`: the runs that sent those messages. For a provider's continuation: the runs that started the
       * tasks it reports on, whose first it carries on (`RunOutcome.noticeRuns`).
       */
      noticeRuns?: string[]
      /**
       * A message held at its chain's budget that the person's Continue sends (issue #1443): its hold is settled and the
       * message counted with the run, in one transaction, so it stays held until its run exists and is never sent twice.
       */
      chainHold?: string
      /**
       * A person's message that waits behind a usage-limit pause instead of ending it: on a paused thread the run
       * is created `queued`, the pause and its timer stay, and the result says so (`heldByPause`). The sender
       * queues it; the queue holds it until the continue turn has run or the pause is cancelled.
       */
      queueBehindPause?: boolean
      /**
       * A follow-up a parent thread on another computer sends to a subagent here: a paused thread refuses it
       * (`thread_paused`) instead of ending the pause or waiting behind it; that computer keeps the follow-up.
       * A follow-up from a parent on the same computer waits behind the pause.
       */
      refuseWhilePaused?: boolean
      /**
       * The sender was verified as this profile's own user in the owner's signed roster (a linked phone's send through the
       * remote bridge, source `remote`). Recorded as `outcome.sentByOwner`, so the run holds `person` (`startedByPerson`).
       */
      sentByOwner?: true
    }
  | { kind: 'stop'; threadId: string; clientRequestId: string; runId: string; actor?: AgentActor }
  | {
      kind: 'steer'
      threadId: string
      clientRequestId: string
      runId: string
      actor?: AgentActor
      delivery: Omit<SteerTurnPayload, 'runId' | 'threadId' | 'inboxIds'>
    }

/** The delegation row a follow-up `send` writes with its run (the child thread is the command's). */
export interface SendDelegation {
  parentThreadId: string
  parentRunId: string
  prompt: string
  wake: DelegationWake
  /** The follow-up's access level, narrowed the same way. */
  accessLevel?: AgentAccessLevel
  /** The subagent's workspace policy, role and selection, copied from its first task. */
  workspace?: DelegationWorkspace | null
  role?: string | null
  provider?: string | null
  model?: string | null
  effort?: string
  /**
   * A person's follow-up on a review they started from the app (issue #3456): the task is marked as the review's first
   * one was (`delegation/forkedSubagent.ts`), so it never reaches, wakes or holds the parent either.
   */
  directFork?: true
}

export type CommandResult =
  | {
      status: 'accepted'
      runId: string
      sequence: number
      replayed: boolean
      steerMessageId?: string
      steerDeliveredRunId?: string
      /** A send that ended the thread's pause in its transaction: the paused run, and the resume item it had (SPEC §5). */
      endedPause?: { runId: string; resumeItemId?: string }
      /** A send with `queueBehindPause` that found the thread paused: the paused run, whose pause it left in place. */
      heldByPause?: { runId: string }
      /** A send with `agentJoin` that did not join the running reply, and why; it was admitted as an ordinary send. */
      notJoined?: string
      /** A steer that reached the run after its provider's turn was over: it runs as the next turn instead (set by the orchestrator). */
      followUp?: true
    }
  | { status: 'rejected'; reason: string; sequence: number; replayed?: boolean }
  | {
      status: 'ignored'
      reason: string
      runId?: string
      activeRunId?: string | null
      sequence: number
      replayed?: boolean
    }

export type { RunTerminalStatus } from './terminal'

/**
 * The reason of a Stop that reached a thread from the thread that launched it (`OrchestratorService.stopLaunchedThreads`):
 * the runs it ends record `interruptedBy: 'launcher'`, never a person's Stop.
 */
export const LAUNCHER_STOP_REASON = 'launcher_stopped'

/** A Stop of one thread and everything below it (`RunEngine.stopSubtree`). */
export interface StopRequest {
  threadId: string
  /** Why: `user`, `cli`, `remote`, `task_cancel`, `thread_deleted`, `archived`, `launcher_stopped`. Recorded on the runs it cancels. */
  reason: string
  /** Who asked: what it ends on another computer is stopped there only as theirs. Absent: it can't be told, so nothing is. */
  starter?: Starter
  /** A repeat with the same id returns the first result and raises no generation. */
  clientRequestId?: string
  /** Aims the Stop at this run: valid only while it is the thread's active run; otherwise it is ignored without cascading. */
  runId?: string
  /** The thread that asked (`task_cancel`): its own task into the subtree gets no notice row. */
  requesterThreadId?: string
  /** Also cancels the runs a person queued on `threadId` (today's `clearQueue`). */
  clearQueue?: boolean
  /**
   * Another thread's agent asked for the Stop (`thread_stop`): everything it ends is recorded as the
   * agent's (`interruptedBy: 'agent'`) and one `agent.action` event is written in the same transaction.
   */
  actor?: AgentActor
  /**
   * An agent's own Stop with no other thread's change to audit (`task_cancel` of its subagent, and the
   * launched threads such a Stop reaches): everything it ends is the agent's, and no `agent.action` event is written.
   */
  byAgent?: boolean
}

export interface StopResult {
  /**
   * `ignored`: the Stop named a run that is not the thread's active run (`reason`, and the run's
   * `outcome` when it ended). `rejected`: its `clientRequestId` belongs to another command.
   */
  status: 'stopped' | 'ignored' | 'rejected'
  replayed: boolean
  reason?: string
  threadId: string
  runId?: string
  outcome?: { status: RunStatus; error?: string; interruptedBy?: string }
  /** The subtree: the thread, then every subagent below it. */
  threads: string[]
  /** The generation each thread of the subtree has now. */
  generations: Record<string, number>
  /** Runs that were active: `stopRequested` is set and a `turn.interrupt` is queued; the caller aborts them locally. */
  activeRuns: Array<{ threadId: string; runId: string }>
  /** Queued runs that ended `cancelled`, and paused runs whose pause the Stop ended. */
  cancelledRuns: Array<{ threadId: string; runId: string }>
  /** Delegations that were `running` and are `cancelled` now, deepest first. */
  delegations: string[]
  /** Inbox rows of the subtree that were acknowledged. */
  acknowledgedRows: string[]
  /** The bot work (activation) a Stop went to through the bot port (`stopBotWork`): a retry reaches that work or none. */
  botWork?: string
  /** An `ignored` Stop named a run that is not of the bot work now on the thread: nothing of the thread is touched for it. */
  otherBotWork?: true
}

/** The receipt of a Stop with a `clientRequestId`, scoped to the thread it was aimed at. */
export const stopReceiptKey = (threadId: string, clientRequestId: string): string => `stop-thread:${threadId}:${clientRequestId}`

export interface BootReport {
  interrupted: string[]
  /** Runs cut off by a crash while a non-idempotent tool was `started` (SPEC §12.5 step 4). */
  uncertain: string[]
  /** The daemon epoch this boot opened. */
  epoch: number
  /** Why the daemon before went down (`unknown` on a first boot, or for a row from before the record). */
  cause: RestartCause
  /** Whether this restart carries on the work it cut off (SPEC §12.9): not after a quit, nor with the setting off. */
  continues: boolean
  /** The continuation runs this boot started (SPEC §12.9). */
  continued: string[]
  /** Threads whose cut-off run this boot did not carry on: they show Continue. */
  notContinued: string[]
  /** Queued delegated child runs whose `turn.start` died with the daemon; they publish a failure. */
  orphanedChildren: string[]
  /** Queued wake runs whose `turn.start` died; their rows are pending again (rule 4 re-wakes). */
  recoveredWakes: string[]
  /** Queued runs whose `turn.start` died before they began; reconciler rule 5 settles them. */
  strandedQueued: string[]
  /** Saved approval requests the restart left (SPEC §17.6). */
  approvals: BootRecovery
}

/** A `delegate_task` request (SPEC §14.2), already validated by the tool host. */
export interface DelegationRequest {
  parentThreadId: string
  parentRunId: string
  /** `delegation:<parentRunId>:<toolCallId>`; a retry replays the first receipt. */
  clientRequestId: string
  prompt: string
  /**
   * Provider instance the child runs on (SPEC §13.8), already resolved by the host; absent: the
   * parent's. Recorded in the delegation row's `provider` column.
   */
  instanceId?: string
  model?: string
  effort?: string
  role?: string
  /** Who asked for a person's review from the app (`fork.origin` `direct`). Any other task is its parent run's. */
  startedBy?: Starter
  workspace: 'isolated' | 'shared'
  /**
   * A read-only child (`delegate_task` `readOnly`): it works in the parent's folder (`workspace: 'shared'`) with the
   * read-only tools only. Absent: the child has every tool its parent has, in either workspace.
   */
  readOnly?: boolean
  wake: DelegationWake
  title?: string
  /** The agent access level the child is granted (SPEC §15.1); the caller has already narrowed it by its own. */
  accessLevel?: AgentAccessLevel
  /**
   * A remote subagent (issue #469): the child runs on another of the user's computers. Its run here is a
   * stand-in with no `turn.start`; a `remote_subagents` row binds it to the run there instead.
   */
  remote?: RemoteDelegationTarget
  /**
   * A forked subagent (issue #3456): the child starts with a bounded copy of the parent's conversation up to a finished
   * run, carried by a `fork` transfer into the child that its first turn claims. With `origin: 'direct'` (a person's
   * review from the app) `parentRunId` is that finished run, not a live one, and the delegation is marked so its
   * result never reaches, wakes or holds the parent (`delegation/directFork.ts`).
   */
  fork?: DelegationFork
}

/** A forked subagent's fork point and what it runs on, as its `fork` transfer records them (`payload.subagentFork`). */
export type DelegationFork = SubagentForkOrigin & { sourceRunId: string }


/**
 * A personal bot's work starts a subagent, or sends more work to one that finished (`subagent_start`, `subagent_send`).
 * The bots made the child's thread and checked the model and the grant; the engine writes the delegation, its run and
 * its turn in one transaction, and asks the bot port before (authority) and right after (reservation).
 */
export interface BotDelegationRequest {
  parentThreadId: string
  /** The work's live main run. */
  parentRunId: string
  childThreadId: string
  /** A new subagent (its lineage is written), or more work for one of this work that finished. */
  newChild: boolean
  /** A retry with the same id returns the first result and starts nothing. */
  clientRequestId: string
  prompt: string
  instanceId: string
  model: string
  bot: BotDelegation
  /** What the bots start the subagent with; carried in its `turn.start` payload, never read here. */
  subagent: unknown
}

/** Where and how a remote subagent's task runs; the caller has already checked and narrowed all of it. */
export interface RemoteDelegationTarget {
  node: string
  /** The task as that computer's thread receives it (the subagent's guidance and the prompt). */
  prompt: string
  permissionMode: PermissionMode
  worktree: boolean
  /** The subagent is held read-only there (`threads.create` `readOnly`), in that computer's project folder. */
  readOnly?: boolean
  projectId: string | null
  instanceId: string | null
  model: string | null
  effort?: string
  deadlineAt: string | null
  /** The minutes of running time the task may use (`maxMinutes`); null for no limit. */
  limitMinutes?: number | null
  /** The far thread, for a follow-up on a subagent that already has one. */
  remoteThreadId?: string | null
}

export interface DelegationAccepted {
  delegationId: string
  childThreadId: string
  childRunId: string
  replayed: boolean
}

/** `thread.fork` (SPEC §16.2). */
export interface ForkThreadRequest {
  sourceThreadId: string
  /** The source run the fork starts after; the latest forkable run when absent or `latest_stable`. */
  atRunOrdinal?: number | 'latest_stable'
  title?: string
  /** A retry with the same id replays the first result. */
  clientRequestId: string
  /** A side chat (`ThreadLineage.relationship: 'side'`): the fork lives in the source's side panel, not in any list. */
  sideChat?: boolean
  /** The fork's id, chosen by a window that showed the side chat before it was made; absent: a new one. */
  forkId?: string
  /** The mode and the model a person chose for the fork; absent: its source's. */
  permissionMode?: PermissionMode
  model?: ModelOverride
  /** The thread whose agent or bot made the fork (`ForkStarter`); absent for a person's fork. */
  startedBy?: ForkStarter
  /** An agent on another computer made the fork (`ForkRemoteAgent`): written with the fork thread itself. */
  remoteAgent?: ForkRemoteAgent
}

/**
 * The agent on another of the user's computers that made a fork (a marked `thread.fork`): the fork records it as its
 * starter (`Thread.startedFrom.agent`) and runs no wider than `mode`, both written as the fork thread is created, before
 * anything can see the fork.
 */
export interface ForkRemoteAgent {
  node: string
  agent: { thread: string; title: string }
  /** The sender's mode. */
  mode: PermissionMode
}

/**
 * Who made a fork, as a `thread_create` thread records it: the calling thread becomes its launcher
 * (`Thread.createdByThreadId`), and a bot's thread names the bot (`Thread.startedByBot`). `hidden` keeps it out of the
 * person's sidebar; without it the fork shows there, as a person's does.
 */
export interface ForkStarter {
  threadId: string
  hidden?: boolean
}

export interface ForkAccepted {
  threadId: string
  transferId: string
  sourceRunId: string
  replayed: boolean
}

/** `thread.merge_back` (SPEC §16.2). */
export interface MergeBackRequest {
  forkThreadId: string
  clientRequestId: string
}

export interface MergeBackAccepted {
  transferId: string
  parentThreadId: string
  replayed: boolean
}

/**
 * The narrowest agent access level any of a thread's delegations carries (a row from before levels
 * existed counts as `lineage`), or undefined when it has none.
 */
export function narrowestAccess(tasks: ReadonlyArray<Pick<DelegationRecord, 'accessLevel'>>): AgentAccessLevel | undefined {
  return tasks.length ? narrowAgentAccess(...tasks.map((task) => task.accessLevel ?? 'lineage')) : undefined
}

/** A thread the engine asks its host to create: a delegated child or a fork. */
export type ThreadCreation =
  | { kind: 'delegation'; request: DelegationRequest }
  | { kind: 'fork'; threadId: string; sourceThreadId: string; sourceRunId: string; title?: string; sideChat?: boolean; permissionMode?: PermissionMode; model?: ModelOverride; startedBy?: ForkStarter; remoteAgent?: ForkRemoteAgent }

/** Source runs a fork may start after (SPEC §16.2): never `running` or `uncertain`. */
export const FORKABLE_RUN_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>([
  'completed',
  'failed',
  'interrupted',
  'cancelled'
])

/**
 * The agent, model and level a new subagent's thread is pinned to, whether named in the request or inherited from its
 * parent at launch. The delegation row records it, so the subagent shows what it runs on whatever its parent runs on later.
 */
export interface SubagentRunsOn {
  instanceId: string
  model: string
  effort?: string
}

/**
 * What the engine needs from the thread owner to create threads and child turns (it does not own
 * thread storage, transcripts or turn payloads). `createThread`
 * runs before the engine's transaction (thread storage is not the run database); when that
 * transaction fails the engine calls `deleteThread` to remove the orphan.
 */
export interface DelegationHost {
  /**
   * Creates a thread: a delegated child (project and model selection copied from the parent or the
   * request) or a fork (project and model selection copied from the source).
   */
  createThread(input: ThreadCreation): { threadId: string; runsOn?: SubagentRunsOn }
  /** Removes a thread `createThread` made whose engine rows never committed. Best effort. */
  deleteThread(threadId: string): void
  /** The `turn.start` payload that runs `prompt` as the child run's turn (inside the transaction). */
  buildChildTurnPayload(input: { childThreadId: string; childRunId: string; prompt: string; request: DelegationRequest }): unknown
  /** Waits for the folder a fork of the thread reads, or rejects saying it does not answer. Never under the thread's lock. */
  waitForForkFolder?(sourceThreadId: string): Promise<void>
  /** Gives the new fork its own copies of the files its messages carry. */
  keepForkFiles?(threadId: string, sourceThreadId: string): Promise<void>
  /** Pins a selected code checkpoint before the transfer is published. */
  pinForkCheckpoint?(threadId: string, sourceThreadId: string, sourceRunId: string): Promise<boolean>
  publishFork?(threadId: string): void
  discardFork?(threadId: string): Promise<void>
  /**
   * The subagents of `parentThreadId` already titled `title` (compared normalized, trashed ones
   * excluded), as child thread ids. Read under the parent's mutex, after the retry replay.
   */
  titleConflicts?(parentThreadId: string, title: string): string[]
  /**
   * Whether `threadId` still exists and is visible, so a follow-up a person makes on its subagent
   * may be tracked. Read before the transaction; absent means every thread is live.
   */
  threadLive?(threadId: string): boolean
}

/** `delegate_task` found a subagent with the same title among the caller's subagents; nothing was created. */
export class TitleTakenRejection extends CommandRejection {
  constructor(
    readonly title: string,
    /** The subagents holding the title; more than one only for older duplicates. */
    readonly childThreadIds: string[]
  ) {
    super('title_taken', `A subagent titled "${title}" already exists.`)
    this.name = 'TitleTakenRejection'
  }
}

/**
 * The thread id the transcript markers are recorded under, as the reconciler's own events are
 * (`RECONCILER_THREAD_ID`): the boot reads them through the events' thread index. The payload names the
 * run's thread.
 */
export const RESTART_TRANSCRIPTS_THREAD_ID = '__restart_transcripts__'
/** A run boot cut off; its thread's transcript still has to say so (`pendingRestartTranscripts`). */
const RESTART_TRANSCRIPT_PENDING = 'restart.transcript_pending'
/** The thread's transcript says the restart cut the run off. */
const RESTART_TRANSCRIPT_WRITTEN = 'restart.transcript_written'
/** Turn origins whose runs a thread turn does not continue after a restart: their own runner owns them. */
const NOT_CONTINUABLE_ORIGINS: ReadonlySet<TurnOrigin> = new Set(['bot', 'workflow', 'definition'])

const ACTIVE_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>([
  'starting',
  'running',
  'finalizing'
])

/**
 * Durable command entry point for runs (docs/run-engine/SPEC.md §4-§5).
 *
 * `dispatch` serialises commands per thread, replays receipts, and commits rows, events and the
 * receipt in one transaction. The `mark*` hooks are the Phase 1 bridge for the legacy
 * orchestrator: synchronous CAS writes against the epoch this engine last wrote for the run.
 *
 * Events: `event` (every ThreadEvent appended to the store, including outbox, tool-ledger and
 * reconciler events, after its commit and in `seq` order), `stop-requested` and `steer-accepted`
 * (`{threadId, runId}`, after the accepting commit).
 */
export class RunEngine extends EventEmitter {
  readonly store: RunStore
  private readonly mutex: ThreadMutex
  private readonly now: () => string
  /** Epoch this engine last wrote per non-terminal run; mark hooks CAS against it. */
  private readonly epochs = new Map<string, number>()
  readonly outbox: EffectOutbox
  readonly tools: ToolInvocations
  readonly daemonEpochs: DaemonEpoch
  /** Why this daemon is going down, once its shutdown started (`noteEnding`). */
  private endingCause: DaemonEndCause | null = null
  /** A cause noted before the boot opened this daemon's epoch, recorded once it does. */
  private pendingEndingCause: DaemonEndCause | null = null
  readonly inbox: Inbox
  /** The bots' word on whether a webhook request started a bot's run (`BotToolHost.webhookRun`); set once the bots are open. */
  botWebhook?: (runId: string) => boolean | undefined
  /** Every thread's queued and steered messages (`queue_messages`). */
  readonly queue: MessageQueue
  readonly delegations: Delegations
  /** Remote subagents' tasks and the runs on other computers that do them (issue #469). */
  readonly remoteSubagents: RemoteSubagentRecords
  /** The expiry each remote subagent's thread there must have (
emote_expiry). */
  readonly remoteExpiry: RemoteExpiryRecords
  readonly remoteArchive: RemoteArchiveRecords
  /** Running-time limits of runs on this computer (
un_time_limits). */
  readonly runTimeLimits: RunTimeLimitRecords
  /** Threads agents here launched on other computers (`thread_create` with `computer`, issue #1160). */
  readonly remoteLaunches: RemoteLaunchRecords
  /** Saved approval requests (SPEC §17). */
  readonly approvals: ThreadApprovals
  /** The provider's background work per thread, which a restart cuts off (SPEC §12.9). */
  readonly backgroundWork: ProviderBackgroundWork
  /** Commands moved to the background, until the agent was told how each ended (SPEC §12.9). */
  readonly movedCommands: MovedCommands
  /** The chains of agent messages and the messages held at their budget (issues #1442, #1443). */
  readonly chains: AgentChains
  /** Questions agents asked without waiting (`question_ask` with `wait: false`). */
  readonly openQuestions: OpenQuestions
  /** Fork and merge-back transfers (SPEC §16.2). */
  readonly transfers: ContextTransfers
  private delegationHost: DelegationHost | null = null
  /** The bots' side of a bot subagent (`BotExecutionPort`); null: no bot subagent starts or is delivered. */
  private botExecution: BotExecutionPort | null = null
  private readonly creatingForks = new Set<string>()
  /** Aborts the local execution of a claimed effect (the effect worker's `cancelInFlight`). */
  private inFlightCanceller: ((effectId: string) => boolean) | null = null
  private readonly pid: number
  /** Liveness interval of runs this engine executes itself (local actions; SPEC §12.4 rule 2). */
  private readonly heartbeatMs: number
  private daemonEpoch: number | null = null

  constructor(opts: {
    store: RunStore
    mutex?: ThreadMutex
    now?: () => string
    outbox?: EffectOutbox
    tools?: ToolInvocations
    /** Process id recorded in `daemon_epochs` and lease owners. Defaults to `process.pid`. */
    pid?: number
    /** The reconciler's heartbeat interval; local actions touch their run twice per interval. */
    heartbeatMs?: number
  }) {
    super()
    this.store = opts.store
    this.mutex = opts.mutex ?? new ThreadMutex()
    this.now = opts.now ?? (() => new Date(opts.store.db.clock()).toISOString())
    this.outbox = opts.outbox ?? new EffectOutbox(opts.store, { now: this.now })
    this.tools = opts.tools ?? new ToolInvocations(opts.store)
    this.daemonEpochs = new DaemonEpoch(opts.store)
    this.inbox = new Inbox(opts.store)
    this.queue = new MessageQueue(opts.store.db)
    this.delegations = new Delegations(opts.store, this.inbox)
    this.remoteSubagents = new RemoteSubagentRecords(opts.store)
    this.remoteExpiry = new RemoteExpiryRecords(opts.store)
    this.remoteArchive = new RemoteArchiveRecords(opts.store)
    this.runTimeLimits = new RunTimeLimitRecords(opts.store)
    this.remoteLaunches = new RemoteLaunchRecords(opts.store)
    this.approvals = new ThreadApprovals(opts.store, { outbox: this.outbox })
    this.backgroundWork = new ProviderBackgroundWork(opts.store)
    this.movedCommands = new MovedCommands(opts.store)
    this.chains = new AgentChains(opts.store)
    this.openQuestions = new OpenQuestions(opts.store)
    this.transfers = new ContextTransfers(opts.store)
    this.pid = opts.pid ?? process.pid
    this.heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
    opts.store.onEvent((event) => this.emit('event', event))
  }

  /** The epoch opened by `reconcileOnBoot`, or null before boot. */
  get epoch(): number | null {
    return this.daemonEpoch
  }

  /** Effect lease owner for this daemon, `"<epoch>:<pid>"`. Requires `reconcileOnBoot` first. */
  get leaseOwner(): string {
    if (this.daemonEpoch === null) fail('internal', 'Run engine has not booted.')
    return leaseOwner(this.daemonEpoch, this.pid)
  }

  /**
   * `admit` runs only for a command the engine has no receipt of, before anything is written; a
   * throw refuses it and leaves no run, event or receipt. A replay never runs it.
   */
  dispatch(command: RunCommand, opts?: { expectedSequence?: number; admit?: () => void }): Promise<CommandResult> {
    return this.mutex.withLock(command.threadId, () => this.decide(command, opts ?? {}))
  }

  /**
   * A send whose run and receipt are written in one transaction with what `write` writes for the new run: the run never
   * exists without it, and a crash leaves either all of it or none. A repeat with the same `clientRequestId` replays
   * the receipt and writes nothing.
   */
  sendWith(command: Extract<RunCommand, { kind: 'send' }>, write: (runId: string) => void): Promise<CommandResult> {
    return this.mutex.withLock(command.threadId, () => this.store.db.transaction((): CommandResult => {
      const result = this.decide(command, {})
      if (result.status === 'accepted' && !result.replayed) write(result.runId)
      return result
    }))
  }

  /** `sendWith` its `turn.start` effect (PR 6 §4, as `commitDelegation` does for a child). `payload` builds the effect's payload from the new run's id. */
  sendWithStart(command: Extract<RunCommand, { kind: 'send' }>, payload: (runId: string) => unknown): Promise<CommandResult> {
    return this.sendWith(command, (runId) => {
      this.outbox.enqueue({ threadId: command.threadId, runId, kind: 'turn.start', payload: payload(runId) })
      this.store.db.checkpoint('sendWithStart.beforeCommit')
    })
  }

  /** queued -> starting. Creates the `initial` attempt when the run has none. */
  markStarting(runId: string): RunRecord {
    return this.mark(runId, true, (run, expectedEpoch) => {
      requireStatus(run, ['queued'])
      const active = this.store.getActiveRun(run.threadId)
      if (active && active.runId !== run.runId)
        fail('conflict', `Thread ${run.threadId} already has active run ${active.runId}.`)
      // A person's message that was queued before the pause ends it by starting. Work started on the
      // thread's behalf never runs beside a pause: refused here, so its executor defers and the
      // pause and its timer stay intact.
      const paused = this.store.getPausedRun(run.threadId)
      if (paused) {
        // A message another thread's agent sent, or a scheduled run, is never a person's: it waits for the pause to end on its own.
        if (isFencedSource(run.source) || isPauseHeldSource(run.source) || run.outcome?.sentByAgent) fail('conflict', `Thread ${run.threadId} is paused by run ${paused.runId}.`)
        this.endPause(paused.runId, 'user_message')
      }
      const attemptId =
        run.activeAttemptId ??
        this.store.createAttempt({ runId: run.runId, reason: 'initial' }).attemptId
      // A person's message that waited out a Stop starts now, as new intent: it runs at the current
      // generation. Work started on behalf of a parent keeps the generation it was admitted at.
      if (!isFencedSource(run.source))
        this.store.db
          .statement('UPDATE runs SET stop_generation = ? WHERE run_id = ?')
          .run(currentStopGeneration(this.store, run.threadId), run.runId)
      const webhookRooted = webhookRootToKeep(runEngineTreeFacts(this), run.runId)
      return this.store.casRunStatus({
        runId: run.runId,
        expectedEpoch,
        status: 'starting',
        patch: { startedAt: this.now(), activeAttemptId: attemptId, ...(webhookRooted !== undefined ? { outcome: { ...run.outcome, webhookRooted } } : {}) }
      })
    })
  }

  /** starting -> running; the active attempt becomes running. */
  markRunning(runId: string): RunRecord {
    return this.mark(runId, false, (run, expectedEpoch) => {
      requireStatus(run, ['starting'])
      const next = this.store.casRunStatus({ runId: run.runId, expectedEpoch, status: 'running' })
      if (next.activeAttemptId)
        this.store.setAttemptStatus({
          attemptId: next.activeAttemptId,
          status: 'running',
          startedAt: this.now()
        })
      return next
    })
  }

  /** running -> finalizing. */
  markFinalizing(runId: string): RunRecord {
    return this.mark(runId, false, (run, expectedEpoch) => {
      requireStatus(run, ['running'])
      return this.store.casRunStatus({ runId: run.runId, expectedEpoch, status: 'finalizing' })
    })
  }

  /**
   * Any non-terminal status except `paused` -> terminal. The active attempt mirrors the run status.
   * `resultText` is the run's final assistant text; a delegated child run publishes it (SPEC §14.1).
   * A pause ends only through `endPause`, which also cancels its timer: ending a paused run here
   * would leave a `run.resume` pending that holds up every later resume on the thread.
   */
  markTerminal(
    runId: string,
    status: RunTerminalStatus,
    outcome?: RunOutcome,
    options: { resultText?: string } = {}
  ): RunRecord {
    return this.mark(runId, false, (run, expectedEpoch) => {
      if (run.status === 'paused') fail('conflict', `Run ${run.runId} is paused; end the pause with endPause.`)
      return this.writeTerminal(run, expectedEpoch, status, outcome, options.resultText)
    })
  }

  /**
   * running|finalizing -> paused (SPEC §5): the turn hit a usage limit and waits for it to reset. The
   * run stays non-terminal (its subagent work stays busy, its delegation `running`) but is no longer
   * active, so the thread accepts a person's message. The attempt is `interrupted`. With `resumeAt`
   * the `run.resume` effect that continues the run is enqueued in the same transaction. A run being
   * stopped is refused (`bad_request`): the Stop wins the race.
   */
  pauseRun(input: { runId: string; pause: RunPause; resumeAt?: string }): RunRecord {
    return this.mark(input.runId, false, (run, expectedEpoch) => {
      requireStatus(run, ['running', 'finalizing'])
      if (run.outcome?.stopRequested) fail('bad_request', `Run ${run.runId} is being stopped; it cannot be paused.`)
      const other = this.store.getPausedRun(run.threadId)
      if (other) fail('conflict', `Thread ${run.threadId} is already paused by run ${other.runId}.`)
      const next = this.store.casRunStatus({
        runId: run.runId,
        expectedEpoch,
        status: 'paused',
        patch: { outcome: { ...(run.outcome ?? {}), pause: input.pause } }
      })
      const attempt = next.activeAttemptId ? this.store.getAttempt(next.activeAttemptId) : null
      if (attempt && (attempt.status === 'pending' || attempt.status === 'running'))
        this.store.setAttemptStatus({ attemptId: attempt.attemptId, status: 'interrupted', completedAt: this.now() })
      if (input.resumeAt) {
        this.cancelDeadResumeTimers(run.threadId, run.runId)
        this.enqueueResume(next, input.pause.until, input.resumeAt)
      }
      return next
    })
  }

  /**
   * A pending `run.resume` of a run that is no longer paused can only be left behind by a bug; the
   * resume lane is first-in, first-out, so it would hold up this thread's real timers. Cancelled
   * before a new one is armed. Joins the caller's transaction.
   */
  private cancelDeadResumeTimers(threadId: string, exceptRunId: string): void {
    const now = this.now()
    for (const effect of this.outbox.listForThread(threadId, { status: 'pending' })) {
      if (effect.kind !== 'run.resume' || effect.runId === exceptRunId) continue
      const owner = effect.runId ? this.store.getRun(effect.runId) : null
      if (!owner || owner.status !== 'paused') this.outbox.cancel(effect.effectId, now, 'run_not_paused')
    }
  }

  /**
   * Resume now (or the timer's own request): continue the paused run. Only a run that is `paused`
   * (a `stale` pause still is); anything else is refused `conflict`, so a press on a banner that has
   * not caught up with a hand-over or Cancel gets feedback. The thread's pending `run.resume` timer is
   * replaced by one available now with `manual` set; a manual one already pending or running is left
   * alone and returned. An automatic timer that is running does not absorb the press: it acts on its
   * own payload, so it may rule the pause stale and end with nothing live. A manual timer is queued
   * behind it (the resume lane is first-in, first-out); if the running one hands the run over, the
   * manual one finds the pause ended and does nothing. Returns the effect.
   */
  requestResume(runId: string, manual: boolean): EffectRecord {
    return this.store.db.transaction(() => {
      const run = this.store.getRun(runId)
      if (!run || run.status !== 'paused') reject('conflict', `Run ${runId} is not paused.`)
      const effects = this.outbox.listForRun(runId).filter((effect) => effect.kind === 'run.resume')
      const running = effects.find((effect) => effect.status === 'running')
      if (running && (!manual || (running.payload as RunResumePayload).manual === true)) return running
      const pending = effects.filter((effect) => effect.status === 'pending')
      const manualPending = pending.find((effect) => (effect.payload as RunResumePayload).manual === true)
      if (manualPending) return manualPending
      const now = this.now()
      for (const effect of pending) this.outbox.cancel(effect.effectId, now, 'resume_requested')
      return this.enqueueResume(run, run.outcome?.pause?.until ?? now, now, manual)
    })
  }

  /**
   * Ends the pause of a `paused` run (SPEC §5). `resume` and `resume_now` hand the run over to its
   * continuation: `interrupted` by `provider`. `user_message`, `cancel`, `stop` and `deleted` end it
   * `cancelled` by `user`. `stale` is not an end: the reset passed long ago (the executor's 24 h rule,
   * SPEC §5), so the automatic timer is dropped and the run stays `paused` with `autoResume` off and
   * `pause.stale` set; only Resume now continues it. A pending `run.resume` is cancelled (for `stale`
   * only automatic ones: a Resume now already queued stays); a running one never is (its executor
   * settles itself and checks the run again). The terminal write publishes a subagent's result as for
   * any run. Joins the caller's transaction.
   */
  endPause(runId: string, endedBy: RunPauseEnd | 'stale'): RunRecord {
    return this.store.db.transaction(() => {
      const run = this.store.getRun(runId)
      if (!run || run.status !== 'paused' || !run.outcome?.pause) reject('conflict', `Run ${runId} is not paused.`)
      const now = this.now()
      for (const effect of this.outbox.listForRun(runId)) {
        if (effect.kind !== 'run.resume' || effect.status !== 'pending') continue
        if (endedBy === 'stale' && (effect.payload as RunResumePayload).manual === true) continue
        this.outbox.cancel(effect.effectId, now, endedBy)
      }
      if (endedBy === 'stale') return this.updatePause(runId, { autoResume: false, stale: true })
      const pause: RunPause = { ...run.outcome.pause, endedBy }
      const handedOver = endedBy === 'resume' || endedBy === 'resume_now'
      const next = this.writeTerminal(
        run,
        run.epoch,
        handedOver ? 'interrupted' : 'cancelled',
        handedOver
          ? { interruptedBy: 'provider', pause }
          : { interruptedBy: 'user', error: 'Paused by a usage limit; cancelled.', pause }
      )
      this.epochs.delete(runId)
      return next
    })
  }

  /**
   * Records the agent access level the run's turn was granted (`RunRecord.accessGrant`), only ever
   * narrower, without a status write. Returns the level now recorded.
   */
  recordAccessGrant(runId: string, level: AgentAccessLevel): AgentAccessLevel | undefined {
    return this.store.setRunAccessGrant(runId, level)
  }

  /** Changes fields of a paused run's `pause` (the resume item the executor wrote, `autoResume` after a stale timer). */
  updatePause(runId: string, patch: Partial<RunPause>): RunRecord {
    return this.store.db.transaction(() => {
      const run = this.store.getRun(runId)
      if (!run || run.status !== 'paused' || !run.outcome?.pause) reject('conflict', `Run ${runId} is not paused.`)
      const next = this.store.casRunOutcome({
        runId,
        expectedEpoch: run.epoch,
        outcomePatch: { pause: { ...run.outcome.pause, ...patch } }
      })
      if (this.epochs.has(runId)) this.epochs.set(runId, next.epoch)
      return next
    })
  }

  private enqueueResume(run: RunRecord, until: string, availableAt: string, manual = false): EffectRecord {
    const payload: RunResumePayload = {
      kind: 'resume',
      runId: run.runId,
      threadId: run.threadId,
      until,
      ...(manual ? { manual: true as const } : {})
    }
    return this.outbox.enqueue({ threadId: run.threadId, runId: run.runId, kind: 'run.resume', payload, availableAt })
  }

  /**
   * Publishes a provider checkpoint (session ID, conversation head, runtime key, optional native cut point)
   * atomically onto `attemptId`, gated on `(attemptId, expectedEpoch)` and non-terminal run status.
   * Rejects late writes after Stop/Cancel/timeout or superseded epochs (`stale_write` / `bad_request`).
   * Optionally marks claimed transfers (`consumeTransferIds`) consumed in the same SQLite transaction.
   */
  publishCheckpoint(input: {
    runId: string
    attemptId: string
    expectedEpoch: number
    checkpoint: ProviderCheckpoint
    consumeTransferIds?: readonly string[]
  }): AttemptRecord {
    return this.store.db.transaction(() => {
      const run = this.store.getRun(input.runId)
      if (!run) fail('bad_request', `Unknown run ${input.runId}.`)
      if (TERMINAL_RUN_STATUSES.has(run.status))
        fail('bad_request', `Run ${input.runId} is ${run.status}; its attempt is closed.`)
      const trackedEpoch = this.epochs.get(input.runId)
      if (run.epoch !== input.expectedEpoch || (trackedEpoch !== undefined && trackedEpoch !== input.expectedEpoch))
        fail('stale_write', `Run ${input.runId} is at epoch ${run.epoch}, not ${input.expectedEpoch}.`)
      if (run.activeAttemptId !== input.attemptId)
        fail('stale_write', `Attempt ${input.attemptId} is not active on run ${input.runId}.`)
      const attempt = this.store.getAttempt(input.attemptId)
      if (!attempt) fail('bad_request', `Unknown attempt ${input.attemptId}.`)

      const prior = input.checkpoint.headEntryId === undefined
        ? this.latestCheckpoint(run.threadId, input.checkpoint.instanceId)?.providerRef
        : undefined
      const resolvedHead = input.checkpoint.headEntryId !== undefined
        ? input.checkpoint.headEntryId
        : prior?.headEntryId
      const resolvedRuntimeKey = input.checkpoint.runtimeKey ?? prior?.runtimeKey
      const resolvedPreambleHash = input.checkpoint.preambleHash ?? prior?.preambleHash

      const nextRef: ProviderRef = {
        ...(attempt.providerRef ?? {}),
        provider: input.checkpoint.provider,
        instanceId: input.checkpoint.instanceId,
        sessionId: input.checkpoint.sessionId,
        ...(input.checkpoint.model !== undefined ? { model: input.checkpoint.model } : {}),
        ...(resolvedHead !== undefined ? { headEntryId: resolvedHead } : {}),
        ...(resolvedRuntimeKey !== undefined ? { runtimeKey: resolvedRuntimeKey } : {}),
        ...(input.checkpoint.nativeCutId !== undefined ? { nativeCutId: input.checkpoint.nativeCutId } : {}),
        ...(resolvedPreambleHash !== undefined ? { preambleHash: resolvedPreambleHash } : {})
      }

      const updated = this.store.setAttemptStatus({
        attemptId: attempt.attemptId,
        status: attempt.status,
        providerRef: nextRef
      })
      if (input.consumeTransferIds?.length) {
        this.transfers.acknowledgeClaimed({
          transferIds: input.consumeTransferIds,
          attemptId: input.attemptId,
          runId: input.runId
        })
      }
      this.store.appendEvent({
        threadId: run.threadId,
        runId: run.runId,
        type: 'session.checkpoint',
        payload: { attemptId: attempt.attemptId, providerRef: nextRef }
      })
      return updated
    })
  }

  /**
   * Returns the latest published session checkpoint for `(threadId, instanceId)` across the thread's
   * immutable attempts (most recent run/attempt first). `runStatus` distinguishes clean (`completed`)
   * from interrupted (`interrupted` / `uncertain`) sessions without a separate binding store.
   */
  latestCheckpoint(
    threadId: string,
    instanceId: string
  ): {
    runId: string
    attemptId: string
    runStatus: RunStatus
    providerRef: ProviderRef
    executionBinding?: ExecutionBinding
  } | null {
    const runs = [...this.store.listRuns(threadId)].sort((a, b) => b.ordinal - a.ordinal)
    for (const run of runs) {
      const attempts = [...this.store.listAttempts(run.runId)].sort((a, b) => b.ordinal - a.ordinal)
      for (const attempt of attempts) {
        if (attempt.providerRef?.instanceId === instanceId && attempt.providerRef.sessionId) {
          return {
            runId: run.runId,
            attemptId: attempt.attemptId,
            runStatus: run.status,
            providerRef: attempt.providerRef,
            executionBinding: attempt.executionBinding
          }
        }
      }
    }
    return null
  }

  /**
   * Records the provider session reference on the run's active attempt (SPEC §13.1). Not a run
   * status write: the run epoch is checked against the one this engine last wrote, never bumped,
   * and the attempt keeps its status.
   */
  recordProviderRef(runId: string, ref: ProviderRef): AttemptRecord {
    return this.store.db.transaction(() => {
      const run = this.store.getRun(runId)
      if (!run) fail('bad_request', `Unknown run ${runId}.`)
      if (TERMINAL_RUN_STATUSES.has(run.status))
        fail('bad_request', `Run ${runId} is ${run.status}; its attempt is closed.`)
      const expectedEpoch = this.epochs.get(runId) ?? run.epoch
      if (run.epoch !== expectedEpoch)
        fail('stale_write', `Run ${runId} is at epoch ${run.epoch}, not ${expectedEpoch}.`)
      const attempt = run.activeAttemptId ? this.store.getAttempt(run.activeAttemptId) : null
      if (!attempt) fail('bad_request', `Run ${runId} has no active attempt.`)
      return this.store.setAttemptStatus({
        attemptId: attempt.attemptId,
        status: attempt.status,
        providerRef: ref
      })
    })
  }

  /**
   * Records the execution binding on the run's active attempt (harness gateway). The first binding
   * of an attempt stands: a retry, steer restart or fork of it never rereads mutable defaults.
   * Returns the binding the attempt runs on.
   */
  recordExecutionBinding(runId: string, binding: ExecutionBinding): ExecutionBinding {
    const run = this.store.getRun(runId)
    if (!run) fail('bad_request', `Unknown run ${runId}.`)
    if (!run.activeAttemptId) fail('bad_request', `Run ${runId} has no active attempt.`)
    return this.store.setAttemptBinding(run.activeAttemptId, binding)
  }

  /**
   * The binding a run already runs on: its active attempt's, else the latest earlier attempt's
   * (a retry or recovery attempt keeps the binding of the attempt it replaces).
   */
  bindingForRun(runId: string): ExecutionBinding | undefined {
    const attempts = this.store.listAttempts(runId)
    for (let index = attempts.length - 1; index >= 0; index -= 1) {
      const binding = attempts[index].executionBinding
      if (binding) return binding
    }
    return undefined
  }

  /**
   * The binding of the latest earlier run on the thread that recorded one, on `instanceId` when
   * given (the run that last used the instance's native session of the thread).
   */
  previousBinding(threadId: string, beforeRunId: string, instanceId?: string): ExecutionBinding | undefined {
    const runs = this.store.listRuns(threadId)
    const before = runs.find((run) => run.runId === beforeRunId)?.ordinal ?? Number.POSITIVE_INFINITY
    for (const run of [...runs].sort((a, b) => b.ordinal - a.ordinal)) {
      if (run.ordinal >= before) continue
      const binding = this.bindingForRun(run.runId)
      if (binding && (instanceId === undefined || binding.instanceId === instanceId)) return binding
    }
    return undefined
  }

  /**
   * Boot recovery (SPEC §12.5 steps 1-5, §12.9), one transaction:
   * 1. open a daemon epoch and learn why the previous daemon went down;
   * 2. cancel process-bound effects in `pending|running` (`daemon_restart`);
   * 3. re-queue running replay-safe effects; revoke every live Mousse MCP credential row (the
   *    tokens existed only in the previous daemon's memory, SPEC §15.1);
   * 4. every active run becomes `uncertain` when the previous daemon crashed while one of the
   *    run's non-idempotent tools was `started`, otherwise `interrupted` by `daemon_restart` (a shutdown
   *    leaves the turns it cuts off active for this step). Unless the restart was a quit or
   *    `continueWork` is off, an interrupted run is carried on (§12.9): its continuation run and that
   *    run's `turn.start` are written before the cut-off run ends, so a parent waiting on the thread
   *    finds it busy. A send the previous daemon had begun (its `turn.start` claimed, the run still
   *    `queued`) never reached its provider: carried on, it stays queued and rule 5 starts it again;
   *    otherwise it is interrupted (`cutOffStart`). The message queue's own sends (`options.queued`)
   *    are its own. Every run cut off here gets a `restart.transcript_pending` event, kept until the
   *    orchestrator has written the thread's transcript line (`pendingRestartTranscripts`);
   * 5. the provider's background work the restart cut off (`ProviderBackgroundWork`) joins its thread's
   *    note and, when the restart carries work on, starts a continuation of its own on a thread that has
   *    none; one `restart.note` event per affected thread lists what was cut off. Stranded queued runs are
   *    listed (`queuedRunIds`; reconciler rule 5 restarts or cancels them). Delegated child runs and wake
   *    runs whose `turn.start` died are settled here (SPEC §14.3: a parent never waits forever).
   * Step 6 (heartbeat and reconciler) belongs to the profile that owns the worker (Phase 2b).
   */
  reconcileOnBoot(options: {
    queued?: (run: RunRecord) => boolean
    /** Carry on what the restart cut off (`runs.resumeAfterRestart`); off unless the profile says so. */
    continueWork?: boolean
    /** Threads whose work their own owner carries on after a restart (a bot's threads and its jobs' threads). */
    carriedOnElsewhere?: (threadId: string) => boolean
  } = {}): BootReport {
    this.epochs.clear()
    const report = this.store.db.transaction((): BootReport => {
      const now = this.now()
      const { epoch, previous, previousCrashed, previousCause } = this.daemonEpochs.begin(this.pid, now)
      // Every run this boot (and this daemon, until its own shutdown starts) ends as cut off by a restart records why the
      // daemon before went down: an update, a quit, a requested restart, a crash or a full disk (unknown for a row from
      // before the record).
      this.store.restartCause = previousCause ?? undefined
      this.endingCause = null
      const cause: RestartCause = previousCause ?? 'unknown'
      // Whether this restart carries on what it cut off: never after a person quit Mousse, nor with the setting off.
      const continues = previous !== null && options.continueWork === true && restartContinuesWork(cause)
      const elsewhere = (threadId: string): boolean => options.carriedOnElsewhere?.(threadId) === true
      const active = this.store
        .listNonTerminalRuns()
        .filter((run) => ACTIVE_STATUSES.has(run.status))
      // The turns the previous daemon had begun: read before step 2 cancels their effects.
      const claimedStarts = this.outbox.listRunning().filter((effect) => effect.kind === 'turn.start')
      this.outbox.cancelProcessBound('daemon_restart', now)
      this.outbox.requeueRunningReplaySafe(now)
      // SPEC §15.1: MCP tokens live only in the previous daemon's memory; their rows are dead.
      this.store.db.statement('UPDATE credentials SET revoked_at = ? WHERE revoked_at IS NULL').run(now)
      const interrupted: string[] = []
      const uncertain: string[] = []
      /** The continuation run each thread got from this boot (§12.9). */
      const continuations = new Map<string, RunRecord>()
      /** Threads whose cut-off run this boot did not carry on: they show Continue. */
      const notContinued = new Set<string>()
      /** The tools a crash may have cut off mid-call, per run: a saved approval request records them. */
      const uncertainTools = new Map<string, string[]>()
      /** Runs this boot cut off: their threads' transcripts still have to say so. */
      const cutOff: RunRecord[] = []
      const notes = new Map<string, Omit<RestartNote, 'epoch'>>()
      const noteFor = (threadId: string): Omit<RestartNote, 'epoch'> => {
        const note = notes.get(threadId) ?? { runIds: [], uncertainRunIds: [], cutOffTools: [], cause }
        notes.set(threadId, note)
        return note
      }
      for (const run of active) {
        const started = this.tools.listStarted(run.runId)
        const unsafe = previousCrashed ? started.filter((tool) => !tool.idempotent) : []
        if (unsafe.length) {
          const names = [...new Set(unsafe.map((tool) => tool.tool))]
          this.writeTerminal(run, run.epoch, 'uncertain', {
            uncertainReason: 'non_idempotent_tool_in_flight',
            error: `Non-idempotent tools were in flight when the daemon stopped: ${names.join(', ')}.`,
            // Why the daemon went down still holds for a run left uncertain (its transcript mark reads it).
            ...(previousCause ? { restartCause: previousCause } : {})
          })
          uncertain.push(run.runId)
          uncertainTools.set(run.runId, names)
          notContinued.add(run.threadId)
        } else {
          // Carried on: the continuation exists before the cut-off run ends, so its thread never reads as idle.
          if (continues && !elsewhere(run.threadId) && this.cutOffNotContinued(run, cause) === null)
            continuations.set(run.threadId, this.startRestartContinuation(run.threadId, run, cause, epoch))
          else notContinued.add(run.threadId)
          this.writeTerminal(run, run.epoch, 'interrupted', { interruptedBy: 'daemon_restart' })
          interrupted.push(run.runId)
        }
        cutOff.push(run)
        const note = noteFor(run.threadId)
        note.runIds.push(run.runId)
        if (unsafe.length) note.uncertainRunIds.push(run.runId)
        for (const tool of started)
          note.cutOffTools.push({
            runId: tool.runId,
            invocationId: tool.invocationId,
            tool: tool.tool,
            idempotent: tool.idempotent
          })
      }
      const orphanedChildren = this.settleOrphanedChildren()
      const recoveredWakes = recoverWakesOnBoot(this.store, this.outbox, now)
      // Release any transfer claims left behind by attempts that died with the previous daemon.
      this.transfers.releaseStaleClaims(new Set())
      // After children and wakes are settled their own way: what is still queued with a claimed send was cut off.
      for (const effect of claimedStarts) {
        const run = effect.runId ? this.store.getRun(effect.runId) : null
        if (!run || !cutOffStart(run, effect.payload)) continue
        const spent = this.startsSpent(run.runId)
        // A queued message owns it: the queue runs it in its turn (an unreadable queue counts as owning it), a few times
        // at most (`recoverInFlight`). A hidden one then leaves the queue and ends here, so its thread offers Continue.
        const itemId = (effect.payload as { queueItemId?: string }).queueItemId
        if ((itemId !== undefined || options.queued?.(run)) && !(spent && itemId !== undefined && this.queue.dropHidden(itemId))) continue
        // Its provider never had it: carried on, it is started again by rule 5, a few times at most.
        if (continues && !spent && !elsewhere(run.threadId) && this.cutOffNotContinued(run, cause) === null) continue
        this.writeTerminal(run, run.epoch, 'interrupted', { interruptedBy: 'daemon_restart' })
        interrupted.push(run.runId)
        cutOff.push(run)
        notContinued.add(run.threadId)
        noteFor(run.threadId).runIds.push(run.runId)
      }
      // The provider's background work died with its process: each thread is told what stopped, and a thread whose work
      // the restart carries on is woken for it when nothing else carries it on already.
      // A moved command is left out: its own record says how it really ended (`formatMovedCommandNote`).
      this.movedCommands.oweAll()
      for (const { threadId, tasks } of this.backgroundWork.takeAll()) {
        const note = noteFor(threadId)
        const cut = tasks.filter((task) => !this.movedCommands.hasTask(threadId, task.id))
        if (cut.length || !tasks.length) note.backgroundTasks = cut
        if (continues && !continuations.has(threadId) && !notContinued.has(threadId) && !elsewhere(threadId) && this.takesBackgroundContinuation(threadId))
          continuations.set(threadId, this.startRestartContinuation(threadId, null, cause, epoch))
      }
      // A restart that carries nothing on (a quit, the setting off) starts no automatic work either: a continuation an
      // earlier boot wrote ends, wherever it waits, cut off like the turn it carried on, so its thread offers Continue.
      // A person's own message that had not started is sent, as a message in the queue is.
      if (!continues)
        for (const run of this.store.listNonTerminalRuns()) {
          if (run.status !== 'queued' || run.source !== RESTART_SOURCE) continue
          this.writeTerminal(run, run.epoch, 'interrupted', { interruptedBy: 'daemon_restart' })
          interrupted.push(run.runId)
          cutOff.push(run)
          notContinued.add(run.threadId)
          noteFor(run.threadId).runIds.push(run.runId)
        }
      const strandedQueued: string[] = []
      for (const { run } of strandedQueuedRuns(this.store, this.outbox)) {
        const note = noteFor(run.threadId)
        note.queuedRunIds = [...(note.queuedRunIds ?? []), run.runId]
        strandedQueued.push(run.runId)
      }
      // `crashed` says why the transcript line reads Interrupted (a crash, or a restart); a write retried at a later boot
      // still has this boot's answer.
      for (const run of cutOff)
        this.store.appendEvent({ threadId: RESTART_TRANSCRIPTS_THREAD_ID, runId: run.runId, type: RESTART_TRANSCRIPT_PENDING, payload: { threadId: run.threadId, epoch, crashed: previousCrashed } })
      // SPEC §17.6: what waited for a provider in the dead process can only continue the thread now.
      // A bot's, a workflow's and an agent definition's runs belong to their own runner, which a thread turn does not
      // continue; every other run's request parks for the person.
      const approvals = this.approvals.recoverOnBoot(uncertainTools, (runId) => NOT_CONTINUABLE_ORIGINS.has(this.bindingForRun(runId)?.policy.origin ?? 'interactive'))
      for (const requestId of approvals.continued) {
        const record = this.approvals.get(requestId)
        if (!record) continue
        const note = noteFor(record.threadId)
        note.approvalRequestIds = [...(note.approvalRequestIds ?? []), requestId]
      }
      for (const [threadId, note] of notes)
        this.store.appendEvent({ threadId, type: 'restart.note', payload: { ...note, epoch } })
      // A subagent's question lives in the previous process's memory: nobody can answer it now.
      this.inbox.markAcknowledged(this.inbox.listOpenChildQuestions().map((row) => row.inboxId))
      this.settleAllWaitingDelegations()
      return {
        interrupted,
        uncertain,
        epoch,
        cause,
        continues,
        continued: [...continuations.values()].map((run) => run.runId),
        notContinued: [...notContinued],
        orphanedChildren,
        recoveredWakes,
        strandedQueued,
        approvals
      }
    })
    this.daemonEpoch = report.epoch
    // A stop that came while the daemon was still starting: recorded on the epoch now open.
    const pending = this.pendingEndingCause
    this.pendingEndingCause = null
    if (pending) this.noteEnding(pending)
    return report
  }

  /**
   * Why boot does not carry `run` on (§12.9), or null when it does: a Stop asked for it (or for an ancestor after it was
   * admitted), it is not a thread's own turn (a local action; a bot's, workflow's or agent definition's run, which their
   * runners recover; a turn delivering notices, a wake's or a queued one's, which are delivered again), it waits for a
   * person's answer to an approval (the answer
   * continues it), or the chain of automatic continuations ends (`chainAllowsContinuation`).
   */
  private cutOffNotContinued(run: RunRecord, cause: RestartCause): NotContinuedReason | null {
    if (run.outcome?.stopRequested || isRunAdmissionStale(this.store, run.runId)) return 'stopped'
    if (LOCAL_ACTION_SOURCES.has(run.source)) return 'not_a_thread_turn'
    if (NOT_CONTINUABLE_ORIGINS.has(this.bindingForRun(run.runId)?.policy.origin ?? 'interactive')) return 'not_a_thread_turn'
    const kind = turnPayloadKind(this.outbox.listForRun(run.runId).filter((effect) => effect.kind === 'turn.start').at(-1)?.payload)
    if (kind === 'bot' || kind === 'wake') return 'not_a_thread_turn'
    // The notices it was delivering go back to pending and are delivered again (rule 4): that carries it on.
    if (this.inbox.listDeliveredByRun(run.runId).length) return 'not_a_thread_turn'
    if (this.store.db
      .statement("SELECT 1 FROM approval_requests WHERE run_id = ? AND (status = 'pending' OR (status = 'answered' AND delivered_at IS NULL)) LIMIT 1")
      .get(run.runId))
      return 'waiting_for_person'
    return chainAllowsContinuation(this.store, run, cause)
  }

  /** Whether daemons stopped `RESTART_CONTINUATION_CAP` times while they set up the turn of `runId`: it may be what stops them, so nothing starts it again by itself. */
  startsSpent(runId: string): boolean {
    return this.outbox.listForRun(runId).filter((effect) => effect.kind === 'turn.start' && effect.status === 'cancelled' && effect.attempts > 0).length >= RESTART_CONTINUATION_CAP
  }

  /**
   * Whether a thread whose provider background work the restart cut off gets a continuation of its own: not while
   * something else will run there anyway (a queued run, a paused run, whose next turn carries the restart note), nor on a
   * thread whose latest run belongs to a bot, a workflow or an agent definition.
   */
  private takesBackgroundContinuation(threadId: string): boolean {
    if (this.store.getPausedRun(threadId)) return false
    if (this.store.listRuns(threadId).some((run) => run.status === 'queued')) return false
    // Not the run of a message that joined a reply: it ends cancelled, which is no Stop of the thread.
    const latest = this.store.latestRun(threadId)
    if (!latest) return true
    // A thread the person stopped stays stopped, whatever its provider left running.
    if (stoppedByPerson(latest.outcome) || isRunAdmissionStale(this.store, latest.runId)) return false
    return !NOT_CONTINUABLE_ORIGINS.has(this.bindingForRun(latest.runId)?.policy.origin ?? 'interactive')
  }

  /**
   * Writes the run that carries on what a restart cut off on `threadId` (§12.9): `cutOff`, or only its background work
   * when null. An ordinary send with source `restart`, so the turn executor runs it, rule 5
   * starts it again if a later restart strands it, and the Stop fence refuses it after a Stop. Joins boot's transaction.
   */
  private startRestartContinuation(threadId: string, cutOff: RunRecord | null, cause: RestartCause, epoch: number): RunRecord {
    const store = this.store
    const continuationOf = cutOff?.runId
    const carriedHops = inheritedAgentHops(store, threadId, RESTART_SOURCE, continuationOf)
    const chain = inheritedAgentChain(store, threadId, RESTART_SOURCE, continuationOf)
    const outcome: RunOutcome = {
      ...(continuationOf ? { continuationOf } : {}),
      ...(carriedHops !== undefined ? { agentHops: carriedHops } : {}),
      ...(chain ? { agentChain: chain } : {})
    }
    const run = store.createRun({
      threadId,
      // Which run started the background work a restart cut off isn't recorded: it may be any of the thread's.
      starter: cutOff ? cutOff.starter : commonStarter(store.listRuns(threadId).map((entry) => entry.starter)),
      source: RESTART_SOURCE,
      clientRequestId: `restart:${continuationOf ?? `${threadId}:epoch:${epoch}`}`,
      ...(Object.keys(outcome).length ? { outcome } : {})
    })
    const cutOffStart = cutOff ? this.outbox.listForRun(cutOff.runId).filter((effect) => effect.kind === 'turn.start').at(-1)?.payload : undefined
    const mode = modeOfTurnPayload(cutOffStart)
    // The model the cut-off turn ran on (a scheduled turn's own).
    const { modelOverride } = (isSendTurnPayload(cutOffStart) ? cutOffStart : {}) as { modelOverride?: unknown }
    this.outbox.enqueue({
      threadId,
      runId: run.runId,
      kind: 'turn.start',
      payload: {
        runId: run.runId,
        threadId,
        input: { content: continuationPrompt(cause, Boolean(cutOff)), ...(mode ? { mode } : {}) },
        reuseLastUser: false,
        displayUserMessage: false,
        source: RESTART_SOURCE,
        ...(modelOverride ? { modelOverride } : {})
      }
    })
    store.appendEvent({ threadId, runId: run.runId, type: 'restart.continuation', payload: { continuationOf: continuationOf ?? null, cause } })
    return run
  }

  /**
   * The continuation a restart started for `runId` (§12.9), if any. The thread then shows it running instead of
   * Continue on the cut-off turn.
   */
  restartContinuationOf(runId: string): RunRecord | null {
    const row = this.store.db
      .statement("SELECT run_id FROM runs WHERE source = ? AND json_extract(outcome, '$.continuationOf') = ? LIMIT 1")
      .get(RESTART_SOURCE, runId)
    return row ? this.store.getRun(String(row.run_id)) : null
  }

  /**
   * Whether a restart's continuation waits to start on `threadId` outside the thread's queue (§12.9): in its own
   * `turn.start`, or stranded by a later restart until rule 5 starts it again. The queue waits behind it. One that went
   * into the queue itself (its turn could not start) takes its place there instead.
   */
  hasQueuedRestartContinuation(threadId: string): boolean {
    const waiting = this.store.db
      .statement("SELECT run_id FROM runs WHERE thread_id = ? AND status = 'queued' AND source = ?")
      .all(threadId, RESTART_SOURCE)
      .map((row) => String(row.run_id))
    if (!waiting.length) return false
    const inQueue = new Set(this.queue.list(threadId).map((item) => item.runId))
    return waiting.some((runId) => !inQueue.has(runId))
  }

  /** Keeps the reply a run had so far, as its end would (`run.result`): for a run a shutdown cut off, which boot ends. */
  keepResultText(runId: string, text: string | undefined): void {
    const run = this.store.getRun(runId)
    if (run) recordRunResultText(this.store, run, text)
  }

  /**
   * Whether a restart's continuation has nothing left to do (§12.9): another run of its thread started after it was
   * written (a person's message ran first, and carried the restart note). It is then cancelled before it starts.
   */
  restartContinuationSuperseded(run: RunRecord): boolean {
    if (run.source !== RESTART_SOURCE) return false
    return Boolean(this.store.db
      .statement('SELECT 1 FROM runs WHERE thread_id = ? AND run_id <> ? AND started_at IS NOT NULL AND started_at >= ? LIMIT 1')
      .get(run.threadId, run.runId, run.requestedAt))
  }

  /**
   * Runs a boot cut off whose thread's transcript does not say so yet: a `restart.transcript_pending`
   * event with no `restart.transcript_written` after it, oldest first. Kept across boots, so a write that
   * a peer's lease or a failure held up is tried again at the next one. The markers live under their own
   * thread id (`RESTART_TRANSCRIPTS_THREAD_ID`), so this reads them through the events' thread index and
   * never scans the event log.
   */
  pendingRestartTranscripts(): RunRecord[] {
    const rows = this.store.db
      .statement(
        `SELECT p.run_id FROM thread_events p WHERE p.thread_id = ? AND p.type = ? AND p.run_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM thread_events w WHERE w.thread_id = p.thread_id AND w.type = ? AND w.run_id = p.run_id)
         ORDER BY p.seq`
      )
      .all(RESTART_TRANSCRIPTS_THREAD_ID, RESTART_TRANSCRIPT_PENDING, RESTART_TRANSCRIPT_WRITTEN)
    return rows.flatMap((row) => {
      const run = this.store.getRun(String(row.run_id))
      return run ? [run] : []
    })
  }

  /**
   * Whether the boot that cut `runId` off found that the previous daemon had crashed, from the latest
   * `restart.transcript_pending` event of the run. A marker an older build wrote has no answer: false (a restart).
   */
  restartTranscriptCrashed(runId: string): boolean {
    const row = this.store.db
      .statement(`SELECT payload FROM thread_events WHERE thread_id = ? AND type = ? AND run_id = ? ORDER BY seq DESC LIMIT 1`)
      .get(RESTART_TRANSCRIPTS_THREAD_ID, RESTART_TRANSCRIPT_PENDING, runId) as { payload?: unknown } | undefined
    if (!row || typeof row.payload !== 'string') return false
    try {
      return (JSON.parse(row.payload) as { crashed?: unknown }).crashed === true
    } catch {
      return false
    }
  }

  /** The thread's transcript now says the restart cut `runId` off (or never will): `pendingRestartTranscripts` drops it. */
  markRestartTranscriptWritten(run: RunRecord): void {
    this.store.appendEvent({ threadId: RESTART_TRANSCRIPTS_THREAD_ID, runId: run.runId, type: RESTART_TRANSCRIPT_WRITTEN, payload: { threadId: run.threadId } })
  }

  /**
   * Boot: every `running` delegation goes through the hold predicate once the rest of recovery has
   * settled what it reads (interrupted runs, cancelled effects, restored rows). A task whose subagent
   * is still busy stays `running` and publishes when its own wake or run ends; one the daemon's stop
   * left with nothing to wait for publishes now. Also the whole-database form of
   * `settleWaitingDelegations`, for a host that changed what the predicate reads without an event.
   */
  settleAllWaitingDelegations(): void {
    this.store.db.transaction(() => {
      const rows = this.store.db
        .statement(`SELECT DISTINCT child_thread_id FROM delegations WHERE status = 'running' ORDER BY child_thread_id`)
        .all()
      for (const row of rows) this.store.settleHold(String(row.child_thread_id))
    })
  }

  /**
   * SPEC §12.5 step 5: the latest `restart.note` of the thread, once. The note is stale when a
   * `restart.note.delivered` or another run's `starting` status follows it. Taking it appends
   * `restart.note.delivered`. `currentRunId` is the run that is starting now; its own `starting`
   * status does not make the note stale.
   *
   * Every turn start calls this and almost no thread has a note waiting, so the check runs first
   * outside a write transaction (an idle turn start never takes BEGIN IMMEDIATE). A note it finds is
   * checked again inside the transaction that records its delivery, so two callers never both take it.
   */
  takeRestartNote(threadId: string, currentRunId?: string): RestartNote | null {
    if (!this.store.db.inTransaction && !this.undeliveredRestartNote(threadId, currentRunId)) return null
    return this.store.db.transaction((): RestartNote | null => {
      const note = this.undeliveredRestartNote(threadId, currentRunId)
      if (!note) return null
      const seq = Number(note.seq)
      this.store.appendEvent({
        threadId,
        runId: currentRunId ?? null,
        type: 'restart.note.delivered',
        payload: { noteSeq: seq }
      })
      return JSON.parse(String(note.payload)) as RestartNote
    })
  }

  /**
   * The thread's latest `restart.note` row when nothing after it makes it stale, read in one statement
   * (one snapshot). `+seq` keeps SQLite on `thread_events_thread_type_run`, which finds the thread's
   * few notes directly; ordering by plain `seq` walks `thread_events_thread_seq` through every event
   * of the thread instead.
   */
  private undeliveredRestartNote(threadId: string, currentRunId?: string): Record<string, SQLOutputValue> | undefined {
    const otherRun = currentRunId === undefined ? '' : 'AND later.run_id IS NOT ?'
    return this.store.db
      .statement(
        `SELECT note.seq, note.payload FROM
           (SELECT seq, payload FROM thread_events WHERE thread_id = ? AND type = 'restart.note'
            ORDER BY +seq DESC LIMIT 1) AS note
         WHERE NOT EXISTS (
           SELECT 1 FROM thread_events AS later WHERE later.thread_id = ? AND later.seq > note.seq
             AND (later.type = 'restart.note.delivered'
               OR (later.type = 'run.status' AND json_extract(later.payload, '$.status') = 'starting' ${otherRun})))`
      )
      .get(threadId, threadId, ...(currentRunId === undefined ? [] : [currentRunId]))
  }

  /** The thread owner's callbacks for creating child threads and their turns (SPEC §14). */
  setDelegationHost(host: DelegationHost | null): void {
    this.delegationHost = host
  }

  /** The personal bots' port for their work's subagents; null when the bots are not running. */
  setBotPort(port: BotExecutionPort | null): void {
    this.botExecution = port
  }

  get botPort(): BotExecutionPort | null {
    return this.botExecution
  }

  /**
   * The bot work that holds `threadId` now, as `bots.db` has it (`BotExecutionPort.botWorkOn`); null for a thread that is
   * no bot work's. The projection never names it: it only tells a bot work's thread from an ordinary one when the bots
   * can't answer (`unclear`), so an ordinary thread never needs them. `runId`: a run to check against the work.
   */
  botWorkOn(threadId: string, runId?: string): BotWorkHold | null {
    const port = this.botExecution
    try {
      if (port?.botWorkOn) return port.botWorkOn(threadId, runId) ?? null
    } catch (error) {
      console.warn('[run-engine] the bots could not say whose work a thread runs', { threadId, error: error instanceof Error ? error.message : String(error) })
    }
    return botWorkInto(this.store, threadId).length ? { state: 'unclear' } : null
  }

  /**
   * A Stop of a bot work's thread (`thread_stop`, the thread tree's Stop) goes to the bots through the port, which stop
   * the work as `work_stop` does; never to the projection or the work's runs directly. Decided in this call, before any
   * await, on the work that holds the thread now:
   * - Null: the ordinary Stop answers (`stopSubtree`). The thread is no bot work's, its work has ended with nothing new
   *   on it, or the Stop names an earlier run of the same work, which `stopSubtree` ignores.
   * - A Stop that names a run of other work, or a run the bots don't know, is `ignored` (`otherBotWork`).
   * - With no clear holder (`unclear`, or no port to ask) it is `rejected`, and a retry may still go through.
   * The receipt names the work before the port is asked, so a retry reaches that work or none: never what holds the
   * thread by then.
   */
  stopBotWork(threadId: string, request: { runId?: string; clientRequestId?: string; starter: Starter }): Promise<StopResult> | null {
    const { runId } = request
    const hold = this.botWorkOn(threadId, runId)
    if (!hold) return null
    const commandKind = runId ? 'stop' : 'stop.thread'
    const key = request.clientRequestId ? (runId ? request.clientRequestId : stopReceiptKey(threadId, request.clientRequestId)) : null
    const receipt = key ? this.store.getReceipt(key) : null
    const replay = receipt ? this.replayedStop(receipt, threadId, commandKind) : null
    if (replay && !replay.botWork && hold.state === 'ended') return null
    // The first answer stands. Only a Stop whose own work still holds the thread is asked for again: the first may have been cut off.
    if (replay && !(replay.botWork && hold.state === 'held' && hold.activationId === replay.botWork)) return Promise.resolve(replay)
    const empty = { replayed: false, threadId, threads: [threadId], generations: {}, activeRuns: [], cancelledRuns: [], delegations: [], acknowledgedRows: [] }
    if (hold.state === 'unclear') return Promise.resolve({ ...empty, status: 'rejected', reason: 'bot_work_unclear' })
    if (hold.state === 'ended') return null
    if (!replay && runId) {
      const stale = this.staleStopTarget(runId, threadId) !== null
      if (stale && hold.ownsRun) return null
      // `stopSubtree` ignores it, with its receipt and event.
      if (stale) return Promise.resolve({ ...this.stopSubtree({ threadId, reason: 'user', ...request }), otherBotWork: true })
      if (!hold.ownsRun) return Promise.resolve({ ...empty, status: 'ignored', reason: 'run_not_of_bot_work', runId, otherBotWork: true })
    }
    const port = this.botExecution
    if (!port?.stopBotWork) return Promise.resolve({ ...empty, status: 'rejected', reason: 'bot_work_unclear' })
    const stopped: StopResult = { ...empty, status: 'stopped', botWork: hold.activationId }
    if (!replay) this.putStopReceipt(key, commandKind, threadId, stopped)
    return port.stopBotWork({ threadId, activationId: hold.activationId, ...(runId ? { runId } : {}) }, request.starter)
      .then((outcome) => (outcome === 'stopped' ? { ...stopped, replayed: replay !== null } : { ...empty, status: 'ignored', reason: `bot_work_${outcome}`, otherBotWork: true }))
  }

  /**
   * A message to a bot work's row (`thread_send`) goes to the bots through the port as the owner's note (`work_note`),
   * never into the work thread's inbox. It is for the work that holds the thread now, and with a `runId` only when that
   * run is the work's own (`changed`); a retry (`requestKey`) is for the work the first call reached, or none. Null when
   * no work goes on there; `unclear` when the bots can't say.
   */
  noteBotWork(threadId: string, text: string, options: { from?: string; requestKey?: string; own?: boolean; runId?: string } = {}): string | null {
    const { runId, ...note } = options
    const hold = this.botWorkOn(threadId, runId)
    if (!hold || hold.state === 'ended') return null
    const port = this.botExecution
    if (hold.state === 'unclear' || !port?.noteBotWork) return 'unclear'
    if (!hold.ownsRun) return 'changed'
    if (note.requestKey) {
      const key = `bot-work-note:${threadId}:${note.requestKey}`
      const first = this.store.getReceipt(key)
      if (first && (first.result as { botWork?: unknown } | null)?.botWork !== hold.activationId) return 'changed'
      if (!first) this.store.putReceipt({ clientRequestId: key, threadId, commandKind: 'bot_work.note', status: 'accepted', result: { botWork: hold.activationId }, createdAt: this.now() })
    }
    return port.noteBotWork({ threadId, activationId: hold.activationId, ...(runId ? { runId } : {}) }, text, note)
  }

  /**
   * Hands pending bot subagent results to the bot port (`deliverBotResults`): each is acknowledged, with its delegation,
   * once the bots recorded it. Without a port they stay pending, and no thread's delivery takes them.
   */
  deliverBotResults(): string[] {
    return deliverBotResults(this.store, this.botExecution, (delegationId) => this.acknowledgeDelegation(delegationId))
  }

  /**
   * When the daemon that ran `run` was last known alive, for a run a restart cut off (`interruptedBy: 'daemon_restart'`, or
   * `uncertain` with a tool in flight at a crash):
   * its daemon's last heartbeat (a clean end writes one), or the run's own when later. The boot after a crash ends such a
   * run at the boot's time, which counts the downtime as running; this does not. Undefined for any other run.
   */
  lastAliveAt(run: Pick<RunRecord, 'status' | 'outcome' | 'startedAt' | 'heartbeatAt'>): string | undefined {
    const cutOff = (run.status === 'interrupted' && run.outcome?.interruptedBy === 'daemon_restart') || (run.status === 'uncertain' && run.outcome?.uncertainReason === 'non_idempotent_tool_in_flight')
    if (!cutOff || !run.startedAt) return undefined
    const row = this.store.db.statement('SELECT heartbeat_at FROM daemon_epochs WHERE started_at <= ? ORDER BY epoch DESC LIMIT 1').get(run.startedAt)
    const daemon = row ? String(row.heartbeat_at) : undefined
    const latest = [daemon, run.heartbeatAt ?? undefined].filter((at): at is string => Boolean(at)).sort().at(-1)
    return latest ?? run.startedAt
  }

  /** `deliverBotResults` after a command committed: a failure leaves the rows pending for the next pass. */
  private deliverBotResultsSafely(): void {
    try {
      this.deliverBotResults()
    } catch (error) {
      console.warn('[run-engine] bot subagent results could not be delivered now; they stay pending', { error: error instanceof Error ? error.message : String(error) })
    }
  }

  /**
   * The effect worker's `cancelInFlight`, so a cancel can abort a `turn.start` that is already
   * claimed (provisioning its workspace) before it reaches the provider.
   */
  setInFlightCanceller(cancel: ((effectId: string) => boolean) | null): void {
    this.inFlightCanceller = cancel
  }

  private cancelInFlight(effectIds: readonly string[]): void {
    for (const effectId of effectIds) {
      try {
        this.inFlightCanceller?.(effectId)
      } catch (error) {
        console.warn('[run-engine] could not abort an in-flight effect', {
          effectId,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
  }

  /**
   * Ends the queued `run` `cancelled` with every live `turn.start` of it, in one transaction: a
   * pending one is cancelled; a claimed (`running`) one is cancelled and its local execution
   * aborted after the commit, so a child still provisioning never reaches its provider.
   */
  private cancelQueuedRun(run: RunRecord, reason: string, outcome: RunOutcome): boolean {
    const claimed: string[] = []
    const done = this.store.db.transaction(() => this.cancelQueuedRunInTransaction(run, reason, outcome, claimed))
    this.cancelInFlight(claimed)
    return done
  }

  /**
   * The writes of `cancelQueuedRun`, for a caller that already holds a transaction. The claimed
   * `turn.start` effects it cancels are added to `claimed`; the caller aborts them after its commit.
   */
  private cancelQueuedRunInTransaction(run: RunRecord, reason: string, outcome: RunOutcome, claimed: string[]): boolean {
    const current = this.store.getRun(run.runId)
    if (!current || current.status !== 'queued') return false
    for (const effect of this.outbox.listForRun(run.runId)) {
      if (effect.kind !== 'turn.start' || TERMINAL_EFFECT_STATUSES.has(effect.status)) continue
      if (effect.status === 'running') claimed.push(effect.effectId)
      this.outbox.cancel(effect.effectId, this.now(), reason)
    }
    this.writeTerminal(current, current.epoch, 'cancelled', outcome)
    this.epochs.delete(run.runId)
    return true
  }

  /**
   * True when `runId` is still active and no `turn.interrupt` for it is pending or running: a
   * stop that was accepted (or replayed) must enqueue one (M4: a replay re-enqueues when the first
   * one already ended without stopping the run).
   */
  needsInterrupt(runId: string): boolean {
    const run = this.store.getRun(runId)
    if (!run || !ACTIVE_STATUSES.has(run.status)) return false
    return !this.outbox
      .listForRun(runId)
      .some((effect) => effect.kind === 'turn.interrupt' && (effect.status === 'pending' || effect.status === 'running'))
  }

  /**
   * One Stop of a thread and everything below it (issue #142), in one transaction and before any
   * await. It resolves the subtree (the thread and every subagent descendant), raises the stop
   * generation of each member, and cancels the stop set, the work that exists at that instant:
   * - every `running` delegation into a thread of the subtree (an owner outside the subtree gets a
   *   `delegation_stopped` notice row, except `requesterThreadId`, who asked); delegations that
   *   already hold a result (`result_available`, `failed`) keep it, readable with `task_status`;
   * - the inbox rows of every thread of the subtree are acknowledged, so nothing wakes it afterwards;
   * - queued runs end `cancelled` with their `turn.start` (the runs a person sent to the thread the
   *   Stop was aimed at survive, unless `clearQueue`), active runs get `stopRequested` and a
   *   `turn.interrupt` effect.
   * Anything admitted after the transaction (a fresh message to a subagent the Stop has not reached)
   * carries the new generation, is not in the set and survives. The caller then aborts the active
   * runs locally, removes the queue entries of the subtree (`StopResult.threads`) and stops provider
   * background work. A Stop that names a turn of a remote subagent's stand-in which is no task's leaves the tasks there
   * alone: they run on another computer. A stale `runId` (not the thread's active run) is ignored without cascading; a
   * repeat of `clientRequestId` returns the first result (a Stop aimed at a run keeps the id itself as
   * its receipt key, as it always did, so another command cannot reuse it; a Stop of a thread has the
   * thread-scoped `stopReceiptKey`).
   */
  stopSubtree(request: StopRequest): StopResult {
    const { threadId } = request
    const key = request.clientRequestId ? (request.runId ? request.clientRequestId : stopReceiptKey(threadId, request.clientRequestId)) : null
    const commandKind = request.runId ? 'stop' : 'stop.thread'
    const claimed: string[] = []
    const result = this.store.db.transaction((): StopResult => {
      if (key) {
        const receipt = this.store.getReceipt(key)
        if (receipt) return this.replayedStop(receipt, threadId, commandKind)
      }
      const ignored = request.runId ? this.staleStopTarget(request.runId, threadId) : null
      if (ignored) {
        this.store.appendEvent({
          threadId,
          runId: ignored.runId ?? null,
          type: 'command.ignored',
          payload: { kind: 'stop', runId: request.runId, reason: ignored.reason }
        })
        this.putStopReceipt(key, commandKind, threadId, ignored)
        return ignored
      }
      const now = this.now()
      const depths = this.subtreeDepths(threadId)
      const threads = [...depths.keys()]
      const generations = bumpStopGenerations(this.store, threads, now)

      // Delegations first, top down: a thread is never judged idle while a task into it is still running.
      const elsewhere = request.runId && !this.remoteSubagents.getByChildRun(request.runId)
        ? new Set(this.remoteSubagents.listForChildThread(threadId).map((task) => task.childRunId))
        : new Set<string>()
      const running = this.runningDelegationsInto(threads).filter((delegation) => !elsewhere.has(delegation.childRunId)).sort((a, b) => depths.get(a.childThreadId)! - depths.get(b.childThreadId)!)
      for (const delegation of running) {
        // The owner's notice goes in first: leaving `running` re-evaluates the owner's own held tasks at once,
        // and an owner that has not read the notice yet must still count as busy, or its task would publish the
        // old text of a turn that predates the Stop.
        if (!depths.has(delegation.parentThreadId) && delegation.parentThreadId !== request.requesterThreadId)
          this.inbox.append({
            threadId: delegation.parentThreadId,
            starter: this.store.starterOf(delegation.childRunId),
            runId: delegation.parentRunId,
            kind: 'reconcile_notice',
            payload: { kind: 'delegation_stopped', delegationId: delegation.delegationId, childThreadId: delegation.childThreadId }
          })
        this.delegations.setStatus({ delegationId: delegation.delegationId, from: 'running', to: 'cancelled', completedAt: now })
      }

      // Nothing in the subtree is woken afterwards; a result already published keeps its delegation row. A bot
      // subagent's end is the bot port's to deliver: it stays pending here and is handed over once this commits
      // (`deliverBotResults`), acknowledged only after the bots recorded it.
      const acknowledgedRows: string[] = []
      let botRows = false
      for (const id of threads) {
        const listed = [...this.inbox.listByStatus(id, 'pending'), ...this.inbox.listByStatus(id, 'delivered')]
        const rows = withoutBotParentRows(this.store, listed)
        if (rows.length !== listed.length) botRows = true
        this.inbox.markAcknowledged(rows.map((row) => row.inboxId))
        acknowledgedRows.push(...rows.map((row) => row.inboxId))
        cancelAcknowledgedWakes(this.store, this.outbox, now, id)
      }

      const activeRuns: StopResult['activeRuns'] = []
      const cancelledRuns: StopResult['cancelledRuns'] = []
      // A Stop an agent asked for ends everything in the subtree as the agent's (`interruptedBy: 'agent'`), and one that
      // reached the thread from its launcher as the launcher's (`interruptedBy: 'launcher'`): never as a person's.
      const asAgent = request.actor !== undefined || request.byAgent === true
      const stopBy = asAgent ? 'agent' as const : request.reason === LAUNCHER_STOP_REASON ? 'launcher' as const : undefined
      for (const run of this.store.listNonTerminalRuns().filter((entry) => depths.has(entry.threadId))) {
        // A paused run has no turn to abort: the Stop ends the pause, and with it the timer.
        if (run.status === 'paused') {
          if (stopBy) this.noteStoppedBy(run, stopBy)
          this.endPause(run.runId, 'stop')
          cancelledRuns.push({ threadId: run.threadId, runId: run.runId })
          continue
        }
        if (run.status === 'queued') {
          if (elsewhere.has(run.runId) || this.survivesStop(run, request.clearQueue === true)) continue
          const there = this.remoteSubagents.getByChildRun(run.runId) ? { stoppedBy: request.starter ?? 'unknown' as const } : {}
          if (this.cancelQueuedRunInTransaction(run, request.reason, { interruptedBy: stopBy ?? 'user', ...there }, claimed))
            cancelledRuns.push({ threadId: run.threadId, runId: run.runId })
          continue
        }
        if (!ACTIVE_STATUSES.has(run.status)) continue
        // A Stop already asked for (by a person) stays theirs.
        if (!run.outcome?.stopRequested) {
          const next = this.store.casRunOutcome({ runId: run.runId, expectedEpoch: run.epoch, outcomePatch: { stopRequested: true, ...(stopBy ? { stopRequestedBy: stopBy } : {}) } })
          if (this.epochs.has(run.runId)) this.epochs.set(run.runId, next.epoch)
        }
        // A steer still waiting for the run it was meant for is part of what the Stop ends (the executor
        // also refuses a steer of a run older than the Stop, for one already claimed).
        for (const effect of this.outbox.listForRun(run.runId))
          if (effect.kind === 'turn.steer' && effect.status === 'pending') this.outbox.cancel(effect.effectId, now, request.reason)
        if (this.needsInterrupt(run.runId))
          this.outbox.enqueue({ threadId: run.threadId, runId: run.runId, kind: 'turn.interrupt', payload: { runId: run.runId, threadId: run.threadId } })
        activeRuns.push({ threadId: run.threadId, runId: run.runId })
      }

      // The queue holds commit with the Stop: a crash before the orchestrator acts on it never leaves a message the Stop
      // ended dispatchable. A thread whose turn this Stop ends holds everything waiting in it; every thread of the
      // subtree holds its steers, which were sent to join a turn the Stop ends.
      const stoppedTurns = new Set(activeRuns.map((run) => run.threadId))
      for (const id of threads)
        this.queue.mutate(id, (items) => holdQueueAfterStop(items, stoppedTurns.has(id) ? undefined : (item) => item.intent === 'steer'))

      const stopped: StopResult = {
        status: 'stopped',
        replayed: false,
        threadId,
        threads,
        generations,
        activeRuns,
        cancelledRuns,
        // Deepest first, each level in the order its tasks were made.
        delegations: [...running].sort((a, b) => depths.get(b.childThreadId)! - depths.get(a.childThreadId)!).map((delegation) => delegation.delegationId),
        acknowledgedRows
      }
      // The audit row is part of the Stop: it exists exactly when the Stop does, and a replay writes none.
      if (request.actor)
        this.recordAgentAction(threadId, request.runId ?? null, request.actor, 'stopped_run', {
          threads: threads.length,
          activeRuns: activeRuns.length,
          cancelledRuns: cancelledRuns.length
        })
      this.putStopReceipt(key, commandKind, threadId, stopped)
      for (const run of activeRuns) this.store.db.afterCommit(() => this.emit('stop-requested', run))
      if (botRows) this.store.db.afterCommit(() => this.deliverBotResultsSafely())
      return stopped
    })
    this.cancelInFlight(claimed)
    return result
  }

  /**
   * Writes the `agent.action` event of a change another thread's agent made, in the caller's
   * transaction (SPEC §15.1): ids, counts and lengths, never message content.
   */
  private recordAgentAction(threadId: string, runId: string | null, actor: AgentActor, action: string, details: Record<string, string | number | boolean | null> = {}): void {
    this.store.appendEvent({
      threadId,
      runId,
      type: 'agent.action',
      // A sender on another computer: its ids are that computer's, so the event names the computer and its title too.
      payload: { ...details, action, actorThreadId: actor.threadId, actorRunId: actor.runId, toolCallId: actor.toolCallId, ...(actor.remote ? { actorNode: actor.remote.node, actorTitle: actor.remote.title } : {}) }
    })
  }

  /** Marks a run a Stop is about to end as stopped by an agent or its launcher; the terminal write turns `user` into that. */
  private noteStoppedBy(run: RunRecord, by: NonNullable<RunOutcome['stopRequestedBy']>): void {
    if (run.outcome?.stopRequestedBy === by) return
    const next = this.store.casRunOutcome({ runId: run.runId, expectedEpoch: run.epoch, outcomePatch: { stopRequestedBy: by } })
    if (this.epochs.has(run.runId)) this.epochs.set(run.runId, next.epoch)
  }

  /** A replayed Stop whose runs are still live and have no interrupt pending gets one again (M4); returns those runs. */
  reinterruptStopped(result: StopResult): StopResult['activeRuns'] {
    const again: StopResult['activeRuns'] = []
    for (const run of result.activeRuns) {
      if (!this.needsInterrupt(run.runId)) continue
      this.outbox.enqueue({ threadId: run.threadId, runId: run.runId, kind: 'turn.interrupt', payload: { runId: run.runId, threadId: run.threadId } })
      again.push(run)
    }
    return again
  }

  /**
   * Ends exactly these runs, in one transaction: a waiting one is cancelled, a paused one's pause ends, a working one is
   * asked to stop. The tasks they are of end with them, so none of it wakes the thread that gave one. What else their
   * threads run, wait for or were told goes on, unlike after `stopSubtree`. Returns the working ones, to abort.
   */
  stopRuns(runs: readonly RunRecord[], reason: string): Array<{ threadId: string; runId: string }> {
    const claimed: string[] = []
    const active = this.store.db.transaction(() =>
      runs.flatMap((listed) => {
        const run = this.store.getRun(listed.runId)
        if (!run || TERMINAL_RUN_STATUSES.has(run.status)) return []
        const task = this.delegations.getByChildRun(run.runId)
        if (task?.status === 'running') this.delegations.setStatus({ delegationId: task.delegationId, from: 'running', to: 'cancelled', completedAt: this.now() })
        if (run.status === 'paused') this.endPause(run.runId, 'stop')
        else if (run.status === 'queued')
          this.cancelQueuedRunInTransaction(run, reason, { interruptedBy: 'user', ...(this.remoteSubagents.getByChildRun(run.runId) ? { stoppedBy: 'local' as const } : {}) }, claimed)
        else {
          const next = this.store.casRunOutcome({ runId: run.runId, expectedEpoch: run.epoch, outcomePatch: { stopRequested: true } })
          if (this.epochs.has(run.runId)) this.epochs.set(run.runId, next.epoch)
          if (this.needsInterrupt(run.runId)) this.outbox.enqueue({ threadId: run.threadId, runId: run.runId, kind: 'turn.interrupt', payload: { runId: run.runId, threadId: run.threadId } })
          this.store.db.afterCommit(() => this.emit('stop-requested', { threadId: run.threadId, runId: run.runId }))
          return [{ threadId: run.threadId, runId: run.runId }]
        }
        return []
      })
    )
    this.cancelInFlight(claimed)
    return active
  }

  /** The thread and every subagent below it (lineage `subagent`) with their depth, root first, each level after the one above it. */
  subtreeDepths(threadId: string): Map<string, number> {
    const depths = new Map<string, number>([[threadId, 0]])
    const order = [threadId]
    for (let index = 0; index < order.length; index++)
      for (const child of this.delegations.listChildThreads(order[index]))
        if (child.relationship === 'subagent' && !depths.has(child.threadId)) {
          depths.set(child.threadId, depths.get(order[index])! + 1)
          order.push(child.threadId)
        }
    return depths
  }

  /** The `running` delegations into any of `threads`, oldest first. */
  private runningDelegationsInto(threads: readonly string[]): DelegationRecord[] {
    return threads
      .flatMap((id) => this.delegations.listForChildThread(id))
      .filter((delegation) => delegation.status === 'running')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  /** The result of a Stop aimed at a run that is not the thread's active run, or null when it is. */
  private staleStopTarget(runId: string, threadId: string): StopResult | null {
    const run = this.store.getRun(runId)
    const ignored = { status: 'ignored' as const, replayed: false, threadId, threads: [threadId], generations: {}, activeRuns: [], cancelledRuns: [], delegations: [], acknowledgedRows: [] }
    if (!run || run.threadId !== threadId) return { ...ignored, reason: 'run_not_found' }
    if (ACTIVE_STATUSES.has(run.status) || run.status === 'paused') return null
    // A run admitted to start (its `turn.start` waiting or claimed, while its folder or worktree is set up) is the turn a
    // person sees starting: a Stop that names it stops it. A run that ended is still refused.
    if (run.status === 'queued' && this.outbox.listForRun(runId).some((effect) => effect.kind === 'turn.start' && (effect.status === 'pending' || effect.status === 'running'))) return null
    return {
      ...ignored,
      runId,
      reason: 'run_not_active',
      outcome: { status: run.status, ...(run.outcome?.error ? { error: run.outcome.error } : {}), ...(run.outcome?.interruptedBy ? { interruptedBy: run.outcome.interruptedBy } : {}) }
    }
  }

  /**
   * A queued run a Stop leaves alone: a run a person sent, at any level of the subtree. A message a person
   * typed is never lost silently (their sends are never fenced), unless the Stop asked to clear the queue.
   * Everything else queued in the subtree belongs to the work being stopped: tasks and follow-ups made on
   * behalf of a parent, wakes, steers and integrations (`FENCED_SOURCES`).
   */
  private survivesStop(run: RunRecord, clearQueue: boolean): boolean {
    return !clearQueue && !isFencedSource(run.source)
  }

  private putStopReceipt(key: string | null, commandKind: string, threadId: string, result: StopResult): void {
    if (!key) return
    this.store.putReceipt({ clientRequestId: key, threadId, commandKind, status: result.status === 'stopped' ? 'accepted' : 'ignored', result, createdAt: this.now() })
  }

  /**
   * The stored result of a Stop, again. A receipt of another command or thread is a conflict. One
   * written before Stops cascaded (`{runId, sequence}`) has no subtree: it replays as the one run.
   */
  private replayedStop(receipt: ReceiptRecord, threadId: string, commandKind: string): StopResult {
    const empty = { replayed: true, threadId, threads: [threadId], generations: {}, activeRuns: [], cancelledRuns: [], delegations: [], acknowledgedRows: [] }
    if (receipt.threadId !== threadId || (receipt.commandKind !== commandKind && receipt.commandKind !== 'stop.thread' && receipt.commandKind !== 'stop'))
      return { ...empty, status: 'rejected', reason: 'client_request_id_conflict' }
    const stored = (receipt.result ?? {}) as Partial<StopResult> & { runId?: string }
    if (Array.isArray(stored.threads)) return { ...(stored as StopResult), replayed: true }
    return { ...empty, status: receipt.status === 'accepted' ? 'stopped' : 'ignored', ...(stored.runId ? { runId: stored.runId } : {}), ...(stored.reason ? { reason: stored.reason } : {}) }
  }

  /** Whether a Stop of the run's thread came after the run was admitted, whatever its source. */
  isStale(runId: string): boolean {
    return isRunAdmissionStale(this.store, runId)
  }

  /**
   * Whether the Stop fence refuses the run now: it was admitted before a Stop of its thread (or of an
   * ancestor, which raises the thread's generation too) and its source starts work on behalf of a
   * parent (`isFencedSource`). A person's send is never refused.
   */
  isFenced(runId: string): boolean {
    const run = this.store.getRun(runId)
    return Boolean(run && isFencedSource(run.source) && isRunAdmissionStale(this.store, runId))
  }

  /**
   * `delegate_task` (SPEC §14.1-§14.2), under the parent thread's mutex: replay the receipt of
   * `clientRequestId`, or create the child thread (host callback, before the transaction) and then,
   * in one transaction, its `subagent` lineage, the child run (`source: 'delegation'`), the `running`
   * delegation row (with the requested workspace and role) and the child's `turn.start` effect. A
   * failed transaction deletes the new thread. A retry with the same `clientRequestId` returns the
   * first result and creates nothing.
   */
  requestDelegation(input: DelegationRequest): Promise<DelegationAccepted> {
    return this.mutex.withLock(input.parentThreadId, () => {
      const host = this.delegationHost
      if (!host) fail('internal', 'No delegation host is attached to the run engine.')
      const replayed = this.replayDelegation(input)
      if (replayed) return replayed
      const parent = this.store.getRun(input.parentRunId)
      if (!parent || parent.threadId !== input.parentThreadId)
        fail('bad_request', `Run ${input.parentRunId} is not a run of thread ${input.parentThreadId}.`)
      if (!input.prompt.trim()) fail('bad_request', 'A delegated task needs a prompt.')
      this.refuseBotThreadDelegation(input.parentThreadId)
      if (input.fork?.origin === 'direct') {
        // A person's review starts after a finished run of the thread: no live run asks, so no Stop fences it.
        if (parent.runId !== input.fork.sourceRunId || !FORKABLE_RUN_STATUSES.has(parent.status))
          reject('run_not_forkable', `Run ${parent.ordinal} is ${parent.status}; a fork starts after a finished run.`)
      } else {
        if (parent.outcome?.stopRequested)
          reject('parent_stopping', 'The calling run is being stopped; it cannot start subagents.')
        // Admission: a Stop of the parent's thread after this run started fences it off (nothing awaits before the commit below).
        if (isRunAdmissionStale(this.store, parent.runId))
          reject('parent_stopping', 'The thread was stopped after this run started; the run cannot start subagents.')
      }
      // A subagent's title is its address, so it may not be one of the words and prefixes addresses are made of.
      const reserved = input.title ? reservedAddressTitle(input.title) : undefined
      if (reserved) reject('reserved_title', `A subagent can't be titled "${input.title!.trim()}": ${reserved} is how threads are addressed. Choose another title.`)
      const taken = input.title ? host.titleConflicts?.(input.parentThreadId, input.title) ?? [] : []
      if (taken.length) throw new TitleTakenRejection(input.title!, taken)
      const { threadId: childThreadId, runsOn } = host.createThread({ kind: 'delegation', request: input })
      return this.withCreatedThread(host, childThreadId, () =>
        this.store.db.transaction(() =>
          this.commitDelegation(input, childThreadId, ({ childRunId }) =>
            host.buildChildTurnPayload({ childThreadId, childRunId, prompt: input.prompt, request: input }), runsOn)))
    })
  }

  /** A bot's subagent starts its own subagents through its bot's port only (`requestBotDelegation`), never as a thread does. */
  private refuseBotThreadDelegation(parentThreadId: string): void {
    if (this.delegations.botChildOf(parentThreadId))
      reject('bot_subagent_nesting', "A bot's subagent starts its own subagents with thread_create and kind \"subagent\".")
  }

  /**
   * A bot subagent's own subagent (docs/plans/tool-api.md §2.8, "Nesting"), at any depth: only of the same bot's same work.
   * The port then decides whether that subagent's run may start one now (`authorizeSubagent`).
   */
  private refuseForeignBotNesting(parentThreadId: string, bot: BotDelegation): void {
    const above = this.delegations.botChildOf(parentThreadId)?.bot
    if (above && (above.botId !== bot.botId || above.rootActivationId !== bot.rootActivationId))
      reject('bot_subagent_nesting', "A bot's subagent starts subagents only for its own work.")
  }

  /**
   * A bot's work starts a subagent or sends one more work (`BotDelegationRequest`), under the work's thread mutex: replay
   * the receipt of `clientRequestId`, or ask the bot port whether the work may (`authorizeSubagent`), then write, in one
   * transaction, the subagent lineage (a new child), the child run, the `running` delegation with the bot, its root
   * activation and the narrowing it inherits, and the child's bot `turn.start`. Right after the commit, before anything
   * can dispatch the turn, the port records its place on the work's counts and spend (`reserveSubagent`); a crash in
   * between is settled by the bots at startup. No port: refused, and nothing is written.
   */
  requestBotDelegation(input: BotDelegationRequest): Promise<DelegationAccepted> {
    return this.mutex.withLock(input.parentThreadId, () => {
      const port = this.botExecution
      if (!port) reject('bot_port_missing', 'Bots are not running here, so no subagent can start.')
      const replayed = this.replayDelegation(input)
      if (replayed) return replayed
      const parent = this.store.getRun(input.parentRunId)
      if (!parent || parent.threadId !== input.parentThreadId)
        fail('bad_request', `Run ${input.parentRunId} is not a run of thread ${input.parentThreadId}.`)
      if (!input.prompt.trim()) fail('bad_request', 'A delegated task needs a prompt.')
      this.refuseForeignBotNesting(input.parentThreadId, input.bot)
      if (TERMINAL_RUN_STATUSES.has(parent.status) || parent.outcome?.stopRequested || isRunAdmissionStale(this.store, parent.runId))
        reject('parent_stopping', "The work's turn is ending; it can't start subagents now.")
      const authorized = port.authorizeSubagent({ botId: input.bot.botId, rootActivationId: input.bot.rootActivationId, parentRunId: input.parentRunId })
      if (!authorized.ok) reject(authorized.code, authorized.message)
      if (!input.newChild) {
        const lineage = this.delegations.getLineage(input.childThreadId)
        const earlier = this.delegations.botChildOf(input.childThreadId)
        if (lineage?.parentThreadId !== input.parentThreadId || earlier?.bot?.rootActivationId !== input.bot.rootActivationId)
          fail('bad_request', `Thread ${input.childThreadId} is not a subagent of this work.`)
        if (this.store.listRuns(input.childThreadId).some((run) => !TERMINAL_RUN_STATUSES.has(run.status)) || this.delegations.listForChildThread(input.childThreadId).some((row) => row.status === 'running'))
          reject('subagent_busy', 'That subagent is still working.')
      }
      const accepted = this.store.db.transaction(() =>
        this.commitDelegation(
          {
            parentThreadId: input.parentThreadId,
            parentRunId: input.parentRunId,
            clientRequestId: input.clientRequestId,
            prompt: input.prompt,
            instanceId: input.instanceId,
            model: input.model,
            workspace: 'shared',
            wake: 'always',
            bot: input.bot,
            newChild: input.newChild
          },
          input.childThreadId,
          ({ childRunId, delegationId }) => ({
            kind: 'bot',
            runId: childRunId,
            threadId: input.childThreadId,
            activationId: input.bot.rootActivationId,
            dispatchN: 0,
            delegationId,
            subagent: input.subagent,
            prompt: input.prompt
          }) satisfies BotTurnPayload
        ))
      if (accepted.replayed) return accepted
      try {
        port.reserveSubagent({ rootActivationId: input.bot.rootActivationId, delegationId: accepted.delegationId, childRunId: accepted.childRunId, childThreadId: accepted.childThreadId, subagent: input.subagent })
      } catch (error) {
        // Its turn reserves again before it runs, and the bots' startup pass settles what a crash left.
        console.warn('[run-engine] a bot subagent could not be reserved yet', { delegationId: accepted.delegationId, error: error instanceof Error ? error.message : String(error) })
      }
      return accepted
    })
  }

  private replayDelegation(input: Pick<DelegationRequest, 'clientRequestId' | 'parentThreadId'>): DelegationAccepted | null {
    const receipt = this.store.getReceipt(input.clientRequestId)
    if (!receipt) return null
    if (receipt.threadId !== input.parentThreadId || receipt.commandKind !== 'delegation.request')
      fail('conflict', `Request ${input.clientRequestId} belongs to another command.`)
    const stored = receipt.result as Omit<DelegationAccepted, 'replayed'>
    return { delegationId: stored.delegationId, childThreadId: stored.childThreadId, childRunId: stored.childRunId, replayed: true }
  }

  /** Runs `commit`; when it throws, the thread created for it is deleted (best effort) and the error rethrown. */
  private withCreatedThread<T>(host: DelegationHost, threadId: string, commit: () => T): T {
    try {
      return commit()
    } catch (error) {
      this.removeThread(host, threadId)
      throw error
    }
  }

  private removeThread(host: DelegationHost, threadId: string): void {
    try {
      host.deleteThread(threadId)
    } catch (error) {
      console.warn('[run-engine] could not delete an orphaned thread', {
        threadId,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  /**
   * The delegation's one transaction: the child's lineage (unless it is more work for a bot subagent that has one), its
   * run, the `running` row (with a bot subagent's bot, root activation and inherited narrowing), its `turn.start` (or a
   * remote stand-in) and the receipt.
   */
  private commitDelegation(
    input: Omit<DelegationRequest, 'readOnly' | 'title'> & { bot?: BotDelegation; newChild?: boolean },
    childThreadId: string,
    turnPayload: (child: { childRunId: string; delegationId: string }) => unknown,
    runsOn?: SubagentRunsOn
  ): DelegationAccepted {
    if (input.newChild !== false)
      this.delegations.createLineage({
        threadId: childThreadId,
        parentThreadId: input.parentThreadId,
        parentRunId: input.parentRunId,
        relationship: 'subagent'
      })
    const child = this.store.createRun({
      threadId: childThreadId,
      starter: input.fork?.origin === 'direct' ? readStarter(input.startedBy) : this.store.starterOf(input.parentRunId),
      source: 'delegation',
      clientRequestId: `${input.clientRequestId}:child`,
      // The subagent's task is part of the chain of the run that delegated it.
      outcome: { agentChain: chainIdOf(this.store, input.parentRunId) }
    })
    const delegation = this.delegations.create({
      ...(input.fork?.origin === 'direct' ? { delegationId: `${DIRECT_FORK_DELEGATION_PREFIX}${randomUUID()}` } : {}),
      parentRunId: input.parentRunId,
      parentThreadId: input.parentThreadId,
      childThreadId,
      childRunId: child.runId,
      // What the child's thread was pinned to, named or inherited; the request's own when the host did not say.
      provider: runsOn?.instanceId ?? input.instanceId,
      model: runsOn?.model ?? input.model,
      effort: runsOn ? runsOn.effort : input.effort,
      prompt: input.prompt,
      wake: input.wake,
      accessLevel: input.accessLevel,
      workspace: input.workspace,
      role: input.role,
      bot: input.bot ?? null
    })
    // A forked subagent's copy of the conversation: its first turn claims this like a fork's first message does.
    if (input.fork)
      this.transfers.create({
        type: 'fork',
        sourceThreadId: input.parentThreadId,
        targetThreadId: childThreadId,
        sourceRunOrdinal: input.fork.sourceRunOrdinal,
        payload: {
          sourceRunOrdinal: input.fork.sourceRunOrdinal,
          sourceRunId: input.fork.sourceRunId,
          subagentFork: { ...input.fork, delegationId: delegation.delegationId }
        }
      })
    // A remote subagent's run here only stands in for the run on its computer: no turn starts for it.
    if (input.remote) this.remoteSubagents.create({ delegationId: delegation.delegationId, childThreadId, childRunId: child.runId, ...input.remote })
    else
      this.outbox.enqueue({
        threadId: childThreadId,
        runId: child.runId,
        kind: 'turn.start',
        payload: turnPayload({ childRunId: child.runId, delegationId: delegation.delegationId })
      })
    const accepted = { delegationId: delegation.delegationId, childThreadId, childRunId: child.runId }
    this.store.putReceipt({
      clientRequestId: input.clientRequestId,
      threadId: input.parentThreadId,
      commandKind: 'delegation.request',
      status: 'accepted',
      result: { ...accepted, sequence: this.store.maxSeq(input.parentThreadId) },
      createdAt: this.now()
    })
    this.store.db.checkpoint('delegation.beforeCommit')
    return { ...accepted, replayed: false }
  }

  /**
   * `continue_subagent` on a remote subagent (issue #469), under the subagent's mutex: replay the receipt
   * of `clientRequestId`, or, in one transaction, the stand-in run (`source: 'delegation'`, no
   * `turn.start`), its delegation row and its `remote_subagents` row, which carries the far thread. The
   * same checks as a local follow-up apply (`checkFollowUp`).
   */
  requestRemoteFollowUp(input: {
    childThreadId: string
    clientRequestId: string
    delegation: SendDelegation
    remote: RemoteDelegationTarget
  }): Promise<DelegationAccepted> {
    return this.mutex.withLock(input.childThreadId, () => {
      const receipt = this.store.getReceipt(input.clientRequestId)
      if (receipt) {
        if (receipt.threadId !== input.childThreadId || receipt.commandKind !== 'delegation.remote_follow_up')
          fail('conflict', `Request ${input.clientRequestId} belongs to another command.`)
        const stored = receipt.result as Omit<DelegationAccepted, 'replayed'>
        return { delegationId: stored.delegationId, childThreadId: stored.childThreadId, childRunId: stored.childRunId, replayed: true }
      }
      if (!input.delegation.prompt.trim()) fail('bad_request', 'A delegated task needs a prompt.')
      return this.store.db.transaction(() => {
        this.checkFollowUp(input.childThreadId, input.delegation)
        const tracked = input.delegation
        const run = this.store.createRun({ threadId: input.childThreadId, starter: this.store.starterOf(tracked.parentRunId), source: 'delegation', clientRequestId: input.clientRequestId, outcome: { agentChain: chainIdOf(this.store, input.delegation.parentRunId) } })
        const delegation = this.delegations.create({
          parentRunId: tracked.parentRunId,
          parentThreadId: tracked.parentThreadId,
          childThreadId: input.childThreadId,
          childRunId: run.runId,
          provider: tracked.provider,
          model: tracked.model,
          effort: tracked.effort,
          prompt: tracked.prompt,
          wake: tracked.wake,
          accessLevel: narrowAgentAccess(tracked.accessLevel, narrowestAccess(this.delegations.listForChildThread(input.childThreadId))),
          workspace: tracked.workspace,
          role: tracked.role
        })
        this.remoteSubagents.create({ delegationId: delegation.delegationId, childThreadId: input.childThreadId, childRunId: run.runId, ...input.remote })
        const accepted = { delegationId: delegation.delegationId, childThreadId: input.childThreadId, childRunId: run.runId }
        this.store.putReceipt({
          clientRequestId: input.clientRequestId,
          threadId: input.childThreadId,
          commandKind: 'delegation.remote_follow_up',
          status: 'accepted',
          result: { ...accepted, sequence: this.store.maxSeq(input.childThreadId) },
          createdAt: this.now()
        })
        return { ...accepted, replayed: false }
      })
    })
  }

  /**
   * Ends a remote subagent's stand-in run with what the run on its computer ended with (or why it
   * cannot be followed any more), under the subagent's mutex. The same terminal write as a local child
   * run's, so the task publishes, and its parent hears, exactly as for a local subagent. A run that has
   * already ended (a Stop got there first) is left as it is: returns false.
   */
  settleRemoteRun(runId: string, status: RunTerminalStatus, outcome: RunOutcome | undefined, resultText?: string): Promise<boolean> {
    const run = this.store.getRun(runId)
    if (!run) return Promise.resolve(false)
    return this.mutex.withLock(run.threadId, () => {
      const current = this.store.getRun(runId)
      if (!current || TERMINAL_RUN_STATUSES.has(current.status)) return false
      this.writeTerminal(current, current.epoch, status, outcome, resultText)
      this.epochs.delete(runId)
      return true
    })
  }

  /** `task_status` read: a published result becomes `acknowledged` with its inbox rows. */
  acknowledgeDelegation(delegationId: string): DelegationRecord {
    return this.store.db.transaction(() => {
      const delegation = this.delegations.get(delegationId)
      if (!delegation) fail('bad_request', `Unknown delegation ${delegationId}.`)
      if (delegation.status !== 'result_available' && delegation.status !== 'failed') return delegation
      const next = this.delegations.setStatus({ delegationId, from: delegation.status, to: 'acknowledged' })
      this.inbox.markAcknowledged(this.inbox.listForDelegation(delegationId).map((row) => row.inboxId))
      cancelAcknowledgedWakes(this.store, this.outbox, this.now(), delegation.parentThreadId)
      return next
    })
  }

  /**
   * `task_cancel` (SPEC §14.2): a `running` or `result_available` delegation becomes `cancelled`
   * (its child can no longer publish); then, whatever the delegation's status, the child's own
   * delegations are cancelled depth-first and a child run that is still non-terminal is stopped (a
   * queued run ends `cancelled` with its `turn.start`, a claimed one aborted in flight; an active
   * run gets a `stop` command and a `turn.interrupt` effect). Idempotent: cancelling again, or
   * after a partial failure, repeats the stops that are still needed. Returns the delegations that
   * are `cancelled`, deepest first.
   */
  async cancelDelegation(delegationId: string): Promise<string[]> {
    const cancelled: string[] = []
    await this.cancelTree(delegationId, cancelled, new Set())
    return cancelled
  }

  private async cancelTree(delegationId: string, cancelled: string[], seen: Set<string>): Promise<void> {
    if (seen.has(delegationId)) return
    seen.add(delegationId)
    const delegation = this.store.db.transaction(() => {
      const current = this.delegations.get(delegationId)
      if (!current) fail('bad_request', `Unknown delegation ${delegationId}.`)
      if (current.status !== 'running' && current.status !== 'result_available') return current
      const next = this.delegations.setStatus({
        delegationId,
        from: current.status,
        to: 'cancelled',
        completedAt: current.completedAt ?? this.now()
      })
      // A published result still sits in the parent's inbox; once cancelled it must not wake the
      // parent, so its rows are acknowledged and a wake that carried only them never starts.
      if (current.status === 'result_available') {
        this.inbox.markAcknowledged(this.inbox.listForDelegation(delegationId).map((row) => row.inboxId))
        cancelAcknowledgedWakes(this.store, this.outbox, this.now(), current.parentThreadId)
      }
      return next
    })
    for (const child of this.delegations.listForParentThread(delegation.childThreadId))
      await this.cancelTree(child.delegationId, cancelled, seen)
    await this.stopChildRun(delegation)
    if (delegation.status === 'cancelled') cancelled.push(delegationId)
  }

  private hasLiveTurnStart(runId: string): boolean {
    return this.outbox
      .listForRun(runId)
      .some((effect) => effect.kind === 'turn.start' && (effect.status === 'pending' || effect.status === 'running'))
  }

  private async stopChildRun(delegation: DelegationRecord): Promise<void> {
    const run = this.store.getRun(delegation.childRunId)
    if (!run || TERMINAL_RUN_STATUSES.has(run.status)) return
    if (run.status === 'queued' && this.cancelQueuedRun(run, 'delegation_cancelled', { interruptedBy: 'user' })) return
    const current = this.store.getRun(run.runId)
    if (!current || !(ACTIVE_STATUSES.has(current.status) || current.status === 'paused')) return
    const result = await this.dispatch({
      kind: 'stop',
      threadId: run.threadId,
      clientRequestId: `cancel:${delegation.delegationId}:${run.runId}`,
      runId: run.runId
    })
    // A replayed stop (a repeated or resumed cancel) re-enqueues the interrupt the first one left.
    if (result.status === 'accepted' && result.replayed && this.needsInterrupt(run.runId))
      this.outbox.enqueue({
        threadId: run.threadId,
        runId: run.runId,
        kind: 'turn.interrupt',
        payload: { runId: run.runId, threadId: run.threadId }
      })
  }

  /**
   * `thread.fork` (SPEC §16.2), under the source thread's mutex: replay the receipt, or resolve the
   * source run (forkable statuses only), create the fork thread and its copies of the conversation's files (host
   * callbacks, before the transaction), optionally pin the fork point's code checkpoint, and then, in one transaction,
   * create its `fork` lineage and a `pending` fork transfer. A failed transaction deletes the new
   * thread and retires its pin. The checkpoint is pinned before the transfer becomes visible to the fork's first turn.
   * Pinning reads the source's folder, so a new fork first waits for the folder outside the mutex: one that never
   * answers fails the fork and leaves the source thread's sends free.
   */
  async forkThread(input: ForkThreadRequest): Promise<ForkAccepted> {
    if (!input.sideChat && !this.replayFork(input)) await this.delegationHost?.waitForForkFolder?.(input.sourceThreadId)
    return await this.mutex.withLock(input.sourceThreadId, async () => {
      const replayed = this.replayFork(input)
      if (replayed) {
        this.delegationHost?.publishFork?.(replayed.threadId)
        return replayed
      }
      const host = this.delegationHost
      if (!host) fail('internal', 'No thread host is attached to the run engine.')
      const source = this.forkSourceRun(input.sourceThreadId, input.atRunOrdinal)
      const pendingId = input.forkId ?? randomUUID()
      let threadId: string = pendingId
      let created = false
      this.creatingForks.add(pendingId)
      let accepted: ForkAccepted
      try {
        threadId = host.createThread({
          kind: 'fork',
          threadId: pendingId,
          sourceThreadId: input.sourceThreadId,
          sourceRunId: source.runId,
          title: input.title,
          ...(input.sideChat ? { sideChat: true } : {}),
          ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(input.startedBy ? { startedBy: input.startedBy } : {}),
          ...(input.remoteAgent ? { remoteAgent: input.remoteAgent } : {})
        }).threadId
        created = true
        await host.keepForkFiles?.(threadId, input.sourceThreadId)
        const pinned = !input.sideChat && Boolean(await host.pinForkCheckpoint?.(threadId, input.sourceThreadId, source.runId))
        accepted = this.store.db.transaction((): ForkAccepted => {
          this.delegations.createLineage({
            threadId,
            parentThreadId: input.sourceThreadId,
            parentRunId: source.runId,
            relationship: 'fork'
          })
          const transfer = this.transfers.create({
            type: 'fork',
            sourceThreadId: input.sourceThreadId,
            targetThreadId: threadId,
            sourceRunOrdinal: source.ordinal,
            payload: { sourceRunOrdinal: source.ordinal, sourceRunId: source.runId, ...(pinned ? { pinnedCheckpoint: true } : {}) }
          })
          const accepted = { threadId, transferId: transfer.transferId, sourceRunId: source.runId }
          this.store.putReceipt({
            clientRequestId: input.clientRequestId,
            threadId: input.sourceThreadId,
            commandKind: 'thread.fork',
            status: 'accepted',
            result: { ...accepted, sequence: this.store.maxSeq(input.sourceThreadId) },
            createdAt: this.now()
          })
          this.store.db.checkpoint('fork.beforeCommit')
          return { ...accepted, replayed: false }
        })
      } catch (error) {
        try {
          if (host.discardFork) await host.discardFork(threadId)
          else if (created) this.removeThread(host, threadId)
        } catch (cleanupError) {
          console.warn('An unfinished fork could not be discarded', { threadId, error: cleanupError })
        }
        throw error
      } finally {
        this.creatingForks.delete(pendingId)
      }
      host.publishFork?.(threadId)
      return accepted
    })
  }

  /** Startup recovery can overlap a new fork waiting for its repository lease. */
  isCreatingFork(threadId: string): boolean {
    return this.creatingForks.has(threadId)
  }

  private replayFork(input: ForkThreadRequest): ForkAccepted | null {
    const receipt = this.store.getReceipt(input.clientRequestId)
    if (!receipt) return null
    if (receipt.threadId !== input.sourceThreadId || receipt.commandKind !== 'thread.fork')
      fail('conflict', `Request ${input.clientRequestId} belongs to another command.`)
    const stored = receipt.result as Omit<ForkAccepted, 'replayed'>
    return { threadId: stored.threadId, transferId: stored.transferId, sourceRunId: stored.sourceRunId, replayed: true }
  }

  /**
   * `thread.merge_back` (SPEC §16.2): only into the fork's direct parent and only when the fork's
   * latest run `completed`. Older pending merge-backs of the pair are superseded; the new `pending`
   * transfer covers the fork's runs since the last consumed merge-back. Code is not merged: the
   * payload carries an integration hint for the explicit integration path (§14.4).
   */
  mergeBack(input: MergeBackRequest): Promise<MergeBackAccepted> {
    return this.mutex.withLock(input.forkThreadId, () => this.store.db.transaction((): MergeBackAccepted => {
      const receipt = this.store.getReceipt(input.clientRequestId)
      if (receipt) {
        if (receipt.threadId !== input.forkThreadId || receipt.commandKind !== 'thread.merge_back')
          fail('conflict', `Request ${input.clientRequestId} belongs to another command.`)
        const stored = receipt.result as Omit<MergeBackAccepted, 'replayed'>
        return { transferId: stored.transferId, parentThreadId: stored.parentThreadId, replayed: true }
      }
      const lineage = this.delegations.getLineage(input.forkThreadId)
      if (!lineage || lineage.relationship !== 'fork')
        reject('not_a_fork', `Thread ${input.forkThreadId} is not a fork; merge-back goes into a fork's direct parent only.`)
      const latest = this.store.latestRun(input.forkThreadId)
      if (!latest || latest.status !== 'completed')
        reject('fork_not_completed', `The fork's latest run is ${latest?.status ?? 'missing'}; merge-back needs a completed run.`)
      const parentThreadId = lineage.parentThreadId
      const between = this.transfers.listBetween('merge_back', input.forkThreadId, parentThreadId)
      const merged = between
        .filter((transfer) => transfer.status === 'consumed' && transfer.payload.kind !== TAKEAWAY_KIND)
        .reduce((max, transfer) => Math.max(max, Number(transfer.payload.toOrdinal ?? 0)), 0)
      if (latest.ordinal <= merged)
        reject('nothing_to_merge', `Runs up to ${merged} of the fork were already merged back.`)
      for (const transfer of between)
        if (transfer.status === 'pending' && transfer.payload.kind !== TAKEAWAY_KIND)
          this.transfers.setStatus({ transferId: transfer.transferId, from: 'pending', to: 'superseded' })
      const transfer = this.transfers.create({
        type: 'merge_back',
        sourceThreadId: input.forkThreadId,
        targetThreadId: parentThreadId,
        sourceRunOrdinal: latest.ordinal,
        payload: {
          forkThreadId: input.forkThreadId,
          forkPointRunId: lineage.parentRunId,
          fromOrdinal: merged + 1,
          toOrdinal: latest.ordinal,
          // Nothing here touches the parent's files: the parent brings the fork's code in with Git (SPEC §14.4).
          integration: { kind: 'fork', forkThreadId: input.forkThreadId, merged: false }
        }
      })
      const accepted = { transferId: transfer.transferId, parentThreadId }
      this.store.putReceipt({
        clientRequestId: input.clientRequestId,
        threadId: input.forkThreadId,
        commandKind: 'thread.merge_back',
        status: 'accepted',
        result: { ...accepted, sequence: this.store.maxSeq(input.forkThreadId) },
        createdAt: this.now()
      })
      return { ...accepted, replayed: false }
    }))
  }

  /**
   * All pending `merge_back` transfers waiting on `threadId`, oldest first. A subagent's takeaway is not one: it waits
   * for the thread's next message without closing its queue.
   */
  pendingMergeBacks(threadId: string): TransferRecord[] {
    return this.transfers.listPending(threadId, 'merge_back').filter((transfer) => transfer.payload.kind !== TAKEAWAY_KIND)
  }

  /** The takeaways of `threadId`'s subagents waiting for its next message, oldest first. */
  pendingTakeaways(threadId: string): TransferRecord[] {
    return this.transfers.listPending(threadId, 'merge_back').filter((transfer) => transfer.payload.kind === TAKEAWAY_KIND)
  }

  /**
   * A subagent hands its parent a takeaway (issue #3456), under the parent's mutex: a pending `merge_back` transfer
   * marked `kind: 'takeaway'` that the parent's next sent message claims (`claimPendingTransfers`), never a `continue`
   * or a wake. It does not close the parent's queue, as a fork's merge-back does. A takeaway of the same subagent that
   * is still pending and unclaimed is replaced. A retry with the same `clientRequestId` returns the first result.
   */
  attachTakeaway(input: { parentThreadId: string; childThreadId: string; text: string; model?: string | null; clientRequestId: string }): Promise<{ transfer: TransferRecord; replayed: boolean }> {
    return this.mutex.withLock(input.parentThreadId, () => this.store.db.transaction(() => {
      const receipt = this.store.getReceipt(input.clientRequestId)
      if (receipt) {
        if (receipt.threadId !== input.parentThreadId || receipt.commandKind !== 'subagent.takeaway')
          fail('conflict', `Request ${input.clientRequestId} belongs to another command.`)
        const transfer = this.transfers.get(String((receipt.result as { transferId?: unknown }).transferId))
        if (!transfer) fail('conflict', `The takeaway of request ${input.clientRequestId} is gone.`)
        return { transfer, replayed: true }
      }
      const lineage = this.delegations.getLineage(input.childThreadId)
      if (!lineage || lineage.relationship !== 'subagent' || lineage.parentThreadId !== input.parentThreadId)
        reject('not_a_subagent', `Thread ${input.childThreadId} is not a subagent of thread ${input.parentThreadId}.`)
      const latest = this.store.listRuns(input.childThreadId, { limit: 1 })[0]
      const transfer = putTakeaway(this.transfers, { ...input, sourceRunOrdinal: latest?.ordinal ?? 0 })
      this.store.putReceipt({
        clientRequestId: input.clientRequestId,
        threadId: input.parentThreadId,
        commandKind: 'subagent.takeaway',
        status: 'accepted',
        result: { transferId: transfer.transferId, sequence: this.store.maxSeq(input.parentThreadId) },
        createdAt: this.now()
      })
      return { transfer, replayed: false }
    }))
  }

  /**
   * Removes a takeaway the parent has not taken: `already_delivered` once a turn consumed it (or it was replaced or
   * removed), `delivering` while a turn that claimed it is running.
   */
  cancelTakeaway(input: { parentThreadId: string; transferId: string }): Promise<{ cancelled: true } | { cancelled: false; code: 'not_found' | 'already_delivered' | 'delivering' }> {
    return this.mutex.withLock(input.parentThreadId, () => this.store.db.transaction(() => {
      const transfer = this.transfers.get(input.transferId)
      if (!transfer || transfer.targetThreadId !== input.parentThreadId || transfer.payload.kind !== TAKEAWAY_KIND)
        return { cancelled: false as const, code: 'not_found' as const }
      if (transfer.status !== 'pending') return { cancelled: false as const, code: 'already_delivered' as const }
      if (typeof transfer.payload.claimedByAttemptId === 'string') return { cancelled: false as const, code: 'delivering' as const }
      this.transfers.setStatus({ transferId: transfer.transferId, from: 'pending', to: 'superseded', payloadPatch: { cancelled: true } })
      return { cancelled: true as const }
    }))
  }

  /** The thread's latest pending `merge_back` transfer, or null. */
  pendingMergeBack(threadId: string): TransferRecord | null {
    return this.pendingMergeBacks(threadId).at(-1) ?? null
  }

  /**
   * Claims all eligible pending transfers for an attempt. Only `submit` turns may claim and deliver
   * transfers — `continue` and autonomous `join` wakes never consume pending merge-backs.
   */
  claimPendingTransfers(input: {
    threadId: string
    attemptId: string
    mode: 'submit' | 'continue' | 'join'
    type?: TransferType
  }): TransferRecord[] {
    if (input.mode !== 'submit') return []
    const types: TransferType[] = input.type ? [input.type] : ['fork', 'merge_back']
    return this.store.db.transaction(() => {
      const claimed: TransferRecord[] = []
      for (const type of types) {
        claimed.push(...this.transfers.claimPending({ targetThreadId: input.threadId, type, attemptId: input.attemptId }))
      }
      return claimed
    })
  }

  /**
   * Serializes manual `/compact` as a durable `'compact'` run in SQLite and publishes any resulting
   * `ProviderCheckpoint` (including a replacement `sessionId`) atomically under `(attemptId, expectedEpoch)`.
   * If the compaction run is stopped or cancelled before publication, late results are rejected and never
   * overwrite the active session checkpoint.
   */
  async runCompaction(
    input: { threadId: string; instanceId: string; starter: Starter; clientRequestId?: string },
    compact: (ctx: {
      run: RunRecord
      attemptId: string
      expectedEpoch: number
      prior: ProviderRef | null
      signal: AbortSignal
    }) => Promise<ProviderCheckpoint | null>,
    options: { gate?: () => void; signal?: AbortSignal } = {}
  ): Promise<{ runId: string; status: 'compacted' | 'unchanged' | 'stopped'; checkpoint: ProviderRef | null }> {
    const prior = this.latestCheckpoint(input.threadId, input.instanceId)?.providerRef ?? null
    const controller = new AbortController()
    const onExternalAbort = (): void => controller.abort(options.signal?.reason)
    if (options.signal) {
      if (options.signal.aborted) controller.abort(options.signal.reason)
      else options.signal.addEventListener('abort', onExternalAbort, { once: true })
    }
    let published: ProviderRef | null = null
    let status: 'compacted' | 'unchanged' | 'stopped' = 'unchanged'
    try {
      const { runId } = await this.runLocalAction(
        { threadId: input.threadId, source: 'compact', starter: input.starter, clientRequestId: input.clientRequestId },
        async (running) => {
          const attemptId = running.activeAttemptId!
          const expectedEpoch = running.epoch
          let checkpoint: ProviderCheckpoint | null
          try {
            checkpoint = await compact({ run: running, attemptId, expectedEpoch, prior, signal: controller.signal })
          } catch (error) {
            if (controller.signal.aborted) {
              status = 'stopped'
              return
            }
            throw error
          }
          if (controller.signal.aborted) {
            status = 'stopped'
            return
          }
          if (!checkpoint) {
            status = 'unchanged'
            return
          }
          try {
            const updated = this.publishCheckpoint({
              runId: running.runId,
              attemptId,
              expectedEpoch,
              checkpoint
            })
            published = updated.providerRef
            status = 'compacted'
          } catch (error) {
            if (error instanceof RunStoreError && (error.code === 'stale_write' || error.code === 'bad_request')) {
              status = 'stopped'
              published = null
              return
            }
            throw error
          }
        },
        { gate: options.gate }
      )
      return { runId, status, checkpoint: published }
    } finally {
      options.signal?.removeEventListener('abort', onExternalAbort)
    }
  }

  /**
   * A local action as a run (SPEC §16.3: `undo` and `revert`): the run is created and marked
   * running, `action` runs while the run heartbeats every half heartbeat interval (it has no effect,
   * so the heartbeat is what keeps reconciler rule 2 away), and the run ends `completed`, or
   * `failed` when it throws (the error is rethrown). Refused while the thread has an active run. A
   * run something else already ended (the reconciler, a stop) keeps that terminal state.
   *
   * `options.gate` runs under the thread's mutex before the run is created (no other run can start
   * between the check and the action's run); it may throw to refuse without a
   * run. `options.outcome` is merged into the completed run's outcome (e.g. the undo strategy).
   */
  async runLocalAction<T>(
    input: { threadId: string; starter: Starter; source: string; clientRequestId?: string },
    action: (run: RunRecord) => Promise<T>,
    options: { gate?: () => void; outcome?: RunOutcome } = {}
  ): Promise<{ runId: string; result: T }> {
    const created = await this.mutex.withLock(input.threadId, () => {
      if (this.store.getActiveRun(input.threadId)) reject('thread_busy', `Thread ${input.threadId} has an active run.`)
      options.gate?.()
      return this.store.db.transaction(() => {
        const active = this.store.getActiveRun(input.threadId)
        if (active) reject('thread_busy', `Thread ${input.threadId} has active run ${active.runId}.`)
        return this.store.createRun({ threadId: input.threadId, starter: input.starter, source: input.source, clientRequestId: input.clientRequestId })
      })
    })
    this.markStarting(created.runId)
    const running = this.markRunning(created.runId)
    this.touchLocalAction(created.runId)
    const beat = setInterval(() => this.touchLocalAction(created.runId), Math.max(1, Math.floor(this.heartbeatMs / 2)))
    beat.unref?.()
    let result: T
    try {
      result = await action(running)
    } catch (error) {
      clearInterval(beat)
      this.settleLocalAction(created.runId, 'failed', { error: error instanceof Error ? error.message : String(error) })
      throw error
    }
    clearInterval(beat)
    this.settleLocalAction(created.runId, 'completed', options.outcome)
    return { runId: created.runId, result }
  }

  private touchLocalAction(runId: string): void {
    try {
      this.heartbeat(runId)
    } catch (error) {
      console.warn('[run-engine] local action heartbeat failed', {
        runId,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  /** The terminal write of a local action; a run that already ended keeps its stored record. */
  private settleLocalAction(runId: string, status: RunTerminalStatus, outcome?: RunOutcome): RunRecord {
    try {
      return this.markTerminal(runId, status, outcome)
    } catch (error) {
      if (!(error instanceof RunStoreError) || (error.code !== 'stale_write' && error.code !== 'bad_request')) throw error
      console.warn('[run-engine] local action run already ended', { runId, status, error: error.message })
      this.epochs.delete(runId)
      return this.store.getRun(runId)!
    }
  }

  private forkSourceRun(threadId: string, at: ForkThreadRequest['atRunOrdinal']): RunRecord {
    if (typeof at === 'number') {
      const run = this.store.listRuns(threadId).find((entry) => entry.ordinal === at)
      if (!run) reject('run_not_found', `Thread ${threadId} has no run ${at}.`)
      if (!FORKABLE_RUN_STATUSES.has(run.status))
        reject('run_not_forkable', `Run ${at} is ${run.status}; forks start after a completed, failed, interrupted or cancelled run.`)
      return run
    }
    const run = this.store.listRuns(threadId).find((entry) => FORKABLE_RUN_STATUSES.has(entry.status))
    if (!run) reject('no_forkable_run', this.store.getActiveRun(threadId)
      ? 'Nothing to fork yet: wait for the first reply to finish.'
      : 'Nothing to fork yet: send this thread a message first.')
    return run
  }

  /** Liveness touch for an executing run (SPEC §12.4 rule 2). */
  heartbeat(runId: string): boolean {
    return this.store.touchHeartbeat(runId, this.now())
  }

  /** Daemon epoch heartbeat (SPEC §12.5 step 6; the timer is owned by the profile). */
  heartbeatDaemon(): boolean {
    return this.daemonEpoch !== null && this.daemonEpochs.heartbeat(this.daemonEpoch, this.now())
  }

  /**
   * Why this daemon is going down, as its shutdown starts (before anything drains): kept on its epoch row, so the next
   * boot says why runs were cut off even when this stop is forced past its deadline, and stamped from now on on every
   * run this daemon ends as cut off by the restart. The first cause stays (a crash during a requested stop is that stop).
   * A row that cannot be written (a full disk under the run database) still leaves this daemon's own cut-offs labelled.
   */
  noteEnding(cause: DaemonEndCause): void {
    // Before its boot opened an epoch (a stop during startup): kept, and recorded as soon as the epoch opens.
    if (this.daemonEpoch === null) {
      this.pendingEndingCause ??= cause
      return
    }
    if (this.endingCause) return
    this.endingCause = cause
    this.store.restartCause = cause
    try {
      this.daemonEpochs.noteEnding(this.daemonEpoch, cause)
    } catch (error) {
      console.warn('why the daemon is stopping could not be recorded', { cause, error: error instanceof Error ? error.message : String(error) })
    }
  }

  /** Clean shutdown: closes this daemon's epoch so the next boot does not treat it as a crash. */
  shutdown(): void {
    if (this.daemonEpoch === null) return
    // A drained stop nobody said more about is one someone asked for.
    this.noteEnding('requested')
    this.daemonEpochs.end(this.daemonEpoch, this.now())
    this.daemonEpoch = null
  }

  getRun(runId: string): RunRecord | null {
    return this.store.getRun(runId)
  }

  /** The ordinal of the run's active attempt (1 for its first), or undefined when it has none. */
  activeAttemptOrdinal(runId: string): number | undefined {
    const run = this.store.getRun(runId)
    const attempt = run?.activeAttemptId ? this.store.getAttempt(run.activeAttemptId) : null
    return attempt?.ordinal
  }

  getActiveRun(threadId: string): RunRecord | null {
    return this.store.getActiveRun(threadId)
  }

  listRuns(threadId: string, options: { limit?: number } = {}): RunRecord[] {
    return this.store.listRuns(threadId, options)
  }

  /**
   * Why the thread still has engine work in flight, or undefined: a run that has not ended, an effect not yet
   * done, an inbox row not acknowledged, an approval waiting, a handoff or context transfer not delivered, or a
   * command holding the thread's lock. Indexed reads only; for releasing idle threads from memory.
   */
  threadWorkInFlight(threadId: string): string | undefined {
    if (this.mutex.isLocked(threadId)) return 'thread lock held'
    if (this.store.hasNonTerminalRun(threadId)) return 'run not ended'
    if (this.outbox.listForThread(threadId, { status: 'pending' }).length || this.outbox.listForThread(threadId, { status: 'running' }).length) return 'effect not done'
    if (this.inbox.listByStatus(threadId, 'pending').length || this.inbox.listByStatus(threadId, 'delivered').length) return 'inbox not acknowledged'
    if (this.approvals.listPending(threadId).length) return 'approval waiting'
    if (this.transfers.listPending(threadId).length) return 'context transfer pending'
    return undefined
  }

  listEvents(threadId: string, options: { afterSeq?: number; limit?: number } = {}): ThreadEvent[] {
    return this.store.listEvents(threadId, options)
  }

  maxSeq(threadId: string): number {
    return this.store.maxSeq(threadId)
  }

  private decide(command: RunCommand, opts: { expectedSequence?: number; admit?: () => void }): CommandResult {
    const { store } = this
    const { threadId, clientRequestId } = command
    const receipt = store.getReceipt(clientRequestId)
    if (receipt) {
      if (receipt.threadId !== threadId || receipt.commandKind !== command.kind || !matchesSendReceipt(command, receipt))
        return {
          status: 'rejected',
          reason: 'client_request_id_conflict',
          sequence: store.maxSeq(threadId)
        }
      return replay(receipt)
    }
    const seqBefore = store.maxSeq(threadId)
    if (opts.expectedSequence !== undefined && opts.expectedSequence !== seqBefore)
      return { status: 'rejected', reason: 'stale_sequence', sequence: seqBefore }
    opts.admit?.()
    let result: CommandResult
    try {
      result = command.kind === 'send'
        ? this.commitSend(command, this.trackedFollowUp(command))
        : this.commitControl(command)
    } catch (error) {
      if (command.kind === 'stop' && error instanceof RunStoreError && error.code === 'stale_write')
        return { status: 'rejected', reason: 'stale_write', sequence: store.maxSeq(threadId) }
      throw error
    }
    return result
  }

  /**
   * The delegation a `send` writes with its run: the explicit one (`continue_subagent`), or, for a
   * run a person makes on a subagent's thread (D2: `FOLLOW_UP_SOURCES`), one tied to the latest run
   * of the subagent's parent so the parent hears the result as a new completion. The task keeps the
   * subagent's own policy (ceiling, workspace, role, selection), read from its first task. Nothing is
   * tracked when the parent is gone or has no run. Decided before the transaction, so no host
   * callback runs inside it.
   */
  private trackedFollowUp(command: Extract<RunCommand, { kind: 'send' }>): SendDelegation | undefined {
    if (command.delegation) return command.delegation
    if (!isFollowUpSource(command.source)) return undefined
    const lineage = this.delegations.getLineage(command.threadId)
    if (!lineage || lineage.relationship !== 'subagent') return undefined
    if (this.delegationHost?.threadLive && !this.delegationHost.threadLive(lineage.parentThreadId)) return undefined
    const tasks = this.delegations.listForChildThread(command.threadId)
    const first = tasks.find((task) => task.parentThreadId === lineage.parentThreadId)
    const parentRun = this.store.latestRun(lineage.parentThreadId)
    if (!first || !parentRun) return undefined
    return {
      parentThreadId: lineage.parentThreadId,
      parentRunId: parentRun.runId,
      prompt: command.prompt ?? '',
      wake: 'always',
      // The narrowest level any task of this subagent was given: a follow-up never restores what an
      // earlier one narrowed (SPEC §15.1).
      accessLevel: narrowestAccess(tasks),
      workspace: first.workspace,
      role: first.role,
      provider: first.provider,
      model: first.model,
      effort: first.effort,
      ...(isDirectForkDelegation(first.delegationId) ? { directFork: true as const } : {})
    }
  }

  /** Why an agent's message may not join run `runId` of the thread now (`agentJoin`); undefined when it may. */
  private agentJoinRefusal(threadId: string, runId: string, join: { refusal: () => string | undefined }): string | undefined {
    if (this.store.getPausedRun(threadId)) return 'run_paused'
    const run = this.store.getRun(runId)
    if (!run || run.threadId !== threadId || TERMINAL_RUN_STATUSES.has(run.status)) return 'run_not_active'
    if (this.store.getActiveRun(threadId)?.runId !== runId || !this.bindingForRun(runId)) return 'steer_target_not_ready'
    if (run.outcome?.stopRequested) return 'run_stopping'
    return join.refusal()
  }

  private commitSend(command: Extract<RunCommand, { kind: 'send' }>, tracked?: SendDelegation): CommandResult {
    const { store } = this
    return store.db.transaction((): CommandResult => {
      const paused = store.getPausedRun(command.threadId)
      const resuming = isResumeSource(command.source)
      // Not stored, like every refusal below: the sender decides what to do next.
      const refuse = (reason: string): CommandResult => ({ status: 'rejected', reason, sequence: store.maxSeq(command.threadId) })
      // A message an agent sent (a thread's agent, a bot, a parent's follow-up to its subagent) never ends a pause a
      // usage limit put there: it waits in the queue behind it, whichever path sent it. Only a person's message ends one.
      const agentSent = Boolean(command.actor || command.agentOrigin || command.delegation) && !command.continuationOfRunId
      // Other work started on the thread's behalf never runs beside a pause; only the resume itself does, and
      // only for the pause it was queued for (it may have ended meanwhile).
      if (paused && !agentSent && (isFencedSource(command.source) || isPauseHeldSource(command.source)) && !resuming) return refuse('thread_paused')
      // A parent's follow-up from another computer is refused while paused (`refuseWhilePaused`): that computer keeps it.
      if (paused && command.refuseWhilePaused && !resuming) return refuse('thread_paused')
      if (resuming && (!paused || command.continuationOfRunId !== paused.runId)) return refuse('pause_ended')
      const refusal = this.continuationRefusal(command)
      // Not stored: the same `continue:<runId>` request succeeds once the user acknowledges.
      if (refusal) return refuse(refusal)
      if (command.delegation) this.checkFollowUp(command.threadId, command.delegation)
      // A continue turn that would deliver nothing (a send already took the group) is not a run.
      if (command.bindDelivery && this.approvals.deliverableCount(command.bindDelivery.requestIds) === 0) return refuse('approvals_already_delivered')
      const hold = command.chainHold ? this.chains.getHold(command.chainHold) : null
      // Sent with notify asked for: the hold says so in this transaction, so a restart before the watches exist makes them.
      if (command.chainHold && (!hold || !this.chains.settleHold(command.chainHold, 'continued', 'held', holdAsksNotify(hold) ? { watches: 'pending' } : undefined))) return refuse('hold_settled')
      if (hold) this.chains.count(hold.chainId)
      // The answers no turn was given yet go with this run, in this same transaction (SPEC §17.3).
      const delivered = command.deliverApprovals ? this.approvals.deliveryForSend(command.threadId, command.starter) : []
      const continuationOf = command.continuationOfRunId
      // A run that carries on agent work (a provider's continuation, the resume after a pause) keeps the count of agent
      // messages in a row; it is not itself an agent's message.
      const carriedHops = command.actor || command.agentOrigin
        ? undefined
        : command.noticeHops !== undefined
          ? (command.noticeHops > 0 ? command.noticeHops : undefined)
          : inheritedAgentHops(store, command.threadId, command.source, continuationOf ?? command.noticeRuns?.[0])
      // The chain (issue #1442): an agent's message joins its sender's, and a follow-up on a subagent its parent run's; a
      // settle notice stays in the chain of the messages it reports on, and a run that carries on work (a continuation, a
      // resume) in the chain of the run it carries on. A person's message starts its own and gives the chain the thread
      // was in a new budget.
      const latest = store.listRuns(command.threadId, { limit: 1 })[0]
      const chain = command.actor || command.agentOrigin
        ? (command.actor ?? command.agentOrigin)!.chain
        : command.delegation
          ? chainIdOf(store, command.delegation.parentRunId)
          : command.noticeHops !== undefined
            ? command.noticeChain ?? (latest && chainIdOf(store, latest.runId))
            : inheritedAgentChain(store, command.threadId, command.source, continuationOf ?? command.noticeRuns?.[0])
      const senderRun = command.actor ? (command.actor.remote ? undefined : command.actor.runId) : command.agentOrigin?.runId
      const toldRooted = command.actor?.remote?.webhookRooted ?? command.agentOrigin?.webhookRooted
      if (!command.actor && !command.agentOrigin && latest && isFollowUpSource(command.source)) this.chains.renew(chainIdOf(store, latest.runId))
      const outcome: RunOutcome = {
        ...(continuationOf ? { continuationOf, ...(resuming ? { resumedFromPause: command.source === 'resume' ? 'auto' as const : 'user' as const } : {}) } : {}),
        // Remembered with the run, so a message an agent sent is still known as one when it starts later.
        ...(command.actor ? { sentByAgent: true as const, agentHops: command.actor.hops ?? 1 } : command.agentOrigin ? { sentByAgent: true as const, agentHops: command.agentOrigin.hops } : {}),
        ...(carriedHops !== undefined ? { agentHops: carriedHops } : {}),
        ...(chain ? { agentChain: chain } : {}),
        ...(senderRun ? { sentByRun: senderRun } : {}),
        ...(toldRooted !== undefined ? { webhookRooted: toldRooted } : {}),
        ...(command.noticeRuns?.length ? { noticeRuns: command.noticeRuns } : {}),
        ...(command.sentByOwner && !command.actor && !command.agentOrigin ? { sentByOwner: true as const } : {})
      }
      const run = store.createRun({
        threadId: command.threadId,
        starter: command.starter,
        source: command.source,
        clientRequestId: command.clientRequestId,
        userMessageId: command.userMessageId,
        ...(Object.keys(outcome).length ? { outcome } : {})
      })
      // Which computer sent it, with the run: what decides what that computer's person may reach from this turn.
      if (tracked) {
        // Whatever the caller recorded, the row is never wider than any earlier task of this thread.
        const accessLevel = narrowAgentAccess(tracked.accessLevel, narrowestAccess(this.delegations.listForChildThread(command.threadId)))
        this.delegations.create({
          ...(tracked.directFork ? { delegationId: `${DIRECT_FORK_DELEGATION_PREFIX}${randomUUID()}` } : {}),
          parentRunId: tracked.parentRunId,
          parentThreadId: tracked.parentThreadId,
          childThreadId: command.threadId,
          childRunId: run.runId,
          provider: tracked.provider,
          model: tracked.model,
          effort: tracked.effort,
          prompt: tracked.prompt,
          wake: tracked.wake,
          accessLevel,
          workspace: tracked.workspace,
          role: tracked.role
        })
      }
      // The run now owns every answer it was started for: a dead run's answers no turn was given, or a continue turn's.
      if (delivered.length) this.approvals.bindDelivery(delivered, run.runId)
      if (command.bindDelivery?.requestIds.length) this.approvals.bindDelivery(command.bindDelivery.requestIds, run.runId)
      // The replacement exists before the pause ends, so a subagent's task stays `running` across the hand-over.
      let endedPause: { runId: string; resumeItemId?: string } | undefined
      // A message that waits behind the pause (an agent's always, a person's when asked) leaves it in place; the run stays
      // queued until the queue lets it go.
      const heldByPause = paused && (command.queueBehindPause || agentSent) && !resuming ? { runId: paused.runId } : undefined
      if (paused && !heldByPause) {
        endedPause = { runId: paused.runId, ...(paused.outcome?.pause?.resumeItemId ? { resumeItemId: paused.outcome.pause.resumeItemId } : {}) }
        this.endPause(paused.runId, !resuming ? 'user_message' : command.source === 'resume' ? 'resume' : 'resume_now')
      }
      // The audit row is written with the run, so a message an agent sent is never without it.
      if (command.actor)
        this.recordAgentAction(command.threadId, run.runId, command.actor, 'sent_message', {
          runId: run.runId,
          ...(command.prompt !== undefined ? { length: command.prompt.length } : {})
        })
      // An agent's message joins the running reply only when it may; otherwise it is the ordinary send it was before.
      // Neither an agent's nor a person's goes into a turn of which it isn't known where it came from.
      const notJoined = command.steer && (!store.sharesRun(command.steer.runId, command.starter) ? OTHER_STARTER
        : command.agentJoin ? this.agentJoinRefusal(command.threadId, command.steer.runId, command.agentJoin) : undefined)
      const steer = notJoined ? undefined : command.steer
      // A person's Steer of a run still being set up: a steer row bound to that run, which its turn takes once it runs.
      const steerItem: QueuedMessage | undefined = steer && {
        ...enqueueMessage([], {
          ...steer.message,
          threadId: command.threadId,
          runId: run.runId,
          clientRequestId: command.clientRequestId,
          intent: 'steer',
          steerRunId: steer.runId
        }).item,
        state: 'steering'
      }
      // The steer's queue row commits with its run and receipt: a crash leaves both or neither.
      if (steerItem) this.queue.mutate(command.threadId, (items) => items.some((item) => item.id === steerItem.id) ? items : insertQueuedMessage(items, steerItem).items)
      const sequence = store.maxSeq(command.threadId)
      this.putReceipt(command, 'accepted', {
        runId: run.runId,
        sequence,
        ...(endedPause ? { endedPause } : {}),
        ...(heldByPause ? { heldByPause } : {}),
        ...(command.prompt !== undefined ? { promptDigest: promptDigest(command.prompt) } : {}),
        ...(steerItem ? { steerRunId: steer!.runId, steerMessageId: steerItem.id } : {}),
        ...(notJoined ? { notJoined } : {})
      })
      return { status: 'accepted', runId: run.runId, sequence, replayed: false, ...(steerItem ? { steerMessageId: steerItem.id } : {}), ...(notJoined ? { notJoined } : {}), ...(endedPause ? { endedPause } : {}), ...(heldByPause ? { heldByPause } : {}) }
    })
  }

  /** An explicit follow-up names a subagent of its parent and a parent run that is not being stopped. */
  private checkFollowUp(childThreadId: string, delegation: SendDelegation): void {
    const lineage = this.delegations.getLineage(childThreadId)
    if (!lineage || lineage.relationship !== 'subagent' || lineage.parentThreadId !== delegation.parentThreadId)
      fail('bad_request', `Thread ${childThreadId} is not a subagent of ${delegation.parentThreadId}.`)
    const parent = this.store.getRun(delegation.parentRunId)
    if (!parent || parent.threadId !== delegation.parentThreadId)
      fail('bad_request', `Run ${delegation.parentRunId} is not a run of thread ${delegation.parentThreadId}.`)
    if (parent.outcome?.stopRequested)
      reject('parent_stopping', 'The calling run is being stopped; it cannot continue subagents.')
    // Admission: a Stop of the parent's thread after the caller's run started fences it off. A Stop of
    // the subagent alone is not checked here: it cancelled the subagent's work as it was, and a
    // follow-up the parent sends afterwards is new work that carries the new generation.
    if (isRunAdmissionStale(this.store, parent.runId))
      reject('parent_stopping', 'The thread was stopped after this run started; the run cannot continue subagents.')
  }

  /**
   * SPEC §16.4: a continuation names an ended run of the same thread; `uncertain` needs acknowledgement. A run that was
   * cut off (`interrupted`, `uncertain`) is continued at most once, whoever asks (a person's Continue, a bot's recovery,
   * under any request key): decided here, in the transaction that would create the run, so two at once never both start.
   * The continue turn of answered approvals is the exception: it delivers the answers it binds, once each.
   * A retry of the same request replays before this. A restart recovery (`restartRecovery`) also needs the run to have
   * been cut off by the daemon's stop, and no Stop of the thread since it was admitted.
   */
  private continuationRefusal(command: Extract<RunCommand, { kind: 'send' }>): string | null {
    // A restart the owner tapped (`predecessorRunId`): admitted only while that ended run is still the thread's latest,
    // so a run anything started after it (a person's new message, a Continue) is never preempted or doubled.
    if (command.predecessorRunId) {
      const before = this.store.getRun(command.predecessorRunId)
      if (!before || before.threadId !== command.threadId) return 'continuation_not_found'
      if (!TERMINAL_RUN_STATUSES.has(before.status) ||
          this.store.db.statement('SELECT 1 FROM runs WHERE thread_id = ? AND ordinal > ? LIMIT 1').get(command.threadId, before.ordinal))
        return 'continuation_superseded'
    }
    if (!command.continuationOfRunId) return null
    const source = this.store.getRun(command.continuationOfRunId)
    if (!source || source.threadId !== command.threadId) return 'continuation_not_found'
    // The continue turn of a pause is the one send that names a run that has not ended yet.
    if (source.status === 'paused' && isResumeSource(command.source)) return null
    if (!TERMINAL_RUN_STATUSES.has(source.status)) return 'continuation_source_active'
    // An approvals' continue turn keeps its own rule: each delivers the answers it binds, once (`bindDelivery`).
    if ((source.status === 'interrupted' || source.status === 'uncertain') && !command.bindDelivery && this.store.db
      .statement("SELECT 1 FROM runs WHERE thread_id = ? AND json_extract(outcome, '$.continuationOf') = ? LIMIT 1")
      .get(command.threadId, source.runId))
      return 'continuation_exists'
    if (command.restartRecovery) {
      if (source.status !== 'interrupted' || source.outcome?.interruptedBy !== 'daemon_restart') return 'continuation_not_restart'
      if (isRunAdmissionStale(this.store, source.runId)) return 'continuation_stopped'
      // Any later run of the thread carried it on, whatever started it (an ordinary new message names no run it continues).
      if (this.store.db.statement('SELECT 1 FROM runs WHERE thread_id = ? AND ordinal > ? LIMIT 1').get(command.threadId, source.ordinal))
        return 'continuation_exists'
    }
    if (source.status === 'uncertain' && !command.acknowledgeUncertain) return 'uncertain_not_acknowledged'
    return null
  }

  private commitControl(command: Extract<RunCommand, { kind: 'stop' | 'steer' }>): CommandResult {
    const { store } = this
    const { threadId, runId, kind } = command
    return store.db.transaction((): CommandResult => {
      const run = store.getRun(runId)
      const activeRunId = store.getActiveRun(threadId)?.runId ?? null
      // A Stop that names the paused run ends the pause: there is no turn to signal and nothing to mark.
      if (kind === 'stop' && run?.threadId === threadId && run.status === 'paused') {
        if (command.actor) this.noteStoppedBy(run, 'agent')
        this.endPause(runId, 'stop')
        if (command.actor) this.recordAgentAction(threadId, runId, command.actor, 'stopped_run', { runId })
        const sequence = store.maxSeq(threadId)
        this.putReceipt(command, 'accepted', { runId, sequence })
        return { status: 'accepted', runId, sequence, replayed: false }
      }
      if (!run || run.threadId !== threadId || activeRunId !== runId) {
        const reason = 'run_not_active'
        store.appendEvent({
          threadId,
          runId: run?.threadId === threadId ? runId : null,
          type: 'command.ignored',
          payload: { kind, runId, activeRunId, reason }
        })
        const sequence = store.maxSeq(threadId)
        this.putReceipt(command, 'ignored', { runId, activeRunId, reason, sequence })
        return { status: 'ignored', reason, runId, activeRunId, sequence }
      }
      // An agent sends it as a message instead; a person's is the next turn (`OrchestratorService.steerRun`).
      if (kind === 'steer' && command.actor && !store.sharesRun(runId, command.delivery.starter)) return { status: 'rejected', reason: OTHER_STARTER, sequence: store.maxSeq(threadId) }
      // An agent's steer joins a turn that is set up; decided here, with the run, so no binding can slip in between.
      if (kind === 'steer' && command.actor && !this.bindingForRun(runId)) return { status: 'rejected', reason: 'steer_target_not_ready', sequence: store.maxSeq(threadId) }
      if (kind === 'stop') {
        const next = store.casRunOutcome({
          runId,
          expectedEpoch: run.epoch,
          outcomePatch: { stopRequested: true, ...(command.actor ? { stopRequestedBy: 'agent' as const } : {}) }
        })
        this.outbox.enqueue({ threadId, runId, kind: 'turn.interrupt', payload: { runId, threadId } })
        store.db.afterCommit(() => { if (this.epochs.has(runId)) this.epochs.set(runId, next.epoch) })
      } else {
        this.outbox.enqueue({ threadId, runId, kind: 'turn.steer', payload: { ...command.delivery, runId, threadId } })
      }
      if (command.actor)
        this.recordAgentAction(threadId, runId, command.actor, kind === 'stop' ? 'stopped_run' : 'steered_run', {
          runId,
          ...(command.kind === 'steer' ? { length: command.delivery.text.length } : {})
        })
      const sequence = store.maxSeq(threadId)
      this.putReceipt(command, 'accepted', { runId, sequence })
      store.db.afterCommit(() =>
        this.emit(kind === 'stop' ? 'stop-requested' : 'steer-accepted', { threadId, runId })
      )
      return { status: 'accepted', runId, sequence, replayed: false }
    })
  }

  private putReceipt(
    command: RunCommand,
    status: ReceiptRecord['status'],
    result: Record<string, unknown>
  ): void {
    this.store.putReceipt({
      clientRequestId: command.clientRequestId,
      threadId: command.threadId,
      commandKind: command.kind,
      status,
      result,
      createdAt: this.now()
    })
  }

  /**
   * One synchronous CAS write for a bridge hook. `fresh` adopts the stored epoch (the bridge is
   * taking the run over); otherwise the epoch this engine last wrote must still be current.
   */
  private mark(
    runId: string,
    fresh: boolean,
    write: (run: RunRecord, expectedEpoch: number) => RunRecord
  ): RunRecord {
    const run = this.store.getRun(runId)
    if (!run) fail('bad_request', `Unknown run ${runId}.`)
    const expectedEpoch = fresh ? run.epoch : (this.epochs.get(runId) ?? run.epoch)
    if (run.epoch !== expectedEpoch)
      fail('stale_write', `Run ${runId} is at epoch ${run.epoch}, not ${expectedEpoch}.`)
    const next = this.store.db.transaction(() => write(run, expectedEpoch))
    if (TERMINAL_RUN_STATUSES.has(next.status)) this.epochs.delete(runId)
    else this.epochs.set(runId, next.epoch)
    return next
  }

  private writeTerminal(
    run: RunRecord,
    expectedEpoch: number,
    status: RunTerminalStatus,
    outcome?: RunOutcome,
    resultText?: string
  ): RunRecord {
    const ended = writeTerminalRun(this.store, run, expectedEpoch, status, outcome, this.now(), { resultText })
    if (run.activeAttemptId) this.transfers.releaseClaimsForAttempt(run.activeAttemptId)
    return ended
  }

  /**
   * Boot: queued child runs of running delegations whose `turn.start` is gone publish a failure;
   * queued `provider-continuation` runs whose effect is gone end `cancelled`: the process whose turn they would read died with the
   * daemon, and so did the background work that woke it.
   */
  private settleOrphanedChildren(): string[] {
    for (const run of this.store.listNonTerminalRuns())
      if (run.status === 'queued' && run.source === 'provider-continuation' && !this.hasLiveTurnStart(run.runId))
        this.writeTerminal(run, run.epoch, 'cancelled', { interruptedBy: 'daemon_restart' })
    const settled: string[] = []
    const rows = this.store.db
      .statement(`SELECT child_run_id FROM delegations WHERE status = 'running' ORDER BY rowid`)
      .all()
    for (const row of rows) {
      const run = this.store.getRun(String(row.child_run_id))
      if (!run || run.status !== 'queued') continue
      if (this.hasLiveTurnStart(run.runId)) continue
      // A remote subagent's stand-in never had a `turn.start`: its run goes on on the other computer.
      if (this.remoteSubagents.getByChildRun(run.runId)) continue
      this.writeTerminal(run, run.epoch, 'interrupted', {
        interruptedBy: 'daemon_restart',
        error: 'The daemon stopped before the delegated task started.'
      })
      settled.push(run.runId)
    }
    return settled
  }
}

/**
 * Boot: a send the previous daemon had begun and never started. Its `turn.start` was claimed, but the run is still
 * `queued`: the turn was being set up (workspace, start snapshot) and never marked its run starting, so its provider
 * never had it. Payloads with a `kind` (wakes, bots, integrations, provider continuations) are settled by their own
 * recovery, and a queue item's send by the message queue's: its claim is handed back and the item runs in its turn.
 */
/** The `kind` of a `turn.start` payload (`wake`, `bot`, `continuation`, ...), or undefined for an ordinary send. */
function turnPayloadKind(payload: unknown): string | undefined {
  const kind = payload && typeof payload === 'object' ? (payload as { kind?: unknown }).kind : undefined
  return typeof kind === 'string' ? kind : undefined
}

/** The chat mode an ordinary send's `turn.start` ran in, so a continuation keeps it. */
function modeOfTurnPayload(payload: unknown): string | undefined {
  if (!isSendTurnPayload(payload)) return undefined
  const input = payload.input
  const mode = input && typeof input === 'object' ? (input as { mode?: unknown }).mode : undefined
  return typeof mode === 'string' && mode ? mode : undefined
}

function cutOffStart(run: RunRecord, payload: unknown): boolean {
  if (run.status !== 'queued' || !isSendTurnPayload(payload)) return false
  return typeof (payload as { kind?: unknown }).kind !== 'string'
}

function requireStatus(run: RunRecord, allowed: RunStatus[]): void {
  if (!allowed.includes(run.status))
    fail('bad_request', `Run ${run.runId} is ${run.status}; expected ${allowed.join(' or ')}.`)
}

function promptDigest(prompt: string): string {
  return createHash('sha256').update(prompt, 'utf8').digest('hex')
}

/** A repeated send keeps its text and any explicit Steer target. An omitted target reuses the receipt. */
function matchesSendReceipt(command: RunCommand, receipt: ReceiptRecord): boolean {
  if (command.kind !== 'send') return true
  const stored = receipt.result as { promptDigest?: unknown; steerRunId?: unknown } | null
  if (command.explicitSteerRunId !== undefined && typeof stored?.steerRunId === 'string' && command.explicitSteerRunId !== stored.steerRunId)
    return false
  return command.prompt === undefined || typeof stored?.promptDigest !== 'string' || stored.promptDigest === promptDigest(command.prompt)
}

function replay(receipt: ReceiptRecord): CommandResult {
  const stored = (receipt.result ?? {}) as {
    runId?: string
    sequence?: number
    reason?: string
    activeRunId?: string | null
    steerMessageId?: string
    steerDeliveredRunId?: string
    endedPause?: { runId: string; resumeItemId?: string }
    heldByPause?: { runId: string }
    notJoined?: string
  }
  const sequence = stored.sequence ?? 0
  if (receipt.status === 'accepted')
    return {
      status: 'accepted',
      runId: stored.runId ?? '',
      sequence,
      replayed: true,
      ...(stored.steerMessageId ? { steerMessageId: stored.steerMessageId } : {}),
      ...(stored.steerDeliveredRunId ? { steerDeliveredRunId: stored.steerDeliveredRunId } : {}),
      ...(stored.endedPause ? { endedPause: stored.endedPause } : {}),
      ...(stored.heldByPause ? { heldByPause: stored.heldByPause } : {}),
      ...(stored.notJoined ? { notJoined: stored.notJoined } : {})
    }
  if (receipt.status === 'rejected')
    return { status: 'rejected', reason: stored.reason ?? 'rejected', sequence, replayed: true }
  return {
    status: 'ignored',
    reason: stored.reason ?? 'ignored',
    ...(stored.runId !== undefined ? { runId: stored.runId } : {}),
    ...(stored.activeRunId !== undefined ? { activeRunId: stored.activeRunId } : {}),
    sequence,
    replayed: true
  }
}
