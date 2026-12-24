import type { AssistantMessage, Message } from '../../shared/transcript'
import type { ProviderDriverKind } from '../../shared/providerInstances'
import type { PermissionMode } from '../../shared/permissionMode'
import type { SkillsRegistrySnapshot } from '../../shared/integrations'
import type { ChatImageAttachment, ChatMode } from '../../shared/types'
import type { ToolCall } from '../../shared/transcript'
import type { AgentToolAccess } from '../agents/WorkspaceAccessPolicy'
import type { DelegationToolHost } from '../run/mcp/appTools/delegation'
import type { StreamingLlmTextEvent, StreamingLlmThinkingEvent, StreamingLlmToolEvent } from './turnEvents'
import type { ChildPreflight, ChildPreflightContext, SubagentRefusal } from '../run/policy/featureGates'
import type { PermissionPrompter } from './acp/permissions'
import type { TurnBudget } from './budget'
import type { DefinitionAuthority } from '../agentDefinitions/definitionGate'
import type { BotAuthority } from '../../shared/bots/personal/authority'
import type { ProviderRef } from '../run/types'

/**
 * Static capability manifest of a provider adapter (docs/run-engine/SPEC.md §13.2). Every key
 * has a reader outside `adapters/` (`CommandPolicy`, `policy/featureGates`); the
 * `capabilityReaders` test fails when a key gains no reader.
 */
export interface ProviderCapabilities {
  /** How a person's steer reaches a live turn (`DeliveryController`, `HarnessCaps.humanSteerMode`). */
  humanSteerMode: 'native' | 'cut_on_announce' | 'turn_end'
  /** How an agent's note or a subagent notice reaches a live turn (`DeliveryController`, `CommandPolicy.steerStrategy`). */
  agentNoticeDelivery: 'native_background' | 'tool_boundary'
  /** `CommandPolicy.stopStrategy`. */
  interrupt: boolean
  /** `featureGates.canUndoNatively` (Phase 6). */
  rollback: 'native' | 'none'
  /** `featureGates.forkStrategy` (Phase 6). */
  fork: 'native' | 'portable'
  /** `CommandPolicy.heartbeatToleranceMs`: sparse event streams get 6x the heartbeat window. */
  events: 'rich' | 'sparse'
  /** `featureGates.restoreMode` (Phase 6): weak containment restores the worktree's files only. */
  containment: 'strong' | 'weak'
  /** `featureGates.mcpAttachable` (Phase 5). */
  mcp: boolean
  /**
   * `featureGates.subagentTargetRefusal`. `enforced`: the adapter holds a read-only child to its policy (the
   * read-only tools only, no user MCP servers). `isolated_only`: it cannot hold a child to read-only, so it is refused
   * as the target of a read-only child and still runs every other one.
   */
  childPolicy: 'enforced' | 'isolated_only'
}

/**
 * The policy of a delegated child's turn (issue #142), absent for a thread that is not a subagent.
 * Every turn of a child carries it, first or resumed. `readOnly` is a child asked read-only
 * (`delegate_task` `readOnly`), which reads its parent's folder and must not change it; any other
 * child has every tool its parent has.
 */
export interface ChildTurnPolicy {
  readOnly: boolean
}

