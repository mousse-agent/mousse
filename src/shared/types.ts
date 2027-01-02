import type { AgentActivityItem } from './agentActivity'
import type { AppletReference } from './applets'
import type { Starter } from './access'
import type { CloneProgress } from './cloneProgress'
import type { ModelOverride } from './providerInstances'
import type { ThreadPullRequestLink } from './pullRequests'
import type { PermissionMode } from './permissionMode'
import type { BotLook } from './bots/personal/look'
import type { ProviderRetryState } from './providerRetry'
import type { ComputerId } from './ref'
export type { PermissionMode } from './permissionMode'
export type { GitPullRequestInfo, GitPullRequestLookup, PullRequestCheckState } from './pullRequests'
/** `extensionPanel`: an open extension side panel; which one is the thread's `activePanelSessionByOwner` entry. */
export type MainView = 'browser' | 'terminal' | 'files' | 'git' | 'pullRequest' | 'sideChats' | 'documents' | 'subagent' | 'extensionPanel'

export type ScheduledJobState = 'scheduled' | 'running' | 'paused' | 'completed' | 'error'

/**
 * When an automation tells the person about a run: the lowest report level that notifies (`run_report`). Failures
 * always notify; a run with no report counts as worth a look. The default is Worth a look. The agent's `[SILENT]`
 * stays internal and reads as quiet. Jobs saved before levels said `news` (now `look`) or `problems` (now `needs_you`).
 */
export type TellMe = 'needs_you' | 'look' | 'fyi' | 'every'
export const TELL_ME_VALUES: readonly TellMe[] = ['needs_you', 'look', 'fyi', 'every']
export const DEFAULT_TELL_ME: TellMe = 'look'

export function isTellMe(value: unknown): value is TellMe {
  return typeof value === 'string' && (TELL_ME_VALUES as readonly string[]).includes(value)
}

/** A Tell me in any form a job or a request may carry: the levels, or the words saved before them. */
export function parseTellMe(value: unknown): TellMe | undefined {
  if (isTellMe(value)) return value
  if (value === 'news') return 'look'
  if (value === 'problems') return 'needs_you'
  return undefined
}

/** A job's Tell me; absent or unknown reads as Worth a look. */
export function tellMeOf(job: { tellMe?: unknown }): TellMe {
  return parseTellMe(job.tellMe) ?? DEFAULT_TELL_ME
}

/** `manual` has no clock: the job runs only when started (Run now, or a later trigger). */
export type ScheduleKind = 'once' | 'interval' | 'cron' | 'manual'

export interface JobSchedule {
  kind: ScheduleKind
  runAt?: string
  minutes?: number
  expr?: string
  /** The clock a cron expression is read on (an IANA name). Absent: this computer's. Set by the daemon only. */
  timeZone?: string
}

export interface ScheduledJobRepeat {
  times?: number
  completed: number
}

/** Where a scheduled run works; a job bound to a thread runs in that thread's own workspace. */
export type ScheduledJobWorkspace = { kind: 'project' } | { kind: 'newWorktree' } | { kind: 'worktree'; path: string }

export interface ScheduledJobRunRecord {
  runAt: string
  /** `queued` while the occurrence waits behind a busy thread; it is updated when its run ends. */
  status: 'ok' | 'error' | 'interrupted' | 'waiting' | 'queued' | 'uncertain'
  output?: string
  error?: string
  silent?: boolean
  threadId?: string
  runId?: string
  queueItemId?: string
  /** The model the run actually used (the run's binding), not the job's field. */
  selection?: ModelOverride
  /** The permission mode the run's binding enforced (its thread's). */
  permissionMode?: PermissionMode
  workspace?: ScheduledJobWorkspace
  occurrenceKey?: string
  missingPlaceholders?: string[]
  /** Set on a `waiting` record: the occurrence hit a provider usage limit that resets at this time. */
  usageLimitUntil?: string
  /** The job was created by an agent (`ScheduledJob.createdBy`); set when the record is saved. */
  agentCreated?: true
  /** The saved agent that ran this occurrence, at the published revision it ran. */
  agent?: ScheduledRunAgent
  /** This run stands for repeats missed while the computer was off: they collapsed into it, and it ran once. */
  missed?: ScheduledMissedRuns
  /** When the occurrence was claimed and when it ended; a thread-event job reads them to know its own run's effects. */
  startedAt?: string
  endedAt?: string
  /** The run did not start: a key the job names is not in the profile's secret store ("Add key <name>"). */
  missingKey?: string
}

/** Repeats of a job that fell while its computer was off or asleep ("Missed while offline"). */
export interface ScheduledMissedRuns {
  /** How many occurrences fell from `since` until the run (at most 1000). */
  count: number
  /** The first of them: the occurrence that was due when the computer stopped running. */
  since: string
}

/** A saved agent (an agent definition) as one run used it. */
export interface ScheduledRunAgent {
  definitionId: string
  name: string
  revision: string
  /** The agent was published again since the run before it that used this agent. */
  changed?: true
}

/**
 * A bot's schedule kept as an automation whose Who is the bot (`ScheduledJob.bot`). Its runs are the bot's run lane:
 * a fresh child thread, a run report in the bot chat, and the bot's grant as its May. `scheduleId` is the id the bot
 * and its chat know the schedule by (`bot_schedule_list`), kept across the move from `bots.db`.
 */
export interface ScheduledJobBot {
  /** A fixed reminder line, posted without a model run. */
  say?: string
  /** The owner's message or tapped answer started the turn that added this timer. */
  ownerAsked?: boolean
  /** What it does was last written by the owner, or by a turn nothing from outside had reached (`BotEngine.ownerBegan`). */
  ownerBegan?: true
  botId: string
  scheduleId: string
  /** Who added it: the owner (the Automations page, `bots.schedules.add`) or the bot itself (`bot_schedule_add`). */
  createdBy: 'owner' | 'bot'
  /** A model the owner picked by hand for this automation's runs (#673), by name; absent: the bot's Work rows. */
  model?: string
  /**
   * That model on the entry it was picked on, with what the entry was signed in with (#673, a bot's `BotModelPick`): its
   * runs run there or not at all. Absent on one saved by name only, which is matched by name as before.
   */
  pick?: { instanceId: string; model: string; effort?: string; credential?: 'subscription' | 'api_key' | 'ambient'; account?: string }
}

/**
 * A schedule of one Group channel (`ChannelSchedules`): each run posts its owner's own message there, which asks a bot.
 * What it says, and the channel, bot and member it is for, are in `sealed`, which only the OS vault opens.
 */
export interface ScheduledJobChannel {
  groupId: string
  /** Whose Groups it belongs to. Another account's sign-in never runs it. */
  account: string
  sealed: string
}

/** The saved agent a job's runs use (`ScheduledJob.agent`): its latest published revision at each run. */
export interface ScheduledJobAgent {
  definitionId: string
}

/**
 * Durable ownership of a running scheduled job claim.
 * Prevents two scheduler instances from completing the same run and fences stale finishers.
 */
export interface ScheduledJobRunClaim {
  pid: number
  processInstanceId: string
  token: string
  claimedAt: string
  heartbeatAt: string
  /** Durable slash-workflow occurrence; restart resumes this exact receipt. */
  workflowInvocationId?: string
  /** This claim is observing a workflow that previously reached a wait state. */
  resumedWaiting?: boolean
  /** The occurrence this claim runs: `nextRunAt` for a timed claim. Names the deterministic send receipt. */
  occurrenceKey: string
  /** Recorded as each becomes known, so a restart can find the run this claim admitted. */
  threadId?: string
  runId?: string
  queueItemId?: string
  /** The run ended before the claim was finalized (a fast drain); finalizing the claim applies it at once. */
  settledResult?: ScheduledOccurrenceResult
  /** Set when a webhook delivery started this claim (`occurrenceKey` is `webhook:<id>`). */
  webhookOccurrenceId?: string
  /** The claim runs late, for the repeats missed while the computer was off; its run record says so. */
  missed?: ScheduledMissedRuns
}

/**
 * A job's webhook trigger. The signing secret lives in the profile secret store under `secretRef`
 * and is shown once, when the trigger is enabled or rotated; it is never part of a job.
 */
export interface ScheduledJobWebhookTrigger {
  scheme: 'mousse'
  secretRef: string
  createdAt: string
  rotatedAt?: string
}

/** What on a pull request wakes a thread-event automation: the watch's own change kinds. */
export type ThreadEventKind = 'checks_failed' | 'checks_passed' | 'review' | 'comment'
export const THREAD_EVENT_KINDS: readonly ThreadEventKind[] = ['checks_failed', 'checks_passed', 'review', 'comment']

export function isThreadEventKind(value: unknown): value is ThreadEventKind {
  return typeof value === 'string' && (THREAD_EVENT_KINDS as readonly string[]).includes(value)
}

/**
 * A job that wakes on its pull request's activity (`PullRequestWatchService` reads it on the thread the PR is linked to).
 * The job runs on demand otherwise; its runs go to its own thread (`ScheduledJob.threadId`, the PR's thread by default).
 */
export interface ScheduledThreadEventTrigger {
  /** The thread the pull request is linked to. */
  threadId: string
  number: number
  events: ThreadEventKind[]
}

/** Events that arrived and wait for their run: one at a time, held by the rate limit until `dueAt`. */
export interface ScheduledPendingEvent {
  kinds: ThreadEventKind[]
  firstAt: string
  dueAt: string
}

/** What became of one pull request event, for "(why?)": it ran, was held by the rate limit, or was ignored. */
export interface ScheduledEventLogEntry {
  at: string
  kinds: ThreadEventKind[]
  outcome: 'started' | 'held' | 'own' | 'paused'
  /** With `held`: when the run may start. With `own`: what the run did that caused it. */
  until?: string
  reason?: string
}

/** A verified delivery waiting for the scheduler to start it; its payload is stored under the job's trigger folder. */
export interface ScheduledJobPendingTrigger {
  occurrenceId: string
  receivedAt: string
}

/**
 * How a webhook request ended. The first six name the life of an accepted delivery; the rest are requests
 * that were answered without starting anything. `failed`: the run ended in an error or was interrupted;
 * `dispatch_failed`: the occurrence never got a run.
 */
export type ScheduledWebhookDeliveryOutcome =
  | 'accepted'
  | 'queued'
  | 'completed'
  | 'failed'
  | 'dispatch_failed'
  | 'uncertain'
  | 'running'
  | 'pending'
  | 'paused'
  | 'replay'
  | 'rejected_signature'
  | 'rate_limited'
  | 'too_large'

export interface ScheduledWebhookDelivery {
  occurrenceId?: string
  receivedAt: string
  outcome: ScheduledWebhookDeliveryOutcome
  error?: string
  missingPlaceholders?: string[]
  bodyBytes: number
  /** Resend: the person started the job again with the payload this earlier delivery stored. */
  resentFrom?: string
}

/** How an occurrence ended; `uncertain` keeps the engine's "effects may have occurred" text in `error`. */
export interface ScheduledOccurrenceResult {
  /**
   * `waiting`: the turn hit a provider usage limit. It is not an error and does not spend a repeat; the job's
   * next run is `retryAt` (the reset), not a slot inside the window.
   */
  status: 'ok' | 'error' | 'interrupted' | 'uncertain' | 'waiting'
  /** With `waiting`: when the limit resets. */
  retryAt?: string
  text?: string
  error?: string
  silent?: boolean
}

/**
 * An occurrence that was admitted to the Run Engine and is not terminal yet. It holds the job's
 * single outstanding occurrence: later ticks skip the job until the run ends.
 */
export interface ScheduledJobPendingOccurrence {
  occurrenceKey: string
  threadId: string
  runId: string
  queueItemId?: string
  state: 'admitted' | 'queued' | 'running'
}

export interface ScheduledJob {
  id: string
  name: string
  prompt: string
  schedule: JobSchedule
  enabled: boolean
  state: ScheduledJobState
  nextRunAt: string | null
  lastRunAt?: string
  lastStatus?: 'ok' | 'error' | 'interrupted' | 'waiting' | 'uncertain'
  lastError?: string
  pausedAt?: string
  pausedReason?: string
  /** A pause with an end: the scheduler resumes the job at this time. Absent: paused until resumed. */
  resumeAt?: string
  /** The thread its runs go to, as chosen; absent: the automation makes its own (`opensThreads`). */
  threadId?: string
  projectId?: string
  /** Each run gets a new thread, instead of them all going to one the automation keeps. */
  newThreadEachRun?: boolean
  /** The thread it made and keeps (`opensThreads`); set by the daemon with the run that made it. */
  ownThreadId?: string
  /** The lowest run level the person hears about (absent reads as Worth a look; `tellMeOf`). */
  tellMe?: TellMe
  /**
   * Set while a due occurrence waits for its bound thread's running turn to end: it keeps its place and its repeat,
   * and starts once the thread is free. Cleared when the occurrence starts.
   */
  waitingBehind?: { threadId: string; since: string }
  /** Provider instance and model every run uses; absent = the thread's model (bound) or the profile default. */
  selection?: ModelOverride
  /** A saved agent does the work instead of a model: each run takes its latest published revision. */
  agent?: ScheduledJobAgent
  /** A bot does the work, in its own run lane and under its own grant; set by the daemon only. */
  bot?: ScheduledJobBot
  /** It posts in a Group's channel; set by the daemon only. Such a job is never listed with the others (`ScheduledJobService.channels`). */
  channel?: ScheduledJobChannel
  /** A bot's or a channel's occurrence that did not start, and why (the bot was paused, or its last run still waited). Cleared when one starts. */
  botSkip?: { at: string; reason: string }
  /** A channel's occurrence of `lastRunAt` was posted, and the bot it asks may not have heard it. */
  lastUnsure?: true
  workspace?: ScheduledJobWorkspace
  /** The mode of the threads it opens. Absent on a job that runs in a thread (its mode is the thread's) or is a bot's (`opensThreads`). */
  permissionMode?: PermissionMode
  /** Daemon-only: who made it, or edited or resumed it last. Its runs are theirs. */
  starter: Starter
  /**
   * The thread and run of the agent that created the job; absent for jobs people create. `requestId` is the
   * creating call's key, so a retried call finds the job it already made. `node`: an agent on another of the user's
   * computers made it (that computer's node); `threadId` is then its thread there, qualified with that node.
   */
  createdBy?: { threadId: string; runId?: string; requestId?: string; node?: string }
  /** An agent access cap older versions stored on agent-made jobs (SPEC §15.1). Ignored and no longer written. */
  accessCap?: import('./settings').AgentAccessLevel
  /** When the job ends: set on jobs agents create (7 days); only a person extends it. Absent: no end. */
  expiresAt?: string
  /** Saved keys its runs need, by name (the values stay in the profile's secret store). */
  keys?: string[]
  repeat?: ScheduledJobRepeat
  runHistory?: ScheduledJobRunRecord[]
  /** Present while state === 'running'; cleared on terminal transition. */
  runClaim?: ScheduledJobRunClaim
  /** Present while an admitted occurrence has not reached a terminal run. */
  pendingOccurrence?: ScheduledJobPendingOccurrence
  /** The current occurrence's run is working, or waits for the person's answer; derived when listed, never stored. */
  liveStatus?: 'running' | 'needs_answer'
  /** The thread the current occurrence runs on, with `liveStatus`; derived when listed, never stored. */
  liveThreadId?: string
  /** A signed request starts this job (`webhook`), or its pull request's activity does (`threadEvent`). */
  trigger?: { webhook?: ScheduledJobWebhookTrigger; threadEvent?: ScheduledThreadEventTrigger }
  /** A verified delivery that the next tick starts (one at a time). */
  pendingTrigger?: ScheduledJobPendingTrigger
  /** Who pressed Run now or Resend for an occurrence that waits or runs: it is theirs, not whose job it is, also once the job is edited. */
  pressedBy?: Array<{ occurrenceKey: string; starter: Starter }>
  /** Pull request events waiting for their run (a thread-event job). */
  pendingEvent?: ScheduledPendingEvent
  /** When a pull request event last started a run: the rate limit counts from it. */
  lastEventRunAt?: string
  /** The newest pull request events and what became of each (at most 10). */
  eventLog?: ScheduledEventLogEntry[]
  /**
   * A draft an agent in a chat or a bot wrote: stored, never enabled, never run. Turn on makes it an
   * ordinary automation the person created; Discard deletes it. Set and cleared by the daemon only.
   */
  draft?: AutomationDraftState
  /** `mousse-cli automation run <cliName>` starts it (a CLI trigger: a manual job with a stable name). */
  cliName?: string
  createdAt: string
  updatedAt: string
}

