import type { CounterScope } from '../../harness/counters'
import type { SpendScope } from '../../harness/spend'
import type { NeutralTool } from '../../harness/tools'
import type { PermissionMode } from '../../permissionMode'
import type { BotLane, BotModelPick, BotWorkModelName } from './definition'
import type { BotLook } from './look'
import type { BotSandboxPolicy, BotSandboxUnavailable } from './sandbox'
import type { BotFileScope } from './fileAccess'

/**
 * The contracts of a personal bot's authority (PR 6 §2 and §4). A bot activation's runs are held to
 * what its owner approved: the tools and roots of its grant, one count allowance, one active-time
 * deadline and one spend ledger shared by the main run and every consult. The bot engine
 * implements these; the locked runtimes (Claude Code's `PreToolUse` gate, Pi's `/pi/gate` and
 * `/pi/request`) and the Mousse MCP registry code against them. Types only, browser-safe.
 */

/** Which thread of an activation a turn runs on: the main thread, a context thread it consults, or a run's subagent. */
export type BotThreadRole = 'activation' | 'context' | 'subagent'

/**
 * The bot threads of a profile (`bots.db`). A turn on a bot thread binds with origin `bot`, ahead
 * of any lineage, so a consult never binds as `delegated`; that also covers steers and RunEngine
 * retries, which do not pass an origin themselves.
 */
export interface BotThreads {
  /** The thread's role, or undefined when it is not a bot thread. */
  roleOf(threadId: string): BotThreadRole | undefined
  /**
   * The bot a thread belongs to, by id and its name now, or undefined when it is no bot's: how a thread the bot started
   * and a message it sent are shown as the bot's ("use your threads"). With its look, which another computer shows as
   * its face. Never throws.
   */
  botOf?(threadId: string): { botId: string; name: string; look?: BotLook } | undefined
  /** The pick a project thread the bot starts runs on: the custom slot's, else its work's. */
  threadWorkModel?(botId: string, work: { slot?: string }): BotModelPick | null
  /**
   * The turn (activation) when it may start, message, stop or archive the owner's threads (a chat turn its owner's
   * message or tapped answer started, or a run). Undefined for any other turn, and for a subagent's turn on `threadId`
   * whose delegation is read-only. Never throws.
   */
  ownerTurn?(activationId: string, threadId?: string): Record<string, never> | undefined
  /** Whether the current bot turn may use this durable launch receipt. */
  ownerAskLaunchAllowed?(botId: string, activationId: string, key: string): boolean
  ownerAskRemoteAllowed?(key: string): boolean
  /**
   * Whether a message waiting on `threadId` (its request key) is for a saved ask that none of the runs `stopped` worked
   * on: a Stop of those leaves it waiting, and it runs after them.
   */
  waitsForItself?(threadId: string, requestKey: string, stopped: readonly string[]): boolean
  /**
   * The bot's chat thread (its home) for any of its threads (its chat, its work, a subagent, a consult): what it owns as
   * one bot, whichever turn made it (the scheduled jobs it made, the secrets its owner gave it). Undefined when the thread
   * is no bot's. Never throws.
   */
  homeOf?(threadId: string): string | undefined
  /**
   * Owner answers a bot relays (docs/plans/owner-answer-relay.md): the bot's chat keeps each binding, the owner's saved
   * answer to a question of one of their threads that the bot showed them. Absent: no bot relays.
   */
  ownerReplies?: OwnerReplyBindings
  /** Searches active personal bots and their owner-visible chat messages (`thread_search`). */
  searchBotChats?(query: string, limit: number, options?: { titlesOnly?: boolean }): BotChatSearchEntry[]
  /** Reads an active personal bot's owner-visible chat by `bot:<id>`, `bot:<name>`, or `mousse://bot/<id>` (`thread_read`). */
  readBotChat?(ref: string): BotChatTranscript | undefined
}

/** One hit from searching personal bots and their owner-visible chats. */
export interface BotChatSearchEntry {
  botId: string
  botName: string
  homeThreadId?: string
  matchType: 'bot' | 'message'
  messageId?: string
  author?: 'owner' | 'bot'
  at?: string
  snippet?: string
  updatedAt: string
}