/** One provider turn, built by the `turn.start` executor from the thread's state. */
export interface TurnInput {
  runId: string
  attemptId: string
  threadId: string
  /** Project working directory; null for a thread without a project. */
  cwd: string | null
  /** Provider instance the turn runs on (SPEC §13.8); the harness gateway routed the turn by it. */
  instanceId: string
  /** Resolved model of the selection. */
  model: string
  /**
   * @deprecated Derived from `instanceId` (the pi-ai provider id of a `pi:<provider>` instance, the
   * driver's former provider name otherwise). Kept because transcripts, provider refs and the pi
   * loop still name providers this way; route by `instanceId`.
   */
  llmProvider: string
  /**
   * The thread or caller pinned `model`/`instanceId`. When false the selection is the configured
   * default for `mode`, and an adapter whose runtime resolves its own default is left to do so.
   */
  modelPinned: boolean
  mode: ChatMode
  /**
   * The permission mode the turn runs in: the binding's (the thread's mode, or the nearest stricter
   * one the instance can enforce). Each adapter enforces it with its runtime's own controls on every
   * turn.
   */
  permissionMode: PermissionMode
  /** Set when the thread is a delegated child; adapters apply it on every turn of the thread. */
  child?: ChildTurnPolicy
  /**
   * The provider started this turn itself (a background task finished and its runtime woke the
   * thread): the turn reads what the runtime is already doing and `prompt` is only the note shown in
   * the transcript. Set for runs with source `provider-continuation`.
   */
  continuation?: boolean
  /** Which turn the provider started this run is for, when it started several. */
  continuationId?: string
  /**
   * This attempt goes on with a turn whose provider request failed after the provider answered or a tool ran: the
   * runtime's session holds the turn up to that failure (the adapter said so with `TurnSink.sessionKept`), and `prompt`
   * is only a short note to continue. The adapter resumes that session at `nativeHistory`; it never starts a new one
   * with the turn's request in it.
   */
  continuesFailedRequest?: true
  /**
   * The admitted message was written by another thread's agent: no `/skill` mention in it loads a skill (only a
   * person invokes one). Runtimes that read mentions themselves (the pi loop) skip them for this turn.
   */
  fromAgent?: true
  /** Text of the admitted user message; prompt-based adapters send it as the turn's prompt. */
  prompt: string
  /** Ephemeral definition turn messages (absent on regular thread turns). */
  messages?: Message[]
  /** Number of images in prior turns of the active conversation (for provider image-sizing rules). */
  priorImageCount?: number
  /** Images of the admitted user message. */
  images?: ChatImageAttachment[]
  /**
   * Catalogue of this conversation's applets for the pi loop's system prompt, which already carries
   * the applet guidance; undefined when applets are off. A runtime with its own loop gets the
   * catalogue in its turn preamble and the guidance in its session instructions (`TurnBridge`).
   */
  appletInstructions?: string
  /**
   * Immutable `ChatMessage.id` of the latest model-delivered entry strictly before this turn
   * (`latestModelHeadEntryId`), or `null` when none exists (fresh chat or right after `/clear`).
   * Runtimes match their saved native session against this cursor instead of hashing transcript text.
   */
  headEntryId?: string | null
  /**
   * Bounded cold-restore prompt preamble (`sliceRecentExchanges`) used only when a runtime starts a
   * fresh session instead of resuming an existing one. Empty when none exists or when
   * `historyHandedOver` already prepended a transfer block to `prompt`.
   */
  priorHistory?: string
  /**
   * Latest durable attempt checkpoint for `(threadId, instanceId)` from `RunEngine.latestCheckpoint`,
   * so a runtime adopts a compacted replacement session ID published in SQLite even after a restart.
   */
  priorCheckpoint?: {
    sessionId?: string
    headEntryId?: string
    runtimeKey?: string
    nativeCutId?: string
    runStatus: 'completed' | 'interrupted' | 'uncertain'
  }
  /**
   * The orchestrator handed history over in the prompt this turn (a provider switch's handover,
   * which then stands in for the transcript and leaves `priorHistory` empty, or a fork's portable
   * handover of its parent): no native session the runtime kept for the thread may be resumed in
   * its place.
   */
  historyHandedOver?: boolean
  /**
   * Planning this turn's transfers failed, so the turn carries its raw history only: whether a native
   * session the runtime kept for the thread is still current (a fork's branch, with turns elsewhere
   * since) is unknown, and such a session is not resumed.
   */
  handoffUnplanned?: boolean
  /**
   * `ephemeral`: the turn runs in a session of its own, made for this turn and not kept for the
   * thread (an agent definition's turn, PR 4 §6); `messages` and `priorHistory` carry its whole
   * conversation. Only an `exact` runtime is given one (`TurnSpec.session`).
   */
  session?: 'thread' | 'ephemeral'
  /**
   * Nothing of the turn may stay on disk (a bot's turn in a chat Group): the runtime runs it in a session it does not
   * save, and resumes none. The turn brings all it needs. Antigravity has no such session: it saves its own copy, which
   * the owner accepted (docs/group-chats.md).
   */
  unwritten?: true
  /**
   * The turn's own instructions (an agent definition's system prompt): they replace the runtime's
   * default instructions or are appended to them. Only an `exact` runtime is given them.
   */
  instructions?: { text: string; placement: 'replace' | 'append' }
  /** Aborted by the orchestrator on Stop, effect timeout or shutdown. */
  signal: AbortSignal
}

