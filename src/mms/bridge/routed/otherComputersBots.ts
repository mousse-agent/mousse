import type { NodeId } from '../../../shared/net'
import { ROUTED_INLINE_MAX_BYTES } from './RoutedClient'
import { qualifyId } from '../../../shared/threadRef'
import type { OtherComputerBotsStatus } from '../../../shared/bots/personal/botMessages'
import { BOT_REPLY_CHANNEL_VERSION } from '../../../shared/bots/personal/botOutbox'
import { DomainRpcError } from '../../protocol/domainRegistry'
import {
  OtherComputerBotRefusal,
  type OtherComputerBot,
  type OtherComputerBotMessage,
  type OtherComputerBotNews,
  type OtherComputerThreadMessage,
  type OtherComputersBotsPort
} from '../../protocol/otherComputersBotsPort'
import type { RemoteBotRegistry } from './RemoteBotRegistry'
import { isOwnersNo } from './computerErrors'

/** The remote method a bot's message to a bot of another computer is (`BOT_METHODS`). */
export const BOT_MESSAGE_METHOD = 'bots.botMessage.send'
/** The remote method news of a bot's message goes back as (`BOT_METHODS`). */
export const BOT_NEWS_METHOD = 'bots.botMessage.news'
/**
 * The version of `bots.botMessage.send` that takes a webhook's origin (`webhookRooted`). A sender at it always says
 * the origin, true or false, so the bot's computer knows a message that says nothing came from an older one.
 */
export const BOT_MESSAGE_WEBHOOK_VERSION = 2
/** The remote method a thread's message to a tagged bot of another computer is (`BOT_METHODS`). */
export const THREAD_MESSAGE_METHOD = 'bots.threadMessage.send'
/** How long a message waits for the bot's computer to take it: as long as a window's bot call. */
const SEND_DEADLINE_MS = 30_000

/** Where a computer's bots stand for this one's bots (`RemoteBotRegistry.reach`). */
export function otherComputerStatus({ state, code, bots }: Pick<ReturnType<RemoteBotRegistry['reach']>[number], 'state' | 'code' | 'bots'>): OtherComputerBotsStatus {
  switch (state) {
    case 'live':
      return bots ? 'reached' : 'none_shared'
    case 'loading':
    case 'catching_up':
      return 'connecting'
    case 'offline':
      return 'offline'
    case 'refused':
      return isOwnersNo(code) ? 'no_access' : 'unreadable'
  }
}

/**
 * The bots of the owner's other computers for the bots of this one (`OtherComputersBotsPort`): what this computer keeps
 * of each computer's bots feed (`RemoteBotRegistry`, which holds only the bots each computer lets this one reach), and a
 * message sent as a bot call (`RoutedClient.callBot`), which the bot's computer checks against this computer's bot
 * access there and whether the bot is private.
 */
