import { BOT_MESSAGE_ROW_PREFIX, botMessageKeyOfRow, isGroupTurnKey } from '../../../shared/bots/personal/botMessages'
import { THREAD_MESSAGE_KEY_PREFIX } from '../../../shared/bots/personal/jobs'
import { WAKE_LINE_PREFIX } from '../../../shared/bots/personal/wakes'
import type { BotActivationRow, BotStore } from '../store/BotStore'

/**
 * The chat turns no person started and no person waits on: a wake-up (`wake:`), a thread's notice (`job:`) or message
 * (`threadmsg:`), another bot's message (`botmsg:`, also one from the owner's own bot that runs as theirs: it runs
 * beside the owner's own chat) and news from a bot this bot messaged (`botnews:`). They may end silently
 * (`[SILENT]`). A question's default answer (`question:`) always says what it went with, so it is not one of them.
 */
const UNATTENDED_CHAT_KEYS = ['wake:', 'job:', 'botmsg:', 'botnews:', THREAD_MESSAGE_KEY_PREFIX] as const

export function unattendedChatTurn(row: Pick<BotActivationRow, 'lane' | 'idempotencyKey'>): boolean {
  return row.lane === 'chat' && UNATTENDED_CHAT_KEYS.some((key) => row.idempotencyKey.startsWith(key))
}

/**
 * The two places a bot's chat turns run, side by side, each one turn at a time on a thread of its own: the owner's
 * (`owner`, the home thread: their messages and taps, a question's default, a held call's result) and the notices'
 * (`notices`, the notices thread: `unattendedChatTurn`). A notice turn never holds the owner's place, so the owner's
 * message starts at once however busy the bot's threads keep it.
 */
export type ChatSide = 'owner' | 'notices'

export function chatSideOf(row: Pick<BotActivationRow, 'lane' | 'idempotencyKey'>): ChatSide {
  return unattendedChatTurn(row) ? 'notices' : 'owner'
}

/**
 * Which notices one turn takes in together (`BotEngine.noticeBatchInTx`): those that may act on the owner's threads (a
 * wake-up, a thread's notice or message: `acting`), or another bot's message (`botmsg`), whose handoff binds its own ask. A batch
 * never holds both, so it never gains a power one of its notices lacked. Undefined: not a notice.
 */
export type NoticeClass = 'acting' | 'botmsg'

export function noticeClass(row: Pick<BotActivationRow, 'lane' | 'idempotencyKey'>): NoticeClass | undefined {
  if (!unattendedChatTurn(row)) return undefined
  return row.idempotencyKey.startsWith('botmsg:') ? 'botmsg' : 'acting'
}

/**
 * Whether a turn speaks of its bot's own accord: a wake-up's or a thread's notice or message (`noticeClass`), or work
 * such a turn started. Its owner waits for no answer from it, so what it asks waits for them (`BotChatProjection.post`,
 * `BotChatMessage.aside`). `turn` reads the turn that started work.
 */
export function ownAccord(row: BotActivationRow, turn: (id: string) => BotActivationRow | undefined): boolean {
  const start = row.lane === 'run' && row.trigger.kind === 'work' ? turn(row.trigger.from) : row
  return start !== undefined && noticeClass(start) === 'acting'
}

/**
 * Bot messages can show their own replies live even though they run on the notices side; an answer to a chat Group never
 * does, as it is the Group's.
 */
export function hiddenChatActivity(row: Pick<BotActivationRow, 'lane' | 'idempotencyKey'>): boolean {
  const kind = noticeClass(row)
  return kind !== undefined && (kind !== 'botmsg' || isGroupTurnKey(row.idempotencyKey))
}

/** A notice that starts before the others that wait: a thread the bot started waits on it. */
export function fastNotice(row: Pick<BotActivationRow, 'trigger'>): boolean {
  return row.trigger.kind === 'manual' && row.trigger.fast === true
}

/** How long a chat turn's reply waits for the executor's final message before it posts without it (`BotEngine`). */
export const CHAT_REPLY_WAIT_MS = 5_000

/**
 * Whether a chat row is another chat turn's to answer, as chat turn `readerId` reads its pack. The row's turn is its
 * `activationId`, or for another bot's message (whose chat row carries none, `botMessageRowId`) the turn it started, and
 * for a thread's message (`threadMessageTurnOfRow`, whose row carries none either) the turn it started. That
 * turn answers it while it is queued or running, and when it ended done while its reply still waits for its final
 * message (`CHAT_REPLY_WAIT_MS`), unless `readerId` took it in itself (a notice its batch merged). One parked on a wall
 * or a question shows as before, so its question stays in view. Words said while a question is open are their own turn's
 * too, before it is queued (`BotStore.holdSpoken`). The owner's side and the notices' side run side by side
 * (`ChatSide`): without this, a notice turn that starts while the owner's turn runs reads the owner's message as
 * unanswered and acts on it too, and the other way round.
 */
