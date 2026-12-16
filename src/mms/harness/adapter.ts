import type { AssistantMessage, Message } from '../../shared/transcript'
import type { ProviderDriverKind } from '../../shared/providerInstances'
import type { PermissionMode } from '../../shared/permissionMode'
import type { SkillsRegistrySnapshot } from '../../shared/integrations'
import type { ChatImageAttachment, ChatMode } from '../../shared/types'
import type { ToolCall } from '../../shared/transcript'
import type { AgentToolAccess } from '../agents/WorkspaceAccessPolicy'
import type { BrowserExecutionBinding } from '../orchestrator/browser'
import type { DelegationToolHost } from '../run/mcp/appTools/delegation'
import type { StreamingLlmTextEvent, StreamingLlmThinkingEvent, StreamingLlmToolEvent } from './turnEvents'
import type { NativeMessageCheckpoint } from '../orchestrator/nativeContext'
import type { ChildPreflight, ChildPreflightContext, SubagentRefusal } from '../run/policy/featureGates'
import type { PermissionPrompter } from './acp/permissions'
import type { TurnBudget } from './budget'
import type { DefinitionAuthority } from '../agentDefinitions/definitionGate'
import type { BotAuthority } from '../../shared/bots/personal/authority'
import type { ProviderRef } from '../run/types'
import type { SteerDelivery } from '../run/CommandPolicy'

/**
 * Static capability manifest of a provider adapter (docs/run-engine/SPEC.md §13.2). Every key
 * has a reader outside `adapters/` (`CommandPolicy`, `policy/featureGates`); the
 * `capabilityReaders` test fails when a key gains no reader.
 */
export interface ProviderCapabilities {
  /**
   * How steer text reaches a live turn; read by `CommandPolicy.steerStrategy`.
   * - `native`: the text joins the live turn without cancelling in-flight work (a running tool
   *   call finishes; the model sees the text at its next step). Only this lets reconciler rule 4
   *   deliver a delegation notice into a live run (SPEC §14.3).
   * - `interrupt_restart`: delivered by interrupting the turn and resuming or restarting the
   *   session with the text as a new user message; a tool call in flight is cancelled.
   * - `queue_only`: the text waits for the turn to end.
   */
  steer: 'native' | 'interrupt_restart' | 'queue_only'
  /**
   * `CommandPolicy.steerDelivery`: when this adapter reports a tool call. `announce`: before it runs (a person's steer
   * waits from the announcement); `start`: when it starts; `none`: the adapter has not adopted the hold, and a steer
   * cuts in at once as before. Setting an adapter back to `none` is the per-provider rollback.
   */
  steerBoundary: 'announce' | 'start' | 'none'
  /**
   * `CommandPolicy.steerReleaseWindow`: on a `start` provider, how long a held steer still waits after the last tool's
   * result when the model shows nothing (spike S4: twice the largest gap seen between a result and the next start of
   * the same response, plus 100 ms). `null` on other providers, and on a `start` provider whose gap was never
   * measured: a held steer there waits for the provider's own turn to end (strict release), whatever the setting.
   */
  steerSettleMs: number | null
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
  /** `featureGates.handoffDelivery` (Phase 6). */
  historyInjection: 'native' | 'prompt'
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
  /** Active pi-ai transcript, ending with the admitted user message. */
  messages: Message[]
  /** Generated compaction memory for the active transcript. */
  contextSummary?: string
  /**
   * Images of the admitted user message. Transcript-native adapters (pi) already carry them in
   * `messages`; prompt-based adapters send them with the prompt.
   */
  images?: ChatImageAttachment[]
  /**
   * Catalogue of this conversation's applets for the pi loop's system prompt, which already carries
   * the applet guidance; undefined when applets are off. A runtime with its own loop gets the
   * catalogue in its turn preamble and the guidance in its session instructions (`TurnBridge`).
   */
  appletInstructions?: string
  /**
   * Prior turns serialised for prompt injection (`nativeAgentHistory`, ending before the admitted
   * user message). Read by adapters whose `historyInjection` is `prompt`; a compaction during the
   * turn hands back a fresh copy (`RecoveredContext.nativeHistory`).
   */
  nativeHistory?: string
  /**
   * The orchestrator handed history over in the prompt this turn (a provider switch's handover,
   * which then stands in for the transcript and leaves `nativeHistory` empty, or a fork's portable
   * handover of its parent): no native session the runtime kept for the thread may be resumed in
   * its place.
   */
  historyHandedOver?: boolean
  /**
   * Planning this turn's handoffs failed, so the turn carries its raw history only: whether a native
   * session the runtime kept for the thread is still current (a fork's branch, with turns elsewhere
   * since) is unknown, and such a session is not resumed.
   */
  handoffUnplanned?: boolean
  /**
   * `ephemeral`: the turn runs in a session of its own, made for this turn and not kept for the
   * thread (an agent definition's turn, PR 4 §6); `messages` and `nativeHistory` carry its whole
   * conversation. Only an `exact` runtime is given one (`TurnSpec.session`).
   */
  session?: 'thread' | 'ephemeral'
  /**
   * The turn's own instructions (an agent definition's system prompt): they replace the runtime's
   * default instructions or are appended to them. Only an `exact` runtime is given them.
   */
  instructions?: { text: string; placement: 'replace' | 'append' }
  /** Aborted by the orchestrator on Stop, effect timeout or shutdown. */
  signal: AbortSignal
}

