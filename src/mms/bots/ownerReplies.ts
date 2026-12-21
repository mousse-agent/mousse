import type { OwnerReplyBinding, OwnerReplyBindings, OwnerReplyState } from '../../shared/bots/personal/authority'
import type { BotQuestionRow, BotStore } from './store/BotStore'

/**
 * Owner answers a bot relays (docs/plans/owner-answer-relay.md), bots.db's side. A binding is the bot's own chat question
 * that showed the owner one question of a thread (`BotQuestionSpec.relay`), or a card of several, and the owner's saved
 * answer to it: a tap on one of its options, a reply to its bubble, or a card's answers sent at once (`answer_message`).
 * Where each binding stands is kept in `bot_memory_state`, under `owner-reply:<question id>`: reserved before the
 * thread's question is settled, then delivered or closed. A binding is reserved once, under any call key.
 */

const STATE_KEY = 'owner-reply:'

/**
 * What the state row holds: the binding's state, the owner's message it carried, whether Forget reached the thread
 * (`forgotten`), and whether it is to (`forgetPending`: the bot's chat or history is going, so its source is gone).
 */
type StoredState = OwnerReplyState & { messageId?: string; forgotten?: true; forgetPending?: true; row?: { threadId: string; rowId: string } }

/** The thread row a binding's words were (or may have been) written to: the delivered one, or the one a reservation named. */
function rowOf(stored: StoredState): { threadId: string; rowId: string } | undefined {
  if (stored.state === 'delivered' && stored.rowId) return { threadId: stored.threadId, rowId: stored.rowId }
  return stored.state === 'reserved' ? stored.row : undefined
}

const NOT_A_BINDING = (id: string) => `${id} is no question of yours that showed your owner a thread's question. Nothing was sent.`
const FORGOTTEN = 'Your owner asked you to forget that answer. Nothing was sent.'
const MISMATCHED = 'Your owner\'s answers don\'t match that card\'s questions. Nothing was sent.'
const WITH_FILES = 'Your owner\'s answer has files with it, and only words are passed on as theirs. Ask them to answer in words, or tell the thread yourself. Nothing was sent.'

export class OwnerReplies implements OwnerReplyBindings {
  constructor(
    private readonly store: BotStore,
    private readonly botName: (botId: string) => string | undefined
  ) {}

  /** The bot's question `id` when it showed the owner a thread's question. */
  private bound(botId: string, id: string): (BotQuestionRow & { spec: { relay: NonNullable<BotQuestionRow['spec']['relay']> } }) | undefined {
    const question = this.store.question(id)
    if (!question || question.botId !== botId || question.lane !== 'chat' || !question.spec.relay) return undefined
    return question as BotQuestionRow & { spec: { relay: NonNullable<BotQuestionRow['spec']['relay']> } }
  }

  targetOf(botId: string, ownerReply: string): { threadId: string; requestId: string } | undefined {
    const relay = this.bound(botId, ownerReply)?.spec.relay
    return relay ? { threadId: relay.threadId, requestId: relay.requestId } : undefined
  }

