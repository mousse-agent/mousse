import type { ShownApplet } from '../../../shared/applets'
import type { BotAuthority } from '../../../shared/bots/personal/authority'
import type { BotLane } from '../../../shared/bots/personal/definition'
import type { BindPolicy, ProviderSelection } from '../../../shared/harness/types'
import type { ChatImageAttachment } from '../../../shared/types'
import type { BotTurnPayload } from '../../run/types'
import type { SpokenOn } from '../../run/voiceAsk'
import type { ProviderMetrics } from '../../harness/adapter'
import type { CounterScope } from '../../../shared/harness/counters'

/**
 * What the `turn.start` executor asks of the bot engine (PR 6 §4 "Execution"). The payload names
 * an activation and a dispatch only; everything the turn runs with is rebuilt from `bots.db` here.
 */
export interface BotTurnDispatcher {
  /**
   * Re-reads the activation and dispatch, checks that the grant still holds, compiles the policy
   * and starts the dispatch's active time. A refusal cancels the queued run; nothing is sent.
   */
  prepare(payload: BotTurnPayload): PreparedBotTurn | { refused: string; code: string }
  /**
   * Reads again, now, what the dispatch's runtime check depends on (its policy facts), so
   * `prepare` decides on a fresh reading. Never throws.
   */
  refresh?(payload: BotTurnPayload): Promise<void>
  /** The dispatch's run ended (the executor saw it terminal); `text` is the final message, if any. */
  /** `messageId`: the thread's message holding `text` (`OrchestratorResponse.messageId`). */
  /** `unanswered`: a steer cut the turn and the model wrote nothing after it (`TurnResult.steerUnanswered`). */
  /** `written`: everything the turn wrote, its final message included, however it ended. */
  settle(payload: BotTurnPayload, outcome: { text?: string; messageId?: string; unanswered?: boolean; written?: readonly BotTurnWords[] }): void
  /** The bot's name when `threadId` is one of its threads: ordinary sends there are refused. */
  ownerOf(threadId: string): string | undefined
  /** The chat thread (home) of the bot `threadId` is one of, if it is a bot's: its chat replies' events are filtered. */
  homeOf?(threadId: string): string | undefined
}

export interface PreparedBotTurn {
  activationId: string
  dispatchN: number
  /** The trigger's text, sent as the turn's user message. */
  prompt: string
  /**
   * Optional async loader for small owner-attached raster images on a chat turn: returns the images to send inline
   * alongside the adjusted prompt text (keeping saved paths for tools/handoffs), or undefined when none are inlined.
   */
  inlineImages?(signal: AbortSignal): Promise<{ prompt: string; images: ChatImageAttachment[] } | undefined>
  /**
   * The bot's system text (who it is, its lane's rules, what its owner allows now): the turn's system prompt, which a
   * compaction keeps. Claude Code's is replaced by it; Codex takes it as developer instructions; Pi adds it to its own.
   */
  instructions?: string
  selection: ProviderSelection
  /** The binding's policy (`bind(…, {policy})`). */
  policy: BindPolicy
  authority: BotAuthority
  /**
   * The activation's counts as the turn's runtime charges them (its budget): `authority.counters`, noting that the
   * runtime counts its own model requests. Absent: the runtime charges `authority.counters`.
   */
  runtimeCounters?: CounterScope
  /** The activation's private scratch folder: the turn's working directory. */
  scratch: string
  /** The runtime produced model text, thinking or a tool call: its prompt reached the model. */
  modelOutput?(): void
  /**
   * Called on each event the model sends over the wire: its text, its thinking, a tool call it makes (a call's start).
   * Never for a tool's result or progress, which this computer produces. The internet monitor hears it
   * (`BotInternet.heard`). Must be cheap and must not throw.
   */
  received?(): void
  /**
   * The turn's runtime reported token usage (`TurnSink.usage`): one request, or the whole turn where the runtime sums
   * them. A main turn keeps it as a measurement in `bots.db` (`bot_turn_usage`); every turn (a consult's and a
   * subagent's too) adds what its runtime records none of itself to its activation's counts and spend. It never changes
   * the turn. `costUsd`: what the runtime says it cost, when it says; `requests`: how many requests it covers, when it
   * says.
   */
  usage?(usage: { input: number; output: number; cacheRead: number; cacheWrite: number; costUsd?: number; requests?: number }): void
  /** The turn's runtime reported its measurements (`TurnSink.providerMetrics`): context size, window, cache and plan use. */
  metrics?(metrics: ProviderMetrics): void
  /** Skill ids the turn may list and load. */
  skills: readonly string[]
  /**
   * Checked again right before the turn binds, after its runtime was set up: what was checked when it was prepared (its
   * work running, its grant and revision, its delegation), with the policy compiled now. A refusal fails the turn before
   * anything is sent. Set for a work's subagent.
   */
  beforeBind?(): { policy: BindPolicy } | { refused: string; code: string }
  /**
   * The thread's history holds other work: the run of the main dispatch before this one. The turn then runs only as
   * every run there did (`BotEngineHost.workerCompatible`), checked before its history is prepared, once it is bound,
   * and right before its runtime is reached. Otherwise it fails, and nothing of the history is sent
   * (`bot_worker_changed`, or `binding_stale` for a change found last).
   */
  workerPredecessorRunId?: string
  /**
   * `none`: the first dispatch of a run, on a new thread that must have no history.
   * `cleared`: the first dispatch of a chat activation, on the home thread, whose context the engine
   * has just cleared (`clearConversationContext`): the transcript stays, the native context is empty.
   * `thread`: a continuation or a consult, on the thread's own history.
   */
  history: 'none' | 'cleared' | 'thread'
  /** The turn answers in a chat Group: its runtime keeps no session of it on disk (`TurnInput.unwritten`). */
  unwritten?: true
  /** The activation's lane: the owner's chat on the home thread, or a run. */
  lane?: BotLane
  /** A chat turn: the applets its chat shows, oldest first, whichever thread of the bot published them. */
  chatApplets?(): ShownApplet[]
  /** A chat turn the owner's message (or tapped answer) started: when it was taken. The turn's logged wait counts from it. */
  askedAt?: string
  /** The context pack for this dispatch (bot-context.md §5), placed in the turn's preamble. */
  preamble?: string
  /** A chat turn the owner spoke (voice chat), and on which device: its Mousse tools include the voice settings tools. */
  spoken?: SpokenOn
  /**
   * Whether the turn's conversation already holds this list of Mousse tools usable now (a later turn of a running chat
   * epoch): the turn's preamble then leaves the list out. A list it does not hold is recorded as held for the next turn.
   */
  usableToolsHeld?(names: readonly string[]): boolean
  /**
   * What the turn starts with when its runtime opens a new conversation instead of going on in the thread's (`history`
   * `thread`, a chat turn or continued work): the preamble with the current pack in place of `preamble` and the
   * thread's history. `historyFrom`: of a continuation, when its activation began; only the thread's messages since then
   * go with it. It may be called again for a retry.
   */
  replaced?(): { preamble: string; historyFrom?: string }
  /**
   * What reaches the turn while it runs (a main dispatch only): the owner's notes to running work, and, after the
   * runtime compacted the turn's context, the memory pack and the job's brief again. The orchestrator offers it to the
   * runtime as a steer, at the next safe point; a runtime that cannot take one leaves it for the dispatch's end.
   */
  steer?: BotTurnSteer
}