/** An active personal bot's owner-visible chat, oldest first. */
export interface BotChatTranscript {
  botId: string
  name: string
  description: string
  homeThreadId?: string
  messages: Array<{ id: string; author: 'owner' | 'bot'; at: string; text: string }>
}

/**
 * An owner's answer, bound in their bot's chat to one question of one of their threads (or to every question of a card
 * of them, docs/plans/owner-answer-relay.md), checked for a turn.
 */
export interface OwnerReplyBinding {
  target: { threadId: string; requestId: string }
  /** One per question it answers, in the thread's order: one, or every question of a card. */
  answers: Array<{ questionId: string; answer: OwnerReplyAnswer }>
  /** The owner's saved message in the bot's chat. */
  messageId: string
  botName: string
}

/** Typed: the owner's saved words, exactly. Option: the id of the thread's option they tapped. */
export type OwnerReplyAnswer = { kind: 'typed'; text: string } | { kind: 'option'; optionId: string; label: string }

/** Where a binding stands: reserved by a call that has not recorded its outcome yet, delivered, or closed undelivered. */
export type OwnerReplyState =
  | { state: 'reserved'; key: string }
  | { state: 'delivered'; key: string; threadId: string; rowId?: string }
  | { state: 'closed'; key: string; reason: string }

export interface OwnerReplyBindings {
  /** The thread binding `ownerReply` of bot `botId` names, unchecked: where a call's reach is checked before it acts. */
  targetOf(botId: string, ownerReply: string): { threadId: string; requestId: string } | undefined
  /**
   * Binding `ownerReply` for the turn of `activationId`, or why it can't be relayed: the bot's own question that showed a
   * thread's question, answered by the owner in a message this very turn received, not forgotten, words only.
   */
  resolve(botId: string, activationId: string, ownerReply: string): OwnerReplyBinding | { refused: string }
  /** Where the binding stands, or undefined while it was never reserved. */
  stateOf(botId: string, ownerReply: string): OwnerReplyState | undefined
  /**
   * Reserves the binding for call `key`; once reserved it is never reserved again, under any key: its state says what
   * became of it. `rowId` names the thread's row before it is written, so Forget finds it after a crash before `record`.
   */
  reserve(botId: string, ownerReply: string, key: string, target: { threadId: string; requestId: string; rowId: string }): { fresh: true } | { fresh: false; was: OwnerReplyState }
  /** What became of a reserved binding: delivered to the thread (its transcript row), or closed with nothing delivered. */
  record(botId: string, ownerReply: string, outcome: { delivered: { threadId: string; rowId?: string } } | { closed: string }): void
}

/**
 * A picture a tool returned, or a file the bot handed its owner, waiting for the activation's next message. `source`: the
 * file it was copied from. `lost`: a handed file that was let go of, kept without its name after a Forget.
 */
export interface BotWaitingFile {
  name: string
  path: string
  kind: 'picture' | 'file' | 'lost'
  source?: string
  /** Identifies a file handed over again under a new name. */
  fileId?: string
}

export interface BotWaitingFiles {
  read(): readonly BotWaitingFile[]
  write(files: readonly BotWaitingFile[]): void
}

/**
 * One tool call as the gate sees it, after its native name was mapped (`nativeToolNames`). `own`:
 * every path the call names is in the runtime's own storage for this bot (Claude Code's saved tool
 * output, `claudeOwnFolders`), checked by the runtime's gate; such a file call needs no file access.
 */
export type NormalisedCall =
  /** `callId`: the runtime's id of this one call (Claude Code's tool-use id), the same at each of its checks. */
  | { kind: 'builtin'; tool: NeutralTool; nativeName: string; args: Record<string, unknown>; own?: true; callId?: string }
  | { kind: 'app'; tool: string; args: Record<string, unknown> }
  /** One of the owner's MCP tools: `server` is the grant's server id (its installation), `serverName` its name for chips. */
  | { kind: 'mcp'; server: string; tool: string; args: Record<string, unknown>; serverName?: string }
  | { kind: 'skill'; skill: string }

/**
 * One of the owner's MCP tools a bot's turn is offered: granted, and on a server set up for the whole profile now
 * (`BotMcp.offered`). Every call of it goes through Mousse, which checks it against the grant before the server sees it.
 */
