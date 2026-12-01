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
/** The offers the computer the owner writes from takes: offered messages, each sent by a person there (stage 1). */
export const BOT_OFFERS_VERSION = 1
/**
 * It also says what becomes of each (`bots.offers.outcome`) and may hold a grant for the chat (stage 2): the offers of a
 * turn its granting window started carry that message's run token back (`BOT_OFFER_RUN_KEY`).
 */
export const BOT_OFFERS_REPORTED = 2
/** What `offers` may say. */
export type BotOffersTaken = typeof BOT_OFFERS_VERSION | typeof BOT_OFFERS_REPORTED
export const isOffersTaken = (value: unknown): value is BotOffersTaken => value === BOT_OFFERS_VERSION || value === BOT_OFFERS_REPORTED
/** The `bots.chat.send` version from which a bot's computer takes `offers`. */
export const BOT_OFFERS_SEND_VERSION = 3
/** The `bots.chat.send` version from which it takes `offers: 2` and a run token: it reports outcomes and takes grants. */
export const BOT_GRANT_SEND_VERSION = 4
/**
 * The key the router of the computer the owner writes from adds to a message sent from the window that holds that chat's
 * grant (`bots.chat.send`): a token it made for this message alone and keeps with the grant. The bot's computer keeps it on
 * the turn the message starts and stamps it on that turn's offers; the model never sees or sets it.
 */
export const BOT_OFFER_RUN_KEY = 'run'
/** A run token: a UUID, lower case. */
export const isRunToken = (value: unknown): value is string => isOfferId(value)

/** An offer older than this is expired: never sent, by Send or by a grant. */
export const OFFER_TTL_MS = 24 * 60 * 60_000
/** A grant ends after this long without a message from its window or a message it sent on. */
export const CHAT_GRANT_IDLE_MS = 10 * 60_000
/** A grant ends this long after it was opened, however busy. */
export const CHAT_GRANT_MAX_MS = 60 * 60_000
/** At most this many bots of this computer in one grant. */
export const MAX_CHAT_GRANT_RECIPIENTS = 8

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
  /**
   * The run token of the owner's message that started the turn (`BOT_OFFER_RUN_KEY`), stamped by the bot's computer from
   * that turn: only the device it is for gets it, and sends the offer on its own only under the grant that made it.
   */
  run?: string
  /**
   * What became of it, as the device it is for said (`bots.offers.outcome`); `queued` until then, and `unsupported` when
   * that device does not say (an older Mousse). Absent on an offer made before outcomes.
   */
  state?: BotOfferStored
  /** `delivered`: the name of the bot it was sent to there. */
  sentTo?: string
  /** When `state` last changed. */
  stateAt?: string
}

/** What the device an offer is for may report of it. */
export const BOT_OFFER_OUTCOMES = ['delivered', 'busy', 'expired'] as const
export type BotOfferOutcome = (typeof BOT_OFFER_OUTCOMES)[number]
export const isBotOfferOutcome = (value: unknown): value is BotOfferOutcome => typeof value === 'string' && (BOT_OFFER_OUTCOMES as readonly string[]).includes(value)
/** What the bot's computer keeps on an offer's card. */
export type BotOfferStored = 'queued' | 'unsupported' | BotOfferOutcome

/** Whether an offer made at `at` is past its time (`OFFER_TTL_MS`) at `now`. A time that can't be read is past. */
export function offerExpired(at: string, now: number): boolean {
  const made = Date.parse(at)
  return !Number.isFinite(made) || now - made > OFFER_TTL_MS
}

/**
 * Where an offer stands, as the chat of the bot that offered it shows it: what the device it is for said, and `unknown`
 * when it is past its time with nothing said (a report that was lost).
 */
export function offerShownState(card: Pick<BotOfferCard, 'state'>, at: string, now: number): BotOfferStored | 'unknown' {
  const state = card.state ?? 'queued'
  return state === 'queued' && offerExpired(at, now) ? 'unknown' : state
}

/**
 * An offer as the chat turn of the bot that made it is told of it (its situation, issue #2490): what the device it was
 * for said, by `offerShownState`. Only `delivered` says it arrived, with the bot that device named.
 */
export interface BotRecentOffer {
  offerId: string
  message: string
  computer: string
  state: BotOfferStored | 'unknown'
  sentTo?: string
}