/** What a draft carries besides the job it will become. */
export interface AutomationDraftState {
  draft: true
  /** The draft's id: the id of the job it is stored as, and keeps after Turn on. */
  draftId: string
  /** A bot wrote it (Built by a bot). */
  botId?: string
  /** An agent wrote it in this ordinary chat (`automation_draft_save` there); the chat shows its card. */
  originThreadId?: string
  /** Who does it, as the person picked: a bot; absent: the default agent. */
  who?: { kind: 'bot'; botId: string }
  /** What still keeps Turn on off, in words for the agent that wrote it and the person. */
  problems: string[]
  /** The bot's open question, answered inline under the card. */
  ask?: { question: string; options: string[]; at: string }
  /**
   * A signed request starts it (an `http` trigger). Its URL and secret are set up by the person (`scheduled.webhook.enable`),
   * which a draft may have before Turn on; until then it shows as On request and cannot be turned on.
   */
  request?: true
}

/** Profile settings of the scheduler that people choose on the Scheduled page. */
export interface ScheduledSettings {
  /** The fewest minutes between runs of a job an agent creates or changes (1 to 1440; 1 unless changed). */
  agentJobMinIntervalMinutes: number
}

/** A change to the scheduler's settings: only the named ones change. */
export type ScheduledSettingsUpdate = Partial<ScheduledSettings>

export interface SchedulerStatus {
  running: boolean
  lastHeartbeatAt: string | null
  lastSuccessAt: string | null
  lastTickError: string | null
  /** The first of `activeJobIds`. */
  activeJobId: string | null
  activeJobIds: string[]
  jobCount: number
  dueCount: number
}

export interface CreateScheduledJobInput {
  name: string
  prompt: string
  schedule: JobSchedule
  threadId?: string
  projectId?: string
  newThreadEachRun?: boolean
  selection?: ModelOverride
  agent?: ScheduledJobAgent
  workspace?: ScheduledJobWorkspace
  permissionMode?: PermissionMode
  tellMe?: TellMe
  createdBy?: ScheduledJob['createdBy']
  accessCap?: import('./settings').AgentAccessLevel
  /** Daemon-only, like `accessCap`: the protocol refuses it. */
  expiresAt?: string
  /** Daemon-only: a bot's schedule (`bots.schedules.add`, `bot_schedule_add`). The protocol refuses it. */
  bot?: ScheduledJobBot
  /** Daemon-only: a Group channel's schedule (`groups.schedules.save`). The protocol refuses it. */
  channel?: ScheduledJobChannel
  repeat?: { times?: number }
  /** It wakes on this pull request's activity; the protocol sends the thread and events, the daemon adds the number. */
  threadEvent?: ScheduledThreadEventTrigger
  /** Saved keys its runs need, by name. */
  keys?: string[]
  /** Daemon-only: a draft (`automation_draft_save`). The protocol refuses it. */
  draft?: AutomationDraftState
  /** Daemon-only: the CLI name of a CLI trigger. */
  cliName?: string
}

/** The edits the Scheduled page sends; `null` clears a field so the job goes back to its default. */
export interface ScheduledJobPatch {
  name?: string
  prompt?: string
  schedule?: JobSchedule
  threadId?: string | null
  projectId?: string | null
  newThreadEachRun?: boolean
  selection?: ModelOverride | null
  /** `null` clears it: a model (the selection, else the default agent) does the work again. */
  agent?: ScheduledJobAgent | null
  permissionMode?: PermissionMode
  workspace?: ScheduledJobWorkspace | null
  tellMe?: TellMe
  /** A thread-event job: what on its pull request wakes it. */
  threadEvent?: { events: ThreadEventKind[] }
  /** Saved keys its runs need, by name; `null` names none. */
  keys?: string[] | null
}

/**
 * What enabling or rotating a webhook answers. `secret` is in this answer and no other: the page shows it once
 * and drops it. Enabling a webhook that already exists issues no secret.
 */
export interface ScheduledWebhookGrant {
  job: ScheduledJob
  secret?: string
  url: string
  listening?: boolean
  error?: string
  warning?: string
}

export interface ScheduledWebhookDeliveryLog {
  deliveries: ScheduledWebhookDelivery[]
  url: string
}

export interface ThreadSearchResult {
  threadId: string
  threadName: string
  projectId?: string
  projectName?: string
  matchType: 'thread' | 'project' | 'message'
  snippet?: string
  messageId?: string
  /** On a result from a personal bot's chat: the bot's id on the computer that runs it. */
  botId?: string
  /** On a result from another of the user's computers: the computer that runs the thread. */
  node?: string
  /** The thread is archived. */
  archived?: true
}

/** A computer that a search did not cover, and why. */
export interface ThreadSearchSkipped {
  node: string
  name: string
  reason: 'offline' | 'slow' | 'unavailable' | 'refused' | 'replaced'
}

/** What a search finds: the matches of this computer and of the others that answered, and who did not. */
export interface ThreadSearchResponse {
  results: ThreadSearchResult[]
  /** Computers that were not searched; absent when every computer answered. */
  skipped?: ThreadSearchSkipped[]
}

export const SILENT_MARKER = '[SILENT]'

export type BuiltInChatMode = string

export interface SkillChatMode {
  type: 'skill'
  skillId: string
}

export type ChatMode = BuiltInChatMode | SkillChatMode

export const DEFAULT_CHAT_MODE: BuiltInChatMode = 'agent'

/** Image payload for multimodal chat (base64 without data: prefix). */
export interface ChatImageAttachment {
  name: string
  mimeType: string
  data: string
}

export interface OrchestratorSendRequest {
  /** Ask for a reply suitable for reading aloud on the turn this message starts. */
  spoken?: true
  content: string
  /**
   * SPEC §16.4: the run a restart cut off that this message continues. The send's `clientRequestId` is
   * `continue:<runId>`, so a second click replays the first.
   */
  continuationOfRunId?: string
  /** Required with `continuationOfRunId` when that run is `uncertain`: the person saw the tools that may have run. */
  acknowledgeUncertain?: boolean
  mode?: ChatMode
  images?: ChatImageAttachment[]
  /**
   * Files sent with a message to a thread on another computer, their bytes as base64 (`bridge/threadFiles.ts`): that
   * computer keeps them with the thread and names them in the message by its own paths. A thread here gets its files as
   * paths in `content` instead, so this is dropped for one.
   */
  files?: Array<{ name: string; data: string }>
  /** Caller-owned logical send identity, retained after an uncertain response. */
  requestId?: string
  /** MMS-only receipt reference. Public ingress never accepts this field. */
  workflowInvocationId?: string
  /**
   * The conversation branch the message must land on (an edited prompt's). The turn checks it when it starts, under
   * the thread's lease; a thread on another branch by then refuses the message (`conversation_branch_changed`).
   */
  conversationBranchId?: string
  /**
   * What the sender showed for the thread: the turn runs only on these (its mode among them), and the
   * daemon refuses the send (`thread_settings_changed`, with the current values) when the thread runs anything else.
   */
  expect?: SendExpectation
  /**
   * `ack`: the send answers once its run and turn.start are committed (SPEC §12.7), not when the turn ends; the turn's
   * outcome comes through turn and run events. Absent: the send answers with the turn's result, as it always has.
   */
  await?: 'ack'
  /**
   * Steer: the message is meant for the turn that runs or is being set up, not for after it. When the thread is busy
   * the service queues it as a steer bound to that turn's run (`QueuedMessage.steerRunId`), which the turn takes once it
   * runs. Decided with the send's admission, so it holds whatever the
   * window shows by the time the send answers. This computer's threads only.
   */
  steer?: boolean
  /** Run visible at the click, when known. A later run must not take this Steer. */
  steerRunId?: string
}

/** The model, permission mode and (when known) settings revision a send is bound to (`OrchestratorSendRequest.expect`). */
export interface SendExpectation {
  model?: { instanceId?: string; llmProvider: string; model: string; effort?: string }
  permissionMode: PermissionMode
  settingsRevision?: number
}

export type OrchestratorSendInput = string | OrchestratorSendRequest

/** Why a thread's message could not start (`Thread.setupFailure`). */
export interface ThreadSetupFailure {
  /** One plain line, as the person reads it. */
  reason: string
  /** What Git or the system said, for the tooltip. */
  detail?: string
  at: string
  /** The run that failed. */
  runId?: string
  /** The message can be sent again with Retry: Mousse kept it. */
  retryable: boolean
  /** A later message got past the setup: the queue no longer waits for Retry. */
  passed?: true
}

export interface OrchestratorContextUsageRequest {
  draftInput?: string
  mode?: ChatMode
  /** The thread the window shows; without it, the window's active thread. */
  threadId?: string
}

export type OrchestratorContextUsageInput = string | OrchestratorContextUsageRequest

export interface UserQuestionOption {
  id: string
  label: string
  /** An approval request's option: the decision it means, whatever id the provider gave it. */
  decision?: 'allow' | 'reject'
  scope?: 'once' | 'always'
}

export interface UserQuestion {
  id: string
  prompt: string
  options: UserQuestionOption[]
  allowMultiple?: boolean
  /**
   * The question asks for a step in the thread's browser (`browser_request_human`): its card opens the tab, and its one
   * option says the step is done. Only a person answers it, and it ends with the tab.
   */
  browser?: { tabId: string }
  /**
   * A step of a workflow waits for the person: `allow` for a step, or a tool call of its agent, that may not run yet (its
   * two options allow and refuse, in that order), `ask` for a step that asks. The run keeps the request; only a person
   * answers it, and dismissing it refuses the step or the call, or stops the run.
   */
  workflow?: 'allow' | 'ask'
}

/**
 * What a saved approval request adds to its card: why the provider asks, whether answering still
 * reaches a waiting provider (`live`) or continues the thread after a restart (`continue`), and how
 * far through the requests one dead run left the user is.
 */
export interface PendingApprovalInfo {
  reason?: string
  answerPath: 'live' | 'continue'
  /** The run the request belonged to was cut off while a tool may have run: `uncertainTools`. */
  uncertain?: boolean
  uncertainTools?: string[]
  /** `continue` requests of one run: how many are answered of how many the run left. */
  answered?: number
  total?: number
}

/** One "Always for this thread" rule, as a client lists it (SPEC §17.8): the exact request it answers, and whether it applies now. */
export interface ApprovalRuleInfo {
  /** Names the rule when it is revoked. */
  id: string
  permissionKey: string
  action: 'command' | 'edit' | 'tool'
  /** A bounded preview of what was allowed, without credentials. */
  summary: string
  /** The permission mode the user was asked under; the rule is ignored while the thread's mode is stricter. */
  grantedUnder: PermissionMode
  /** False while the thread's mode is stricter than the one the rule was granted under. */
  active: boolean
  createdAt: string
}

/**
 * One saved approval request of a thread as the transcript shows it (`threads.approvalRequests`): what was
 * asked, when, and the answer it got. The prompt is the saved preview, with credentials removed.
 */
export interface ThreadApprovalRequest {
  requestId: string
  runId?: string
  action: 'command' | 'edit' | 'tool'
  prompt: string
  status: 'pending' | 'answered' | 'cancelled'
  decision?: 'allow' | 'reject'
  scope?: 'once' | 'always'
  answeredBy?: { kind: 'user'; via?: string } | { kind: 'agent' }
  cancelReason?: string
  createdAt: string
  settledAt?: string
}

export interface PendingUserQuestions {
  requestId: string
  questions: UserQuestion[]
  /** Thread that owns this blocking plan-tool request. */
  threadId?: string
  /** Present on a provider's, the Pi agent's or a Mousse tool's saved approval request. */
  approval?: PendingApprovalInfo
  /**
   * Set when the request is for a native helper's action (`Thread.native`): it is the hosting thread's own request and
   * is shown on the mirror thread whose `native.agentId` this is, under that thread, as well.
   */
  helper?: { agentId: string }
  /**
   * `false`: the agent asked without waiting (`question_ask` with `wait: false`) and keeps working. The question stays
   * open until it is answered, dismissed or withdrawn; a new message does not close it.
   */
  wait?: false
  /** When it was asked, on a request the agent waits on: the wait is no part of the time it worked. */
  askedAt?: string
  /**
   * Set when the personal bot that started the thread answers this request (whoever started the turn): the
   * owner is not pinged for it and it is not in Needs me. The card still shows, and the owner may answer first.
   */
  supervised?: true
}

export type UserQuestionAnswers = Record<string, string | string[]>

