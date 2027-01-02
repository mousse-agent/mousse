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

/** Counts the chats followed, so letting an earlier one go leaves the latest followed. */
let following = 0

export interface PillBotVoice {
  target: VoiceTarget
  /** Main stops forwarding the bot's chat to the pill. */
  release(): void
}

/**
 * Opens the bot's chat in the pill, then returns its voice target. Its chat is read before the session follows it, so
 * the rows already there are history and never spoken. A bot of another computer has its chat stream kept open there
 * (`focusRemote`) until it is let go. Typed Quick chat with such a bot talks through it too (`pillBotChat.ts`).
 * `wanted` says whether whoever asked still does: main follows one chat, so an opening that was given up while it
 * loaded must not take the place of a newer one's.
 */
export async function openPillBotVoice(botId: string, toast: VoiceToastSink, wanted: () => boolean): Promise<PillBotVoice> {
  const { profileId } = useAppStore.getState()
  useBotsStore.getState().activate(profileId)
  await useBotsStore.getState().refresh()
  const bot = useBotsStore.getState().bots.find((entry) => entry.id === botId)
  if (!bot) throw new Error("The pill's bot could not be found. Try again in a moment.")
  if (!wanted()) throw new Error('The conversation was closed')
  // Followed before its chat is read: no row posted in between is missed.
  const mine = ++following
  await window.mousse.pill.followBot({ botId, ...(bot.homeThreadId ? { homeThreadId: bot.homeThreadId } : {}) })
  if (bot.lives) useBotsStore.getState().focusRemote(botId, true)
  let released = false
  const release = () => {
    if (released) return
    released = true
    if (bot.lives) useBotsStore.getState().focusRemote(botId, false)
    if (mine === following) void window.mousse.pill.followBot(null).catch(() => undefined)
  }
  try {
    await useBotsStore.getState().loadChat(botId)
    if (!useBotsStore.getState().chats[botId]) throw new Error(`${bot.name}'s chat could not be opened.`)
  } catch (error) {
    release()
    throw error
  }
  return { target: withVoiceToast(createBotVoiceTarget(botId), toast), release }
}

/**
 * The toast follows the voice chat's turns: what was said last, then the answer to it as it is written, until its turn
 * ends. Words said while a reply runs replace it, as they do what is heard.
 */
export function withVoiceToast(target: VoiceTarget, toast: VoiceToastSink): VoiceTarget {
  /** What the toast answers; its turn is null until the first reply row names it. */
  let current: { turnId: string | null; rows: Map<string, string> } | null = null
  let users = 0
  let unwatch: (() => void) | undefined

  const onReply = (row: VoiceReply) => {
    if (!current || row.kind === 'tool') return
    current.turnId ??= row.turnId
    if (row.turnId !== current.turnId) return
    current.rows.set(row.rowId, showChatOnly(row.text, { live: true }))
    toast.reply([...current.rows.values()].filter((text) => text.trim()).join('\n\n'))
  }
  const onTurnEnd = (turnId: string, error?: string) => {
    if (!current || (current.turnId !== null && current.turnId !== turnId)) return
    // An earlier turn ended: what was said last is still to be answered.
    if (current.turnId === null && !error && target.status().awaiting) return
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
      const question = current = { turnId: null, rows: new Map<string, string>() }
      toast.show(text)
      try {
        await target.send(text, options)
      } catch (error) {
        if (current === question) {
          current = null
          toast.fail(text, error)
        }
        throw error
      }
    },
    noteHeard: (parts) => target.noteHeard(parts),
    onReply: (listener) => watch((next) => target.onReply(next), listener),
    onTurnEnd: (listener) => watch((next) => target.onTurnEnd(next), listener),
    status: () => target.status(),
    onStatus: (listener) => watch((next) => target.onStatus(next), listener),
    conversation: () => target.conversation()
  }
}
