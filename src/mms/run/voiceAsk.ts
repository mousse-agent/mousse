import { randomUUID } from 'node:crypto'
import type { VoiceConversation } from '../../shared/microphone'
import type { VoiceAsk, VoiceValues } from '../../shared/voiceAsk'

/** Where a spoken turn's words were said: `node` is another device, absent for this computer. */
export interface SpokenOn {
  node?: string
}
export const spokenOn = (node: string | undefined): SpokenOn => (node ? { node } : {})

/** An ask on its way to the device the person talks on: `to` is another device's node, absent for this computer. */
export interface SentVoiceAsk {
  ask: VoiceAsk
  to?: string
}

/** A device that has the voice chat answers at once; one that does not never will. */
const ANSWER_WAIT_MS = 5_000

export const VOICE_NOT_CONFIRMED =
  'The device the person is talking on did not confirm this, so it may not have happened. Tell them, and do not say it is done.'

interface Pending extends SentVoiceAsk {
  answered(values: VoiceValues): void
}

/** What the agents' voice tools ask of the devices people talk on, until each is answered (`voice.ask`). In memory only. */
export class VoiceAsks {
  private readonly pending = new Map<string, Pending>()

  constructor(
    private readonly send: (sent: SentVoiceAsk) => void,
    private readonly waitMs = ANSWER_WAIT_MS
  ) {}

  /** Asks the device `to` and gives the values it answers with. Rejects when it does not, or once `signal` stops the turn. */
  ask(conversation: VoiceConversation, what: Pick<VoiceAsk, 'set' | 'end'>, to: string | undefined, signal: AbortSignal): Promise<VoiceValues> {
    const ask: VoiceAsk = { ...conversation, askId: randomUUID(), ...what }
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason as Error)
      const over = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', stopped)
        this.pending.delete(ask.askId)
      }
      const stopped = (): void => {
        over()
        reject(signal.reason as Error)
      }
      const timer = setTimeout(() => {
        over()
        reject(new Error(VOICE_NOT_CONFIRMED))
      }, this.waitMs)
      signal.addEventListener('abort', stopped, { once: true })
      const sent = { ask, ...(to ? { to } : {}) }
      this.pending.set(ask.askId, {
        ...sent,
        answered: (values) => {
          over()
          resolve(values)
        }
      })
      this.send(sent)
    })
  }

  /** Takes an answer only from the device that was asked (`from`; absent: this computer), in that conversation, once. */
  answer(conversation: VoiceConversation, askId: string, values: VoiceValues, from: string | undefined): boolean {
    const pending = this.pending.get(askId)
    if (!pending || pending.to !== from || !sameConversation(pending.ask, conversation)) return false
    pending.answered(values)
    return true
  }
}

function sameConversation(ask: VoiceAsk, conversation: VoiceConversation): boolean {
  return 'botId' in conversation
    ? 'botId' in ask && ask.botId === conversation.botId
    : 'threadId' in ask && ask.threadId === conversation.threadId
}