/** Images sent with an answer, by the id of the question each one answers. */
export type UserQuestionAttachments = Record<string, ChatImageAttachment[]>

/**
 * One answered question as the transcript keeps it: the prompt, the labels of the options chosen, any text typed
 * instead, and the images sent with it (indexes into the answer message's `images`).
 */
export interface AnsweredQuestion {
  prompt: string
  chosen: string[]
  reply?: string
  images?: number[]
}

/**
 * The daemon's answer to `orchestrator.answerQuestions`. A saved approval request that someone else
 * answered first (or that was closed meanwhile) comes back with who decided what, so a client can say so.
 */
export interface QuestionAnswerOutcome {
  ok: boolean
  /**
   * Why it was not taken. From the computer that asked: `already_answered`, `cancelled`, or `expired` (it no longer
   * waits there: answered elsewhere or gone, a bare refusal). From this app's own sending (`questionAnswerSender`):
   * `not_sent` (the computer could not be reached in time; still being sent, `retrying`) or `failed` (refused, `message`).
   */
  reason?: 'already_answered' | 'cancelled' | 'expired' | 'not_sent' | 'failed'
  /** `not_sent` and `failed`: what went wrong, in words. */
  message?: string
  /** `not_sent`: this app keeps sending it quietly, once, until it is taken or no longer waits. */
  retrying?: boolean
  decision?: 'allow' | 'reject'
  answeredBy?: { kind: 'user'; via?: string } | { kind: 'agent'; threadId: string; runId: string; toolCallId?: string }
  cancelReason?: string
}

export interface DocumentTab {
  id: string
  title: string
  markdown: string
  /** The thread whose panel holds the tab. */
  ownerThreadId?: string | null
  /** Set when the tab shows an applet rather than Markdown; its thread may be one shown beside the panel's own. */
  applet?: { threadId: string; profileId: string | null; reference: AppletReference }
  /**
   * Set when the tab shows, read-only, the uncommitted change of a file a thread's agent wrote outside what the
   * Changes tab lists: `path` is absolute, compared with the last commit of its own repository.
   */
  turnFile?: { threadId: string; profileId: string | null; path: string }
}

export type CliType = 'mousse' | 'claude-code' | 'codex' | 'opencode' | 'cursor-agents-cli'

export type AgentStatus =
  | 'starting'
  | 'running'
  | 'ready'
  | 'merging'
  | 'conflict'
  | 'completed'
  | 'failed'
  /** User/orchestrator stopped the agent without merging. Worktree/branch retained. */
  | 'cancelled'
  /** Session/process was lost (e.g. app restart) while the agent was still active. */
  | 'interrupted'

export type AgentExecutionMode = 'interactive' | 'headless' | 'gui'

export type TaskStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'failed'
  /** Linked agent was stopped without merge. */
  | 'cancelled'
  /** Linked agent session was lost before a clean completion. */
  | 'interrupted'

/** All known agent statuses. Used for load-time normalization. */
export const AGENT_STATUSES: readonly AgentStatus[] = [
  'starting',
  'running',
  'ready',
  'merging',
  'conflict',
  'completed',
  'failed',
  'cancelled',
  'interrupted'
] as const

/** All known task statuses. Used for load-time normalization. */
export const TASK_STATUSES: readonly TaskStatus[] = [
  'pending',
  'in_progress',
  'completed',
  'failed',
  'cancelled',
  'interrupted'
] as const

const AGENT_STATUS_SET = new Set<string>(AGENT_STATUSES)
const TASK_STATUS_SET = new Set<string>(TASK_STATUSES)

/**
 * Normalize a persisted agent status. Known values (including legacy completed/failed/running)
 * pass through unchanged. Unknown values become 'failed' so stale records never look active.
 */
export function normalizeAgentStatus(status: unknown): AgentStatus {
  if (typeof status === 'string' && AGENT_STATUS_SET.has(status)) {
    return status as AgentStatus
  }
  return 'failed'
}

/**
 * Normalize a persisted task status. Known values pass through; unknown values become 'failed'.
 */
export function normalizeTaskStatus(status: unknown): TaskStatus {
  if (typeof status === 'string' && TASK_STATUS_SET.has(status)) {
    return status as TaskStatus
  }
  return 'failed'
}

/** Agent has finished (successfully or not) and is no longer an active worker. */
export function isTerminalAgentStatus(status: AgentStatus): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'interrupted'
  )
}

/** Agent is still in the active lifecycle (including ready-for-merge / conflict). */
export function isActiveAgentStatus(status: AgentStatus): boolean {
  return !isTerminalAgentStatus(status)
}

/** Task is no longer in progress. */
export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'interrupted'
  )
}

/**
 * Statuses that mean a delegation-batch member has settled and the parent may wake.
 * ready = success awaiting merge; failed/cancelled/interrupted = will not contribute a merge.
 */
export function isDelegationSettledStatus(status: AgentStatus): boolean {
  return (
    status === 'ready' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'interrupted'
  )
}

export interface Agent {
  episodeId?: string
  workspacePolicy?: import('./agentEpisodes').AgentWorkspacePolicy
  id: string
  cliType: CliType
  worktreePath: string
  branch: string
  repositoryRoot?: string
  /** Worker-declared edit surface captured before sparse allocation. */
  declaredFiles?: string[]
  /** Files materialized after dependency/dependent blast-radius expansion. */
  includedFiles?: string[]
  executionMode: AgentExecutionMode
  ptyId?: string
  processId?: string
  exitCode?: number | null
  exitSignal?: string | null
  exitedAt?: string
  /** When this agent last left starting or running. Cleared if work resumes. */
  idleAt?: string
  status: AgentStatus
  /** More precise startup stage while status is `starting`. */
  startupPhase?: 'discovery' | 'worktree' | 'launching'
  task: string
  /** Commit and paths validated when the worker declared itself ready. */
  readyCommit?: string
  readyDiffFiles?: string[]
  createdAt: string
}

export interface Task {
  id: string
  agentId?: string
  description: string
  status: TaskStatus
  /** Agent-reported completion percentage, clamped to 0..100. */
  progress?: number
  /** Latest short progress or failure message reported by the agent. */
  progressMessage?: string
  /** Final implementation summary reported by the agent. */
  summary?: string
  createdAt: string
}

/** Full transcript delivery; restoration snapshots replace retired presentation rows. */
export interface ThreadMessagesSnapshot {
  threadId: string
  messages: ChatMessage[]
  replace?: boolean
  /** The rows a turn changed, to merge into what the window holds; not the whole transcript. */
  partial?: boolean
  /** With `replace`: a long thread was sent as its newest part; the rest loads from `before`. */
  earlier?: { before: string; count: number }
}

/** A model as a message records it: the provider, the model as listed, its level and its name. */
export interface MessageModelSelection {
  /** The instance that served this turn, when recorded. */
  instanceId?: string
  provider: string
  model: string
  effort?: string
  name?: string
}

/**
 * Why a turn was cut off before it finished. `user`: a person's Stop; `agent`: an agent in another thread stopped it;
 * `daemon_restart`: Mousse shut down or restarted; `crash`: Mousse quit without shutting down. `tools`: what an
 * `uncertain` run may have run without a recorded result.
 */
export interface TurnEnd {
  /** `launcher`: the Stop of the thread that launched this one reached it; nobody stopped this thread itself. */
  /** `daemon_restart`: a restart someone asked for (or one whose cause is unknown); `crash`: Mousse went down unexpectedly. */
  cause: 'user' | 'agent' | 'launcher' | 'daemon_restart' | 'crash'
  /**
   * With `crash`: what brought Mousse down, when known (`disk_full`: the disk was full). A separate field, so a viewer
   * that predates it still reads the cut-off as a crash.
   */
  reason?: 'disk_full'
  tools?: string[]
}

/** The transcript line of a turn a person's or an agent's Stop cut off. Lines older than `turnEnd` are read by it. */
export const TURN_STOPPED_TEXT = 'Turn stopped.'
/** The transcript line of a turn a restart cut off: a clean shutdown writes it as the turn ends, boot after a crash. */
export const RESTART_INTERRUPTED_TEXT = 'Turn interrupted by a Mousse restart.'

export interface ChatMessage {
  /** Durable completed-response applets; generated code never executes in the shell. */
  presentationParts?: import('./applets').AppletPresentationPart[]
  /** Files the turn's model handed the person (`files_attach`), on the turn's last reply (docs/plans/handed-files.md). */
  handedFiles?: import('./handedFiles').HandedFile[]
  /** The picture files the reply shows by their path, each kept with the thread as it was then (`threadFiles/shownPictures.ts`). */
  shownPictures?: import('./handedFiles').ShownPicture[]
  id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  timestamp: string
  /** Durable turn/action lineage. */
  turnId?: string
  /**
   * On the line Mousse writes when a Stop, a restart or a crash cut a turn off: why it ended. The transcript marks
   * that turn "Stopped" or "Interrupted". A steer's cut, a pause, a failure and a bot's wall write none.
   */
  turnEnd?: TurnEnd
  /**
   * A message whose turn a restart cut off before it started, added when the thread had moved on (SPEC §12.5). No
   * model ever had it: a handoff leaves it out, and a fork keeps it marked.
   */
  notSent?: boolean
  actionId?: string
  conversationBranchId?: string
  /** Inline images for user messages (shown as previews; also sent to vision models). */
  images?: ChatImageAttachment[]
  /**
   * Provenance for a user message accepted from a durable queue claim.
   * Used on startup recovery so an accepted claim is never re-executed as a duplicate turn.
   */
  queueItemId?: string
  error?: import('./errors').AppErrorShape
  workflowRun?: import('./workflowChat').WorkflowChatRun
  workflowInvocationId?: string
  /**
   * Set on a message that delivered subagent results to this thread (a wake turn, a steer, a queued
   * steer): the tasks it reports, so the app never parses the text.
   */
  subagentNotice?: import('./subagents').SubagentNoticeItem[]
  /**
   * Set on the message that opens a turn the provider started itself because background tasks finished
   * (a continuation run): the tasks it reports, so the app shows them as a notice instead of a message the user wrote.
   */
  backgroundNotice?: import('./subagents').BackgroundTaskNoticeItem[]
  /**
   * Set on the message that opens a turn Mousse started to tell this thread's agent about work it asked to hear about
   * (`notify` on `thread_send` or `thread_create`): what settled where. The app shows it as a notice, never as a message
   * the user wrote or an agent's.
   */
  settleNotice?: import('./settleNotice').SettleNoticeItem[]
  /** Set on a user message a scheduled job sent, so the thread shows it as the automation's instead of passing it off as typed. */
  scheduled?: { jobId: string; jobName?: string }
  /**
   * Set on a user message that was said in voice chat, here or on another device. Dictated text is sent as typed and
   * never carries it.
   */
  spoken?: true
  /** When a `spoken` message that waited in the queue was said; `timestamp` is when the agent got it. */
  saidAt?: string
  /** Set on a user message another thread's agent sent (`thread_send`), so the thread can say whose it is. */
  origin?: AgentOrigin
  /**
   * Set on the message that records the answers to the agent's questions: each question with the
   * options chosen and any reply typed instead. The transcript shows it as one step of the agent's
   * turn, not as a message from the user; the text (`Q:`/`A:`) stays for older apps.
   */
  questionAnswers?: AnsweredQuestion[]
  /** With `questionAnswers`: when the agent asked, if it waited. From then to `timestamp` it did not work. */
  askedAt?: string
  /**
   * Set by earlier versions on a scheduled job's result appended to its thread when it ran on another thread (a
   * workflow's): that thread and run, which the transcript links to.
   */
  scheduledRun?: { jobId: string; threadId: string; runId?: string }
  /**
   * Set on the note Mousse writes on a thread whose agent started another thread (`thread_create`): that thread, and
   * what was chosen for it (model, mode, where it runs). The note is kept in the thread's record and read by agents
   * (`thread_read`); the chat does not show it, as the agent's reply names the thread.
   */
  launchedThread?: { threadId: string; summary?: string }
  /**
   * Set on the row Mousse writes when the person shared secrets with `/secform`: the form, and the names it kept them
   * under. The chat shows it as a chip with the form's state now (`secrets.shares.list`) and Revoke; never a value.
   */
  secretShare?: { shareId: string; names: string[] }
  /**
   * What the chat shows for a line of Mousse's own whose `content` is written for the agent, such as what changed on a
   * watched pull request. Without it such a line is not shown.
   */
  noticeLine?: string
  /**
   * Set on the row Mousse writes when a bot relayed its owner's answer to a question of this thread
   * (docs/plans/owner-answer-relay.md): the owner's words live here, never in `content`, so Forget blanks them and
   * handoffs and search never carry them.
   */
  ownerRelay?: import('./ownerRelay').OwnerRelayRow
  /**
   * A user message added to a turn that was already running (a steer), so it does not start a turn.
   * Older transcripts do not carry it.
   */
  steered?: boolean
  /** Durable model-context input that is intentionally omitted from the user-facing transcript. */
  hidden?: boolean
  /** Original presentation visibility while a conversation-undo is active. */
  hiddenBeforeUndo?: boolean
  /**
   * Chat mode active when this user turn was sent. Stored on visible user
   * messages (and silent mode-change notices) so a mid-chat mode switch can
   * be detected on later turns — including after a restart — without schema
   * migration. Legacy messages omit this and are treated as `agent`.
   */
  mode?: ChatMode
  kind?:
    | 'message'
    /** Legacy: how older threads stored a Plan-mode reply. Its content is the reply's text and shows as a plain reply. */
    | 'plan_card'
    | 'thinking'
    | 'tool_call'
    | 'mcp_tool_call'
    | 'mcp_tool_result'
    | 'skill_loaded'
    | 'build_tool_call'
    | 'build_tool_result'
    /** Presentation-only progress note (not part of Pi-native context). */
    | 'progress'
    /** Presentation-only warning (e.g. budget); never injected into Pi-native context. */
    | 'warning'
    /** Presentation-only marker emitted when retained model context is compacted. */
    | 'context_compaction'
    /** Presentation-only divider where `/clear` started the model context again. */
    | 'context_cleared'
    /** Presentation-only model transition; never injected into provider context. */
    | 'context_handoff'
    /**
     * Presentation-only row of a turn's failed provider requests and their retries (`providerRetry`); never injected
     * into provider context. When the retries run out it becomes the turn's error line.
     */
    | 'provider_retry'
  /** A `provider_retry` row's state. */
  providerRetry?: ProviderRetryState
  /** The model and effort actually admitted for this user turn. */
  modelSelection?: MessageModelSelection
  /**
   * Set on a copy of the source thread's conversation that a fork shows above its own (SPEC §16.2): the thread it
   * came from and that message's turn there. Presentation only: the model gets the history through the fork's
   * transfer, and Undo, edit and fork never act on a copy.
   */
  inherited?: { threadId: string; turnId?: string }
  contextHandoff?: {
    from: MessageModelSelection
    to: MessageModelSelection
    /** Run Engine handoff artifact (SPEC §16.1) the turn delivered; absent for a display-only switch. */
    handoffId?: string
    strategy?: 'native_resume' | 'delta' | 'full_summary' | 'fork_delta_summary' | 'legacy_import'
    /** "context rebuilt (N of M items)": N = selected, M = selected + omitted. */
    selectedItems?: number
    omittedItems?: number
    /** Set when the handoff came from a thread transfer (SPEC §16.2), or a subagent's takeaway (issue #3456). */
    transfer?: 'fork' | 'merge_back' | 'takeaway'
  }
  /**
   * A `context_compaction` row: `manual` when a person started it (`/compact`, Compact now), so it can be
   * stopped while it runs; `kept` when it ended with the full history still in place (stopped, timed out,
   * failed, or cut short by a daemon restart).
   */
  compaction?: { manual?: true; kept?: 'stopped' | 'failed' | 'interrupted' }
  thinking?: {
    content: string
    status?: 'processing' | 'complete'
  }
  toolCall?: {
    title: string
    summary: string
    details: string[]
    response?: string
    status?: 'processing' | 'complete'
    /** Structured provider tool identity (e.g. "read", "Bash", "TodoWrite"). */
    toolName?: string
    /** Structured provider tool input (parsed args JSON on start, preserved on complete). */
    input?: Record<string, unknown>
  }
  /**
   * What the agent did, typed. Present on rows saved after typed activity landed; the renderer
   * prefers it to `toolCall`, which stays filled (without large fields) for older readers. Rows
   * without it render from `toolCall` as before.
   */
  activity?: AgentActivityItem
  /** Details captured from the LLM call that produced this assistant response. */
  responseMetadata?: {
    modelName?: string
    totalResponseTimeMs?: number
    tokensUsed?: number
    /** Provider-reported output token rate measured while consuming LLM streams. */
    tokensPerSecond?: number
  }
  /** A stopped stream retained as partial text; it has no response actions or metadata. */
  incomplete?: boolean
  streaming?: boolean
  /**
   * When an assistant reply stopped streaming (it finished, or a Stop cut it off). `timestamp` is when it started, so
   * a turn's saved time runs to this instead. Replies saved before it existed have none and end at their `timestamp`.
   */
  completedAt?: string
}