export interface BotMcpTool {
  /** The name the turn sees: the relay's `<server>__<tool>` on Claude Code and Codex. */
  name: string
  /** The proxied name (`McpManager`'s provider name), which Pi's turn sees and every call runs by. */
  providerName: string
  /** The grant's pair: the server's id (its installation) and the tool's own name. */
  server: string
  tool: string
  serverName: string
  /** The hint the turn was offered; it is not part of a grant. */
  readOnlyHint?: boolean
  /** The server's own description, framed as third-party text (never instructions). */
  description: string
  inputSchema: Record<string, unknown>
}

/**
 * Why a call stops at a wall: the dispatch ends and the owner is asked. `waiting`: the activation
 * already waits for the owner's answer. `policy_unenforceable`: the tool has no mapping on this
 * runtime, or its containment is unproven here.
 */
export type WallReason =
  | { kind: 'tool'; tool: string }
  /**
   * A path outside the folders the bot may use. `folder`: the folder to ask for (`permission_ask` with `files`), set when
   * the owner can allow it; absent for a place no grant reaches (Git metadata, Mousse's protected places). `readOnly`: the
   * path is in a folder the bot may only read. `unavailable`: the granted folder that holds it is not there now.
   */
  | { kind: 'path'; tool: string; path: string; access: 'read' | 'write'; folder?: string; readOnly?: true; unavailable?: true }
  /**
   * A path the runtime would rewrite before opening (`~`, a variable): never checked, never an ask.
   * `home`: the owner's home folder, for a `~` or variable path; `full`: the path it stands for.
   */
  | { kind: 'path_form'; tool: string; path: string; home?: string; full?: string }
  /** A network path to this computer that can't be turned into the local path it means with certainty: never an ask. */
  | { kind: 'network_path'; tool: string; path: string }
  | { kind: 'skill'; skill: string }
  | { kind: 'mcp'; server: string; tool: string; serverName?: string }
  | { kind: 'waiting' }
  | { kind: 'policy_unenforceable'; tool: string; missing: string[] }
  /** The grant this turn runs under was revoked or replaced since the turn started. */
  | { kind: 'revoked' }
  /** The activation or its dispatch ended (stopped, deadline): nothing more runs. */
  | { kind: 'ended' }
  /**
   * The call hit a wall and the owner was asked (6c-2): the dispatch ends now. `permission` is
   * what was asked for, in plain words.
   */
  | { kind: 'escalated'; permission: string }
  /** The activation paused: earlier tool calls need the owner's check first (6c-2). */
  | { kind: 'paused' }
  /**
   * A destructive command under "Run commands" (`commandRisk`'s `rule`, in words `reason`): it waits for the owner's OK
   * for this command in this folder, or for "Full commands".
   */
  | { kind: 'command_needs_approval'; tool: string; command: string; cwd?: string; rule: string; reason: string }

/**
 * What the authority decides for one call (Bot Phase 1 §5.1.1). `wall` ends the dispatch: a chat
 * turn's missing permission, a budget, or the activation's state. `refused` is an unattended run's
 * missing permission: the call fails with `text` as its tool error, an ask (`askId`) waits for the
 * owner, and the dispatch carries on.
 */
export type BotCheck =
  | { ok: true }
  | { ok: false; wall: WallReason }
  | { ok: false; refused: { text: string; askId: string } }

/** A check that did not allow the call. */
export type BotCheckDenied = Exclude<BotCheck, { ok: true }>

/**
 * Called at every check that allows a call, whatever the runtime (Bot Phase 1 §5.8): the source of
 * live chips (`BotActivitySink.onAllowed`). Must not throw or block.
 */
export type BotAllowedObserver = (call: NormalisedCall) => void

/** Pi's read result metadata; absent bounds are never guessed when a read was truncated. */
export interface BotFileReadResult {
  truncated?: boolean
  firstLineExceedsLimit?: boolean
  outputLines?: number
}

