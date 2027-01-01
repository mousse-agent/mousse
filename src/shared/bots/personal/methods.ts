import type { PictureInfo } from '../../pictureInfo'
import type { BotFolderListing, RemoteBotFileInfo } from './remoteFiles'
import type { BotTelling } from './telling'
import type { BotCustomSlot, BotModelPick, BotModelSlotKey, BotModelSlots, BotPickCredential, BotSchedule } from './definition'
import type { BotChatMessage, BotChip, BotDetail, BotSummary } from './chat'
import type { BotLook } from './look'
import type { BotPickReason } from './modelSlots'
import type { BotMemoryEntry, BotMemoryForgetResult, BotMemoryListing } from './memory'
import type { LlmProviderOption } from '../../settings'
import type { BotCardAnswer } from './questions'
import type { BotSandboxForwarded, BotSandboxLaunchAnswer, BotSandboxNetwork, BotSandboxView, NewBotSandbox } from './sandbox'
import type { BotForwardChange, BotSandboxServers } from './localServers'
import type { BotFileAccessChange, BotFileAccessView } from './fileAccess'
import type { SecformExpiry, SecretShareView } from '../../secform'
import type { SecretKeep, SecretRequestView } from '../../secretRequests'
import type { SentQuoteSource } from '../../quoteSources'

/**
 * An answer to an ask card (`bots.asks.answer`): Allow, Not now, or Allow once, which only a destructive command's card
 * offers (`BotAskCard.once`): that command, now, without Full commands.
 */
export type BotAskAnswer = 'allow' | 'allow_once' | 'not_now'
export const BOT_ASK_ANSWERS: readonly BotAskAnswer[] = ['allow', 'allow_once', 'not_now']

/** A computer on a bot's About and create row: this one (`this_computer`), or another of the person's computers by node. */
export interface BotComputerChoice {
  id: string
  name: string
  offline?: true
  /** Why it cannot be picked; absent for the computer that holds the bot. */
  unavailable?: string
}

/**
 * One model a bot's row can be given by hand (#673), in the daemon: an entry's model, with the reasoning levels it
 * offers and what the entry is signed in with now (stamped on a pick when it is saved). The same model on two entries
 * is two options, told apart by `entry`. Clients get `BotRunsOnChoices.providers` instead.
 */
export interface BotModelOption {
  instanceId: string
  /** The entry's name, as Settings → Providers shows it. */
  entry: string
  model: string
  /** The model's own name. */
  label: string
  /** The reasoning levels it offers, lowest first; empty when it has none to pick. */
  efforts: string[]
  credential?: BotPickCredential
  account?: string
  /** Never billed by use, as far as Mousse can tell (`runsUnbilled`). */
  unbilled?: true
  /** Other words that name it (catalog id and names, family word), lower case: `use_model` checks the owner said one. */
  names?: string[]
}

/**
 * What one piece of work may be asked to run on (`model_list`): the Runs on choices (`options`), and each of the
 * owner's other entries with why a bot's work can't run there (turned off, signed out, not ready, or a runtime that
 * can't hold a bot to its permissions).
 */
export interface BotWorkChoices {
  options: BotModelOption[]
  unavailable: Array<{ instanceId: string; entry: string; reason: BotPickReason }>
}

/** What a bot can run on (#673): the ready models that can hold a bot here, and the computers, this one first. */
export interface BotRunsOnChoices {
  /**
   * The rows' choices, as the app's model picker takes them: each ready entry with the models on it that can hold a
   * bot, and their reasoning levels.
   */
  providers: LlmProviderOption[]
  /** Added entries shown in the picker that cannot run a bot. */
  unavailableProviders?: Array<{ instanceId: string; label: string; reason: string }>
  /** The computer that holds (or will hold) the bot: always `this_computer` for now. */
  computer: string
  computers: BotComputerChoice[]
  /**
   * The Images row's choices (#1088): each ready entry with the models Mousse can make pictures with on it. Absent from an
   * older service, whose app shows no Images row; empty when none of the owner's entries can, and `imagesMissing` says
   * what to add.
   */
  imageProviders?: LlmProviderOption[]
  /** What the owner can add for the Images row to offer a model, while it offers none (its tooltip). */
  imagesMissing?: string
  /** The service takes `sandbox` on `bots.create` (New bot's Sandbox step). Absent from an older service, which refuses the key. */
  sandboxOnCreate?: true
}

/** A bot's rows as Runs on shows them: each a pick on an entry, or null (Talk: Pick a model; Work: Same as Talk). */
export type BotShownRows = Record<BotModelSlotKey, BotModelPick | null>