export function isToolTimelineMessage(message: Pick<ChatMessage, 'kind'>): boolean {
  return (
    message.kind === 'thinking' ||
    message.kind === 'tool_call' ||
    message.kind === 'mcp_tool_call' ||
    message.kind === 'mcp_tool_result' ||
    message.kind === 'skill_loaded' ||
    message.kind === 'build_tool_call' ||
    message.kind === 'build_tool_result'
  )
}

export interface SubagentAssignment {
  cliType: CliType
  task: string
  /** Mousse subagent LLM provider override. Must be supplied with model. */
  provider?: string
  /** Mousse subagent model override. Must be supplied with provider. */
  model?: string
  /** Mousse subagent reasoning effort override (for example: low, medium, high). */
  effort?: string
}

export interface CompleteTaskAction {
  type: 'complete_task'
  /** Explicit targets prevent completion from affecting unrelated active agents. */
  agentIds: string[]
  merge?: boolean
}

export interface MessageAction {
  type: 'message'
  content: string
}

export type OrchestratorAction =
  | CompleteTaskAction
  | MessageAction

export interface OrchestratorResponse {
  /** False when the bridge did not receive a daemon acknowledgement; retain retry identity. */
  requestAcknowledged?: boolean
  error?: import('./errors').AppErrorShape
  message: string
  /** With `error`, on a bot's turn whose work goes on (it reached its runtime's turn cap): the words it said last. */
  partial?: string
  /** On a bot's turn: a steer cut it and the model wrote nothing after it (`TurnResult.steerUnanswered`). */
  steerUnanswered?: boolean
  /** On a bot's turn that ended well: the id of the thread's message holding `message`, its final row. */
  messageId?: string
  actions: OrchestratorAction[]
  /**
   * When true, the send was accepted onto the thread queue instead of starting a turn.
   * `queueItem` identifies the durable pending message.
   */
  queued?: boolean
  queueItem?: QueuedMessage
  /** With `queued`: the thread is paused by a usage limit, and the message waits behind the pause (which stays). */
  heldByPause?: boolean
  /** With `queued`: the send's Steer (`OrchestratorSendRequest.steer`) was applied to the queued message by the service. */
  steerApplied?: boolean
  /** An agent's message that was to join the running reply and waits in the queue instead: why. */
  notJoined?: string
  /**
   * With `queued`, from a computer whose Mousse takes no Steer with a send: the message went without it, and Send now on
   * it was refused, for this reason. It waits in the queue.
   */
  steerRefused?: string
  /** As `steerRefused`, but Send now got no answer: the message may have been sent now, or may still wait in the queue. */
  steerUncertain?: true
  workflowRun?: import('./workflowChat').WorkflowChatRun
  /** Run Engine run created for this send (docs/run-engine/SPEC.md §6). */
  runId?: string
  /** Thread event sequence after the send was recorded. */
  sequence?: number
  /** True when the send repeated an earlier `clientRequestId`; nothing new was started. */
  replayed?: boolean
  /**
   * True for an `await: 'ack'` send: the run and its turn.start are committed and the turn's
   * result arrives through run events (SPEC §12.7).
   */
  accepted?: boolean
}

/**
 * Outcome of a composer steer (`orchestrator:steer`): `true` joined the running turn, `'queued'` waits at the end,
 * `false` means no turn took it, `'uncertain'` means the reply was lost so it may have arrived, and `{ refused: true }`
 * was refused before it ran.
 */
export type OrchestratorSteerResult =
  | boolean
  | 'queued'
  | 'uncertain'
  | { refused: true; code?: string; message: string }

/** Intent of a durable thread message queue entry. */
export type QueuedMessageIntent = 'normal' | 'steer'

/**
 * Lifecycle state of a durable thread message queue entry.
 * `claimed` means an owner has atomically reserved the item for execution without removing it (handed to a provider,
 * or owned by one). `uncertain`: it was handed to a provider and whether the provider read it is unknown (the daemon
 * stopped meanwhile); it is never sent again on its own, only when a person resends it, or dismissed.
 */
export type QueuedMessageState = 'pending' | 'steering' | 'claimed' | 'uncertain' | 'drained' | 'removed'

/**
 * Minimal durable claim metadata for a normal queue item reserved by an execution owner.
 * Sufficient to identify the owner and claim time; not a broad workflow state machine.
 */
/** What a pending message waits for (`QueuedMessage.waitsFor`). */
export type QueuedMessageWait = 'finish' | 'setup' | 'lease'

export interface QueuedMessageClaim {
  ownerPid: number
  ownerToken: string
  /** ISO-8601 claim timestamp. */
  claimedAt: string
  /** Optional owner surface tag (gui | cli | remote | orchestrator | …). */
  source?: string
}

/**
 * Durable queued thread input owned by MMS for a single thread.
 * User messages and hidden internal orchestration wakes share FIFO ordering; steer items
 * inject into the active turn and are not replayed as later turns.
 * Claimed normal items stay at their original order until acknowledged or released.
 */
export interface QueuedMessage {
  /** Kept with the pending send until it can start a turn. */
  spoken?: true
  id: string
  threadId: string
  content: string
  workflowInvocationId?: string
  mode?: ChatMode
  images?: ChatImageAttachment[]
  /** ISO-8601 enqueue timestamp. */
  enqueuedAt: string
  /** Stable FIFO order within the thread (lower first). */
  order: number
  intent: QueuedMessageIntent
  state: QueuedMessageState
  /** Present when state is `claimed`. */
  claim?: QueuedMessageClaim
  /** Optional caller tag (gui | cli | remote | …). */
  source?: string
  /**
   * The id the sender gave the send that queued this message (`OrchestratorSendRequest.requestId`), so the window
   * that sent it can tell it from the copy it shows while the send is on its way.
   */
  clientRequestId?: string
  /**
   * Internal Mousse-generated work (system notices, settle notices, pause/goal continuations): durable and executable,
   * hidden from every user-facing queue surface and rejected by user queue mutations. Notice turns still write their
   * structured notice row when they run; synthetic `resume`/`goal` continuations stay hidden.
   */
  internal?: boolean
  /** Run Engine run this item executes when drained. */
  runId?: string
  /**
   * On a delegated task sent into a running turn (Send now), which has no run of its own any more: the run it was
   * delegated with. Only says who it is from.
   */
  taskRunId?: string
  /** The paused run a resume item continues (`resume:<runId>`); its drain sends the continue turn for it. */
  continuationOfRunId?: string
  /**
   * An agent's message that goes ahead of what people queued or steered (SPEC §15.1), behind the agents' messages that
   * came before it. Absent on one sent to wait its turn (`queue: true`), and once a person moved it back or rewrote it.
   */
  agentFirst?: true
  /** Inbox rows whose notice this item delivers (a steer that missed its turn); rebuilt when it runs. */
  inboxIds?: string[]
  /** The subagent results the item's message reports. */
  subagentNotice?: import('./subagents').SubagentNoticeItem[]
  /** The settle notices the item delivers (`ChatMessage.settleNotice`); notices that arrive while it waits join it. */
  settleNotice?: import('./settleNotice').SettleNoticeItem[]
  /** With `settleNotice`: the count of agent messages in a row of the runs the notices are about; the turn carries it. */
  settleHops?: number
  /** With `settleNotice`: the chain of the messages the notices are about (issue #1442); the turn stays in it. */
  settleChain?: string
  /** With `settleNotice`: the runs that sent those messages, each of which the turn carries on. */
  settleRuns?: string[]
  /**
   * A settle notice that must not start a turn by itself (its thread is a subagent, the person stopped it, or the notice
   * says Mousse stopped watching): it waits until a person sends it (Send now), a notice that may
   * start a turn joins it, or a person's turn of the thread starts and it runs after that turn.
   */
  heldNotice?: true
  /**
   * The thread's stop generation when the item was queued, for work that starts on behalf of a parent
   * (a steer that missed its turn). Once a Stop raised the generation the item is refused when it would
   * run. Absent for what a person queued, which a Stop never fences.
   */
  stopGeneration?: number
  /**
   * A Stop left this item waiting: it runs when the person sends it (Send now) or the thread runs a turn again,
   * never on its own: the queue passes over it. Saved so that a restart holds it too. Cleared from every item of the
   * queue when the next turn of the thread starts.
   */
  heldAfterStop?: true
  /**
   * With `heldAfterStop`: the conversation it was written after has changed since (an edited prompt, another version,
   * Undo, Redo, `/clear`), so a turn that starts does not end the hold. It runs only when the person sends it (Send now).
   */
  heldForChangedHistory?: true
  /**
   * A person's Stop left it to go on by itself, as work of its own (`BotThreads.waitsForItself`): the turn it starts does
   * not end the hold that Stop put on the rest.
   */
  keepsStopHold?: true
  /** Sent with Send now: it starts also while a message kept for Retry holds the queue. A Stop ends it. */
  sentNow?: true
  /**
   * Why a pending message waits right now, beyond its place in the queue: the last turn's reply is shown complete but
   * the turn is still finishing (its end checkpoint), the next turn is being set up, or other work holds the thread's
   * execution lease (a git operation, a workspace restore). Set only on the lists the service sends (never saved), and
   * sent again whenever it changes.
   */
  waitsFor?: QueuedMessageWait
  /** Who sent it, or last edited it. */
  starter: Starter
  /** The other computer of the user this message was sent or last edited from (a routed call); absent for this computer's own. */
  sentFrom?: ThreadSentFrom
  /** The daemon received this message from its own GUI or CLI. */
  localSender?: true
  /**
   * The run a promoted item (`steering`) was promoted into. Only that run's steer drain takes the text; any other run
   * that meets the item reverts it to a pending message, so a promotion never reaches a run it was not made for.
   */
  steerRunId?: string
  /**
   * On a steer that carries notices (`inboxIds`): the `turn.steer` effect that delivered its rows. While it waits its
   * rows are the item's own (`queue:<id>`); once the turn reads it they go back to that effect, read by the run.
   */
  inboxEffectId?: string
  /**
   * Who the item is from when it is not a person. `schedule`: set on the occurrence of a scheduled job
   * that found its thread busy; the run drains with the job's model and origin, and the ids travel on to
   * the turn so its end completes the occurrence. `agent`: a message another thread's agent sent; it
   * drains as that agent's message, so the turn's transcript row keeps saying so.
   */
  origin?: { kind: 'schedule'; jobId: string; occurrenceKey: string; jobName?: string; selection?: ModelOverride } | AgentOrigin
}

/**
 * What an edit of a queued message answers: the saved message, or, with `changed`, the message as it is now
 * when its text changed after the edit started; then nothing was saved.
 */
export interface QueueEditResult {
  item: QueuedMessage
  changed?: true
}

/**
 * The agent a message came from (SPEC §15.1): the thread and run that sent it. Stored on the user
 * message the target thread shows, so a message an agent wrote never passes for one a person typed.
 */
export interface AgentOrigin {
  kind: 'agent'
  /** The sending thread and run on this computer; unset for a sender on another computer (`from`). */
  threadId?: string
  runId?: string
  /**
   * A sender on another of the user's computers: that computer (`node`), the thread and run there by their ids on it,
   * and the sender's title then. The fields are not named `…Id`, so the routed id rewriting leaves them alone but for
   * `node` (`routedIds.ts`, `qualifyFrom`); on the computer named by `node` they are its own plain ids.
   */
  from?: AgentOriginFrom
  /**
   * How many agent messages in a row led to this one without a person in between (the sender's own count
   * plus one). A message that would pass the limit is refused, so a chain of agents cannot run unwatched.
   */
  hops?: number
  /** The chain of agent messages it belongs to, so a queued message keeps it until it runs. */
  chain?: string
  /**
   * Where the sending agent's own words sit in the stored text: after the header Mousse wrote and before its closing
   * line (`agentMessageWords`). Lengths, not positions: text another computer reads is re-encoded inside the words,
   * never in the header or the closing line. Absent on a message stored before it was kept: its whole text is shown.
   */
  body?: AgentMessageBody
  /** The sending thread's title when it sent, shown for a sender that was deleted since. */
  title?: string
  /**
   * The owner's bot that sent it ("use your threads"), whose chat thread is `threadId`: its id on the computer it lives
   * on (that of `threadId`, or `from.node`), and its name when it sent, shown for a bot this window does not list
   * (deleted, or on a computer this one does not reach). Absent on an agent's message, and on a bot's stored before it
   * was kept.
   */
  bot?: AgentOriginBot
  /**
   * A personal bot's message to a thread it started, or that works for a saved ask of its owner: it steers the running
   * turn as the owner's Steer does (it may cut in at the turn's next step), not as another agent's message, which waits.
   */
  asOwner?: true
}

