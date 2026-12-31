import type { NodeCapability } from '../../net/capabilities'
import { BOTS_PERSONAL_V2_CAPABILITY, type BotsPersonalV2Method } from './methods'
import { BOT_ATTACHMENT_WIDTH_VERSION, BOT_LARGE_SEND_VERSION, BOT_SHOWN_FILE_VERSION } from './remoteFiles'
import { BOT_KEYS, type MethodRefs } from '../../bridge/refDeclarations'

/**
 * Who on this computer may call a local method, when not every client of the profile may: `window`, only the app's own
 * window (`clientType` gui); `this_computer`, its window or its command line. A call that came through Bridge (another
 * computer's routed call) is refused either way, with `forbidden` and `refusal`'s words.
 */
/** The `bots.chat.send` version from which a bot's computer takes `spoken`; an older one is sent the message without it. */
export const BOT_SPOKEN_SEND_VERSION = 5

/**
 * The `bots.chat.send` version from which a bot's computer takes `questionId` (which of the questions a message asked
 * together a reply answers); an older one is sent the message without it, and answers the message's first question.
 */
export const BOT_QUESTION_SEND_VERSION = 6

/** The `bots.chat.send` version from which a bot's computer takes `quotes`; an older one is sent the message without them. */
export const BOT_QUOTES_SEND_VERSION = 7

/** The `bots.chat.stop` version from which a bot's computer takes `activationId`; an older one is sent the Stop without it. */
export const BOT_CHAT_STOP_TURN_VERSION = 2

export interface BotMethodCallers {
  callers: 'window' | 'this_computer'
  refusal: string
}

/** How this computer's own clients call a bot method (the daemon's `bots.*` handlers). */
export interface BotMethodLocal {
  /** The exact keys it takes, besides `profileId`. Any other key is `invalid_params`. */
  keys: readonly string[]
  /** The protocol capability it is offered under. */
  capability: string
  /** Absent: any client of the profile. */
  only?: BotMethodCallers
}

/**
 * How the user's other devices (phones and other computers) call a bot method here (`remoteBotMethods`). A method
 * without it is never offered to another device.
 */
export interface BotMethodRemote {
  /** The Net capability the call needs. */
  capability: NodeCapability
  /** A change: its result is kept in the request ledger, and a retry gets it back. A read is never kept. */
  mutating: boolean
  /** The keys it must have, and those it may have; any other is `bad_request`. */
  required: readonly string[]
  optional?: readonly string[]
  /** The version `net.info` reports for it (`bots`), when above 1, so a device sends only keys this computer knows. */
  version?: number
  /**
   * Only another computer's bot engine sends it, for one of its bots (`bot_send`): a window's routed call
   * (`BotRouter.dispatch`) is refused, so no window speaks as a bot.
   */
  fromBot?: true
  /**
   * The keys that hold secret values (`/secform`'s `values`): no part of what the request ledger matches a retry on, so
   * the ledger keeps not even a hash of one. The result it keeps names the secrets only.
   */
  secret?: readonly string[]
}

/**
 * Every row declares the references in its call and result (`refDeclarations.ts`): a bot's result is read by the bot
 * rule (`BOT_KEY_RULE`), and a call that names a bot (`botId`) runs on that bot's computer. A row without `remote` is
 * this computer's own clients' only; another device calls the others, and only with Full here (`AccessGate`).
 */
export type BotMethodRow = { local?: BotMethodLocal; remote?: BotMethodRemote; refs: MethodRefs }

const chat = (keys: readonly string[], only?: BotMethodCallers): BotMethodLocal => ({ keys, capability: BOTS_PERSONAL_V2_CAPABILITY, ...(only ? { only } : {}) })
const THIS_COMPUTER: BotMethodCallers = { callers: 'this_computer', refusal: 'Change this on the computer the bot lives on.' }
const reads = (required: readonly string[], optional?: readonly string[], version?: number): BotMethodRemote => ({ capability: 'read', mutating: false, required, ...(optional ? { optional } : {}), ...(version ? { version } : {}) })
const chats = (required: readonly string[], optional?: readonly string[], version?: number): BotMethodRemote => ({ capability: 'chat', mutating: true, required, ...(optional ? { optional } : {}), ...(version ? { version } : {}) })
/** An action that changes nothing kept: its result is never saved, and a retry runs it again (the bot's browser). */
const acts = (required: readonly string[], optional?: readonly string[], version?: number): BotMethodRemote => ({ capability: 'write', mutating: false, required, ...(optional ? { optional } : {}), ...(version ? { version } : {}) })
/**
 * The key a device's router adds to a person's answer from a Mousse window (`bots.chainHold.answer`), always `person`. The
 * bot's computer takes the answer only with it; a window never sets it itself. A phone sets it on its own calls: it
 * carries only its person, and no agent runs on it. The same word as the routed thread rows' `ROUTED_SEND_WINDOW_KEY`.
 */
