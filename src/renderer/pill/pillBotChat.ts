import { useBotsStore } from '../stores/botsStore'
import { openPillBotVoice, type VoiceToastSink } from './pillBotVoice'
import { readBoundProfile } from './pillSpeechProfile'

/** What keeps a reply of the bot's chat from coming. */
export type BotChatWait = 'answer' | 'offline' | 'paused'

export interface BotChatToastSink extends VoiceToastSink {
  /** What the reply waits for, or undefined once nothing holds it. */
  wait(on: BotChatWait | undefined): void
  /** Nothing runs or waits any more. */
  idle(): void
}

export interface PillBotChat {
  /** Sends to the bot's chat. Rejects when the message was not taken. */
  send(text: string, options?: { spoken?: true }): Promise<void>
  /** Stops the turn the bot's chat shows. */
  stop(): void
  release(): void
}

/**
 * Quick chat with a bot of another computer: no thread of this computer can be answered as it, so what is typed goes to
 * the bot's own chat there, as voice chat's words do, and the toast follows the reply. Loads the bots store, so only
 * when such a message is sent (rule 11).
 */
export async function openPillBotChat(botId: string, toast: BotChatToastSink, wanted: () => boolean): Promise<PillBotChat> {
  await readBoundProfile()
  const chat = await openPillBotVoice(botId, toast, wanted)
  const open = () => useBotsStore.getState().chats[botId]?.open ?? []
  // A card that was already open when this began is not what the reply waits for.
  const before = new Set(open().map((message) => message.id))
  const report = () => {
    const status = chat.target.status()
    const asked = status.card && open().some((message) => !before.has(message.id))
    // First: a reply that ends with a question still waits for its answer.
    if (!status.awaiting) toast.idle()
    toast.wait(asked ? 'answer' : status.stalled === 'offline' || status.stalled === 'paused' ? status.stalled : undefined)
  }
  // The toast follows the turns while somebody listens to the target.
  const stops = [chat.target.onTurnEnd(() => undefined), chat.target.onStatus(report)]
  return {
    send: (text, options) => chat.target.send(text, { requestId: crypto.randomUUID(), ...options }),
    stop: () => {
      const bot = useBotsStore.getState().bots.find((entry) => entry.id === botId)
      void useBotsStore.getState().stop(botId, bot?.chat?.activationId)
    },
    release: () => {
      for (const stop of stops) stop()
      chat.release()
    }
  }
}