/** The bot behind a message (`AgentOrigin.bot`). */
export interface AgentOriginBot {
  id: string
  name: string
  /**
   * Its face when it sent, of known values only (`normalizeBotLook`): shown where no record of the bot is listed (a bot
   * of another computer, `ROUTED_AGENT_BOT_KEY`, or one this window cannot reach or that was deleted). A window that
   * lists the bot shows its face now instead. Absent on a message stored before it was kept.
   */
  look?: BotLook
}

/** The length of the header before an agent's words (`head`) and of the closing line after them (`tail`). */
export interface AgentMessageBody {
  head: number
  tail: number
}

/** Who sent an agent message from another computer (`AgentOrigin.from`). */
export interface AgentOriginFrom {
  node: string
  /** Its public id, as in `ThreadStartedFrom`. */
  computer?: ComputerId
  thread: string
  run: string
  title: string
  /** Whether a webhook request started the sender's work, as that computer said (`RoutedAgentMark.webhookRooted`). */
  webhookRooted?: boolean
}

/** The category for the unsent draft: it is not yet in the context, so it never shows that usage is known. */
export const CONTEXT_DRAFT_CATEGORY = 'Draft message'

export interface ContextUsageCategory {
  label: string
  color: string
  tokens: number
}

export interface ContextUsageSnapshot {
  modelLimit?: number
  processedTokens?: number
  percent: number
  used: number
  limit: number
  modelName: string | null
  source: 'measured' | 'estimated' | 'legacy-estimated'
  categories: ContextUsageCategory[]
  /** A provider's own total context occupancy, tied to the instance and turn that reported it. */
  providerContext?: { instanceId: string; turnId: string }
  /**
   * A measured snapshot's last request, split by the provider's prompt cache: `cached` read from it, `uncached`
   * sent anew (written to the cache or not cached at all). Absent for an estimate.
   */
  request?: { cached: number; uncached: number }
  /**
   * The agent runtime compacts this context itself, near its window (Pi), so the Compact context
   * size does not apply. Absent: Mousse compacts it at that size.
   */
  compactedByRuntime?: boolean
  /**
   * The provider's prompt cache for this context: when the last request was answered and how long the
   * provider said what it wrote lives. Absent when no request has been answered on this history (a
   * new thread, or the history changed since, which starts a fresh session).
   */
  promptCache?: ContextPromptCache
  /**
   * Mousse's estimate of the history the next send carries, when the runtime reports no breakdown.
   * Sent with `promptCache` so the composer can suggest compacting once it goes cold.
   */
  historyEstimate?: number
  /** Whether the thread's selected provider runtime supports native manual compaction (`compactConversation`). */
  canCompact?: boolean
}

export interface ContextPromptCache {
  /** Epoch ms of the last provider request of the thread's last turn. */
  lastRequestAt: number
  /** Longest lifetime the provider reported for what it cached; absent when it reports none (show idle time). */
  ttlMs?: number
  /**
   * What one token re-read uncached costs, in USD per million, when the model has a price and the thread
   * bills by API key. Absent for subscriptions (Claude Code, Codex) and models without a price.
   */
  uncachedUsdPerMTok?: number
}

export interface PtyCreateRequest {
  agentId: string
  /** Absent: the service starts the shell in the thread's own folder. */
  cwd?: string
  /**
   * The thread the terminal belongs to; null for a terminal of no thread. Absent: the thread the window shows.
   */
  threadId?: string | null
  /** The quick action that opened the terminal: agents are told it runs, by this name. */
  label?: string
  /** The size of the view that shows it, so a program's first screen fits. */
  cols: number
  rows: number
}

export interface PtyCreateResult {
  ptyId: string
}

/**
 * What a terminal printed after a chunk, in order (`pty.outputSince`). With `gap`, some of it is no longer held and
 * `scrollback`, the most recent output, takes its place. `sequence` is the newest chunk either one includes.
 */
export interface PtyOutput {
  sequence: number
  gap: boolean
  chunks: Array<{ sequence: number; data: string }>
  scrollback?: string
  /** Whether the asker's screen is the one of the terminal's screens in use; absent when none is. */
  here?: boolean
  /** The size the terminal has now, that of the screen in use. */
  size?: { cols: number; rows: number }
}

/**
 * What a new thread in a project starts with: the model, permission mode and checkout (new worktree or the
 * project's folder) last picked from a window in one of the project's threads. A field never picked follows the
 * profile's default (the last model used, the default permission mode, a new worktree).
 */
export interface NewThreadChoice {
  model?: ModelOverride
  permissionMode?: PermissionMode
  worktreeEnabled?: boolean
}

export interface Project {
  id: string
  name: string
  path: string
  createdAt: string
  /** Explicit sidebar position; maintained independently of activity timestamps. */
  order: number
  pinnedAt?: string
  /** Set on a project of another of the user's computers: the computer that holds it. Absent on this computer's own. */
  node?: string
  /** Fingerprint of the checkout's primary Git remote. Null means it has no usable origin. Absent means unknown. */
  repositoryOrigin?: string | null
  /** On a project of another computer: a checkout of the same repository here, when there is one. */
  sameAs?: string
  /**
   * A weaker match than `sameAs`: a project of this computer that shares its root commit, where one side has no
   * remote to compare. Two clones of a template look like this; grouping should not rely on it.
   */
  similarTo?: string
  /** Set while the computer that holds the project cannot be reached; the row is what it last said. */
  offline?: true
  /** Set while the computer that holds the project has stopped sharing its threads with this one (it blocked this computer or turned sharing off). */
  notShared?: true
  /**
   * Set while the project's folder is not there on the computer that holds it (deleted, moved, or on a drive that is
   * not connected). That computer looks again every half minute; never saved.
   */
  folderMissing?: true
  /** The icon file the user chose: relative to `path` when inside the folder, else absolute. Overrides the found one. */
  iconPath?: string
  /** The user turned icons off for this project: it always shows the folder glyph. */
  iconOff?: true
  /** The icon found at a standard place in the folder, relative to it; absent when none was found. */
  detectedIconPath?: string
  /** When the folder was last looked at for an icon; absent until then, and cleared when the project is opened again. */
  iconDetectedAt?: string
  /** The version of the detection rules that looked; a result of older rules is looked for again at once. */
  iconDetector?: number
  /** What a new thread here starts with, as last picked in one of its threads; absent until a pick. */
  newThread?: NewThreadChoice
  /** Defaults set explicitly in Project Settings. A one-off thread choice never changes them. */
  threadDefaults?: import('./projectThreadDefaults').ProjectThreadDefaults
  quickActionsVersion?: number
  /** GitHub repositories associated with this project. Absent until configured. */
  repositories?: string[]
  /**
   * Folder names storage cleanup trims in this project's worktrees besides `node_modules` and build output, at any depth,
   * when Git ignores the whole folder (Settings → Storage → Extra folders to trim). Absent until set.
   */
  trimFolders?: string[]
  /** The original project this folder was added as a checkout of. */
  checkoutOf?: string
}

/**
 * Where a subagent thread came from. Written when the child is created and backfilled for older
 * children from the run store's `thread_lineage`; the run store stays the source of truth.
 */
export type ThreadTitleSource = 'provisional' | 'auto' | 'final' | 'user'

export interface ThreadLineage {
  parentThreadId: string
  /** The thread at the top of the parent chain, the one a person started. */
  rootThreadId: string
  /**
   * `subagent`: a Mousse subagent (`delegate_task`). `native`: a watch-only mirror of a helper the provider runtime
   * started on its own (`Thread.native`); the parent is the thread whose run hosts it. Only the thread record says
   * `native`: the run store's `thread_lineage` has no row for a mirror, so no delegation rule ever applies to one.
   * `side`: a side chat, a fork of the parent made from its side panel (`thread.fork` with `sideChat`). The run store
   * keeps it as a `fork`; only the thread record says `side`. No list shows it: only its parent's Side chats panel does.
   */
  relationship: 'subagent' | 'native' | 'side'
}

/** The runtimes whose own helpers Mousse mirrors as threads. */
export type NativeHelperRuntime = 'codex' | 'claude'

/**
 * How a native helper's mirror stands. `running` until the runtime reports its end; `unknown` when its hosting run
 * ended (or the process went away) without one: never shown as done or idle.
 */
export type NativeHelperState = 'running' | 'done' | 'failed' | 'stopped' | 'unknown'

/**
 * Set on a mirror thread (`ThreadLineage.relationship: 'native'`): a helper a provider runtime started inside a Mousse
 * run (Codex's helper threads, Claude Code's Agent subagents). Mirroring creates no authority: the thread is
 * watch-only, its runtime owns its turns, and nothing sent to it reaches the helper.
 */
export interface ThreadNativeHelper {
  runtime: NativeHelperRuntime
  /** The provider instance the hosting run ran on. */
  instanceId: string
  /** The runtime session the agent id belongs to (driver, home and account generation of the hosting run's binding). */
  sessionEpoch: string
  /** The runtime's own id of the helper: Codex's helper thread id, Claude Code's Agent call (`parent_tool_use_id`). */
  agentId: string
  /** The id Claude Code's SendMessage addresses the agent by, once the runtime has said it. */
  sendTo?: string
  /** The runtime can stop this helper without stopping the run that hosts it. */
  stoppable?: true
  /** The Mousse run that started the helper, then the latest that hosted it. */
  hostRunId: string
  state: NativeHelperState
  /** Set when the log was rebuilt from what the runtime reported after the fact, not followed live from the start. */
  partial?: true
}

/**
 * The workspace a subagent was created on. Later turns use it as written instead of working it out
 * again from the parent's current session.
 */
export interface SubagentWorkspaceBinding {
  /** `primary`: a scheduled run on the project's own checkout, never a provisioned worktree. */
  policy: 'shared' | 'isolated' | 'primary'
  /** The parent's workspace path a `shared` child works in. */
  sharedPath?: string
  /**
   * What a `shared` child may do there: `write`, every tool its parent has; `read-only` (and absent, on a child saved
   * before this existed), the read-only tools only (`delegate_task` `readOnly`).
   */
  access?: 'read-only' | 'write'
  /**
   * An `isolated` child started with "Give each subagent its own worktree" on: the parent's HEAD when it was started. Its
   * worktree is made from this commit before its first turn, whatever that turn's mode.
   */
  startSha?: string
}

/** What a window's fork names: the turn it starts after, and the fork's own mode and model where they differ from the thread's. */
export interface ThreadForkOptions {
  atRunId?: string
  permissionMode?: PermissionMode
  model?: ModelOverride
}

/**
 * The device that started a thread on this one through Bridge (its Net node id), and the id of the
 * project it was started from on that device, which only that device can read.
 */
export interface ThreadStartedFrom {
  node: string
  /** That device's public id, when it proved one: `node` is this computer's own name for it, which no other computer knows. */
  computer?: ComputerId
  projectId?: string
  /**
   * Set when an agent on that device started the thread (a routed `threads.create` marked as an agent's): the sender's
   * thread there (its id on that device, never rewritten), its title then, and the mode the thread was made with.
   * `createdByThreadId` stays unset: a foreign id there would be rewritten to a thread of this computer that does not
   * exist.
   *
   * `subagent` is set when that agent started the thread as its subagent (`delegate_task` with `computer`), not as a
   * thread of its own (`thread_create`): only such a thread shows below the agent's thread in the title bar's path. A
   * computer from before it sends none.
   *
   * `hidden` is set when that agent's create asked to hide the thread here. It shows all the same: only a personal bot's
   * is hidden, once its first message names the bot (#2004, #2003).
   */
  agent?: { thread: string; title: string; subagent?: true; hidden?: true }
}

/** The computer a thread's latest routed message came from. */
export interface ThreadSentFrom {
  node: string
  /** Its public id, as in `ThreadStartedFrom`. */
  computer?: ComputerId
}

/**
 * Where a remote subagent runs: another of the user's computers (its Net node id) and, once that
 * computer created it, the thread there as a qualified id (`<node>:<id>`), which this computer opens
 * as a thread of that computer. The subagent's thread here is a stand-in that holds its tasks.
 */
export interface ThreadRunsOn {
  node: string
  /** What the computer was called when the subagent started. */
  computerName: string
  /** The thread on that computer, qualified; absent until that computer has created it. */
  ref?: string
  /** That computer's public id: `node` and `ref` hold this computer's own name for it, which no other computer knows. */
  computer?: ComputerId
  /** On a stand-in of another computer: it runs on this one, and `ref` is its thread's own id here (`computerHere`). */
  local?: true
  /** On a stand-in of another computer: this one is not connected to the computer it runs on, so there is no `ref`. */
  unpaired?: true
}

/**
 * Which snapshot of the thread list a push or a `threads.list` reply carries. `seq` rises with every snapshot the
 * service takes; `epoch` names the service's store, so a restarted service's lower numbers are never read as old.
 * A window keeps the newest it has seen and drops an older one of the same epoch.
 */
export interface ThreadListVersion {
  epoch: string
  seq: number
  /**
   * The order in which the window process first saw `epoch` (`threadListPayload`): a restarted service's store has a
   * higher one than the store it replaced, whatever their clocks say, so a late list of a retired store is older.
   */
  generation?: number
}

/**
 * Whether `next` is older than `held`: from a store seen before the held one (a lower generation), or from the same
 * store with a lower sequence. A list of a newer store is never older. Anything unversioned is never older.
 */
export function isOlderThreadList(next: ThreadListVersion | undefined, held: ThreadListVersion | undefined): boolean {
  if (!next || !held) return false
  if (next.generation !== undefined && held.generation !== undefined && next.generation !== held.generation) return next.generation < held.generation
  return next.epoch === held.epoch && next.seq < held.seq
}

/** One thread's change as windows are sent it (`threads.row`): its row, or the id of a thread that left the list. */
export interface ThreadRowPayload {
  thread?: Thread
  removed?: string
  version: ThreadListVersion
}