/**
 * The personal-bot methods (PR 6 §4): profile-bound, apart from the Space-bot `bots.*` set and
 * not behind `net.v1`. Walls and escalation (6c-2) add `bots.escalations.*`, `continue`, `markDone`
 * and `bots.context.reset`.
 * These v1 form methods are no longer registered for clients (the v2 set below is); they stay
 * engine functions that tests use.
 */
export const BOTS_PERSONAL_METHODS = [
  'bots.definitions.list',
  'bots.definitions.get',
  'bots.definitions.save',
  'bots.definitions.publish',
  'bots.definitions.delete',
  'bots.approve',
  'bots.revoke',
  'bots.activate',
  'bots.activations.list',
  'bots.activations.get',
  'bots.activations.stop',
  'bots.activations.continue',
  'bots.activations.markDone',
  'bots.escalations.list',
  'bots.escalations.respond',
  'bots.context.reset'
] as const
export type BotsPersonalMethod = (typeof BOTS_PERSONAL_METHODS)[number]
export const BOTS_PERSONAL_CAPABILITY = 'bots.personal.v1'
/** Events of the personal-bot methods: `bots.changed` after every change, `bots.escalation` when a wall asks the owner. */
export const BOTS_PERSONAL_EVENTS = ['bots.changed', 'bots.escalation'] as const

/**
 * The Bot UI methods (Bot Phase 1 §5.11). No payload carries a model or an instance id, apart from
 * `BotError.action.instanceId` (a Sign in button) and the Runs on methods (`bots.model.*`, #673). `bots.activate` stays internal, and
 * `bots.memory.reindex` is an engine function (`BotMemoryAdmin.reindex`) until Phase 2. The list,
 * pause and resume methods are `bots.personal.*`.
 */
export const BOTS_PERSONAL_V2_METHODS = [
  'bots.personal.list',
  'bots.create',
  'bots.get',
  'bots.update',
  'bots.personal.pause',
  'bots.personal.resume',
  'bots.delete',
  'bots.chat.list',
  'bots.chat.send',
  'bots.chat.stop',
  'bots.chat.retry',
  'bots.chat.markRead',
  'bots.chat.typing',
  'bots.chat.bringUp',
  'bots.asks.answer',
  'bots.permissions.set',
  'bots.permissions.revoke',
  'bots.schedules.add',
  'bots.schedules.remove',
  'bots.model.get',
  'bots.memory.list',
  'bots.memory.forget',
  'bots.memory.export'
] as const
/**
 * Methods added after the required Bot UI set (docs/plans/bot-always-free.md, #673): the app calls them when they are
 * there, and an older service that lacks them is still compatible (`guiDaemonCompatibility` lists only the set above).
 */
export const BOTS_WORK_METHODS = ['bots.reminders.snooze', 'bots.work.stop', 'bots.reminders.cancel', 'bots.reminders.restore', 'bots.schedules.setPaused', 'bots.model.choices', 'bots.model.setSlots', 'bots.model.setImage', 'bots.chat.react', 'bots.settings.undo', 'bots.questions.answer', 'bots.memory.edit',
  'bots.actions.answer', 'bots.chat.heard', 'bots.chat.voiceAnswer', 'bots.chat.clear', 'bots.memory.wipe', 'bots.reset', 'bots.model.setCustom', 'bots.chainHold.answer', 'bots.facePicture.save', 'bots.systemInstructions.get', 'bots.systemInstructions.set', 'bots.chat.webPicture',
  'bots.sandbox.get', 'bots.sandbox.set', 'bots.sandbox.install', 'bots.fileAccess.get', 'bots.fileAccess.set', 'bots.sandbox.launch', 'bots.sandbox.forward',
  'bots.secrets.share', 'bots.secrets.list', 'bots.secrets.revoke', 'bots.secrets.requests.list', 'bots.secrets.requests.answer', 'bots.secrets.requests.useSaved', 'bots.secrets.requests.decline', 'bots.reach.list', 'bots.browser.resumeAsk', 'bots.questions.skip', 'bots.private.set', 'bots.offers.set'] as const
export type BotsPersonalV2Method = (typeof BOTS_PERSONAL_V2_METHODS)[number] | (typeof BOTS_WORK_METHODS)[number]
/** How a bot's secret request was answered: under which name it was kept, or why nothing was, in words without the value. */
export type BotSecretAnswered = { ok: true; name?: string } | { ok: false; code: 'not_found' | 'invalid' | 'not_saved'; error: string }
export const BOTS_PERSONAL_V2_CAPABILITY = 'bots.personal.v2'