export const BOT_PERSON_KEY = 'window'
/** A bot's system instructions are read and edited in a Mousse window only. */
const SYSTEM_TEXT_CALLERS: BotMethodCallers = { callers: 'window', refusal: "Change a bot's system instructions in the Mousse window." }
/** A bot's command sandbox is changed in a Mousse window only. */
const FILE_ACCESS_CALLERS: BotMethodCallers = { callers: 'window', refusal: "Change a bot's file access in the Mousse window." }
const SANDBOX_CALLERS: BotMethodCallers = { callers: 'window', refusal: "Change a bot's command sandbox in the Mousse window." }
/** `/secform`'s secrets are shared with a bot, listed and revoked by a person at a Mousse window only. */
const SECRET_SHARE_CALLERS: BotMethodCallers = { callers: 'window', refusal: 'Share secrets from a Mousse window.' }
/** A call about one bot: its `botId` picks the computer, and its result is read by the bot rule. */
const BY_BOT: MethodRefs = { ...BOT_KEYS, target: 'botId' }
/** A call from a bot of the calling computer (`from.botId`): that bot is the calling computer's, wherever it is read. */
const FROM_A_BOT: MethodRefs = { ...BOT_KEYS, target: 'botId', params: { bots: ['from.botId'], pointers: ['from.botId'] } }
/** A call from a thread of the calling computer (`thread.id`): that thread is the calling computer's. */
const FROM_A_THREAD: MethodRefs = { ...BOT_KEYS, target: 'botId', params: { threads: ['thread.id'], pointers: ['thread.id'] } }
const writes = (required: readonly string[], optional?: readonly string[], version?: number): BotMethodRemote => ({ capability: 'write', mutating: true, required, ...(optional ? { optional } : {}), ...(version ? { version } : {}) })

/**
 * Every personal-bot method, local and remote, in one place: what this
 * computer's clients send (`local`), and whether and how the user's other devices may call it (`remote`). The daemon's
 * registrations, `remoteBotMethods` (and its one gate) and the bot rows of `METHOD_ACCESS` are all made from it, so a
 * method is added here once. Each row's handler stays with its registration in the daemon, keyed by the row's name.
 *
 * The remote keys differ from the local ones where a device has no use for them: `staged` files instead of a message's
 * `attachments` (which name files on this computer).
 */