/**
 * Whether a thread of another computer shows a copy that may be out of date (`threads:freshness`). `since` is when the
 * copy was last known current (ms), never the time it was shown; `refreshing` while this computer reads it again.
 */
export type ThreadFreshness =
  | { threadId: string; cached: true; since?: number; refreshing: boolean }
  | { threadId: string; cached: false }

/**
 * What a window does with a row of list version `row` while it holds a list of version `held`: `apply` it to that
 * list; `drop` it, since the list already has it (taken at or after the row); or `refresh`, reading the whole list
 * again, when there is no versioned list to put it in or it comes from another store (a restarted service).
 */
export function threadRowAction(row: ThreadListVersion, held: ThreadListVersion | undefined): 'apply' | 'drop' | 'refresh' {
  if (!held) return 'refresh'
  if (isOlderThreadList(row, held)) return 'drop'
  if (row.epoch !== held.epoch) return 'refresh'
  return row.seq <= held.seq ? 'drop' : 'apply'
}

/**
 * The list with one thread's row put in (`threads.row`): replacing the row of the same id, or added; or without the
 * thread when it left the list. The sidebar sorts rows itself, so where a new row goes does not matter.
 */
export function withThreadRow(threads: readonly Thread[], row: Pick<ThreadRowPayload, 'thread' | 'removed'>): Thread[] {
  if (row.thread) {
    const thread = row.thread
    const index = threads.findIndex((entry) => entry.id === thread.id)
    if (index < 0) return [...threads, thread]
    const next = threads.slice()
    next[index] = thread
    return next
  }
  return row.removed ? threads.filter((entry) => entry.id !== row.removed) : threads.slice()
}

export interface ThreadAnsweredAsInput {
  botId: string
  kind: 'quick_chat' | 'meeting_notes'
}

export type { ThreadHide } from './threadHide'

export interface Thread {
  id: string
  name: string
  /**
   * Who set `name`. `provisional`: taken from the first message while the title model works, and shown
   * dimmed. `auto`: the title model named it from the first message; it is named once more after the first
   * reply. `final`: named for good by Mousse. `user`: the person renamed it. Mousse never renames a thread
   * that is `final` or `user`, nor one without the field that has a name (older threads, threads an agent or
   * job named).
   */
  titleSource?: ThreadTitleSource
  projectId?: string
  createdAt: string
  updatedAt: string
  /** Set on a subagent thread, and on a native helper's mirror: the thread that started it. Absent on every other thread. */
  lineage?: ThreadLineage
  /** Set on a native helper's mirror thread (`ThreadLineage.relationship: 'native'`); watch-only. */
  native?: ThreadNativeHelper
  /**
   * Set on a thread an agent launched with `thread_create`: the creating thread. Unlike `lineage` it
   * is not a subagent relation; it marks the thread as the creator's (the `launched` scope of the thread tools).
   */
  createdByThreadId?: string
  /**
   * Set on a thread one of the owner's bots started ("use your threads"): the bot and its name then, so the thread still
   * says who started it after the bot is renamed or deleted ("Started by Alpha (deleted)"). `createdByThreadId` is the
   * bot's chat thread.
   *
   * `node` is set when the bot is one of another computer's (`startedFrom.node`): it started this thread there with
   * `computer`, and its first message named it (`ROUTED_AGENT_BOT_KEY`). Display only: no bot here has that id, so
   * nothing that decides what a thread may do reads such a bot (`ownBotOf`).
   */
  startedByBot?: { botId: string; name: string; node?: string }
  /** The bot's name when this No project thread was created. */
  answeredAs?: ThreadAnsweredAsInput & { name: string }
  /**
   * How many secret cards (`secret_request`) are open in the thread, including one the agent stopped waiting on; absent
   * at none. Set on the rows a window, another computer or a phone lists, never stored.
   */
  openSecretRequests?: number
  /** Local record of the first provider turn, independent of the bot's journal retention. */
  answeredAsJournaled?: true
  /**
   * Set on a thread kept out of the owner's sidebar: an agent started it (`thread_create`, here or from another computer)
   * and did not start it as independent, or a personal bot started it hidden or hid it later (a short background job).
   * It is not in the sidebar's My threads on this computer or the owner's other devices; All lists it, so does the bot's
   * chat or the side panel of the thread that started it, it opens like any thread, and Show in sidebar
   * (`threads.setHidden`) or a message the person writes in it clears the mark. Search and links still reach it. Until it
   * is shown, a bot's hidden thread and its subagents notify nothing (no banner, sound, toast, Needs me or app badge)
   * unless the person turned on `notifications.botThreads`; an agent's notifies like any thread.
   */
  hidden?: true
  /**
   * User-controlled mute: suppresses system banners, toasts, completion sounds, and attention badge counts.
   * Running work and messages continue normally.
   */
  muted?: true
  /**
   * User-controlled hide (`threads.setHide`): keeps the thread out of the default sidebar view without stopping
   * running work. Shown under the Hidden filter and in search results.
   */
  hide?: import('./threadHide').ThreadHide
  /** Set on a thread another of the user's devices created through Bridge. */
  startedFrom?: ThreadStartedFrom
  /**
   * Set on a row of the merged lists that is a thread of another of the user's computers: the computer
   * that runs it (its Net node id). The id of such a row is `<node>:<id on that computer>`. Absent on
   * this computer's own threads.
   */
  node?: string
  /** Set while the computer that runs the thread cannot be reached; the row is what it last said. */
  offline?: true
  /** Set while the computer that runs the thread has stopped sharing its threads with this one; the row is what it last said. */
  notShared?: true
  /** The other computer of the user a message in this thread was last sent from; absent when every message came from this one. */
  sentFrom?: ThreadSentFrom
  /** Set on a remote subagent: the computer and thread that run it. No turn runs on this computer. */
  runsOn?: ThreadRunsOn
  /**
   * Set on a private thread: it stays on this computer. It is never listed, searched, opened or run from
   * another of the user's computers or a phone, and everything it starts (subagents, threads its agents
   * create, workflow agents) is private too. Fixed when the thread is created; absent means shared.
   */
  localOnly?: true
  /**
   * Set on an incognito chat (issue #3164): a throwaway thread a Mousse window on this computer started. It is always
   * `localOnly` with no project, and the service deletes it (not archives it) with its subagents and side chats soon
   * after no window shows it, and at its next start (`IncognitoThreadReaper`). Its subagents, side chats and forks carry
   * it too; its agents start no top-level threads and no automations. Written with the first `meta.json`. Absent on
   * every other thread, including private threads made before it existed, which these rules never delete.
   */
  incognito?: true
  /**
   * Set on the thread a personal bot answers chat Groups on: what is said there is in memory only. Its saved rows say
   * that a message was, never what it was (`withoutWords`), and its runtime keeps no session. Written with the first
   * `meta.json`.
   */
  unwritten?: true
  /**
   * Set on a personal bot's home, run and context threads: the bot's chat in the Agents tab is how the
   * owner sees them, so no client lists or searches them as threads.
   */
  botOwned?: true
  /**
   * When the thread archives itself (ISO time), as Archive does; the expiry is then removed. Nothing is deleted.
   * A subagent follows its root thread's.
   * Absent: the thread never expires. Set when the thread is created or later, extended or removed before then.
   */
  expiresAt?: string
  /** At expiry a run in progress is stopped; without it the thread waits for the run to end. */
  expiryStopsRun?: true
  /**
   * An agent access ceiling older versions stored on forks, launched, scheduled and remote-driven threads (SPEC §15.1).
   * Ignored: every agent reads and manages every thread. No longer written.
   */
  accessCeiling?: import('./settings').AgentAccessLevel
  /** Set on a subagent created after workspace bindings were recorded, and on a scheduled per-run thread. */
  workspaceBinding?: SubagentWorkspaceBinding
  /** Set on a thread a scheduled job made: the one it keeps, or one for a single run. */
  scheduledJobId?: string
  /**
   * Explicit model selection for this thread; absent means use global settings. `instanceId` is
   * absent on threads saved before provider instances existed.
   */
  modelOverride?: ModelOverride
  /** How much the agent may do without asking; absent means the profile default. */
  permissionMode?: PermissionMode
  /**
   * Raised by one on every write of `modelOverride` or `permissionMode`, whatever made it; absent is 0. A caller that
   * read the thread sends it as `ifRevision`, and the change applies only while it is still current.
   */
  settingsRevision?: number
  /**
   * The thread is listed, and no message of its own has been saved yet: a chat made for a message a window is about to
   * send, a fork, an empty thread with a title or one an agent made. Its first message runs only
   * bound to the settings the window showed (`orchestrator.send` `expect`): a window always binds it, and the service
   * refuses an unbound send from a window while this is set. Cleared when the thread's first message is saved. Listing
   * the thread early (`startedAt`) is for the sidebar only.
   */
  firstSendPending?: true
  /**
   * Whether this thread works in its own git worktree. `false` runs it on the project's
   * folder. Unset means no choice was recorded: the composer shows the "Start new threads in a
   * worktree" setting, and a thread from before the toggle was honoured gets a worktree.
   * Toggleable from the new-chat input bar before the first message; locked once a
   * workspace is provisioned or the thread has started.
   */
  worktreeEnabled?: boolean
  /**
   * The commit a new worktree for this thread starts at, instead of the project folder's HEAD: the tip of the branch
   * picked for it in the new-thread menu, read when the thread was created. Its own branch is still named as usual.
   */
  worktreeStartSha?: string
  /** The branch `worktreeStartSha` was read from, for display. */
  worktreeBaseBranch?: string
  /**
   * Its last message could not start: setting up its worktree failed before the agent ran. The chat and the sidebar row
   * say why; Retry sends that message again on this thread, once. Cleared when a turn sets the worktree up, or on Retry.
   */
  setupFailure?: ThreadSetupFailure
  /**
   * Its agent asked to archive it when its turn ended, and it stayed open: archiving would have stopped what it still
   * runs (`OrchestratorService.archiveBlockers`). The composer and the sidebar row say what; Stop and archive archives it
   * anyway. Cleared when the thread is archived, when a new turn starts in it, or when the person dismisses the notice.
   */
  archiveKept?: import('./archiveBlockers').ThreadArchiveKept
  /**
   * An automation's run opened it: it goes (back) to Archived once a run on it went well and asks nothing. Cleared by a
   * message from anyone, a pin, and any archive or unarchive.
   */
  archiveAfterRun?: true
  /** The pull request this thread created, started from, or watches; set by the daemon, never inferred from a branch name. */
  pullRequest?: ThreadPullRequestLink
  /**
   * Every pull request of the thread, oldest first, with its state and checks as last read: those it was linked to, and
   * those that came from what was pushed in it (`ThreadPullRequestService`). Read through `threadPullRequestsOf`, which
   * counts the `pullRequest` of a thread linked before this list was kept.
   */
  pullRequests?: import('./pullRequests').ThreadPullRequestSummary[]
  /** The addresses of pull requests the person unlinked: what the thread pushed does not list them again. */
  unlinkedPullRequests?: string[]
  /**
   * The latest reply of the thread's agent as one clipped line of plain text (`replyPreviewText`), for its sidebar row.
   * Written when a turn ends; absent until the first turn that ends with this field known.
   */
  lastReply?: string
  /**
   * How the thread's latest run ended, for its links once it is quiet: `done` or `failed`. Written when a turn ends; a
   * stopped run clears it. Kept in its metadata, so it outlives a restart.
   */
  lastRun?: 'done' | 'failed'
  /** The thread's goal (`/goal`): Mousse keeps starting turns while it is working. Set by the daemon. */
  goal?: import('./threadGoal').ThreadGoal
  /** Explicit sidebar position within this thread's project (or standalone group). */
  order: number
  pinnedAt?: string
  /** Set while the thread is archived and unavailable for selection. */
  archivedAt?: string
  /**
   * Set once the user commits the first message (send/enqueue), so the thread
   * stays in the sidebar even before title generation finishes.
   * Unstarted threads are empty drafts and stay out of the sidebar.
   */
  startedAt?: string
}

/**
 * Sidebar status of a thread. `processing` is Working. `waiting` is Waiting: the turn is blocked
 * only on wait tools, or it ended while thread-owned work that reports back is still running.
 * `awaiting_input` is Input: the agent asked the user something. `paused` is a run stopped by a
 * provider usage limit that continues when the limit resets: not working, and not finished.
 */
export type ThreadActivityState = 'idle' | 'processing' | 'waiting' | 'awaiting_input' | 'completed' | 'paused'

/** Working or Waiting: the thread's work cycle has not finished yet. */
export function isThreadActivityActive(state: ThreadActivityState | undefined): boolean {
  return state === 'processing' || state === 'waiting'
}

export type ThreadActivitySnapshot = Record<string, ThreadActivityState>

export type TurnPhase =
  | 'idle' | 'queued' | 'thinking' | 'streaming'
  | 'tool_running' | 'awaiting_input' | 'finalizing'
  | 'completed' | 'stopped' | 'failed'
  /** The run hit a provider usage limit and waits for it to reset (`TurnState.pause`). Not an active turn. */
  | 'paused'

/** What a client shows of a run paused by a usage limit (the daemon's `RunPause`, with the run's id). */
export interface TurnPause {
  runId: string
  /** ISO-8601 time the limit resets: the provider's, or an estimate when `estimated`. */
  until: string
  estimated: boolean
  provider?: string
  /** The window that was hit, as the provider names it (`five_hour`, `seven_day`, …). */
  limitKind?: string
  /** Whether the run continues by itself at `until`; false means Resume now is the way on. */
  autoResume: boolean
  /** The reset passed while Mousse was off for more than a day: the timer was dropped and only Resume now (or a message) continues the run. */
  stale?: true
  /** The paused run was itself the continue turn of an earlier pause: resuming ran into the limit again. */
  again?: true
}

