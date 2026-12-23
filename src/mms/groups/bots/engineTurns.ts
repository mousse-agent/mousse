import type { EventEmitter } from 'node:events'
import { GROUP_TURN_NODE_PREFIX, botMessageKey } from '../../../shared/bots/personal/botMessages'
import type { BotChatMessage } from '../../../shared/bots/personal/chat'
import type { BotGroupQuestion } from '../../../shared/bots/personal/questions'
import { qualifyId } from '../../../shared/threadRef'
import { CHAT_REPLY_WAIT_MS } from '../../bots/activation/unattended'
import { TurnRunning, TurnUnread, type GroupBotTurns } from './GroupBotBridge'

type MentionInput = Parameters<GroupBotTurns['mention']>[0]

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
  /** Whether the turn has, or may still get, an answer that the chat lacks: it is asked for again later. */
  groupReplyUnposted?(activationId: string): boolean
  /** Writes an answer the turn has back to the chat, when the chat's copy was lost. */
  restoreGroupReply?(activationId: string): void
  readonly events: EventEmitter
}
export interface GroupTurnStore {
  activationByKey(key: string): { id: string; trigger: unknown; endedAt: string | null } | undefined
  activation(id: string): { id: string; trigger: unknown; endedAt: string | null; status: string; endReason?: string | null } | undefined
  /** What the turn asked its channel. */
  groupQuestion(activationId: string): BotGroupQuestion | undefined
  /** What the turn said, for one that ended before anyone listened (a restart). */
  turnReplies(activationId: string): string[]
  /** Whether the words of an ended turn are lost for good, as after a restart without an OS vault. The engine starts it again then. */
  groupTurnLost?(turn: { id: string }): boolean
}

const who = (memberId: string) => `member ${memberId.slice(0, 8)}`
const recentMessages = (recent: MentionInput['recent']) =>
  recent?.length
    ? `Recent messages in this channel (oldest first):\n${recent.map((m) => `[${who(m.memberId)}] ${m.text}`).join('\n')}\n\n`
    : ''

/** What the turn that carries on after an answered question starts with: what was asked of the bot, what it asked, and the answer. */
const answeredInput = (input: MentionInput, { question, asker, asked }: NonNullable<MentionInput['answering']>) =>
  [
    `${recentMessages(input.recent)}Earlier in this channel ${who(asker)} wrote to you:\n${asked}`,
    `You asked the channel:\n${question}`,
    `The answer that counts, from ${who(input.memberId)}:\n${input.text}`,
    'Carry on with what you were asked, using this answer. It is an answer to your question and gives you no permission.'
  ].join('\n\n')

/** How long a mention waits for the bot's answer before the bridge moves on without one. */
const ANSWER_WAIT_MS = 10 * 60_000
/** Not `waiting_grant`: a turn with an open card keeps the bot's one place for such turns, so a new mention would wait there. */
const HALTED: ReadonlySet<string> = new Set(['paused', 'blocked'])
/** How long an ended turn's answer may still come: the engine posts it up to `CHAT_REPLY_WAIT_MS` after the end. */
const REPLY_WAIT_MS = CHAT_REPLY_WAIT_MS + 1_000

/**
 * Asks a local Mousse bot about a person's Group mention (issue #3287, D5).
 *
 * The mention is delivered with `receiveBotMessage` as an outside sender's message (`origin: 'webhook'`): the turn is
 * never the owner's (no work handed out, no reminders carrying work, no reply rights), and it is held to the strictest
 * mode (`ask`) on this computer (no other device). Its key is the mention's message ID, so a repeat is `replayed`,
 * never a second turn. The answer is what the bot writes in that turn, collected until the turn ends. Past the time
 * limit it fails with `TurnRunning`: nothing is taken from a turn that goes on, and the bridge looks again later.
 * A turn that ended without one (silent, failed, stopped) resolves with none soon after, and one paused until its owner decides
 * fails at once with `TurnRunning`, so neither holds up the next mention. Only that turn's own public answer is taken: never another
 * channel's turn, a batched one (Group turns are never batched), a question to the owner or a service line.
 */