/** See `TurnSink.status`. */
export type TurnStatus = 'waiting' | 'reasoning' | { command: string; end: () => void }

/**
 * Where an adapter reports what happened during a turn. The orchestrator forwards these into its
 * transcript and stream emitters; adapters never touch transcript state directly.
 */
export interface TurnSink {
  text(event: StreamingLlmTextEvent): void
  thinking(event: StreamingLlmThinkingEvent): void
  tool(event: StreamingLlmToolEvent): void
  nativeMessages?(messages: Message[]): void
  compaction(phase: 'start' | 'complete' | 'unchanged' | 'failed'): void
  /**
   * A failed provider request is tried again; `detail` says how many attempts there are and how long until this one
   * starts, when the runtime says. `noResponse`: the provider answered nothing in time.
   */
  retry(attempt: number, detail?: { maxAttempts?: number; delayMs?: number; noResponse?: boolean; cause?: string }): void
  /** The provider produced output; a context-overflow retry is no longer safe. */
  progress(): void
  /**
   * The turn is failing, and the runtime kept its own session as the failure left it, with what the provider answered
   * and every tool result: an attempt with `TurnInput.continuesFailedRequest` and the history as it is now continues it.
   * Said only by runtimes that can (Codex, Claude Code's live process), just before the adapter throws.
   */
  sessionKept?(): void
  /**
   * What the provider is doing while it shows nothing: `waiting`, it has the request; `reasoning`, the model reasons
   * and has shown none of it yet; `command`, the agent is done until that command, which went on in the background, ends
   * (`waiting` then says something goes on). `end` ends that wait and so the turn; the command runs on. Output
   * (`progress`) ends each.
   */
  status?(status: TurnStatus): void
  /**
   * A person is asked about the call `callId` (an approval or a question), and it waits for them; `false` once they
   * answered or the ask ended. While one waits, nothing is delivered into the turn (`DeliveryController`).
   */
  toolAwaiting?(callId: string, waiting: boolean): void
  /**
   * Token usage; the orchestrator adds it to the usage statistics, attributed to the latest
   * `providerMetrics` model.
   */
  usage(u: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    /** The price of what this report covers, when the runtime knows it. */
    costUsd?: number
    /**
     * How many model requests this report covers, when the runtime says (Claude Code: its distinct assistant messages;
     * Codex: its token updates). Absent where a report sums a whole prompt's requests without naming them (ACP).
     */
    requests?: number
  }): void
  /** The provider session reference, as soon as it is known and whenever it changes (§13.1 `nativeRef`). */
  providerRef(ref: ProviderRef): void
  /** Turn-level measurements from a runtime that reports them (may arrive on failure too). */
  providerMetrics(metrics: ProviderMetrics): void
  /** Live occupancy of the provider's context window. An empty report starts a new attempt. */
  contextWindow?(sample?: { used: number; size: number }): void
  /** Lines the runtime edited in the workspace. */
  lineEdits(lines: number): void
}