export const BOT_METHODS = {
  // ---------------------------------------------------------------- the Bot UI (`bots.personal.v2`)
  'bots.personal.list': { local: chat([]), refs: { ...BOT_KEYS, result: { bots: ['bots[].id'] } } },
  'bots.create': {
    // `extensions`: New bot's Extensions step (installed extensions to connect), on this computer only.
    local: chat(['look', 'name', 'description', 'clientRequestId', 'slots', 'image', 'sandbox', 'extensions']),
    // 3: the rows and the Images row of New bot "Lives on" (`slots`, `image`), each as the bot's computer offers them.
    // 4: its Sandbox step (`sandbox`).
    remote: writes(['look', 'description', 'clientRequestId'], ['name', 'slots', 'image', 'sandbox'], 4), refs: BOT_KEYS
  },
  'bots.get': { local: chat(['botId']), remote: reads(['botId']), refs: BY_BOT },
  // 2: `description`, the bot's instructions as About edits them.
  'bots.update': { local: chat(['botId', 'name', 'look', 'description']), remote: writes(['botId'], ['name', 'look', 'description'], 2), refs: BY_BOT },
  'bots.personal.pause': { local: chat(['botId']), remote: writes(['botId']), refs: BY_BOT },
  'bots.personal.resume': { local: chat(['botId']), remote: writes(['botId']), refs: BY_BOT },
  'bots.delete': { local: chat(['botId']), remote: writes(['botId']), refs: BY_BOT },
  // A bot's browser on phones and other computers (`legacyBotBrowser.ts`): its state, a hold of the tab a view follows,
  // the hold's numbered input, and Show or Close of a tab (Close at Full, checked there). Version 2 of `send`: typed text carries the
  // focus generation it was typed for and is refused as `focus-changed` once that moved on. Pictures come on a
  // `mousse.botview` stream of their own, never in a call.
  'bots.browser.get': { remote: reads(['botId'], ['viewId']), refs: BY_BOT },
  'bots.browser.hold': { remote: acts(['botId', 'viewId', 'request']), refs: BY_BOT },
  'bots.browser.send': { remote: acts(['botId', 'viewId', 'holdId', 'inputs'], undefined, 2), refs: BY_BOT },
  'bots.browser.tab': { remote: acts(['botId', 'viewId', 'request']), refs: BY_BOT },
  'bots.browser.resume': { remote: acts(['botId', 'viewId', 'holdId', 'requestId']), refs: BY_BOT },
  'bots.browser.resumeAsk': { local: chat(['botId', 'workId', 'askId']), refs: BY_BOT },
  'bots.chat.list': { local: chat(['botId', 'beforeSeq', 'limit']), remote: reads(['botId'], ['beforeSeq', 'limit']), refs: BY_BOT },
  // `thread.prepare` for a bot's chat: voice chat opened on it, or its last reply was just played.
  'bots.chat.prepare': { remote: { capability: 'chat', mutating: false, required: ['botId'] }, refs: BY_BOT },
  'bots.chat.send': {
    local: chat(['botId', 'text', 'attachments', 'clientRequestId', 'replyTo', 'spoken', 'questionId', 'quotes']),
    // `staged`: files another device sent ahead with `bots.stage`, for this bot and from that device alone. 2: `sent`,
    // the files of a send that device opened for this bot's chat (`bots.send.open`), each with its name; never with `staged`.
    // 3: `offers` (`BOT_OFFERS_KEY`), set by the sending computer's router: it takes offered messages (`bot_offer`).
    // 4: `offers: 2`, it also reports what becomes of each; and `run` (`BOT_OFFER_RUN_KEY`), the token of a message sent
    // under its chat grant, which the turn's offers carry back.
    // 5: `spoken`, a voice chat's message: the bot keeps its reply short, to be read aloud (`BOT_SPOKEN_SEND_VERSION`).
    // 6: `questionId`, with `replyTo`: which of the questions that message asked together the reply answers
    // (`BOT_QUESTION_SEND_VERSION`).
    // 7: `quotes`, where the message's quotes were selected (`SentQuoteSource`, `BOT_QUOTES_SEND_VERSION`).
    remote: chats(['botId', 'text', 'clientRequestId'], ['replyTo', 'staged', 'sent', 'offers', 'run', 'spoken', 'questionId', 'quotes'], BOT_QUOTES_SEND_VERSION), refs: BY_BOT
  },
  // What became of an offered message, from the computer it is for (issue #2490): sent by that computer's router itself,
  // never a window (`fromBot`), and taken only for an offer made for that device.
  // The same outcome again changes nothing, so it is not kept in the request ledger.
  'bots.offers.outcome': { remote: { capability: 'chat', mutating: false, required: ['botId', 'offerId', 'state'], optional: ['to'], fromBot: true }, refs: BY_BOT },
  // 2: `activationId`, the turn the chat shows: a notice's turn stops alone (`BOT_CHAT_STOP_TURN_VERSION`).
  'bots.chat.stop': { local: chat(['botId', 'activationId']), remote: chats(['botId'], ['activationId'], BOT_CHAT_STOP_TURN_VERSION), refs: BY_BOT },
  'bots.chat.markRead': { local: chat(['botId', 'seq']), remote: chats(['botId', 'seq']), refs: BY_BOT },
  // Holds the bot's messages for a few seconds, and keeps nothing: a retry only holds them again.
  'bots.chat.typing': { local: chat(['botId']), remote: { capability: 'chat', mutating: false, required: ['botId'] }, refs: BY_BOT },
  // Moves a message into the chat once: a retry finds it there.
  'bots.chat.bringUp': { local: chat(['botId', 'messageId']), remote: { capability: 'chat', mutating: false, required: ['botId'], optional: ['messageId'] }, refs: BY_BOT },
  // Allow on a permission ask is a grant, and Not now answers the same card.
  'bots.asks.answer': { local: chat(['botId', 'askId', 'answer']), remote: chats(['botId', 'askId', 'answer']), refs: BY_BOT },
  'bots.permissions.set': {
    local: chat(['botId', 'permissionId', 'enabled'], { callers: 'window', refusal: 'Change permissions in the app window.' }),
    remote: writes(['botId', 'permissionId', 'enabled']), refs: BY_BOT
  },
  'bots.permissions.revoke': { local: chat(['botId', 'permissionId']), remote: writes(['botId', 'permissionId']), refs: BY_BOT },
  // `model`: a model by name, which the bot's computer saves as a pick on an entry of its own that offers it.
  'bots.schedules.add': { local: chat(['botId', 'when', 'prompt', 'model']), remote: writes(['botId', 'when', 'prompt'], ['model']), refs: BY_BOT },
  'bots.schedules.remove': { local: chat(['botId', 'scheduleId']), remote: writes(['botId', 'scheduleId']), refs: BY_BOT },
  // Pause and Resume on an automation's row. `scheduled.pause` never answers another device for a bot's automation.
  'bots.schedules.setPaused': { local: chat(['botId', 'scheduleId', 'paused']), remote: writes(['botId', 'scheduleId', 'paused']), refs: BY_BOT },
  // Runs on: the bot's models and the entries they are on, as the bot's computer has them.
  'bots.model.get': { local: chat(['botId']), remote: reads(['botId']), refs: BY_BOT },
  'bots.memory.list': { local: chat(['botId', 'history']), remote: reads(['botId']), refs: BY_BOT },
  'bots.memory.forget': { local: chat(['botId', 'id']), remote: writes(['botId', 'id']), refs: BY_BOT },
  // Writes a new folder into a folder of the bot's computer: from another device, one that could be a project for it.
  // Version 2: `askId`, an open memory export ask the export answers (`BotChatService.memoryExportForAsk`): claimed before
  // anything is written, so a Not now elsewhere can't land in between, and answered Allow once the files are there.
  'bots.memory.export': { local: chat(['botId', 'dir']), remote: writes(['botId', 'dir'], ['askId'], 2), refs: BY_BOT },

  // ---------------------------------------------------------------- added after the Bot UI set (`BOTS_WORK_METHODS`)
  'bots.reminders.snooze': { local: chat(['botId', 'messageId', 'choice']), remote: chats(['botId', 'messageId', 'choice']), refs: BY_BOT },
  'bots.work.stop': { local: chat(['botId', 'workId']), remote: chats(['botId', 'workId']), refs: BY_BOT },
  'bots.reminders.cancel': { local: chat(['botId', 'reminderId']), remote: writes(['botId', 'reminderId']), refs: BY_BOT },
  // Undo on a reminder's row: one the owner cancelled a moment ago waits again (`BotEngine.restoreReminder`).
  'bots.reminders.restore': { local: chat(['botId', 'reminderId']), remote: writes(['botId', 'reminderId']), refs: BY_BOT },
  // New bot's choices on the computer it will live on: its models, and its devices for the Devices step.
  'bots.model.choices': { local: chat([]), remote: reads([]), refs: BOT_KEYS },
  // Names of bots of other computers this one knows: never offered to another device.
  'bots.reach.list': { local: chat(['botId']), refs: BY_BOT },
  'bots.model.setSlots': { local: chat(['botId', 'slots']), remote: writes(['botId', 'slots']), refs: BY_BOT },
  'bots.model.setImage': { local: chat(['botId', 'pick']), remote: writes(['botId', 'pick']), refs: BY_BOT },
  // The owner's reaction, from any device that may chat with the bot; the bot reads it with its next turn.
  'bots.chat.react': { local: chat(['botId', 'messageId', 'emoji']), remote: chats(['botId', 'messageId', 'emoji']), refs: BY_BOT },
  // What the owner did not hear of its replies in voice chat (`HeardPart`); the bot is told with its next turn. Kept only
  // in memory, and a send waits for it, so it is not kept in the request ledger.
  'bots.chat.heard': { local: chat(['botId', 'parts']), remote: { capability: 'chat', mutating: false, required: ['botId', 'parts'] }, refs: BY_BOT },
  'bots.chat.voiceAnswer': { local: chat(['botId', 'askId', 'values']), remote: { capability: 'chat', mutating: false, required: ['botId', 'askId', 'values'] }, refs: BY_BOT },
  // The owner's Undo on Mousse's line about settings the bot changed: a person's at a Mousse window, here or on another
  // device, as for `bots.chainHold.answer`.
  'bots.settings.undo': {
    local: chat(['botId', 'messageId'], { callers: 'window', refusal: 'Undo this in a Mousse window.' }),
    remote: chats(['botId', 'messageId', BOT_PERSON_KEY]), refs: BY_BOT
  },
  // A picture from the web a message of the bot shows, fetched and kept by the bot's computer, in pieces. Only an address
  // the named message shows as a picture is fetched: another device asks the bot's computer, which fetches it, never
  // the web itself.
  // Version 2: `width` reads the picture drawn as wide as the box that shows it (`BOT_FILE_PICTURES_VERSION`).
  'bots.chat.webPicture': { local: chat(['botId', 'messageId', 'src', 'offset', 'width']), remote: reads(['botId', 'messageId', 'src'], ['offset', 'width'], 2), refs: BY_BOT },
  // Version 2: `answers`, a card of a thread's questions answered together, in place of one `choice`.
  'bots.questions.answer': {
    local: chat(['botId', 'questionId', 'choice', 'answers', 'clientRequestId']),
    remote: chats(['botId', 'questionId', 'clientRequestId'], ['choice', 'answers'], 2), refs: BY_BOT
  },
  // Skip closes a question with no answer: what asked carries on without it (or with the bot's own default). It grants nothing.
  'bots.questions.skip': { local: chat(['botId', 'questionId']), remote: chats(['botId', 'questionId']), refs: BY_BOT },
  'bots.memory.edit': { local: chat(['botId', 'id', 'text']), remote: writes(['botId', 'id', 'text']), refs: BY_BOT },
  // A held action runs within the permissions the bot already has: sending it grants nothing.
  'bots.actions.answer': {
    local: chat(['botId', 'actionId', 'digest', 'answer']),
    remote: chats(['botId', 'actionId', 'digest', 'answer']), refs: BY_BOT
  },
  // The owner's `/clear`, `/forget`, `/forget history`, `/reset` and a custom slot of `/model`, run on the bot's computer.
  'bots.chat.clear': { local: chat(['botId']), remote: writes(['botId']), refs: BY_BOT },
  'bots.memory.wipe': { local: chat(['botId', 'keep']), remote: writes(['botId'], ['keep']), refs: BY_BOT },
  'bots.reset': { local: chat(['botId']), remote: writes(['botId']), refs: BY_BOT },
  'bots.model.setCustom': { local: chat(['botId', 'name', 'pick', 'description']), remote: writes(['botId', 'name', 'pick'], ['description']), refs: BY_BOT },
  // Only the owner lets bots go on messaging each other (issue #1443): a person at a Mousse window, on this computer or
  // on another device (#2045). Continue sends only what the bot already sent, within its permissions: it grants nothing.
  // From another device the call carries `window: person`, which the device's router sets for a window's call and for
  // nothing else (`BotRouter`), as `threads.chainHold` does: an authenticated device alone is not a person.
  'bots.chainHold.answer': {
    local: chat(['botId', 'holdId', 'answer'], { callers: 'window', refusal: 'Answer this in a Mousse window.' }),
    remote: chats(['botId', 'holdId', 'answer', BOT_PERSON_KEY]), refs: BY_BOT
  },
  // About → System instructions: Mousse's own text of the bot's chat turns, read and edited by a person at a Mousse
  // window alone, here or on another device (its router marks a window's call with `window: person`, as for
  // `bots.chainHold.answer`): no bot, thread it started or command line reads or rewrites a bot's instructions.
  'bots.systemInstructions.get': { local: chat(['botId'], SYSTEM_TEXT_CALLERS), remote: reads(['botId', BOT_PERSON_KEY]), refs: BY_BOT },
  // Version 2: `expectedRevision`, the revision the device read (`BotSystemInstructions.revision`): refused as `stale` once
  // the instructions changed since.
  'bots.systemInstructions.set': { local: chat(['botId', 'text', 'expectedRevision'], SYSTEM_TEXT_CALLERS), remote: writes(['botId', 'text', BOT_PERSON_KEY], ['expectedRevision'], 2), refs: BY_BOT },
  // About → Can use → Sandbox commands (docs/plans/bot-sandbox-setting.md): the owner's setting, changed and installed
  // for by a person at a Mousse window alone, here or on another device (its router marks a window's call with
  // `window: person`, as for the system instructions). No bot, thread it started or command line changes it.
  'bots.sandbox.get': { local: chat(['botId', 'recheck']), remote: reads(['botId'], ['recheck']), refs: BY_BOT },
  'bots.sandbox.set': { local: chat(['botId', 'sandbox', 'network', 'servers', 'removeAllowance', 'expectedRevision'], SANDBOX_CALLERS), remote: writes(['botId', BOT_PERSON_KEY], ['sandbox', 'network', 'servers', 'removeAllowance', 'expectedRevision']), refs: BY_BOT },
  'bots.sandbox.install': { local: chat(['botId', 'entry'], SANDBOX_CALLERS), remote: acts(['botId', BOT_PERSON_KEY], ['entry']), refs: BY_BOT },
  'bots.fileAccess.get': { local: chat(['botId']), remote: reads(['botId']), refs: BY_BOT },
  'bots.fileAccess.set': { local: chat(['botId', 'change', 'expectedRevision', 'askId'], FILE_ACCESS_CALLERS), remote: writes(['botId', BOT_PERSON_KEY, 'change', 'expectedRevision'], ['askId']), refs: BY_BOT },
  // A background command the sandbox kept (its card's Allow once or Keep allowing), answered by the same person alone.
  'bots.sandbox.launch': { local: chat(['botId', 'launchId', 'answer', 'expectedRevision'], SANDBOX_CALLERS), remote: writes(['botId', 'launchId', 'answer', 'expectedRevision', BOT_PERSON_KEY]), refs: BY_BOT },
  // A server of the bot's sandbox opened to its owner (Local servers, or a server ask's card), or closed: the same person alone.
  'bots.sandbox.forward': { local: chat(['botId', 'change', 'expectedRevision', 'askId'], SANDBOX_CALLERS), remote: writes(['botId', 'change', 'expectedRevision', BOT_PERSON_KEY], ['askId']), refs: BY_BOT },
  // `/secform` in the bot's chat: a person at a Mousse window shares named secrets with the bot, reads their chips and
  // revokes them, here or on another device (its router marks a window's call with `window: person`). The values travel
  // in `values`, apart from the names in `fields`, go once into the secret store of the bot's computer for its chat, and
  // are left out of the request ledger's match (`secret`). No reply holds a value.
  'bots.secrets.share': {
    local: chat(['botId', 'fields', 'values', 'expiry', 'singleUse'], SECRET_SHARE_CALLERS),
    remote: { ...chats(['botId', 'fields', 'values', 'expiry', BOT_PERSON_KEY], ['singleUse']), secret: ['values'] }, refs: BY_BOT
  },
  'bots.secrets.list': { local: chat(['botId'], SECRET_SHARE_CALLERS), remote: reads(['botId', BOT_PERSON_KEY]), refs: BY_BOT },
  'bots.secrets.revoke': { local: chat(['botId', 'shareId'], SECRET_SHARE_CALLERS), remote: chats(['botId', 'shareId', BOT_PERSON_KEY]), refs: BY_BOT },
  // The secrets the bot asks for (`secret_request`), whichever of its turns asked: a person at a Mousse window reads the
  // open cards and answers them, here or on another device, as `/secform` above. `value` goes once into the secret store
  // of the bot's computer and is left out of the request ledger's match. No reply holds it; a refusal is a reply
  // (`{ ok: false, code, error }`), so the device knows nothing was kept.
  'bots.secrets.requests.list': { local: chat(['botId'], SECRET_SHARE_CALLERS), remote: reads(['botId', BOT_PERSON_KEY]), refs: BY_BOT },
  'bots.secrets.requests.answer': {
    local: chat(['botId', 'requestId', 'value', 'keep'], SECRET_SHARE_CALLERS),
    remote: { ...chats(['botId', 'requestId', 'value', 'keep', BOT_PERSON_KEY]), secret: ['value'] }, refs: BY_BOT
  },
  'bots.secrets.requests.useSaved': { local: chat(['botId', 'requestId'], SECRET_SHARE_CALLERS), remote: chats(['botId', 'requestId', BOT_PERSON_KEY]), refs: BY_BOT },
  'bots.secrets.requests.decline': { local: chat(['botId', 'requestId'], SECRET_SHARE_CALLERS), remote: chats(['botId', 'requestId', BOT_PERSON_KEY]), refs: BY_BOT },
  // The face picture is the app window's drawing of the bot's look: no agent, CLI or other device writes it.
  'bots.facePicture.save': { local: chat(['botId', 'key', 'png'], { callers: 'window', refusal: "Only the Mousse window saves a bot's face picture." }), refs: BY_BOT },

  // ---------------------------------------------------------------- another device only
  // A picture from a bot's chat, in parts; this computer's app reads the file itself.
  // It stays until the phone app moves to `bots.chat.file` (#2023). Version 2: a picture drawn as wide as the box that
  // shows it (`width`, `BOT_ATTACHMENT_WIDTH_VERSION`).
  'bots.chat.attachment': { remote: reads(['botId', 'messageId', 'index'], ['offset', 'width'], BOT_ATTACHMENT_WIDTH_VERSION), refs: BY_BOT },
  // A file of the bot's files folder, in pages (never SVG); this computer's app reads the file itself. Version 2: a
  // picture drawn as wide as the box that shows it (`width`), and its first page saying what it is (`describe`).
  // Version 3: a file up to 50 MiB (`BOT_LARGE_FILE_VERSION`); before, 25 MiB. Version 4: also a picture a message of
  // the bot shows by its full path outside that folder, named through the message (`BOT_SHOWN_FILE_VERSION`).
  'bots.chat.file': { remote: reads(['botId', 'path'], ['offset', 'width', 'describe'], BOT_SHOWN_FILE_VERSION), refs: BY_BOT },
  // One folder of the bot's files folder (`path`, '' or absent for the folder itself), for the side panel's Files of
  // another computer: names, kinds and sizes only, of exactly the files `bots.chat.file` reads. At Use, as that is.
  'bots.files.list': { remote: reads(['botId'], ['path']), refs: BY_BOT },
  // A file for a message to the bot, sent ahead in parts: the first names it (`name`, `size`), the rest its `stage`.
  // Version 2: a file up to 50 MiB, SVG included (`BOT_LARGE_SEND_VERSION`); before, 25 MiB.
  'bots.stage': { remote: chats(['botId', 'clientRequestId', 'offset', 'dataB64'], ['name', 'size', 'stage'], BOT_LARGE_SEND_VERSION), refs: BY_BOT },
  // The files of a message to the bot, sent with it: a send's id and each file's size and digest, in order, answered with
  // where each stands there. Their bytes go on the bulk lane, and the message names them (`bots.chat.send`'s `sent`).
  // Version 2: a file up to 50 MiB (`BOT_LARGE_SEND_VERSION`); before, 25 MiB.
  'bots.send.open': { remote: chats(['botId', 'send', 'items'], undefined, BOT_LARGE_SEND_VERSION), refs: BY_BOT },
  // An applet a message of the bot shows (`messageId`), named by its id and revision: its source and its saved state, in
  // pages, and its state saved back here, which owns it. This computer's app runs its bots' applets from their threads.
  'bots.applets.get': { remote: reads(['botId', 'messageId', 'appletId', 'revisionId'], ['offset']), refs: BY_BOT },
  'bots.applets.state.get': { remote: reads(['botId', 'messageId', 'appletId', 'revisionId'], ['offset']), refs: BY_BOT },
  'bots.applets.state.save': { remote: chats(['botId', 'messageId', 'appletId', 'revisionId', 'state']), refs: BY_BOT },
  // Moving a personal bot between computers: Full bot access on both computers. Source prepares/reads/finalizes;
  // target takes the parts and commits atomically (`bots.transfer.part` and `bots.transfer.import`, like `bots.create`,
  // name no existing bot there). A part is written at its own offset, so a retry writes it again and nothing of the
  // thousands a large file makes is kept in the request ledger.
  'bots.transfer.prepare': { remote: writes(['botId', 'transferId']), refs: BY_BOT },
  'bots.transfer.read': { remote: reads(['botId', 'transferId', 'kind'], ['path', 'offset']), refs: BY_BOT },
  'bots.transfer.finalize': { remote: writes(['botId', 'transferId', 'action']), refs: BY_BOT },
  'bots.transfer.part': { remote: acts(['transferId', 'kind', 'size', 'offset', 'dataB64'], ['path', 'filesBytes']), refs: BOT_KEYS },
  'bots.transfer.import': { remote: writes(['transferId', 'op'], ['bundleSize', 'bundleSha256', 'fileCount', 'private']), refs: BOT_KEYS },
  // A message to the bot from one of the owner's bots on the calling computer (`bot_send`, `thread_send` to
  // `bot:<name>`): it shows in this bot's chat as that bot's and starts a chat turn here that no person started. Use, as
  // any message to the bot. `from`: the sending bot (`{ botId, name, chain }`); `clientRequestId`: the message's id, so
  // a retry is the same message; `since`: when the sender's owner last wrote to it (the repeat guard's start).
  // Version 2 takes a webhook's origin (`webhookRooted`); 3 takes `replyChannel`: the bot may answer through its own
  // computer's outbox even when the sender is not shared with that computer (`botOutbox.ts`).
  'bots.botMessage.send': { remote: { ...chats(['botId', 'from', 'message', 'clientRequestId'], ['since', 'webhookRooted', 'replyChannel'], 3), fromBot: true }, refs: FROM_A_BOT },
  // The messages bot `botId` here keeps waiting for the calling computer (`botOutbox.ts`): replies to its bots and the
  // owner's tags. Only the bot's own computer answers it, and only with those for the caller. Use, as reading its chat.
  'bots.botMessage.outbox': { remote: { ...reads(['botId'], ['readsStarters']), fromBot: true }, refs: BY_BOT },
  // What became of one of them, said by the computer that pulled it; only that computer's say counts.
  'bots.botMessage.outboxOutcome': { remote: { ...chats(['botId', 'id', 'state', 'clientRequestId'], ['name']), fromBot: true }, refs: BY_BOT },
  // A message this computer's bot gets carried by the calling computer (`botOutbox.ts`, `BOT_CARRY_METHOD`): that computer
  // pulled it from a bot of a third computer that it reaches and that does not reach this one. Text only; the bot's switch
  // holds it as it holds any message from another computer's bot. `from`: `{ route, name }`, the sender as the calling
  // computer names it (never its id or computer); `kind`: `tag`, `bot` or `reply` (with `replyTo`, a message of this bot's
  // the same computer carried); `clientRequestId`: the message's id there, so a retry is the same message.
  'bots.botMessage.carry': { remote: { ...chats(['botId', 'kind', 'from', 'text', 'clientRequestId'], ['replyTo']), fromBot: true }, refs: BY_BOT },
  // News for a bot here from the bot of the calling computer it messaged (`BotEngine.receiveRelayNews`).
  'bots.botMessage.news': { remote: { ...chats(['botId', 'from', 'messageId', 'clientRequestId', 'state', 'text'], ['questions']), fromBot: true }, refs: FROM_A_BOT },
  // A message to the bot from a thread's agent on the calling computer, whose person tagged this bot in the message that
  // opened the turn (`thread_send` to `bot:<id>`): a turn in this bot's chat, framed as from that thread, as
  // `message_parent` is. Never a bot's or the owner's message. `thread`: `{ id, title }` there; `clientRequestId`: the
  // message's id, so a retry is the same message; `webhookRooted`: a webhook request started that turn's chain, or that
  // computer can't follow it back.
  'bots.threadMessage.send': { remote: { ...chats(['botId', 'thread', 'message', 'clientRequestId'], ['webhookRooted']), fromBot: true }, refs: FROM_A_THREAD },

  // ---------------------------------------------------------------- a private bot
  // Seen on its own computer alone, so whoever makes it private from another one no longer finds it.
  'bots.private.set': { local: chat(['botId', 'private'], THIS_COMPUTER), remote: writes(['botId', 'private']), refs: BY_BOT },
  // Whether the bot takes offered messages (issue #2490): set on its own computer alone, never from another device.
  'bots.offers.set': { local: chat(['botId', 'open'], THIS_COMPUTER), refs: BY_BOT }
} as const satisfies Record<string, BotMethodRow>

