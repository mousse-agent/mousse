import { showChatOnly } from '../../shared/chatOnly'
import { useAppStore } from '../stores/appStore'
import { useBotsStore } from '../stores/botsStore'
import { createBotVoiceTarget } from '../voice/botVoiceTarget'
import type { VoiceReply, VoiceTarget } from '../voice/voiceTarget'

/**
 * Voice chat in the pill talks in the pill's bot's own chat: the conversation that bot's chat shows in the main window.
 * Spoken turns go through the bot chat's Send (`createBotVoiceTarget`, as the main window's bot chat voice does), and
 * its replies are read from the bots store, which the pill loads for this. Main forwards the bot's chat rows and its
 * home thread's reply to the pill while voice chat follows the bot (`pill.followBot`). Loaded with the voice runtime,
 * only when voice chat starts (rule 11).
 */

/** What the pill's toast shows of voice chat (Quick chat store's `voiceToast`). */
export interface VoiceToastSink {
  show(question: string): void
  reply(text: string): void
  end(error?: string): void
  fail(question: string, error: unknown): void
}

export interface PillBotVoice {
  target: VoiceTarget
  /** Main stops forwarding the bot's chat to the pill. */
  release(): void
}

/**
 * Opens the bot's chat in the pill, then returns its voice target. Its chat is read before the session follows it, so
 * the rows already there are history and never spoken.
 */
export async function openPillBotVoice(botId: string, toast: VoiceToastSink): Promise<PillBotVoice> {
  const { profileId } = useAppStore.getState()
  useBotsStore.getState().activate(profileId)
  await useBotsStore.getState().refresh()
  const bot = useBotsStore.getState().bots.find((entry) => entry.id === botId)
  if (!bot) throw new Error("Voice chat could not find the pill's bot. Try again in a moment.")
  // Followed before its chat is read: no row posted in between is missed.
  await window.mousse.pill.followBot({ botId, ...(bot.homeThreadId ? { homeThreadId: bot.homeThreadId } : {}) })
  const release = () => void window.mousse.pill.followBot(null).catch(() => undefined)
  try {
    await useBotsStore.getState().loadChat(botId)
    if (!useBotsStore.getState().chats[botId]) throw new Error(`Voice chat could not open ${bot.name}'s chat.`)
  } catch (error) {
    release()
    throw error
  }
  return { target: withVoiceToast(createBotVoiceTarget(botId), toast), release }
}

/**
 * The toast follows the voice chat's turns: what was said, then its reply as it is written, until its turn ends. A
 * turn spoken while a reply runs waits its turn, as the bot chat queues it: the toast keeps answering the earlier one.
 */
export function withVoiceToast(target: VoiceTarget, toast: VoiceToastSink): VoiceTarget {
  /** The turn the toast answers: null until its first reply row names it. */
  let current: { turnId: string | null; rows: Map<string, string> } | null = null
  const waiting: string[] = []
  /** Turns already ended: a reply that lands after its turn settled must not fill or close a later turn's toast. */
  const ended = new Set<string>()
  let users = 0
  let unwatch: (() => void) | undefined

  const answer = (question: string) => {
    current = { turnId: null, rows: new Map() }
    toast.show(question)
  }
  const onReply = (row: VoiceReply) => {
    if (!current || row.kind === 'tool' || ended.has(row.turnId)) return
    current.turnId ??= row.turnId
    if (row.turnId !== current.turnId) return
    current.rows.set(row.rowId, showChatOnly(row.text, { live: true }))
    toast.reply([...current.rows.values()].filter((text) => text.trim()).join('\n\n'))
  }
  const onTurnEnd = (turnId: string, error?: string) => {
    if (ended.has(turnId)) return
    ended.add(turnId)
    if (!current || (current.turnId !== null && current.turnId !== turnId)) return
    const next = waiting.shift()
    if (next !== undefined) {
      answer(next)
      return
    }
    current = null
    toast.end(error)
  }
  // The toast reads the target while the session does, and lets it go with the session.
  const watch = <T>(subscribe: (listener: T) => () => void, listener: T): (() => void) => {
    const stop = subscribe(listener)
    users += 1
    unwatch ??= (() => {
      const stops = [target.onReply(onReply), target.onTurnEnd(onTurnEnd)]
      return () => { for (const off of stops) off() }
    })()
    let done = false
    return () => {
      if (done) return
      done = true
      stop()
      users -= 1
      if (users === 0) {
        unwatch?.()
        unwatch = undefined
      }
    }
  }

  return {
    async send(text, options) {
      const queued = current !== null
      if (queued) waiting.push(text)
      else answer(text)
      try {
        await target.send(text, options)
      } catch (error) {
        const index = waiting.indexOf(text)
        if (queued && index >= 0) waiting.splice(index, 1)
        else if (!queued) {
          current = null
          toast.fail(text, error)
        }
        throw error
      }
    },
    onReply: (listener) => watch((next) => target.onReply(next), listener),
    onTurnEnd: (listener) => watch((next) => target.onTurnEnd(next), listener),
    conversation: () => target.conversation()
  }
}