/** Measurements a vendor runtime reports for one turn. */
export interface ProviderMetrics {
  /** Model the runtime actually used, when it differs from the selected alias. */
  realModelName?: string
  totalResponseTimeMs: number
  totalTokensUsed?: number
  tokensPerSecond?: number
  /** Usage stored on the turn's assistant message in the canonical transcript. */
  usage?: AssistantMessage['usage']
  /** Prompt-side size of the runtime's own context after the turn, and its window when known. */
  context?: {
    input: number
    cacheRead: number
    cacheWrite: number
    contextWindow?: number
    modelName?: string
  }
  /**
   * The prompt cache the turn left: when its last request was answered, and the longest lifetime its
   * requests wrote (absent when they wrote none or the provider does not say).
   */
  promptCache?: { at?: number; ttlMs?: number }
  /**
   * The plan's usage windows as the runtime last reported them during the turn (Claude Code's rate-limit events,
   * Codex's rate-limit snapshot): how much of each is used, 0-100, and when it resets (epoch seconds). Absent when the
   * runtime reports none (Pi, an API key).
   */
  quota?: PlanWindowUse[]
  /**
   * The turn was to continue the runtime's saved conversation, and the runtime ran it in a new one instead (Claude Code
   * answered a resume with another session, Codex's resume gave another thread or failed). What the conversation held
   * is not in the new one, unless the turn's prompt carried the history. Not said of a turn given `TurnBridge.replacement`.
   */
  resumeLost?: true
}

/** How much of one plan usage window is used (`ProviderMetrics.quota`). */
export interface PlanWindowUse {
  /** The window as the runtime names it (`five_hour`, `seven_day`, `primary`, `secondary`). */
  kind: string
  usedPercent: number
  resetsAt?: number
}

/**
 * When the orchestrator offers queued messages to a live turn (`TurnDelivery.offer`):
 * - `mid_turn`: while the turn runs, as the provider's `humanSteerMode` / `agentNoticeDelivery` allow;
 * - `interrupt`: Send now: stop what runs and continue with the batch now. A person pressed it, or the batch holds
 *   a person's message and stopping what runs is cheap (the model only thinks or writes, or every running call only
 *   reads or waits), so the orchestrator sends it the same way with no click;
 * - `boundary`: the provider's own turn ended (`TurnDeliveryPort.atBoundary`): continue with the batch as its next turn.
 */
export type DeliveryTrigger = 'mid_turn' | 'interrupt' | 'boundary'

/** One queued message of a batch. */
export interface DeliveryMessage {
  messageId: string
  text: string
  images?: ChatImageAttachment[]
  /** A person's message (or one an agent sent as the person, or a person's answer to a question). */
  person: boolean
}

/** Messages a turn already took responsibility for under an earlier token (`TurnDeliveryPort.providerOwned`). */
export interface OwnedDelivery {
  token: string
  messages: readonly DeliveryMessage[]
}

/**
 * What the orchestrator offers a live turn. Every message in it is `dispatched` under `token` (`queue_messages`):
 * the adapter reports what became of it by that token, once (`TurnDeliveryPort`).
 */
export interface DeliveryBatch {
  readonly token: string
  readonly messages: readonly DeliveryMessage[]
  /** The text the model reads: the messages' texts, one per line (a voice chat's reply instruction, then takeaways, first). */
  readonly text: string
  readonly images: readonly ChatImageAttachment[]
  /** A person's message is in it. */
  readonly person: boolean
  /**
   * Messages the provider already owns in this turn and has not read (Pi's queue, a Claude `next` message): an
   * `interrupt` (or a provider that cuts) carries them into the same continuation, and reports each by its own token.
   */
  readonly owned: readonly OwnedDelivery[]
  /**
   * An `interrupt` Mousse sent by itself (a person's steer while stopping what runs is cheap), not a person's click. It
   * must not stop what the turn runs in the background: where only an interrupt of the whole turn would stop the calls,
   * and background agents or tasks run, the provider takes the batch at its next step instead.
   */
  readonly automatic?: true
  /**
   * Whether the offer may still go ahead, checked synchronously right before an irreversible step (a push, an
   * interrupt, an abort): false once the batch's rows left `dispatched`, the turn ended, or what the turn does now
   * no longer allows this trigger (a question, a compaction, a tool that started). False: report `rejected(token)`.
   */
  canProceed(): boolean
}

