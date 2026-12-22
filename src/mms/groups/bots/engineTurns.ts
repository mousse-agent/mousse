import type { EventEmitter } from 'node:events'
import { GROUP_TURN_NODE_PREFIX, botMessageKey } from '../../../shared/bots/personal/botMessages'
import type { BotChatMessage } from '../../../shared/bots/personal/chat'
import { qualifyId } from '../../../shared/threadRef'
import { CHAT_REPLY_WAIT_MS } from '../../bots/activation/unattended'
import type { GroupBotTurns } from './GroupBotBridge'

/** What the turns need of the bot engine (`BotEngine`) and its store (`BotStore`). */
export interface GroupTurnEngine {
  receiveBotMessage(input: {
    botId: string
    from: { node: string; botId: string; name: string; chain: number }
    message: string
    messageId: string
    device: { limit: 'ask' }
    origin: 'webhook'
  }): Promise<{ replayed?: true }>
  /** The owner's choices an answer of that turn rests on (`GroupBotBinding.tools`). Throws when that can't be read. */
  groupAnswerNeeds?(activationId: string): readonly string[]
  readonly events: EventEmitter
}
export interface GroupTurnStore {
  activationByKey(key: string): { id: string; trigger: unknown; endedAt: string | null } | undefined
  activation(id: string): { id: string; trigger: unknown; endedAt: string | null } | undefined
}

/** How long a mention waits for the bot's answer before the bridge moves on without one. */
const ANSWER_WAIT_MS = 10 * 60_000
/** How long an ended turn's answer may still come: the engine posts it up to `CHAT_REPLY_WAIT_MS` after the end. */
const REPLY_WAIT_MS = CHAT_REPLY_WAIT_MS + 1_000

/**
 * Asks a local Mousse bot about a person's Group mention (issue #3287, D5).
 *
 * The mention is delivered with `receiveBotMessage` as an outside sender's message (`origin: 'webhook'`): the turn is
 * never the owner's (no work handed out, no reminders carrying work, no reply rights), and it is held to the strictest
 * mode (`ask`) on this computer (no other device). Its key is the mention's message ID, so a repeat is `replayed`,
 * never a second turn. The answer is what the bot writes in that turn, collected until the turn ends or the time limit passes.
 * A turn that ended without one (silent, failed, stopped) resolves with none soon after, so it never holds up the next
 * mention. Only that turn's own public answer is taken: never another
 * channel's turn, a batched one (Group turns are never batched), a question to the owner or a service line.
 */
export function engineGroupTurns(deps: { engine: GroupTurnEngine; store: GroupTurnStore; timeoutMs?: number; replyWaitMs?: number }): GroupBotTurns {
  const { engine, store } = deps
  return {
    mention(input) {
      const node = `${GROUP_TURN_NODE_PREFIX}${input.groupId}`
      // One delivery per Group bot mentioned: the same message mentioning two of them asks each.
      const messageId = `${input.groupBotId}-${input.messageId}`
      const key = botMessageKey(qualifyId(node, input.memberId), messageId)
      return new Promise((resolve, reject) => {
        const answers: string[] = []
        let original: { id: string; trigger: unknown } | undefined
        // Only this mention's own turn: its answer never comes from another channel's or a batched turn.
        const ours = (activationId: string | undefined): boolean => !!activationId && activationId === original?.id
        let late: ReturnType<typeof setTimeout> | undefined
        const finish = () => {
          engine.events.off('groupMessage', onMessage)
          engine.events.off('changed', onChanged)
          clearTimeout(timer)
          clearTimeout(late)
          const reply = answers.join('\n\n').trim()
          let needs: readonly string[] = []
          try {
            if (original) needs = engine.groupAnswerNeeds?.(original.id) ?? []
          } catch (error) {
            // Not known what it rests on: it is not posted.
            console.warn('a Group answer was held back', error instanceof Error ? error.message : String(error))
            return resolve({})
          }
          resolve(reply ? { reply, ...(needs.length ? { needs } : {}) } : {})
        }
        const onMessage = (event: { botId: string; message: BotChatMessage }) => {
          const m = event.message
          // Only the public answer: never a question to the owner, an action card, a reminder or a service line.
          if (
            event.botId !== input.mousseBotId ||
            m.author !== 'bot' ||
            m.kind !== 'text' ||
            m.systemLine ||
            m.error ||
            m.ask ||
            m.action ||
            m.reminder ||
            !m.text.trim()
          )
            return
          if (!ours(m.activationId)) return
          answers.push(m.text)
          settle()
        }
        // The answer may be posted before the turn ends or after it, and an end after it may come with no further event.
        const settle = () => {
          if (!original || !store.activation(original.id)?.endedAt) return
          if (answers.length) finish()
          else late ??= setTimeout(finish, deps.replyWaitMs ?? REPLY_WAIT_MS)
        }
        const onChanged = (event: { botId?: string; activationId?: string }) => {
          if (event.botId !== input.mousseBotId || !ours(event.activationId)) return
          settle()
        }
        const timer = setTimeout(finish, deps.timeoutMs ?? ANSWER_WAIT_MS)
        engine.events.on('groupMessage', onMessage)
        engine.events.on('changed', onChanged)
        engine
          .receiveBotMessage({
            botId: input.mousseBotId,
            from: { node, botId: input.memberId, name: 'A Group member', chain: 0 },
            message: input.recent?.length
              ? `Recent messages in this channel (oldest first):\n${input.recent
                  .map((m) => `[member ${m.memberId.slice(0, 8)}] ${m.text}`)
                  .join('\n')}\n\nThe message that mentions you, from member ${input.memberId.slice(0, 8)}:\n${input.text}`
              : input.text,
            messageId,
            device: { limit: 'ask' },
            origin: 'webhook'
          })
          .then(() => {
            original = store.activationByKey(key)
            if (original) settle()
            else finish()
          })
          .catch((error: unknown) => {
            engine.events.off('groupMessage', onMessage)
            engine.events.off('changed', onChanged)
            clearTimeout(timer)
            clearTimeout(late)
            reject(error)
          })
      })
    }
  }
}