/** How many of its recent offers a chat turn is told of, and for how long after each was made or last changed. */
export const RECENT_OFFERS_LISTED = 3
export const RECENT_OFFERS_WINDOW_MS = 2 * OFFER_TTL_MS
/** How many of the newest offer rows in that window are read to find them: far more than a bot offers in two days. */
export const RECENT_OFFER_ROWS_READ = 64

/** The line of a chat turn whose owner's message came with "Allow for this chat" on (`BotOwnerTurn.run`). */
export const OFFER_ALLOWED_LINE = 'When your owner wrote this message, they had allowed this chat to send to selected bots on their computer. Only that computer knows which bots they picked.'

/**
 * Added to an owner's message that joins or continues a turn the chat was allowed for, when it came without that: from
 * then on the turn's offers wait for Send (`BotStore.narrowOwnerRun`).
 */
export const OFFER_ALLOWED_DROPPED_LINE = 'Your owner sent this message without "Allow for this chat", so what you offer from now on in this turn waits for their Send.'

/** The heading over a chat turn's recent offers, and what a later turn says once none is listed. */
export const RECENT_OFFERS_HEADING = 'Messages you offered recently (newest first):'
export const RECENT_OFFERS_NONE = 'Messages you offered recently: none now.'

/** One recent offer's line: `excerpt` (one line, short, screened by the caller) and what its computer said. */
export function recentOfferLine(excerpt: string, offer: Pick<BotRecentOffer, 'computer' | 'state' | 'sentTo'>): string {
  const quoted = `"${excerpt}"`
  const computer = plainOfferName(offer.computer, 'your other computer')
  switch (offer.state) {
    case 'delivered': return offer.sentTo ? `${quoted} — ${computer} confirmed delivery to ${plainOfferName(offer.sentTo)}.` : `${quoted} — ${computer} confirmed delivery. It didn't name the bot.`
    case 'busy': return `${quoted} — ${computer} reached its hourly limit. The offer was left for Send.`
    case 'expired': return `${quoted} — ${computer} reported that the offer expired.`
    case 'unsupported': return `${quoted} — This version of Mousse on ${computer} doesn't report delivery.`
    case 'unknown': return `${quoted} — A day passed without word from ${computer}. Delivery is unknown.`
    default: return `${quoted} — No word yet from ${computer}.`
  }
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
  return name.replace(/["\[\]*_`<>\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || fallback
}

/**
 * The words of the offering bot's row: what it is and for which computer. Where it stands (waiting there, sent, expired)
 * is the card's to say, as it changes; an app that doesn't draw the card shows the words after it (`plainOffer`).
 */
export function offerRowText(computer: string): string {
  return `I'd like to send a message to a bot on ${plainOfferName(computer, 'your other computer')}.`
}

/** An offer as plain text (`plainCard`): where it goes and the words, quoted. */
export function plainOffer(card: Pick<BotOfferCard, 'computer' | 'message' | 'to'>): string {
  const to = card.to ? ` (for ${plainOfferName(card.to)})` : ''
  return `Message for a bot on ${plainOfferName(card.computer, 'your other computer')}${to}:\n${quote(card.message)}`
}

const quote = (message: string): string => message.split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n')

/**
 * The card as `device` gets it from the bot's computer: never the node id kept there, and `forYou` with the run token
 * when the offer is that device's. With no device (a stream every device may read), never for anyone. An offer for a
 * device from before outcomes (`unsupported`) goes out in the shape that device reads (stage 1 takes no other field),
 * so its Send keeps working; only this computer's own chat shows that state.
 */
export function offerCardFor(card: BotOfferCard, device: string | undefined): BotOfferCard {
  const { node, forYou: _forYou, run, ...given } = card
  const { state: _state, sentTo: _sentTo, stateAt: _stateAt, ...older } = given
  const rest = card.state === 'unsupported' ? older : given
  const mine = device !== undefined && node !== undefined && node === device
  return { ...rest, ...(mine ? { forYou: true as const, ...(run ? { run } : {}) } : {}) }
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
 * - `expired`: past its time (`OFFER_TTL_MS`), or made under a grant that ended: never sent.
 */
export type BotOfferState = 'queued' | 'delivered' | 'busy' | 'offline' | 'unsupported' | 'unknown' | 'expired'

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
  too_large: 'This message is too large to send.',
  offer_expired: 'This offer expired.'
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
  /**
   * `offerIds`: the offers of that chat the window shows, at most `MAX_OFFER_STATE_IDS`. `expired`: those of them made
   * under a grant that is not open now (it ended, or this computer restarted since), which are never sent; one past its
   * time the window tells from its row. Absent from an older service.
   */
  'bots.remote.offerState': {
    params: { botId: string; offerIds: string[] }
    result: { recipients: BotOfferRecipient[]; delivered: Record<string, BotOfferDelivered>; expired?: string[] }
  }
}
/** The most offers one `bots.remote.offerState` names. */
export const MAX_OFFER_STATE_IDS = 200

/**
 * Why a chat grant ended (`BotChatGrantView.ended`):
 * - `ended`: End access.
 * - `left`: its window left the chat, or `closed`: closed.
 * - `idle`: nothing for `CHAT_GRANT_IDLE_MS`, or `expired`: `CHAT_GRANT_MAX_MS` since it opened.
 * - `offline`: the chat's connection to the bot's computer dropped or came back anew (either computer restarted).
 * - `private`: a bot it named was made private here, or no longer takes offered messages.
 * - `blocked`: the bot's computer was blocked here, or `removed`: removed, or no longer lists the bot.
 */
export const CHAT_GRANT_ENDS = ['ended', 'left', 'closed', 'idle', 'expired', 'offline', 'private', 'blocked', 'removed'] as const
export type BotChatGrantEnd = (typeof CHAT_GRANT_ENDS)[number]

/**
 * A chat grant ("Allow for this chat", issue #2490 stage 2) as a window sees it. It is kept on this computer alone, for
 * one bot of another computer: while it is open, what that bot offers one of `recipients` is sent here without a Send,
 * when the turn that offered it was started by a message from the window that opened it.
 */
export interface BotChatGrantView {
  active: boolean
  /** This window opened it: its messages are covered, and it ends it. Another window shows it only. */
  mine?: true
  /** The bots of this computer it names. */
  recipients: BotOfferRecipient[]
  openedAt?: string
  /**
   * When it ends unless its window sends a message first: the earlier of its idle time and its end. Windows learn that
   * it opened or ended from `bots.changed` with `grant` (the bot's qualified id), and read it again.
   */
  endsAt?: string
  /** None is open: why the last one ended, while this computer remembers. */
  ended?: BotChatGrantEnd
  /** The bot's computer takes no grants (an older Mousse): offers there wait for Send, as before. */
  unsupported?: true
}

/**
 * Why a grant was not opened. Only the code crosses into the window, which says it in these words.
 */
export const BOT_GRANT_REFUSALS = {
  grant_unsupported: "That bot's computer needs a newer Mousse to allow this.",
  grant_elsewhere: 'Another window allowed this chat. End it there first.',
  grant_not_shown: 'Open the chat first, then allow it.',
  grant_offline: "That bot's computer is offline.",
  grant_recipients: 'Pick at least one bot that takes messages from your bots on other computers.',
  recipient_closed: BOT_OFFER_REFUSALS.recipient_closed,
  recipient_gone: BOT_OFFER_REFUSALS.recipient_gone,
  sender_blocked: BOT_OFFER_REFUSALS.sender_blocked
} as const
export type BotGrantRefusal = keyof typeof BOT_GRANT_REFUSALS
export const isBotGrantRefusal = (value: unknown): value is BotGrantRefusal => typeof value === 'string' && Object.hasOwn(BOT_GRANT_REFUSALS, value)

/**
 * The window's calls about chat grants, served by this computer alone and never routed or offered to another device:
 * open one (a person at a Mousse window showing that chat), end it (that window), and read it (any window).
 */
export const BOT_GRANT_METHODS = ['bots.remote.grantOpen', 'bots.remote.grantEnd', 'bots.remote.grantState'] as const
export type BotGrantMethod = (typeof BOT_GRANT_METHODS)[number]
export interface BotGrantApi {
  /** `botId`: the bot of another computer (qualified id). `recipients`: bots of this computer. */
  'bots.remote.grantOpen': { params: { botId: string; recipients: string[] }; result: { grant: BotChatGrantView } }
  'bots.remote.grantEnd': { params: { botId: string }; result: { grant: BotChatGrantView } }
  'bots.remote.grantState': { params: { botId: string }; result: { grant: BotChatGrantView } }
}
