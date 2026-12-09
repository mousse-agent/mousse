import type { BotTurnUsageRow } from '../store/BotStore'
import { contextCompactionPoint, settingCompactionPoint, type ContextSettings } from '../../../shared/settings'

/**
 * How long a bot's chat conversation may grow before it folds (docs/plans/bot-context.md §14). With chat epochs on, the
 * bot's home chat is one resumed runtime conversation per epoch: its first turn starts from a cleared context with the
 * base pack, every later turn appends a small delta and the owner's message, and the epoch ends (the next turn starts a
 * new one from the journal) when one of the rules in `chatEpochEnd` says so. It folds where a thread under the same
 * Compact context setting would compact (`settingCompactionPoint`): the owner's setting is the one knob, for bots as for
 * threads. The sizes come from what the runtime reported (`bot_turn_usage`), never from a character count, when it
 * reported anything.
 */

/** The recent chat a new epoch's base carries verbatim, in tokens; older rows are in the chat summary. */
export const BOT_CHAT_FOLD_TAIL_TOKENS = 4_000
/**
 * From this share of the fold point the digest of the coming fold (the model-written summary, prepared in the
 * background) is asked for, so it is usually ready when the epoch folds. A fold never waits for it.
 */
export const BOT_CHAT_DIGEST_LEAD = 0.9

export interface BotContextBudget {
  /** The whole prompt (system text, tools and conversation) at which the conversation folds; Infinity when unknown. */
  foldAt: number
}

/**
 * The budget of a bot chat's epoch. With Compact context on, it folds where a thread would compact under the same
 * setting (`settingCompactionPoint`: the owner's size, or Auto's point of the model's window once the window is known).
 * With it off, or with no setting to read, only at the model window's own limit (`contextCompactionPoint` of the window):
 * a conversation never grows past what the model can take. Infinity when none of these is known.
 */
export function contextBudget(input: { contextWindow?: number | null; context?: Pick<ContextSettings, 'compactionEnabled' | 'compactionTokens'> }): BotContextBudget {
  const window = input.contextWindow && input.contextWindow > 0 ? input.contextWindow : undefined
  const edge = window ? contextCompactionPoint(window) : undefined
  const point = input.context?.compactionEnabled ? settingCompactionPoint(input.context, window) : edge
  return { foldAt: point !== undefined && Number.isFinite(point) ? point : Infinity }
}

/** A bot chat's epoch as `bots.db` keeps it (`bot_memory_state`, key `chat_epoch`). */
export interface BotChatEpoch {
  /** Kept as each of its turns' `context_gen` in `bot_turn_usage`. */
  id: string
  startedAt: string
  instanceId: string
  model: string
  /** Started on a compact turn (`BotPromptProfile`): its base holds the short memory protocol. */
  compact?: true
  /** The journal rows up to here reached the conversation (in the base, a delta or a turn of the epoch). */
  deliveredSeq: number
  /** Rows up to `deliveredSeq` left out while another chat turn answered them (`answeredElsewhere`): a later update brings them. */
  inFlight?: number[]
  /** Older conversations skipped messages from other bots. Their next update carries the recent ones. */
  botMessageHistory?: true
  /** Where its recent chat started (`window_start_seq`) when its base was built. Absent: kept before this was noted. */
  windowStart?: number
  /** The chat activations whose turns ran in the epoch: their own rows are in the conversation. Newest last, bounded. */
  ran: string[]
  /** Which saved entries written outside the chat the conversation holds (ids and versions). */
  outsideMemory: string
  /** Estimated tokens of what the epoch's turns added, for a runtime that reports no sizes. */
  addedTokens: number
  /** When the newest job (the ledger, `bot_jobs`) the conversation holds last changed: later turns list only jobs changed after it. */
  jobsAt?: string
  /** The change counter of the open items (`items_rev`) the conversation holds: later turns list only items changed after it, outside it. */
  itemsRev?: number
  /**
   * The situation facts the conversation holds, by key, each as a signature of what it said: later turns send only the
   * facts that changed. Absent (an epoch kept before this was): the next turn sends them all.
   */
  situation?: Record<string, string>
  /** The signature of the list of Mousse tools usable now that the conversation holds: a later turn lists them only when it differs. */
  tools?: string
  /** Why it ended, once it did: the next turn starts a new epoch. */
  ended?: BotChatEpochEnd
}

/**
 * Why a new epoch starts: none yet, an earlier one ended (`failed`, `stopped`, `reload`, `cleared`, `compacted`, or
 * `resume_lost`: the runtime ran a turn in a new conversation instead of the epoch's), the model changed, or the
 * conversation reached its fold point (`full`).
 */
export type BotChatEpochEnd = 'none' | 'failed' | 'stopped' | 'reload' | 'cleared' | 'compacted' | 'resume_lost' | 'model' | 'full'

/**
 * The digest of the next fold: `ready` (prepared, and what it summarised is still the start of the chat), `coming` (one
 * is being written or can be asked for now), or `none` (no model call can write one now: the fold is deterministic).
 */
export type BotChatDigestState = 'ready' | 'coming' | 'none'

/**
 * Whether the epoch goes on: undefined (it does), why it ends, or `prepare`: it goes on and the digest of its coming fold
 * is asked for now.
 */
export type BotChatEpochVerdict = BotChatEpochEnd | 'prepare' | undefined

/**
 * Whether the bot chat's epoch goes on for the next turn: undefined, or why it ends. `turns` are the epoch's turns as
 * `bot_turn_usage` holds them, oldest first. The conversation's size is the whole prompt the last turn's last request
 * sent, as a thread's context is measured; with no report, the estimate the pack kept. It folds (`full`) once that
 * reaches the fold point (`contextBudget`), before the turn starts, as a thread compacts before its turn. From
 * `BOT_CHAT_DIGEST_LEAD` of the point a coming digest is asked for (`prepare`), so it is usually ready by then; a fold
 * without one uses the deterministic summary.
 */
export function chatEpochEnd(input: {
  epoch: BotChatEpoch | undefined
  selection: { instanceId: string; model: string }
  /** The turn is compact: an epoch started on the other profile ends, so its base's memory protocol matches. */
  compact?: boolean
  turns: readonly BotTurnUsageRow[]
  budget: (last: BotTurnUsageRow | undefined) => BotContextBudget
  /** Absent: `none`, so no digest is asked for. */
  digest?: BotChatDigestState
}): BotChatEpochVerdict {
  const { epoch } = input
  if (!epoch) return 'none'
  if (epoch.ended) return epoch.ended
  if (epoch.instanceId !== input.selection.instanceId || epoch.model !== input.selection.model) return 'model'
  if ((epoch.compact === true) !== (input.compact === true)) return 'model'
  // A runtime that compacted rewrote the conversation the epoch holds: the next turn starts again from the journal.
  if (input.turns.some((turn) => turn.compactions > 0)) return 'compacted'
  const last = input.turns.filter((turn) => typeof turn.lastPrompt === 'number').at(-1)
  const { foldAt } = input.budget(last)
  const size = last ? last.lastPrompt! : epoch.addedTokens
  if (size >= foldAt) return 'full'
  if (size >= foldAt * BOT_CHAT_DIGEST_LEAD && input.digest === 'coming') return 'prepare'
  return undefined
}