/** About → System instructions, as `bots.systemInstructions.get` and `.set` return it. */
export interface BotSystemInstructions {
  text: string
  edited: boolean
  behind: boolean
  /** The most an edit holds, in bytes (`botSystemTextSize`). */
  maxBytes: number
  /**
   * What the instructions are now, as a short hash: a save that names the revision it was made from
   * (`bots.systemInstructions.set`'s `expectedRevision`) is refused as `stale` once they changed since. Absent from older
   * computers.
   */
  revision?: string
}

/**
 * A piece of a picture from the web a bot's message shows (`bots.chat.webPicture`), as the bot's computer fetched and
 * kept it: its type by its bytes, its whole size, where the piece starts, and the piece in base64.
 */
export interface BotWebPicturePiece {
  mime: string
  size: number
  offset: number
  dataB64: string
  info?: PictureInfo
  /** The pieces are of the picture drawn smaller (`width` asked): its size, and the hash of the copy it was drawn from. */
  thumb?: { width: number; height: number; of: string }
}
/** One piece of `bots.chat.webPicture` for this computer's window; another device reads 40 KiB pages. */
export const BOT_WEB_PICTURE_PIECE_BYTES = 1024 * 1024

/** Most messages one `bots.chat.list` page returns. */
export const MAX_BOT_CHAT_PAGE = 100

/**
 * An attachment the owner sends with a chat message: a file on this computer. The service copies it
 * into the bot's files folder, where the bot may read it, and the message names that copy.
 */
export interface BotChatAttachment {
  name: string
  path: string
}

/** The most characters one chat message's text carries. */
export const MAX_BOT_CHAT_TEXT = 64 * 1024
/**
 * The most UTF-8 bytes one chat message's text carries to a bot of another computer, as that computer checks it: the
 * message its send returns stays within one reply over the link between the two.
 */
export const MAX_REMOTE_BOT_CHAT_BYTES = 32 * 1024
/** Most files one chat message carries. */
export const MAX_BOT_CHAT_ATTACHMENTS = 10
/** The largest file a chat message carries. */
export const MAX_BOT_CHAT_ATTACHMENT_BYTES = 50 * 1024 * 1024