  resolve(botId: string, activationId: string, ownerReply: string): OwnerReplyBinding | { refused: string } {
    const question = this.bound(botId, ownerReply)
    if (!question) return { refused: NOT_A_BINDING(ownerReply) }
    const { relay } = question.spec
    const answer = question.answer
    if (question.status !== 'answered' || !question.answerMessage || !answer || answer.by !== 'owner')
      return { refused: 'Your owner has not answered that question in your chat. Wait for their answer; nothing was sent.' }
    if (answer.redacted) return { refused: FORGOTTEN }
    const message = this.store.message(question.answerMessage)
    if (!message || message.botId !== botId || message.author !== 'owner') return { refused: 'Your owner\'s answer to that question is gone. Nothing was sent.' }
    // The exact row this turn received: an answer is passed on only by the turn it started (or joined).
    if (message.activationId !== activationId) return { refused: 'Pass your owner\'s answer on in the turn their answer started. Nothing was sent.' }
    // One that joined the turn while it ran counts once the turn has read it (its note applied, `answeredOwnerMessageOf`).
    if (this.store.get('SELECT 1 FROM bot_work_notes WHERE from_message = ? AND activation_id = ? AND applied_at IS NULL', message.id, activationId))
      return { refused: 'Your owner\'s answer reached this turn after it started, and you have not read it yet. Read it first; nothing was sent.' }
    if (this.forgotten(botId, message.id)) return { refused: FORGOTTEN }
    const target = { threadId: relay.threadId, requestId: relay.requestId }
    const botName = this.botName(botId) ?? botId
    // A card of several questions: every one answered with one Send, each a tap or words kept exactly as typed.
    if (relay.parts) {
      if (message.attachments?.length) return { refused: WITH_FILES }
      const card = answer.card
      if (!card || card.length !== relay.parts.length) return { refused: 'Your owner has not answered every question of that card. Wait for their answer; nothing was sent.' }
      const answers: OwnerReplyBinding['answers'] = []
      for (const [index, part] of relay.parts.entries()) {
        const given = card[index]
        if (given?.questionId !== part.questionId) return { refused: MISMATCHED }
        if (given.choice !== undefined) {
          const option = part.options.find((entry) => entry.label === given.choice)
          if (!option || !part.choices.includes(given.choice)) return { refused: 'An option your owner tapped is not one the thread offered. Nothing was sent.' }
          answers.push({ questionId: part.questionId, answer: { kind: 'option', optionId: option.id, label: option.label } })
        } else if (given.text?.trim()) answers.push({ questionId: part.questionId, answer: { kind: 'typed', text: given.text } })
        else return { refused: MISMATCHED }
      }
      return { target, answers, messageId: message.id, botName }
    }
    if (answer.tapped || answer.choice !== undefined) {
      const option = relay.options.find((entry) => entry.label === answer.choice)
      if (!option) return { refused: 'The option your owner tapped is not one the thread offered. Nothing was sent.' }
      return { target, answers: [{ questionId: relay.questionId, answer: { kind: 'option', optionId: option.id, label: option.label } }], messageId: message.id, botName }
    }
    if (message.attachments?.length) return { refused: WITH_FILES }
    if (!message.text) return { refused: FORGOTTEN }
    return { target, answers: [{ questionId: relay.questionId, answer: { kind: 'typed', text: message.text } }], messageId: message.id, botName }
  }

  stateOf(botId: string, ownerReply: string): OwnerReplyState | undefined {
    const stored = this.stored(botId, ownerReply)
    if (!stored) return undefined
    const { messageId: _messageId, forgotten: _forgotten, forgetPending: _pending, row: _row, ...state } = stored
    return state
  }

  reserve(botId: string, ownerReply: string, key: string, target: { threadId: string; requestId: string; rowId: string }): { fresh: true } | { fresh: false; was: OwnerReplyState } {
    return this.store.db.transaction((): { fresh: true } | { fresh: false; was: OwnerReplyState } => {
      const was = this.stateOf(botId, ownerReply)
      if (was) return { fresh: false, was }
      const messageId = this.store.question(ownerReply)?.answerMessage ?? undefined
      // Where its words will be written, before they are: a Forget after a crash before `record` still finds them.
      const value: StoredState = { state: 'reserved', key, row: { threadId: target.threadId, rowId: target.rowId }, ...(messageId ? { messageId } : {}) }
      this.store.run('INSERT INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?)', botId, `${STATE_KEY}${ownerReply}`, JSON.stringify(value))
      return { fresh: true }
    })
  }

  record(botId: string, ownerReply: string, outcome: { delivered: { threadId: string; rowId?: string } } | { closed: string }): void {
    const stored = this.stored(botId, ownerReply)
    if (!stored || stored.state !== 'reserved') return
    // A Forget that reached the row while it was reserved stays done (or to do).
    const kept = { ...(stored.messageId ? { messageId: stored.messageId } : {}), ...(stored.forgotten ? { forgotten: true as const } : {}), ...(stored.forgetPending ? { forgetPending: true as const } : {}) }
    const next: StoredState = 'delivered' in outcome
      ? { state: 'delivered', key: stored.key, threadId: outcome.delivered.threadId, ...(outcome.delivered.rowId ? { rowId: outcome.delivered.rowId } : {}), ...kept }
      : { state: 'closed', key: stored.key, reason: outcome.closed, ...kept }
    this.store.run('UPDATE bot_memory_state SET value = ? WHERE bot_id = ? AND key = ?', JSON.stringify(next), botId, `${STATE_KEY}${ownerReply}`)
  }

  /**
   * The thread rows of delivered answers whose owner message was forgotten since, not yet blanked there; `done` marks them
   * blanked. A binding left reserved (Mousse stopped before it recorded the delivery) counts by the row it named: its
   * words may be there. Forget runs in bots.db, the rows are the threads': this carries it over (after a Forget, and at
   * startup).
   */
  forgottenDeliveries(): { rows: Array<{ botId: string; ownerReply: string; threadId: string; rowId: string }>; done: (botId: string, ownerReply: string) => void } {
    const rows: Array<{ botId: string; ownerReply: string; threadId: string; rowId: string }> = []
    for (const row of this.store.all(`SELECT bot_id, key, value FROM bot_memory_state WHERE key >= '${STATE_KEY}' AND key < 'owner-reply;'`)) {
      const stored = parse(row.value)
      const target = stored && !stored.forgotten ? rowOf(stored) : undefined
      if (!stored || !target) continue
      const botId = String(row.bot_id)
      if (stored.forgetPending || !stored.messageId || this.forgotten(botId, stored.messageId))
        rows.push({ botId, ownerReply: String(row.key).slice(STATE_KEY.length), ...target })
    }
    return {
      rows,
      done: (botId, ownerReply) => {
        const stored = this.stored(botId, ownerReply)
        if (stored) this.store.run('UPDATE bot_memory_state SET value = ? WHERE bot_id = ? AND key = ?', JSON.stringify({ ...stored, forgotten: true }), botId, `${STATE_KEY}${ownerReply}`)
      }
    }
  }

