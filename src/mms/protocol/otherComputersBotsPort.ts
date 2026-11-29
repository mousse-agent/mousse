import type { BotMessageElsewhereRefusal, OtherComputerBotsStatus } from '../../shared/bots/personal/botMessages'
import type { BotMessageSender } from '../../shared/bots/personal/botMessages'

/** A bot of another of the owner's computers, as this computer's bots name it (`bot_list`, `bot_send`). */
export interface OtherComputerBot {
  /** `<node>:<botId>`: how this computer names it. */
  id: string
  /** Its id on its own computer. */
  botId: string
  name: string
  /** What it does, as its feed describes it. */
  does: string
  paused?: true
  node: string
  computer: string
  /** Its computer can't be reached now: listed from the last copy, and a message to it is refused. */
  offline?: true
}

/** One of the owner's other computers and where its bots stand for the bots of this one. */
export interface OtherComputerBots {
  node: string
  computer: string
  status: OtherComputerBotsStatus
}

/** A message to a bot of another computer (`bots.botMessage.send` there). */
export interface OtherComputerBotMessage {
  from: BotMessageSender
  message: string
  /** The message's id: a retry under it is the same message there. */
  messageId: string
  /** When the sender's owner last wrote to it (ISO), the start of the repeat guard there. */
  since?: string
}

/** Why a message to a bot of another computer did not go, with the words the sending bot is told. */
export class OtherComputerBotRefusal extends Error {
  constructor(readonly code: BotMessageElsewhereRefusal | 'bot_paused' | 'bot_message_loop', message: string) {
    super(message)
    this.name = 'OtherComputerBotRefusal'
  }
}

/**
 * The bots of the owner's other computers, for the bots of this one (`bot_list`, `bot_send`): read from what this
 * computer keeps of each computer's bots feed (`RemoteBotRegistry`), and a message sent to the bot's computer, which
 * checks this computer's bot access there and each bot's Devices. Composed with Bridge; absent while it is not.
 */
export interface OtherComputersBotsPort {
  /** The bots this computer may message on the other computers, and where each computer stands. Never waits on a computer. */
  list(): { bots: OtherComputerBot[]; computers: OtherComputerBots[] }
  /** The name of a computer this one knows, for a message that came from it. */
  computerName(node: string): string | undefined
  /**
   * Sends `message` to bot `botId` on `node`. `replayed`: that computer had the message already (a retry). Throws
   * `OtherComputerBotRefusal` when it did not go.
   */
  send(node: string, botId: string, message: OtherComputerBotMessage): Promise<{ replayed?: true }>
}