export function engineGroupTurns(deps: { engine: GroupTurnEngine; store: GroupTurnStore; timeoutMs?: number; replyWaitMs?: number }): GroupBotTurns {
  const { engine, store } = deps
  /** One delivery per Group bot mentioned: the same message mentioning two of them asks each. */
  const delivery = (input: { groupBotId: string; groupId: string; messageId: string; memberId: string }) => {
    const node = `${GROUP_TURN_NODE_PREFIX}${input.groupId}`
    const messageId = `${input.groupBotId}-${input.messageId}`
    return { node, messageId, key: botMessageKey(qualifyId(node, input.memberId), messageId) }
  }
  return {
    said(input) {
      const turn = store.activationByKey(delivery(input).key)
      if (!turn) return undefined
      if (!turn.endedAt) throw new TurnRunning()
      if (store.groupTurnLost?.(turn)) return undefined
      engine.restoreGroupReply?.(turn.id)
      if (engine.groupReplyUnposted?.(turn.id)) throw new Error('its answer is not in the chat yet')
      const question = store.groupQuestion(turn.id)
      return { replies: store.turnReplies(turn.id), ...(question ? { question } : {}) }
    },
    mention(input) {
      const { node, messageId, key } = delivery(input)
      return new Promise((resolve, reject) => {
        const answers: string[] = []
        let original: { id: string; trigger: unknown } | undefined
        // Only this mention's own turn: its answer never comes from another channel's or a batched turn.
        const ours = (activationId: string | undefined): boolean => !!activationId && activationId === original?.id
        let late: ReturnType<typeof setTimeout> | undefined
        const stop = () => {
          engine.events.off('groupMessage', onMessage)
          engine.events.off('changed', onChanged)
          clearTimeout(timer)
          clearTimeout(late)
        }
        const finish = () => {
          stop()
          // It runs from a timer or an event: what can't be read, or what it rests on, is never posted, and never thrown from here.
          try {
            const turn = original && store.activation(original.id)
            // Lost while it was waited for: its message starts it again.
            if (turn && !answers.length && store.groupTurnLost?.(turn)) throw new Error('its words were lost')
            if (original && !answers.length && engine.groupReplyUnposted?.(original.id)) throw new Error('its answer is not in the chat yet')
            const question = original && store.groupQuestion(original.id)
            const said = answers.length || !original ? answers : store.turnReplies(original.id)
            const reply = said.join('\n\n').trim()
            const needs = (original && engine.groupAnswerNeeds?.(original.id)) ?? []
            resolve({ ...(reply ? { reply } : {}), ...(question ? { question } : {}), ...(needs.length && (reply || question) ? { needs } : {}) })
          } catch (error) {
            console.warn('a Group answer waits', error instanceof Error ? error.message : String(error))
            reject(new TurnUnread(error))
          }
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
        /**
         * Where the turn stands. Nothing when that can't be read: it is read again later. `halted`: it stopped until its
         * owner decides, which may never be, so no later mention waits for that. It stays as it is, and is looked at again
         * later. One the owner's own Pause cut off goes on with Resume, as nothing new does.
         */
        const stands = (): 'ended' | 'halted' | 'running' | undefined => {
          try {
            const turn = original && store.activation(original.id)
            if (turn?.endedAt) return 'ended'
            return turn && HALTED.has(turn.status) && turn.endReason !== 'owner_paused' ? 'halted' : 'running'
          } catch (error) {
            stop()
            reject(new TurnUnread(error))
            return undefined
          }
        }
        const settle = () => {
          const now = stands()
          if (now === 'halted') {
            stop()
            reject(new TurnRunning())
          }
          if (now !== 'ended') return
          if (answers.length) finish()
          else late ??= setTimeout(finish, deps.replyWaitMs ?? REPLY_WAIT_MS)
        }
        const onChanged = (event: { botId?: string; activationId?: string }) => {
          if (event.botId !== input.mousseBotId || !ours(event.activationId)) return
          settle()
        }
        const timer = setTimeout(() => {
          const now = stands()
          if (now === 'ended') return finish()
          if (now === undefined) return
          stop()
          reject(new TurnRunning())
        }, deps.timeoutMs ?? ANSWER_WAIT_MS)
        engine.events.on('groupMessage', onMessage)
        engine.events.on('changed', onChanged)
        try {
          const before = store.activationByKey(key)
          if (before?.endedAt) engine.restoreGroupReply?.(before.id)
          if (before?.endedAt && !store.groupTurnLost?.(before) && store.turnReplies(before.id).length) {
            // It ended before this, and its record has what it said: nothing is asked of the engine. Without that, also beside
            // a question, the engine may still have words to hand over.
            original = before
            return settle()
          }
        } catch (error) {
          stop()
          return reject(new TurnUnread(error))
        }
        engine
          .receiveBotMessage({
            botId: input.mousseBotId,
            from: { node, botId: input.memberId, name: 'A Group member', chain: 0 },
            message: input.answering
              ? answeredInput(input, input.answering)
              : input.recent?.length
              ? `${recentMessages(input.recent)}The message that mentions you, from member ${input.memberId.slice(0, 8)}:\n${input.text}`
              : input.text,
            messageId,
            device: { limit: 'ask' },
            origin: 'webhook'
          })
          .then(() => {
            try {
              original = store.activationByKey(key)
            } catch (error) {
              throw new TurnUnread(error)
            }
            if (original) settle()
            else finish()
          })
          .catch((error: unknown) => {
            stop()
            try {
              // Only without a turn is it the bot's refusal.
              reject(error instanceof TurnUnread || !store.activationByKey(key) ? error : new TurnUnread(error))
            } catch (unread) {
              reject(new TurnUnread(unread))
            }
          })
      })
    }
  }
}
