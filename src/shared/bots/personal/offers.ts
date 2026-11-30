/**
 * Offered messages (issue #2490, stage 1 of bots messaging across computers without access both ways). While the owner
 * chats from one computer (the PC) with a bot of another (the Mac), that bot may offer a message for a bot of the PC
 * (`bot_offer`). The Mac keeps the offer as a row of the bot's own chat with an `offer` card; the PC reads it on the chat
 * stream it opened, and its window shows the exact words with a pick of the PC's bots and Send. Send is the PC's alone:
 * its daemon checks the offer against its own copy of that chat (never what a window says it is), checks the bot picked,
 * the Mac's place on the PC and the PC's own limits, and keeps the message in the picked bot's chat in one transaction.
 * The Mac never calls the PC, so it works when only the PC uses the Mac (one-way pairing).
 *
 * The message lands inert: it is a row of the picked bot's chat, marked as outside text, and starts no turn. The bot
 * reads it when its owner next writes to it. Browser-safe.
 */

/** The tool the Mac's bot offers a message with. */
export const BOT_OFFER_TOOL = 'bot_offer'

/**
 * The key a window's router adds to the owner's message (`bots.chat.send` to a bot of another computer), never taken from
 * the window: the computer the owner writes from takes offered messages (`BOT_OFFERS_VERSION`). A bot's computer that
 * says `bots.chat.send` version 3 or more in `net.info` takes it; an older one is never sent it.
 */
export const BOT_OFFERS_KEY = 'offers'
/** The offers the computer the owner writes from takes; one kind so far. */
export const BOT_OFFERS_VERSION = 1
/** The `bots.chat.send` version from which a bot's computer takes `offers`. */
export const BOT_OFFERS_SEND_VERSION = 3

/** At most this many offers from one chat turn. */
export const MAX_OFFERS_PER_TURN = 3
/** At most this many characters of one offered message, as between bots of one computer. */
export const MAX_OFFER_CHARS = 2_000
/** At most this many bytes of one offered message as JSON (UTF-8): it rides in a card of at most 8 KiB. */
export const MAX_OFFER_BYTES = 6 * 1024
/** At most this many offered messages kept on one computer in an hour, whatever bots they came from or went to. */
export const MAX_OFFERS_KEPT_PER_HOUR = 30
/** A name the bot gives for the bot it means, at most. */
export const MAX_OFFER_TO_CHARS = 80

/** The id of the offer's row in the offering bot's chat: `bm_offer_<offerId>`. */
export const OFFER_ROW_PREFIX = 'bm_offer_'
/** The start of the id of an offered message's row in the chat of the bot it was sent to (`bm_offered_<digest>`). */
export const OFFERED_ROW_PREFIX = 'bm_offered_'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** An offer's id: a UUID, lower case. */
export const isOfferId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value)

/**
 * An offer, on the row of the offering bot's chat that Mousse wrote for it (`bot_offer`; `show_card` refuses the type).
 * On the bot's own computer it names the device it is for (`node`, that computer's id for it). Another device gets it
 * without `node`, and with `forYou` when it is that device's (`offerCardFor`): only that device sends it.
 */
export interface BotOfferCard {
  type: 'offer'
  offerId: string
  /** The exact words, as the owner sees and sends them. */
  message: string
  /** The bot the offering bot named for it, as it named it: only a hint for the pick. */
  to?: string
  /** The computer it is for, by the name the bot's computer knows it by. */
  computer: string
  /** The bot's computer only: that computer's node id there. */
  node?: string
  /** Another device only: this offer is for the device reading it. */
  forYou?: true
}

/** Why `message` can't be offered, in words for the bot, or undefined when it can. */
export function offerMessageProblem(message: string): string | undefined {
  if (!message.trim()) return 'bot_offer needs a message.'
  if (message.length > MAX_OFFER_CHARS) return `An offered message is at most ${MAX_OFFER_CHARS} characters. Shorten it; nothing was offered.`
  // As it is kept (JSON, in its card): control characters count as their escapes.
  if (new TextEncoder().encode(JSON.stringify(message)).length > MAX_OFFER_BYTES) return `An offered message is at most ${MAX_OFFER_BYTES / 1024} KB. Shorten it; nothing was offered.`
  return undefined
}