/** Each v2 method's params (`profileId` aside) and result. */
export interface BotsPersonalV2Api {
  'bots.personal.list': { params: Record<string, never>; result: { bots: BotSummary[] } }
  /**
   * `slots`: the rows picked on New bot (#673), Talk and maybe Work, each a model on an entry among `bots.model.choices`'
   * `providers`. The service refuses unavailable picks with `model_unavailable`. Calls without slots leave the bot on
   * automatic model selection. `image`: the Images row (#1088), one of `imageProviders`' models; sent only to a
   * service whose choices carry `imageProviders`. `node` (a window only): made on that other computer of the owner's,
   * New bot's "Lives on", routed there. `sandbox`: New bot's Sandbox step, written with
   * the bot so its first turn already runs under it; sent only to a service whose choices carry `sandboxOnCreate`.
   */
  'bots.create': { params: { look: BotLook; name?: string; description: string; clientRequestId: string; slots?: BotModelSlots; image?: BotModelPick; sandbox?: NewBotSandbox; extensions?: string[]; node?: string }; result: { bot: BotSummary } }
  'bots.get': { params: { botId: string }; result: BotDetail }
  /**
   * Renames the bot, changes its look, or (`description`) edits its prompt in About: the description it works under from
   * its next turn. `description: null` resets the prompt to what it was before the first edit. An older service refuses it.
   */
  'bots.update': { params: { botId: string; name?: string; look?: BotLook; description?: string | null }; result: { bot: BotSummary } }
  /**
   * About → System instructions: Mousse's own text of the bot's chat turns (its base and chat text, as one block) as its
   * next chat turn gets it. `edited`: the owner's edit stands in for Mousse's text; `behind`: that edit was made from an
   * older Mousse text; `maxBytes`: the most an edit holds. `set` saves an edit, or with `text: null` goes back to
   * Mousse's text. Only from a Mousse window; an older service lacks both.
   */
  'bots.systemInstructions.get': { params: { botId: string }; result: BotSystemInstructions }
  'bots.systemInstructions.set': { params: { botId: string; text: string | null; expectedRevision?: string }; result: BotSystemInstructions }
  /**
   * About → Can use → Sandbox commands (docs/plans/bot-sandbox-setting.md): the owner's setting and what the bot's work
   * commands run with now on its computer. `recheck`: start the sandbox again now (after Install what's missing), and
   * carry on work that waited for it when it starts.
   */
  'bots.sandbox.get': { params: { botId: string; recheck?: boolean }; result: BotSandboxView }
  /**
   * Changes the sandbox switch and/or the network switch, from a Mousse window only. `expectedRevision`: the revision
   * the window showed; a newer one answers `stale` with the setting as it is, and changes nothing.
   */
  /** `removeAllowance`: the id of something the owner kept allowing from a card (`BotSandboxAllowance`), removed. */
  'bots.sandbox.set': { params: { botId: string; sandbox?: 'on' | 'off'; network?: BotSandboxNetwork; servers?: BotSandboxServers; removeAllowance?: string; expectedRevision?: number }; result: BotSandboxView }
  /**
   * Install what's missing, from a Mousse window only: the command that adds the missing packages on the bot's
   * computer, for the window to type (never run) in a terminal there. `command` is absent when no package fixes it, or
   * this computer's package manager is not known.
   */
  'bots.sandbox.install': { params: { botId: string; entry?: string }; result: { command?: string } }
  /** The Files section of the bot's Sandbox settings: its file access on its computer, and what its commands reach. */
  'bots.fileAccess.get': { params: { botId: string }; result: BotFileAccessView }
  /**
   * The owner's change of the bot's file access, from a Mousse window or a person on another device. `expectedRevision`:
   * the revision shown; a newer one answers `stale` and changes nothing. `askId`: the folder ask this answers (its card),
   * settled with the change.
   */
  'bots.fileAccess.set': { params: { botId: string; change: BotFileAccessChange; expectedRevision: number; askId?: string }; result: BotFileAccessView }
  /**
   * The owner's answer to a background command the sandbox kept (its card's `launch`), from a Mousse window only: run it
   * once outside the sandbox, or turn the sandbox off for the bot and run it. `expectedRevision`: the setting's revision the
   * card was posted under; a newer one answers `stale` and drops the command. `launch_gone`: it is no longer kept.
   */
  'bots.sandbox.launch': { params: { botId: string; launchId: string; answer: BotSandboxLaunchAnswer; expectedRevision: number }; result: BotSandboxView }
  /**
   * Opens a server of the bot's sandbox to the owner's browser or a port on the bot's computer, or closes one (Local
   * servers in the Sandbox dialog, a server ask's card), from a Mousse window only. `expectedRevision`: the setting's
   * revision shown; a newer one answers `stale` and opens nothing. `askId`: the server ask this answers, settled with it.
   */
  'bots.sandbox.forward': { params: { botId: string; change: BotForwardChange; expectedRevision: number; askId?: string }; result: BotSandboxForwarded }
  /**
   * `/secform` in the bot's chat, from a Mousse window only: the named secrets go once to the secret store of the bot's
   * computer, for the bot, and its chat gets the chip's line. `fields` are the names (and labels), `values` the values in
   * the same order, sent apart so no ledger matches on them. The reply names them only.
   */
  'bots.secrets.share': { params: { botId: string; fields: Array<{ name: string; label?: string }>; values: string[]; expiry: SecformExpiry; singleUse?: boolean }; result: { share: SecretShareView } }
  /** The chips of what was shared with the bot, oldest first: names, times and states, never a value. */
  'bots.secrets.list': { params: { botId: string }; result: { shares: SecretShareView[] } }
  /** Revoke on a chip: every secret of that form still kept is deleted now. */
  'bots.secrets.revoke': { params: { botId: string; shareId: string }; result: { share: SecretShareView } }
  /** The secrets the bot waits for (`secret_request`), oldest first, whichever of its turns asked: never a value. */
  'bots.secrets.requests.list': { params: { botId: string }; result: { requests: SecretRequestView[] } }
  /** Save securely on a request's card: the value goes once to the secret store of the bot's computer. */
  'bots.secrets.requests.answer': { params: { botId: string; requestId: string; value: string; keep: SecretKeep }; result: BotSecretAnswered }
  'bots.secrets.requests.useSaved': { params: { botId: string; requestId: string }; result: BotSecretAnswered }
  'bots.secrets.requests.decline': { params: { botId: string; requestId: string }; result: BotSecretAnswered }
  'bots.personal.pause': { params: { botId: string }; result: { bot: BotSummary } }
  'bots.personal.resume': { params: { botId: string }; result: { bot: BotSummary } }
  /** A private bot is seen on its own computer alone; it takes no offered messages either. */
  'bots.private.set': { params: { botId: string; private: boolean }; result: { bot: BotSummary } }
  /** Whether the bot takes messages that bots of other computers offer it (`BotDetail.offers`): on its own computer only. */
  'bots.offers.set': { params: { botId: string; open: boolean }; result: BotDetail }
  /** Archives now; everything is purged at `purgeAt` (30 days). */
  'bots.delete': { params: { botId: string }; result: { purgeAt: string } }
  'bots.chat.list': {
    params: { botId: string; beforeSeq?: number; limit?: number }
    /**
     * `live`: the working activation, its live chip and its status (the bot's latest line before a step). `stale`: a bot
     * of another computer that did not answer, read from the copy kept here, which may lack messages. `open` (the newest
     * page only, no `beforeSeq`): every message with something that waits on the owner (`waitsOnOwner`), whatever its
     * age, oldest first, so the needs-you slot shows all of them however few messages are loaded.
     */
    result: { messages: BotChatMessage[]; live?: { activationId: string; chip?: BotChip; status?: string }; stale?: true; open?: BotChatMessage[] }
  }
  'bots.chat.send': { params: { botId: string; text: string; attachments?: BotChatAttachment[]; clientRequestId: string; replyTo?: string; spoken?: true; quotes?: SentQuoteSource[] }; result: { message: BotChatMessage } }
  'bots.chat.stop': { params: { botId: string; activationId?: string }; result: Record<string, never> }
  'bots.chat.retry': { params: { botId: string }; result: Record<string, never> }
  /** Stops one piece of work (or a scheduled run) of the bot; the chat goes on. `stopped` is false when it had ended. */
  'bots.work.stop': { params: { botId: string; workId: string }; result: { stopped: boolean } }
  /** Resumes bot work waiting on an explicit browser human-handoff ask, once. */
  'bots.browser.resumeAsk': { params: { botId: string; workId: string; askId: string }; result: { resumed: true } }
  'bots.reminders.snooze': { params: { botId: string; messageId: string; choice: import('./chat').BotSnoozeChoice }; result: BotChatMessage }
  /** Cancels one waiting reminder; it is never said or started. One already said leaves the detail as it is. */
  'bots.reminders.cancel': { params: { botId: string; reminderId: string }; result: BotDetail }
  'bots.reminders.restore': { params: { botId: string; reminderId: string }; result: BotDetail }
  'bots.chat.markRead': { params: { botId: string; seq: number }; result: Record<string, never> }
  /**
   * The owner is typing in the bot's message box, sent at most every `BOT_TYPING_SIGNAL_MS` while they type: the bot's
   * updates they have not seen (job reports, notices, wake-ups) are held until their message lands, or
   * `BOT_TYPING_HOLD_MS` after the last. What needs the owner, and the reply they watched stream, post at once.
   */
  'bots.chat.typing': { params: { botId: string }; result: Record<string, never> }
  /**
   * Something the bot asked of its own accord comes into the chat, where it is said as if now (`BotChatMessage.waiting`):
   * the one the owner picked on the list above the message box, or, without `messageId`, at most one as they come to the
   * chat, and none in the middle of a conversation. `message`: it, where it is in the chat now.
   */
  'bots.chat.bringUp': { params: { botId: string; messageId?: string }; result: { message?: BotChatMessage } }
  /** What the owner did not hear of the bot's replies in voice chat: the bot is told with its next turn, never in the chat. */
  'bots.chat.heard': { params: { botId: string; parts: import('../../heardReply').HeardPart[] }; result: Record<string, never> }
  /** What the device a voice chat runs on answers the bot's voice tools (`voice.ask`). `taken`: it was the one asked. */
  'bots.chat.voiceAnswer': { params: { botId: string; askId: string; values: import('../../voiceAsk').VoiceValues }; result: { taken: boolean } }
  /** The owner's reaction on one of the bot's messages: an emoji, which replaces any other, or `null` to remove it. */
  'bots.chat.react': { params: { botId: string; messageId: string; emoji: string | null }; result: { message: BotChatMessage } }
  /** Puts back what a bot changed in Mousse's settings (`BotSettingsCard`). The line as it is now. */
  'bots.settings.undo': { params: { botId: string; messageId: string }; result: { message: BotChatMessage } }
  'bots.chat.webPicture': { params: { botId: string; messageId: string; src: string; offset?: number; width?: number }; result: BotWebPicturePiece }
  'bots.asks.answer': { params: { botId: string; askId: string; answer: BotAskAnswer }; result: { message: BotChatMessage } }
  /**
   * The owner taps one of a question's answers (`choice`, its label): their reply to its bubble, which starts or continues
   * a chat turn, as writing it would. `message` is the owner's answer, `question` the bubble as it is now. One already
   * answered (`question_answered`) or no longer open (`question_closed`) is refused before anything is written. An older
   * service lacks it: the owner answers with Reply.
   */
  'bots.actions.answer': { params: { botId: string; actionId: string; digest: string; answer: 'send' | 'not_now' }; result: { status: string } }
  /**
   * The owner's Continue or Stop on what the bot holds past the limit between bots (`BotSummary.chainHold`), named by its
   * batch (`holdId`): one already settled is refused (`hold_settled`). Only from a window on this computer.
   */
  'bots.chainHold.answer': { params: { botId: string; holdId: string; answer: 'continue' | 'stop' }; result: { sent: number; stopped: number; failed: number } }
  /**
   * The owner's answer to one question, given on it: a tap on one of its answers (`choice`), their own words (`text`), or
   * their answers to a card of a thread's questions (`answers`, one per question in its order, sent together:
   * docs/plans/owner-answer-relay.md).
   */
  'bots.questions.answer': { params: { botId: string; questionId: string; choice?: string; text?: string; answers?: BotCardAnswer[]; clientRequestId: string }; result: { message: BotChatMessage; question?: BotChatMessage } }
  /**
   * The owner's Skip on a question in the chat's needs-you slot: it closes with no answer (or the bot's named default),
   * and what asked carries on. `question`: its bubble as it is now ("Skipped").
   */
  'bots.questions.skip': { params: { botId: string; questionId: string }; result: { question?: BotChatMessage } }
  /** `permissionId` is a `BotDetail.permissions` item's id (its fingerprint). */
  'bots.permissions.set': { params: { botId: string; permissionId: string; enabled: boolean }; result: BotDetail }
  'bots.permissions.revoke': { params: { botId: string; permissionId: string }; result: BotDetail }
  /**
   * The owner adds a schedule (the Automations page's create row, with the bot as Who). `model`: one picked by hand for
   * its runs (#673), by name, saved on the entry that offers it now (refused when none does); absent, the bot's Work.
   */
  'bots.schedules.add': { params: { botId: string; when: BotSchedule['when']; prompt: string; model?: string }; result: BotDetail }
  /**
   * The bot's models and computer, by hand (#673). `slots`: its rows, each a pick on an entry, or null: Work runs on Talk's model, Talk has none
   * (a bot from before picks, on which Mousse chooses until the owner picks; a model by name from it is `named`).
   * `model`: the Talk row's model by name, or null, for an app from before rows. Model names appear here and on the
   * pickers that use them only. `computers` are this one and the person's other computers; a bot runs on the computer
   * that holds it, so the others carry `unavailable` (why they cannot be picked) and `offline`.
   * `image` is the Images row (#1088), a pick, or null while Mousse chooses.
   */
  'bots.model.get': { params: { botId: string }; result: { slots: BotShownRows; named?: Partial<Record<BotModelSlotKey, string>>; image?: BotModelPick | null; custom?: BotCustomSlot[] } & BotRunsOnChoices }
  /**
   * What New bot's Runs on offers before the bot exists (#673): the same choices as `bots.model.get`, and `last`, the
   * rows of the owner's newest bot with picks, which a new bot starts from (null where it had none), and `suggested` the
   * model it starts on without them: one never billed by use, absent when there is none. `node` (a window
   * only): what that other computer offers, for New bot's "Lives on" there; its devices mark this one `caller`.
   */
  'bots.model.choices': { params: { node?: string }; result: BotRunsOnChoices & { last?: BotShownRows; suggested?: BotModelPick } }
  /**
   * The bots of other computers, not shared with this one, the owner may tag in bot `botId`'s chat, and what became of
   * those tags (`botOutbox.ts`, `BotEngine.reachable`). This computer's own clients only: never another device.
   */
  'bots.reach.list': { params: { botId: string }; result: import('./botOutbox').BotReachView }
  /**
   * Changes the bot's rows (#673) over the rows as they are now, as a revision with the same grant. `slots`: some rows,
   * each a pick on an entry offered now (`model_unavailable` otherwise); only those change. `work` as null: work runs on
   * Talk's model.
   */
  'bots.model.setSlots': { params: { botId: string; slots: Partial<BotModelSlots> }; result: { bot: BotSummary } }
  /**
   * The Images row (#1088): a model among `imageProviders`, saved with the entry's sign-in now (`model_unavailable` when
   * it is not offered), or null, which takes the bot's image tool away from its next turn. A revision with the same grant.
   */
  'bots.model.setImage': { params: { botId: string; pick: BotModelPick | null }; result: { bot: BotSummary } }
  /**
   * A custom slot (`BotCustomSlot`, the bot chat's `/model <name> <model> [description]`): `pick`, a model among
   * `providers` saved with the entry's sign-in now (`model_unavailable` when it is not offered), adds the slot or
   * replaces its pick and description (left out, the slot keeps its description); null removes it. A base slot's name
   * or a malformed one is refused (`invalid_params`), as is a 13th slot and removing a slot the bot doesn't have. The
   * name is taken in lower case. A revision with the same grant.
   */
  'bots.model.setCustom': { params: { botId: string; name: string; pick: BotModelPick | null; description?: string }; result: { bot: BotSummary } }
  /**
   * Wipes the bot's chat (`/clear`): its turn stops, open asks and questions are withdrawn, and every chat message is
   * deleted. Its memory and journal stay, so it still remembers what was said.
   */
  'bots.chat.clear': { params: { botId: string }; result: Record<string, never> }
  /**
   * Wipes the bot's memory (`/forget`): every entry is forgotten, as Forget does one. With `keep: 'saved'`
   * (`/forget history`): the chat, its history (journal, summary, search) and run notes go, and the owner's entries and
   * the bot's notes stay. `forgotten`: the entries removed.
   */
  'bots.memory.wipe': { params: { botId: string; keep?: 'saved' }; result: { forgotten: number } }
  /**
   * A fresh start (`/reset`): everything running stops, and the chat, memory, schedules and reminders are deleted. The
   * bot's name, look, permissions and models stay.
   */
  'bots.reset': { params: { botId: string }; result: { bot: BotSummary } }
  /**
   * The app's picture of the bot's face (a PNG, base64), drawn from `key` (`BotSummary.facePicture`): written into the
   * bot's files folder as `face.png`. Only the bot's own computer's app sends it.
   */
  'bots.facePicture.save': { params: { botId: string; key: string; png: string }; result: { path: string } }
  'bots.schedules.remove': { params: { botId: string; scheduleId: string }; result: BotDetail }
  'bots.schedules.setPaused': { params: { botId: string; scheduleId: string; paused: boolean }; result: BotDetail }
  'bots.memory.list': { params: { botId: string; history?: boolean }; result: BotMemoryListing }
  'bots.memory.forget': { params: { botId: string; id: string }; result: BotMemoryForgetResult }
  /**
   * The owner changes an entry's words: a new version of it (`id` names the version the owner saw, `m12` or `m12v2`;
   * an older one is refused), with the guard and caps a save has. A run note the owner edits becomes a note.
   */
  'bots.memory.edit': { params: { botId: string; id: string; text: string }; result: { entry: BotMemoryEntry } }
  /** Writes `memory.md`, `memory.jsonl`, `journal.jsonl`, `questions.jsonl` (when it asked any), `actions.jsonl` (when it has any calls) and the definition into `dir`. */
  'bots.memory.export': { params: { botId: string; dir: string }; result: { files: string[] } }
}

