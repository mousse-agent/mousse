import type { BotMessageElsewhereRefusal, OtherComputerBotsStatus } from '../../shared/bots/personal/botMessages'
import type { BotMessageSender, BotRelayNews } from '../../shared/bots/personal/botMessages'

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
  /** The Mousse version its computer last said it runs; absent when it never said. */
  computerVersion?: string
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
  /**
   * A webhook request's chain sent it: the turn there is held as that chain is. Sent only to a computer that takes it
   * (`bots.botMessage.send` version 2); an older one gets the message without it, as before.
   */
  webhookRooted?: true
  /**
   * The bot it goes to may answer through its own computer's outbox, even when the sender is not shared with that
   * computer (`botOutbox.ts`). Sent only to a computer that takes it (`bots.botMessage.send` version 3).
   */
  replyChannel?: true
}

/** News for the bot of another computer that sent a bot here a message (`bots.botMessage.news` there). */
export interface OtherComputerBotNews {
  /** The bot here the request was relayed to. */
  from: { botId: string; name: string }
  /** The message's id. */
  messageId: string
  /** The news's own id: a retry under it is the same news there. */
  newsId: string
  news: BotRelayNews
}

/** Why a message to a bot of another computer did not go, with the words the sending bot is told. */
export class OtherComputerBotRefusal extends Error {
  constructor(readonly code: BotMessageElsewhereRefusal | 'bot_paused' | 'bot_message_loop' | 'agent_hops_exceeded', message: string) {
    super(message)
    this.name = 'OtherComputerBotRefusal'
  }
}

/**
 * The bots of the owner's other computers, for the bots of this one (`bot_list`, `bot_send`): read from what this
 * computer keeps of each computer's bots feed (`RemoteBotRegistry`), and a message sent to the bot's computer, which
 * checks this computer's bot access there and whether the bot is private. Composed with Bridge; absent while it is not.
 */
export interface OtherComputersBotsPort {
  /** The bots this computer may message on the other computers, and where each computer stands. Never waits on a computer. */
  list(): { bots: OtherComputerBot[]; computers: OtherComputerBots[] }
  /** The name of a computer this one knows, for a message that came from it. */
  computerName(node: string): string | undefined
  /** The Mousse version a computer last said it runs, for a message that came from it; undefined when it never said. */
  computerVersion?(node: string): string | undefined
  /** Why nothing this port's starter sends goes to `node` (`workExit`), as `send` would refuse it. Absent: everything goes. */
  stays?(node: string): OtherComputerBotRefusal | undefined
  /**
   * Sends `message` to bot `botId` on `node`. `replayed`: that computer had the message already (a retry). Throws
   * `OtherComputerBotRefusal` when it did not go.
   */
  send(node: string, botId: string, message: OtherComputerBotMessage): Promise<{ replayed?: true }>
  /**
   * Tells bot `botId` on `node`, which messaged a bot here, that this bot asked the owner or answered. Throws `OtherComputerBotRefusal` when it did not go. Absent: no news goes to other computers.
   */
  news?(node: string, botId: string, news: OtherComputerBotNews): Promise<{ replayed?: true }>
  /**
   * Sends bot `botId` on `node` a message from thread `threadId` here, whose person tagged that bot (`thread_send` to
   * `bot:<id>`; `bots.threadMessage.send` there): never as a bot or the owner. `messageId`: a retry under it is the same
   * message there. Throws `OtherComputerBotRefusal` when it did not go. Absent: no thread here messages a bot there.
   */
  threadMessage?(node: string, botId: string, message: OtherComputerThreadMessage): Promise<{ replayed?: true }>
}

/** A thread's message to a bot of another computer (`bots.threadMessage.send` there). */
export interface OtherComputerThreadMessage {
  threadId: string
  title: string
  message: string
  messageId: string
  /** The other computers whose person wrote the turn that tagged the bot: that computer checks each (`from`). */
  from?: readonly string[]
  /** The thread's turn is on a webhook request's chain, or its computer can't follow it back; absent: it is on none. */
  webhookRooted?: true
}