export function otherComputersBots(options: {
  registry: Pick<RemoteBotRegistry, 'rows' | 'reach'> & Partial<Pick<RemoteBotRegistry, 'displayRows'>>
  callBot(node: NodeId, method: string, params: Record<string, unknown>, options: { write: true; idem: string; deadlineMs: number }): Promise<unknown>
  /** Whether `node` offers `method` to other devices; false when it can't say (an older computer). */
  offers(node: NodeId, method: string): Promise<boolean>
  /**
   * The version of `method` `node` reports (`net.info`'s `bots`): a message carries a webhook's origin only to a
   * computer that takes it. Absent, or undefined: an older computer, sent the message as before.
   */
  version?(node: NodeId, method: string): Promise<number | undefined>
  /**
   * Whether Bridge is on here. Whether the bot's computer can be reached is its status's to say: the call is refused at
   * once, nothing sent, when it can't (`callBot`).
   */
  enabled(): boolean
  /** The Mousse version a computer last said it runs (`PeerDirectory.about`). */
  versionOf?(node: string): string | undefined
}): OtherComputersBotsPort {
  const versionOf = (node: string): { computerVersion?: string } => {
    const version = options.versionOf?.(node)
    return version ? { computerVersion: version } : {}
  }
  const list = (): ReturnType<OtherComputersBotsPort['list']> => {
    const visible = options.registry.displayRows?.() ?? options.registry.rows()
    const bots: OtherComputerBot[] = visible.map((row) => ({
      id: row.id,
      botId: row.botId,
      name: row.name,
      does: row.description,
      ...(row.state === 'paused' ? { paused: true as const } : {}),
      node: row.node,
      computer: row.computerName,
      ...versionOf(row.node),
      ...(row.offline ? { offline: true as const } : {})
    }))
    const computers = options.registry.reach().map((c) => ({ node: c.node, computer: c.name, status: otherComputerStatus(c) }))
    return { bots, computers }
  }
  return {
    list,
    computerName: (node) => options.registry.reach().find((c) => c.node === node)?.name,
    computerVersion: (node) => options.versionOf?.(node),
    async send(node, botId, message) {
      const id = qualifyId(node, botId)
      const bot = options.registry.rows().find((row) => row.id === id)
      if (!bot) throw new OtherComputerBotRefusal('bot_not_shared', 'That bot is no longer shared with this computer. Nothing was sent.')
      const computer = bot.computerName
      if (!options.enabled()) throw offline({ name: bot.name, computer })
      // An older computer refuses keys it does not know: it gets the message without them, and treats it as before.
      // Whether that computer takes the origin. Not knowing is no answer: nothing goes, so a webhook chain's message
      // never goes without it. An older computer gets a message as before, but never one of a webhook chain.
      let takesWebhook: boolean
      let takesReplies: boolean
      try {
        const version = (await options.version?.(node as NodeId, BOT_MESSAGE_METHOD)) ?? 1
        takesWebhook = version >= BOT_MESSAGE_WEBHOOK_VERSION
        takesReplies = version >= BOT_REPLY_CHANNEL_VERSION
      } catch {
        throw new OtherComputerBotRefusal('not_delivered', `${computer} did not say which messages it takes, so nothing was sent to ${bot.name}. Tell your owner instead.`)
      }
      if (message.webhookRooted && !takesWebhook) throw outdated({ name: bot.name, computer })
      try {
        const result = await options.callBot(node as NodeId, BOT_MESSAGE_METHOD, paramsOf(botId, message, takesWebhook, takesReplies), { write: true, idem: message.messageId, deadlineMs: SEND_DEADLINE_MS })
        return (result as { replayed?: unknown } | undefined)?.replayed === true ? { replayed: true } : {}
      } catch (error) {
        throw await refusalOf(error, { node: node as NodeId, name: bot.name, computer }, options.offers)
      }
    },
    // News goes to the bot that sent the message, on its computer, which takes it only for a message it sent this bot
    // (`BotEngine.receiveRelayNews`).
    async news(node, botId, news) {
      if (!options.enabled()) throw new OtherComputerBotRefusal('computer_offline', 'That computer is offline.')
      try {
        const result = await options.callBot(node as NodeId, BOT_NEWS_METHOD, newsParamsOf(botId, news), { write: true, idem: news.newsId, deadlineMs: SEND_DEADLINE_MS })
        return (result as { replayed?: unknown } | undefined)?.replayed === true ? { replayed: true } : {}
      } catch (error) {
        throw await refusalOf(error, { node: node as NodeId, name: 'the bot', computer: options.registry.reach().find((c) => c.node === node)?.name ?? 'that computer' }, options.offers, BOT_NEWS_METHOD)
      }
    },
    // The same bot, the same checks there (this computer's bot access, whether the bot is private), under its own method: the
    // message is a thread's, never a bot's.
    async threadMessage(node, botId, message) {
      const id = qualifyId(node, botId)
      const bot = options.registry.rows().find((row) => row.id === id)
      if (!bot) throw new OtherComputerBotRefusal('bot_not_shared', 'That bot is not shared with this computer. Nothing was sent.')
      const computer = bot.computerName
      if (!options.enabled() || bot.offline) throw offline({ name: bot.name, computer })
      try {
        const result = await options.callBot(node as NodeId, THREAD_MESSAGE_METHOD, threadParamsOf(botId, message), { write: true, idem: message.messageId, deadlineMs: SEND_DEADLINE_MS })
        return (result as { replayed?: unknown } | undefined)?.replayed === true ? { replayed: true } : {}
      } catch (error) {
        throw await refusalOf(error, { node: node as NodeId, name: bot.name, computer }, options.offers, THREAD_MESSAGE_METHOD)
      }
    }
  }
}

function threadParamsOf(botId: string, message: OtherComputerThreadMessage): Record<string, unknown> {
  return { botId, thread: { id: message.threadId, title: message.title.slice(0, 200) }, message: message.message, clientRequestId: message.messageId, ...(message.webhookRooted ? { webhookRooted: message.webhookRooted } : {}) }
}

function paramsOf(botId: string, message: OtherComputerBotMessage, takesWebhook: boolean, takesReplies = false): Record<string, unknown> {
  return {
    botId,
    from: { botId: message.from.botId, name: message.from.name, chain: message.from.chain },
    message: message.message,
    clientRequestId: message.messageId,
    ...(message.since ? { since: message.since } : {}),
    ...(takesWebhook ? { webhookRooted: message.webhookRooted === true } : {}),
    // An older computer refuses keys it does not know: it gets no reply channel, and its bots answer as before.
    ...(takesReplies && message.replyChannel ? { replyChannel: true } : {})
  }
}

/**
 * The most bytes of a news call's text and questions as JSON: a call's params travel in one mux message's JSON header
 * (64 KiB, docs/net/protocol.md §3), and `RoutedClient.callBot` sends at most `ROUTED_INLINE_MAX_BYTES`, so news
 * leaves room under that for the rest of the call.
 */