/**
 * The foreground calls of a bot's chat turn that may take a while: the web, a bound service's read and the owner's MCP
 * tools (docs/bots.md, "Quick calls in the chat"). Each runs under a hard deadline of its own and within the turn's
 * total; its output is bounded, and a result that comes after its deadline is dropped. A call known to only read is
 * stopped at its deadline, or as soon as the owner writes, and says to hand the job to work. Any other call is never
 * stopped by the owner's message: it ends by itself within its deadline, and when the deadline cuts it after it was
 * sent, it is `uncertain`, never retried blindly.
 */
export interface BotQuickCalls {
  run<T extends { text: string; isError?: boolean }>(input: {
    /** The tool's name, for what the bot is told. */
    tool: string
    /** Known to only read when it starts: `web_search`, `web_fetch`, `secret_fetch`, an MCP tool `mcpReadOnly` says is. */
    readOnly: boolean
    /**
     * Whether it is still known to only read (an MCP tool's listing can change while it runs): a steer stops, and a
     * deadline answers `work_required` for, only a call read-only when it started and still now. Absent: always.
     */
    stillReadOnly?(): boolean
    /** The call's own stop (an explicit Stop, the turn's end). */
    signal: AbortSignal
    /** `deadlineAt` is the epoch-ms wall deadline for this call (`min(callMs, remainingTurnMs)` from start). */
    call(signal: AbortSignal, deadlineAt?: number): Promise<T>
  }): Promise<T | { text: string; isError: true; callState?: 'uncertain' }>
  /** An MCP tool is known to only read: its server says so (`readOnlyHint: true`) and its stored level is not asks first. */
  mcpReadOnly(tool: BotMcpTool): boolean
}

/** What a call of a chat turn that waits for its owner is given (`BotAuthority.waitsForOwner`). */
export interface BotOwnerWait {
  /** Aborted once the owner wrote in the chat (or had, unread): the call stops waiting, so the bot reads it. */
  personWrote: AbortSignal
  /** The owner answered request `requestId` after the call stopped waiting: a chat turn of its own is told `text`. */
  late(requestId: string, text: string): void
}

/**
 * A bot activation's authority over one turn, registered with the turn's app tools (never in the
 * run policy, which carries only `RunPolicy.authority`'s kind and digest).
 */
export interface BotAuthority {
  /** Only a message from the owner in private chat can select a previous worker. */
  workerChoice?: true
  /** Local service-read ledger, never serialized. Only main work and scheduled turns receive it.
   * The callback releases a reserved slot when a changed response folder makes the save unsafe.
   */
  secretFetch?(
    input: {
      callKey: string
      secret: string
      service: string
      args: Record<string, unknown>
      refusal?: string
      mask(text: string): string
    },
    run: (refuseWithoutCounting: () => void) => Promise<{ text: string; isError?: boolean }>
  ): Promise<{ text: string; isError?: boolean }>