/**
 * Where an adapter reports what happened during a turn. The orchestrator forwards these into its
 * transcript and stream emitters; adapters never touch transcript state directly.
 */
export interface TurnSink {
  text(event: StreamingLlmTextEvent): void
  thinking(event: StreamingLlmThinkingEvent): void
  tool(event: StreamingLlmToolEvent): void
  /** The adapter's live native transcript after each append (crash-safe checkpointing). */
  nativeMessages(messages: Message[], checkpoint?: NativeMessageCheckpoint): void
  compaction(phase: 'start' | 'complete' | 'unchanged'): void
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
   * and has shown none of it yet. Output (`progress`) ends either.
   */
  status?(status: 'waiting' | 'reasoning'): void
  /**
   * A person is asked about the call `callId` (an approval or a question), and it waits for them; `false` once they
   * answered or the ask ended. Such a call is not a foreground tool: a person's steer does not wait for it, it answers it.
   */
  toolAwaiting?(callId: string, waiting: boolean): void
  /**
   * The provider's own turn ended inside the Mousse turn (Pi's `turn_end`, Codex's `turn/completed`) and no tool
   * runs: a held steer goes in natively, as the next provider turn, with no cut. Holds until the next model output,
   * tool event or provider turn (`providerTurn`). `false`: the provider's next request started (Pi's `turn_start`, a
   * retry or a compaction), so the boundary is over.
   */
  boundary?(at?: boolean): void
  /**
   * The provider began another turn of its own inside the Mousse turn (a Codex `turn/start` accepted, an ACP prompt
   * or a Cursor run sent): the boundary `boundary()` reported is over, so a steer now cuts or waits again.
   */
  providerTurn?(): void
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
  /**
   * A drained steer reached a runtime that keeps its own transcript. The orchestrator appends it
   * to the canonical transcript and acknowledges the drained queue items. (The pi loop reports
   * steers through `nativeMessages` instead.)
   *
   * `token` names the drain (`TurnControl.drainSteerEntry`): only that drain's queue items are
   * acknowledged, after the text and their ids are saved, so another drain still outstanding stays
   * unread. A token this turn does not know, or already accepted, changes nothing. Without a token,
   * every drained item is acknowledged, which is right only while one drain is outstanding.
   */
  steerAccepted(text: string, token?: string): void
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
   * is not in the new one, unless the turn's prompt carried the history.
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

export interface TurnControl {
  /** Pending steer text for the live turn, or undefined. */
  drainSteer(): string | undefined
  /**
   * Hands back text `drainSteer` returned that the turn could not take (its result had already
   * arrived): it becomes the next turn instead of being lost. Optional for adapters that never refuse a steer.
   */
  returnSteer?(text: string, token?: string): void
  /**
   * `drainSteer` with a token naming this drain, for a provider that takes steers asynchronously and may
   * hand back several: `returnSteer(text, token)` then restores what that drain took and nothing else.
   * `cut`: the drain holds a person's message, which the model must read now. A provider whose own steer
   * waits for the current reply or command to end cuts the reply instead and continues with the text.
   * `images`: the images the drained messages carry, in order, for a provider whose steer can take them; one that
   * cannot sends the text alone. The orchestrator keeps them with the drain, so the transcript shows them either way.
   */
  drainSteerEntry?(opts?: { expect?: SteerDelivery | SteerDelivery[] }): { text: string; token: string; cut?: boolean; forced?: boolean; images?: ChatImageAttachment[]; note?: string } | undefined
  /**
   * The note for the model a cut of drain `token` carries (`steerCutNote`), from the turn's calls open now; undefined
   * when none is open. `drainSteerEntry` puts the note of the drain's own moment at the end of `text` (and in `note`):
   * an adapter that sends the drain later (after preparing images, moving subagents) swaps it for this one, so it names
   * the calls that are open when the steer goes in.
   */
  steerNote?(token: string): string | undefined
  /**
   * What a drain now would do, without taking anything; undefined when nothing is pending
   * (docs/design/steer-and-interruptions.md §2.2). An adapter on the hold (`steerBoundary` not `none`)
   * calls it on its poll and drains only with `drainSteerEntry({ expect })` for the delivery it can make:
   * with `expect`, a drain takes nothing unless the decision at that moment is one of them. `forced` on a
   * drain: Send now asked for it, and the adapter stops the running tool. `holdGeneration` names the hold
   * a Send now click was shown for.
   */
  peekSteer?(): { delivery: SteerDelivery; holdGeneration?: number } | undefined
  /**
   * The check at dispatch: called right before the adapter sends the cut for the drain `token`, after any
   * await. False: a foreground tool is known or the release window is open, so the adapter hands the drain
   * back with `returnSteer(text, token)`, and the hold resumes in the same generation. A forced drain may always cut.
   */
  mayCut?(token: string): boolean
  /**
   * The provider took the drain `token` names. Nothing is saved or acknowledged until
   * `TurnSink.steerAccepted(text, token)`. Until then the drain can still be handed back with
   * `returnSteer`, and it is restored whole; once accepted, a hand-back is ignored.
   */
  steerTaken?(token?: string): void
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
  /**
   * Complete native active transcript after the turn. Empty for prompt-injected runtimes: their
   * reply reaches the canonical transcript through `AdapterHost.context.nativeHistoryAfterTurn`.
   */
  nativeMessages: Message[]
  providerRef: ProviderRef
  /**
   * What the runtime announced of its Mousse MCP calls this turn, for a `drained_turn` bearer (PR 2
   * §2): `mousseCalls`, the calls to Mousse's server it announced (a runtime that names the server);
   * `toolCalls`, every tool call it announced (one that does not); `toolsSettled`, each of those
   * reached a terminal update from the runtime itself.
   */
  drain?: { mousseCalls?: number; toolCalls?: number; toolsSettled?: boolean }
  /**
   * The turn ended where the person cut it (Send now's interrupt aborted the steer's own request), so a turn with no
   * text has no reply to show: the thread gets no "Done." placeholder.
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
  /** Per-turn trusted browser binding. */
  browser?: BrowserExecutionBinding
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

/** One compaction of the thread's transcript: the compacted context to (re)send. */
export interface RecoveredContext {
  messages: Message[]
  contextSummary?: string
  /** `TurnInput.nativeHistory` recomputed from the compacted transcript. */
  nativeHistory: string
}

/**
 * What a turn needs from the orchestrator besides its input: the tool host and the transcript
 * operations that stay with the transcript's owner. Provider clients are adapter dependencies
 * (constructor getters), not host fields, so the host stays provider-neutral.
 */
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
     * Compacts the thread's transcript after a context-overflow failure. Returns the compacted
     * active transcript to retry with, or null when it cannot (compaction disabled or a no-op, or
     * the turn already had side effects the host knows about).
     */
    recoverOverflow(): RecoveredContext | null
    /**
     * Pre-turn compaction for a runtime that measures its own context: compacts when the last
     * measured usage of `provider:model` (or the transcript estimate) crosses the configured
     * threshold. Returns the compacted context, or null when nothing changed.
     */
    prepareNativeContext(provider: string, model: string): RecoveredContext | null
    /**
     * The user's compaction threshold in tokens, for a runtime that compacts its own session (most
     * of its context is tool calls and results Mousse's transcript never holds). Absent when
     * compaction is off or set to the model's maximum: the runtime keeps its own default.
     */
    compactionTokens?: number
    /** The user turned compaction off: the runtime clears nothing from its context ahead of an overflow. */
    compactionOff?: true
    /**
     * Appends the turn's reply (with the metrics reported through `TurnSink.providerMetrics`) to
     * the canonical transcript, once, persists it and returns the serialised history the runtime
     * fingerprints for session resume (`commitConversation`).
     */
    nativeHistoryAfterTurn(text: string): string
    /**
     * The serialised canonical history as the next turn will see it, without appending a reply. A
     * runtime that resumes a native session fingerprints it after a stopped turn, so the next turn
     * can resume.
     */
    nativeHistoryNow?(): string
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