/**
 * How long a note waits for a compaction the runtime started inside the turn and never reported ended: past it, the
 * steer goes in anyway (a compaction takes a minute or two).
 */
export const BOT_COMPACTION_HOLD_MS = 3 * 60_000

/** A finished text of a bot's turn: a row of its thread, which its owner could read as it was written. */
export interface BotTurnWords {
  /** The thread's message. */
  messageId: string
  text: string
  /** When its first words came. */
  since: string
  /** The turn ended in the middle of it. */
  cut?: true
}

/**
 * The engine's side of a bot turn's steer (`PreparedBotTurn.steer`). Nothing in it widens the turn's grant: it adds
 * text to the conversation and nothing else. Taken text is delivered at least once, usually once: `accepted` marks it
 * read, `handedBack` puts it back to wait, and whatever the turn never reported read waits for the dispatch's end and
 * goes with the continuation, marked as a possible repeat (the model may have read it before the turn ended).
 */
export interface BotTurnSteer {
  /** The runtime takes steers into this turn (the orchestrator wired it): a note reaches it while it runs. */
  attached(): void
  /** What waits to go in now, without taking it. */
  peek(): string | undefined
  /** Takes what waits: its text, the token it is accepted or handed back by, and whether a voice chat's message is in it. */
  take(): { text: string; token: string; spoken?: SpokenOn } | undefined
  /** The model read what `token` names: delivered, once. `written`: what the turn had written by then. */
  accepted(token: string, written?: readonly BotTurnWords[]): void
  /** The runtime could not give it to the turn: it waits again. */
  handedBack(token: string): void
  /** The runtime compacted the turn's context: the memory pack and the job's brief go in again at the next safe point. */
  compacted(): void
  /** The runtime starts (`true`) or ends compacting the turn's context: a note waits for it (`work_note` says so). */
  compacting?(active: boolean): void
  /** Calls `listener` whenever what waits may have changed (a note came, a compaction asks for the pack again). */
  onChange?(listener: () => void): () => void
}

/** The abort reason of a bot dispatch that ended at a wall (PR 6 §5): its run ends `bot_wall`. */
export class BotWallAbort extends Error {
  readonly botWall = true
  constructor(message = 'bot_wall') {
    super(message)
    this.name = 'BotWallAbort'
  }
}

/**
 * The abort reason of a dispatch ended to change its model (`use_model` with scope
 * `now`, Bot Phase 1 §5.6): the wall-abort path with no wall. It continues on the same thread.
 */
export class BotReloadAbort extends BotWallAbort {
  readonly botReload = true
  constructor() {
    super('bot_reload')
    this.name = 'BotReloadAbort'
  }
}

/**
 * The abort reason of work that ran out of room (`BotEngine.budgetEnd`): a wall whose turn hands back what it had, the
 * reply it finished last when it was cut right after a tool call (`stoppedReplyText`).
 */
export class BotRoomAbort extends BotWallAbort {
  readonly botRoom = true
  constructor() {
    super('bot_out_of_room')
    this.name = 'BotRoomAbort'
  }
}

export function isBotWallAbort(reason: unknown): boolean {
  return reason instanceof BotWallAbort || (Boolean(reason) && typeof reason === 'object' && (reason as { botWall?: unknown }).botWall === true)
}

/** Whether a bot turn was cut because its work ran out of room (`BotRoomAbort`). */
export function isBotRoomAbort(reason: unknown): boolean {
  return reason instanceof BotRoomAbort || (Boolean(reason) && typeof reason === 'object' && (reason as { botRoom?: unknown }).botRoom === true)
}