  activationId: string
  /** The bot, for what is chosen per bot elsewhere (which of an extension's accounts it may use). */
  botId?: string
  role: BotThreadRole
  /** The activation's lane: `chat` for the bot's chat (its consults included), `run` for its work and scheduled runs. */
  lane?: BotLane
  /** A chat turn's own: its foreground calls that may take a while run within its budgets. Absent: no such limits. */
  quickCalls?: BotQuickCalls
  /**
   * Set on a chat turn of the bot's own (lane, turn kind and compiled grant digest, as one key): its runtime may run it on a
   * process kept warm between the chat's turns, reused only while this key and every launch input stay the same. Every call
   * is still checked against this turn's authority. Absent: the turn runs on a process of its own.
   */
  warm?: string
  /**
   * What this turn's commands run with, read on the bot's computer for the turn's entry and kind of launch
   * (`BotSandboxResolver`): open (the owner's ordinary launch), held (in the sandbox, with the network the owner set) or
   * unavailable (no command runs; the owner is shown why). Required, so no launch is built without it.
   */
  sandbox: BotCommandSandbox
  /** Granted built-ins (neutral names). */
  tools: ReadonlySet<NeutralTool>
  /** Granted Mousse app tools, by their app-tool name. */
  appTools: ReadonlySet<string>
  /** A turn in a chat Group: it is shown only the tools it holds, not every one a bot can ask for. */
  heldOnly?: true
  /** A turn in a shared chat Group (`!alone`): never routes to extensions or private credentials. */
  sharedGroup?: true
  skills: ReadonlySet<string>
  /** Every skill the owner has is this turn's too (skills are on by default): `skills` names none of them. */
  allSkills?: true
  /**
   * The installed extensions this turn holds (Mousse Extensions Rule 7): only their skills and MCP servers reach it, and
   * `allSkills` never includes an extension's skill. Absent: none.
   */
  extensions?: ReadonlySet<string>
  /** Whether a held extension is still connected and switched on now, read at every call of its skills or tools. */
  extensionLive?(extensionId: string): boolean
  /** Granted MCP tools, as `<server id>::<tool name>`. */
  mcp: ReadonlySet<`${string}::${string}`>
  /**
   * The granted MCP tools this turn is offered, on servers set up now. Read when the turn starts; every call is checked
   * again against `mcp` and the server as it is then. A chat turn on a runtime with `use_tool` is not listed them: it
   * reaches them through its catalogue (`tool_catalogue`, `use_tool`).
   */
  mcpTools?: readonly BotMcpTool[]
  /**
   * Mousse holds calls requiring the owner's answer; undefined means the ordinary call path. `invocationId`: the call's
   * row in the run's tool ledger, kept with a held card so crash recovery knows that row as this call's.
   */
  holdMcp?(tool: BotMcpTool, args: Record<string, unknown>, toolCallId?: string, invocationId?: string): { text: string; isError?: boolean } | Promise<{ text: string; isError?: boolean }> | undefined
  /**
   * Whether a call of `tool` asks the owner first now (Asks First and the tool's level read as they stand now), without
   * side effects: checked right before every unheld call is sent, so one that started to ask first while it connected
   * is not sent. Present on every bot turn, whether or not Asks First was on when it started (`holdMcp` may be absent).
   */
  mcpHeldNow?(tool: BotMcpTool): boolean
  /** A turn in a chat Group: asked right before a call goes out. What it says instead of the call is told to the bot. */
  beforeMcp?(tool: BotMcpTool): Promise<string | undefined>
  maskMcpArguments?(args: Record<string, unknown>): Record<string, unknown>
  /**
   * The bot's own folders: its files folder (`files`) and the activation's private scratch folder, both writable;
   * `roots` is empty (a bot has no folder beyond them). Null when it may touch no folder at all.
   */
  workspace: {
    roots: readonly string[]
    access: 'read' | 'write'
    scratch: string
    /** The roots it may change (per folder); absent: every root when `access` is `write`. */
    writeRoots?: readonly string[]
    /**
     * The bot's files folder, also one of `roots` and `writeRoots`: the working directory of a turn
     * on a runtime that asks before calls (Claude Code, Codex on the owner's entries).
     */
    files?: string
  } | null
  /**
   * The owner's file access for this bot on this computer (`BotFileAccess`), read on every call: what the bot may open
   * outside its own folders. Required, so no turn is built without it; a subagent's or provider's is never wider.
   */
  files: BotFileScope
  /** True while the activation waits for the owner's answer to a wall (`waiting_grant`). */
  waiting(): boolean
  /** Allowlist, path containment across the roots (real paths), skill and MCP identity, and the wait. */
  check(call: NormalisedCall): BotCheck
  /**
   * Whether `check` would allow `call` now, decided without side effects (no ask, no chip, no count): a call checked
   * once already is checked again with it right before it is sent.
   */
  allows?(call: NormalisedCall): boolean
  /**
   * One native call that stands for several neutral tools (Claude's `Glob`): allowed when any of
   * them passes. Decided without side effects, so a wall or an ask is raised once, only when all are refused.
   */
  checkAny?(calls: readonly NormalisedCall[]): BotCheck
  /** Pi alone: prepare a file call after the grant check, before charging it. Complete only calls that ran. */
  piFileCall?(tool: string, args: Record<string, unknown>): { refused: string } | { completed(success: boolean, read?: BotFileReadResult): void }
  /**
   * One Mousse app tool or MCP call of this turn, allowed, starts running now: the registry hands it to its handler, or
   * the relay or Pi's proxy to its server. Each call reaches this once, however many times it was checked before, so a
   * turn whose runtime counts no tool calls itself counts it here. Absent: nothing is counted here.
   */
  callRuns?(): void
  /**
   * Text from outside reaches the turn with this call: a connected tool's answer, or a memory row of what a tool said.
   * From then on the turn asks before it looks up a password.
   */
  readsOutside?(): void
  /** Keeps what waits for the activation's next message (pictures, files it handed over) where a restart finds it. */
  waitingFiles?: BotWaitingFiles
  /**
   * A call of this chat turn that waits for its owner's answer runs in here: until it returns the turn answers nothing,
   * so what the turn held back starts (`BotEngine.waitsForOwnerTurn`). Absent outside a chat turn.
   */
  waitsForOwner?<T>(wait: (owner: BotOwnerWait) => Promise<T>): Promise<T>
  /** The activation's request and tool-call counts: one atomic row, shared by its main run and consults. */
  counters: CounterScope
  time: ActiveTimeScope
  /**
   * The activation's token and USD ledger (`committed + reserved`, shared by its main run and
   * consults): the gateway's spend scope, so a turn hands it over as `TurnSpec.spend`. Null when
   * the bot has no token or USD limit.
   */
  spend: SpendScope | null
  /**
   * The `permission_ask` app tool (6c-2): the bot asks its owner for a permission it lacks. The dispatch
   * ends at the wall; the text is what the call returns. Absent: the turn cannot escalate.
   */
  escalate?(request: { permission: unknown; reason: string; toolCallId?: string }): string
  /**
   * What a call of a permission the turn lacks returns when the bot's grant holds it now (the owner allowed it after
   * the turn started): it is not asked for again. Undefined when the grant does not hold it. Absent: never held.
   */
  held?(permission: unknown): string | undefined
  /**
   * The `consult` app tool (6c-2), on activation threads only: asks the context thread `context`
   * and returns its final message. Absent on context threads (depth is 1).
   */
  consult?(request: { context: string; question: string; signal?: AbortSignal }): Promise<string>
  /** The context threads `consult` may name, by key and title. */
  contexts?: ReadonlyArray<{ key: string; title: string }>
  /**
   * The `subagent_*` app tools, on a run's main turn only: subagents of the work, each held to the work's permissions
   * and counted by the service. Absent on the chat, a consult and a subagent (depth is 1).
   */
  subagents?: BotSubagents
  /**
   * Why this turn holds the owner's threads ("use your threads") to reading only, for the words of a refused start,
   * message or Stop: `not_owner` (a chat turn no message or tapped answer of the owner started, such as the bot's first
   * message). Absent: the turn may act, or holds no thread tool at all.
   */
  threadsReadOnly?: 'not_owner'
  /**
   * The one saved ask this turn may act on the owner's threads for: a turn another bot's message started that handed
   * the bot that ask with the owner's tap (issue #2541). A start or message without that ask, a Stop, an archive and
   * scheduled-job changes are refused (`botAppToolRefusal`). Absent: `threadsReadOnly` decides.
   */
  threadsAsk?: string
  /**
   * The tools this turn holds that what started it may not call, each with what the bot is told (`BOT_TURN_KINDS`): a
   * chat turn is offered the same tools whatever started it, and a cell that says no is refused here, at the call.
   */
  turnRefusals?: ReadonlyMap<string, string>
  /**
   * How the turn reaches the tool catalogue (docs/plans/bot-context.md §15): `search` (Claude Code loads any listed tool
   * itself) or `use_tool` (Codex, Pi: the thread lists the core set and calls the rest through `use_tool`). Absent: none.
   */
  catalogue?: 'search' | 'use_tool'
  /** How the turn is prompted (`BotPromptProfile`): `compact` declares slim core tools on Pi. Absent: `full`. */
  promptProfile?: 'compact'
  /**
   * The catalogue groups whose power the owner switched off for this bot (`browser`, `threads`, ...), read now: an
   * answer that lists the groups leaves them out, as the system text does. Absent: none.
   */
  catalogueOff?(): ReadonlySet<string>
  /**
   * Why the turn may not use the app tool `tool` now (its grant was removed or replaced, this computer switched it off,
   * the activation ended), decided without asking anyone or showing a chip; undefined while it may. For a call that
   * waited (`thread_wait`), checked again before it returns anything.
   */
  stillHolds?(tool: string): string | undefined
}

