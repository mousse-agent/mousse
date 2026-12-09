import { THREAD_MESSAGE_KEY_PREFIX } from '../../../shared/bots/personal/jobs'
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
export type NoticeClass = 'acting' | 'botmsg' | 'work-reply'

export function noticeClass(row: Pick<BotActivationRow, 'lane' | 'idempotencyKey'>): NoticeClass | undefined {
  if (!unattendedChatTurn(row)) return undefined
  if (row.idempotencyKey.startsWith('job:work-reply:')) return 'work-reply'
  return row.idempotencyKey.startsWith('botmsg:') ? 'botmsg' : 'acting'
}

/** Bot messages can show their own replies live even though they run on the notices side. */
export function hiddenChatActivity(row: Pick<BotActivationRow, 'lane' | 'idempotencyKey'>): boolean {
  const kind = noticeClass(row)
  return kind !== undefined && kind !== 'botmsg'
}

/** A notice that starts before the others that wait: a thread the bot started waits on it. */
export function fastNotice(row: Pick<BotActivationRow, 'trigger'>): boolean {
  return row.trigger.kind === 'manual' && row.trigger.fast === true
}

/**
 * Whether the chat rows of `rowActivationId` are another chat turn's to answer, as `readerId` reads its pack: a chat
 * turn of the bot that is queued or running and that `readerId` did not take in itself (a notice its batch merged). One
 * parked on a wall or a question shows as before, so its question stays in view. The owner's side and the notices'
 * side run side by side (`ChatSide`): without this, a notice turn that starts while the owner's turn runs reads the
 * owner's message as unanswered and acts on it too.
 */
export function chatRowAnsweredElsewhere(store: Pick<BotStore, 'activation' | 'dispatch'>, readerId: string, rowActivationId: string): boolean {
  if (rowActivationId === readerId) return false
  const row = store.activation(rowActivationId)
  if (!row || row.lane !== 'chat' || (row.status !== 'queued' && row.status !== 'running')) return false
  return !(store.dispatch(readerId, 1)?.prompt.merged ?? []).includes(rowActivationId)
}