export type BotsPersonalV2Params<M extends BotsPersonalV2Method> = BotsPersonalV2Api[M]['params']
export type BotsPersonalV2Result<M extends BotsPersonalV2Method> = BotsPersonalV2Api[M]['result']

/**
 * Events of the v2 methods. `bots.message` with an `ask` replaces `bots.escalation`, which is no
 * longer bridged to clients.
 */
export const BOTS_PERSONAL_V2_EVENTS = ['bots.changed', 'bots.message', 'bots.activity', 'bots.tell'] as const
export type BotsPersonalV2Event = (typeof BOTS_PERSONAL_V2_EVENTS)[number]

export interface BotsPersonalV2EventData {
  /** A service-decided banner or withdrawal, only for windows that negotiated telling. */
  'bots.tell': BotTelling
  /** The list and the bot's state need refreshing. */
  'bots.changed': { botId: string }
  /** A new or changed chat row. */
  'bots.message': { botId: string; message: BotChatMessage }
  /**
   * The live chip of a working activation; null clears it. `status`: what the bot said it is doing now, its latest line
   * before a step ("Checking prices at Indian stores now"); absent when it said none. `answers`: the owner's message its
   * chat turn has read last, told as the turn begins and as it takes in another, before any word written after it.
   */
  'bots.activity': { botId: string; activationId: string; chip: BotChip | null; status?: string; answers?: string }
}