/** What an adapter registers to be offered queued messages (`TurnDeliveryPort.register`). */
export interface TurnDelivery {
  /** Never throws for a refusal: it reports `rejected(token)`. A throw counts as `rejected`. */
  offer(batch: DeliveryBatch, trigger: DeliveryTrigger): void | Promise<void>
}

/**
 * The turn's single delivery path (`DeliveryController`). The adapter registers its `offer`, and reports each batch's
 * fate strictly by its token. Reports for a token the turn does not hold change nothing.
 */
export interface TurnDeliveryPort {
  /** Registers the adapter's offer; returns the unregister. Nothing is offered before a registration. */
  register(delivery: TurnDelivery): () => void
  /**
   * The provider's own turn ended: the eligible messages are offered once more (`boundary`) through the same claim and
   * offer path. True when the adapter accepted a batch (it continues with it as the provider's next turn).
   */
  atBoundary(): Promise<boolean>
  /**
   * The provider took responsibility for the batch (queued it on its side). `until: 'turn_end'`: it takes it only when
   * its turn ends (a follow-up run, a prompt queued behind the running one); the message still waits, with Interrupt &
   * send, as a queued one does.
   */
  providerOwned(token: string, opts?: { until?: 'turn_end' }): void
  /**
   * The provider works on the batch now: its next output answers it, and it has shown none yet. For display only (the
   * message takes its place in the reply and no longer looks like it waits). Its fate is still open: a Stop or a failure
   * before that output hands it back as before.
   */
  taken(token: string): void
  /** The provider read the batch: it is written to the transcript once. */
  consumed(token: string): void
  /**
   * The provider refused or never received the batch: it is queued again. `until: 'turn_end'`: the provider can take
   * nothing more mid-turn; it waits for `atBoundary` (or Send now).
   */
  rejected(token: string, opts?: { until?: 'turn_end' }): void
  /** Whether the provider read the batch cannot be established (a cancel nobody confirmed). A person resends or dismisses it. */
  uncertain(token: string): void
  /** A Stop, and the provider confirmed it never read the batch: it waits for the person. */
  held(token: string): void
}

export interface TurnControl {
  /** Queued messages for the live turn (steers, agent notes, notices). */
  delivery: TurnDeliveryPort
  /** Liveness touch; the orchestrator throttles the store write. */
  heartbeat(): void
}

export interface TurnUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface TurnResult {
  text: string
  aborted: boolean
  modelName: string
  totalResponseTimeMs: number
  /** Absent when the runtime reports no token count. */
  totalTokensUsed?: number
  tokensPerSecond?: number
  usage: TurnUsage
  /** Prompt/tool material signature for context accounting (`recordLastTurnUsage`). */
  contextSignature: string
  /** Model key paired with `contextSignature`. */
  contextModelKey?: string
  /** Optional legacy field left unused by prompt-injected runtimes. */
  nativeMessages?: Message[]
  providerRef: ProviderRef
  /**
   * What the runtime announced of its Mousse MCP calls this turn, for a `drained_turn` bearer (PR 2
   * §2): `mousseCalls`, the calls to Mousse's server it announced (a runtime that names the server);
   * `toolCalls`, every tool call it announced (one that does not); `toolsSettled`, each of those
   * reached a terminal update from the runtime itself.
   */
  drain?: { mousseCalls?: number; toolCalls?: number; toolsSettled?: boolean }
  /**
   * The turn ended where the person cut it (Send now's interrupt aborted the steer's own request), or was opened for a
   * finished background task the runtime then never answered, so a turn with no text has no reply to show: the thread
   * gets no "Done." placeholder.
   */
  noReply?: boolean
  /**
   * A steer cut the turn and was read, and the model wrote nothing after it: the runtime closed the turn with a line of
   * its own (Claude Code's "No response requested."), so what the steer said was never answered.
   */
  steerUnanswered?: boolean
}

