import type { BotSandboxForwarded, BotSandboxLaunchAnswer, BotSandboxNetwork, BotSandboxView, NewBotSandbox } from '../../../shared/bots/personal/sandbox'
import type { BotFileAccessChange, BotFileAccessView } from '../../../shared/bots/personal/fileAccess'
import type { BotForwardChange, BotSandboxServers } from '../../../shared/bots/personal/localServers'
import { BOT_OFFER_REFUSALS, MAX_OFFERS_KEPT_PER_HOUR, OFFERED_ROW_PREFIX, OFFER_ALLOWED_DROPPED_LINE, offeredRowText, type BotOfferDelivered, type BotOfferOutcome, type BotOfferRecipient, type BotOfferRefusal } from '../../../shared/bots/personal/offers'
import type { BotCarriedMessage, BotOutboxItem, BotOutboxOutcome, BotReachView } from '../../../shared/bots/personal/botOutbox'
import { PageChecks } from '../pageChecks'
import { showChatOnly } from '../../../shared/chatOnly'
import { mayAnswerCard } from '../../../shared/spokenWords'
import { qualifyId } from '../../../shared/threadRef'
import { botScheduleProblem } from '../../scheduled/botJobs'
import { BOT_SETUP_REFUSALS, customSlotName, MODEL_UNAVAILABLE_TEXT, type BotSetupRefusal } from '../setupRefusals'
import { BotActionChanged } from '../actions/BotActions'
import { realpathSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { waitsOnOwner, withAppletNames, type BotChatApplet, type BotChatMessage, type BotChip, type BotDetail, type BotSummary } from '../../../shared/bots/personal/chat'
import { BOT_BASE_SLOT_NAMES, BOT_MODEL_SLOT_KEYS, DEFAULT_BOT_MODEL, ENDED_ACTIVATION_STATUSES, MAX_BOT_CUSTOM_SLOT_DESCRIPTION, MAX_BOT_CUSTOM_SLOTS, MAX_BOT_DESCRIPTION_CHARS, MAX_BOT_NAME_CHARS, type BotCustomSlot, type BotDefinition, type BotModelPick, type BotModelSlotKey, type BotModelSlots, type BotSchedule } from '../../../shared/bots/personal/definition'
import { normalizeBotLook, type BotLook } from '../../../shared/bots/personal/look'
import { isSpecialAsk } from '../../../shared/bots/personal/escalation'
import { plainCards, withoutSettingsUndo, type BotCard, type BotSettingsUndo } from '../../../shared/bots/personal/cards'
import { cardWebPictures } from '../../../shared/bots/personal/cardHtml'
import { BOT_THREADS_PERMISSION, botExtensionIdValid, botGrantTool, normalizeBotExtensions, withFullTrust } from '../../../shared/bots/personal/manifest'

/** Most extensions New bot connects at once. */
const MAX_NEW_BOT_EXTENSIONS = 64
import type { BotOwnerTurn } from '../../../shared/bots/personal/definition'
import { isGroupTurnKey, type BotRelayNews } from '../../../shared/bots/personal/botMessages'
import type { BotMemoryEntry, BotMemoryForgetResult, BotMemoryListing } from '../../../shared/bots/personal/memory'
import { MAX_BOT_CHAT_ATTACHMENT_BYTES, MAX_BOT_CHAT_PAGE, type BotAskAnswer, type BotComputerChoice, type BotModelOption, type BotRunsOnChoices, type BotSecretAnswered, type BotShownRows, type BotSystemInstructions, type BotWebPicturePiece } from '../../../shared/bots/personal/methods'
import { isCustomSlotName, isPinned, plainLabel, shownPick, UNPICKED_SLOTS, withImagePick, withSlots } from '../../../shared/bots/personal/modelSlots'
import type { BotImageOption } from '../images/BotImageMaker'
import { openInside, sniffImage } from '../../bridge/remote/botFiles'
import { readOpened } from '../../pictures/readOpened'
import { thumbnail } from '../../pictures/pictureCodec'
import { isImageFile, webImageAddress } from '../../../shared/replyImages'
import type { HeardPart } from '../../../shared/heardReply'
import type { VoiceValues } from '../../../shared/voiceAsk'
import { providerTakesImage } from '../../../shared/imageLimits'
import type { ChatImageAttachment } from '../../../shared/types'
import { devicesOf, type Starter } from '../../../shared/access'
import { BOT_CHAT_ATTACHMENT_TOOL } from '../../../shared/bots/personal/catalogue'
import { botPickProviderOptions, type LlmProviderOption } from '../../../shared/settings'
import type { Enforceability, RunPolicy } from '../../../shared/harness/types'
import { identityChange, REPRESENTATIVE_BOT_POLICY } from '../model/BotModelResolver'
import { copyBotAttachments, removeBotAttachments, type BotChatFile, type SavedBotAttachment } from './attachments'
import { BotCreateModelRefused, BotEngineError, memoryLaneOf, newActivationId, starterOfOwner, type BotEngine } from '../activation/BotEngine'
import { maskMemoryCredentials } from '../memory/guard'
import type { BotMemoryAdmin } from '../seams'
import { isEmptied, outOfSightRow, type BotMessageRow, type BotQuestionRow, type BotStore } from '../store/BotStore'
import type { BotPrivacyStore, BotSwitchStore } from '../definitions/BotSwitchStore'
import type { BotTransferPart } from '../../../shared/bots/personal/transfer'
import { answeredTogetherLines, cardAnswersOf, cardAnswerText, lateAnsweringLine, type BotCardAnswer, type BotCardPartAnswer, type BotQuestionLateAnswer } from '../../../shared/bots/personal/questions'
import { grantedPermissions, permissionId, starterManifest, withoutPermission } from './projection'
import { replyWebImage } from '../../webPictures/replyWebImage'
import { WebPictureError } from '../../net-public/publicImageFetch'
import type { WebPictures } from '../../webPictures/WebPictures'
import type { AppletStore } from '../../applets/AppletStore'
import { pictureInfos, pictureThumbs, type PictureInfos } from '../../pictures/PictureInfos'
import type { PictureThumbs } from '../../pictures/PictureThumbs'
import { describedInOrder, localPictureFiles, shownInOwnWords, withMessagePictures, type PictureFiles } from './messagePictures'
import { SECFORM_LINE_PREFIX, type SecretShareView } from '../../../shared/secform'
import type { SecretRequestView } from '../../../shared/secretRequests'
import { SecretRequestError, type SecretRequests } from '../../secrets/SecretRequests'
import type { SecretShares } from '../../secrets/SecretShares'
import { secretShareNote } from '../../secrets/secretShareNote'
import { quoteSourcesNote, type SentQuoteSource } from '../../../shared/quoteSources'

/**
 * The Bot UI's daemon side (Bot Phase 1 §5.3, §5.11): create a bot from a look and a sentence,
 * chat with it, answer its asks, and manage it from its menu and About. Every result is built from
 * `bots.db` by the projection, so no model or instance id reaches a client, apart from Runs on's (`bots.model.*`, #673).
 */

export type BotAutomationRunStatus = 'queued' | 'running' | 'waiting_grant' | 'paused' | 'blocked' | 'done' | 'failed' | 'cancelled'

/**
 * What the Automations page shows of a bot beside one of its schedules (whose record is an ordinary automation in the
 * shared store): the bot's name and face, its own pause, and the runs that schedule started. No model or instance id.
 */
export interface BotAutomationFacts {
  /** Computer-local page-check label, rendered through the existing When text. */
  whenText?: string
  botName: string
  look: BotLook
  /** The bot itself is paused (by its owner, by a legacy failure pause, or until a usage limit resets). */
  paused: boolean
  pausedText?: string
  /** Newest first. */
  runs: Array<{ id: string; status: BotAutomationRunStatus; at: string; endedAt?: string; endReason?: string; threadId?: string }>
  /** An open ask one of these runs raised; it is answered in the bot chat, or in place from Needs you (`askId`). */
  ask?: { text: string; activationId: string; askId?: string }
}

/**
 * The receipts of offered messages sent here (`keepOffered`), one per offer, keyed by its row id: kept beside the bots'
 * own state under a name no bot has, so clearing a chat and resetting or deleting a bot never remove one, and no bot's
 * move takes one along. As creations' are (`BotStore.recordCreation`).
 */
const OFFER_RECEIPTS = 'mousse:offered'

/** A custom slot or a schedule refused before anything is saved: its code, and its reason with the words for it. */
const setupRefused = (code: string, reason: BotSetupRefusal, asked: Record<string, unknown>): BotEngineError =>
  new BotEngineError(code, BOT_SETUP_REFUSALS[reason](asked), { reason })

/** Runs on's Images row (#1088): the image models on offer now. */
export interface BotChatImages {
  options(): Promise<BotImageOption[]>
}

/** The Images row's tooltip while no entry of the owner's can make pictures. */
export const IMAGES_MISSING_TEXT = 'Add an account that can make pictures in Settings → Providers, such as OpenRouter with an API key.'

/**
 * The Images row's choices as the app's model picker takes them: each entry with its image models, named and marked as
 * the app's listing names that entry (its provider for the logo), else by the entry alone.
 */
export function imageProviderOptions(listing: readonly LlmProviderOption[], options: readonly BotImageOption[]): LlmProviderOption[] {
  const byEntry = new Map<string, LlmProviderOption>()
  for (const option of options) {
    const listed = listing.find((provider) => provider.instanceId === option.instanceId)
    const entry = byEntry.get(option.instanceId) ?? {
      id: listed?.id ?? option.instanceId.split(':').at(-1) ?? option.instanceId,
      instanceId: option.instanceId,
      label: listed?.label ?? option.entry,
      models: []
    }
    entry.models.push({ id: option.model, label: option.label })
    byEntry.set(option.instanceId, entry)
  }
  return [...byEntry.values()]
}

/** An Images row pick on an option offered now, with what the entry is signed in with now; never a reasoning level. */
function stampedImagePick(options: readonly BotImageOption[], pick: BotModelPick): BotModelPick & { instanceId: string } {
  const option = options.find((entry) => entry.instanceId === pick.instanceId && entry.model === pick.model)
  if (!option) throw new BotEngineError('model_unavailable', MODEL_UNAVAILABLE_TEXT)
  return { instanceId: option.instanceId, model: option.model, ...(option.credential ? { credential: option.credential } : {}), ...(option.account ? { account: option.account } : {}) }
}

/**
 * A pick on an option offered now, with what the entry is signed in with now (#673): the daemon writes these, never a
 * client, so a pick notices when its entry later signs in another way or to another account.
 */
export function stampedPick(option: BotModelOption, effort?: string): BotModelPick {
  return {
    instanceId: option.instanceId,
    model: option.model,
    ...(effort ? { effort } : {}),
    ...(option.credential ? { credential: option.credential } : {}),
    ...(option.account ? { account: option.account } : {})
  }
}

/** The option a pick names among `options`, at a reasoning level it offers. */
function offeredOption(options: readonly BotModelOption[], pick: BotModelPick): BotModelOption | undefined {
  const option = options.find((entry) => entry.instanceId === pick.instanceId && entry.model === pick.model)
  return option && (pick.effort === undefined || option.efforts.includes(pick.effort)) ? option : undefined
}

/** Resolves a schedule's named model, preferring a subscription when more than one entry offers it. */
function optionByName(model: string, options: readonly BotModelOption[]): BotModelOption | undefined {
  const offering = options.filter((option) => option.model === model)
  return offering.find((option) => option.credential === 'subscription') ?? offering[0]
}

/** A bot's rows as Runs on shows them: a pick on an entry, or null ("Pick a model"); never what the sign-in was. */
function shownRows(slots: BotModelSlots): BotShownRows {
  const shown = (pick: BotModelPick | null) => (isPinned(pick) ? shownPick(pick) : null)
  return { talk: shown(slots.talk), work: shown(slots.work) }
}

/** How long naming a new bot may take before the description names it (§5.3.1). */
export const BOT_NAMING_TIMEOUT_MS = 5_000

/** The line a message from another device gets when that device lost the bot before the message was answered. */
export const NOT_DELIVERED_TEXT = 'Not delivered: the device it came from can no longer reach me.'

/** The chat's line that chat turn `activationId` never got the owner's message (`withdrawQueued`). */
export const notDeliveredId = (activationId: string): string => `bm_${activationId}_withdrawn`

/** Words a name is never made of. */
const FILLER = new Set([
  'a', 'an', 'the', 'to', 'for', 'of', 'and', 'or', 'me', 'my', 'i', 'you', 'your', 'it', 'its', 'in', 'on', 'at', 'by', 'with', 'from',
  'every', 'each', 'this', 'that', 'these', 'those', 'please', 'can', 'could', 'would', 'will', 'should', 'do', 'does', 'help', 'helps',
  'helper', 'bot', 'who', 'which', 'what', 'when', 'is', 'are', 'be', 'some', 'any', 'all', 'about', 'into', 'up', 'out', 'so', 'just', 'us', 'our'
])

const titleCase = (words: readonly string[]): string => words.map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join(' ')

/** A name from the description alone: its first three different meaningful words, in title case. */
export function fallbackBotName(description: string): string {
  const words = description.split(/[^\p{L}\p{N}'-]+/u).map((word) => word.replace(/^['-]+|['-]+$/g, '')).filter((word) => word && !FILLER.has(word.toLowerCase()))
  // "the notes in my Notes folder" says "Notes" once.
  const distinct = words.filter((word, at) => words.findIndex((other) => other.toLowerCase() === word.toLowerCase()) === at)
  return titleCase(distinct.slice(0, 3)).slice(0, MAX_BOT_NAME_CHARS) || 'New Bot'
}

/** A model's naming answer as a name: its first line, without quotes or a trailing stop, in title case, at most four words. */
export function cleanBotName(answer: string): string | undefined {
  const line = answer.trim().split('\n').find((part) => part.trim())?.trim() ?? ''
  const words = line.replace(/^(name|title)\s*:\s*/i, '').replace(/["'`*_“”‘’.!?:;]/g, ' ').split(/\s+/).filter(Boolean)
  if (!words.length || words.length > 4) return undefined
  const name = titleCase(words)
  return name.length <= MAX_BOT_NAME_CHARS ? name : undefined
}

/** The input of a new bot's first chat activation (§5.3.1, step 6). `nameIt`: its name was made from the description, so it picks its own. */
export function firstMessagePrompt(description: string, nameIt = false): string {
  const naming = nameIt ? ' The owner gave you no name: pick a short one (two or three words) and set it with set_profile before you answer.' : ''
  return `[Mousse] The owner just created you. Their description: "${description}".${naming} In one or two sentences say what you understood and what they can ask you for. Don't ask for permissions now: you already have your files folder, your memory, the web and your own tools, and you ask for anything more only when the owner wants something that needs it. If the description is unclear, ask one question instead.`
}

/** Max owner-attached raster images sent inline on one bot chat turn; larger batches stay path-only. */
export const MAX_INLINE_BOT_CHAT_IMAGES = 2
const MAX_INLINE_SOURCE_BYTES = 12 * 1024 * 1024
/** Hint added to owner chat messages with image attachments when images are not sent inline. */
export const BOT_CHAT_IMAGE_HINT = `To inspect a picture attached here, call ${BOT_CHAT_ATTACHMENT_TOOL} with its saved path. If unavailable, say so in this chat. Never request computer access or start a thread just to inspect an attachment.`

/** Replaces the tool-inspection hint once one or more attached pictures are sent inline on the turn. */
export function rewriteBotChatImagePrompt(prompt: string, totalImages: number, inlinedNames: readonly string[]): string {
  if (!inlinedNames.length) return prompt
  const stripped = prompt.split(`\n\n${BOT_CHAT_IMAGE_HINT}`).join('')
  const note = inlinedNames.length >= totalImages
    ? inlinedNames.length === 1
      ? `The attached picture is included directly in this message; use its saved path above only when passing it to tools or delegated work. Do not call ${BOT_CHAT_ATTACHMENT_TOOL} for a picture already included here.`
      : `The attached pictures are included directly in this message; use their saved paths above only when passing them to tools or delegated work. Do not call ${BOT_CHAT_ATTACHMENT_TOOL} for pictures already included here.`
    : `Included directly in this message: ${inlinedNames.join(', ')}. To inspect any other picture attached here, call ${BOT_CHAT_ATTACHMENT_TOOL} with its saved path. If unavailable, say so in this chat. Never request computer access or start a thread just to inspect an attachment.`
  return `${stripped}\n\n${note}`
}

/** A chat message as the bot's input: the owner's text, and the files attached to it (their copies in the files folder). */
export function chatInput(text: string, attachments: readonly SavedBotAttachment[] | undefined): string {
  if (!attachments?.length) return text
  const files = `Attached files:\n${attachments.map((file) => `- ${file.name}: ${file.path}`).join('\n')}`
  return text ? `${text}\n\n${files}` : files
}

/**
 * An owner's message row as the bot's input, as `chatSend` built it: the reply line when it answers an earlier
 * message of the same chat (what it answers, when it answers the bot's questions: `answered`, each with its number among
 * those its message asked), its text, and its files, then where its quotes were selected.
 */
export function messageInput(
  row: { botId: string; text: string; attachments: readonly SavedBotAttachment[] | null; replyTo: string | null; quotes?: readonly SentQuoteSource[] },
  quoted: (id: string) => ({ botId: string } & QuotedMessage) | undefined,
  answered: ReadonlyArray<{ number: number; question: BotQuestionRow }> = [],
  refOf: (id: string) => string | undefined = () => undefined
): string {
  const imageHint = row.attachments?.some((file) => isImageFile(file.name))
    ? `\n\n${BOT_CHAT_IMAGE_HINT}`
    : ''
  const sources = quoteSourcesNote(row.text, row.quotes ?? [], refOf)
  const body = chatInput(row.text, row.attachments ?? undefined) + imageHint + (sources && `\n\n${sources}`)
  const reply = row.replyTo ? quoted(row.replyTo) : undefined
  if (!reply || reply.botId !== row.botId) return body
  return `${answered.length > 1 ? answeringTogetherLine(answered) : answered[0] ? answeringLineOf(answered[0].question) : replyLine(reply, refOf(row.replyTo!))}\n\n${body}`
}

/**
 * The line before an answer to one of the bot's questions: the question's own words, and, after the bot went ahead with
 * its default, that it did. A thread's question the bot showed them is passed on by its id (docs/plans/owner-answer-relay.md).
 */
function answeringLineOf(question: BotQuestionRow): string {
  const { relay, question: words } = question.spec
  if (question.status === 'defaulted') return lateLineOf(question)
  if (relay?.parts) return relayCardAnsweringLine(words, relay.title, question.id)
  return relay ? relayAnsweringLine(words, relay.title, question.id) : answeringLine(words)
}

/** The line before one reply to a message that asked several questions: each it answers, by its number there. */
function answeringTogetherLine(answered: ReadonlyArray<{ number: number; question: BotQuestionRow }>): string {
  return `(Answering ${answeredTogetherLines(answered.map(({ number, question: { id, spec } }) => ({
    number, question: spec.question, ...(spec.relay ? { note: `(your thread "${cutQuote(spec.relay.title)}" asked it: to pass this whole reply on to that thread as theirs, call request_answer with ownerReply "${id}" and no answers)` } : {})
  })), REPLY_QUOTE_CHARS)})`
}

/** The line before the owner's answer to a thread's question the bot showed them: which thread, and how to pass it on. */
export function relayAnsweringLine(question: string, title: string, questionId: string): string {
  return `(Answering the question of your thread "${cutQuote(title)}" you showed them: "${cutQuote(question)}". To pass their answer on to that thread as theirs, call request_answer with ownerReply "${questionId}" and no answers.)`
}

/**
 * The line before the owner's answers to a card of a thread's questions the bot showed them: which thread, its questions
 * (numbered, as the answers are), and how to pass every answer on at once.
 */
export function relayCardAnsweringLine(questions: string, title: string, questionId: string): string {
  return `(Answering the questions of your thread "${cutQuote(title)}" you showed them as one card: "${cutQuote(questions)}". Their answers are numbered as its questions are. To pass them all on to that thread as theirs, call request_answer with ownerReply "${questionId}" and no answers.)`
}

/** The line before the owner's late answer to a question the bot went on with its default for: the question, and the default. */
function lateLineOf(question: Pick<BotQuestionRow, 'spec' | 'answer' | 'follow'>): string {
  return lateAnsweringLine(question.spec.question, question.answer?.choice ?? question.follow?.default ?? '')
}

/** The line before the owner's answer to a question the bot asked: the question, so the bot knows what it answers. */
export function answeringLine(question: string): string {
  return `(Answering your question: "${cutQuote(question)}")`
}

/** A quoted message as one line, cut to `REPLY_QUOTE_CHARS`. */
function cutQuote(value: string): string {
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length > REPLY_QUOTE_CHARS ? `${text.slice(0, REPLY_QUOTE_CHARS - 1)}…` : text
}

/** A message a reply quotes, as the bot is told it: who wrote it, its words (or its cards as text), and the applets it showed (by name). */
interface QuotedMessage { author: 'owner' | 'bot'; text: string; cards?: readonly BotCard[]; attachments?: ReadonlyArray<{ applet?: BotChatApplet }> | null }

/** The longest part of a quoted message the bot is shown with a reply. */
const REPLY_QUOTE_CHARS = 600

/**
 * The line before the owner's message when it replies to an earlier one, so the bot knows what "this" or "done" is
 * about: the bot's own message, or one the owner wrote before. `ref` is what the bot's history calls it (`j12`), which tells
 * it from another message of the same words.
 */
export function replyLine(quoted: QuotedMessage, ref?: string): string {
  const applets = (quoted.attachments ?? []).flatMap((file) => (file.applet ? [file.applet] : []))
  const cut = cutQuote(withAppletNames(quoted.text || plainCards(quoted.cards), applets))
  return quoted.author === 'bot' ? `(Replying to your message${ref ? ` ${ref}` : ''}: "${cut}")` : `(About their earlier message${ref ? ` ${ref}` : ''}: "${cut}")`
}

/** One match from searching personal bots and their owner-visible chats. */
export interface BotChatSearchHit {
  botId: string
  botName: string
  homeThreadId?: string
  matchType: 'bot' | 'message'
  messageId?: string
  author?: 'owner' | 'bot'
  at?: string
  snippet?: string
  updatedAt: string
}

function botChatSnippet(text: string, phrase: string, words: readonly string[]): string {
  const lower = text.toLowerCase()
  let index = phrase ? lower.indexOf(phrase) : -1
  let length = phrase.length
  if (index === -1) {
    for (const word of words) {
      const at = lower.indexOf(word)
      if (at !== -1 && (index === -1 || at < index)) {
        index = at
        length = word.length
      }
    }
  }
  if (index === -1) {
    index = 0
    length = 0
  }
  const start = Math.max(0, index - 40)
  const end = Math.min(text.length, index + length + 40)
  return (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ').trim() + (end < text.length ? '…' : '')
}

interface BotChatSendInput {
  botId: string
  text: string
  attachments?: BotChatFile[]
  clientRequestId: string
  replyTo?: string
  spoken?: true
  /** Where the text's quotes were selected (`SentQuoteSource`); one in another chat is dropped. */
  quotes?: readonly SentQuoteSource[]
  from?: BotOwnerTurn
}

export class BotChatService {
  constructor(private readonly engine: BotEngine, private readonly options: {
    store: BotStore
    memory?: BotMemoryAdmin
    now(): number
    /** The models the owner may pick by hand (#673): each ready entry's models that can hold a bot here (`BotModelChooser.pickable`). */
    modelOptions?(): Promise<BotModelOption[]>
    /** The model New bot starts on while the owner's last bot gives none (`BotModelResolver.suggested`). */
    suggestedModel?(): Promise<BotModelPick | undefined>
    /** The app's model listing, narrowed to `modelOptions` for the model picker Runs on shows. */
    modelListing?(): Promise<LlmProviderOption[]>
    canHoldBot?(instanceId: string, policy: RunPolicy, model?: string): Enforceability
    /** Runs on's Images row (#1088). Absent: no Images row. */
    images?: BotChatImages
    /** This computer's name, as the rest of the app shows it. */
    computerName?(): string
    /** The person's other computers, online or not, with whether this computer has Full there. */
    otherComputers?(): Array<{ node: string; name: string; online: boolean; fullBotAccess?: boolean }>
    /** Which bots are private (`BotEngineHost.privacy`). */
    privacy?: Pick<BotPrivacyStore, 'private' | 'set'>
    /** The pictures from the web its chats show (`bots.chat.webPicture`), kept by the profile's service. */
    webPictures?(): WebPictures
    /** Which pictures from the web an applet of its chats shows. */
    applets?(): Pick<AppletStore, 'webPictures'>
    /** Describes the pictures its chats show (`BotChatMessage.pictures`). Default the process's one cache. */
    pictureInfos?: PictureInfos
    /** Draws them as wide as their boxes. Default the process's one. */
    pictureThumbs?: PictureThumbs
    /** Which bots take offered messages (issue #2490). Absent: none does. */
    offerAccess?: Pick<BotSwitchStore, 'open' | 'set'>
  }) {
    engine.events.on('changed', (event: { botId?: string }) => this.releaseSpokenSoon(event.botId))
  }

  /** The bots whose waiting words are looked at next; the first look after a start is at every bot's. */
  private releasing: Set<string> | undefined
  private lookedAtAll = false

  /** Something about `botId` changed: what was said to it and waits (`BotStore.holdSpoken`) may go now. */
  private releaseSpokenSoon(botId: string | undefined): void {
    if (this.releasing) {
      if (botId) this.releasing.add(botId)
      return
    }
    this.releasing = new Set(botId ? [botId] : [])
    queueMicrotask(() => {
      const bots = this.releasing!
      this.releasing = undefined
      try {
        if (!this.lookedAtAll) for (const id of this.store.botsWithSpokenWaits()) bots.add(id)
        this.lookedAtAll = true
        for (const id of bots) this.releaseSpoken(id)
      } catch (error) {
        console.warn('words said to a bot still wait', { error: error instanceof Error ? error.message : String(error) })
      }
    })
  }

  /**
   * Whether a question the bot's chat waits on still holds what was said to it: it is open and the owner has written
   * nothing past it since it was shown, or its answer has a turn that has not started, which the words follow. A thread's
   * question it showed, one its work asked, and one it asked of its own accord hold nothing.
   */
  private spokenHeldBack(botId: string): boolean {
    const past = this.store.ownerWrotePastSeq(botId)
    // A chat Group's question is asked there, not on this chat's screen.
    return this.store.openChatQuestions(botId).some((question) => !question.spec.relay && !this.engine.chat.ownAccord(question.activationId) && !isGroupTurnKey(this.store.activation(question.activationId)?.idempotencyKey ?? '')
      && (this.store.message(question.messageId!)?.seq ?? 0) > past) ||
      this.store.laneActivations(botId, 'chat', ['queued']).some((row) => row.idempotencyKey.startsWith('answer:') || row.idempotencyKey.startsWith('question:'))
  }

  /** Queues the turns of the words that waited for a question, once however it closed, and starts them. */
  private releaseSpoken(botId: string): void {
    if (!this.store.spokenWaits(botId).length || this.engine.transfer.isTransferring(botId)) return
    const queued: Array<{ activationId: string; refused?: BotEngineError; messages: string[] }> = []
    this.store.db.transaction(() => {
      if (this.spokenHeldBack(botId)) return
      for (const wait of this.store.spokenWaits(botId)) {
        this.store.dropSpokenWaits(botId, wait.activationId)
        const said = wait.messages.flatMap((id) => this.store.message(id) ?? []).filter((row) => !this.store.messageForgotten(botId, row.id))
        if (!said.length) continue
        // What a usage limit left unanswered before them is answered first, by its own turn.
        this.engine.answerAfterLimitInTx(botId)
        const prompt = said.map((row) => this.inputOf(row, wait.activationId)).join('\n\n')
        const refused = this.engine.queueChatInTx(botId, wait.key, prompt, wait.activationId, undefined, { starter: starterOfOwner(wait.node === undefined ? undefined : { node: wait.node }), spoken: true })
        queued.push({ activationId: wait.activationId, ...(refused ? { refused } : {}), messages: said.map((row) => row.id) })
      }
    })
    for (const { activationId, refused, messages } of queued) {
      for (const id of messages) this.engine.chat.republish(id)
      void this.startAfterSend(botId, activationId, refused).catch((error: unknown) => {
        console.warn('a turn for words said to a bot did not start', { botId, error: error instanceof Error ? error.message : String(error) })
      })
    }
  }

  /** The owner's message `row`, saved already, as the input of chat turn `activationId`: as `send` built it. */
  inputOf(row: BotMessageRow, activationId: string): string {
    const answered = this.store.questionsAnsweredBy(row.botId, row.id)
    // A late answer's line quotes the question and its default: forgetting the question finds that copy in this turn too.
    for (const question of answered) if (question.status === 'defaulted') this.store.recordQuestionCopy(question.id, activationId, lateLineOf(question))
    return messageInput(row, (id) => this.store.message(id),
      answered.map((question) => ({ number: this.askedIn(question).findIndex(({ id }) => id === question.id) + 1, question })), (id) => this.store.messageRef(row.botId, id))
  }

  private get store(): BotStore {
    return this.options.store
  }

  private summaryOf(botId: string): BotSummary {
    return this.withState(this.engine.chat.summary(this.engine.definitionOf(botId), this.options.now()))
  }

  private detailOf(botId: string): BotDetail {
    const detail = this.engine.chat.detail(this.engine.definitionOf(botId), this.options.now())
    const offers = this.options.offerAccess?.open(botId)
    return { ...detail, summary: this.withState(detail.summary), ...(offers !== undefined ? { offers } : {}) }
  }

  /**
   * The summary with whether the bot is private, the key its face picture was drawn from, so the app draws it again only
   * when that changes (`bots.facePicture.save`), and its open browser tab (`browser`).
   */
  private withState(summary: BotSummary): BotSummary {
    const key = this.engine.facePictureKey(summary.id)
    const browser = this.engine.browserTabSummary(summary.id)
    return {
      ...summary,
      ...(this.options.privacy?.private(summary.id) ? { private: true as const } : {}),
      facePicture: key ? { key } : {},
      ...(browser ? { browser } : {})
    }
  }

  /**
   * An offered message the owner sends to bot `to` here (issue #2490), once `BotRouter.offerSend` checked the offer
   * against this computer's copy of the offering bot's chat. Kept in `to`'s chat as a message from that bot, marked as
   * outside text (`external`), in one transaction that first checks: whether it was kept before (`rowId`, one per
   * offer: kept for `to` it is `replayed`, kept for another bot it is `offer_sent`), that `to` is a bot here that
   * takes offered messages (`offerAccess`; Make private closes it), and this computer's count of the last hour. It
   * starts no turn and tells nobody: the owner just sent it, and the bot reads it when its owner next writes to it.
   */
  keepOffered(input: { rowId: string; to: string; fromName: string; computer: string; message: string }): { delivered: BotOfferDelivered; replayed?: true } {
    if (!input.rowId.startsWith(OFFERED_ROW_PREFIX)) throw new BotEngineError('invalid_params', 'Not an offered message.')
    const nameOf = (botId: string): string => this.botName(botId)
    const refuse = (code: BotOfferRefusal, details?: Record<string, unknown>): never => {
      throw new BotEngineError(code, BOT_OFFER_REFUSALS[code], details)
    }
    return this.store.db.transaction(() => {
      const kept = this.offerKept(input.rowId)
      if (kept) {
        if (kept.to.botId !== input.to) refuse('offer_sent', { to: kept.to })
        return { delivered: kept, replayed: true as const }
      }
      if (!this.engine.botIds().includes(input.to)) refuse('recipient_gone')
      if (!this.options.offerAccess?.open(input.to)) refuse('recipient_closed')
      const since = new Date(Date.parse(this.store.now()) - 60 * 60_000).toISOString()
      // Counted from the receipts, so clearing the chat a message went to doesn't make room for more.
      if (this.store.countReceiptsSince(OFFER_RECEIPTS, since) >= MAX_OFFERS_KEPT_PER_HOUR) refuse('too_many')
      const posted = this.engine.chat.post({
        id: input.rowId,
        botId: input.to,
        author: 'bot',
        kind: 'notice',
        text: offeredRowText({ fromName: input.fromName, computer: input.computer, message: input.message }),
        // Another bot's words, which the owner passed on unchanged: the bot's memory keeps them as from outside.
        external: true,
        quiet: true,
        lane: 'chat'
      })
      this.store.run('INSERT INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?)', OFFER_RECEIPTS, input.rowId, JSON.stringify({ to: input.to, at: posted.at }))
      return { delivered: { to: { botId: input.to, name: nameOf(input.to) }, at: posted.at } }
    })
  }

  /**
   * Where the offered message kept under `rowId` went (`keepOffered`): to which bot, and when; undefined when it was never
   * sent here. Read from its receipt, not the chat row, so it stays sent when that chat is cleared or that bot deleted.
   */
  offerKept(rowId: string): BotOfferDelivered | undefined {
    if (!rowId.startsWith(OFFERED_ROW_PREFIX)) return undefined
    const row = this.store.get('SELECT value FROM bot_memory_state WHERE bot_id = ? AND key = ?', OFFER_RECEIPTS, rowId)
    if (!row) return undefined
    const kept = JSON.parse(row.value as string) as { to: string; at: string }
    return { to: { botId: kept.to, name: this.botName(kept.to) }, at: kept.at }
  }

  /** The bots here an offered message may be sent to now: each that takes them (`offerAccess`), by name. */
  offerRecipients(): BotOfferRecipient[] {
    const access = this.options.offerAccess
    if (!access) return []
    return this.engine.botIds()
      .filter((botId) => access.open(botId))
      .map((botId) => ({ botId, name: this.botName(botId) }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /**
   * `bots.offers.outcome`: what became of offer `offerId` of bot `botId`, as device `from` reports it, the device it was
   * made for alone (`BotEngine.recordOfferOutcome`). Kept on the offer's card and shown in the chat; nothing starts.
   */
  offerOutcome(input: { botId: string; offerId: string; from: string; state: BotOfferOutcome; to?: string }): { state: string } {
    this.engine.definitionOf(input.botId)
    return this.engine.recordOfferOutcome(input)
  }

  /** Whether bot `botId` here takes offered messages now (`open`), is here but does not (`closed`), or is not here. */
  offerRecipientState(botId: string): 'open' | 'closed' | 'gone' {
    if (!this.engine.botIds().includes(botId)) return 'gone'
    return this.options.offerAccess?.open(botId) ? 'open' : 'closed'
  }

  /** A bot's name here, for words about it; `a bot` for one that is gone. */
  botName(botId: string): string {
    try {
      return this.engine.definitionOf(botId).name
    } catch {
      return 'a bot'
    }
  }

  /** `bots.facePicture.save`: the app's picture of the bot's face, written into its files folder as `face.png`. */
  facePictureSave(botId: string, key: string, png: Buffer): { path: string } {
    this.engine.definitionOf(botId)
    try {
      return this.engine.saveFacePicture(botId, key, png)
    } catch (error) {
      if (error instanceof BotEngineError) throw error
      throw new BotEngineError('invalid_params', error instanceof Error ? error.message : String(error))
    }
  }

  /** `bots.systemInstructions.get`: Mousse's own text of the bot's chat turns, as its next one gets it (`BotEngine.systemInstructions`). */
  systemInstructionsGet(botId: string): BotSystemInstructions {
    return this.engine.systemInstructions(botId)
  }

  /** `bots.systemInstructions.set`: the owner's edit of it, or `null` to go back to Mousse's text (`BotEngine.setSystemInstructions`). */
  systemInstructionsSet(botId: string, text: string | null, expectedRevision?: string): BotSystemInstructions {
    return this.engine.setSystemInstructions(botId, text, expectedRevision)
  }

  /** `bots.sandbox.get`: the bot's command sandbox setting and what its work's commands run with now (`BotEngine.sandboxView`). */
  async sandboxGet(botId: string, recheck = false): Promise<BotSandboxView> {
    this.engine.definitionOf(botId)
    return this.engine.sandboxView(botId, { recheck })
  }

  /** `bots.sandbox.set`: the owner's change, from a Mousse window (`BotEngine.setSandbox`). */
  async sandboxSet(botId: string, change: { sandbox?: 'on' | 'off'; network?: BotSandboxNetwork; servers?: BotSandboxServers; removeAllowance?: string; expectedRevision?: number }): Promise<BotSandboxView> {
    this.engine.definitionOf(botId)
    return this.engine.setSandbox(botId, change)
  }

  /** `bots.sandbox.install`: the command that adds what the sandbox misses here, for the window to type in a terminal. */
  async sandboxInstall(botId: string, entry?: string): Promise<{ command?: string }> {
    this.engine.definitionOf(botId)
    return this.engine.sandboxInstallCommand(botId, entry)
  }

  /** `bots.fileAccess.get`: the bot's file access on this computer and what its commands reach (`BotEngine.fileAccessView`). */
  fileAccessGet(botId: string): BotFileAccessView {
    this.engine.definitionOf(botId)
    return this.engine.fileAccessView(botId)
  }

  /** `bots.fileAccess.set`: the owner's change, or their answer to a folder ask's card (`BotEngine.setFileAccess`). */
  async fileAccessSet(botId: string, change: BotFileAccessChange, expectedRevision: number, askId?: string): Promise<BotFileAccessView> {
    this.engine.definitionOf(botId)
    return this.engine.setFileAccess(botId, change, expectedRevision, askId)
  }

  /** `bots.sandbox.forward`: the owner opens a server of the bot's sandbox, or closes one (`BotEngine.forwardSandbox`). */
  async sandboxForward(botId: string, change: BotForwardChange, expectedRevision: number, askId?: string): Promise<BotSandboxForwarded> {
    this.engine.definitionOf(botId)
    return this.engine.forwardSandbox(botId, change, expectedRevision, askId)
  }

  /** `bots.sandbox.launch`: the owner's Allow once or Keep allowing on a kept background command (`BotEngine.answerSandboxLaunch`). */
  async sandboxLaunch(botId: string, launchId: string, answer: BotSandboxLaunchAnswer, expectedRevision: number): Promise<BotSandboxView> {
    this.engine.definitionOf(botId)
    return this.engine.answerSandboxLaunch(botId, launchId, answer, expectedRevision)
  }

  /** `bots.personal.list`: every bot that is not deleted, oldest first. */
  list(): { bots: BotSummary[] } {
    if (!this.lookedAtAll) this.releaseSpokenSoon(undefined)
    return { bots: this.engine.botIds().map((botId) => this.summaryOf(botId)) }
  }

  get(botId: string): BotDetail {
    return this.detailOf(botId)
  }

  /** One bot's summary, as `list` has it. */
  summary(botId: string): BotSummary {
    return this.summaryOf(botId)
  }

  /**
   * The local vault resolves its recipient here, never from a window's thread id. Every bot may be given secrets: one
   * with an approved grant may keep a pasted key.
   */
  /**
   * `/secform` in the bot's chat: a quiet line from Mousse that names the secrets, which the bot reads with its next turn
   * and the chat shows as the chip. It wakes nothing.
   */
  postSecretShare(botId: string, shareId: string, text: string): void {
    this.engine.chat.post({ id: `${SECFORM_LINE_PREFIX}${shareId}`, botId, author: 'bot', kind: 'notice', text, quiet: true, lane: 'chat' })
  }

  /** The profile's `/secform` store (`SecretShares`), set once the profile has opened its bots. */
  private secretShares?: () => Pick<SecretShares, 'share' | 'list' | 'revoke'> | undefined

  setSecretShares(shares: () => Pick<SecretShares, 'share' | 'list' | 'revoke'> | undefined): void {
    this.secretShares = shares
  }

  /** The store and the bot's chat thread, which keeps what was shared with the bot. */
  private sharesOf(botId: string): { shares: Pick<SecretShares, 'share' | 'list' | 'revoke'>; threadId: string } {
    const shares = this.secretShares?.()
    if (!shares) throw new BotEngineError('secrets_unavailable', 'Secrets cannot be shared here.')
    this.engine.definitionOf(botId)
    const threadId = this.store.registry(botId)?.homeThreadId
    if (!threadId) throw new BotEngineError('secrets_unavailable', "This bot isn't set up yet, so it can't use secrets.")
    return { shares, threadId }
  }

  /**
   * `/secform` for the bot, from a person at a Mousse window here or on another device (`bots.secrets.share`): every
   * value goes once into this computer's secret store, for the bot alone, and its chat gets the chip's quiet line
   * (`postSecretShare`). `fields` holds the names, `values` the values in the same order. Nothing returned or thrown
   * holds a value.
   */
  secretsShare(botId: string, input: { fields: unknown; values: unknown; expiry: unknown; singleUse: unknown }): { share: SecretShareView } {
    const { shares, threadId } = this.sharesOf(botId)
    const names = Array.isArray(input.fields) ? input.fields : []
    const values = Array.isArray(input.values) ? input.values : []
    if (!names.length || names.length !== values.length) throw new BotEngineError('invalid_params', 'Fill in the form again.')
    const fields = names.map((field, index) => ({ ...(field && typeof field === 'object' ? field : {}), value: values[index] }))
    let share: SecretShareView
    try {
      const { usableIn: _usableIn, ...view } = shares.share({ threadId, fields, expiry: input.expiry, singleUse: input.singleUse, audience: { kind: 'bot', botId } })
      share = view
    } catch (error) {
      throw secretRefusal(error)
    }
    // The values are kept already: a line that could not be written must not read as a failed save (a retry would share twice).
    try {
      this.postSecretShare(botId, share.shareId, secretShareNote(share))
    } catch (error) {
      console.warn('the bot could not be told the names of shared secrets', { shareId: share.shareId, error: error instanceof Error ? error.message : String(error) })
    }
    return { share }
  }

  /** The chips of what was shared with the bot (`bots.secrets.list`): names, times and states only. */
  secretsList(botId: string): { shares: SecretShareView[] } {
    const { shares, threadId } = this.sharesOf(botId)
    return { shares: shares.list(threadId) }
  }

  /** Revoke on a chip (`bots.secrets.revoke`): every secret of that form still kept is deleted now. */
  secretsRevoke(botId: string, shareId: string): { share: SecretShareView } {
    const { shares, threadId } = this.sharesOf(botId)
    try {
      return { share: shares.revoke(threadId, shareId) }
    } catch (error) {
      throw secretRefusal(error)
    }
  }

  /** The profile's open secret cards (`SecretRequests`), set with the store above. */
  private secretRequests?: () => BotSecretRequestsPort

  setSecretRequests(requests: () => BotSecretRequestsPort): void {
    this.secretRequests = requests
  }

  /** The secrets the bot waits for (`bots.secrets.requests.list`): all kept with its chat thread, never a value. */
  secretRequestsList(botId: string): { requests: SecretRequestView[] } {
    const { threadId } = this.secretHome(botId)
    return { requests: this.secretRequests?.().list(threadId) ?? [] }
  }

  /**
   * A person's answer on one of those cards. What the card shows as a refusal comes back as one (another bot's request
   * reads as ended); nothing returned or thrown holds the value.
   */
  secretRequestsAnswer(botId: string, requestId: string, answer: { value: unknown; keep: unknown } | 'use_saved' | 'decline'): BotSecretAnswered {
    const { threadId } = this.secretHome(botId)
    const requests = this.secretRequests?.()
    if (!requests) throw new BotEngineError('secrets_unavailable', 'Secrets cannot be shared here.')
    try {
      if (answer === 'decline') {
        requests.decline(threadId, requestId)
        return { ok: true }
      }
      const { name } = answer === 'use_saved' ? requests.useSaved(threadId, requestId) : requests.answer(threadId, requestId, answer.value, answer.keep)
      return { ok: true, name }
    } catch (error) {
      if (error instanceof SecretRequestError) return { ok: false, code: error.code, error: error.message }
      throw secretRefusal(error)
    }
  }

  secretHome(botId: string): { threadId: string; allowed: boolean } {
    this.engine.definitionOf(botId)
    const threadId = this.store.registry(botId)?.homeThreadId
    if (!threadId) throw new Error('This bot has no home thread.')
    return { threadId, allowed: this.store.activeGrant(botId) !== undefined }
  }

  /**
   * `bots.create` (§5.3.1): validates, names the bot (or uses the given name), writes and approves
   * its starter grant, makes its home thread and files folder, and starts its first chat
   * activation, whose reply is its first message. A repeat of `clientRequestId` returns the same bot.
   * The models (#673, `slots`) are the owner's picks on every row, each offered now: one that is not is refused in plain
   * words, never swapped for another. The bot names itself and says its first message on its Talk pick. An app from
   * before rows sends one `model` by name (on every row), and one from before picks none (by usage).
   * It isn't private. `sandbox`: New bot's Sandbox step, written with the bot, before its first turn; absent, the default.
   */
  async create(input: { look: BotLook; name?: string; description: string; clientRequestId: string; slots?: BotModelSlots; image?: BotModelPick; sandbox?: NewBotSandbox; extensions?: string[]; starter: Starter }): Promise<{ bot: BotSummary }> {
    // New bot's Extensions step (opt-in, Mousse Extensions Rule 7): installed extensions the owner ticked, approved with
    // the bot's first grant. None ticked: the grant has no `extensions` and hashes as every bot's did before.
    if (input.extensions !== undefined && (!Array.isArray(input.extensions) || input.extensions.length > MAX_NEW_BOT_EXTENSIONS || !input.extensions.every((id) => typeof id === 'string' && botExtensionIdValid(id))))
      throw new BotEngineError('invalid_params', 'An extension id is invalid.')
    const extensions = normalizeBotExtensions(input.extensions)
    const description = input.description.trim()
    if (!description || description.length > MAX_BOT_DESCRIPTION_CHARS) throw new BotEngineError('invalid_params', `Say what the bot should do in 1 to ${MAX_BOT_DESCRIPTION_CHARS} characters.`)
    const given = input.name?.trim()
    if (input.name !== undefined && given && given.length > MAX_BOT_NAME_CHARS) throw new BotEngineError('invalid_params', `A name is at most ${MAX_BOT_NAME_CHARS} characters.`)
    const key = `create:${input.clientRequestId}`
    const made = this.store.activationByKey(key)
    if (made) return { bot: this.summaryOf(made.botId) }
    const created = this.store.botCreation(key)
    if (created) {
      await this.engine.finishCreation(key)
      return { bot: this.summaryOf(created.botId) }
    }
    // Every pick is checked here, before anything of the bot exists: one not offered now is `BotCreateModelRefused`.
    const slots: BotModelSlots = { ...UNPICKED_SLOTS }
    if (input.slots) {
      if (!isPinned(input.slots.talk)) throw new BotEngineError('invalid_params', 'Pick a model for Talk.')
      const options = await this.pickableOptions().catch(() => [])
      for (const row of BOT_MODEL_SLOT_KEYS) {
        const pick = input.slots[row]
        if (!pick) continue
        const option = offeredOption(options, pick)
        if (!option) throw new BotCreateModelRefused(MODEL_UNAVAILABLE_TEXT)
        slots[row] = stampedPick(option, pick.effort)
      }
    }
    // The Images row (#1088), when New bot picked one: offered now, or the create is refused like a row's pick.
    let image: BotModelPick | undefined
    if (input.image) {
      const pick = input.image
      const offered = this.options.images && isPinned(pick) ? await this.options.images.options().catch(() => []) : []
      if (!offered.some((entry) => entry.instanceId === pick.instanceId && entry.model === pick.model)) throw new BotCreateModelRefused(MODEL_UNAVAILABLE_TEXT)
      image = stampedImagePick(offered, pick)
    }
    const botId = `bot-${randomUUID().replaceAll('-', '').slice(0, 12)}`
    const named = given ? { name: given, chosen: true } : await this.nameFor(botId, description, slots.talk)
    const name = named.name
    const definition: BotDefinition = {
      format: 2,
      id: botId,
      name,
      description,
      look: normalizeBotLook(input.look),
      owner: { kind: 'person', id: 'self' },
      placement: { kind: 'this_computer' },
      role: description,
      // The rows as About's picker saves them (`setOwnerSlots`), at the default depth.
      main: withImagePick(withSlots({ key: 'main', title: 'Main', agent: { instructions: '' }, model: { ...DEFAULT_BOT_MODEL } }, slots), image ?? null),
      context: [],
      permissions: { ...starterManifest(), ...(extensions ? { extensions } : {}) },
      triggers: { manual: true }
    }
    // A duplicate create in flight at the same time found nothing yet: the first one wins.
    const raced = this.store.activationByKey(key) ?? this.store.botCreation(key)
    if (raced) {
      await this.engine.finishCreation(key)
      return { bot: this.summaryOf(raced.botId) }
    }
    // Not private, also where what is stored can't be read and so every other bot is.
    this.options.privacy?.set(botId, false)
    this.engine.createBot(definition, { key, input: firstMessagePrompt(description, !named.chosen), starter: input.starter }, input.sandbox ? { sandbox: input.sandbox.sandbox, network: { kind: input.sandbox.network.kind } } : undefined)
    await this.engine.finishCreation(key)
    return { bot: this.summaryOf(botId) }
  }

  /**
   * `bots.private.set`: a private bot is seen on this computer alone. It takes no offered messages either (issue #2490),
   * closed first, so it never shows as private while it still takes them.
   */
  setPrivate(botId: string, on: boolean): { bot: BotSummary } {
    this.engine.definitionOf(botId)
    if (!this.options.privacy) throw new BotEngineError('invalid_params', 'A bot is made private on its own computer.')
    if (on) this.options.offerAccess?.set(botId, false)
    this.options.privacy.set(botId, on)
    this.engine.privacyChanged(botId)
    return { bot: this.summaryOf(botId) }
  }

  /** `bots.offers.set`: whether the bot takes offered messages (`BotDetail.offers`). */
  setOffers(botId: string, open: boolean): BotDetail {
    this.engine.definitionOf(botId)
    this.options.offerAccess?.set(botId, open)
    return this.detailOf(botId)
  }

  /**
   * The bot names itself on its own model (`harness.oneShot`); on a failure or after 5 seconds (a
   * runtime with no single requests) the description names it for now, and
   * the bot picks its own name in its first turn (`chosen: false`).
   */
  private async nameFor(botId: string, description: string, talk: BotModelPick | null): Promise<{ name: string; chosen: boolean }> {
    const answer = await this.engine.oneShotFor(botId, `Two or three words naming a helper that does: ${description}\nAnswer with the name only, in plain title case.`, BOT_NAMING_TIMEOUT_MS, talk)
    const name = answer ? cleanBotName(answer) : undefined
    return name ? { name, chosen: true } : { name: fallbackBotName(description), chosen: false }
  }

  /**
   * `bots.update`: rename, change look, or edit the prompt (`description`; null resets it); a new revision with the same
   * manifest (no approval).
   */
  update(botId: string, change: { name?: string; look?: BotLook; description?: string | null }): { bot: BotSummary } {
    if (change.name === undefined && change.look === undefined && change.description === undefined) throw new BotEngineError('invalid_params', 'Nothing to change.')
    if (change.name !== undefined || change.look) this.engine.setProfile(botId, { ...(change.name !== undefined ? { name: change.name } : {}), ...(change.look ? { look: normalizeBotLook(change.look) } : {}) })
    if (change.description !== undefined) this.engine.setOwnerPrompt(botId, change.description)
    return { bot: this.summaryOf(botId) }
  }

  /** `bots.personal.pause`: the bot starts nothing until Resume; what comes in meanwhile waits (`BotEngine.pauseBot`). */
  pause(botId: string): { bot: BotSummary } {
    this.engine.pauseBot(botId)
    return { bot: this.summaryOf(botId) }
  }

  /** `bots.personal.resume`: clears the pause (the owner's, three failures, or a usage limit), the failure streak and the stuck error. */
  async resume(botId: string): Promise<{ bot: BotSummary }> {
    await this.engine.resumeBot(botId)
    return { bot: this.summaryOf(botId) }
  }

  /** `bots.delete`: archived now, purged after 30 days. */
  delete(botId: string, by: Starter): Promise<{ purgeAt: string }> {
    return this.engine.remove(botId, by)
  }

  /**
   * `bots.chat.list`: a page of the chat (oldest first), and the live chip of a working activation. The newest page (no
   * `beforeSeq`) also brings every message that waits on the owner (`open`, `openMessages`), however old.
   */
  chatList(botId: string, page: { beforeSeq?: number; limit?: number } = {}): { messages: BotChatMessage[]; live?: { activationId: string; chip?: BotChip; status?: string }; open?: BotChatMessage[] } {
    this.engine.definitionOf(botId)
    const limit = Math.max(1, Math.min(MAX_BOT_CHAT_PAGE, page.limit ?? 50))
    const messages = this.store.messages(botId, { ...(page.beforeSeq !== undefined ? { beforeSeq: page.beforeSeq } : {}), limit }).map((row) => this.engine.chat.toMessage(row))
    const live = this.engine.liveActivity(botId)
    return { messages, ...(live ? { live } : {}), ...(page.beforeSeq === undefined ? { open: this.openMessages(botId) } : {}) }
  }

  /**
   * Every message of the bot's chat with something that waits on the owner (`waitsOnOwner`: an open question,
   * permission ask, held action or browser step), whatever its age, oldest first. The chat's needs-you slot shows these,
   * not only those of the page a window loaded.
   */
  openMessages(botId: string): BotChatMessage[] {
    const ids = new Set<string>()
    for (const row of this.store.all("SELECT message_id AS id FROM bot_questions WHERE bot_id = ? AND status = 'open' AND message_id IS NOT NULL", botId)) ids.add(String(row.id))
    for (const row of this.store.all("SELECT m.id FROM bot_escalations e JOIN bot_messages m ON m.ask_id = e.id WHERE e.bot_id = ? AND e.status = 'open'", botId)) ids.add(String(row.id))
    for (const row of this.store.all("SELECT message_id AS id FROM bot_actions WHERE bot_id = ? AND status = 'open' AND message_id IS NOT NULL", botId)) ids.add(String(row.id))
    for (const id of this.engine.openBrowserAskMessages()) ids.add(id)
    return [...ids]
      .map((id) => this.store.message(id))
      .filter((row): row is BotMessageRow => row?.botId === botId && row.author === 'bot' && !outOfSightRow(row.kind, row.id) && !this.engine.chat.ofGroup(row))
      .sort((a, b) => a.seq - b.seq)
      .map((row) => this.engine.chat.toMessage(row))
      .filter(waitsOnOwner)
  }

  /**
   * Searches active personal bots (name, description, and owner-visible chat messages including cards).
   * Multi-word queries match across a bot's metadata and its messages (e.g. "loki skydiving").
   */
  searchChats(
    query: string,
    options: { limit?: number; perBot?: boolean; titlesOnly?: boolean; maxScanned?: number; allow?: (botId: string) => boolean } = {}
  ): BotChatSearchHit[] {
    const normalized = query.trim().toLowerCase()
    const words = [...new Set(normalized.split(/\s+/).filter(Boolean))]
    if (!words.length) return []
    const limit = Math.max(1, options.limit ?? 50)
    const perBot = options.perBot === true
    const hits: Array<BotChatSearchHit & { score: number }> = []
    for (const reg of this.store.listRegistry()) {
      if (options.allow && !options.allow(reg.botId)) continue
      let def: BotDefinition
      try { def = this.engine.definitionOf(reg.botId) } catch { continue }
      const botName = def.name
      const homeThreadId = reg.homeThreadId ?? undefined
      const lastAt = this.store.lastMessage(reg.botId)?.at ?? reg.createdAt
      const nameLower = botName.toLowerCase()
      const descLower = (def.description ?? '').toLowerCase()
      const metaLower = `${nameLower} ${descLower}`
      let matchedBot = false
      if (words.every((w) => nameLower.includes(w))) {
        hits.push({ botId: reg.botId, botName, ...(homeThreadId ? { homeThreadId } : {}), matchType: 'bot', updatedAt: lastAt, score: nameLower.includes(normalized) ? 0 : 0.5 })
        matchedBot = true
      } else if (words.every((w) => metaLower.includes(w))) {
        hits.push({ botId: reg.botId, botName, ...(homeThreadId ? { homeThreadId } : {}), matchType: 'bot', updatedAt: lastAt, score: 1 })
        matchedBot = true
      }
      if (options.titlesOnly) continue
      const remaining = words.filter((w) => !metaLower.includes(w))
      if (!remaining.length) continue
      if (perBot && matchedBot) continue
      // A password the bot's memory keeps is neither found nor shown.
      const hide = this.options.memory?.hiding(reg.botId) ?? ((text: string) => text)
      const textOf = (row: { author: 'owner' | 'bot'; text: string; cards?: readonly BotCard[] | null }) =>
        hide([row.author === 'bot' ? showChatOnly(row.text) : row.text, row.cards?.length ? plainCards(row.cards) : ''].filter(Boolean).join('\n'))
      const rows = this.store.searchMessages(reg.botId, remaining, {
        limit: perBot ? 1 : limit,
        crossMessage: true,
        ...(options.maxScanned !== undefined ? { maxScanned: options.maxScanned } : {}),
        textOf
      })
      for (const row of rows) {
        const text = textOf(row)
        const lower = text.toLowerCase()
        const exact = lower.includes(normalized)
        const allInRow = remaining.every((w) => lower.includes(w))
        hits.push({
          botId: reg.botId,
          botName,
          ...(homeThreadId ? { homeThreadId } : {}),
          matchType: 'message',
          messageId: row.id,
          author: row.author,
          at: row.at,
          snippet: botChatSnippet(text, normalized, remaining),
          updatedAt: row.at,
          score: exact ? 1.5 : allInRow ? 2 : 2.5
        })
      }
    }
    hits.sort((a, b) => a.score - b.score || b.updatedAt.localeCompare(a.updatedAt) || a.botName.localeCompare(b.botName))
    return hits.slice(0, limit).map(({ score: _score, ...hit }) => hit)
  }

  /** Resolves an active personal bot by id, `bot:<id>`, `bot:<name>`, or `mousse://bot/<id>`. */
  resolveBot(ref: string): { botId: string; name: string; description: string; homeThreadId?: string } | undefined {
    const trimmed = ref.trim()
    if (!trimmed) return undefined
    let key = trimmed
    const link = /^mousse:\/\/bot\/([^/?#]+)/i.exec(trimmed)
    if (link) key = decodeURIComponent(link[1]!)
    else if (trimmed.toLowerCase().startsWith('bot:')) key = trimmed.slice(4).trim()
    if (!key) return undefined
    const lowered = key.toLowerCase()
    const entries = this.store.listRegistry()
    for (const reg of entries) {
      if (reg.botId !== key) continue
      try {
        const def = this.engine.definitionOf(reg.botId)
        return { botId: reg.botId, name: def.name, description: def.description, ...(reg.homeThreadId ? { homeThreadId: reg.homeThreadId } : {}) }
      } catch {
        return undefined
      }
    }
    const byName: Array<{ botId: string; name: string; description: string; homeThreadId?: string }> = []
    for (const reg of entries) {
      try {
        const def = this.engine.definitionOf(reg.botId)
        if (def.name.toLowerCase() === lowered) {
          byName.push({ botId: reg.botId, name: def.name, description: def.description, ...(reg.homeThreadId ? { homeThreadId: reg.homeThreadId } : {}) })
        }
      } catch { /* ignore */ }
    }
    return byName.length === 1 ? byName[0] : undefined
  }

  /** Owner-visible chat transcript of an active bot, oldest first, for `thread_read`. */
  readChat(botId: string): { botId: string; name: string; description: string; homeThreadId?: string; messages: Array<{ id: string; author: 'owner' | 'bot'; at: string; text: string }> } | undefined {
    const reg = this.store.registry(botId)
    if (!reg || reg.deletedAt) return undefined
    let def: BotDefinition
    try { def = this.engine.definitionOf(botId) } catch { return undefined }
    const hide = this.options.memory?.hiding(botId) ?? ((text: string) => text)
    const messages = this.store.allShownMessages(botId).map((row) => {
      const projected = this.engine.chat.toMessage(row)
      return { id: row.id, author: row.author, at: row.at, text: hide(projected.text) }
    })
    return { botId, name: def.name, description: def.description, ...(reg.homeThreadId ? { homeThreadId: reg.homeThreadId } : {}), messages }
  }

  /**
   * `bots.chat.list` for a window or another device: `chatList`, each message with the pictures it shows described
   * (`BotChatMessage.pictures`), so the window sizes them before their bytes come. `files` says which files that window
   * may be told of; by default any, for this computer's own window.
   */
  async chatListShown(botId: string, page: { beforeSeq?: number; limit?: number } = {}, files?: PictureFiles): Promise<ReturnType<BotChatService['chatList']>> {
    const listed = this.chatList(botId, page)
    const shown = await this.withPictures(botId, [...listed.messages, ...(listed.open ?? [])], files)
    return { ...listed, messages: shown.slice(0, listed.messages.length), ...(listed.open ? { open: shown.slice(listed.messages.length) } : {}) }
  }

  /** `messages` of `botId` with the pictures they show described (`withMessagePictures`). */
  withPictures(botId: string, messages: BotChatMessage[], files: PictureFiles = this.localFiles()): Promise<BotChatMessage[]> {
    const web = this.options.webPictures?.()
    return withMessagePictures(messages, {
      files,
      ...(web ? { web: (address: string) => web.infoOf({ kind: 'bot', id: botId }, address) } : {})
    })
  }

  /**
   * A sender of live messages (`bots.message`) that describes each one's pictures first, keeping their order
   * (`describedInOrder`). One per listener. `files` says which files its window may be told of, per bot.
   */
  describedMessages(files?: (botId: string) => PictureFiles): <T extends { botId: string; message: BotChatMessage }>(event: T, send: (event: T) => void) => void {
    return describedInOrder(async (message, botId) => (await this.withPictures(botId, [message], files?.(botId)))[0]!)
  }

  private localFiles(): PictureFiles {
    return localPictureFiles(this.options.pictureInfos ?? pictureInfos)
  }

  /**
   * `bots.chat.send` (§5.3.2): the owner's row and its journal row first, in one transaction
   * (idempotent on `clientRequestId`), with the chat activation queued with the message; it starts behind the lane. A
   * message sent while the bot answers the owner's last one (or before that turn starts) joins that turn instead
   * (`chatTurnToJoinInTx`): one conversation, answered together. A message never answers a permission ask the chat waits
   * at: the ask stays open for Allow or Not now, and the message's turn waits behind that turn.
   * Answers once the turn has started or the message joined one; `chatAccept` answers as soon as it is saved.
   */
  async chatSend(input: BotChatSendInput): Promise<{ message: BotChatMessage }> {
    const { message, started } = await this.send(input)
    await started
    return { message }
  }

  /**
   * `bots.chat.send` from a window or another device: `chatSend`, answered as soon as the message and the turn it
   * queues are saved, so the window stops showing "Sending…" at once. Starting the turn (the internet check, the
   * provider) goes on behind the answer; a failure there says why in the chat, as a refused start does. The saved row
   * is the message: a retry with the same `clientRequestId` finds it and sends nothing twice.
   */
  /**
   * `bots.botMessage.send` from another computer: a message from one of the owner's bots there to bot `botId` here
   * (`BotEngine.receiveBotMessage`). Answered once the message is kept.
   */
  async botMessageAccept(input: { botId: string; sender: { node: string; botId: string; name: string; chain: number }; starter: Starter; message: string; messageId: string; since?: string; origin?: 'webhook' | 'bot'; replyChannel?: true }): Promise<{ replayed?: true }> {
    return this.engine.receiveBotMessage({ botId: input.botId, from: input.sender, starter: input.starter, message: input.message, messageId: input.messageId, ...(input.since ? { since: input.since } : {}), ...(input.origin ? { origin: input.origin } : {}), ...(input.replyChannel ? { replyChannel: true as const } : {}) })
  }

  /** `bots.reach.list`: bots of other computers the owner may tag in bot `botId`'s chat here (`BotEngine.reachable`). */
  reachList(botId: string): BotReachView {
    return this.engine.reachable(botId)
  }

  /** `bots.botMessage.outbox` from another computer: what bot `botId` keeps waiting for it (`BotEngine.outboxFor`). */
  async botOutbox(input: { botId: string; node: string; readsStarters: boolean }): Promise<{ items: BotOutboxItem[]; more?: true }> {
    return this.engine.outboxFor(input.botId, input.node, input.readsStarters)
  }

  /** `bots.botMessage.outboxOutcome` from another computer: what became of one it pulled (`BotEngine.outboxOutcome`). */
  async botOutboxOutcome(input: { botId: string; node: string; id: string; state: BotOutboxOutcome; name?: string }): Promise<{ ok: true }> {
    this.engine.outboxOutcome(input)
    return { ok: true }
  }

  /**
   * `bots.botMessage.carry` from another computer: a message it carries to bot `botId` here from a bot of a third
   * computer (`BotEngine.receiveCarried`). Answers what became of it, with why when refused (`BotCarryRefusal`).
   */
  async botCarryAccept(input: { botId: string; node: string; starter: Starter; message: BotCarriedMessage }): ReturnType<BotEngine['receiveCarried']> {
    return this.engine.receiveCarried(input)
  }

  /**
   * `bots.botMessage.news` from another computer: the bot there that bot `botId` here messaged asked the owner or
   * answered (`BotEngine.receiveRelayNews`). Answered once its turn is queued.
   */
  async botNewsAccept(input: { botId: string; from: { node: string; botId: string; name: string }; starter: Starter; messageId: string; newsId: string; news: BotRelayNews }): Promise<{ replayed?: true }> {
    return this.engine.receiveRelayNews(input)
  }

  /**
   * `bots.threadMessage.send` from another computer: a thread's agent there, in a thread that tags bot `botId`, sends it a
   * message (`BotEngine.threadMessage` with `tagged`), named by that computer's node and the thread's id there. Answered once the turn is queued; a retry under the same id is `replayed`.
   */
  async threadMessageAccept(input: { botId: string; thread: { node: string; threadId: string; title: string }; message: string; messageId: string; starter: Starter; webhookRooted?: true }): Promise<{ replayed?: true }> {
    const sent = await this.engine.threadMessage(input.botId, qualifyId(input.thread.node, input.thread.threadId), {
      message: input.message, title: input.thread.title, requestKey: input.messageId, tagged: true, node: input.thread.node, starter: input.starter,
      ...(input.webhookRooted ? { webhookRooted: input.webhookRooted } : {})
    })
    return sent.replayed ? { replayed: true } : {}
  }

  /** Finds the submitted message or its deletion record by request. */

  sentByRequest(botId: string, clientRequestId: string): BotChatMessage | null | undefined {
    const row = this.store.messageByRequest(clientRequestId)
    if (row?.botId === botId) return this.engine.chat.toMessage(row)
    return this.store.deletedSend(clientRequestId) === botId ? null : undefined
  }

  botOfSentMessage(message: string): string | undefined {
    const row = this.store.message(message)
    return row?.clientRequestId ? row.botId : undefined
  }

  /** `bots.chat.prepare`: the owner is about to talk to the bot (`BotEngine.prepareChat`). Writes and sends nothing. */
  chatPrepare(botId: string): void {
    this.engine.definitionOf(botId)
    this.engine.prepareChat(botId)
  }

  async chatAccept(input: BotChatSendInput): Promise<{ message: BotChatMessage }> {
    const { message, started } = await this.send(input)
    void started.catch((error: unknown) => {
      const said = error instanceof Error ? error.message : String(error)
      console.warn('a bot chat turn could not start', { botId: input.botId, error: said })
      this.engine.chatError(input.botId, said, message.activationId)
    })
    return { message }
  }

  /**
   * `bots.questions.answer`: the owner taps one of a question's answers. It is their reply to the question's bubble, the
   * same as writing it (it answers that question, leaves any other open, and starts or continues a chat turn), but
   * the turn it starts is not one the owner's own words started (`answer:`, not `chat:`): the label is the bot's words,
   * so it never lets the bot switch models. A question already answered, or no
   * longer open, is refused before anything is written. A repeat of `clientRequestId` returns the first answer.
   */
  actionMessage(botId: string, actionId: string): BotChatMessage {
    const action = this.engine.actions.get(actionId)
    const message = action?.bot_id === botId ? this.store.message(action.message_id) : undefined
    if (!message) throw new BotEngineError('not_found', 'No held action here.')
    return this.engine.chat.toMessage(message)
  }

  actionCheck(input: { actionId: string; digest: string; answer: 'send' | 'not_now'; botId: string }): void {
    const action = this.engine.actions.get(input.actionId)
    if (action && action.bot_id !== input.botId) throw new BotEngineError('bot_action_gone', "This can't be sent any more.")
    try { this.engine.actions.check(input) } catch (error) {
      if (error instanceof BotActionChanged) throw new BotEngineError(error.code, error.message)
      throw error
    }
  }

  /**
   * `botId` (another device): the action must be there and that bot's, else `not_found`. `forBot` (this computer's app,
   * which names the bot whose chat shows the card): an action of another bot can't be sent from it; one that is gone is
   * refused as it is without a bot.
   */
  async answerAction({ forBot, botId, ...input }: { actionId: string; digest: string; answer: 'send' | 'not_now'; botId?: string; forBot?: string; from?: BotOwnerTurn }): Promise<{ status: string }> {
    const action = this.engine.actions.get(input.actionId)
    if (botId && action?.bot_id !== botId) throw new BotEngineError('not_found', 'No held action here.')
    if (forBot && action && action.bot_id !== forBot) throw new BotEngineError('bot_action_gone', "This can't be sent any more.")
    try { return await this.engine.actions.answer(input) } catch (error) {
      if (error instanceof BotActionChanged) throw new BotEngineError(error.code, error.message)
      throw error
    }
  }

  /**
   * The owner's Skip on a question in the needs-you slot (`BotEngine.skipQuestion`): it closes, and what asked carries on
   * without the answer. No message is written: the question's bubble says "Skipped".
   */
  async skipQuestion(input: { botId: string; questionId: string; from?: BotOwnerTurn }): Promise<{ question?: BotChatMessage }> {
    this.engine.definitionOf(input.botId)
    await this.engine.skipQuestion(input.botId, input.questionId, starterOfOwner(input.from))
    return this.bubbleOf(input.questionId)
  }

  /** The owner's answer to one question, given where it is asked: a tap (`choice`), their own words (`text`), or a card's answers. */
  async answerQuestion(input: { botId: string; questionId: string; choice?: string; text?: string; answers?: readonly BotCardAnswer[]; clientRequestId: string; from?: BotOwnerTurn }): Promise<{ message: BotChatMessage; question?: BotChatMessage }> {
    this.engine.definitionOf(input.botId)
    const existing = this.store.messageByRequest(input.clientRequestId)
    if (existing) {
      if (existing.botId !== input.botId) throw new BotEngineError('client_request_id_conflict', 'This request belongs to another bot.')
      const again = await this.send({ botId: input.botId, text: existing.text, clientRequestId: input.clientRequestId })
      await again.started
      return { message: again.message, ...this.bubbleOf(input.questionId) }
    }
    const question = this.questionToAnswer(input.botId, input.questionId)
    // A card of a thread's questions, answered all at once with one Send (docs/plans/owner-answer-relay.md): one owner
    // message, which answers the card with every answer, each a label or their words exactly as typed.
    const parts = question.lane === 'chat' ? question.spec.relay?.parts : undefined
    if (input.answers !== undefined || parts) {
      if (!parts || input.choice !== undefined || input.text !== undefined) throw new BotEngineError('invalid_params', parts ? 'Answer each of the card\'s questions, then send.' : 'Pick one of the question\'s answers.')
      const card = cardAnswersOf(input.answers, parts)
      if ('problem' in card) throw new BotEngineError('invalid_params', card.problem)
      const { message, started } = await this.send({ botId: input.botId, text: cardAnswerText(card), clientRequestId: input.clientRequestId, replyTo: question.messageId!, ...(input.from ? { from: input.from } : {}) }, { questionId: question.id, card })
      await started
      return { message, ...this.bubbleOf(question.id) }
    }
    const choice = question.spec.choices.find((entry) => entry.label === input.choice)?.label
    const text = choice ?? input.text?.trim()
    if (!text || (choice === undefined && !question.spec.other)) throw new BotEngineError('invalid_params', 'Pick one of the question\'s answers.')
    // A question the bot's work waits on: the answer goes to the work, which goes on with it; no chat turn starts. Once the
    // work ended (it went on with its default), a late answer is an ordinary reply to the chat (below).
    if (question.lane === 'run') {
      const message = this.answerWork({ botId: input.botId, text, clientRequestId: input.clientRequestId, from: input.from }, [], [question], choice)
      if (message && message !== 'chat') return { message, ...this.bubbleOf(question.id) }
      if (!message) {
        const withdrawn = this.store.question(question.id)?.status === 'withdrawn'
        throw new BotEngineError(withdrawn ? 'question_closed' : 'question_answered', withdrawn ? 'This question is no longer open.' : 'This was already answered.')
      }
    }
    const { message, started } = await this.send({ botId: input.botId, text, clientRequestId: input.clientRequestId, replyTo: question.messageId!, ...(input.from ? { from: input.from } : {}) }, { questionId: question.id, ...(choice !== undefined ? { choice } : {}) })
    await started
    return { message, ...this.bubbleOf(question.id) }
  }

  /**
   * How the owner's answer to a work question lands, read in the answering transaction: `answer` (open, or its default
   * not yet carried on with: the answer takes its place), `late` (the work went on with its default and still runs or
   * waits: a note to it), `chat` (it went on with its default and ended: an ordinary reply to the chat), or undefined
   * (answered, answered late already, or withdrawn).
   */
  private workAnswerMode(question: BotQuestionRow): 'answer' | 'late' | 'chat' | undefined {
    if (question.lane !== 'run' || !question.messageId) return undefined
    if (question.status === 'open') return 'answer'
    if (question.status !== 'defaulted' || question.answer?.late) return undefined
    const work = this.store.activation(question.activationId)
    if (!work || ENDED_ACTIVATION_STATUSES.has(work.status)) return 'chat'
    return question.readAt === null ? 'answer' : 'late'
  }

  /**
   * The owner answers what the bot's work waits on (issue #1123): a tap (`choice`), or their own words, on one question
   * or in reply to the message that asked several (`questions`, all of that one work; those still open are answered). It
   * is their answer to that work, not a chat message: their row belongs to the work (its activation,
   * lane run), and no chat turn starts. In one transaction the questions are answered and
   * the work goes on once a run slot is free (`answerWorkInTx`); answering one question wakes only its own work. A tap
   * stays the bot's label, never the owner's own words, and grants nothing. After the work went on with its default, the
   * answer reaches it as a note while it still runs or waits (`lateWorkAnswerInTx`), and `chat` says it ended: the
   * answer is then an ordinary reply to the chat. `undefined` when the question is no longer open (answered on another
   * device, or withdrawn): nothing is written.
   */
  /**
   * `saved`: the message's files, already copied (`copyBotAttachments`); kept for the chat on `'chat'`, else removed on failure.
   * `input.replyTo`: the bubble the owner replied on, already checked to be this bot's message of this question (the
   * question's own bubble or a nudge of it), kept as their message's quote; a tap quotes the question's bubble.
   */
  private answerWork(input: { botId: string; text: string; clientRequestId: string; replyTo?: string; from: BotOwnerTurn | undefined }, saved: SavedBotAttachment[], questions: readonly BotQuestionRow[], choice?: string): BotChatMessage | 'chat' | undefined {
    if (questions.some((question) => this.workAnswerMode(question) === 'chat')) return 'chat'
    const closed = new Error('question no longer open')
    const toChat = new Error('work ended')
    let messageId: string
    try {
      messageId = this.store.db.transaction(() => {
        // Read again: one answered elsewhere meanwhile is left as it is.
        const now = questions.flatMap(({ id }) => this.store.question(id) ?? [])
        const open = now.filter((question) => this.workAnswerMode(question) === 'answer')
        const current = open[0] ?? now.find((question) => this.workAnswerMode(question) === 'late')
        if (!current && now.some((question) => this.workAnswerMode(question) === 'chat')) throw toChat
        if (!current?.messageId) throw closed
        const posted = this.engine.chat.post({
          botId: input.botId,
          author: 'owner',
          kind: 'text',
          text: input.text,
          ...(saved.length ? { attachments: saved } : {}),
          clientRequestId: input.clientRequestId,
          activationId: current.activationId,
          lane: 'run',
          replyTo: input.replyTo ?? current.messageId,
          questionId: current.id
        })
        const answered = open.length
          ? this.engine.answerWorkInTx(open.map(({ id }) => id), choice !== undefined ? { choice, by: 'owner', tapped: true } : { text: input.text, by: 'owner' }, posted.id, starterOfOwner(input.from))
          : this.engine.lateWorkAnswerInTx(current.id, choice !== undefined ? { choice, tapped: true } : { text: input.text }, posted.id, starterOfOwner(input.from))
        if (!answered) throw closed
        // The owner wrote: the chat turn running now stops its calls known to only read, as for any of their messages.
        this.engine.ownerWroteInTx(input.botId, undefined)
        return posted.id
      })
    } catch (error) {
      if (error === toChat) return 'chat'
      removeBotAttachments(saved)
      if (error === closed) return undefined
      if (error instanceof BotEngineError) throw error
      const code = (error as { code?: unknown } | null)?.code
      if (code !== 'bot_journal_failed' && code !== 'storage_full') throw error
      this.engine.journalFailedFor(input.botId)
      throw new BotEngineError('bot_journal_failed', 'I can\'t save my work. Free some disk space.')
    }
    // They share their bubble and their work.
    this.engine.afterWorkAnswer(questions[0]!.id)
    return this.engine.chat.toMessage(this.store.message(messageId)!)
  }

  /**
   * The checks `answerQuestion` makes before it writes anything, without answering: for a caller that must refuse plainly
   * first (another device). Throws `question_not_found`, `question_answered` or `question_closed`.
   */
  questionCheck(botId: string, questionId: string): void {
    this.engine.definitionOf(botId)
    this.questionToAnswer(botId, questionId)
  }

  /**
   * A question of this bot whose bubble is shown and that a tap may answer: open, or one the bot went ahead on with its
   * default and the owner hasn't answered late yet. One an older build closed when the owner wrote something else
   * (`moved_on`) stays closed.
   */
  private questionToAnswer(botId: string, questionId: string): BotQuestionRow {
    const question = this.store.question(questionId)
    if (!question || question.botId !== botId || !question.messageId) throw new BotEngineError('question_not_found', 'This bot has no such question.')
    if (question.status === 'answered' || (question.status === 'defaulted' && question.answer?.late)) throw new BotEngineError('question_answered', 'This was already answered.')
    if (question.status === 'withdrawn' || question.status === 'moved_on') throw new BotEngineError('question_closed', 'This question is no longer open.')
    return question
  }

  /**
   * The questions a reply on bot message `row` answers in words: the one it carries (its bubble, or a nudge of it), and
   * of a message that asked several (`PostInput.questionIds`), every one still open, all with that one reply.
   */
  private repliedQuestions(row: BotMessageRow): BotQuestionRow[] {
    const first = row.questionId ? this.store.question(row.questionId) : undefined
    if (!first) return []
    const open = this.askedIn(first).filter((question) => first.messageId === row.id && question.status === 'open')
    return open.length ? open : [first]
  }

  /** The questions asked in the same message as `question`, itself among them, in the order their numbers have there. */
  private askedIn(question: BotQuestionRow): BotQuestionRow[] {
    return this.store.activationQuestions(question.activationId).filter((other) => other.messageId === question.messageId)
  }

  /** The question's bubble as it is now. */
  private bubbleOf(questionId: string): { question?: BotChatMessage } {
    const id = this.store.question(questionId)?.messageId
    const row = id ? this.store.message(id) : undefined
    return row ? { question: this.engine.chat.toMessage(row) } : {}
  }

  /**
   * The owner's message, written or tapped: its row and journal row first, in one transaction with what it does
   * to the bot's questions (it answers the one it was given on, `one`: a tap, a card's answers, or neither, its own words;
   * else every one its reply's message still asks; and leaves every other open)
   * and with the chat turn it queues or joins; then the queued turn starts. `message` is the saved row; `started` settles
   * once the turn has started (or the message joined one). What `started` does synchronously (the queued turn taking the
   * lane) runs before this returns, so messages keep their order however the caller waits.
   */
  private async send(input: BotChatSendInput, one?: { questionId: string; choice?: string; card?: BotCardPartAnswer[] }): Promise<{ message: BotChatMessage; started: Promise<void> }> {
    const tap = one?.choice !== undefined || one?.card !== undefined
    // A bot being moved was snapshotted already: a message written here now would be lost when its copy is retired.
    if (this.engine.transfer.isTransferring(input.botId)) {
      throw new BotEngineError('transfer_in_progress', 'This bot is moving to another computer. Send this once the move finishes.')
    }
    // A bot that isn't there is refused before anything is written.
    this.engine.definitionOf(input.botId)
    const text = input.text.trim()
    if (!text && !input.attachments?.length) throw new BotEngineError('invalid_params', 'The message is empty.')
    const existing = this.store.messageByRequest(input.clientRequestId)
    if (existing) {
      if (existing.botId !== input.botId) throw new BotEngineError('client_request_id_conflict', 'This request belongs to another bot.')
      return { message: this.engine.chat.toMessage(existing), started: Promise.resolve() }
    }
    // A reply on the bubble of a question the bot's work waits on (or on a nudge of it) is the owner's answer to that work,
    // in their words; after the work went on with its default, their late answer to it while it still runs. Once that
    // question is no longer open (answered elsewhere), or its work ended, the reply is an ordinary message to the chat.
    // Words said in voice chat answer nothing (`mayAnswerCard`).
    const onWork = !one && input.replyTo && mayAnswerCard(input) ? this.store.message(input.replyTo) : undefined
    const workQuestions = (onWork?.botId === input.botId && onWork.author === 'bot' ? this.repliedQuestions(onWork) : [])
      .filter((question) => ['answer', 'late'].includes(this.workAnswerMode(question) ?? ''))
    // The files are copied into the bot's files folder first: the bot reads its copies, so its grant needs nothing more.
    const copyFiles = async (): Promise<SavedBotAttachment[]> =>
      input.attachments?.length ? copyBotAttachments(this.engine.filesFolder(input.botId), input.attachments, this.options.now()) : []
    let workSaved: SavedBotAttachment[] | undefined
    if (workQuestions.length) {
      workSaved = await copyFiles()
      const answered = this.answerWork({ botId: input.botId, text, clientRequestId: input.clientRequestId, replyTo: onWork!.id, from: input.from }, workSaved, workQuestions)
      if (answered && answered !== 'chat') return { message: answered, started: Promise.resolve() }
      // Not taken by the work: an answer no longer open removed its copies, one to the chat keeps them.
      if (answered !== 'chat') workSaved = undefined
    }
    // The turn this message starts, unless it joins one: its row and journal row say so (the chat pack then leaves it
    // out, as it is the request). Neither a message nor a tap answers a permission ask the chat waits at: the ask stays
    // open for the owner's Allow or Not now, and this turn waits its turn behind the one at the wall.
    const ownTurn = newActivationId()
    const saved = workSaved ?? (await copyFiles())
    // A reply names a message of this bot's chat; any other id is dropped, never shown or sent, and so is that of words
    // Retry took away meanwhile.
    const quoted = input.replyTo ? this.store.message(input.replyTo) : undefined
    const replyTo = quoted && quoted.botId === input.botId && !isEmptied(quoted) ? quoted : undefined
    const quotes = this.quotesHere(input.botId, input.quotes ?? [])
    // A tap is the owner's reply too, but not their own words: its turn can't act on their threads or models.
    const key = `${tap ? 'answer' : 'chat'}:${input.clientRequestId}`
    // The owner wrote this: the turn it starts or continues may start, message and stop their threads. A device that takes offered messages says so; a turn it starts may offer it one (`bot_offer`), carrying back the
    // run token of a message from the window that holds that chat's grant.
    const owner = input.from
    const starter = starterOfOwner(owner)
    const spoken = input.spoken ? { spoken: true as const } : {}
    let messageId: string
    let prompt = ''
    let refused: BotEngineError | undefined
    let touched: BotQuestionRow[] = []
    // The chat turn this message joins, when the owner writes while the bot answers them (or before that turn starts).
    let joined: string | undefined
    // The same request saved meanwhile: two sends of it (a device sending again before the first was answered) both
    // passed the check above while this one copied its files. It is answered with that row, and does nothing again.
    let repeat: BotMessageRow | undefined
    let held = false
    try {
      messageId = this.store.db.transaction(() => {
        repeat = this.store.messageByRequest(input.clientRequestId)
        if (repeat) return repeat.id
        // Said while a question is open, or behind words that wait for one: kept now, and read once it is gone.
        const waits = mayAnswerCard(input) ? [] : this.store.spokenWaits(input.botId)
        if (!mayAnswerCard(input) && (waits.length > 0 || this.spokenHeldBack(input.botId))) {
          held = true
          const behind = waits.find((wait) => wait.node === owner?.node)
          const wait = behind ?? { activationId: ownTurn, key, ...(owner ? { node: owner.node } : {}), messages: [] }
          const posted = this.engine.chat.post({
            botId: input.botId, author: 'owner', kind: 'text', text, ...(saved.length ? { attachments: saved } : {}),
            clientRequestId: input.clientRequestId, activationId: wait.activationId, lane: 'chat', ...spoken, quotes, ...(replyTo ? { replyTo: replyTo.id } : {})
          })
          this.store.holdSpoken(input.botId, { ...wait, messages: [...wait.messages, posted.id] })
          return posted.id
        }
        // What a usage limit left unanswered is tried again with it: the turn that does waits to start, so this message
        // joins it, and one answer covers them all.
        this.engine.answerAfterLimitInTx(input.botId)
        // Read in the transaction, so the turn is still running (or waiting) when the message joins it: one that ended
        // meanwhile is not joined, and the message starts a turn of its own.
        joined = tap ? undefined : this.engine.chatTurnToJoinInTx(input.botId, starter)
        const activationId = joined ?? ownTurn
        // What this message answers: the one question it was given on, or each its reply's message still asks (its bubble,
        // or a nudge of one), when a tap could still answer it. Read in the transaction, so a tap on another device is
        // never answered twice.
        const asked = one ? [this.store.question(one.questionId)!] : replyTo?.author === 'bot' && mayAnswerCard(input) ? this.repliedQuestions(replyTo) : []
        // A card of a thread's questions is answered only by its answers sent together, never by a reply in words or a
        // single tap; nor are those answers anything else's.
        const card = one?.card
        const answering = asked.filter((question) => question.lane === 'chat' && question.status === 'open' && Boolean(question.spec.relay?.parts) === Boolean(card))
        // A question the bot already went ahead on with its default (a chat's, or one whose work ended): the owner's late
        // answer, kept with the default, and the bot hears that it had gone ahead.
        const late = answering.length || card ? undefined : asked.find((question) => question.status === 'defaulted' && !question.answer?.late && (question.lane === 'chat' || this.workAnswerMode(question) === 'chat'))
        const closed = asked[0]?.status === 'withdrawn' || asked[0]?.status === 'moved_on'
        if (one && !answering.length && !late) throw new BotEngineError(closed ? 'question_closed' : 'question_answered', closed ? 'This question is no longer open.' : 'This was already answered.')
        const answers = late ? [late] : answering
        const posted = this.engine.chat.post({
          botId: input.botId,
          author: 'owner',
          kind: 'text',
          text,
          ...(saved.length ? { attachments: saved } : {}),
          clientRequestId: input.clientRequestId,
          activationId,
          lane: 'chat',
          ...spoken,
          quotes,
          ...(replyTo ? { replyTo: replyTo.id } : {}),
          ...(answers[0] ? { questionId: answers[0].id } : {})
        })
        const choice = one?.choice
        for (const { id } of answering) this.store.answerQuestion(id, card ? { by: 'owner', card } : choice !== undefined ? { choice, by: 'owner', tapped: true } : { text, by: 'owner' }, posted.id)
        if (late) this.store.lateAnswer(late.id, choice !== undefined ? { choice, tapped: true } satisfies BotQuestionLateAnswer : { text }, posted.id)
        // Every other question stays open, with its buttons and its default: this message says nothing of it. The bot reads
        // which are open in its situation (`BotEngine.openQuestionLines`), and settles one these words answer after all.
        touched = answers
        const body = messageInput({ botId: input.botId, text, attachments: saved, replyTo: replyTo?.id ?? null, quotes }, (id) => this.store.message(id),
          answers.map(({ id }) => this.store.question(id)!).map((question) => ({ number: this.askedIn(question).findIndex(({ id }) => id === question.id) + 1, question })), (id) => this.store.messageRef(input.botId, id))
        // The late answer's line quotes the question and the default: kept with the question, so forgetting the bubble
        // finds it in the turn this message starts or continues.
        if (late) this.store.recordQuestionCopy(late.id, activationId, lateLineOf(this.store.question(late.id) ?? late))
        prompt = body
        // A message that joins a turn is read by it as it answers, or with its request: it starts no turn of its own.
        // Whatever it does, the chat turn running now stops its calls known to only read (`ChatQuickCalls.steered`).
        this.engine.ownerWroteInTx(input.botId, joined)
        // A turn under a chat's grant keeps its run token only while every message in it carries one; the message that
        // takes it off says so, since the turn was told its first message came with the chat allowed.
        if (joined && this.store.narrowOwnerRun(joined, owner?.run)) prompt = `${prompt}\n\n${OFFER_ALLOWED_DROPPED_LINE}`
        // A voice chat's message that joins a turn asks for a reply read aloud: the turn's steer or start says so, never its text.
        if (joined) this.engine.joinChatTurnInTx(input.botId, joined, posted.id, prompt, input.spoken)
        else refused = this.engine.queueChatInTx(input.botId, key, prompt, ownTurn, owner, { starter, spoken: input.spoken })
        return posted.id
      })
    } catch (error) {
      removeBotAttachments(saved)
      if (error instanceof BotEngineError) throw error
      // The message and its journal row are written together or not at all: the bot never runs unrecorded.
      const code = (error as { code?: unknown } | null)?.code
      if (code !== 'bot_journal_failed' && code !== 'storage_full') throw error
      this.engine.journalFailedFor(input.botId)
      throw new BotEngineError('bot_journal_failed', 'I can\'t save my work. Free some disk space.')
    }
    if (repeat) {
      removeBotAttachments(saved)
      if (repeat.botId !== input.botId) throw new BotEngineError('client_request_id_conflict', 'This request belongs to another bot.')
      return { message: this.engine.chat.toMessage(repeat), started: Promise.resolve() }
    }
    // A tag of a bot this computer can't list waits for the owner's other computers (`BotEngine.queueOwnerTags`).
    if (!tap) this.engine.queueOwnerTags(input.botId, messageId, text, starter)
    // The bubble of what it answered shows it, in every window.
    for (const id of new Set(touched.flatMap((question) => this.store.messagesForQuestion(question.id)).filter((row) => row.author === 'bot').map((row) => row.id))) this.engine.chat.republish(id)
    const message = this.engine.chat.toMessage(this.store.message(messageId)!)
    if (held) {
      this.releaseSpokenSoon(input.botId)
      return { message, started: Promise.resolve() }
    }
    // A turn that runs now takes it as it answers: nothing else starts.
    if (joined && this.store.activation(joined)?.status !== 'queued') return { message, started: Promise.resolve() }
    return { message, started: this.startAfterSend(input.botId, joined ?? ownTurn, refused) }
  }

  /**
   * The quotes selected in this bot's chat, as they are kept and told to it. The words around one are left out when its
   * message holds a password its memory keeps, of any length, or what looks like a key: a match by chance costs only those
   * words, and the place still says which quote is meant. A quote of a message forgotten since it was selected goes as its
   * words alone.
   */
  private quotesHere(botId: string, quotes: readonly SentQuoteSource[]): SentQuoteSource[] {
    const hide = this.options.memory?.hiding(botId, { short: true }) ?? ((text: string) => text)
    return quotes.flatMap((source) => {
      const row = this.store.message(source.messageId)
      if (row?.botId !== botId || (this.options.memory && this.store.messageForgotten(botId, source.messageId))) return []
      const { before, after, ...place } = source
      if (this.options.memory && this.store.quoteContextForgotten(botId, source.messageId)) return [place]
      // Rendered Markdown can spell a forgotten password differently from the raw text scanned at Forget.
      // Keep the location, but never copy draft context we cannot verify against the current source.
      if (!row.text.includes(before ?? '') || !row.text.includes(after ?? '')) return [place]
      return [[row.text, before ?? '', after ?? ''].every((text) => maskMemoryCredentials(hide(text)) === text) ? source : place]
    })
  }

  /** After `send` saved the message: the turn queued with it starts when the chat lane is free. */
  private async startAfterSend(botId: string, activationId: string, refused: BotEngineError | undefined): Promise<void> {
    try {
      if (refused) throw refused
      await this.engine.startQueuedChat(botId, activationId)
    } catch (error) {
      // The message is kept; the chat says why nothing answered it.
      if (!(error instanceof BotEngineError)) throw error
      this.engine.chatError(botId, error.code, activationId)
    }
  }

  /**
   * Messages from another device whose chat turn has not started, from a device that can no longer reach the bot
   * (`lost`, read now): none is delivered. Its turn is cancelled and the chat says so in one line. A turn already running
   * carries on without the ones that joined it unread, and so does the bot's work, unless the device lost
   * Full (`revokeDevice`).
   */
  async withdrawQueued(lost: (botId: string, node: string) => boolean): Promise<number> {
    const cancellations: Promise<boolean>[] = []
    let dropped = 0
    for (const { botId, spoken, turns, joined, limited } of this.waitingWhere(lost)) {
      // First: the end of the turn they joined would start one for them (`BotEngine.requeueChatNotes`).
      this.store.applyWorkNotes(joined)
      dropped += joined.length
      for (const { activationId } of spoken) this.store.dropSpokenWaits(botId, activationId)
      // Said and kept for later, or stopped by a usage limit that still holds: the line keeps it from being answered.
      for (const activationId of [...spoken.map((wait) => wait.activationId), ...limited]) {
        this.engine.chat.post({ botId, author: 'bot', kind: 'notice', text: NOT_DELIVERED_TEXT, activationId, lane: 'chat', id: notDeliveredId(activationId) })
        dropped++
      }
      for (const row of turns) {
        // stop cancels synchronously before it yields. Cancel every affected row before the first stop pumps the lane.
        cancellations.push(this.engine.stop(row.id, row.trigger.starter).then(() => {
          if (this.store.activation(row.id)?.status !== 'cancelled') return false
          this.engine.chat.post({ botId, author: 'bot', kind: 'notice', text: NOT_DELIVERED_TEXT, activationId: row.id, lane: 'chat', id: notDeliveredId(row.id) })
          return true
        }))
      }
    }
    return dropped + (await Promise.all(cancellations)).filter(Boolean).length
  }

  /** How many messages from the devices `nodes` wait for their turn: what `withdrawQueued` drops once they lose the bots. */
  waitingFrom(nodes: readonly string[]): number {
    return this.waitingWhere((_botId, node) => nodes.includes(node)).reduce((count, { spoken, turns, joined, limited }) => count + spoken.length + turns.length + joined.length + limited.length, 0)
  }

  private waitingWhere(lost: (botId: string, node: string) => boolean) {
    return this.engine.botIds().map((botId) => {
      const theirs = this.store.laneActivations(botId, 'chat', ['queued', 'running', 'waiting_grant', 'paused', 'blocked']).filter((row) => {
        if (row.trigger.kind !== 'manual') return false
        return (row.trigger.fromThread || memoryLaneOf(row) === 'chat') && devicesOf(row.trigger.starter).some((node) => lost(botId, node))
      })
      return {
        botId,
        spoken: this.store.spokenWaits(botId).filter(({ node }) => node !== undefined && lost(botId, node)),
        turns: theirs.filter((row) => row.status === 'queued'),
        /** Turns of theirs a usage limit stopped, which are answered once it ends. */
        limited: this.engine.turnsAtLimit(botId).filter((row) => devicesOf(row.trigger.starter).some((node) => lost(botId, node))).map((row) => row.id),
        /** The notes of the messages that joined a turn of theirs and that it hasn't read. */
        joined: theirs.flatMap((row) => this.store.pendingWorkNotes(row.id).map((note) => note.id))
      }
    })
  }

  /** `bots.chat.stop`: the chat lane's activation stops; with `activationId`, the turn the chat shows (`BotEngine.stopChat`). */
  async chatStop(botId: string, activationId: string | undefined, by: Starter): Promise<Record<string, never>> {
    await this.engine.stopChat(botId, activationId, by)
    return {}
  }

  /** `bots.chat.retry`: the bot answers the owner's last messages again, which got no answer (`BotEngine.retryChat`). `from`: the device that asked. */
  async chatRetry(botId: string, from?: BotOwnerTurn): Promise<Record<string, never>> {
    await this.engine.retryChat(botId, from)
    return {}
  }

  /** `bots.chat.clear` (`/clear`): the chat's messages are deleted; memory and the journal stay. */
  async chatClear(botId: string, by: Starter): Promise<Record<string, never>> {
    // What still waits goes with the chat: closing its question must not start it.
    this.store.dropSpokenWaits(botId)
    await this.engine.clearChat(botId, by)
    return {}
  }

  /**
   * `bots.memory.wipe` (`/forget`): every memory entry is forgotten, or with `keep: 'saved'` the chat, its history and
   * the run notes go and the owner's entries and the bot's notes stay.
   */
  async memoryWipe(botId: string, keep: 'saved' | undefined, by: Starter): Promise<{ forgotten: number }> {
    this.memoryFor(botId)
    if (keep === 'saved') this.store.dropSpokenWaits(botId)
    return { forgotten: await this.engine.wipeMemory(botId, keep, by) }
  }

  /** `bots.reset` (`/reset`): a fresh start; the bot's name, look, permissions and models stay. */
  async reset(botId: string, by: Starter): Promise<{ bot: BotSummary }> {
    this.memoryFor(botId)
    this.store.dropSpokenWaits(botId)
    await this.engine.resetBot(botId, by)
    return { bot: this.summaryOf(botId) }
  }

  /** `bots.work.stop`: one piece of work (or a scheduled run) of the bot stops; the chat goes on. */
  async workStop(botId: string, workId: string, by: Starter): Promise<{ stopped: boolean }> {
    this.engine.definitionOf(botId)
    const result = await this.engine.stopWork(botId, workId, by)
    if (result === 'not_found') throw new BotEngineError('work_not_found', 'This bot has no such work.')
    return { stopped: result === 'stopped' }
  }

  resumeBrowserAsk(botId: string, workId: string, askId: string): { resumed: true } {
    this.engine.definitionOf(botId)
    return this.engine.resumeBrowserAsk(botId, workId, askId)
  }

  reminderSnooze(botId: string, messageId: string, choice: import('../../../shared/bots/personal/chat').BotSnoozeChoice, starter: Starter): BotChatMessage {
    this.engine.snoozeReminder(botId, messageId, choice, starter)
    return this.engine.chat.toMessage(this.store.message(messageId)!)
  }

  /**
   * `bots.reminders.cancel`: a waiting reminder is cancelled through the bot's own cancel path, so it is never said or
   * started. One said meanwhile is left as it is; one this bot never had is an error.
   */
  reminderCancel(botId: string, reminderId: string): BotDetail {
    this.engine.definitionOf(botId)
    if (this.store.reminder(reminderId)?.botId !== botId) throw new BotEngineError('reminder_not_found', 'This bot has no such reminder.')
    this.engine.cancelReminderForOwner(botId, reminderId)
    return this.detailOf(botId)
  }

  /**
   * `bots.reminders.restore`: Undo on a reminder's row. A reminder the owner cancelled a moment ago waits again
   * (`BotEngine.restoreReminder`); one that can't come back (too late, said, or not a row's kind) is an error.
   */
  reminderRestore(botId: string, reminderId: string): BotDetail {
    this.engine.definitionOf(botId)
    if (this.store.reminder(reminderId)?.botId !== botId) throw new BotEngineError('reminder_not_found', 'This bot has no such reminder.')
    if (!this.engine.restoreReminder(botId, reminderId)) throw new BotEngineError('reminder_not_restored', 'This reminder can no longer be brought back.')
    return this.detailOf(botId)
  }

  /**
   * `bots.chat.react`: the owner's reaction on one of the bot's messages. One per message: a new emoji replaces it,
   * `null` removes it. It never starts a turn: the bot's next chat turn is told (its situation). The row is published
   * again, so every window shows it.
   */
  react(botId: string, messageId: string, emoji: string | null): { message: BotChatMessage } {
    this.engine.definitionOf(botId)
    const row = this.store.message(messageId)
    if (row?.botId !== botId) throw new BotEngineError('message_not_found', 'This bot has no such message.')
    if (row.author !== 'bot') throw new BotEngineError('not_reactable', "Only the bot's messages take a reaction.")
    this.store.setOwnerReaction(messageId, emoji, new Date(this.options.now()).toISOString())
    return { message: this.engine.chat.republish(messageId)! }
  }

  /** Puts settings back as a bot found them (`putSettingsBack`), set once the profile has opened its settings. */
  private putSettingsBack?: (undo: BotSettingsUndo) => string[]

  setSettingsUndo(putBack: (undo: BotSettingsUndo) => string[]): void {
    this.putSettingsBack = putBack
  }

  /** `bots.settings.undo`: the owner's Undo on Mousse's line about settings the bot changed. Once: a second one changes nothing. */
  undoSettings(botId: string, messageId: string): { message: BotChatMessage } {
    this.engine.definitionOf(botId)
    const row = this.store.message(messageId)
    const card = row?.botId === botId ? row.cards?.find((each) => each.type === 'settings') : undefined
    if (!card) throw new BotEngineError('message_not_found', 'This bot has no such message.')
    if (card.kept) {
      if (!this.putSettingsBack) throw new BotEngineError('settings_unavailable', 'Settings are not available here.')
      const left = this.putSettingsBack(card.kept)
      this.store.setMessageCards(messageId, [{ ...withoutSettingsUndo(card), undone: true, ...(left.length ? { left } : {}) }])
    }
    return { message: this.engine.chat.republish(messageId)! }
  }

  /** `bots.chat.typing`: the owner is typing to the bot; its messages wait (`BotEngine.ownerTyping`). */
  typing(botId: string): Record<string, never> {
    this.engine.ownerTyping(botId)
    return {}
  }

  /** `bots.chat.bringUp`: something that waits comes into the chat (`BotEngine.bringUp`). */
  bringUp(botId: string, messageId?: string): { message?: BotChatMessage } {
    const row = this.engine.bringUp(botId, messageId)
    return row ? { message: this.engine.chat.toMessage(row) } : {}
  }

  /** `bots.chat.heard`: what the owner did not hear of the bot's replies in voice chat; it is told with its next turn. */
  noteHeard(botId: string, parts: HeardPart[]): Record<string, never> {
    this.engine.ownerHeard(botId, parts)
    return {}
  }

  /** `bots.chat.voiceAnswer`: what a device answers the bot's voice tools; only the one that was asked is taken. */
  voiceAnswer(botId: string, askId: string, values: VoiceValues, from?: string): { taken: boolean } {
    return { taken: this.engine.ownerVoiceAnswer(botId, askId, values, from) }
  }

  /** `bots.chat.markRead`: the owner has read up to `seq`. */
  markRead(botId: string, seq: number): Record<string, never> {
    this.engine.markRead(botId, seq)
    return {}
  }

  /** `bots.chainHold.answer`: the owner's Continue or Stop on what the bot holds past the limit between bots. */
  answerChainHold(botId: string, holdId: string, answer: 'continue' | 'stop'): Promise<{ sent: number; stopped: number; failed: number }> {
    return this.engine.answerChainHold(botId, holdId, answer)
  }

  /** The checks `answerChainHold` makes before it changes anything: a batch already answered is `hold_settled`. */
  chainHoldCheck(botId: string, holdId: string): void {
    this.engine.chainHoldCheck(botId, holdId)
  }

  /**
   * What each memory export ask's export wrote, by ask (`bot:ask`): the folder it went to and its files. A retry into the
   * same folder gets them, and nothing is written again; one into another folder is told the ask was answered.
   */
  private readonly exported = new Map<string, { dir: string; files: string[] }>()

  /** `bots.asks.answer` (§5.4). */
  async answer(botId: string, askId: string, answer: BotAskAnswer): Promise<{ message: BotChatMessage }> {
    this.engine.definitionOf(botId)
    const message = await this.engine.answerAsk(botId, askId, answer)
    if (!message) throw new BotEngineError('ask_not_found', 'No such ask.')
    return { message }
  }

  /**
   * The checks `answer` makes before it changes anything, without answering: for a caller that must refuse plainly
   * (a phone), and the ask's kind (`export_memory` needs a folder picker on this computer).
   */
  askKind(botId: string, askId: string): 'permission' | 'export_memory' | 'let_alone' {
    this.engine.definitionOf(botId)
    const escalation = this.store.escalation(askId)
    if (!escalation || escalation.botId !== botId) throw new BotEngineError('ask_not_found', 'No such ask.')
    if (escalation.status !== 'open') throw new BotEngineError('ask_answered', 'This was already answered.')
    if (this.engine.askClaimed(askId)) throw new BotEngineError('ask_busy', 'This is being answered on another device.')
    if (escalation.mode === 'wall' && this.store.activation(escalation.activationId)?.status === 'running')
      throw new BotEngineError('ask_not_ready', 'Wait until the bot finishes its message.')
    if (isSpecialAsk(escalation.permission) && escalation.permission.ask !== 'read_password' && escalation.permission.ask !== 'change_settings') return escalation.permission.ask
    return 'permission'
  }

  /** Checked read of one saved raster image attachment, downscaling large captures to fit the inline/tool budget. */
  private async readChatAttachmentImage(
    botId: string,
    messageId: string,
    index: number,
    path: string,
    inline?: { acceptsMime: (mimeType: string) => boolean; signal: AbortSignal }
  ): Promise<ChatImageAttachment | undefined> {
    if (inline?.signal.aborted) return undefined
    try {
      const file = this.attachmentFile(botId, messageId, index)
      const savedPath = join(file.folder, relative(this.engine.filesFolder(botId), path))
      if (file.path !== savedPath) return undefined
      const opened = await openInside(file.folder, savedPath)
      if (!opened) return undefined
      try {
        if (opened.size > (inline ? MAX_INLINE_SOURCE_BYTES : MAX_BOT_CHAT_ATTACHMENT_BYTES)) return undefined
        const head = await readOpened(opened.handle, Math.min(opened.size, 12))
        const mimeType = head && sniffImage(head)
        if (!mimeType) return undefined
        if (inline && (inline.signal.aborted || !inline.acceptsMime(mimeType))) return undefined
        const bytes = await readOpened(opened.handle, opened.size)
        if (!bytes || inline?.signal.aborted) return undefined
        // Keep large captures within the image budget of a single inline turn or tool reply.
        const maxBytes = 4 * 1024 * 1024
        if (bytes.length <= maxBytes) return { name: file.name, mimeType, data: bytes.toString('base64') }
        if (inline && !inline.acceptsMime('image/webp')) return undefined
        const smaller = await thumbnail(bytes, 2400)
        if (smaller && !inline?.signal.aborted && smaller.data.length <= maxBytes) {
          return { name: file.name, mimeType: 'image/webp', data: smaller.data.toString('base64') }
        }
      } finally {
        await opened.handle.close()
      }
    } catch {
      // The bot's own files may change while the model is deciding what to open.
      return undefined
    }
    return undefined
  }

  /**
   * Loads small owner-attached raster images referenced in `prompt` for direct inline delivery on a chat turn.
   * Batches larger than `MAX_INLINE_BOT_CHAT_IMAGES` stay path-only so the bot only inspects what it needs (or hands
   * paths straight to delegated work) without spending vision tokens up front.
   */
  async inlineChatAttachments(
    botId: string,
    activationId: string,
    requestId: string,
    prompt: string,
    acceptsMime: (mimeType: string) => boolean,
    signal: AbortSignal
  ): Promise<{ prompt: string; images: ChatImageAttachment[] } | undefined> {
    const hintAt = prompt.indexOf(BOT_CHAT_IMAGE_HINT)
    if (signal.aborted || hintAt === -1 || hintAt !== prompt.lastIndexOf(BOT_CHAT_IMAGE_HINT)) return undefined
    const message = this.store.messageByRequest(requestId)
    if (!message || message.botId !== botId || message.activationId !== activationId || message.author !== 'owner') return undefined
    const candidates: Array<{ index: number; path: string }> = []
    const attachments = message.attachments ?? []
    for (const [index, file] of attachments.entries()) {
      if (file.applet || !isImageFile(file.name)) continue
      const entry = `- ${file.name}: ${file.path}`
      if (!prompt.includes(`\n${entry}\n`) && !prompt.endsWith(`\n${entry}`)) continue
      candidates.push({ index, path: file.path })
      if (candidates.length > MAX_INLINE_BOT_CHAT_IMAGES) return undefined
    }
    const images: ChatImageAttachment[] = []
    for (const candidate of candidates) {
      const loaded = await this.readChatAttachmentImage(botId, message.id, candidate.index, candidate.path, { acceptsMime, signal })
      if (signal.aborted) return undefined
      if (!loaded || !providerTakesImage(loaded)) continue
      images.push(loaded)
    }
    if (!images.length) return undefined
    return {
      prompt: rewriteBotChatImagePrompt(prompt, candidates.length, images.map((image) => image.name)),
      images
    }
  }

  /** Reads a saved owner attachment of this activation, using the same checked open as attachment downloads. */
  async viewChatAttachment(botId: string, activationId: string, path: string): Promise<{ name: string; mimeType: string; data: string } | undefined> {
    const rows = this.store.all("SELECT id FROM bot_messages WHERE bot_id = ? AND activation_id = ? AND author = 'owner' AND attachments_json IS NOT NULL ORDER BY rowid ASC", botId, activationId)
    for (const row of rows) {
      const messageId = row.id as string
      const index = this.store.message(messageId)?.attachments?.findIndex((file) => file.path === path && !file.applet) ?? -1
      if (index < 0) continue
      return await this.readChatAttachmentImage(botId, messageId, index, path)
    }
    return undefined
  }

  /**
   * One file a chat message carries, for a device that can't open this computer's files (a phone): only the copy in
   * the bot's own files folder, where every attachment is kept, never a path anywhere else. `path` and `folder` are real
   * paths (links read as the system reads them, Windows junctions too); the reader opens the file only as the one
   * checked here (`openInside`).
   */
  attachmentFile(botId: string, messageId: string, index: number): { name: string; path: string; folder: string } {
    this.engine.definitionOf(botId)
    const folder = this.engine.filesFolder(botId)
    const row = this.store.message(messageId)
    if (!row || row.botId !== botId) throw new BotEngineError('message_not_found', 'No such message.')
    const file = row.attachments?.[index]
    if (!file) throw new BotEngineError('attachment_not_found', 'No such file.')
    let real: string
    let root: string
    try {
      real = realpathSync.native(file.path)
      root = realpathSync.native(folder)
    } catch {
      throw new BotEngineError('attachment_not_found', `${file.name} is no longer on the computer.`)
    }
    if (!real.startsWith(root + sep)) throw new BotEngineError('attachment_not_found', `${file.name} is not in the bot's files.`)
    return { name: file.name, path: real, folder: root }
  }

  /**
   * The thread an applet of the bot's chat was published in, for a device that opens it (`bots.applets.*`): the applet
   * must be one `messageId`, a message of `botId`, shows, at exactly that revision. Another bot's message, an applet the
   * message doesn't show, or a revision it doesn't show, is refused as not there.
   */
  appletThread(botId: string, messageId: string, appletId: string, revisionId: string): string {
    this.engine.definitionOf(botId)
    const row = this.store.message(messageId)
    if (!row || row.botId !== botId) throw new BotEngineError('message_not_found', 'No such message.')
    const applet = (row.attachments ?? []).find((file) => file.applet?.reference.appletId === appletId && file.applet.reference.revisionId === revisionId)?.applet
    if (!applet?.threadId) throw new BotEngineError('applet_not_found', 'This applet is no longer in the chat.')
    return applet.threadId
  }

  /**
   * `bots.chat.webPicture`: a piece of a picture from the web that a message of the bot shows (`![…](https://…)`, a
   * card, or an applet), fetched and kept by this computer's service, for this computer's window and the owner's
   * other devices alike. Only an address the named message of this bot shows as a picture is ever fetched: in the words
   * of one of its own replies or reports, or in a card or an applet it made, never the owner's words, nor another bot's
   * message posted here (its text comes from that bot's computer). A window or
   * another device names a picture of the chat, never an address of its own. The message is looked up again once the
   * piece is read, so a chat cleared meanwhile hands nothing over.
   */
  async webPicture(botId: string, messageId: string, src: string, offset: number, length: number, width?: number): Promise<BotWebPicturePiece> {
    const shownBy = () => {
      this.engine.definitionOf(botId)
      const row = this.store.message(messageId)
      const address = row && row.botId === botId && row.author === 'bot'
        ? (row.kind === 'text' || row.kind === 'run_report' ? replyWebImage(row.text, src) : null) ?? this.madeWebImage(row, src)
        : null
      if (!address) throw new BotEngineError('image_not_found', 'That message shows no such picture.')
      return address
    }
    const address = shownBy()
    const pictures = this.options.webPictures?.()
    if (!pictures) throw new BotEngineError('web_picture_failed', 'Pictures from the web are not available here.', { reason: 'web_unreachable' })
    let kept
    try {
      kept = await pictures.get({ kind: 'bot', id: botId }, address)
    } catch (error) {
      if (error instanceof WebPictureError) throw new BotEngineError('web_picture_failed', error.message, { reason: `web_${error.code}` })
      throw error
    }
    // The first piece says what the picture is, for a message that did not (an older one, or one read before the copy).
    const info = offset === 0 ? await pictures.describe(kept) : undefined
    // Drawn as wide as the box that shows it: a few pieces instead of the whole picture.
    const thumb = width ? await (this.options.pictureThumbs ?? pictureThumbs).of(kept.path, width, kept.size) : undefined
    if (thumb) {
      if (offset > thumb.data.length) throw new BotEngineError('invalid_params', 'offset is outside the picture.')
      shownBy()
      return {
        mime: 'image/webp', size: thumb.data.length, offset, dataB64: thumb.data.subarray(offset, offset + length).toString('base64'),
        ...(info ? { info } : {}), thumb: { width: thumb.width, height: thumb.height, of: thumb.of }
      }
    }
    const piece = await pictures.readPiece(kept, offset, length)
    shownBy()
    return { mime: piece.mimeType, size: piece.size, offset, dataB64: piece.data.toString('base64'), ...(info ? { info } : {}) }
  }

  /** The web address `src` names when a card or an applet on `row` shows it as a picture; null otherwise. */
  private madeWebImage(row: BotMessageRow, src: string): string | null {
    const address = webImageAddress(src)
    if (!address) return null
    if (row.cards?.some((card) => (card.type === 'gallery' ? card.files.some((file) => webImageAddress(file.path) === address) : card.type === 'html' && cardWebPictures(card.html).includes(address)))) return address
    const shows = (row.attachments ?? []).some(({ applet }) => {
      if (!applet?.threadId) return false
      try {
        return this.options.applets?.().webPictures(applet.threadId, applet.reference.appletId, applet.reference.revisionId).includes(address) ?? false
      } catch {
        // Its source is gone or damaged: it shows nothing.
        return false
      }
    })
    return shows ? address : null
  }

  /**
   * `bots.chat.file` for a picture a message of the bot shows by its full path outside its files folder
   * (`shownFileRef`): refused unless message `messageId` is one of this bot's own replies or reports and its words show
   * that very path as a picture (`shownInOwnWords`). Never the owner's words, nor another bot's message posted here,
   * nor a path a device names of its own. The caller reads the file only after this, and asks again once it has.
   */
  checkShownPicture(botId: string, messageId: string, path: string): void {
    this.engine.definitionOf(botId)
    const row = this.store.message(messageId)
    if (!row || row.botId !== botId || !shownInOwnWords(row, path)) throw new BotEngineError('image_not_found', 'That message shows no such picture.')
  }

  /**
   * The bot's files folder, for a device that can't open this computer's files (`bots.chat.file`), which reads only
   * inside it. Refuses a bot that is not there.
   */
  filesFolderOf(botId: string): string {
    this.engine.definitionOf(botId)
    return this.engine.filesFolder(botId)
  }

  /**
   * Connects an installed extension to the bot, or disconnects it (`BotEngine.setExtensionConnection`): the extension
   * page's Bots switch and About → Can use's extension row.
   */
  setExtensionConnection(botId: string, extensionId: string, connected: boolean): BotDetail {
    this.engine.setExtensionConnection(botId, extensionId, connected)
    return this.detailOf(botId)
  }

  /** Every bot connected to `extensionId` (its grant names it), and whether it is switched on now. */
  listExtensionConnections(extensionId: string): Array<{ botId: string; name: string; connected: boolean }> {
    return this.store.listExtensionConnections(extensionId).flatMap((entry) => {
      try {
        return [{ ...entry, name: this.engine.definitionOf(entry.botId).name }]
      } catch {
        return []
      }
    })
  }

  /** `bots.permissions.revoke`: About → Can use → Remove narrows the grant (no consent needed). */
  setPermission(botId: string, id: string, enabled: boolean): BotDetail {
    this.engine.setPermission(botId, id, enabled)
    return this.detailOf(botId)
  }

  revokePermission(botId: string, id: string): BotDetail {
    this.engine.definitionOf(botId)
    if (id.startsWith('alone:')) { this.engine.alone.remove(botId, id); return this.detailOf(botId) }
    const off = this.store.disabledPermissions(botId).find((item) => item.id === id)
    const grant = this.store.activeGrant(botId)
    const permission = grant ? grantedPermissions(withFullTrust(off?.manifest ?? grant.manifest)).find((item) => permissionId(item) === id) : undefined
    if (!permission) throw new BotEngineError('permission_not_found', 'This bot doesn\'t have that permission.')
    // Allow everything would give it straight back, and forgetting a switch-off would let it: refused, with the way out.
    if (grant!.manifest.fullTrust === true && grantedPermissions(withFullTrust(withoutPermission(grant!.manifest, permission))).some((item) => permissionId(item) === id))
      throw new BotEngineError('permission_full_trust', 'Allow everything gives this bot every tool, so Remove can\'t take this one away. Switch it off instead, or turn off Allow everything first.')
    this.store.db.transaction(() => {
      this.engine.narrowGrant(botId, (manifest) => withoutPermission(manifest, permission))
      this.store.forgetDisabledPermission(botId, id)
    })
    // Its messages that wait in the owner's threads go with it: none of them starts after Remove.
    if ('tool' in permission && botGrantTool(permission.tool) === BOT_THREADS_PERMISSION) this.engine.withdrawThreadMessages(botId)
    return this.detailOf(botId)
  }

  /**
   * A bot beside one of its schedules, as the Automations page shows it: its name and face, its own pause, and the runs
   * that schedule started, newest first, with any open ask such a run raised. Undefined for a bot that is gone or
   * deleted (its schedules leave every list with it).
   */
  automationFacts(botId: string, scheduleId: string, runsPerSchedule = 10): BotAutomationFacts | undefined {
    let definition: BotDefinition
    try {
      definition = this.engine.definitionOf(botId)
    } catch {
      return undefined
    }
    const summary = this.engine.chat.summary(definition, this.options.now())
    const runs = this.store.all(
      "SELECT * FROM bot_activations WHERE bot_id = ? AND json_extract(trigger_json, '$.kind') = 'schedule' AND json_extract(trigger_json, '$.scheduleId') = ? ORDER BY created_at DESC, id DESC LIMIT ?",
      botId, scheduleId, runsPerSchedule
    ).map((row) => {
      // Send can be accepted while the activation still waits for its service.
      const action = this.engine.actions.forWork(String(row.id))
      const settledWithoutAnswer = row.end_reason === 'approval_answered' && ['withdrawn', 'expired'].includes(action?.status ?? '')
      const sending = row.end_reason === 'approval' && ['approved', 'running'].includes(action?.status ?? '')
      return {
        id: row.id as string,
        status: row.status as BotAutomationRunStatus,
        at: row.created_at as string,
        ...(typeof row.ended_at === 'string' ? { endedAt: row.ended_at } : {}),
        ...(typeof row.end_reason === 'string' ? { endReason: settledWithoutAnswer ? `approval_${action!.status}` : sending ? 'approval_answered' : row.end_reason } : {}),
        ...(typeof row.thread_id === 'string' ? { threadId: row.thread_id } : {})
      }
    })
    const ask = this.store.openAsks(botId).find((entry) => entry.messageId !== null && runs.some((run) => run.id === entry.activationId))
    const page = new PageChecks(this.store).read(botId, scheduleId)
    const whenText = page ? `when ${new URL(page.url).host} changes` : undefined
    return {
      ...(whenText ? { whenText } : {}),
      botName: definition.name,
      look: summary.look,
      paused: summary.state === 'paused',
      ...(summary.state === 'paused' ? { pausedText: summary.stateText } : {}),
      runs,
      ...(ask ? { ask: { text: this.engine.chat.card(ask).title, activationId: ask.activationId, askId: ask.id } } : {})
    }
  }

  /**
   * `bots.schedules.add`: the owner gives the bot a schedule from the Automations page. A model picked by hand for it
   * (#673) is saved on the entry that offers it now, as a row's pick is (refused when none does), and like any pick it
   * runs there or not at all; its name is kept beside it for older builds. Without one, its runs take the Work rows.
   * `from`: another device added it.
   */
  async addSchedule(botId: string, when: BotSchedule['when'], prompt: string, model?: string, from?: BotOwnerTurn): Promise<BotDetail> {
    const pick = await this.scheduleChecked(botId, when, prompt, model)
    this.engine.addSchedule(botId, { when, prompt, ...(model && pick ? { model, pick } : {}) }, 'owner', starterOfOwner(from))
    return this.detailOf(botId)
  }

  /**
   * Why `bots.schedules.add` would be refused, before anything is saved: its time or prompt (`botScheduleProblem`,
   * which also bounds an interval), or a model no longer offered here.
   */
  async scheduleCheck(botId: string, when: BotSchedule['when'], prompt: string, model?: string): Promise<void> {
    await this.scheduleChecked(botId, when, prompt, model)
  }

  /** `scheduleCheck`, with the model picked by hand as it is saved. */
  private async scheduleChecked(botId: string, when: BotSchedule['when'], prompt: string, model?: string): Promise<BotModelPick | undefined> {
    this.engine.definitionOf(botId)
    const asked = { when, prompt }
    if (botScheduleProblem(when, prompt)) throw setupRefused('invalid_params', 'schedule_invalid', asked)
    if (!model) return undefined
    const option = optionByName(model, await this.pickableOptions().catch(() => []))
    if (!option) throw setupRefused('model_unavailable', 'model_unavailable', asked)
    return stampedPick(option)
  }

  /**
   * `bots.model.get` (#673, by hand): the bot's rows and the computer it runs on, with what the owner may pick. A row is
   * a pick on an entry, or null: "Pick a model" on a bot from before picks, where Mousse chooses until the owner picks
   * (`named` says which model by name it runs, if one). Models are the ready ones that can hold a bot here. Computers
   * are this one and the person's other computers: one the bot can move to can be picked (it asks to move the bot), the
   * others say why not (`unavailable`), an offline one that it is offline.
   */
  async modelGet(botId: string): Promise<{ slots: BotShownRows; named?: Partial<Record<BotModelSlotKey, string>>; image?: BotModelPick | null; custom: BotCustomSlot[] } & BotRunsOnChoices> {
    this.engine.definitionOf(botId)
    const choices = await this.modelChoices()
    // Read after the choices: a change the bot made meanwhile shows.
    const slots = this.engine.ownerSlots(botId)
    const named = Object.fromEntries(BOT_MODEL_SLOT_KEYS.flatMap((row) => {
      const pick = slots[row]
      return pick && !isPinned(pick) ? [[row, pick.model]] : []
    })) as Partial<Record<BotModelSlotKey, string>>
    const { last: _last, suggested: _suggested, sandboxOnCreate: _sandbox, ...offered } = choices
    const images = this.options.images ? { image: shownPick(this.engine.imagePick(botId)) } : {}
    // The custom slots, their picks shown as the rows' are: never what the sign-in was.
    const custom = this.engine.customSlots(botId).map((slot) => ({ name: slot.name, pick: shownPick(slot.pick)!, ...(slot.description ? { description: slot.description } : {}) }))
    return { slots: shownRows(slots), ...(Object.keys(named).length ? { named } : {}), ...images, custom, ...offered, computers: this.computerChoices('move') }
  }

  /**
   * `bots.model.choices`: what `bots.model.get` offers, before a bot exists (New bot's Runs on). `providers` are every
   * entry's models for the rows' picker, `last` the rows of the owner's newest bot with picks (null where one is not
   * offered now, or its entry signs in another way since), `suggested` the model a bot starts on without them. New bot
   * keeps Work under More options, so a last Work that may bill by use is not in `last`: nothing out of sight costs.
   */
  async modelChoices(): Promise<BotRunsOnChoices & { last?: BotShownRows; suggested?: BotModelPick }> {
    const options = await this.pickableOptions().catch(() => [])
    let listing: LlmProviderOption[] = []
    try {
      listing = (await this.options.modelListing?.()) ?? []
    } catch {
      // No listing now: the rows offer nothing to pick until it is back.
    }
    const remembered = this.engine.lastPicks()
    const lastMade = this.engine.lastMade()
    const lastRow = (row: BotModelSlotKey) => {
      const pick = remembered?.[row]
      const option = isPinned(pick) ? offeredOption(options, pick) : undefined
      return pick && option && !identityChange(pick, option) && (row === 'talk' || option.unbilled) ? shownPick(pick) : null
    }
    const model = await this.options.suggestedModel?.().catch(() => undefined)
    const suggested = model && offeredOption(options, model) ? model : undefined
    // The Images row (#1088): each ready entry's image models, or a line on what to add.
    let imageChoices: Pick<BotRunsOnChoices, 'imageProviders' | 'imagesMissing'> = {}
    if (this.options.images) {
      const imageProviders = imageProviderOptions(listing, await this.options.images.options().catch(() => []))
      imageChoices = { imageProviders, ...(imageProviders.length ? {} : { imagesMissing: IMAGES_MISSING_TEXT }) }
    }
    const providers = botPickProviderOptions(listing, options)
    const selectable = new Set(providers.map((provider) => provider.instanceId))
    const unavailableProviders = listing.flatMap(({ instanceId, label }) => {
      if (!instanceId || selectable.has(instanceId)) return []
      const res = this.options.canHoldBot?.(instanceId, REPRESENTATIVE_BOT_POLICY)
      if (!res || res.ok) return []
      const reason = res.error.reason ?? res.error.message
      return reason ? [{ instanceId, label, reason }] : []
    })
    return {
      providers,
      ...(unavailableProviders.length ? { unavailableProviders } : {}),
      ...imageChoices,
      ...(remembered ? { last: { talk: lastRow('talk'), work: lastRow('work') } } : {}),
      ...(suggested ? { suggested } : {}),
      sandboxOnCreate: true,
      computer: 'this_computer',
      computers: this.computerChoices('new')
    }
  }

  /**
   * This computer, then the person's other computers. For a new bot (`new`) none of the others can be picked: a bot is
   * made on this computer. For an existing bot (`move`) one it can move to can be picked (picking it asks to move the
   * bot), and one that gives this one no Full says so. An offline computer says it is offline either way.
   */
  private computerChoices(purpose: 'new' | 'move'): BotComputerChoice[] {
    let others: Array<{ node: string; name: string; online: boolean; fullBotAccess?: boolean }> = []
    try {
      others = this.options.otherComputers?.() ?? []
    } catch {
      // The device list cannot be read now: this computer is the one listed.
    }
    return [
      { id: 'this_computer', name: this.options.computerName?.() || 'This computer' },
      ...others.map((other): BotComputerChoice => {
        if (!other.online) return { id: other.node, name: other.name, offline: true, unavailable: `${other.name} is offline.` }
        if (purpose === 'new') return { id: other.node, name: other.name, unavailable: 'A bot runs on the computer that holds it.' }
        if (other.fullBotAccess) return { id: other.node, name: other.name }
        return { id: other.node, name: other.name, unavailable: `Needs Full on ${other.name}.` }
      })
    ]
  }

  private pickableOptions(): Promise<BotModelOption[]> {
    return this.options.modelOptions?.() ?? Promise.resolve([])
  }

  /** A pick the owner sent, as it is saved: on an option offered now, with what its entry is signed in with now. */
  private offeredPick(options: readonly BotModelOption[], pick: BotModelPick): BotModelPick {
    const option = offeredOption(options, pick)
    if (!option) throw new BotEngineError('model_unavailable', MODEL_UNAVAILABLE_TEXT)
    return stampedPick(option, pick.effort)
  }

  /**
   * `bots.model.setSlots` (#673), from About → Runs on, saved over the rows as they are now, so a change the bot made
   * meanwhile stays. `change`: the rows the owner picked, each offered now, saved with what its entry is signed in with
   * now (picking the same model again on an entry that changed its sign-in accepts the change). Work as null runs on
   * Talk's model.
   */
  async modelSlotsSet(botId: string, change: Partial<BotModelSlots>): Promise<{ bot: BotSummary }> {
    this.engine.definitionOf(botId)
    const options = await this.pickableOptions().catch(() => [])
    const saved: Partial<BotModelSlots> = {}
    for (const row of BOT_MODEL_SLOT_KEYS) {
      const pick = change[row]
      if (pick === undefined) continue
      if (row === 'work' && pick === null) {
        saved.work = null
        continue
      }
      if (!isPinned(pick)) throw new BotEngineError('invalid_params', 'Pick a model for each row.')
      saved[row] = this.offeredPick(options, pick)
    }
    if (!Object.keys(saved).length) throw new BotEngineError('invalid_params', 'Pick a model for a row.')
    this.engine.setOwnerSlots(botId, saved)
    return { bot: this.summaryOf(botId) }
  }

  /**
   * `bots.model.setImage` (#1088), from About → Runs on: the Images row's pick, offered now and saved with its entry's
   * sign-in now, or null, and Mousse chooses.
   */
  async modelImageSet(botId: string, pick: BotModelPick | null): Promise<{ bot: BotSummary }> {
    this.engine.definitionOf(botId)
    if (!this.options.images) throw new BotEngineError('bots_unavailable', 'Pictures are not available in this build.')
    const saved = pick ? stampedImagePick(await this.options.images.options().catch(() => []), pick) : null
    this.engine.setImagePick(botId, saved)
    return { bot: this.summaryOf(botId) }
  }

  /**
   * `bots.model.setCustom` (`/model <name> <model> [description]`): a custom slot added or changed, its pick offered now
   * and saved with its entry's sign-in now, or removed (null). The name is taken in lower case; a base slot's name, a
   * malformed name or description, a slot past `MAX_BOT_CUSTOM_SLOTS`, removing a slot the bot doesn't have and a model
   * no longer offered are refused in plain words (`customSlotCheck`).
   */
  async modelCustomSet(botId: string, name: string, pick: BotModelPick | null, description?: string): Promise<{ bot: BotSummary }> {
    const { slot, saved, about } = await this.customSlotChecked(botId, name, pick, description)
    this.engine.setCustomSlot(botId, slot, saved, about)
    return { bot: this.summaryOf(botId) }
  }

  /** Why `bots.model.setCustom` would be refused, in the same words, before anything is saved. */
  async customSlotCheck(botId: string, name: string, pick: BotModelPick | null, description?: string): Promise<void> {
    await this.customSlotChecked(botId, name, pick, description)
  }

  /** `customSlotCheck`, with the slot's name, its pick and its description as they are saved. */
  private async customSlotChecked(botId: string, name: string, pick: BotModelPick | null, description?: string): Promise<{ slot: string; saved: BotModelPick | null; about?: string }> {
    this.engine.definitionOf(botId)
    const asked = { name }
    const slot = customSlotName(name)
    if ((BOT_BASE_SLOT_NAMES as readonly string[]).includes(slot)) throw setupRefused('invalid_params', 'custom_slot_base', asked)
    if (!isCustomSlotName(slot)) throw setupRefused('invalid_params', 'custom_slot_name', asked)
    // One plain line: line breaks and hidden characters become spaces.
    const about = description === undefined ? undefined : plainLabel(description, Number.MAX_SAFE_INTEGER)
    if (about && about.length > MAX_BOT_CUSTOM_SLOT_DESCRIPTION) throw setupRefused('invalid_params', 'custom_slot_about', asked)
    // The engine checks these again as it saves (`setCustomSlot`); here they are refused before the call is taken.
    const slots = this.engine.customSlots(botId)
    const known = slots.some((item) => item.name === slot)
    if (!pick && !known) throw setupRefused('invalid_params', 'custom_slot_missing', asked)
    if (pick && !known && slots.length >= MAX_BOT_CUSTOM_SLOTS) throw setupRefused('invalid_params', 'custom_slot_limit', asked)
    let saved: BotModelPick | null = null
    if (pick) {
      if (!isPinned(pick)) throw setupRefused('invalid_params', 'custom_slot_pick', asked)
      const option = offeredOption(await this.pickableOptions().catch(() => []), pick)
      if (!option) throw setupRefused('model_unavailable', 'model_unavailable', asked)
      saved = stampedPick(option, pick.effort)
    }
    return { slot, saved, ...(about !== undefined ? { about } : {}) }
  }

  removeSchedule(botId: string, scheduleId: string): BotDetail {
    if (!this.engine.removeSchedule(botId, scheduleId)) throw new BotEngineError('schedule_not_found', 'This bot has no such schedule.')
    return this.detailOf(botId)
  }

  /** `bots.schedules.setPaused`: Pause and Resume on an automation's row, from this computer or another device. */
  setSchedulePaused(botId: string, scheduleId: string, paused: boolean, starter: Starter): BotDetail {
    if (!this.engine.setSchedulePaused(botId, scheduleId, paused, starter)) throw new BotEngineError('schedule_not_found', 'This bot has no such schedule.')
    return this.detailOf(botId)
  }

  /** The profile's bot memory, for one of its bots (`bots.memory.*`, through `botMemoryMethods`). */
  memoryFor(botId: string): BotMemoryAdmin {
    this.engine.definitionOf(botId)
    if (!this.options.memory) throw new BotEngineError('bots_unavailable', 'Bot memory is not available in this build.')
    return this.options.memory
  }

  memoryList(botId: string, history?: boolean): BotMemoryListing {
    return this.memoryFor(botId).list(botId, history)
  }

  memoryForget(botId: string, id: string): BotMemoryForgetResult {
    const result = this.memoryFor(botId).forget(botId, id)
    // Work that waited on a question the owner just forgot ends now, and says so.
    this.engine.afterForget()
    return result
  }

  /** The owner's new words for an entry: its next version, which the bot's next turn carries. */
  memoryEdit(botId: string, id: string, text: string): BotMemoryEntry {
    return this.memoryFor(botId).edit(botId, id, text)
  }

  memoryExport(botId: string, dir: string): Promise<{ files: string[] }> {
    return this.memoryFor(botId).export(botId, dir)
  }

  /** The folder and files an export already wrote for this memory export ask (`memoryExportForAsk`), if one did. */
  exportedForAsk(botId: string, askId: string): { dir: string; files: string[] } | undefined {
    return this.exported.get(`${botId}:${askId}`)
  }

  /**
   * A memory export that answers its ask (`bots.memory.export` with `askId`): the open ask is claimed first, so no Not
   * now (or second export) lands while the files are written; once they are, the ask is answered Allow. A failed write
   * leaves the ask open. A retry after it was answered this way gets the same files, and nothing is written again.
   */
  async memoryExportForAsk(botId: string, askId: string, dir: string): Promise<{ files: string[] }> {
    const key = `${botId}:${askId}`
    const done = this.exported.get(key)
    if (done) {
      if (done.dir !== dir) throw new BotEngineError('ask_answered', 'This was already answered.')
      return { files: done.files }
    }
    if (this.askKind(botId, askId) !== 'export_memory') throw new BotEngineError('ask_not_found', 'This ask is not a memory export.')
    if (!this.engine.claimAsk(askId)) throw new BotEngineError('ask_busy', 'This is being answered on another device.')
    try {
      const { files } = await this.memoryExport(botId, dir)
      await this.engine.answerAsk(botId, askId, 'allow', { claimed: true })
      this.exported.set(key, { dir, files })
      // Kept for retries only: the oldest go once there are many.
      if (this.exported.size > 64) this.exported.delete(this.exported.keys().next().value!)
      return { files }
    } finally {
      this.engine.releaseAsk(askId)
    }
  }

  /** Prepares a bot on this computer for transfer to another computer (quiesce, lock, snapshot). */
  transferPrepare(botId: string, transferId: string, by: Starter) {
    return this.engine.transfer.prepare(botId, transferId, by)
  }

  /** Reads a bounded chunk of a prepared transfer bundle or file. */
  transferRead(botId: string, transferId: string, kind: 'bundle' | 'file', path?: string, offset = 0) {
    return this.engine.transfer.read(botId, transferId, kind, path, offset)
  }

  /** Finalizes a prepared transfer on this computer (`commit` retires the source bot; `abort` rolls back). */
  transferFinalize(botId: string, transferId: string, action: 'commit' | 'abort', by: Starter) {
    return this.engine.transfer.finalize(botId, transferId, action, by)
  }

  /** Stages a chunk of an incoming transferred bot bundle or file. */
  transferImportStage(transferId: string, input: BotTransferPart) {
    return this.engine.transfer.importStage(transferId, input)
  }

  /** Verifies and atomically commits a staged bot transfer onto this computer. */
  transferImportCommit(transferId: string, input: { bundleSize: number; bundleSha256: string; fileCount: number; private?: true }) {
    return this.engine.transfer.importCommit(transferId, input)
  }

  /** Cleans up a staged incoming bot transfer after cancellation or failure. */
  transferImportAbort(transferId: string) {
    return this.engine.transfer.importAbort(transferId)
  }
}

/** A `/secform` refusal in words that never repeat what was typed; any other failure (a disk error) by kind only. */
type BotSecretRequestsPort = Pick<SecretRequests, 'list' | 'answer' | 'useSaved' | 'decline'>

function secretRefusal(error: unknown): BotEngineError {
  if (error instanceof BotEngineError) return error
  if (error instanceof SecretRequestError) return new BotEngineError(error.code === 'invalid' ? 'invalid_params' : 'share_gone', error.message)
  return new BotEngineError('secret_store_failed', 'The secret could not be saved. Nothing was stored.')
}