/** A name on one line, short, with no quotes, brackets or emphasis to end a frame or a bold run with. */
export function plainOfferName(name: string, fallback = 'a bot'): string {
  return name.replace(/["\[\]*_`\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || fallback
}

/** The words of the offering bot's row, for an app that doesn't draw the card: what it is and where it waits. */
export function offerRowText(computer: string): string {
  return `I'd like to send a message to a bot on ${plainOfferName(computer, 'your other computer')}. It waits for you there.`
}

/** An offer as plain text (`plainCard`): where it goes and the words, quoted. */
export function plainOffer(card: Pick<BotOfferCard, 'computer' | 'message' | 'to'>): string {
  const to = card.to ? ` (for ${plainOfferName(card.to)})` : ''
  return `Message for a bot on ${plainOfferName(card.computer, 'your other computer')}${to}:\n${quote(card.message)}`
}

const quote = (message: string): string => message.split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n')

/**
 * The card as `device` gets it from the bot's computer: never the node id kept there, and `forYou` when the offer is
 * that device's. With no device (a stream every device may read), never for anyone.
 */
export function offerCardFor(card: BotOfferCard, device: string | undefined): BotOfferCard {
  const { node, forYou: _forYou, ...rest } = card
  return { ...rest, ...(device !== undefined && node !== undefined && node === device ? { forYou: true as const } : {}) }
}

/**
 * What the owner reads in the chat of the bot they sent an offered message to: whom it came from, on which computer,
 * that they sent it, then the message as a quote. Markdown.
 */
export function offeredRowText(input: { fromName: string; computer: string; message: string }): string {
  return `**Message from your bot ${plainOfferName(input.fromName)} on ${plainOfferName(input.computer, 'your other computer')}**, sent by you\n\n${quote(input.message)}`
}

/**
 * Where an offered message stands, as the computer it is for tells it, one state each:
 * - `queued`: offered, waiting for the owner's Send there.
 * - `delivered`: kept in the chat of the bot it was sent to (`to`).
 * - `busy`: a Send of it is going on now (another window); asked again shortly.
 * - `offline`: it can't be checked against the offering bot's computer now, so it was not sent.
 * - `unsupported`: the computer it would go to, or the one it came from, takes no offered messages (an older Mousse).
 * - `unknown`: a Send whose answer was lost: looked up here by the offer's id before Send is offered again.
 */
export type BotOfferState = 'queued' | 'delivered' | 'busy' | 'offline' | 'unsupported' | 'unknown'

/** A bot of this computer an offered message may be sent to. */
export interface BotOfferRecipient {
  botId: string
  name: string
}

/** An offered message kept here: in whose chat, and when. */
export interface BotOfferDelivered {
  to: BotOfferRecipient
  at: string
}

/**
 * Why Send was refused on the computer the offer is for, before anything was kept. Only the code crosses into the
 * window, which says it in these words.
 */
export const BOT_OFFER_REFUSALS = {
  offer_unknown: 'This offer is not in the chat here any more.',
  offer_not_here: 'This offer is for another computer.',
  offer_changed: 'This offer changed. Read it again before you send it.',
  offer_offline: "Can't check this offer now: its computer is offline.",
  offer_busy: 'This offer is being sent now.',
  offer_sent: 'This offer was already sent to another bot.',
  recipient_closed: "That bot doesn't take messages from your bots on other computers. Turn it on in its About.",
  recipient_gone: 'That bot is no longer on this computer.',
  sender_blocked: "Messages from that computer's bots can't be sent here now.",
  too_many: `This computer took ${MAX_OFFERS_KEPT_PER_HOUR} offered messages in the last hour. Try again later.`,
  too_large: 'This message is too large to send.'
} as const
export type BotOfferRefusal = keyof typeof BOT_OFFER_REFUSALS
export const isBotOfferRefusal = (value: unknown): value is BotOfferRefusal => typeof value === 'string' && Object.hasOwn(BOT_OFFER_REFUSALS, value)

/**
 * The window's calls about offers, served by the computer the owner is at and never offered to another device or routed:
 * `bots.remote.offerSend` sends one (a person at a Mousse window only), and `bots.remote.offerState` names this
 * computer's bots that take offered messages and where each offer of one chat stands here.
 */
export const BOT_OFFER_METHODS = ['bots.remote.offerSend', 'bots.remote.offerState'] as const
export type BotOfferMethod = (typeof BOT_OFFER_METHODS)[number]
export interface BotOfferApi {
  /**
   * `botId`: the offering bot's qualified id. `messageId` and `seq`: the row the offer is on. `message`: the words the window
   * showed, which must be the offer's exactly. `to`: the bot of this computer to keep it for. `replayed`: it was kept
   * before (a retry, or another window's Send), for that same bot.
   */
  'bots.remote.offerSend': {
    params: { botId: string; messageId: string; seq: number; offerId: string; message: string; to: string }
    result: { state: 'delivered'; delivered: BotOfferDelivered; replayed?: true }
  }
  /** `offerIds`: the offers of that chat the window shows, at most `MAX_OFFER_STATE_IDS`. */
  'bots.remote.offerState': {
    params: { botId: string; offerIds: string[] }
    result: { recipients: BotOfferRecipient[]; delivered: Record<string, BotOfferDelivered> }
  }
}
/** The most offers one `bots.remote.offerState` names. */
export const MAX_OFFER_STATE_IDS = 200