/**
 * What the daemon mints for a turn's tools (SPEC §13.1 `ToolHost`); runtimes reach Mousse's tools
 * over the Mousse MCP server (`AdapterHost.bridge`, SPEC §15). None comes from protocol input.
 */
export interface ToolHost {
  onPublishApplet?: (source: unknown) => unknown
  onReadApplet?: (args: Record<string, unknown>) => unknown
  delegation?: DelegationToolHost
  /** Daemon-minted episode capability. */
  toolAccess?: AgentToolAccess
  /**
   * Run Engine tool ledger (docs/run-engine/SPEC.md §12.6). `start` runs before a tool executes
   * and returns the invocation id (undefined skips the ledger for that call); `commit` or
   * `failed` follows once the outcome is known.
   */
  toolLedger?: {
    /** `idempotent`: the call's class says so (a bot gate's built-in); absent, the tool's name decides. */
    start(call: ToolCall, options?: { idempotent?: boolean }): string | undefined
    commit(id: string): void
    failed(id: string): void
  }
  /** Whether the turn's run is still its thread's active run; an app tool call after that is refused. */
  runActive?: () => boolean
  /**
   * A Mousse tool call as the registry will run it (`ToolRegistry.resolveCall`): its canonical name, the variant it is
   * and the arguments it runs with, or the refusal it gets. A runtime's gate judges that call, never the raw one.
   */
  resolveAppCall?: (name: string, args: Record<string, unknown>) => { name: string; variant: string; args: Record<string, unknown>; via?: 'use_tool' } | { refused: { text: string } }
  /**
   * A catalogue turn (`TurnBridge.threadCatalogue`): what the model is told instead of the runtime's own text when the
   * runtime refused a call before its gate (`ToolRegistry.catalogueAnswer`), or undefined to keep the runtime's text.
   */
  catalogueAnswer?: (name: string, kind: 'unknown' | 'arguments') => string | undefined
  /**
   * What hides the secrets the thread may use (and ones removed while it runs), read at each tool result: a runtime that
   * runs its own tools masks their results with it before its model sees them or its session file keeps them.
   */
  secretMasker?: () => ((text: string) => string) | undefined
}

/**
 * What a turn needs from the orchestrator besides its input: the tool host and the transcript
 * operations that stay with the transcript's owner. Provider clients are adapter dependencies
 * (constructor getters), not host fields, so the host stays provider-neutral.
 */
/** The preamble and history of a turn that runs in a new conversation (`TurnBridge.replacement`). */
export interface TurnReplacement {
  turnPreamble: string
  history: string
}

/**
 * What a runtime with its own loop is given of Mousse for one turn (PR 2 §2 `TurnBridge`), minted by
 * the harness gateway: the Mousse MCP server and the turn's bearer, the turn token a `per_call`
 * runtime stamps on each call, and the two instruction texts.
 */