export const NEWS_TEXT_BUDGET_BYTES = ROUTED_INLINE_MAX_BYTES - 4 * 1024
/** What news cut to fit ends with: the whole answer is in the other bot's chat. */
export const NEWS_CUT_LINE = '\n\n[Cut short to fit: the whole answer is in its chat.]'

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8')

/** `text` cut at a character so that it, with the line saying so, takes at most `budget` bytes as JSON. */
function fitted(text: string, budget: number): string {
  if (jsonBytes(text) <= budget) return text
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (jsonBytes(`${text.slice(0, mid)}${NEWS_CUT_LINE}`) <= budget) low = mid
    else high = mid - 1
  }
  return `${text.slice(0, low)}${NEWS_CUT_LINE}`
}

/** News as it goes: its questions first, each at most a quarter of the budget, then its text in what is left. */
export function fittedNews(news: OtherComputerBotNews['news']): OtherComputerBotNews['news'] {
  const questions = (news.questions ?? []).map((question) => fitted(question, NEWS_TEXT_BUDGET_BYTES / 4 / Math.max(1, news.questions!.length)))
  return { state: news.state, text: fitted(news.text, NEWS_TEXT_BUDGET_BYTES - jsonBytes(questions)), ...(questions.length ? { questions } : {}) }
}

function newsParamsOf(botId: string, given: OtherComputerBotNews): Record<string, unknown> {
  const news = { ...given, news: fittedNews(given.news) }
  return {
    botId,
    from: { botId: news.from.botId, name: news.from.name },
    messageId: news.messageId,
    clientRequestId: news.newsId,
    state: news.news.state,
    text: news.news.text,
    ...(news.news.questions?.length ? { questions: [...news.news.questions] } : {})
  }
}

/** What the sending bot is told when its message to a bot of another computer did not go: one typed reason each. */
async function refusalOf(
  error: unknown,
  to: { node: NodeId; name: string; computer: string },
  offers: (node: NodeId, method: string) => Promise<boolean>,
  method: string = BOT_MESSAGE_METHOD
): Promise<OtherComputerBotRefusal> {
  if (!(error instanceof DomainRpcError)) return new OtherComputerBotRefusal('not_delivered', `${to.computer} did not say whether ${to.name} got your message. It may have; tell your owner instead of sending it again.`)
  const reason = (error.details as { reason?: unknown } | undefined)?.reason
  switch (error.code) {
    case 'computer_offline':
      return offline(to)
    case 'computer_connecting':
      // Its connection did not come up within the wait: nothing was sent, as for a computer offline.
      return new OtherComputerBotRefusal('computer_offline', `${to.computer} is still connecting, so ${to.name} can't get messages now. Nothing was sent: tell your owner instead.`)
    case 'computer_outdated':
      return outdated(to)
    case 'computer_needs_update':
      // Cut off for its version, this computer's or that one's: no bot message goes either way until one is updated.
      return (error.details as { needsUpdate?: unknown } | undefined)?.needsUpdate === 'here'
        ? new OtherComputerBotRefusal('computer_outdated', `This computer needs a Mousse update before its bots can message bots on ${to.computer}, so nothing was sent to ${to.name}. Tell your owner.`)
        : outdated(to)
    case 'computer_forbidden':
      // Refused with no reason: a computer from before bot messages does not list the method; one that does refused
      // this computer's bot access there.
      if (reason === 'unknown' && !(await offers(to.node, method).catch(() => false))) return outdated(to)
      if (reason === 'started_from') return new OtherComputerBotRefusal('stays_here', `${error.message} Nothing was sent.`)
      return new OtherComputerBotRefusal('bots_off_there', `${to.computer} doesn't let this computer reach its bots, so ${to.name} can't get your message. Nothing was sent: tell your owner instead.`)
    case 'stream_unknown':
      return new OtherComputerBotRefusal('bot_not_shared', `${to.name} is gone from ${to.computer}, or no longer shared with this computer. Nothing was sent.`)
    case 'conflict':
      if (reason === 'bot_paused' || reason === 'bot_message_loop' || reason === 'agent_hops_exceeded') return new OtherComputerBotRefusal(reason, error.message)
      break
  }
  if (error.code === 'outcome_uncertain' || error.code === 'deadline_exceeded')
    return new OtherComputerBotRefusal('not_delivered', `${to.computer} did not confirm that ${to.name} got your message. It may have; tell your owner instead of sending it again.`)
  return new OtherComputerBotRefusal('not_delivered', `${to.name} on ${to.computer} did not take your message (${error.message}). Tell your owner instead.`)
}

function offline(to: { name: string; computer: string }): OtherComputerBotRefusal {
  return new OtherComputerBotRefusal('computer_offline', `${to.computer} is offline, so ${to.name} can't get messages now. Nothing was sent: tell your owner instead.`)
}

function outdated(to: { name: string; computer: string }): OtherComputerBotRefusal {
  return new OtherComputerBotRefusal('computer_outdated', `${to.computer} needs a Mousse update before its bots can get messages from bots here, so nothing was sent to ${to.name}. Tell your owner.`)
}