/**
 * The window's view of the bots of the owner's other computers, served by the viewing computer alone and never offered
 * to another device: `bots.remote.list`, those bots as this computer lists them (from memory and its copy on disk, never
 * waiting on another computer), and `bots.focus`, a window keeps a bot's chat in view (its chat stream is open while one
 * does), and `bots.remote.file`, the copy on this computer of a file such a bot's chat shows (`path`, its place in the
 * bot's files folder there), and `bots.remote.webPicture`, the copy on this computer of a picture from the web such a
 * bot's message shows, kept by its content hash, and `bots.remote.files`, one folder of such a bot's files folder there
 * (`path`, '' for the folder itself), for its side panel's Files. Calls about one of those bots are the usual bot methods with its qualified id, routed to
 * its computer.
 */
export const BOTS_ELSEWHERE_METHODS = ['bots.remote.list', 'bots.focus', 'bots.remote.file', 'bots.remote.fileInfo', 'bots.remote.files', 'bots.remote.webPicture', 'bots.remote.browserView', 'bots.remote.browserControl', 'bots.transfer'] as const
/**
 * An applet such a bot's message shows (`bots.remote.applet`), read there for the app's main process to run in its
 * applet frame (or the copy here, read-only, while that computer is away), and its state saved there
 * (`bots.remote.appletState`). The main process's alone, as `applets.*` are: the window's request bridge does not offer them.
 */