/** A subagent of a bot's work, as the work reads it: its title, its model in plain words, where it is, and its result. */
export interface BotSubagentView {
  subagent: string
  model: string
  state: 'running' | 'done' | 'failed' | 'stopped'
  /** What it returned, framed as data from a subagent; only once it ended, and only when asked for. */
  result?: string
  /** Why it ended without a result, in plain words. */
  why?: string
}

/**
 * The work's handle on its subagents (`BotAuthority.subagents`). Every answer is plain text or a view for the model;
 * a refusal is `{ refused }` and starts nothing. The engine decides and counts, never the tool.
 */
export interface BotSubagents {
  /**
   * `model`: one of `model_list`' choices, already matched (`workModelChoice`), with its entry's sign-in now; absent, the
   * work's own model.
   */
  start(request: { title: string; brief: string; model?: { pick: BotModelPick & { instanceId: string }; name: BotWorkModelName }; toolCallId?: string }): Promise<{ started: BotSubagentView; note: string; lacks?: string[] } | { refused: string }>
  send(request: { subagent: string; message: string }): Promise<{ sent: BotSubagentView; note: string; lacks?: string[] } | { refused: string }>
  /** Until `subagent` (or, without one, every running subagent) ends, the turn ends, or `timeoutMs` passes. */
  wait(request: { subagent?: string; timeoutMs?: number; signal?: AbortSignal }): Promise<{ subagents: BotSubagentView[]; note?: string } | { refused: string }>
  /** One subagent with its result once it ended, or (without `subagent`) every one, without results. */
  result(request: { subagent?: string }): { subagents: BotSubagentView[]; note?: string } | { refused: string }
  /** A retry of the same tool call (`toolCallId`) answers as the first did and stops nothing more. */
  stop(request: { subagent: string; toolCallId?: string }): { stopped: BotSubagentView } | { refused: string }
  /**
   * For `model_list`: by entry, what a subagent there would run without (in the owner's words), or why it can't run
   * there, for what the work's turn holds now (the hold rule, `subagentHold`). An entry it would run on as the work does
   * is absent.
   */
  holdOn?(instanceIds: readonly string[]): Record<string, { lacks: string[] } | { refused: string }>
}