  /**
   * The bot's chat or its history is going (a wipe of its history, a reset, a purge): each delivered answer is marked to
   * leave the threads it reached (`forgottenDeliveries` takes it), and each binding not used yet is closed, so none is
   * relayed once its source is gone.
   */
  forgetAllOf(botId: string): void {
    this.store.db.transaction(() => {
      for (const row of this.store.all(`SELECT key, value FROM bot_memory_state WHERE bot_id = ? AND key >= '${STATE_KEY}' AND key < 'owner-reply;'`, botId)) {
        const stored = parse(row.value)
        if (stored && rowOf(stored) && !stored.forgotten && !stored.forgetPending)
          this.store.run('UPDATE bot_memory_state SET value = ? WHERE bot_id = ? AND key = ?', JSON.stringify({ ...stored, forgetPending: true }), botId, String(row.key))
      }
      for (const row of this.store.all("SELECT id FROM bot_questions WHERE bot_id = ? AND lane = 'chat' AND json_extract(spec_json, '$.relay.requestId') IS NOT NULL", botId))
        this.store.run('INSERT OR IGNORE INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?)', botId, `${STATE_KEY}${String(row.id)}`, JSON.stringify({ state: 'closed', key: '', reason: 'forgotten' } satisfies StoredState))
    })
  }

  /** How many delivered answers of `botId` are still to leave the threads they reached. */
  undoneOf(botId: string): number {
    return this.store.all(`SELECT value FROM bot_memory_state WHERE bot_id = ? AND key >= '${STATE_KEY}' AND key < 'owner-reply;'`, botId)
      .map((row) => parse(row.value))
      .filter((stored) => stored && rowOf(stored) && stored.forgetPending && !stored.forgotten).length
  }

  /** The bots' questions still open that show a thread's question: `requestId`'s, or every one. */
  openRelays(requestId?: string): Array<{ botId: string; questionId: string; requestId: string }> {
    return this.store.all(`SELECT bot_id, id, json_extract(spec_json, '$.relay.requestId') AS request_id FROM bot_questions
      WHERE lane = 'chat' AND status IN ('open', 'moved_on') AND json_extract(spec_json, '$.relay.requestId') IS NOT NULL
      AND (? IS NULL OR json_extract(spec_json, '$.relay.requestId') = ?)`, requestId ?? null, requestId ?? null)
      .map((row) => ({ botId: String(row.bot_id), questionId: String(row.id), requestId: String(row.request_id) }))
  }

  /** Withdraws an open question that shows a thread's question; false when it was no longer open. */
  withdraw(questionId: string): boolean {
    return this.store.run("UPDATE bot_questions SET status = 'withdrawn', answered_at = ?, next_at = NULL WHERE id = ? AND status IN ('open', 'moved_on')", this.store.now(), questionId) > 0
  }

  /** Whether the owner forgot message `messageId`: its journal row is redacted, or the row itself is gone. */
  private forgotten(botId: string, messageId: string): boolean {
    if (!this.store.message(messageId)) return true
    try {
      return Boolean(this.store.get("SELECT 1 FROM bot_journal WHERE bot_id = ? AND source_key = ? AND redacted_at IS NOT NULL LIMIT 1", botId, `bm:${messageId}`))
    } catch {
      // A journal that can't be read can't say the words may go: as forgotten.
      return true
    }
  }

  private stored(botId: string, ownerReply: string): StoredState | undefined {
    const row = this.store.get('SELECT value FROM bot_memory_state WHERE bot_id = ? AND key = ?', botId, `${STATE_KEY}${ownerReply}`)
    return row ? parse(row.value) : undefined
  }
}

function parse(value: unknown): StoredState | undefined {
  try {
    const parsed = JSON.parse(String(value)) as StoredState
    return parsed && typeof parsed === 'object' && typeof parsed.state === 'string' && typeof parsed.key === 'string' ? parsed : undefined
  } catch {
    return undefined
  }
}