export const BOTS_ELSEWHERE_APPLET_METHODS = ['bots.remote.applet', 'bots.remote.appletState'] as const
/** Another computer a new bot can live on: one where this computer has Full. */
export interface BotElsewhereComputer {
  node: string
  name: string
  offline?: true
  /**
   * That computer's model-list revision, as its bots feed carries it at Full (#2412): it moves when its providers or
   * their models change, and a window showing one of its bots' models reads them again. Absent from an older computer.
   */
  models?: string
}
export type BotsElsewhereMethod = (typeof BOTS_ELSEWHERE_METHODS)[number] | (typeof BOTS_ELSEWHERE_APPLET_METHODS)[number]
export interface BotsElsewhereApi {
  /**
   * `computers`: the other computers where this one has Full, for New bot's "Lives on" (offline ones marked,
   * not offered). `allComputers`: every other paired computer with its online and Full-access state, for showing
   * multi-computer transfer options. Absent from an older service. `unavailable`: this service lists no other computer
   * right now (its Bridge is not running), so the lists are empty without meaning those computers have no bots.
   */
  'bots.remote.list': { params: Record<string, never>; result: { bots: BotSummary[]; computers?: BotElsewhereComputer[]; allComputers?: BotComputerChoice[]; unavailable?: true } }
  'bots.focus': { params: { botId: string; focused: boolean }; result: { routed: boolean; focused: boolean } }
  'bots.remote.file': { params: { botId: string; path: string; hash?: string; width?: number; messageId?: string }; result: { path: string; name: string; size: number; info?: PictureInfo; kept?: true } }
  /** How large a file of a bot of another computer is and how it starts, for its card: read there, never kept here. */
  'bots.remote.fileInfo': { params: { botId: string; path: string }; result: RemoteBotFileInfo }
  /**
   * One folder of the files folder of a bot of another computer (`path`, its place there; '' for the folder itself), read
   * there with `bots.files.list` as far as that computer lets this one reach the bot. Never kept here.
   */
  'bots.remote.files': { params: { botId: string; path: string }; result: BotFolderListing }
  'bots.remote.browserView': {
    params: import('./remoteBrowser').RemoteBotBrowserViewParams
    result: import('./remoteBrowser').RemoteBotBrowserViewResult
  }
  'bots.remote.browserControl': {
    params: import('./remoteBrowser').RemoteBotBrowserControlParams
    result: import('./remoteBrowser').RemoteBotBrowserControl
  }
  /**
   * A picture from the web message `messageId` shows: its copy here when the bot's computer handed it over for that
   * message and address before (and, when the message gives one, with the content hash `hash` from its `pictures`), else
   * read from the bot's computer for that message and kept. `width`: drawn as wide as its box there, when that computer
   * draws one.
   */
  'bots.remote.webPicture': { params: { botId: string; messageId: string; src: string; hash?: string; width?: number }; result: { path: string; name: string; size: number; info?: PictureInfo } }
  'bots.transfer': { params: { botId: string; targetNode: string }; result: import('./transfer').BotTransferResult }
  'bots.remote.applet': {
    params: { botId: string; messageId: string; appletId: string; revisionId: string }
    result: { bundle: import('../../applets').AppletReference & { source: import('../../applets').AppletSubmission }; state: unknown; readOnly?: true }
  }
  'bots.remote.appletState': { params: { botId: string; messageId: string; appletId: string; revisionId: string; state: unknown }; result: { saved: true } }
}

/**
 * A bot of another computer writing its chat turn's reply, while a window shows its chat (`bots.reply`): one text of the
 * turn so far (`text`, assistant rows only) or a step of it, by its thread's row (`messageId`), and when that row began
 * (`timestamp`, that computer's clock). `answers`: the owner's message the turn had read by then. Display only, never
 * stored: the message posted from it takes its place (`BotChatMessage.streamedAs`).
 */
export interface BotReplyEvent {
  botId: string
  /** The turn answering another bot, possibly while the owner’s turn is shown. */
  botMessageActivationId?: string
  messageId: string
  role: string
  kind?: string
  text?: string
  added: boolean
  timestamp?: string
  answers?: string
}