export interface TurnBridge {
  /**
   * The Mousse MCP server and this turn's bearer (SPEC §15.2); null: attach nothing. `relay`: the MCP
   * relay (`mousse-relay`, same bearer) and its catalogue revision, when the turn attaches it.
   */
  mcp: { url: string; token: string; relay?: { url: string; revision: string } } | null
  /** Stamped on every Mousse call of a `per_call` runtime that tags calls by turn (Claude Code). */
  turnToken: string
  /**
   * Stable text the runtime applies as session instructions (Claude's system prompt append, Codex's
   * developer instructions, an ACP session's first prompt). A runtime that resumes a session made
   * with other text puts the new text in that turn's prompt.
   */
  sessionInstructions: string
  /** Prefixed to every prompt: loaded skills, the mode's instructions, the applet catalogue, usable tools. */
  turnPreamble: string
  /**
   * What stands in for `turnPreamble` and `TurnInput.priorHistory` when the runtime opens a new conversation instead of
   * going on in the thread's (its session is gone, or was opened with other session text). Absent: those two are right
   * for a new conversation too. Set for a bot's chat turn whose preamble holds only what is new (`PreparedBotTurn.replaced`).
   */
  replacement?(): TurnReplacement
  /** Discovery already prepared for the turn's project. The native runtime still applies live Settings. */
  skillsSnapshot?: SkillsRegistrySnapshot
  /** The binding's tool allow/deny list (`RunPolicy.tools`), when it has one. */
  toolPolicy?: { allow: string[]; deny?: string[] }
  /** The user's own MCP servers: attached by the runtime (`native`) or proxied by Mousse (`proxy`). */
  userMcp: 'native' | 'proxy'
  /** Answers the runtime's permission requests for this turn (the thread's questions). */
  permission?: PermissionPrompter
  /**
   * The thread's tool catalogue is on (`AppToolTurn.threadCatalogue`, docs/plans/local-tool-catalogue.md): a runtime that
   * takes its tools per turn (Pi) declares the core set only, and charges and answers the calls it refuses itself.
   */
  threadCatalogue?: true
  /**
   * A catalogue turn's texts as they are with the catalogue off: what a runtime sends instead when it learns only at
   * dispatch that the turn runs with no tool at all (a local model found `Chat only` when its list is read again), so
   * the text never names `tool_catalogue` or `use_tool` to a model that cannot call them.
   */
  catalogueOff?: { sessionInstructions: string; turnPreamble: string }
}

export interface AdapterHost {
  tools: ToolHost
  /** Minted by the gateway; absent when the caller gave the turn no app context. The pi loop, fed in process, ignores it. */
  bridge?: TurnBridge
  /**
   * The run's hard count budget (`budgets: 'hard'`), set by the gateway when the binding's policy
   * has a turn or tool-call limit. A runtime that declares `hard` asks it before every model request
   * and every tool call, and refuses the step it refuses.
   */
  budget?: TurnBudget
  /**
   * A definition run's authority over its tool calls (PR 4 §5a), checked before each call the
   * runtime's own tools would run. Set only by the gateway, from the turn's app context, which
   * takes it from the run's `AppToolTurn`: the Mousse MCP registry checks app and MCP tools against
   * that same object.
   */
  definition?: DefinitionAuthority
  /**
   * A bot turn's authority (PR 6 §4), checked before each call the runtime's own tools would run.
   * Set only by the gateway, from the turn's app context; the Mousse MCP registry checks app and
   * MCP tools against the same object.
   */
  bot?: BotAuthority
  /**
   * Fits images to the harness delivery policy (size, format). Set by the gateway; a runtime awaits it right before
   * it sends steer images, and falls back to the originals when it fails (`steerImages.ts`). Absent: images go as they are.
   */
  prepareImages?: (images: readonly ChatImageAttachment[]) => Promise<ChatImageAttachment[]>
  context: {
    /**
     * Commits the turn's reply (with metrics reported through `TurnSink.providerMetrics`) and
     * returns the immutable `ChatMessage.id` head cursor that the runtime stores for session resume.
     */
    headEntryIdAfterTurn(text: string, options?: { noReply?: boolean }): string | null
    /**
     * The current immutable `ChatMessage.id` head cursor without appending a reply. A runtime that
     * keeps its session after a stopped or failed turn records this cursor so the next turn resumes.
     */
    headEntryIdNow?(): string | null
  }
}

/** Per-model facts the orchestrator needs outside a turn (SPEC §13.1 `describe`). */
export interface ModelInfo {
  /**
   * `reported`: the runtime reports its context size and window (`ProviderMetrics.context`), so
   * Mousse shows a measured context gauge. `window`: the runtime reports how full its window is
   * while a turn runs (`TurnSink.contextWindow`), with no breakdown; Mousse shows it and does not compact
   * by it. `none`: the runtime owns its
   * context and publishes no window; Mousse shows no measurement rather than a fabricated one.
   */
  contextUsage: 'reported' | 'window' | 'none'
}