type Rows = typeof BOT_METHODS
export type BotMethod = keyof Rows
/** The methods another device may call here. */
export type RemoteBotMethod = { [M in BotMethod]: Rows[M] extends { remote: BotMethodRemote } ? M : never }[BotMethod]
/** The methods this computer's own clients call. */
export type LocalBotMethod = { [M in BotMethod]: Rows[M] extends { local: BotMethodLocal } ? M : never }[BotMethod]

/** The local rows are exactly the methods the published list names; a row missing or extra fails to compile. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const LISTS_MATCH: Same<LocalBotMethod, BotsPersonalV2Method> = true
void LISTS_MATCH

const NAMES = Object.keys(BOT_METHODS) as BotMethod[]
const row = (name: BotMethod): BotMethodRow => BOT_METHODS[name]

/** The methods this computer's own clients call, in the table's order. */
export function localBotMethods(): LocalBotMethod[] {
  return NAMES.filter((name) => row(name).local) as LocalBotMethod[]
}

/** How this computer's clients call `name`. */
export function localBotMethod(name: BotMethod): BotMethodLocal {
  const local = row(name).local
  if (!local) throw new Error(`${name} is not a local bot method`)
  return local
}

/** The methods another device may call here, in the table's order. */
export const REMOTE_BOT_METHOD_NAMES: readonly RemoteBotMethod[] = NAMES.filter((name) => row(name).remote) as RemoteBotMethod[]

/** How another device calls `name`. */
export function remoteBotMethod(name: RemoteBotMethod): BotMethodRemote {
  return row(name).remote!
}

const BOT_NET_METHODS: ReadonlySet<string> = new Set<string>(REMOTE_BOT_METHOD_NAMES)

/**
 * Whether a Net call is a bot's (one of the remote rows). Bot calls ride on the engine's bot label
 * (`mousse.botrpc`) and no other call does, so a bot call never waits for a thread's place and threads can't take bot places.
 */
export function isBotNetMethod(method: string): boolean {
  return BOT_NET_METHODS.has(method)
}