export interface TurnState {
  threadId: string
  turnId: string | null
  phase: TurnPhase
  activeMessageId?: string
  startedAt?: string
  updatedAt: string
  error?: string
  errorDescriptor?: import('./errors').AppErrorShape
  /** Set only while `phase` is `paused`. */
  pause?: TurnPause
  /** What an active turn is doing that its phase does not say, for the live line under Working. Any phase change drops it. */
  step?: TurnStep
  /**
   * This run's user message opens a new turn in the transcript (not a subagent wake, continuation or restart re-run),
   * so while its prompt is still being set up and saved the previous turn stays finished instead of reopening.
   */
  opensTurn?: true
  /**
   * Set only while `phase` is `stopped` after a restart cut off an `uncertain` run (SPEC §12.5, §16.4): the tools
   * that may have run without a recorded result. Continue then asks first, and continues the run acknowledged.
   */
  uncertain?: { runId: string; tools: string[] }
  /**
   * The thread's queued steers the live turn has not read yet, and why they wait (`DeliveryController`). In memory,
   * like `step`; set only while the turn is active and something waits.
   */
  steerWait?: SteerWaitState
  /**
   * The steers (queued message ids) the agent has and has not answered yet: they no longer wait, and what it does from
   * now on comes after them. Kept like `steerWait`. A Stop before the answer hands them back, so the queue still has them.
   */
  steersTaken?: string[]
  /**
   * A chain of agent messages that started in this thread reached its budget, and its messages wait for the person's
   * Continue or Stop (issue #1443). Shown through every phase of the thread's own turns, and after a restart, until it
   * is decided; one chain at a time, the one held longest.
   */
  chainHold?: ChainHoldView
}

/** What the card of a held chain of agent messages shows (`TurnState.chainHold`). */
export interface ChainHoldView {
  chainId: string
  /**
   * The batch the card answers: its oldest held message. The answer names it, so one that comes after this batch was
   * settled (a late click, another computer's) is refused (`hold_settled`) and never acts on what the chain held later.
   */
  holdId: string
  /** Messages the agents sent each other since the chain's budget began. */
  used: number
  /** Messages waiting for the decision. */
  held: number
  /** The threads of the held messages, senders and receivers, with their titles: who is talking. */
  between: Array<{ threadId: string; title: string | null }>
}

/** A call a steer waits for (`SteerWaitReason` `tool`). */
export interface SteerToolRef {
  callId: string
  /** The tool's display name (`Bash`, an MCP tool's own name). */
  name: string
  /** Its first input line (a command, a path). */
  detail?: string
  /** It only reads or only waits: a person's steer stops it to go in at once instead of waiting for it. */
  safeToStop?: true
}

/**
 * Why the live turn has not read a queued steer yet. `interruptible`: Send now may deliver it now
 * (`queue.interrupt`); never while the turn waits for a person's answer or a compaction.
 */
export type SteerWaitReason =
  | { kind: 'approval'; interruptible: false }
  | { kind: 'compaction'; interruptible: false }
  | { kind: 'tool'; calls: SteerToolRef[]; interruptible: boolean }
  | { kind: 'turn_end'; interruptible: boolean }

/** What a live turn's queued steers wait for (`TurnState.steerWait`). */
export interface SteerWaitState {
  runId: string
  /**
   * Rises whenever the reason's kind, the waiting messages or the calls waited for change. Send now names the
   * revision it was shown for; any other is stale and refused.
   */
  waitRev: number
  /** The queued messages that wait, oldest first. */
  messageIds: string[]
  reason: SteerWaitReason
  /** The provider has been offered the messages and has not answered: Send now is only off (`interruptible`) until it does. */
  offered?: true
  /** When this wait began. */
  since: string
}

export type TurnStateSnapshot = Record<string, TurnState>

/** A step of an active turn that shows nothing in the transcript yet. */
export type TurnStep =
  /** The turn started; its provider has reported nothing yet (the runtime, its tools and Skills are being set up). */
  | { kind: 'starting' }
  /** The provider has the request and has sent nothing back yet. */
  | { kind: 'waiting' }
  /** The model reasons and has shown none of it yet. */
  | { kind: 'reasoning' }
  /** The agent has nothing more to do until `command`, which went on in the background, has ended. */
  | { kind: 'command'; command: string }
  /**
   * A failed provider request is tried again: attempt `attempt` (of `maxAttempts`), `delayMs` after the step was sent.
   * A wait, not a time: a window on another computer counts it down on its own clock. `noResponse`: the provider sent
   * nothing back in time (its own retry, outside the attempt count).
   */
  | { kind: 'retrying'; attempt: number; maxAttempts?: number; delayMs?: number; noResponse?: true }
  /** The turn is not started yet: its setup does `what` (shown with phase `queued`), once that has taken a moment. */
  | { kind: 'preparing'; what: TurnSetupStep }

/**
 * A step of a turn's setup that can take long: waiting for the disk its folder is on, checking the thread's worktree,
 * making it, making it again from its snapshot, or recording its files before the turn (each but the first may wait for
 * other work on the same repository).
 */
export type TurnSetupStep = 'folder' | 'check' | 'worktree' | 'restore' | 'snapshot'

export function isTurnActivePhase(phase: TurnPhase): boolean {
  return phase === 'queued' || phase === 'thinking' || phase === 'streaming' || phase === 'tool_running' || phase === 'finalizing'
}

/** Whether Stop can end the turn: one that runs, or one that waits on an approval or an answer. */
export function isTurnStoppable(state: Pick<TurnState, 'phase' | 'turnId'> | undefined): boolean {
  if (!state) return false
  return isTurnActivePhase(state.phase) || (state.phase === 'awaiting_input' && Boolean(state.turnId))
}

/** Thread activity for a turn phase; `blockedOnWait` marks a tool phase whose calls only wait. */
export function turnPhaseActivity(phase: TurnPhase, blockedOnWait = false): ThreadActivityState {
  if (phase === 'awaiting_input') return 'awaiting_input'
  if (phase === 'paused') return 'paused'
  if (isTurnActivePhase(phase)) return phase === 'tool_running' && blockedOnWait ? 'waiting' : 'processing'
  // Keep a finished turn completed until its runtime activity changes.
  if (phase === 'completed') return 'completed'
  return 'idle'
}

export interface ThreadData {
  messages: ChatMessage[]
  agents: Agent[]
  tasks: Task[]
  /** Lightweight per-thread context measurement and prompt-cache observation (no duplicate transcript). */
  contextState?: ThreadContextState
  /**
   * Durable in-app Mousse subagent conversations for this thread.
   * Omitted or empty on legacy threads; invalid entries are dropped on load.
   */
  mousseAgentSessions?: MousseAgentSessionSnapshot[]
  /**
   * Pending/claimed user messages for this thread (FIFO). Omitted on legacy threads.
   * Read from the run database's queue (`MessageQueue`). Callers must not rely on
   * `saveThreadData` to persist this field.
   */
  messageQueue?: QueuedMessage[]
}

/** Durable run lifecycle for a Mousse GUI subagent session. */
export type MousseAgentRunState =
  | 'idle'
  | 'running'
  | 'failed'
  | 'interrupted'
  | 'completed'

/** Provider/model selection captured when a Mousse subagent is launched. */
export interface MousseAgentAssignment {
  provider?: string
  model?: string
  effort?: string
}

/** Cumulative usage captured for a Mousse subagent session. */
export interface MousseAgentSessionUsage {
  totalTokens?: number
  totalResponseTimeMs?: number
  modelName?: string
  tokensPerSecond?: number
}

/**
 * Crash-safe snapshot of one in-app Mousse subagent conversation.
 * Presentation messages and Pi-native history are stored separately so UI cards
 * never pollute model context on resume.
 */
export interface MousseAgentSessionSnapshot {
  version: 2
  agentId: string
  worktreePath: string
  /** Managed episode authority; worktreePath remains the project cwd. */
  managedBinding?: { workspaceRoot: string; episodeId: string }
  /** Original delegated task text (for display / resume metadata). */
  task: string
  assignment: MousseAgentAssignment
  /** Presentation timeline shown in the subagent tab. */
  messages: ChatMessage[]
  /** Pi-native transcript used for LLM resume (assistant + tool results). */
  history?: import('./transcript').Message[]
  runState: MousseAgentRunState
  usage?: MousseAgentSessionUsage
  warnings?: string[]
  lastError?: string
  updatedAt: string
}

/** Last authoritative provider context measurement for a thread. */
export type ContextMeasurement =
  | {
      kind: 'reported'
      /** Provider instance id that reported this measurement. */
      instanceId?: string
      provider: string
      selectedModel: string
      modelName: string
      input: number
      cacheRead: number
      cacheWrite: number
      contextWindow?: number
      /** Immutable `ChatMessage.id` of the latest model-delivered entry when measured. */
      headEntryId: string | null
    }
  | { kind: 'unknown' }

/** Last prompt-cache observation for a thread. */
export type CacheObservation =
  | { kind: 'unknown' }
  | {
      kind: 'last_request'
      instanceId: string
      modelKey: string
      lastRequestAt: number
      headEntryId: string | null
    }
  | {
      kind: 'expiry'
      instanceId: string
      modelKey: string
      lastRequestAt: number
      ttlMs: number
      headEntryId: string | null
    }

/** Lightweight per-thread context state stored in `thread.db` `state` table. */
export interface ThreadContextState {
  measurement?: ContextMeasurement
  cache?: CacheObservation
}

export interface FileEntry {
  name: string
  path: string
  kind: 'file' | 'directory'
}

export interface FileSearchResult {
  /** Root-relative, `/`-separated. */
  path: string
  kind: 'file' | 'directory'
  score: number
  /** Indexes into `path` of the matched characters. */
  positions: number[]
}

export interface FileSearchResponse {
  /** Absolute root the result paths are relative to (a thread worktree, not necessarily the project). */
  root: string
  /** `null` while the first index has produced nothing yet. */
  source: 'git' | 'walk' | null
  /** Why a Git repository was walked instead of listed by git; absent for `git` and when nothing was indexed. */
  fallbackReason?: 'not-a-repo' | 'git-missing' | 'git-too-old'
  results: FileSearchResult[]
  /** Paths (files and folders) in the index this answer came from. */
  indexed: number
  /** ISO time the index was built; `null` before any snapshot. */
  indexedAt: string | null
  /** The index hit its path cap. */
  truncated: boolean
  /** The index is still building; results come from what was collected so far. */
  indexing: boolean
  /** Neither the index nor the ranking was cut short. */
  complete: boolean
}

export interface FileGrepMatch {
  /** Root-relative, `/`-separated. */
  path: string
  /** 1-based. */
  line: number
  /** 1-based UTF-16 code unit offset of the match within the full line. */
  column: number
  /** UTF-16 length of the match; `null` for a regular-expression match, where only the start is known. */
  matchLength: number | null
  /** The line, cut to a window around the match when it is long. */
  text: string
  /** UTF-16 offset of `text` within the full line; the match starts at `column - 1 - snippetStart` in `text`. */
  snippetStart: number
}

export interface FileGrepResponse {
  /** Absolute root the match paths are relative to. */
  root: string
  /** `git` is `git grep`; `walk` is a fixed-string scan of the file index. */
  source: 'git' | 'walk'
  /** Why a Git repository was scanned instead of searched by git; absent for `git`. */
  fallbackReason?: 'not-a-repo' | 'git-missing' | 'git-too-old'
  matches: FileGrepMatch[]
  filesWithMatches: number
  /** The match limit, a per-file limit or the file index cap cut the results short. */
  truncated: boolean
  /** The time budget ran out; `matches` holds what was found so far. */
  timedOut: boolean
  /** The file index was still building, so the scan covered only part of the project. */
  indexing: boolean
  /** Matching lines too long to return. */
  skippedLongLines: number
  /** Set when a regular expression could not be used and the query was searched literally. */
  regexError?: string
  elapsedMs: number
}

export interface FileText {
  content: string
  /** The folder the file was read in and what it held. A save sends both back, and is refused when either changed. */
  folder: string
  revision: string
  /** The file still holds the revision the caller named, so `content` is left out (empty). */
  unchanged?: true
  /** The file is not valid UTF-8, so `content` does not hold all of it: it can be shown, not edited. */
  notUtf8?: true
  /** Native file spelling, when available from the daemon. */
  canonicalPath?: string
}

export interface FileAsset {
  data: Uint8Array
  mimeType: string
  size: number
  /** When the file was last written, as read; absent from an older daemon. */
  mtimeMs?: number
  canonicalPath?: string
}

export interface FileMediaSource {
  url: string
  mimeType: string
  size: number
  /** When the file was last written, as read; absent from an older daemon. */
  mtimeMs?: number
  canonicalPath?: string
}

export type GitChangeStatus =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'untracked'
  | 'ignored'
  | 'conflicted'

export interface GitFileChange {
  path: string
  status: GitChangeStatus
  staged: boolean
  originalPath?: string
}

/** A multi-step Git operation that stopped and waits for the user, for example on conflicts. */
export type GitInProgress = 'merge' | 'rebase' | 'cherry-pick' | 'revert'

export interface GitStatusSnapshot {
  upstream?: string | null
  tracking?: 'tracked' | 'none' | 'detached' | 'unborn'
  isRepo: boolean
  branch: string | null
  ahead: number
  behind: number
  /**
   * One entry per side: a path changed in both the index and the working tree
   * (for example staged, then edited again) appears twice, once with `staged: true`
   * and once with `staged: false`. Count files by path.
   */
  changes: GitFileChange[]
  /** A merge, rebase, cherry-pick or revert is stopped in this folder. */
  inProgress?: GitInProgress | null
  /** The repository has at least one remote to push to. */
  hasRemote?: boolean
  /** The folder itself does not exist, for example a removed worktree. */
  missing?: boolean
  /** An agent works in this folder now, so Mousse refuses every Git change there but Push and Fetch (`thread_busy`). */
  agentWorking?: true
  /** How long a Discard here keeps a copy of what it removes: its owner's Undo window. Set by the daemon. */
  discardKeptForMs?: number
  /**
   * Where the folder sits in its repository, with forward slashes ('' at its top): change paths are relative to the
   * repository's top, so a change in this folder starts with it. Absent from an older computer's answer.
   */
  folder?: string
}

/**
 * A folder's branch as a thread card names it (`git.heads`): read from Git's files, or why it could not be (`error`).
 * A detached HEAD has no branch and names its commit (`detachedAt`, '' when not known); a failed read is an `error`.
 */
export type GitFolderHead = { repo: boolean; branch: string | null; detachedAt?: string } | { error: string }

/**
 * What a thread's card names (`git.heads`): its project's branch when it works in its project's folder (`project`);
 * else its own worktree's branch, null when detached (`detachedAt`) or before Mousse records the worktree
 * (`lifecycle: 'unprovisioned'`). `folder` is the folder
 * the thread works in, set only while its worktree is on disk and ready; without it the branch is the one Mousse
 * recorded, and why: `lifecycle` (`provisioning` while it is made), `missing` (a ready worktree not on disk, retired by
 * a storage rule), or `unavailable` (its drive is not answering, or it could not be read). `generation` counts the
 * worktree's rebuilds: Git state read for an older one is not this one's.
 */