/** The active time of an activation's main dispatch, which its consults share. */
export interface ActiveTimeScope {
  /** Monotonic milliseconds; fixed when the main dispatch starts. */
  deadline(): number
  /** Aborts when the main dispatch ends, for any reason. */
  signal: AbortSignal
}

/** A turn's command sandbox (`BotAuthority.sandbox`). */
export interface BotCommandSandbox {
  policy: BotSandboxPolicy
  /** The bot's computer, by name, for what the bot and its owner are told. */
  computer: string
  /**
   * The launcher's sandbox failed to start for real (not a command's own failure): the engine marks it unavailable,
   * posts the owner's card and parks the work. Never throws.
   */
  startFailed?(unavailable: BotSandboxUnavailable): void
  /**
   * A command of Mousse's own runner (a secret command) whose sandbox failed to start for real: recorded against the
   * runner, not the turn's provider entry, with the owner's card and the work waiting for the runner.
   */
  runnerFailed?(unavailable: BotSandboxUnavailable): void
  /**
   * The policy of a command Mousse starts itself for this turn (`command_run`, `secret_run`, `watch_start`): its own runner's, probed
   * now, not the turn's provider's. One that can't start posts the owner's card too, unless `card` is false: the caller
   * posts its own (Mousse's runner keeping a background command, `BotSandboxCard.launch`).
   */
  runner(launch: 'work' | 'watcher' | 'secret', options?: { card?: boolean }): Promise<BotSandboxPolicy>
  /**
   * What a held command of Mousse's runner joins to share the bot's own sandbox network (Linux, network Blocked or
   * Public web; `BotLocalNetworks`), started now: the program and arguments it runs under. Undefined: a network of
   * its own. Throws, as a failed start, when the public web's relay can't start.
   */
  localNetwork?(policy: BotSandboxPolicy): Promise<{ enter: readonly string[] } | undefined>
}