export function chatRowAnsweredElsewhere(store: Pick<BotStore, 'activation' | 'activationByKey' | 'noticeTurnsAgain' | 'dispatch' | 'lastMainDispatch' | 'message' | 'now' | 'spokenWaitsFor'>, botId: string, readerId: string, row: { activationId?: string | null; sourceKey: string }): boolean {
  const id = turnOfRow(store, row)
  if (!id || id === readerId) return false
  // Said while a question was open: its own turn, not queued yet, reads it.
  if (store.spokenWaitsFor(botId, id)) return true
  const turn = store.activation(id)
  if (!turn || turn.lane !== 'chat' || !stillAnswering(store, turn)) return false
  return !(store.dispatch(readerId, 1)?.prompt.merged ?? []).includes(id)
}

const chatRowId = (row: { sourceKey: string }): string => row.sourceKey.startsWith('bm:') ? row.sourceKey.slice(3) : ''

/** The turn a chat row belongs to: the one that wrote it, or for a message from another bot or a thread the one it started. */
function turnOfRow(store: Pick<BotStore, 'activationByKey' | 'noticeTurnsAgain'>, row: { activationId?: string | null; sourceKey: string }): string | undefined {
  if (row.activationId) return row.activationId
  const rowId = chatRowId(row)
  const key = botMessageKeyOfRow(rowId)
  if (key) return store.activationByKey(key)?.id
  // A message whose turn failed is read by the turn it was given to again.
  const turn = threadMessageTurnOfRow(rowId)
  return turn && (store.noticeTurnsAgain(turn).at(-1) ?? turn)
}

/**
 * Whether a chat row holds words from outside that no turn of the bot's wrote: another bot's or a thread's message, or
 * Mousse's line on a thread or a pull request, whose title others may write. Only the recent chat shows its words
 * (`chatRowFromOutside` counts it there); every other part of a pack names it without them (`outsidePointer`).
 */
export function outsideChatRow(row: { activationId?: string | null; sourceKey: string; external: boolean }): boolean {
  return !row.activationId && (row.external || chatRowId(row).startsWith(BOT_MESSAGE_ROW_PREFIX))
}

/**
 * Whether a chat row a turn's pack hands it counts as outside (`BotActivationRow.readOutside`): an `outsideChatRow`, unless
 * the turn that a message started does not count itself.
 */
export function chatRowFromOutside(store: Pick<BotStore, 'activation' | 'activationByKey' | 'noticeTurnsAgain'>, row: { activationId?: string | null; sourceKey: string; external: boolean }): boolean {
  if (!outsideChatRow(row)) return false
  const id = turnOfRow(store, row)
  return !id || store.activation(id)?.readOutside !== false
}

function stillAnswering(store: Pick<BotStore, 'lastMainDispatch' | 'message' | 'now'>, turn: BotActivationRow): boolean {
  if (turn.status === 'queued' || turn.status === 'running') return true
  if (turn.status !== 'done' || !turn.endedAt) return false
  // Its reply (`bm_<id>_d<n>`) may post after it ended, once the executor's final message comes.
  const main = store.lastMainDispatch(turn.id)
  return main !== undefined && !store.message(`bm_${turn.id}_d${main.n}`) && Date.parse(store.now()) - Date.parse(turn.endedAt) < CHAT_REPLY_WAIT_MS
}

/** The prefix of a thread's message's chat row (`BotEngine.threadMessage`): `bm_wake_threadmsg_<thread>_<activation>`. */
const THREAD_MESSAGE_ROW_PREFIX = `${WAKE_LINE_PREFIX}threadmsg_`

/**
 * The turn a thread's message's chat row started, from the row's id (the row itself carries no turn). An activation id
 * is `act_<uuid>`, so it is what follows the last `_act_`. Undefined: not such a row.
 */
export function threadMessageTurnOfRow(rowId: string): string | undefined {
  if (!rowId.startsWith(THREAD_MESSAGE_ROW_PREFIX)) return undefined
  const cut = rowId.lastIndexOf('_act_')
  return cut >= THREAD_MESSAGE_ROW_PREFIX.length ? rowId.slice(cut + 1) : undefined
}