export interface ProviderAdapter {
  /** The driver kind this adapter implements; the harness gateway maps each instance to it. */
  readonly driver: ProviderDriverKind
  readonly capabilities: ProviderCapabilities
  /** Facts about `model`; adapters whose context Mousse measures itself (the pi loop) omit it. */
  describe?(model: string): ModelInfo
  /** The runtime is signed in and installed, so its models can be selected by default. */
  configured?(): boolean
  /**
   * The private folder a turn with no project runs in, for the runtimes that keep one per thread. Mousse records the
   * thread's snapshots there, so Undo works in it; a runtime without it has no per-thread folder to record.
   */
  standaloneWorkspace?(threadId: string): string | undefined
  /**
   * Issue #142: a check of the user's own setup before a child is created on this adapter, for
   * shared and isolated children alike. Returns why the child cannot be held to its policy (the
   * runtime's native subagents are enabled, or the user's setup can't be read), what the child runs
   * without (a notice: a read-only Codex child runs with the user's MCP servers off), or null. It
   * reads the setup and never changes it.
   */
  childPreflight?(context: ChildPreflightContext): Promise<ChildPreflight>
  /**
   * Runs one turn. Settling is the turn's terminal signal for every adapter: the vendor runtimes
   * resolve when their stream closes, so there is no separate "stream closed without a terminal
   * event" state to time out (a hung stream is caught by reconciler rule 2's heartbeat window).
   */
  startTurn(input: TurnInput, sink: TurnSink, ctl: TurnControl, host: AdapterHost): Promise<TurnResult>
  interrupt(ref: ProviderRef): Promise<'interrupted' | 'not_active'>
  /**
   * Stop reaches the provider's process for `threadId` and ends everything it still runs for the
   * thread (background agents and shells), even when no turn is live. Only adapters whose process
   * outlives a turn have it. Resolves `stopped` when there was a process to end.
   */
  stopThread?(threadId: string): Promise<'stopped' | 'not_active'>
  stopThreadAndWait?(threadId: string): Promise<'stopped' | 'not_active'>
  stopNativeHelpers?(threadId: string, tasks: ReadonlyArray<{ callId: string; taskId?: string }>): Promise<void>
  /**
   * Stops one background task the runtime runs for `threadId` (one it names in `LiveProcessHost.backgroundTasks` as
   * stoppable), leaving its process and other work running. Only adapters whose runtime can stop one task have it (Claude).
   */
  stopBackgroundTask?(threadId: string, taskId: string): Promise<'stopped' | 'not_active'>
  /**
   * Stops one helper the runtime started on its own inside a run of `hostThreadId` (its mirror thread's Stop), by the
   * runtime's agent id, and nothing else. Only adapters whose runtime can stop a single helper have it (Codex).
   */
  stopNativeHelper?(hostThreadId: string, agentId: string): Promise<'stopped' | 'not_active'>
  /** Whether the adapter keeps a process for `threadId` between turns now (Claude's live query). */
  hasLiveProcess?(threadId: string): boolean
  /**
   * Closes the process a bot's chat keeps warm on `threadId` between its turns (its bot was paused or deleted, or its
   * permissions or model changed); one running a turn closes when that turn ends. True when there was one.
   */
  releaseBotProcess?(threadId: string): boolean
  /**
   * SPEC §16.2 native fork: a new provider session branched from `ref` after `atTurnOrdinal`, or
   * null when the runtime cannot branch it (the fork then falls back to a portable handoff). Only
   * called when `featureGates.forkStrategy(caps)` is `native` and `ref` names a session.
   */
  /** `target`: the thread the fork belongs to (a runtime that keeps sessions per thread binds the new one to it). */
  forkSession?(ref: ProviderRef, atTurnOrdinal: number, target?: { threadId: string }): Promise<ProviderRef | null>
}