export type GitThreadHead =
  | { project: true }
  | { own: true; branch: string | null; detachedAt?: string; folder?: string; generation: number; lifecycle: string; missing?: true; unavailable?: string }
  | { error: string }

export interface GitHeadsRequest {
  threadIds?: string[]
  projectIds?: string[]
  /** A Retry's own number: a new one is never answered by a request already in flight. */
  attempt?: number
}

export interface GitHeadsResult {
  projects: Record<string, GitFolderHead>
  threads: Record<string, GitThreadHead>
}

/**
 * What changed in a folder. `files`: its files. `git`: its branch, commits, index or refs, or what the next commit
 * takes. `folder`: the thread works in another folder now (its worktree was made, rebuilt or renamed). `search`: a
 * newer file index is there to search.
 */
export type FileChangeKind = 'files' | 'git' | 'folder' | 'search'

/**
 * `files.changed`: something changed in a folder, whoever changed it; whoever shows it reads it again. `threadId` alone
 * names the thread's own worktree, `projectId` a project's folder (with the thread that works there, when there is one),
 * `root` a folder the Files panel browses.
 */
export interface FilesChangedEvent {
  threadId?: string
  projectId?: string
  root?: string
  changed: FileChangeKind[]
}

/** A folder a window shows (`files.follow`): one of a thread's own worktree, a project's folder, a browsed one. */
export interface FollowedFolder {
  threadId?: string
  projectId?: string
  root?: string
  /** Its files are on screen too; otherwise only its branch is. */
  files?: boolean
  /** Open files and folders in it, relative to it (`.` is the folder itself): followed even where Git ignores them. */
  paths?: string[]
}

export interface GitCommit {
  hash: string
  shortHash: string
  message: string
  author: string
  date: string
  /** True when the commit is already on the remote tracking branch. */
  pushed: boolean
  /** True when any remote-tracking branch contains the commit, so rewriting it would need a force push. */
  onRemote: boolean
}

export interface GitBranchInfo {
  current: string | null
  branches: string[]
}

export interface GitDiffStats {
  additions: number
  deletions: number
  filesChanged: number
}

export interface GitCommitOptions {
  amend?: boolean
  /**
   * Commit every change, whatever the index holds: runs `git add -A` (leaving out `.mousse/`)
   * first. Thread worktrees use this because their checkpoints sweep the tree anyway; the result
   * is one commit unless a hook edits files without staging them, and the next checkpoint then
   * commits those edits.
   * Unset, the commit uses the index when anything is staged and stages everything otherwise.
   */
  all?: boolean
  /** Refuse with `git_branch_changed` when HEAD is on another branch by now. */
  expectedBranch?: string
  /** Names the action so its live output reaches the caller and Cancel can find it. */
  operationId?: string
  /**
   * What the commit takes. `all`: every change (`add -A`, leaving out `.mousse/`). `chosen`: exactly the selection
   * (`git.changes`), refused with `stale` when `token` is not the current selection's. Unset: the older rule above.
   */
  selection?: GitCommitSelection
}

/** What a commit takes when the client says so (`GitCommitOptions.selection`). */
export type GitCommitSelection = { mode: 'all' } | { mode: 'chosen'; token: string }

/** One line of a hunk: context, removed from HEAD, or added in the working tree. Numbers are 1-based. */
export interface GitChangeLine {
  kind: ' ' | '-' | '+'
  text: string
  oldNo?: number
  newNo?: number
}

/** Whether a hunk or file goes into the next commit. */
export type GitIncluded = 'yes' | 'no' | 'partial'

/** One hunk of HEAD → working tree, in Git's clean form, with 3 lines of context. */
export interface GitChangeHunk {
  /** A hash of `oldStart` and the hunk's lines; unique within the file. */
  id: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: GitChangeLine[]
  included: GitIncluded
}

/** One changed file of `git.changes`. A rename is one entry covering both paths. */
export interface GitChangedFile {
  path: string
  oldPath?: string
  change: 'modified' | 'added' | 'deleted' | 'renamed' | 'conflict'
  kind: 'file' | 'symlink' | 'submodule'
  binary: boolean
  /** Set when the mode changed; such a change has no hunks of its own. */
  mode?: { old: string; new: string }
  /** Only the whole file can be included or left out (binary, link, submodule, mode, rename, too large, conflict, diverged, or bytes that may not round-trip). */
  wholeFileOnly: boolean
  /** The selection holds content that is neither HEAD nor HEAD plus some of these hunks, or was chosen against an older HEAD. */
  indexDiverged: boolean
  /** Listed without hunks: a side is over the size or line limit, or the answer already carries as many hunk lines as one answer holds. */
  tooLarge: boolean
  /** Changes whenever this path's HEAD entry, selection entries, working-tree content or the selection state change. */
  version: string
  hunks: GitChangeHunk[]
  included: GitIncluded
}

/** The selection a commit with `selection: { mode: 'chosen' }` takes. `untouched`: nothing chosen yet, so everything is included. */
export interface GitSelectionState {
  state: 'untouched' | 'chosen'
  token: string
}

/** `git.changes`' answer. */
export interface GitChangesResult {
  files: GitChangedFile[]
  selection: GitSelectionState
  /** More files changed than are listed. */
  truncated: boolean
}

/** `git.include` for one path: which hunks or lines (by index into `hunk.lines`) of it; neither means the whole file. */
export interface GitIncludeRequest {
  path: string
  version: string
  include: boolean
  hunks?: string[]
  lines?: Array<{ hunk: string; indexes: number[] }>
}

/** `git.include`'s answer for one path. */
export interface GitIncludeResult {
  path: string
  version: string
  included: GitIncluded
  selection: GitSelectionState
}

/** `git.revert`: which hunks or lines (by index into `hunk.lines`) of a file go back to HEAD; neither means the whole file (both paths of a rename). */
export interface GitRevertRequest {
  path: string
  version: string
  hunks?: string[]
  lines?: Array<{ hunk: string; indexes: number[] }>
}

/** `git.revert`'s answer: what to restore it by, until when its copy is kept (ms since the epoch), and the file's version now. */
export interface GitRevertResult {
  revertId: string
  keptUntil: number
  path: string
  /** The file's version after the revert; empty when it no longer differs from HEAD. */
  version: string
  /** Paths of a whole-file revert left as they were, and why, in a sentence. */
  left?: string
}

/**
 * `git.restoreReverted`'s answer. `changed`: the files are no longer what the revert left; nothing was written, and the
 * blob ids (the file now, and as kept) let the tab show the difference. `expired`: the kept copy is gone.
 */
export type GitRestoreRevertedResult =
  | { restored: true }
  | { restored: false; reason: 'changed' | 'expired'; currentBlob?: string; keptBlob?: string }

/** One revert `git.restoreReverted` can still put back. Times are ms since the epoch. */
export interface GitRevertedItem {
  revertId: string
  path: string
  oldPath?: string
  at: number
  keptUntil: number
  /** What was reverted, in a few words: `2 hunks of src/a.ts`. */
  summary: string
}

/** A proposed commit message; the user edits it before committing. */
export interface GitCommitSuggestion {
  message: string
  /** Part of the change was left out of what the model saw (too large, binary, too many files). */
  truncated: boolean
}

export interface GitPushOptions {
  /** The branch to send, also when HEAD is on another one by now; `git_branch_changed` when it is gone. Unset: the one checked out. */
  expectedBranch?: string
  /** Names the action so its live output reaches the caller and Cancel can find it. */
  operationId?: string
  /** The thread it is pushed from when that works in its project's folder, which names no thread itself. */
  originThreadId?: string | null
}

export interface GitCheckoutOptions {
  /** Names the action so its live output reaches the caller. A branch switch cannot be cancelled. */
  operationId?: string
  /** With uncommitted changes: `carry` them along (default) or `stash` them, switch and re-apply. */
  dirty?: 'carry' | 'stash'
}

export interface GitCheckoutResult {
  /** The changes were stashed and could not be re-applied cleanly, so the stash is kept. */
  stashKept?: boolean
}

/**
 * Which folder a Git mutation belongs to, as the daemon needs it. A thread working in its own
 * worktree names the thread (the daemon applies the thread rules there); any other folder names its project.
 */
export interface GitScope {
  projectId: string | null
  /** Set only when the folder is the thread's own ready worktree. */
  workspaceThreadId: string | null
  /**
   * That worktree's generation (`git.heads`): what was read of an older one is kept apart, and the service refuses a
   * read whose worktree has been rebuilt since (`workspace_changed`).
   */
  workspaceGeneration?: number
  /** A Retry's own number, on a read: a new one is never answered by a read already in flight, here or in the service. */
  attempt?: number
}

/** Why a Git change is refused (`thread_busy`), and its button's hint, while an agent works in the folder. */
export const AGENT_WORKING_MESSAGE = 'Wait until the agent finishes working in this folder.'

/** What the service says (`workspace_changed`) to a read whose thread worktree was rebuilt since the window looked it up. */
export const WORKSPACE_CHANGED_MESSAGE = "This thread's worktree was rebuilt since it was looked up. Look it up again."

/** The copy a Discard kept before it removed anything (`git.discard`'s `kept`). */
export interface GitKeptCopy {
  ref: string
  windowMs: number
  /** Where it is, for how long, and the command that brings a file back. */
  notice: string
  /** Paths that changed after the person pressed Discard, so they were left as they are: the line that names them. */
  left?: string
}

/** What a daemon Git mutation answers: the folder's fresh status, plus the action's own result. */
export type GitMutationResult<T extends object = object> = { status: GitStatusSnapshot } & T

export type GitPullStrategy = 'ff-only' | 'merge' | 'rebase'

export interface GitPullOptions {
  strategy?: GitPullStrategy
  /** Names the action so its live output reaches the caller and Cancel can find it. */
  operationId?: string
}

export interface GitFetchOptions {
  /** Names the action so its live output reaches the caller and Cancel can find it. */
  operationId?: string
}

export interface GitPullResult {
  result: 'up-to-date' | 'fast-forwarded' | 'merged' | 'rebased' | 'conflicted'
}

/**
 * What continuing a stopped merge, rebase, cherry-pick or revert came to: finished; stopped again on the next
 * conflict; or paused with nothing in conflict (an interactive rebase's `edit` or `break`, a failed `exec`).
 */
export interface GitContinueResult {
  result: 'done' | 'conflicted' | 'paused'
}

export interface GitFetchResult {
  behindBefore: number
  behindAfter: number
}

/**
 * What a quiet look at the branch's upstream found, without changing anything the person sees: how far HEAD
 * and the remote branch are apart on the remote now. `none` when there is nothing to look at (no branch, no
 * upstream, a shallow clone); `unreachable` when the remote did not answer or refused.
 */
export type GitUpstreamCheck =
  | { state: 'checked'; branch: string; head: string; ahead: number; behind: number; checkedAt: number }
  | { state: 'unreachable'; branch: string; head: string; reason: 'signed-out' | 'offline' | 'gone'; checkedAt: number }
  | { state: 'none' }

export type GitOperationKind = 'push' | 'pull' | 'fetch' | 'commit' | 'checkout' | 'clone'

export type GitOperationPhase = 'started' | 'integrating' | 'hook' | 'output' | 'progress' | 'done' | 'failed' | 'cancelled'

/**
 * What a long Git action reports while it runs. Sent only to the client that started it,
 * and never replayed: the request's own answer carries the outcome.
 */
export interface GitOperationEvent {
  /** Chosen by the client that started the action. */
  operationId: string
  kind: GitOperationKind
  /** The folder Git runs in. */
  path: string
  phase: GitOperationPhase
  /** On `started` and `integrating`: whether Cancel can stop it. `integrating` (a pull's merge or rebase) says it no longer can. */
  cancellable?: boolean
  /** On `output`: the new lines, redacted and each at most 500 characters. */
  lines?: string[]
  /** On `hook`: a hook has started, or has ended with `exitCode`. */
  hook?: { name: string; exitCode?: number }
  /** On `progress`: where a clone is. */
  progress?: CloneProgress
  /** On `failed`: Git's message, redacted. */
  message?: string
  /** On `failed`: the error code the request rejects with. */
  code?: string
  /** Milliseconds since the epoch. */
  at: number
}

/** Passed to a long GitService action to follow it and to stop it. */
export interface GitOperationOptions {
  /** Names the action for `cancelOperation` and in every event. */
  operationId?: string
  /** Only the client that started the action may cancel it. */
  owner?: string
  /** The action is cancelled when this aborts (the starting connection closed), while it still can be. */
  lifetime?: AbortSignal
  onEvent?: (event: GitOperationEvent) => void
}

export interface GitBranchOptions {
  /** Branch or commit to start from; the current HEAD when unset. */
  from?: string
  /** Switch to the new branch (default true). */
  checkout?: boolean
}

export interface GitDeleteBranchOptions {
  /** Delete even when the branch has commits no other branch has. */
  force?: boolean
}

export interface EditorInfo {
  /** Stable id, e.g. 'vscode', 'cursor', 'zed', 'files'. */
  id: string
  label: string
  kind: 'editor' | 'files'
  /** Set on an editor that can open a folder of another computer over its own SSH support. */
  remote?: true
  /** The app's own icon; omitted when unavailable. */
  iconDataUrl?: string
}

export interface BrowserState {
  url: string
  canGoBack: boolean
  canGoForward: boolean
  isLoading: boolean
}

export const PROJECT_SHELL_AGENT_ID = '__project-shell__'

export function isProjectShellAgentId(agentId: string): boolean {
  return agentId === PROJECT_SHELL_AGENT_ID || agentId.startsWith(`${PROJECT_SHELL_AGENT_ID}:`)
}

export interface ProjectTerminalTab {
  id: string
  /** null means the tab is pinned and visible from every chat thread. */
  ownerThreadId: string | null
  ptyId: string | null
  /** Working directory captured when this terminal session was created. */
  cwd?: string
  title: string
  exited: boolean
  /** The quick action that opened this terminal: its shell is started with it as its label (`PtyCreateRequest.label`). */
  quickAction?: string
  /**
   * A shell on this computer shown in a thread of another computer ("Local terminal"): it starts in this computer's
   * checkout of the thread's repository, or the home folder, and belongs to no thread.
   */
  local?: true
  /**
   * A terminal that was already running on the thread's computer when this window found it (`pty.list`). This window
   * shows it but did not start it: closing the tab here leaves it running there.
   */
  attached?: true
}
export type { PlatformRequestApi, PlatformRequestErrorShape, PlatformRequestMethod, PlatformResponse } from './platform'
