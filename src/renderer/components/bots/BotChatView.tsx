import { usePastedBotSecret } from './usePastedBotSecret'
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { ArrowDown, Brain, ChevronRight, CircleAlert, Clock, Image as ImageIcon, Loader2, PanelRightClose, PanelRightOpen, Reply, Shield, X } from '../../lib/icons'
import { findSentChips } from '../../../shared/inlineAttachments'
import { isImageFile } from '../../../shared/replyImages'
import { ChatWallpaper } from '../ChatWallpaper'
import { ThreadChip } from '../ThreadChip'
import { withAppletNames, type BotChatMessage, type BotChatQuote, type BotChip, type BotError, type BotSummary, type BotWorkItem } from '../../../shared/bots/personal/chat'
import { BOT_COLOUR_HEX, DEFAULT_BOT_LOOK, normalizeBotLook } from '../../../shared/bots/personal/look'
import { botMessageFrom, type BotMessageFrom } from '../../../shared/bots/personal/botMessages'
import { plainCards } from '../../../shared/bots/personal/cards'
import { MAX_BOT_CHAT_TEXT, MAX_REMOTE_BOT_CHAT_BYTES } from '../../../shared/bots/personal/methods'
import { useAppStore } from '../../stores/appStore'
import { botBrowserTabs, botHasNativeBrowser, botPreviewTab } from '../../lib/botNativeBrowser'
import { botFaceState, botsClient, useBotsStore } from '../../stores/botsStore'
import { errorText } from '../../services/personalBotsClient'
import { BotChatGrantButton, BotChatGrantNotice, useChatGrant } from './BotChatGrant'
import { openProvider, openProvidersOf, openSettingsSection } from '../../lib/settingsNavigation'
import { providerComputers } from '../../lib/netDevices'
import { useComputersStore } from '../../lib/computers'
import { showToast } from '../ui/Toast'
import { CopyButton } from '../../chat/components/agent-elements/copy-button'
import { ReadAloudButton } from '../../readAloud/ReadAloudButton'
import { useMotionScale } from '../../lib/motion'
import { watchOffscreen } from '../../lib/offscreenMotion'
import { BotFace, type BotFaceState } from './face/BotFace'
import type { VoiceSessionState } from '../../voice/VoiceSession'
import { BotSteps } from './BotSteps'
import { BotFilesProvider, BotMarkdown, BotPathChip, OwnerMarkdown, chatBotId, chatThreadId, fileActions, useChatBotId } from './BotFiles'
import { BotMessageFold } from './BotMessageFold'
import { BotAppletPane, BotMessageApplets, type BotOpenApplet } from './BotApplets'
import { shownApplets } from '../../../shared/bots/personal/remoteApplets'
import { BotPictureActions, BotReplyMedia } from './BotReplyMedia'
import { BotReactionBadge, BotReactionBar } from './BotReactions'
import { messageFiles, replyImages } from './botReplyImages'
import { firstPreviews, previewFiles } from './botFileKinds'
import { BotFilePreviews, BotSameFilesContext, type BotSameFiles } from './BotFilePreviews'
import { asPictureInfo } from '../../../shared/pictureInfo'
import { botWebOriginalUrl, remoteBotOriginalUrl, remoteBotPictureId, remoteBotPictureRef, remoteBotPictureUrl } from './remoteBotPictures'
import { webPictureUrl } from '../../lib/webPictures'
import { BotEmojiButton } from './BotEmoji'
import { BotActionCard } from './BotActionCard'
import { BotAskReplies } from './BotAskReplies'
import { BotFileAskReplies } from './BotFileAskReplies'
import { BotServerAskReplies } from './BotServerAskReplies'
import { botFileAskTitle, useBotFileAccess } from '../../stores/botFileAccessStore'
import { RemoteProjectDialog } from '../RemoteProjectDialog'
import { sourceControlClient } from '../../lib/sourceControl'
import { BotReminderReplies } from './BotReminderReplies'
import { BotQuestionReplies } from './BotQuestionReplies'
import { onBotMessageRequest, takeBotMessage } from '../../lib/botMessageLink'
import { BotSecretRequests } from './BotSecretRequests'
import { SecformCard } from '../secrets/SecformCard'
import { SecretShareChip, SecretSharesContext, threadSharesSource, useSecretSharesFrom, type SecretSharesSource } from '../secrets/SecretShareChip'
import { createSecretsClient } from '../../services/secretsClient'
import { SECFORM_OPEN_EVENT } from './runBotCommand'
import type { SecformField } from '../../../shared/secform'
import { ComputerUseSetupCard } from '../ComputerUseSetupCard'
import { BotCards, galleryPaths } from './BotCards'
import { BotActivitySticker, BotPresenceLine } from './BotPresence'
import { BotBackgroundWork } from './BotBackgroundWork'
import { askAnswerLine } from '../asks/AskCard'
import { BotMenu } from './BotMenu'
import { BotTasksButton } from './BotTasksButton'
import { BotModelButton } from './BotModelButton'
import { botRetryOf } from './botRetry'
import { ReportButton } from '../bugReports/ReportButton'
import { BotSidePanel, REMOTE_SIDE_VIEWS, botFilesFolder, useBotSidePanel } from './BotSidePanel'
import { botSetupBlock } from './botSetup'
import { BotMemoryDialog } from './BotMemoryDialog'
import { BotBrowserPreview } from './BotBrowser'
import { useBotBrowser } from '../../stores/botBrowserStore'
import { ChatComposer, type AttachedFile, type VoiceMessage } from '../ChatComposer'
import type { TaggableBot } from '../../lib/composerBotChips'
import type { ChatReference } from '../../../shared/chatReferences'
import { botThreadReferenceRefusal, botThreadRefusal } from '../../lib/threadReference'
import { ComposerNoticeProvider, ComposerNoticeSlot, ComposerNoticeSource } from '../ComposerNotice'
import { BotChainHoldNotice } from './BotChainHoldNotice'
import { BotThreadApprovals } from './BotThreadApprovals'
import { botGroupTime, placeMessages } from './messageGroups'
import { carriedTaggable, tagDeliveryMark } from './botChatShape'
import type { BotTagDelivery } from '../../../shared/bots/personal/botOutbox'
import { botDoingLine, botExchanges, chatRows, resumedWork, resumedWorkLine, savedMemory, threadSenderOf, watcherInSteps, withNotes, workBubbleLine, workBubbleShown, type BotChatRow, type BotExchange, type OwnerMarks } from './botChatShape'
import { BOT_CHAT_WINDOW_STEP, rowIndex, rowKey, windowStart } from './botChatWindow'
import { jumpToMessage } from './botMessageJump'
import { beginBotNavigation, holdBotNavigation } from './botMessageNavigation'
import { botCommandSuggestions } from './botCommands'
import { slotModels, submitBotChat } from './runBotCommand'
import type { BotLocalNote } from '../../stores/botsStore'
import { formatDurationLong, formatWorkedFor } from '../../utils/responseTimeline'
import { WithSentQuotes } from '../QuotePill'
import { ImageGalleryProvider } from '../../chat/components/agent-elements/image-gallery'
import type { LightboxImage } from '../../chat/components/agent-elements/image-lightbox'
import { BotImageFiles, botFileImageUrl, botWebPictureId, useFailedFileImages } from './BotImages'
import { botChatImages } from './imageSources'
import type { RevealNavigation } from '../../chat/components/agent-elements/find/reveal'
import { useBotChatFind } from './useBotChatFind'
import { useBotCutReplies, useBotLiveReply, useHasBotLiveReply } from '../../stores/botLiveReplies'
import { useFlowingText } from '../../chat/components/agent-elements/reply-flow'
import { FindInThreadBar } from '../../chat/components/agent-elements/find/FindInThreadBar'
import { ComputerBadgeView } from '../ComputerBadge'
import { useSelfNode } from '../../lib/computers'

const EMPTY: BotChatMessage[] = []
const NO_FILES: AttachedFile[] = []
const NO_OWNER_FILES: readonly { name: string; path: string }[] = []
const NO_VOICE: VoiceMessage[] = []
const NO_REFERENCES: ChatReference[] = []

/**
 * A pill in a bot's composer (a dropped thread): one of the owner's threads the bot may read, never a private
 * thread or a subagent. It is sent as the thread's link.
 */
function addBotReference(botId: string, reference: ChatReference): void {
  if (reference.kind !== 'thread' || !reference.threadId) throw new Error('A bot chat takes threads, not other references.')
  const refused = botThreadReferenceRefusal(reference.threadId)
  if (refused) throw new Error(refused)
  useBotsStore.getState().addReference(botId, reference)
}
const NO_SKILLS: never[] = []
const NO_MARKS = new Map<string, OwnerMarks>()
const NO_NOTES: BotLocalNote[] = []
/** The chat's turn waits for the internet (its work, if any, says so in the header's list). */
const OFFLINE_TEXT = 'Waiting for internet'
/**
 * How long Mousse's words beside the typing dots stay before the next ones take their place, so a burst of quick
 * calls never flickers there: the newest waits its turn, and the ones between are never shown.
 */
export const DOING_HOLD_MS = 1000
const ignore = () => {}

/**
 * The one red line of a bot's error, with its one way out (bot-ui §4.9). `settled`: what it said is over (a pause that
 * has ended, or an older line of one that still holds), so it reads quietly, without its button. `onRetry`: a failed chat
 * turn's Retry (`botRetryOf`), on the line itself. A line that is not a usage pause has the app's Report button too
 * (Settings → General → Report button), with its words.
 */
/**
 * Settings → Providers of the computer a bot of another computer lives on, where it signs in and gets its models: that
 * computer's page when this one manages its providers (it works on threads with this one), else where to do it there.
 */
export function openProvidersThere(home: { node: string; name: string }): void {
  if (providerComputers(useComputersStore.getState().devices).some((computer) => computer.node === home.node)) openProvidersOf(home.node)
  else showToast({ key: 'bot-providers-there', message: `Sign in on ${home.name}, in Settings → Providers there` })
}

/**
 * Whether an error's action is offered here. A bot of another computer's acts there: none while that computer is away,
 * and Resume or Try again (which resumes it, clearing what holds it, as here) only where this computer may set it up,
 * as that computer refuses a resume from anything less than Full bot access.
 */
export function errorActionShown(bot: Pick<BotSummary, 'lives'>, action: BotError['action']): boolean {
  if (!action || !bot.lives) return Boolean(action)
  if (bot.lives.offline) return false
  return (action.kind !== 'resume' && action.kind !== 'retry') || !botSetupBlock(bot)
}

export function BotErrorLine({ error, onAction, settled, onRetry }: { error: BotError; onAction(action: NonNullable<BotError['action']>): void; settled?: boolean; onRetry?: () => void }) {
  return <div className={settled ? 'bot-error is-settled' : 'bot-error'} role="status">
    <CircleAlert size={15} aria-hidden /><span>{error.text}</span>
    {error.action && !settled && <button type="button" onClick={() => onAction(error.action!)}>{error.action.label}</button>}
    {onRetry && !settled && <button type="button" onClick={onRetry}>Retry</button>}
    {!settled && error.action?.kind !== 'resume' && <ReportButton error={{ title: 'Bot error', message: error.text, surface: 'bot chat' }} />}
  </div>
}

/**
 * The one chat line whose Resume still works: the newest one of a usage limit, while the bot is paused. Older ones,
 * and every one once the bot runs again (at the reset, or after Resume), are settled.
 */
export function liveResumeLine(messages: readonly BotChatMessage[], bot: Pick<BotSummary, 'state'>): string | undefined {
  if (bot.state !== 'paused') return undefined
  for (let index = messages.length - 1; index >= 0; index--) if (messages[index]!.error?.action?.kind === 'resume') return messages[index]!.id
  return undefined
}

const messageElement = (id: string) => {
  const element = document.querySelector(`.bot-conversation [data-message-id="${CSS.escape(id)}"]`)
  return element instanceof HTMLElement ? element : null
}
const nextFrame = () => new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()) })

/** The open chat's way to draw a loaded message above its window (botChatWindow.ts), by bot. */
const revealers = new Map<string, (id: string) => void>()

/** One landing on a message; a newer one (the find bar's next match) makes it stale. As find/reveal.ts passes it. */
type Landing = Pick<RevealNavigation, 'isCurrent'>
/** A chat view's long-message folds: the reader's own choices, and the last message held when the chat was first read. */
interface BotExpansion { botId: string; initialSeq: number | null; overrides: ReadonlyMap<string, boolean> }
const NO_OVERRIDES: ReadonlyMap<string, boolean> = new Map()
/** Frames a message may take to be drawn after it was loaded or the window widened to it. */
const DRAW_FRAMES = 30
/** Space kept above a message scrolled to by `botMessageScroller`. */
const LANDING_MARGIN = 16

/**
 * The chat's end follows a new reply, but never past its start: a reply taller than the transcript (a long table) lands
 * with its first line at the top, as a messenger does, and the reader scrolls on from there. True when it stopped at
 * the reply's start rather than the end.
 */
function followTo(lane: HTMLElement, article: HTMLElement | null | undefined): boolean {
  const end = lane.scrollHeight - lane.clientHeight
  const start = article ? lane.scrollTop + article.getBoundingClientRect().top - lane.getBoundingClientRect().top - LANDING_MARGIN : Infinity
  if (start < end) {
    lane.scrollTop = Math.max(0, start)
    return true
  }
  lane.scrollTop = lane.scrollHeight
  return false
}

/** How drawing a message ended: its row, or why there is none (`gone` only when the whole chat was read without it). */
type Drawn = { status: 'shown'; element: HTMLElement } | { status: 'gone' | 'failed' | 'cancelled' }

/**
 * Draws a message of a bot's open chat and returns its row. A message not loaded yet is loaded first, page by page of
 * older history; one loaded above the rows drawn widens the window to it. A row not drawn in `DRAW_FRAMES` frames
 * failed; a newer landing, or leaving the chat, cancels it.
 */
async function drawMessage(botId: string, id: string, landing: Landing): Promise<Drawn> {
  let element = messageElement(id)
  if (element) return { status: 'shown', element }
  const found = await useBotsStore.getState().findMessage(botId, id, landing.isCurrent)
  if (!landing.isCurrent()) return { status: 'cancelled' }
  if (found !== 'found') return { status: found }
  // The loaded page renders on its own schedule: ask the chat to draw the message until it is drawn (it may not have
  // rendered the page yet when first asked).
  for (let frame = 0; frame < DRAW_FRAMES; frame += 1) {
    if ((element = messageElement(id))) return { status: 'shown', element }
    revealers.get(botId)?.(id)
    await nextFrame()
    if (!landing.isCurrent()) return { status: 'cancelled' }
  }
  element = messageElement(id)
  return element ? { status: 'shown', element } : { status: 'failed' }
}

/**
 * Brings a message of `botId`'s open chat into view near the transcript's top, drawn first by `drawMessage`; resolves
 * false when it can't. Its shape is find's `scrollToMessage` (`useBotChatFind({ scrollToMessage })`): a chat that
 * draws only its newest rows lands the find bar's matches through it. Find's landing already stops any other landing
 * in the chat (`beginBotNavigation`).
 */
export function botMessageScroller(botId: string): (id: string, landing: Landing) => Promise<boolean> {
  return async (id, landing) => {
    const drawn = await drawMessage(botId, id, landing)
    const lane = drawn.status === 'shown' ? drawn.element.closest<HTMLElement>('.chat-transcript') : null
    if (drawn.status !== 'shown' || !lane || !landing.isCurrent()) return false
    lane.scrollTop += drawn.element.getBoundingClientRect().top - lane.getBoundingClientRect().top - LANDING_MARGIN
    return true
  }
}

/**
 * Draws a message for a landing of its own (`beginBotNavigation`, which stops any other in the chat) and returns its
 * row and transcript; undefined when it is not shown. Only a message the whole chat was read without says it is gone.
 */
async function landOn(botId: string, id: string): Promise<{ element: HTMLElement; lane: HTMLElement; landing: Landing } | undefined> {
  const landing = beginBotNavigation(botId)
  const drawn = await drawMessage(botId, id, landing)
  if (!landing.isCurrent()) return undefined
  if (drawn.status === 'gone') showToast({ key: 'bot-message-gone', message: 'That message is no longer available.' })
  const lane = drawn.status === 'shown' ? drawn.element.closest<HTMLElement>('.chat-transcript') : null
  return drawn.status === 'shown' && lane ? { element: drawn.element, lane, landing } : undefined
}

/**
 * Takes the reader to a message of the open chat (`jumpToMessage`): drawn first by `drawMessage`, scrolled to, then lit
 * while the rest of the chat dims. Tells the reader when the message is gone.
 */
async function showMessage(botId: string, id: string): Promise<void> {
  const landed = await landOn(botId, id)
  if (landed) await jumpToMessage(landed.lane, landed.element, landed.landing.isCurrent)
}

/** How long the preview "Same file as above" leads to stays lit. Matches `bot-file-shown` in bots.css. */
const FILE_SHOWN_MS = 1900

/**
 * Takes the reader to the first preview of a file (`key`) in the message `id` ("Same file as above"): the message is
 * shown as a quote's is, and the preview itself is lit.
 */
async function showFile(botId: string, id: string, key: string): Promise<void> {
  const landed = await landOn(botId, id)
  if (!landed) return
  const preview = [...landed.element.querySelectorAll<HTMLElement>('[data-file-preview]')].find((item) => item.dataset.filePreview === key)
  if (preview) {
    preview.classList.remove('is-shown-file')
    void preview.offsetWidth
    preview.classList.add('is-shown-file')
    window.setTimeout(() => preview.classList.remove('is-shown-file'), FILE_SHOWN_MS)
  }
  await jumpToMessage(landed.lane, landed.element, landed.landing.isCurrent)
}

/** Whose message a quote is, in its label: the owner's or the bot's. */
const quoteOwner = (quote: BotChatQuote, botName: string) => (quote.author === 'owner' ? 'your message' : `${botName}'s message`)
/**
 * A quote's words and the photos it names, which read as "photo" or "N photos" rather than by file name: each
 * `[image: shot.png]` in its words, or, for a message of files alone (quoted by their names), its names when all are images.
 */
function quoteParts(text: string, source?: BotChatMessage): { words: string; photos: number } {
  const images = findSentChips(text).filter((chip) => chip.kind === 'image')
  let words = text
  for (const chip of [...images].reverse()) words = words.slice(0, chip.index) + words.slice(chip.index + chip.length)
  words = words.replace(/\s+/g, ' ').trim()
  if (images.length) return { words, photos: images.length }
  if (source) {
    const own = (source.plainFrom === undefined ? source.text : source.text.slice(0, source.plainFrom)).trim()
    const files = source.attachments ?? []
    if (!own && !source.error?.text && !source.cards?.length && !source.applets?.length && files.length && files.every((file) => isImageFile(file.name))) {
      return { words: '', photos: files.length }
    }
    return { words, photos: 0 }
  }
  const names = words.split(', ')
  return words && names.every((name) => !/\s/.test(name) && isImageFile(name)) ? { words: '', photos: names.length } : { words, photos: 0 }
}

const photosLabel = (photos: number) => (photos === 1 ? 'photo' : `${photos} photos`)

/** A quote's one line: the message's first line, "Files" for files alone, or that it was removed. */
function quoteLine(quote: BotChatQuote, source?: BotChatMessage): string {
  if (quote.gone) return 'This message was removed.'
  const { words, photos } = quoteParts(quote.text, source)
  if (!photos) return words || 'Files'
  return words ? `${words} · ${photosLabel(photos)}` : photosLabel(photos)
}

/**
 * A quote's mark and line, shared by the quote in the transcript and the one above the composer. The owner's
 * messages are told by the accent tint and the bot's by its own colour (styles/bots.css); only the bot's carry a name.
 */
function QuoteLine({ quote, botName, source }: { quote: BotChatQuote; botName: string; source?: BotChatMessage }) {
  const { words, photos } = quote.gone ? { words: '', photos: 0 } : quoteParts(quote.text, source)
  return <>
    <Reply size={14} className="bot-quote-mark" aria-hidden />
    {quote.author === 'bot' && <strong>{botName}</strong>}
    {photos > 0
      ? <span>{words && `${words} `}<ImageIcon size={13} className="bot-quote-photo" aria-hidden />{photosLabel(photos)}</span>
      : <span>{quoteLine(quote, source)}</span>}
  </>
}

/** The quote at the top of a message that answers an earlier one, not the one right above it: who wrote it and its first line. */
export function BotReplyQuote({ botId, quote, botName, source }: { botId: string; quote: BotChatQuote; botName: string; source?: BotChatMessage }) {
  return <button type="button" className="bot-quote bot-reply-quote" data-author={quote.author} disabled={quote.gone} onClick={() => void showMessage(botId, quote.id)} aria-label={`Replying to ${quoteOwner(quote, botName)}: ${quoteLine(quote, source)}`}>
    <QuoteLine quote={quote} botName={botName} source={source} />
  </button>
}

/** A message as a reply quote: who wrote it, its applets by name and its first line (as the service quotes it). */
export function quoteOf(message: BotChatMessage): BotChatQuote {
  // Its words without the plain copy of its cards, else its cards as text, as the service quotes it.
  const own = message.plainFrom === undefined ? message.text : message.text.slice(0, message.plainFrom).trimEnd()
  const words = (own || message.error?.text || plainCards(message.cards) || message.attachments?.map((file) => file.name).join(', ') || '').trim().split('\n').find((part) => part.trim())?.trim() ?? ''
  const line = withAppletNames(words, shownApplets(message.applets))
  return { id: message.id, author: message.author, text: line.length > 160 ? `${line.slice(0, 159)}…` : line }
}

/** Something waiting on the owner, pinned above the composer: the message it is on (absent when not loaded) and its line. */
export interface BotPinned { kind: 'ask' | 'error'; id?: string; text: string }

/**
 * What stays pinned above the composer while the owner scrolls: the newest open ask, and the bot's current error
 * (its summary's, which Resume or a good run clears). Each points at its full message: the ask's own, and the newest
 * message with that error (or any error).
 */
export function pinnedOf(messages: readonly BotChatMessage[], bot: Pick<BotSummary, 'name' | 'error' | 'state'>): BotPinned[] {
  const pinned: BotPinned[] = []
  const ask = messages.filter((message) => message.ask?.status === 'open').at(-1)
  if (ask) pinned.push({ kind: 'ask', id: ask.id, text: `${bot.name} wants to ${ask.ask!.title}` })
  // A usage pause that holds is already said on the paused line above the composer.
  if (bot.error && !(bot.state === 'paused' && bot.error.action?.kind === 'resume')) {
    const errors = messages.filter((message) => message.error)
    const shown = errors.filter((message) => message.error!.text === bot.error!.text).at(-1) ?? errors.at(-1)
    pinned.push({ kind: 'error', ...(shown ? { id: shown.id } : {}), text: bot.error.text })
  }
  return pinned
}

function PinnedLine({ botId, item }: { botId: string; item: BotPinned }) {
  const Icon = item.kind === 'ask' ? Shield : CircleAlert
  return <button type="button" className="bot-pinned" data-kind={item.kind} disabled={!item.id} title={item.id ? 'Show message' : undefined} onClick={() => { if (item.id) void showMessage(botId, item.id) }}>
    <Icon size={14} aria-hidden /><span>{item.text}</span>
  </button>
}

/** Reply, beside a bubble on hover. */
function ReplyButton({ onReply }: { onReply(): void }) {
  return <button type="button" className="bot-reply-button" aria-label="Reply" title="Reply" onClick={onReply}><Reply size={14} aria-hidden /></button>
}

/** The time in a bubble's corner; while the message is on its way, a small clock beside it, as in a messaging app. */
function BubbleTime({ message, pending = false }: { message: BotChatMessage; pending?: boolean }) {
  const at = message.action?.askedAt ?? message.at
  return <time className="bot-bubble-time" dateTime={at}>
    {message.action?.status === 'open' && 'Asked · '}{botGroupTime(at)}
    {pending && <Clock size={10} strokeWidth={1.5} className="bot-bubble-sending" role="img" aria-label="Sending" />}
  </time>
}

/** Under a bubble whose send failed on its way, after its quiet retries: "Not sent · Retry". */
function NotSentLine({ onRetry }: { onRetry(): void }) {
  return <p className="bot-not-sent" role="status">Not sent · <button type="button" onClick={onRetry}>Retry</button></p>
}

/**
 * How long a bot's reply took: from the message it answers to the reply, when that message is loaded; undefined
 * otherwise.
 */
export function workedMs(message: Pick<BotChatMessage, 'at'>, asked: Pick<BotChatMessage, 'at'> | undefined): number | undefined {
  if (!asked) return undefined
  const ms = Date.parse(message.at) - Date.parse(asked.at)
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined
}

/** "Worked for 32s ›", as under a thread's prompt: the steps of the reply's work fold behind it. */
function WorkedToggle({ ms, open, onToggle }: { ms?: number; open: boolean; onToggle(): void }) {
  return <button type="button" className="bot-worked" aria-expanded={open} title={ms === undefined ? 'What I did' : `Worked for ${formatDurationLong(ms)}`} onClick={onToggle}>
    {ms === undefined ? 'Steps' : formatWorkedFor(ms)}
    <ChevronRight size={13} className="bot-worked-chevron" data-open={open || undefined} aria-hidden />
  </button>
}

/**
 * `starts`: the first message of its group, with the group's space above it (messageGroups.ts). `time`: shows its time
 * (the last of a run in one minute does). `marks`: what the bot's replies left on it.
 */
interface OwnerMessageProps { botId: string; message: BotChatMessage; pending: boolean; unsent?: boolean; onRetrySend?(id: string): void; botName: string; quote: boolean; asked?: BotChatMessage; starts: boolean; time: boolean; marks?: OwnerMarks; delivery?: BotTagDelivery; onReply?(message: BotChatMessage): void; expanded?: boolean; onToggleExpand?(id: string, expanded: boolean): void }

// Messages render again only when they change: a poll, a live chip or the bot starting work leaves them alone.
const OwnerMessage = memo(function OwnerMessage({ botId, message, pending, unsent = false, onRetrySend, botName, quote, asked, starts, time, marks, delivery, onReply, expanded, onToggleExpand }: OwnerMessageProps) {
  const quoted = quote && message.replyTo
  return <article className={`chat-participant-message from-person bot-you${starts ? ' is-group-start' : ''}${quoted ? ' is-quoted' : ''}${pending ? ' is-pending' : ''}`} data-message-id={message.id} data-turn-key={message.id}>
    {quoted && <BotReplyQuote botId={botId} quote={message.replyTo!} botName={botName} source={asked} />}
    <div className="bot-you-line">
      {!pending && onReply && <span className="bot-you-actions">
        {message.text && <CopyButton text={message.text} />}
        <ReplyButton onReply={() => onReply(message)} />
      </span>}
      {/* As in a messaging app: the pictures first, the words under them, then any other files. */}
      <div className="bot-you-content">
        {!!message.attachments?.length && <BotImageFiles files={message.attachments} pictures={message.pictures} />}
        {message.text && <div data-mousse="user-message" className="bot-you-bubble">
          <BotMessageFold id={message.id} measureKey={message.text} expanded={expanded} onToggle={onToggleExpand}
            foot={(time || pending) ? <BubbleTime message={message} pending={pending && !unsent} /> : undefined}>
            <div className="bot-find-text" data-find-text data-message-id={message.id} data-part-index="0">
              <WithSentQuotes text={message.text} render={(part) => <OwnerMarkdown text={part} files={message.attachments ?? NO_OWNER_FILES} className="bot-markdown" />} />
            </div>
          </BotMessageFold>
          {marks?.reaction && <span className="bot-reaction" role="img" aria-label={`${botName} reacted ${marks.reaction}`} title={`${botName} reacted`}>{marks.reaction}</span>}
        </div>}
        {!!message.attachments?.length && <BotFilePreviews files={previewFiles([], message.attachments)} messageId={message.id} />}
        {!message.text && (time || pending) && <BubbleTime message={message} pending={pending && !unsent} />}
      </div>
    </div>
    {unsent && onRetrySend && <NotSentLine onRetry={() => onRetrySend(message.id)} />}
    {marks?.passedOn && <p className="bot-receipt" title={marks.title}>Noted</p>}
    {/* A tag of a bot of another computer that was not delivered: a quiet mark, never a line in the chat. */}
    {delivery && <DeliveryMark delivery={delivery} />}
  </article>
})

function DeliveryMark({ delivery }: { delivery: BotTagDelivery }) {
  const mark = tagDeliveryMark(delivery)
  if (!mark) return null
  return <p className="bot-receipt bot-across-receipt" data-state={delivery.state} title={mark.title}>{mark.text}</p>
}

/** A bot message uses only the bot's id, name and look, so a change of its state does not render it again. */
const sameBotMessage = (a: BotMessageProps, b: BotMessageProps) => a.message === b.message && a.asked === b.asked && a.onAction === b.onAction &&
  a.quote === b.quote && a.starts === b.starts && a.time === b.time && a.onReply === b.onReply && a.onApplet === b.onApplet && a.settled === b.settled && a.onRetry === b.onRetry &&
  a.bot.id === b.bot.id && a.bot.name === b.bot.name && a.live === b.live && a.follow === b.follow &&
  a.expanded === b.expanded && a.onToggleExpand === b.onToggleExpand &&
  (a.hiddenWatchers === b.hiddenWatchers || !a.message.cards?.some((card) => watcherInSteps(card, a.hiddenWatchers) !== watcherInSteps(card, b.hiddenWatchers))) &&
  Boolean(a.bot.lives) === Boolean(b.bot.lives) && Boolean(a.bot.lives?.offline) === Boolean(b.bot.lives?.offline)

/**
 * `quote`: show the message this one answers (it is not the one right above). `starts`: the first of its group, with the group's space
 * above it. `time`: shows its time (the last of a run in one minute does). `asked`: the message it answers, when loaded (how long it took). `onApplet`: opens one of its applets beside
 * the chat. `live`: the chat's turn, not posted yet: its typing dots, then its reply as it is written (`BotTurnBody`); its
 * message, once posted, is drawn in this same bubble (`useReplyKeys`, `useWorkBubbles`). `follow`: keeps the chat's end
 * in view as the bubble grows, given the bubble's message so a tall one stops at its start.
 */
interface BotMessageProps { bot: BotSummary; message: BotChatMessage; onAction(action: NonNullable<BotError['action']>): void; settled?: boolean; quote: boolean; starts: boolean; time: boolean; onReply(message: BotChatMessage): void; asked?: BotChatMessage; hiddenWatchers?: ReadonlySet<string>; onApplet(applet: BotOpenApplet): void; live?: BotLive; follow?: (article: HTMLElement | null) => void; onRetry?: () => void; expanded?: boolean; onToggleExpand?(id: string, expanded: boolean): void }

/**
 * A reply's tools hang off its bubble's right edge. Beside a bubble too wide for them (a table, long words in a narrow
 * chat) they move into the bubble's lower right corner instead, marked `data-inside`: there they sit on the bubble's
 * own fill and its time steps aside while they show (bots.css), so the two are never drawn over each other; a Steps
 * button there keeps its place, the tools left of it. Measured by
 * their contents, which sit where they will show even while the box is still folded (its fold or open can lag the
 * pointer by a frame).
 */
function clampBotTools(element: HTMLElement) {
  const lane = element.closest('.chat-transcript')
  if (!lane || !lane.clientWidth) return
  element.style.removeProperty('--bot-tools-shift')
  delete element.dataset.inside
  const boxes = Array.from(element.children, (child) => child.getBoundingClientRect())
  const right = Math.max(...boxes.map((box) => box.right))
  if (!Number.isFinite(right)) return
  const edge = lane.getBoundingClientRect().left + lane.clientWidth - 8
  if (right <= edge) return
  const bubble = element.parentElement?.querySelector(':scope > .bot-bubble')
  // Inside the bubble's corner, clear of its rounded edge; never past the transcript's edge either.
  let target = bubble ? Math.min(edge, bubble.getBoundingClientRect().right - 8) : edge
  // A reply's Steps button sits in that corner when it has no time beside it: the tools then sit left of it, so it stays
  // in sight and in reach.
  const steps = bubble?.querySelector(':scope > .bot-bubble-foot > .bot-worked')?.getBoundingClientRect()
  const width = right - Math.min(...boxes.map((box) => box.left))
  if (steps && steps.right > target - width - 4) target = Math.min(target, steps.left - 8)
  element.style.setProperty('--bot-tools-shift', `${-Math.ceil(right - target)}px`)
  element.dataset.inside = ''
}

/**
 * Tools left open while the transcript changes width (the pointer still on the reply, the focus in them, the emoji grid
 * open, a reply read aloud) move again, so they never hang past it. Hidden tools take no width and are skipped. They
 * move in the next frame: moving them inside the observer's callback changes the layout it is reporting.
 */
function useReclampOpenTools(transcript: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const lane = transcript.current
    if (!lane || typeof ResizeObserver === 'undefined') return
    let width = lane.clientWidth
    let pending = 0
    const observer = new ResizeObserver(() => {
      if (lane.clientWidth === width || pending) return
      pending = requestAnimationFrame(() => {
        pending = 0
        width = lane.clientWidth
        const open = Array.from(lane.querySelectorAll<HTMLElement>('.bot-message-tools')).filter((tools) => tools.getBoundingClientRect().width > 0)
        open.forEach(clampBotTools)
      })
    })
    observer.observe(lane)
    return () => { observer.disconnect(); cancelAnimationFrame(pending) }
  }, [transcript])
}

/** Who wrote a message, for its groups: the owner, the bot, or another of the owner's bots that sent it a message. */
function senderOf(message: BotChatMessage): string {
  const thread = threadSenderOf(message)
  if (thread) return `thread:${thread.threadId}`
  const from = message.author === 'bot' ? botMessageFrom(message) : undefined
  return from ? `bot:${from.botId ?? from.name}` : message.author
}

/** Another bot's name on its message: as it is called now, or as it was when it sent the message once it is gone. */
const senderName = (from: Pick<BotMessageFrom, 'name'>, sender: BotSummary | undefined) => sender?.name ?? from.name

/**
 * A message as its bubble shows it: when cards, an answerable question (`answering`) or applets draw under its words,
 * its words stop at their plain copy (`plainFrom`), and the pictures a gallery shows are not its attached files again.
 * What the chat finds a file's first preview by ("Same file as above") is read from this too, so it points only at a
 * preview that is drawn.
 */
export function shownRow(row: BotChatMessage, answering: boolean): BotChatMessage {
  const cards = row.cards?.length ? row.cards : undefined
  if ((!(answering && row.question) && !cards && !shownApplets(row.applets)) || row.plainFrom === undefined) return row
  const inGallery = galleryPaths(cards)
  const attachments = row.attachments?.filter((file) => !inGallery.has(file.remote ?? file.path))
  return { ...row, text: row.text.slice(0, row.plainFrom).trimEnd(), ...(row.attachments ? { attachments } : {}) }
}

/**
 * A bot's message as a messenger shows it in a one-to-one chat: a bubble on the left, with no face or name (the header
 * says who it is), the time in its corner. A report reads as any reply that quotes the request; a list of keys and
 * values reads as a small card; the files it names are chips, its pictures a picture message above its words (the
 * ones a tool handed it among them). Every chip of its work folds behind "Worked for", none dropped. Read aloud, Copy and
 * Reply show beside it on hover; its applets sit under it; an open ask is quick replies under it. A message another of
 * the owner's bots sent it reads as in a group chat: that bot's face beside the bubble, its name on top, its colour.
 */
const BotMessage = memo(
function BotMessage({ bot, message: row, onAction, settled, quote, starts, time, onReply, asked, hiddenWatchers, onApplet, live, follow, onRetry, expanded, onToggleExpand }: BotMessageProps) {
  const store = useBotsStore.getState
  // A bubble that was the chat's live turn eases to each new size: a line that wraps, then its posted message's foot.
  const wasLive = useRef(false)
  if (live) wasLive.current = true
  // A question with answer buttons stops where its plain copy starts. While offline, the plain copy stays visible.
  // A bot of another computer: its chat here does what its own does, each call going to that computer; while that
  // computer is away its copy is read only.
  const remote = Boolean(bot.lives)
  const away = Boolean(bot.lives?.offline)
  // A memory export's folder on the bot's computer, being picked.
  const [pickingFolder, setPickingFolder] = useState(false)
  const question = away ? undefined : row.question
  // Its cards are drawn under its words, so those stop at their plain copy too; the pictures a gallery shows are its
  // files as well (for other devices), which the gallery shows instead of the picture strip above the words.
  // An automation or watcher a bot of another computer set up lives there, and its row's buttons act on it there.
  const cards = row.cards?.length ? row.cards : undefined
  // Its applets, drawn under its words; a bot of another computer's name each one in its words too, after `plainFrom`.
  const applets = useMemo(() => shownApplets(row.applets), [row.applets])
  const message = useMemo(() => shownRow(row, Boolean(question)), [question, row])
  const computer = bot.lives?.name
  const appletsRemote = useMemo(() => (computer !== undefined ? { computer, offline: away } : undefined), [computer, away])
  const quoted = quote && message.replyTo
  // Another of the owner's bots sent it: drawn as that bot's own bubble, its face beside it and its name on top.
  const from = useMemo(() => botMessageFrom(row), [row])
  const fromThread = threadSenderOf(row)
  // The sender as the owner's bots list has it now (its look, its name), by its id; an older row names it only. In the
  // chat of another computer's bot, a sender of that computer is named by its id there.
  const senderId = useChatBotId(from?.botId, bot.id, remote, false)
  const sender = useBotsStore((s) => (from ? s.bots.find((other) => (senderId ? other.id === senderId : other.name === from.name)) : undefined))
  const [stepsOpen, setStepsOpen] = useState(false)
  const steps = message.chips
  const commands = cards?.filter((card) => watcherInSteps(card, hiddenWatchers))
  const hasSteps = steps.length > 0 || Boolean(commands?.length)
  // This turn saved something to memory (its "remembered" chip): a tag under the bubble opens it in Memory.
  const saved = steps.find(savedMemory)
  const openAsk = message.ask?.status === 'open' ? message.ask : undefined
  // A folder ask's line is its card's question, "Read F:\ on Desktop?", named by the bot's computer as last read.
  const fileView = useBotFileAccess((s) => (openAsk?.files ? s.views[bot.id] : undefined))
  const fileAskTitle = openAsk?.files ? botFileAskTitle(openAsk, fileView) : undefined
  // Its pictures show above its words, as a messenger's image message; the words keep the rest.
  const media = useMemo(() => replyImages(message, remote, bot.id), [message, remote, bot.id])
  // A picture that can't be read is no picture: it shows as its file's chip only (in the words, or under them).
  const failed = useFailedFileImages(media.images.flatMap((image) => (image.path ? [image.path] : [])))
  const shownImages = failed.size ? media.images.filter((image) => !image.path || !failed.has(image.path)) : media.images
  // Its videos, sounds, PDFs and other files, each once: the ones its words show first, then the ones it attached.
  const shownFiles = useMemo(() => previewFiles(media.files, message.attachments), [media.files, message.attachments])
  const lostChips = failed.size ? media.images.filter((image) => image.path && failed.has(image.path) && !image.chip) : []
  const pictures = shownImages.length > 0
  // The steps behind one quiet line: "Worked for 32s" when it is known how long it took, else "Steps", never dropped.
  const ms = workedMs(message, asked)
  // The owner's reaction: one per message, set, replaced or removed here; the bot is told on its next chat turn.
  const react = (emoji: string | null) => void store().react(bot.id, message.id, emoji)
  // After a pick the bar goes, and stays gone while the pointer stays on the message; the focus goes to the bubble.
  const [reacted, setReacted] = useState(false)
  const bubble = useRef<HTMLDivElement>(null)
  const article = useRef<HTMLElement>(null)
  const followHere = useMemo(() => (follow ? () => follow(article.current) : undefined), [follow])
  const resize = useEasedHeight(bubble, wasLive.current, followHere)
  useGrowIn(article, Boolean(live), followHere)
  // After every change of a bubble that was live (its posted message replacing its live words among them).
  useLayoutEffect(() => { if (wasLive.current) resize() })
  const picked = () => {
    setReacted(true)
    bubble.current?.focus({ preventScroll: true })
  }
  // A service without reactions (an older one) shows no bar; nor does a bot whose computer is away.
  // While a picture's menu is open, the tools beside the bubble step aside for it.
  const [menuOpen, setMenuOpen] = useState(false)
  // The tools hang off the bubble's right edge: beside a wide bubble they move left, inside the transcript.
  const tools = useRef<HTMLSpanElement>(null)
  const clampTools = () => { if (tools.current) clampBotTools(tools.current) }
  // Another bot's message shows its words alone: who sent it is its name and face, not a header.
  const words = from ? from.message : media.text
  const line = <div className="bot-message-line">
    <div ref={bubble} tabIndex={-1} data-mousse="assistant-message" className={`bot-bubble${pictures ? ' has-media' : ''}${pictures && !words && !lostChips.length && !cards ? ' is-media-only' : ''}`}>
      {from && <span className="bot-from-name">{senderName(from, sender)}</span>}
      {fromThread && <div className="bot-thread-sender">
        <ThreadChip botId={bot.id} threadId={chatThreadId(fromThread.threadId, bot.id, remote, false)} sender={fromThread} />
      </div>}
      {quoted && <BotReplyQuote botId={bot.id} quote={message.replyTo!} botName={bot.name} source={asked} />}
      <BotReplyMedia images={shownImages} pictures={message.pictures} onMenuOpen={setMenuOpen} />
      {live ? <BotTurnBody botId={bot.id} botName={bot.name} live={live} onSize={resize} follow={followHere} /> : message.action ? <BotActionCard card={message.action} botId={bot.id} botName={bot.name} messageId={message.id} readOnly={away} /> : message.actionSentAt ? <p className="bot-question-settled" role="note" data-find-text data-message-id={message.id} data-part-index="0">Sent · <time dateTime={message.actionSentAt}>{botGroupTime(message.actionSentAt)}</time></p> : words && <BotMessageFold id={message.id} measureKey={words} expanded={expanded} onToggle={onToggleExpand}><div className="bot-find-text" data-find-text data-message-id={message.id} data-part-index="0"><BotMarkdown text={words} className="bot-markdown" messageId={message.author === 'bot' ? message.id : undefined} pictures={message.pictures} /></div></BotMessageFold>}
      {cards && <BotCards cards={cards} botId={bot.id} messageId={row.id} seq={row.seq} at={row.at} remote={remote} />}
      {lostChips.length > 0 && <p className="bot-picture-chips">{lostChips.map((image) => <BotPathChip key={image.key} path={image.path!} />)}</p>}
      {openAsk && <p className="bot-bubble-ask"><Shield size={14} aria-hidden /><span>{fileAskTitle ? <strong>{fileAskTitle}</strong> : <>Wants to <strong>{openAsk.title}</strong></>}</span></p>}
      {shownFiles.length > 0 && <BotFilePreviews files={shownFiles} messageId={message.id} />}
      {/* A bot of another computer's action acts there (`act`); while that computer is away there is nothing to act on. */}
      {message.error && <BotErrorLine error={errorActionShown(bot, message.error.action) ? message.error : { ...message.error, action: undefined }} onAction={onAction} settled={settled} onRetry={away ? undefined : onRetry} />}
      {stepsOpen && <BotSteps botId={bot.id} chips={steps} commands={commands} />}
      {(hasSteps || time && (!message.action || message.action.status === 'open')) && <div className="bot-bubble-foot">
        {hasSteps && <WorkedToggle ms={ms} open={stepsOpen} onToggle={() => setStepsOpen((open) => !open)} />}
        {time && (!message.action || message.action.status === 'open') && <BubbleTime message={message} />}
      </div>}
      {message.reaction && <BotReactionBadge emoji={message.reaction} onRemove={() => { if (!away) react(null) }} />}
    </div>
    {/* As beside a thread's reply: read it aloud, copy it as written, reply to it. Anchored to the bubble's lower
        right edge and taking no width of its own, so the bubble is as wide with them as without. */}
    {!live && <span ref={tools} className="bot-message-tools">
      {!away && <BotReactionBar current={message.reaction} onReact={react} onPicked={picked} onFocus={() => setReacted(false)} />}
      <span className="bot-message-actions">
        {(from ? from.message : message.text) && <ReadAloudButton speechKey={`bot:${message.id}`} markdown={from ? from.message : message.text} botId={bot.id} />}
        {/* Copy takes its cards too, as text. */}
        {(from ? from.message : cards ? row.text : message.text) && <CopyButton text={from ? from.message : cards ? row.text : message.text} />}
        {!away && <ReplyButton onReply={() => onReply(message)} />}
      </span>
    </span>}
  </div>
  return <article ref={article} className={`chat-participant-message from-agent bot-message${from ? ' is-from-bot' : ''}${starts ? ' is-group-start' : ''}${reacted ? ' is-react-quiet' : ''}${message.reaction ? ' has-reaction' : ''}${menuOpen ? ' is-menu-open' : ''}${live ? ' bot-turn' : wasLive.current ? ' was-live' : ''}`} {...(live ? {} : { 'data-message-id': message.id, 'data-turn-key': message.id })}
    style={from ? { '--from-colour': BOT_COLOUR_HEX[normalizeBotLook(sender?.look).colour] } as CSSProperties : undefined}
    onMouseEnter={clampTools} onFocus={clampTools} onMouseLeave={reacted ? () => setReacted(false) : undefined}>
    {/* As in a group chat: the sender's face at the foot of its bubble. */}
    {from ? <div className="bot-from-row"><BotFace look={sender?.look ?? DEFAULT_BOT_LOOK} state="idle" size={28} view="head" still className="bot-from-face" />{line}</div> : line}
    {saved && <button type="button" className="bot-memory-tag" title="Open it in Memory" onClick={() => store().openMemory(bot.id, saved.title?.startsWith('Put away:\n') ? saved.highlight?.replace(/ · put away \d+$/, '') : saved.highlight)}>
      <Brain size={12} aria-hidden />Saved to memory
    </button>}
    {applets && <BotMessageApplets botId={bot.id} applets={applets} onOpen={onApplet} message={message} onReply={onReply} {...(appletsRemote ? { remote: appletsRemote } : {})} />}
    {/* A bot of another computer's ask is answered there; that computer holds Allow to this device's access. */}
    {openAsk?.files && !away ? <BotFileAskReplies botId={bot.id} ask={{ ...openAsk, files: openAsk.files }} onDecline={() => store().answer(bot.id, openAsk.askId, 'not_now')} />
      : openAsk?.server && !away ? <BotServerAskReplies botId={bot.id} ask={{ ...openAsk, server: openAsk.server }} local={!bot.lives} onDecline={() => store().answer(bot.id, openAsk.askId, 'not_now')} />
      : openAsk && !away && <BotAskReplies ask={openAsk}
      onAnswer={async (answer) => {
        await store().answer(bot.id, openAsk.askId, answer)
        // The service refused it ("Allow this on the computer."): Allow stays off, with why.
        const after = useBotsStore.getState()
        return after.errorBotId === bot.id && after.error ? after.error : undefined
      }}
      onExport={() => (bot.lives ? setPickingFolder(true) : store().exportMemory(bot.id, openAsk.askId))} />}
    {/* A bot of another computer saves its memory there: the folder is picked by browsing that computer's. */}
    {pickingFolder && openAsk && bot.lives && <RemoteProjectDialog
      deviceName={bot.lives.name}
      recents={[]}
      title={`Save ${bot.name}’s memory on ${bot.lives.name}`}
      submitLabel="Save here"
      browse={(path) => sourceControlClient.browse(bot.lives!.node, path)}
      onSubmit={(dir) => store().exportMemoryTo(bot.id, openAsk.askId, dir)}
      onClose={() => setPickingFolder(false)} />}
    {!away && message.reminder && <BotReminderReplies reminder={message.reminder}
      onSnooze={(choice) => store().snoozeReminder(bot.id, message.id, choice)} />}
    {question && <BotQuestionReplies question={question}
      onAnswer={(choice) => store().answerQuestion(bot.id, question.questionId, choice)}
      onOther={() => onReply(row)} />}
  </article>
}, sameBotMessage)

/** A quiet centred line between messages: work the bot started, an ask answered, a `/` command's result. */
function SystemLine({ row }: { row: Extract<BotChatRow, { kind: 'system' }> }) {
  // A line standing in for a message (a tapped answer) carries its id, so a quote of that message scrolls to it.
  const className = `bot-system-line${row.note ? ' is-note' : ''}${row.note === 'error' ? ' is-error' : ''}`
  return <p className={className} role={row.note === 'error' ? 'alert' : 'note'} {...(row.title ? { title: row.title } : {})} {...(row.of ? { 'data-message-id': row.of } : {})}><span>{row.text}</span></p>
}

/** "Coxy", "Coxy and Dotty", "Coxy, Dotty and Max". */
const namesLine = (names: readonly string[]) => (names.length > 2 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names.join(' and '))

/**
 * The quiet line a run of messages from the owner's other bots or agent threads folds behind (`botExchanges`): their faces and "Coxy
 * sent 2 messages". It opens the run under it and folds it again; folding a run read past brings the line back into
 * view.
 */
function BotExchangeLine({ exchange, open, onToggle, chatBot, remote }: { exchange: BotExchange; open: boolean; onToggle(id: string): void; chatBot: string; remote: boolean }) {
  const bots = useBotsStore((s) => s.bots)
  const self = useSelfNode(remote)
  const line = useRef<HTMLParagraphElement>(null)
  const senders = exchange.senders.map((from) => {
    // A thread has no face: it is named by its title alone.
    if (from.threadId) return { key: `thread:${from.threadId}`, name: from.name, look: undefined }
    const senderId = from.botId ? chatBotId(from.botId, chatBot, remote, false, self) : undefined
    const sender = bots.find((other) => (senderId ? other.id === senderId : other.name === from.name))
    return { key: from.botId ?? from.name, name: senderName(from, sender), look: sender?.look ?? DEFAULT_BOT_LOOK }
  })
  const faces = senders.flatMap((sender) => (sender.look ? [{ key: sender.key, look: sender.look }] : []))
  const count = exchange.end - exchange.start
  const toggle = () => {
    onToggle(exchange.id)
    if (!open) return
    requestAnimationFrame(() => {
      const element = line.current
      const lane = element?.closest<HTMLElement>('.chat-transcript')
      if (!element || !lane) return
      const above = lane.getBoundingClientRect().top - element.getBoundingClientRect().top
      if (above > 0) lane.scrollTop -= above + LANDING_MARGIN
    })
  }
  return <p ref={line} className="bot-system-line bot-exchange-line">
    <button type="button" aria-expanded={open} onClick={toggle}>
      <span className="bot-exchange-faces" aria-hidden>{faces.slice(0, 3).map((sender) => <BotFace key={sender.key} look={sender.look} state="idle" size={18} view="head" still />)}</span>
      <span>{namesLine(senders.map((sender) => sender.name))} sent {count === 1 ? 'a message' : `${count} messages`}</span>
      <ChevronRight size={12} className="bot-exchange-chevron" aria-hidden />
    </button>
  </p>
}

/**
 * What a bubble shows while it is live: whether it waits for the internet, and what it is doing now. `work`: the live
 * bubble of work the owner asked for (`useWorkBubbles`), not the chat's turn: it never writes a reply of its own, its
 * report takes its place. `waiting`: that work can't go on now (it waits on the owner or its turn, or is held): its line
 * shows without the dots.
 */
interface BotLive { offline: boolean; doing: string; work?: true; waiting?: true }

/**
 * How quickly a live bubble takes a new height (a wrapped line, its posted message's foot), before the speed scale: the
 * time constant of a critically damped spring. A new height while it moves carries on from its speed, so the bubble
 * never stops and starts again, and a 23 px line moves it under 2 px a frame.
 */
export const BOT_GROW_TAU_MS = 80

/** The same for the chat's turn growing into place (about 55 px with the space above it): under 2 px a frame. */
export const BOT_GROW_IN_TAU_MS = 180

/** A height moving toward its target, in px and px/ms, as of `last` (a frame's time). */
interface Spring { x: number; v: number; last: number }

/**
 * Moves `spring` toward `target` up to `now`, in steps of at most 4 ms so it stays stable. A frame drawn late counts as
 * one frame, not more: the bubble moves on as far as one frame would take it instead of catching up in a jump. True once
 * it rests.
 */
function stepSpring(spring: Spring, target: number, now: number, tau: number): boolean {
  const w = 1 / tau
  for (let left = Math.min(now - spring.last, 17); left > 0; left -= 4) {
    const h = Math.min(4, left)
    spring.v += (w * w * (target - spring.x) - 2 * w * spring.v) * h
    spring.x += spring.v * h
  }
  spring.last = now
  return Math.abs(target - spring.x) < 0.1 && Math.abs(spring.v) < 0.002
}

/** The height `bubble` takes from its contents: the lowest of its children in the flow, and its own padding. */
function naturalHeight(bubble: HTMLElement): number {
  const top = bubble.getBoundingClientRect().top
  const own = getComputedStyle(bubble)
  let bottom = 0
  for (const child of Array.from(bubble.children)) {
    const style = getComputedStyle(child)
    if (style.position === 'absolute' || style.position === 'fixed' || style.display === 'none') continue
    bottom = Math.max(bottom, child.getBoundingClientRect().bottom - top + (parseFloat(style.marginBottom) || 0))
  }
  return bottom + (parseFloat(own.paddingBottom) || 0) + (parseFloat(own.borderBottomWidth) || 0)
}

/**
 * A bubble that eases to each new height instead of snapping to it, and the chat's end that follows it frame by frame
 * (`follow`, which leaves a reader who scrolled up where they are). The returned `resize` is called after each change of
 * its contents (in a layout effect, before the frame is drawn): the bubble holds the height it showed and moves from
 * there each frame (`stepSpring`); a change while it moves only gives it a new target. Off (`on` false, Animation speed
 * Off or reduced motion), it only notes the height.
 */
function useEasedHeight(ref: RefObject<HTMLElement | null>, on: boolean, follow?: () => void): () => void {
  const scale = useMotionScale()
  // A spring already moving takes a new speed at once; with motion off it stops where its target is.
  const scaleRef = useRef(scale)
  scaleRef.current = scale
  const state = useRef<{ target?: number; spring?: Spring; frame: number }>({ frame: 0 })
  const followRef = useRef(follow)
  followRef.current = follow
  const stop = useCallback(() => {
    const s = state.current
    cancelAnimationFrame(s.frame)
    s.frame = 0
    if (!s.spring) return
    s.spring = undefined
    ref.current?.style.removeProperty('height')
    ref.current?.classList.remove('is-easing')
  }, [ref])
  useEffect(() => stop, [stop])
  return useCallback(() => {
    const element = ref.current
    const s = state.current
    if (!element || !on) return
    if (scale === 0) stop()
    const height = naturalHeight(element)
    const shown = s.spring ? s.spring.x : s.target
    s.target = height
    if (s.spring || scale === 0 || shown === undefined || Math.abs(shown - height) < 0.5) return
    const spring: Spring = { x: shown, v: 0, last: performance.now() }
    s.spring = spring
    element.classList.add('is-easing')
    element.style.height = `${shown}px`
    const step = (now: number) => {
      if (stepSpring(spring, s.target!, now, BOT_GROW_TAU_MS * scaleRef.current)) stop()
      else {
        element.style.height = `${spring.x}px`
        s.frame = requestAnimationFrame(step)
      }
      followRef.current?.()
    }
    s.frame = requestAnimationFrame(step)
  }, [ref, on, scale, stop])
}

/**
 * The chat's live turn grows into place where it starts, as tall and as far below the message above as it will be, and
 * fades in, so the chat moves up to it over a few frames instead of all at once (`follow` each frame). Only on its
 * first draw while live (`on`), and not with motion off.
 */
function useGrowIn(ref: RefObject<HTMLElement | null>, on: boolean, follow?: () => void) {
  const scale = useMotionScale()
  const followRef = useRef(follow)
  followRef.current = follow
  const grown = useRef(!on)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element || grown.current) return
    grown.current = true
    if (scale === 0) return
    const margin = parseFloat(getComputedStyle(element).marginTop) || 0
    const spring: Spring = { x: 0, v: 0, last: performance.now() }
    element.classList.add('is-growing-in')
    const draw = (height: number) => {
      const part = height > 0 ? Math.min(1, spring.x / height) : 1
      element.style.height = `${spring.x}px`
      element.style.marginTop = `${part * margin}px`
      element.style.opacity = `${part}`
    }
    const settle = () => {
      element.style.height = element.style.marginTop = element.style.opacity = ''
      element.classList.remove('is-growing-in')
    }
    draw(naturalHeight(element))
    let frame = 0
    const step = (now: number) => {
      const height = naturalHeight(element)
      if (stepSpring(spring, height, now, BOT_GROW_IN_TAU_MS * scale)) {
        frame = 0
        settle()
      } else {
        draw(height)
        frame = requestAnimationFrame(step)
      }
      followRef.current?.()
    }
    frame = requestAnimationFrame(step)
    // Cut short (its effects run twice in development, or the speed changed): it starts again if it is drawn again.
    return () => {
      if (!frame) return
      cancelAnimationFrame(frame)
      settle()
      grown.current = false
    }
  }, [ref, scale])
}

/** How long the typing row and the first words of the reply cross, before the speed scale. */
export const BOT_HANDOFF_MS = 180

/**
 * The chat's live turn inside its bubble, as a messaging app shows it. The bubble (a `BotMessage` with `live`) is the
 * one its message, once posted, is drawn in, so nothing mounts or goes when the reply comes:
 * - Typing: three dots and beside them what it is doing now (`useDoingLine`), in full, the only thing that moves.
 *   Waiting for the internet, it says so instead, still.
 * - Writing: the reply in whole words at an even pace, each fading in (`useFlowingText`), so lines already shown never
 *   re-wrap. Until its first word is whole the dots stay. Each new line eases the bubble taller (`useEasedHeight`).
 * - The handoff: the reply's words and the typing row share one place. The row fades out as the words fade in
 *   (`BOT_HANDOFF_MS`; at once with motion off), then stays there unseen and still, keeping the bubble at least as tall
 *   and as wide as it was. The reply's first line is as tall as the typing row (a paragraph's line, `.bot-turn-typing`).
 */
function BotTurnBody({ botId, botName, live, onSize, follow }: { botId: string; botName: string; live: BotLive; onSize: () => void; follow?: () => void }) {
  const { offline, doing } = live
  // Work's bubble writes nothing: the chat turn's reply streams into the chat's own bubble only.
  const streamed = useBotLiveReply(botId)
  const reply = live.work ? undefined : streamed
  // Each reply of the turn is paced from its own start. Until the next reply's first word is whole, the words before it
  // stay: once words show, the bubble never goes back to the dots while the turn writes.
  const flowing = useFlowingText(reply?.text ?? '', true, reply?.messageId ?? '')
  const before = useRef('')
  if (!reply) before.current = ''
  else if (flowing) before.current = flowing
  const shown = flowing || before.current
  const writing = shown !== ''
  const scale = useMotionScale()
  useLayoutEffect(() => {
    onSize()
    follow?.()
  }, [shown, onSize, follow])
  // The words beside the dots as the reply took over: the unseen row keeps them, so its size holds still.
  const held = useRef(doing)
  if (!writing) held.current = doing
  // `leaving`: the typing row fading out over the first words.
  const [leaving, setLeaving] = useState(false)
  const wasWriting = useRef(writing)
  useLayoutEffect(() => {
    const was = wasWriting.current
    wasWriting.current = writing
    if (!writing || was || scale === 0) return
    setLeaving(true)
    const timer = setTimeout(() => setLeaving(false), BOT_HANDOFF_MS * scale)
    return () => {
      clearTimeout(timer)
      setLeaving(false)
    }
  }, [writing, scale])
  const typing = <span className={`an-md-p bot-turn-typing${writing ? leaving ? ' is-leaving' : ' is-held' : ''}`} aria-hidden={writing || undefined}>
    {(offline || live.waiting) && !writing ? <span className="bot-status-line">{offline ? OFFLINE_TEXT : doing}</span> : <TypingDots status={writing ? held.current : doing} still={writing && !leaving} />}
  </span>
  return <div className={`bot-turn-body ${writing ? 'bot-live-reply' : 'bot-typing'}`}
    {...(writing ? { 'aria-busy': true } : { role: 'status', 'aria-label': offline ? OFFLINE_TEXT : doing ? `${botName}: ${doing}` : `${botName} is typing` })}>
    {/* A paragraph's line box, as the reply's own first line has: the typing row is as tall as one line of it. */}
    <div className="an-markdown bot-markdown bot-turn-place">{typing}</div>
    {writing && <BotMarkdown text={shown} className={`bot-markdown bot-turn-reply${leaving ? ' is-arriving' : ''}`} streaming />}
  </div>
}

/**
 * The key of the chat's live bubble (`live`), and of the bot messages that took one over (`keys`): a bot message of the
 * chat's turn (the latest `turn` named) that arrives after the chat first drew its rows, newer than every bot message
 * before it, takes the live bubble's key, and the live bubble moves on to a new one. So a posted message is drawn in the
 * bubble that was typing and writing it, not in a new one. Every other message keeps its id: loading older messages
 * changes no key.
 */
function useReplyKeys(rows: readonly BotChatRow[], turn: string | undefined): { keys: ReadonlyMap<string, string>; live: string } {
  const state = useRef<{ keys: Map<string, string>; next: number; turn?: string; seq: number } | null>(null)
  const botSeq = (row: BotChatRow) => (row.kind === 'message' && row.message.author === 'bot' ? row.message.seq : -Infinity)
  state.current ??= { keys: new Map(), next: 0, seq: Math.max(-Infinity, ...rows.map(botSeq)) }
  const s = state.current
  if (turn) s.turn = turn
  for (const row of rows) {
    if (row.kind !== 'message' || botSeq(row) <= s.seq) continue
    s.seq = row.message.seq
    if (s.turn && row.message.activationId === s.turn && !s.keys.has(row.message.id)) s.keys.set(row.message.id, `reply:${s.next++}`)
  }
  return { keys: s.keys, live: `reply:${s.next}` }
}

/**
 * How long a work's bubble stays after the work leaves the bot's list without its report having come: the report and the
 * list reach the window on their own, in either order, and the bubble waits for its report to take its place.
 */
export const WORK_LANDING_MS = 3000

/**
 * After a work posts a message (its report, or a question it waits on), how long before its bubble shows again while it
 * is still listed: a report is followed at once by the work leaving the list, and its bubble must not flash back between.
 */
export const WORK_AFTER_POST_MS = 1500

/** A live bubble of work the owner asked for: the work, and the key its bubble is drawn under. */
interface WorkBubble { item: BotWorkItem; key: string }

/**
 * The live bubbles of work the owner asked for (`items`, `workBubbleShown`), at the chat's end where its report will
 * land, and the keys of the messages that took one over (`keys`). Like `useReplyKeys`: a message of that work (or one
 * its result turn wrote for it, `forWork`) that
 * arrives after the chat first drew its rows, newer than every bot message before it, takes its bubble's key, so the
 * report is drawn in the bubble that stood for it. A work still listed after it posted (it asked a question and waits)
 * shows a bubble under a new key `WORK_AFTER_POST_MS` later. A work that left the list keeps its bubble up to
 * `WORK_LANDING_MS` for its report; one that already posted goes at once.
 */
function useWorkBubbles(rows: readonly BotChatRow[], items: readonly BotWorkItem[]): { keys: ReadonlyMap<string, string>; bubbles: WorkBubble[] } {
  const botSeq = (row: BotChatRow) => (row.kind === 'message' && row.message.author === 'bot' ? row.message.seq : -Infinity)
  // `next`: one counter for every bubble key, so a work that comes back (its computer was away) never reuses a key a
  // message already took.
  const state = useRef<{ seq: number; next: number; keys: Map<string, string>; work: Map<string, { item: BotWorkItem; key: string; goneAt?: number; postedAt?: number }> } | null>(null)
  state.current ??= { seq: Math.max(-Infinity, ...rows.map(botSeq)), next: 0, keys: new Map(), work: new Map() }
  const s = state.current
  const now = Date.now()
  for (const item of items) {
    const entry = s.work.get(item.id)
    if (entry) {
      entry.item = item
      delete entry.goneAt
    } else s.work.set(item.id, { item, key: `work:${s.next++}` })
  }
  for (const [id, entry] of s.work) if (!items.some((item) => item.id === id)) entry.goneAt ??= now
  for (const row of rows) {
    if (row.kind !== 'message' || botSeq(row) <= s.seq) continue
    s.seq = row.message.seq
    // A work's own message, or the reply its result turn wrote for it (`forWork`).
    const of = row.message.forWork ?? row.message.activationId
    const entry = of ? s.work.get(of) : undefined
    if (!entry || s.keys.has(row.message.id)) continue
    s.keys.set(row.message.id, entry.key)
    entry.key = `work:${s.next++}`
    entry.postedAt = now
  }
  // A work no longer listed that posted is done; one that did not gets its time to.
  for (const [id, entry] of s.work) if (entry.goneAt !== undefined && (entry.postedAt !== undefined || now - entry.goneAt >= WORK_LANDING_MS)) s.work.delete(id)
  const waits = (entry: { goneAt?: number; postedAt?: number }) => entry.goneAt !== undefined ? entry.goneAt + WORK_LANDING_MS
    : entry.postedAt !== undefined && now - entry.postedAt < WORK_AFTER_POST_MS ? entry.postedAt + WORK_AFTER_POST_MS : Infinity
  // What changes with time alone (a bubble kept for its report goes, one held after a post comes back) draws again then.
  const [, redraw] = useState(0)
  const waitsUntil = Math.min(Infinity, ...[...s.work.values()].map(waits))
  useEffect(() => {
    if (waitsUntil === Infinity) return
    const timer = setTimeout(() => redraw((n) => n + 1), Math.max(0, waitsUntil - Date.now()))
    return () => clearTimeout(timer)
  }, [waitsUntil])
  const shown = [...s.work.values()].filter((entry) => entry.postedAt === undefined || entry.goneAt !== undefined || now - entry.postedAt >= WORK_AFTER_POST_MS)
  return { keys: s.keys, bubbles: shown.map((entry) => ({ item: entry.item, key: entry.key })) }
}

/**
 * What each work bubble's line says now (`workBubbleLine`), by work id. A moment between two steps (the last one ended,
 * the next not begun) keeps the last step's words rather than falling back to "Working on …", so the line only ever
 * changes to say what the work does next.
 */
function useWorkLines(bubbles: readonly WorkBubble[]): ReadonlyMap<string, { text: string; waiting?: true }> {
  const select = useCallback((s: { activity: Record<string, BotChip>; statuses: Record<string, string> }) => bubbles.map(({ item }) => {
    const line = workBubbleLine(item, s.activity[item.id], s.statuses[item.id])
    const fallback = !line.waiting && !s.activity[item.id] && !s.statuses[item.id]?.trim()
    return [item.id, line.waiting ? 'waiting' : fallback ? 'fallback' : 'step', line.text].join('\u0000')
  }).join('\u0001'), [bubbles])
  const joined = useBotsStore(select)
  const last = useRef(new Map<string, string>())
  return useMemo(() => {
    const lines = new Map<string, { text: string; waiting?: true }>()
    for (const part of joined ? joined.split('\u0001') : []) {
      const [id, kind, text] = part.split('\u0000') as [string, string, string]
      if (kind === 'waiting') {
        last.current.delete(id)
        lines.set(id, { text, waiting: true })
        continue
      }
      if (kind === 'step') last.current.set(id, text)
      lines.set(id, { text: last.current.get(id) ?? text })
    }
    return lines
  }, [joined])
}

/** After a reply of the turn is posted, how long the turn waits before it shows typing again: most turns end with it. */
export const BOT_AFTER_REPLY_MS = 700

/**
 * A reply whose turn stopped before it finished (a Stop, a failure): what it had written, muted and marked stopped, as a
 * thread keeps a stopped reply. It is this window's only: never stored, never sent to the bot.
 */
function BotCutReply({ id, text, starts, expanded, onToggleExpand }: { id: string; text: string; starts: boolean; expanded?: boolean; onToggleExpand?(id: string, expanded: boolean): void }) {
  return <article className={`chat-participant-message from-agent bot-message bot-cut-reply${starts ? ' is-group-start' : ''}`}>
    <div className="bot-message-line">
      <div data-mousse="assistant-message" className="bot-bubble">
        <BotMessageFold id={id} measureKey={text} expanded={expanded} onToggle={onToggleExpand}>
          <BotMarkdown text={text} className="bot-markdown" />
        </BotMessageFold>
        <div className="bot-bubble-foot"><span className="bot-cut-mark" title="This reply stopped before it was finished, and was not sent.">Stopped</span></div>
      </div>
    </div>
  </article>
}

/**
 * The words beside the typing dots, held calm. `line` is what the turn does now (`botDoingLine`: only the bot's own
 * words), `turn` the chat turn it belongs to.
 * - The bot's own words show at once, and so does the first line of a turn.
 * - Once the turn has said what it does, a moment with nothing to say (its step ended, its reply not begun) keeps the
 *   last words: the line never falls back to the dots alone in between.
 */
function useDoingLine(turn: string | undefined, line: { text: string; own?: true; idle?: true }): string {
  const [shown, setShown] = useState(() => ({ turn, text: line.text, idle: Boolean(line.idle), at: Date.now() }))
  const sameTurn = shown.turn === turn
  const keep = sameTurn && Boolean(line.idle) && !shown.idle
  const text = keep ? shown.text : line.text
  const idle = keep ? shown.idle : Boolean(line.idle)
  const atOnce = !sameTurn || Boolean(line.own)
  useLayoutEffect(() => {
    if (sameTurn && shown.text === text) return
    const show = () => setShown({ turn, text, idle, at: Date.now() })
    const wait = atOnce ? 0 : shown.at + DOING_HOLD_MS - Date.now()
    if (wait <= 0) return show()
    const timer = setTimeout(show, wait)
    return () => clearTimeout(timer)
  }, [turn, text, idle, atOnce, sameTurn, shown])
  // A new turn's first line and the bot's own words are drawn in this render, not the next.
  return atOnce ? text : shown.text
}

/** One rise and fall of the dots, and of the status's shimmer. */
const TYPING_CYCLE_MS = 1200
/** Each dot starts this long after the one before it. */
const TYPING_DOT_STEP_MS = 150
/** One dot's rise and fade; it peaks 30% into its cycle. */
const TYPING_DOT: Keyframe[] = [
  { offset: 0, opacity: 0.35, transform: 'none', easing: 'ease-in-out' },
  { offset: 0.3, opacity: 0.9, transform: 'translateY(-2px)', easing: 'ease-in-out' },
  { offset: 0.6, opacity: 0.35, transform: 'none', easing: 'ease-in-out' },
  { offset: 1, opacity: 0.35, transform: 'none' },
]

/**
 * The status's shimmer: a bright copy of the words, seen through a soft band (`.bot-typing-glint`, as wide as the words,
 * its mask bright in its middle), crosses them once a cycle: the band moves from one width left of them to one width
 * right, and the copy inside it the other way, so its letters stay on the words'. Its middle reaches the words' first
 * letter a quarter into its cycle and their end three quarters in. Both are transforms, run by the compositor.
 */
const TYPING_GLINT: Keyframe[] = [
  { offset: 0, transform: 'translateX(-100%)', easing: 'linear' },
  { offset: 1, transform: 'translateX(100%)' }
]
const TYPING_GLINT_COPY: Keyframe[] = [
  { offset: 0, transform: 'translateX(100%)', easing: 'linear' },
  { offset: 1, transform: 'translateX(-100%)' }
]
/**
 * When the shimmer starts, so the band reaches the words as the wave would: the last dot peaks 30% into its cycle, and
 * the words begin about one dot step after it (the gap after the dots). The band's middle reaches them a quarter into
 * its own cycle.
 */
const TYPING_SHIMMER_DELAY_MS = 2 * TYPING_DOT_STEP_MS + 0.3 * TYPING_CYCLE_MS + TYPING_DOT_STEP_MS - 0.25 * TYPING_CYCLE_MS

/**
 * The typing dots move smoothly, every frame, on the compositor (opacity and transform only). They are Web Animations
 * rather than a CSS loop for the reason Turning gives (lib/turning.tsx): a repeating CSS animation wakes the main thread
 * at every iteration because React listens for `animationiteration`. The status's shimmer is transforms too. With
 * Animation speed Off or reduced motion all of it stays still, and the words are plain; so is a row held unseen under
 * a reply (`hold`).
 */
function TypingDots({ status, still: hold = false }: { status: string; still?: boolean }) {
  const dotsRef = useRef<HTMLSpanElement>(null)
  const glintRef = useRef<HTMLSpanElement>(null)
  const bubbleRef = useRef<HTMLSpanElement>(null)
  const still = useMotionScale() === 0 || hold
  const shimmerAnimations = useAppStore((state) => state.shimmerAnimations)
  const showShimmer = !still && shimmerAnimations && Boolean(status)
  useLayoutEffect(() => {
    if (still) return
    const dots = Array.from(dotsRef.current?.children ?? [])
    const animations = dots.flatMap((dot, at) => typeof dot.animate === 'function'
      ? [dot.animate(TYPING_DOT, { duration: TYPING_CYCLE_MS, delay: at * TYPING_DOT_STEP_MS, iterations: Infinity })]
      : [])
    return () => animations.forEach((animation) => animation.cancel())
  }, [still])
  useLayoutEffect(() => {
    const glint = glintRef.current
    const copy = glint?.firstElementChild
    if (!showShimmer || !glint || !copy || typeof glint.animate !== 'function') return
    const timing: KeyframeAnimationOptions = { duration: TYPING_CYCLE_MS, delay: TYPING_SHIMMER_DELAY_MS, iterations: Infinity, fill: 'backwards' }
    const shimmer = [glint.animate(TYPING_GLINT, timing), copy.animate(TYPING_GLINT_COPY, timing)]
    // On the dots' clock, so the wave that crosses them runs on into the words. Dots started in this same frame have no
    // start time yet: all of them then start together.
    const lead = dotsRef.current?.firstElementChild?.getAnimations?.()[0]
    if (lead?.startTime !== null && lead?.startTime !== undefined) for (const animation of shimmer) animation.startTime = lead.startTime
    return () => shimmer.forEach((animation) => animation.cancel())
  }, [showShimmer])
  // Paused, all together so the wave stays in step, while the bubble is scrolled out of view or the window is hidden.
  useLayoutEffect(() => {
    const bubble = bubbleRef.current
    if (still || !bubble || typeof bubble.getAnimations !== 'function') return
    return watchOffscreen(bubble, (offscreen) => {
      for (const animation of bubble.getAnimations({ subtree: true })) {
        if (offscreen) animation.pause()
        else animation.play()
      }
    })
  }, [still, showShimmer])
  return <span ref={bubbleRef} className={`bot-typing-row${still ? ' is-still' : ''}`}>
    <span ref={dotsRef} className="bot-typing-dots" aria-hidden><i /><i /><i /></span>
    {status && <span className="bot-typing-status">
      {status}
      {showShimmer && <span ref={glintRef} className="bot-typing-glint" aria-hidden><span>{status}</span></span>}
    </span>}
  </span>
}

/**
 * A bot's chat (bot-ui §4.4), as a one-to-one messenger: the header with its face, its name and its presence ("typing…",
 * "busy with 2 things", which opens its work, "free"); the owner's bubbles on the right and the bot's on the left, each
 * with its time; quiet lines for work it started and asks answered; a typing bubble while its chat turn runs; the files
 * it names, opened in the Files pane; Read aloud and Reply beside text selected in a message, as in a thread; and the
 * thread composer without a thread's run settings: text, emoji, attach (also by dropping or pasting), dictation (also
 * while it works), and send or Stop.
 */
/** The face's pose while voice chat runs; null keeps the bot's own state (starting, muted). */
function voiceFaceState(state: VoiceSessionState | null): BotFaceState | null {
  if (state === 'listening' || state === 'hearing') return 'listening'
  if (state === 'thinking' || state === 'speaking') return state
  return null
}

/** Why a bot chat's `#` row can't be picked: the short line of `botThreadRefusal`. */
const botTagRefusal = (threadId: string): string | null => botThreadRefusal(threadId)?.row ?? null

export function BotChatView({ bot }: { bot: BotSummary }) {
  const chat = useBotsStore((s) => s.chats[bot.id])
  const load = useBotsStore((s) => s.chatLoad[bot.id])
  const pending = useBotsStore((s) => s.pending[bot.id] ?? EMPTY)
  const unsent = useBotsStore((s) => s.unsent)
  const retrySend = useCallback((bubbleId: string) => void useBotsStore.getState().retryUnsent(bot.id, bubbleId), [bot.id])
  const happy = useBotsStore((s) => s.happy[bot.id])
  const storedDraft = useBotsStore((s) => s.drafts[bot.id] ?? '')
  const pasted = usePastedBotSecret(bot, storedDraft)
  const draft = pasted.draft
  const references = useBotsStore((s) => s.references[bot.id]) ?? NO_REFERENCES
  const attachments = useBotsStore((s) => s.attachments[bot.id])
  const replying = useBotsStore((s) => s.replyingTo[bot.id])
  const memoryOpen = useBotsStore((s) => (s.memoryOpen?.botId === bot.id ? s.memoryOpen : null))
  // Another bot's error stays with that bot's chat.
  const error = useBotsStore((s) => (s.errorBotId === bot.id ? s.error : null))
  const store = useBotsStore.getState
  // A bot of another computer (`lives`): chat with files, its questions, Stop and read state; what it is set up with,
  // its files pane, applets and its browser stay on its computer. While that computer is offline its chat is the copy kept here, read only.
  const remote = Boolean(bot.lives)
  const unreachable = Boolean(bot.lives?.offline)
  // About, Resume and the rest of its setup: always for this computer's bots; for a bot of another computer only with
  // Full bot access there while that computer is reached (`botSetupBlock`).
  const canSetup = !botSetupBlock(bot)
  // `/secform` in this chat: the open form's fields, and the chips of what was shared with the bot.
  const [secform, setSecform] = useState<SecformField[] | null>(null)
  const secretsClient = useMemo(() => createSecretsClient(window.mousse?.platformRequest), [])
  // A bot of another computer keeps them there: read and revoked through it, by the bot's qualified id.
  const sharesSource = useMemo<SecretSharesSource | null>(() => (remote
    ? { list: () => botsClient().secretShares(bot.id), revoke: (shareId) => botsClient().revokeSecretShare(bot.id, shareId) }
    : bot.homeThreadId ? threadSharesSource(bot.homeThreadId, secretsClient) : null), [remote, bot.id, bot.homeThreadId, secretsClient])
  const secretShares = useSecretSharesFrom(sharesSource)
  useEffect(() => {
    setSecform(null)
    const open = (event: Event): void => {
      const detail = (event as CustomEvent<{ botId: string; fields: SecformField[] }>).detail
      if (detail?.botId === bot.id) setSecform(detail.fields)
    }
    window.addEventListener(SECFORM_OPEN_EVENT, open)
    return () => window.removeEventListener(SECFORM_OPEN_EVENT, open)
  }, [bot.id])
  const transcript = useRef<HTMLDivElement>(null)
  useReclampOpenTools(transcript)
  const messages = chat?.messages ?? EMPTY
  // The chat's own turn: its typing bubble and Stop. Work beside it is in the header's list, and the chat stays free.
  const working = !unreachable && Boolean(bot.chat)
  const offline = working && bot.chat?.offline === true
  const typing = working && !offline
  const turn = bot.chat?.activationId
  const status = useBotsStore((s) => (turn ? s.statuses[turn] : undefined))
  const lastSeq = messages.at(-1)?.seq
  const firstId = messages[0]?.id
  const files = attachments ?? NO_FILES
  // The rows: messages, and quiet lines for work started and asks answered; what replies left on the owner's messages.
  // The lines of the owner's `/` commands go among them by time; they are this window's only, never the bot's. So are
  // the words of replies whose turn stopped before they were finished (botLiveReplies.ts).
  const notes = useBotsStore((s) => s.notes[bot.id] ?? NO_NOTES)
  const cuts = useBotCutReplies(bot.id)
  // A usage pause that still holds is said once, on the paused line above the composer (with its Resume); its chat line
  // shows only once the pause is over, quietly, as what happened.
  const resumeOn = useMemo(() => liveResumeLine(messages, { state: bot.state }), [messages, bot.state])
  const pauseLine = resumeOn ? messages.find((message) => message.id === resumeOn)?.error?.text : undefined
  const hiddenWatchers = useMemo(() => {
    const ids = new Set(bot.watchers?.map((item) => item.id))
    for (const message of messages) {
      for (const card of message.cards ?? []) {
        if (card.type === 'watcher' && card.result) ids.add(card.watcherId)
      }
    }
    return ids
  }, [bot.watchers, messages])
  const { rows, marks } = useMemo(() => {
    const shaped = chatRows(resumeOn ? messages.filter((message) => message.id !== resumeOn) : messages, bot.name, (message) => (message.ask ? askAnswerLine(message.ask, message.kind === 'notice') : undefined), hiddenWatchers)
    const lines = cuts.length ? [...notes, ...cuts.map((cut) => ({ id: cut.id, at: cut.at, text: cut.text, cut: true as const }))].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)) : notes
    return { rows: withNotes(shaped.rows, lines), marks: shaped.marks }
  }, [messages, resumeOn, bot.name, notes, cuts, hiddenWatchers])
  // A bot of another computer sends no change events here: its chips are read again when a chip's line arrives (shared
  // from another window or device) and when its computer is back.
  const shareLines = useMemo(() => rows.map((row) => (row.kind === 'system' ? row.secretShare : undefined)).filter(Boolean).join(' '), [rows])
  const refreshShares = secretShares.refresh
  useEffect(() => {
    if (remote && !unreachable && shareLines) refreshShares()
  }, [remote, unreachable, shareLines, refreshShares])
  // The sent rows and the messages on their way, in one run of groups (a quiet line ends a group), with the day lines.
  const shown = useMemo<BotChatRow[]>(() => (pending.length ? [...rows, ...pending.map((message) => ({ kind: 'message' as const, message }))] : rows), [rows, pending])
  const places = useMemo(() => placeMessages(shown.map((row, index) => (row.kind === 'message' ? { author: senderOf(row.message), at: row.message.at, sending: index >= rows.length } : { author: row.cut ? 'bot' : 'system', at: row.at }))), [shown, rows.length])
  // Only the newest rows are drawn (botChatWindow.ts). `from`: the first row drawn while the reader is away from the
  // end; without it, the newest rows. `revealOlder`: a page asked for at the window's top shows once it arrives.
  const [from, setFrom] = useState<string | undefined>(undefined)
  const start = windowStart(shown, from)
  const firstShown = shown[start] ? rowKey(shown[start]!) : undefined
  const revealOlder = useRef(false)
  const shownRef = useRef(shown)
  shownRef.current = shown
  const fromRef = useRef(from)
  fromRef.current = from
  // Runs of messages from the owner's other bots, each folded behind one quiet line until the owner opens it
  // (`botExchanges`); the open ones by their first message's id.
  const exchanges = useMemo(() => botExchanges(shown, places), [shown, places])
  const exchangeAt = useMemo(() => new Map(exchanges.flatMap((exchange) => Array.from({ length: exchange.end - exchange.start }, (_, offset) => [exchange.start + offset, exchange] as const))), [exchanges])
  const exchangeAtRef = useRef(exchangeAt)
  exchangeAtRef.current = exchangeAt
  const [openExchanges, setOpenExchanges] = useState<ReadonlySet<string>>(() => new Set())
  const toggleExchange = useCallback((id: string) => setOpenExchanges((open) => {
    const next = new Set(open)
    if (!next.delete(id)) next.add(id)
    return next
  }), [])
  // Long messages opened or folded with "Show more" / "Show less", keyed by message id so the choice survives
  // re-renders, streaming and windowing. Bot replies newer than the chat's last message when it was first read in this
  // view start expanded, and fold again only when you leave and come back. Both start over for another bot (the view
  // is not always keyed by it).
  // The last message is read once, from the chat as read from the bot: one put here before that (a push, a send) does not count.
  const firstExpansion = (): BotExpansion => ({ botId: bot.id, initialSeq: chat?.loaded ? (messages.at(-1)?.seq ?? -1) : null, overrides: NO_OVERRIDES })
  const [expansion, setExpansion] = useState(firstExpansion)
  let expanding = expansion.botId === bot.id ? expansion : firstExpansion()
  if (expanding.initialSeq === null && chat?.loaded) expanding = { ...expanding, initialSeq: messages.at(-1)?.seq ?? -1 }
  if (expanding !== expansion) setExpansion(expanding)
  const { overrides: expandedOverrides, initialSeq } = expanding
  const isExpanded = (message: Pick<BotChatMessage, 'id' | 'author' | 'seq'>) => expandedOverrides.get(message.id) ?? (message.author === 'bot' && initialSeq !== null && message.seq > initialSeq)
  const setMessageExpanded = useCallback((id: string, open: boolean) => setExpansion((prev) => (
    prev.overrides.get(id) === open ? prev : { ...prev, overrides: new Map(prev.overrides).set(id, open) }
  )), [])
  useLayoutEffect(() => {
    if (!revealOlder.current || !firstId) return
    revealOlder.current = false
    if (shown[0]) setFrom(rowKey(shown[0]))
  }, [firstId, shown])
  // A quote's message above the window is drawn, with every row after it; one in a folded run opens its run.
  useEffect(() => {
    const release = holdBotNavigation(bot.id)
    revealers.set(bot.id, (id) => {
      const rows = shownRef.current
      const index = rowIndex(rows, id)
      if (index >= 0 && index < windowStart(rows, fromRef.current)) setFrom(rowKey(rows[index]!))
      const folded = exchangeAtRef.current.get(index)
      if (folded) setOpenExchanges((open) => (open.has(folded.id) ? open : new Set(open).add(folded.id)))
    })
    return () => {
      revealers.delete(bot.id)
      // Leaving the chat stops a landing still loading or drawing there.
      release()
    }
  }, [bot.id])
  // A link to one of this chat's messages (a relayed answer's Open in chat) lands on it once the chat is drawn.
  useEffect(() => {
    const land = () => {
      const id = takeBotMessage(bot.id)
      if (id) void showMessage(bot.id, id)
    }
    land()
    return onBotMessageRequest(land)
  }, [bot.id])
  // The message each reply answers, for how long its work took.
  const byId = useMemo(() => new Map(messages.map((message) => [message.id, message])), [messages])
  // The docked preview and side panel share the bot's browser.
  // A bot of another computer's too: watched from here at Use, taken over at Full (`botSetupBlock`).
  const browser = useBotBrowser(bot.id)
  const homeThreadId = bot.homeThreadId
  // A bot of this computer shares one tab list with its owner (its in-app tabs, as its side panel shows them): the
  // preview shows while one of them has a page, or while a run of the bot works in its browser. Any other bot's (another
  // computer's, or one working in its browser without a window) shows while its browser is open, as a thread's does.
  const profileId = useAppStore((s) => s.profileId)
  const native = botHasNativeBrowser(bot, browser, profileId)
  const browserWorking = Boolean(browser?.open)
  const previewTab = useAppStore((s) => (native && homeThreadId ? botPreviewTab(s.browserTabs, homeThreadId, s.browserActiveTabByThread[homeThreadId], browserWorking)?.id : undefined))
  const browserShown = (native ? previewTab !== undefined : browserWorking) && !unreachable
  // Its pages: the in-app tabs of a bot of this computer, else the pages its browser lists.
  const nativePages = useAppStore((s) => (homeThreadId ? botBrowserTabs(s.browserTabs, homeThreadId).map((tab) => tab.id).join('\n') : ''))
  const browserPages = useMemo(() => [...(nativePages ? nativePages.split('\n') : []), ...(browser?.tabs ?? []).map((page) => page.id)], [nativePages, browser?.tabs])
  // The side panel docked beside the chat pane: the browser, the bot's files, Agent settings (BotSidePanel.tsx). The
  // bot's browser in use is one of its tabs.
  const side = useBotSidePanel(bot.id, browserShown, browserPages)
  // A bot of another computer has no files folder here.
  const filesFolder = useMemo(() => (remote ? null : botFilesFolder(messages, bot.id)), [messages, bot.id, remote])
  // A file a chip opened, in the side panel's Files view, and how many times one was opened: opened again, it is read
  // again (a newer copy of a bot of another computer's file takes the same place here).
  const [file, setFile] = useState<string | null>(null)
  const [fileOpened, setFileOpened] = useState(0)
  // An applet opened beside the chat, from its name.
  const [appletOpen, setAppletOpen] = useState<BotOpenApplet | null>(null)
  useEffect(() => { setAppletOpen(null) }, [bot.id])
  const openApplet = useCallback((applet: BotOpenApplet) => setAppletOpen(applet), [])
  const livesOn = bot.lives?.name
  const appletsRemote = useMemo(() => (livesOn !== undefined ? { computer: livesOn, offline: unreachable } : undefined), [livesOn, unreachable])
  // An action on a file that the computer refused ("Can't find notes.md…") is said above the composer.
  const fileFailed = useCallback((text: string) => useBotsStore.setState({ error: text, errorBotId: bot.id }), [bot.id])
  // A chip's click: a file shows in the side panel's Files view, a folder opens in the file manager, one that is gone
  // is said.
  const showSide = side.show
  const openFile = useCallback((path: string) => fileActions.open(path, (shown) => {
    setFile(shown)
    setFileOpened((count) => count + 1)
    showSide('files')
  }, fileFailed), [fileFailed, showSide])
  const composerArea = useRef<HTMLDivElement>(null)
  // A bot of another computer: whether this chat is allowed for bots here ("Allow for this chat"), as this computer says.
  const chatGrant = useChatGrant(bot.id, remote, !unreachable)
  const setGrant = chatGrant.set
  const endGrant = useCallback(async () => {
    try {
      setGrant(await botsClient().grantEnd(bot.id))
    } catch (cause) {
      useBotsStore.setState({ error: errorText(cause), errorBotId: bot.id })
    }
  }, [bot.id, setGrant])
  // Work the owner asked for runs beside the chat: each shows a live bubble at the chat's end until its report takes its
  // place (`useWorkBubbles`). Nothing works on a computer that is away.
  const ownerWork = useMemo(() => (unreachable ? [] : (bot.work ?? []).filter(workBubbleShown)), [bot.work, unreachable])
  // Work the owner's answer set going again: it starts no chat turn, so the chat says the work carries on until it posts;
  // its live bubble says so when it has one.
  const resumedItem = useMemo(() => resumedWork(messages, bot.work), [messages, bot.work])
  const resumed = resumedItem && !ownerWork.some((item) => item.id === resumedItem.id) ? resumedItem : undefined

  // A bot of another computer: its chat streams to this window while it shows it.
  useEffect(() => {
    if (!remote) return
    store().focusRemote(bot.id, true)
    return () => store().focusRemote(bot.id, false)
  }, [bot.id, remote, store])
  // Its computer went offline, or lowered this one to Use: About stays, read only (`BotAboutPanel`). Memory is read at
  // Use (its Edit and Forget grey), so it closes only when its computer is offline and can't be read.
  useEffect(() => {
    if (unreachable && store().memoryOpen?.botId === bot.id) useBotsStore.setState({ memoryOpen: null })
  }, [unreachable, store, bot.id])
  // This window shows the bot's chat: its replies only sound while it is on screen.
  useEffect(() => {
    void window.mousse.app.setViewedBot?.(bot.id)?.catch(() => undefined)
    return () => { void window.mousse.app.setViewedBot?.(null)?.catch(() => undefined) }
  }, [bot.id])
  useEffect(() => {
    const readVisible = (): void => {
      if (lastSeq !== undefined && document.visibilityState === 'visible' && document.hasFocus()) store().markRead(bot.id)
    }
    readVisible()
    window.addEventListener('focus', readVisible)
    document.addEventListener('visibilitychange', readVisible)
    return () => {
      window.removeEventListener('focus', readVisible)
      document.removeEventListener('visibilitychange', readVisible)
    }
    // A computer back from offline is told what was read while it was away.
  }, [bot.id, lastSeq, store, unreachable])

  // New messages keep the end in view; a page loaded above keeps the reader where they were. A message the owner sends
  // from here always goes to the end, as in a messenger.
  // Scrolled up, a new message from the bot leaves the reader where they are; Go to latest shows while scrolled up, and
  // says New message once one has come in. `heading`: on the way to the end after Go to latest, so the smooth scroll's
  // own steps don't bring the button back. `top`: where the last scroll left it. `landing`: Find is taking the reader to
  // a match, which may first have to be drawn; until it is there, a scroll that still finds the end (a write of the
  // reply's follow, a frame before) does not make the chat follow it again and pull the reader back.
  const anchor = useRef<{ firstId?: string; lastSeq?: number; height: number; atEnd: boolean; sent: number; heading?: boolean; top?: number; landing?: boolean }>({ height: 0, atEnd: true, sent: 0 })
  const [unseen, setUnseen] = useState(false)
  const [away, setAway] = useState(false)
  useLayoutEffect(() => {
    const element = transcript.current
    if (!element) return
    const held = anchor.current
    const sent = pending.length > held.sent
    if (sent) {
      held.atEnd = true
      setAway(false)
      setUnseen(false)
    }
    // A new reply from the bot: at the end, the chat follows it, but stops at its start when it is taller than the view.
    const newest = messages.at(-1)
    const replied = held.lastSeq !== undefined && lastSeq !== undefined && lastSeq > held.lastSeq && newest?.author === 'bot'
    if (held.firstId && firstShown !== held.firstId && !held.atEnd) element.scrollTop += element.scrollHeight - held.height
    else if (held.atEnd && followTo(element, replied && !sent ? element.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(newest!.id)}"]`) : null)) {
      held.atEnd = false
      setAway(true)
    } else if (!held.atEnd && replied) setUnseen(true)
    anchor.current = { firstId: firstShown, lastSeq, height: element.scrollHeight, atEnd: held.atEnd, sent: pending.length, heading: held.heading, top: held.top, landing: held.landing }
  }, [firstShown, lastSeq, messages, pending.length, working, offline, replying?.id])
  useEffect(() => {
    anchor.current = { lastSeq: anchor.current.lastSeq, height: 0, atEnd: true, sent: anchor.current.sent }
    setUnseen(false)
    setAway(false)
  }, [bot.id])
  // A run of other bots' messages or a long message opened or folded moves the end without a scroll: whether the reader
  // is still at it is read again, so the chat does not pull them to the end while they read what they opened there.
  const foldsSeen = useRef({ openExchanges, expandedOverrides })
  useLayoutEffect(() => {
    const element = transcript.current
    if (!element || (foldsSeen.current.openExchanges === openExchanges && foldsSeen.current.expandedOverrides === expandedOverrides)) return
    foldsSeen.current = { openExchanges, expandedOverrides }
    const held = anchor.current
    held.atEnd = !held.landing && element.scrollHeight - element.scrollTop - element.clientHeight < 40
    held.height = element.scrollHeight
    if (!held.heading) setAway(!held.atEnd)
  }, [openExchanges, expandedOverrides])
  // Anything that changes size after it is drawn (approval cards below the chat narrowing it, an image or applet loading
  // in a message) moves the end without a scroll: a reader at the end stays there, one who scrolled up stays put. A fold
  // the reader opens themselves (a `details` group, such as expired action reviews) is read as the folds above are: they
  // stay where they opened it.
  useLayoutEffect(() => {
    const element = transcript.current
    if (!element || typeof ResizeObserver === 'undefined') return
    let opening = 0
    const opened = (event: Event) => {
      if (!(event.target instanceof Element) || !event.target.closest('summary')) return
      // The fold draws in the next frame; a click that changed no size stops counting a frame later.
      cancelAnimationFrame(opening)
      opening = requestAnimationFrame(() => { opening = requestAnimationFrame(() => { opening = 0 }) })
    }
    element.addEventListener('click', opened, true)
    const sizes = new ResizeObserver(() => {
      const held = anchor.current
      if (opening) {
        cancelAnimationFrame(opening)
        opening = 0
        held.atEnd = !held.landing && element.scrollHeight - element.scrollTop - element.clientHeight < 40
        held.height = element.scrollHeight
        if (!held.heading) setAway(!held.atEnd)
        return
      }
      if (!held.atEnd || held.landing) return
      if (element.scrollHeight - element.scrollTop - element.clientHeight >= 1) element.scrollTop = element.scrollHeight
      held.height = element.scrollHeight
    })
    sizes.observe(element)
    for (const child of element.children) sizes.observe(child)
    const rows = new MutationObserver((changes) => {
      for (const change of changes) {
        change.addedNodes.forEach((node) => { if (node instanceof Element) sizes.observe(node) })
        change.removedNodes.forEach((node) => { if (node instanceof Element) sizes.unobserve(node) })
      }
    })
    rows.observe(element, { childList: true })
    return () => { element.removeEventListener('click', opened, true); cancelAnimationFrame(opening); rows.disconnect(); sizes.disconnect() }
  }, [])
  const toEnd = () => {
    const element = transcript.current
    if (element?.scrollTo) element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' })
    else if (element) element.scrollTop = element.scrollHeight
    anchor.current.atEnd = true
    anchor.current.heading = true
    setUnseen(false)
    setAway(false)
  }
  // A pinned line hides while its full message is on screen, so it never shows twice.
  const pinned = useMemo(() => pinnedOf(messages, bot), [messages, bot])
  // Retry sits on the newest failed chat turn only, while nothing the owner wrote came after it.
  const retryOn = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]!
      if (message.author === 'owner') return ''
      if (message.kind === 'error' && botRetryOf(messages, message)) return message.id
    }
    return ''
  }, [messages])
  const [onScreen, setOnScreen] = useState('')
  const measure = useCallback(() => {
    const element = transcript.current
    if (!element) return
    const view = element.getBoundingClientRect()
    const shown = pinned.filter((item) => {
      const box = item.id ? element.querySelector(`[data-message-id="${CSS.escape(item.id)}"]`)?.getBoundingClientRect() : undefined
      return box && box.bottom > view.top + 24 && box.top < view.bottom - 24
    }).map((item) => item.kind).join(' ')
    setOnScreen(shown)
  }, [pinned])
  useLayoutEffect(measure, [measure, messages.length, pending.length])
  const pinnedOff = pinned.filter((item) => !onScreen.split(' ').includes(item.kind))
  // Find in chat: a match shown stops the chat following its end, as a scroll up does.
  const scrollToFound = useMemo(() => botMessageScroller(bot.id), [bot.id])
  const find = useBotChatFind({
    botId: bot.id,
    rows: shown,
    transcript,
    hasMore: Boolean(chat?.hasMore),
    // The chat draws only its newest rows: a match further back is drawn first, then scrolled to.
    scrollToMessage: scrollToFound,
    onNavigate: () => {
      anchor.current.atEnd = false
      anchor.current.heading = false
      anchor.current.landing = true
    },
    onLanded: () => { anchor.current.landing = false }
  })

  const homeNode = bot.lives?.node
  const homeName = bot.lives?.name
  const home = useMemo(() => (homeNode && homeName ? { node: homeNode, name: homeName } : undefined), [homeNode, homeName])
  const act = useCallback((action: NonNullable<BotError['action']>) => {
    // A bot of another computer runs on that computer's providers: Sign in and Set up open its Providers there.
    if (home && (action.kind === 'sign_in' || action.kind === 'open_providers')) openProvidersThere(home)
    // Sign in opens the card of the owner's provider entry the bot would run on; Set up opens the list.
    else if (action.kind === 'sign_in' && action.instanceId) openProvider(action.instanceId)
    else if (action.kind === 'sign_in' || action.kind === 'open_providers') openSettingsSection('providers')
    // A picked model that can't run (#673): About opens at its model rows (a bot of another computer's, which says why
    // they can't be changed from here at Use).
    else if (action.kind === 'pick_model') useBotsStore.setState({ aboutOpen: true, aboutFocus: 'runs-on' })
    else void store().resume(bot.id)
  }, [bot.id, home, store])
  const retry = useCallback(() => { if (retryOn) void store().retry(bot.id, retryOn) }, [bot.id, retryOn, store])
  // Reply on a message: its quote goes above the composer, which takes the focus.
  const reply = useCallback((message: BotChatMessage) => {
    store().setReplyingTo(bot.id, quoteOf(message))
    window.requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.bot-input-area textarea')?.focus())
  }, [bot.id, store])
  // Up in an empty composer brings back the owner's last message, as in a thread.
  const lastPrompt = () => [...pending, ...messages].reverse().find((message) => message.author === 'owner' && message.text)?.text
  // The preview steps through every picture of this chat that has loaded, read only when one opens.
  const chatImages = () => botChatImages([...messages, ...pending], botFileImageUrl, remote, (path, messageId, pictures) => {
    const ref = remoteBotPictureRef(bot.id, path, messageId)
    // As the bytes its message names: a file written again at the same place is another picture.
    const hash = ref ? asPictureInfo(pictures?.[ref])?.hash : undefined
    const url = ref ? remoteBotPictureUrl(bot.id, ref, hash) : undefined
    // The chat shows a drawing of it as wide as its box; the preview reads the picture as its file is.
    return ref && url ? { id: remoteBotPictureId(ref, hash), url, original: () => remoteBotOriginalUrl(bot.id, ref, hash) } : undefined
  }, (messageId, src) => {
    const url = webPictureUrl({ kind: 'bot', id: bot.id }, messageId, src)
    return url ? { id: botWebPictureId(messageId, src), url, original: () => botWebOriginalUrl(bot.id, messageId, src) } : undefined
  })
  const composerField = useCallback(() => document.querySelector<HTMLTextAreaElement>('.bot-input-area textarea'), [])
  // The typing bubble is the bot's next message: it joins the group of the bot's message right above it.
  const last = shown.at(-1)
  const typingStarts = !((last?.kind === 'message' && last.message.author === 'bot') || (last?.kind === 'system' && last.cut))
  // The reply the chat's turn is writing takes the typing bubble's place, and the end stays in view as it grows.
  const writing = useHasBotLiveReply(bot.id)
  // What the bot says it is doing now, beside its typing dots; nothing of Mousse's own.
  const doing = useDoingLine(turn, botDoingLine({ status }))
  // The turn's live bubble is drawn as the bot message it becomes, under the key its message takes over.
  const replyKeys = useReplyKeys(shown, turn)
  const live = useMemo<BotLive>(() => ({ offline, doing }), [offline, doing])
  const liveMessage = useMemo<BotChatMessage>(() => ({ id: replyKeys.live, seq: -1, at: '', author: 'bot', kind: 'text', text: '', chips: [], ...(turn ? { activationId: turn } : {}) }), [replyKeys.live, turn])
  // A reply of the turn just posted: typing shows again only if the turn still works a moment later.
  const posted = !writing && turn && last?.kind === 'message' && last.message.author === 'bot' && last.message.activationId === turn ? last.message.id : undefined
  const [quietDone, setQuietDone] = useState<string>()
  useEffect(() => {
    if (!posted) return
    const timer = setTimeout(() => setQuietDone(posted), BOT_AFTER_REPLY_MS)
    return () => clearTimeout(timer)
  }, [posted])
  // The live bubbles of work the owner asked for, and what each says now.
  const work = useWorkBubbles(shown, ownerWork)
  const workLines = useWorkLines(work.bubbles)
  // While a work bubble shows, it is the chat's one sign that the bot is working, whichever turn started that work: a
  // chat turn running beside it (the one that handed the request over, or a later one for the owner's next message)
  // shows no typing of its own, only its reply's words once it writes them.
  const workShows = work.bubbles.length > 0
  const liveShown = (writing || (working && !workShows) || offline) && (!posted || quietDone === posted)
  // A growing bubble keeps the end in view while the reader is there, up to its own start (`followTo`): from there they
  // read on themselves, and Go to latest takes them to the end.
  const followEnd = useCallback((article: HTMLElement | null) => {
    const element = transcript.current
    if (!element || !anchor.current.atEnd) return
    if (followTo(element, article)) {
      anchor.current.atEnd = false
      setAway(true)
    }
    anchor.current.height = element.scrollHeight
  }, [])
  // Each bubble's message and live state, kept while unchanged so its bubble does not draw again.
  const workLive = useRef(new Map<string, { message: BotChatMessage; live: BotLive }>())
  const workShown = work.bubbles.map(({ item, key }) => {
    const line = workLines.get(item.id) ?? workBubbleLine(item, undefined, undefined)
    const held = workLive.current.get(key)
    if (held && held.live.doing === line.text && Boolean(held.live.waiting) === Boolean(line.waiting)) return { key, ...held }
    const next = {
      message: held?.message ?? { id: key, seq: -1, at: '', author: 'bot' as const, kind: 'text' as const, text: '', chips: [], activationId: item.id },
      live: { offline: false, doing: line.text, work: true as const, ...(line.waiting ? { waiting: true as const } : {}) }
    }
    workLive.current.set(key, next)
    return { key, ...next }
  })
  for (const key of workLive.current.keys()) if (!workShown.some((bubble) => bubble.key === key)) workLive.current.delete(key)
  // The face and the name open Agent settings in the side panel, and close it there.
  const toggleAbout = () => (side.open && side.view === 'settings' ? side.close() : side.show('settings'))
  const pictureActions = useCallback((image: LightboxImage) => <BotPictureActions image={image} />, [])
  // `/` commands: the list follows what is typed; after `/model` it offers the bot's slots and models, read once.
  const modelInfo = useBotsStore((s) => s.modelInfo[bot.id])
  const wantsModels = /^\/model\s/i.test(draft)
  useEffect(() => { if (wantsModels && !modelInfo && canSetup) void store().loadModelInfo(bot.id) }, [wantsModels, modelInfo, bot.id, store, canSetup])
  // A bot of another computer at Use there, or that computer offline: the commands that set it up show greyed, saying why.
  const setupBlocked = botSetupBlock(bot)
  const commandSuggestions = useCallback((input: string) => botCommandSuggestions(input, {
    ...(modelInfo?.custom ? { custom: modelInfo.custom } : {}),
    slotModels: slotModels(modelInfo),
    ...(modelInfo?.providers ? { providers: modelInfo.providers } : {}),
    ...(modelInfo?.imageProviders ? { imageProviders: modelInfo.imageProviders } : {}),
    ...(setupBlocked ? { setupBlocked } : {})
  }), [modelInfo, setupBlocked])
  // `@` tags the owner's other bots on this computer, the ones this bot can message (`bot_list`): the message carries
  // each tag, so the bot reads exactly which one the owner means.
  const ownBots = useBotsStore((s) => s.bots)
  const botNode = bot.lives?.node
  // This window knows the local bot's peers. For a remote chat it only knows the bots on that chat's computer.
  // A bot of this computer also offers the bots of other computers, not shared with this one, that a message here still
  // reaches (`bots.reach.list`): only those this computer already knows, saying which computer each is on.
  // A bot of another computer: its chat here also offers the bots this computer lists elsewhere (here, or on a third
  // computer); this computer passes such a tag on itself (`BotCarrier`), and keeps what became of each (`sent`).
  const reach = useBotsStore((s) => s.reach[bot.id])
  const reachWaits = Boolean(reach?.sent.some((entry) => entry.state === 'waiting'))
  const reachMessages = messages.length
  useEffect(() => {
    void store().loadReach(bot.id)
    // Read again a moment after a message, once the service has kept its tag; and now and then while one waits.
    const soon = setTimeout(() => void store().loadReach(bot.id), 2_000)
    const timer = reachWaits ? setInterval(() => void store().loadReach(bot.id), 60_000) : undefined
    return () => {
      clearTimeout(soon)
      if (timer) clearInterval(timer)
    }
  }, [bot.id, reachMessages, reachWaits, store])
  // Read again as `@` starts a tag, and when the window comes back (a switch changed elsewhere, a reconnect).
  const tagging = /(^|\s)@\S*$/.test(draft)
  useEffect(() => {
    if (tagging) void store().loadReach(bot.id)
    const onFocus = () => void store().loadReach(bot.id)
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [bot.id, tagging, store])
  const mentionBots = useMemo<TaggableBot[]>(() => [
    ...ownBots
      .filter((other) => other.id !== bot.id && !other.lives?.offline && (!botNode || other.lives?.node === botNode))
      .map((other) => ({ id: other.id, name: other.name, description: other.description, look: other.look })),
    // In a chat of a bot of another computer: the bots this computer lists anywhere else. That computer keeps the tag
    // waiting for this one, which hands it on (`carriedTaggable`).
    ...(botNode ? carriedTaggable(ownBots, bot.id, botNode) : []),
    ...(reach?.bots ?? []).map((other): TaggableBot => ({ id: other.id, name: other.name, look: DEFAULT_BOT_LOOK, ...(other.computer ? { computer: other.computer } : {}), across: true }))
  ], [ownBots, bot.id, botNode, reach])
  const deliveries = useMemo(() => new Map((reach?.sent ?? []).map((entry) => [entry.messageId, entry])), [reach])
  // Voice chat talks to the bot through its chat's own send. While it runs, the face in the header listens, thinks and
  // speaks with it.
  const voiceChat = useMemo(() => ({
    key: `bot:${bot.id}`,
    target: async () => (await import('../../voice/botVoiceTarget')).createBotVoiceTarget(bot.id)
  }), [bot.id])
  const [voiceState, setVoiceState] = useState<VoiceSessionState | null>(null)
  const faceState: BotFaceState = voiceFaceState(voiceState) ?? botFaceState(bot, happy)

  // Where each video, sound and PDF first shows among the loaded messages: a later message showing it again links there.
  const answering = !bot.lives?.offline
  const firstFiles = useMemo(() => firstPreviews(messages.map((message) => ({ id: message.id, at: message.at, files: messageFiles(shownRow(message, answering), remote, bot.id) }))), [messages, remote, bot.id, answering])
  const sameFiles = useMemo((): BotSameFiles => ({ first: firstFiles, show: (id, key) => { void showFile(bot.id, id, key) } }), [firstFiles, bot.id])

  return <SecretSharesContext.Provider value={secretShares}><BotSameFilesContext.Provider value={sameFiles}><BotFilesProvider botId={bot.id} open={openFile} failed={fileFailed} remote={remote} computer={bot.lives?.name} filesFolder={filesFolder}><ImageGalleryProvider images={chatImages} actions={pictureActions}>
    {/* The chat pane: the conversation, and an applet beside it. The side panel docks outside it. */}
    <div className="bot-chat-pane">
    {/* The bot's colour tints the quotes of its messages. */}
    <section data-mousse="chat" className={`chat-conversation bot-conversation${typing ? ' is-typing' : ''}`} data-applet-conversation style={{ '--bot-colour': BOT_COLOUR_HEX[normalizeBotLook(bot.look).colour] } as CSSProperties}>
      {/* The theme's wallpaper, the same layer a thread's chat draws (wallpaper.css). */}
      <ChatWallpaper />
      <header data-mousse="chat-header" className="chat-conversation-header">
        {/* About opens from the face: a bot of another computer's is read only without Full bot access there. */}
        <button type="button" className="bot-header-about" aria-label={`About ${bot.name}`} onClick={toggleAbout}>
          <BotFace look={bot.look} state={faceState} away={unreachable} size={32} view="head" />
          {!unreachable && <BotActivitySticker bot={bot} typing={typing} offline={offline} />}
        </button>
        <div className="bot-header-who">
          {remote
            ? <span className="bot-header-name"><h1>{bot.name}</h1>{bot.lives && <ComputerBadgeView name={bot.lives.name} state={unreachable ? 'offline' : 'online'} of="bot" className="bot-header-computer" />}</span>
            : <button type="button" className="bot-header-name" tabIndex={-1} aria-hidden onClick={toggleAbout}><h1>{bot.name}</h1></button>}
          {unreachable ? <span className="bot-presence" data-kind="offline" role="status">Offline</span> : <BotPresenceLine bot={bot} typing={typing} offline={offline} />}
        </div>
        <BotTasksButton botId={bot.id} tasks={bot.tasks} />
        {/* The provider it talks on, ringed by the usage left, and its model rows. */}
        <BotModelButton bot={bot} />
        <button type="button" className={`bot-header-panel${side.open ? ' is-open' : ''}`} aria-label={side.open ? 'Hide side panel' : 'Show side panel'} title={side.open ? 'Hide side panel' : 'Show side panel'} aria-expanded={side.open} onClick={side.toggle}>
          {side.open ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
        </button>
        {/* From the menu, whose item goes as it closes: Escape then gives the focus to the composer. */}
        <BotMenu bot={bot} {...(find.openFind ? { onFind: () => { composerField()?.focus({ preventScroll: true }); find.openFind!() } } : {})} />
      </header>
      {find.barProps && <div className="bot-find-anchor"><FindInThreadBar {...find.barProps} /></div>}
      <div className="bot-transcript-area">
      <div data-mousse="transcript" className="chat-transcript" data-applet-scroller data-quote-source data-speech-bot={bot.id} ref={transcript} role="log" aria-label={`${bot.name} messages`} onScroll={(event) => {
        const element = event.currentTarget
        const down = element.scrollTop >= (anchor.current.top ?? 0)
        anchor.current.atEnd = !anchor.current.landing && element.scrollHeight - element.scrollTop - element.clientHeight < 40
        anchor.current.height = element.scrollHeight
        // Reaching the end, or any scroll back up (the reader took over), ends the way to the end.
        if (anchor.current.atEnd || element.scrollTop < (anchor.current.top ?? 0)) anchor.current.heading = false
        anchor.current.top = element.scrollTop
        if (anchor.current.atEnd) setUnseen(false)
        if (!anchor.current.heading) setAway(!anchor.current.atEnd)
        measure()
        // Back at the end, only the newest rows are drawn again; away from it, the rows drawn hold still. A scroll up
        // that starts at the end (to a quote or a find match above) keeps the rows it is heading for.
        if (anchor.current.atEnd && down) setFrom(undefined)
        else if (from === undefined && firstShown !== undefined) setFrom(firstShown)
        // At the top of the rows drawn: the next loaded rows above join them, else the next page is asked for.
        if (element.scrollTop < 60) {
          if (start > 0) setFrom(rowKey(shown[Math.max(0, start - BOT_CHAT_WINDOW_STEP)]!))
          else if (chat?.hasMore) {
            revealOlder.current = true
            void store().loadOlder(bot.id)
          }
        }
      }}>
        {!chat && load === 'loading' && <div className="bot-load-state" role="status"><Loader2 size={14} className="chat-spin" aria-hidden />Loading messages…</div>}
        {!chat && load === 'failed' && <div className="bot-load-state is-failed" role="status">
          <span>Couldn’t load messages.</span>
          <button type="button" onClick={() => void store().loadChat(bot.id)}>Retry</button>
        </div>}
        {chat?.loadingOlder && <p className="chat-empty-hint bot-loading-older">Loading earlier messages…</p>}
        {shown.slice(start).map((row, drawn) => {
          const index = start + drawn
          const place = places[index]!
          const day = place.day && <div className="bot-day" role="separator" aria-label={place.day}><span>{place.day}</span></div>
          if (row.kind === 'system') return <Fragment key={row.id}>{day}{row.expiredReviews?.length
            ? <details className="bot-expired-actions" aria-label="Expired action reviews" data-turn-key={row.id}>
              <summary><span role="note">{row.text}</span></summary>
              {row.expiredReviews.map(message => <BotMessage key={message.id} bot={bot} message={message} onAction={act} quote={false} starts={true} time={false} onReply={reply} onApplet={openApplet} />)}
            </details>
            : row.cut ? <BotCutReply id={row.id} text={row.text} starts={place.starts} expanded={expandedOverrides.get(row.id) ?? false} onToggleExpand={setMessageExpanded} />
            : row.secretShare ? <SecretShareChip shareId={row.secretShare} names={[]} /> : <SystemLine row={row} />}</Fragment>
          const message = row.message
          const key = replyKeys.keys.get(message.id) ?? work.keys.get(message.id) ?? message.id
          // Another bot's message, in its run's fold: the line sits on the first row of the run that is drawn, the
          // messages under it only while it is open.
          const exchange = exchangeAt.get(index)
          const exchangeOpen = Boolean(exchange && openExchanges.has(exchange.id))
          // Each row is two children, what goes above its message and the message, as the live turn's row is: the
          // message keeps its place (and the live bubble that becomes it), and the line stays mounted as it opens.
          const lead = exchange && (index === exchange.start || index === start)
            ? <Fragment>{day}<BotExchangeLine exchange={exchange} open={exchangeOpen} onToggle={toggleExchange} chatBot={bot.id} remote={remote} /></Fragment>
            : day
          if (exchange && !exchangeOpen) return lead && <Fragment key={key}>{lead}{null}</Fragment>
          const sending = index >= rows.length
          // A reply shows what it answers unless that is the message right above it.
          const above = shown[index - 1]
          const quote = Boolean(message.replyTo) && (sending || !((above?.kind === 'message' && above.message.id === message.replyTo!.id) || (above?.kind === 'system' && above.of === message.replyTo!.id)))
          return <Fragment key={key}>
            {lead}
            {message.author === 'owner'
              ? <OwnerMessage botId={bot.id} message={message} pending={sending} unsent={sending && unsent[message.id] === true} onRetrySend={retrySend} botName={bot.name} quote={quote} asked={message.replyTo ? byId.get(message.replyTo.id) : undefined} starts={place.starts} time={place.time} marks={(marks ?? NO_MARKS).get(message.id)} delivery={deliveries.get(message.id)} onReply={sending || unreachable ? undefined : reply} expanded={isExpanded(message)} onToggleExpand={setMessageExpanded} />
              : <BotMessage bot={bot} message={message} onAction={act} settled={message.error?.action?.kind === 'resume' && message.id !== resumeOn} quote={quote} starts={place.starts} time={place.time} onReply={reply} onApplet={openApplet}
                asked={message.replyTo ? byId.get(message.replyTo.id) : undefined} hiddenWatchers={hiddenWatchers} onRetry={message.id === retryOn ? retry : undefined} expanded={isExpanded(message)} onToggleExpand={setMessageExpanded} {...(replyKeys.keys.has(message.id) || work.keys.has(message.id) ? { follow: followEnd } : {})} />}
          </Fragment>
        // The chat turn's bubble, then the work's: a quick chat reply posts in its place above work that still goes on.
        }).concat(liveShown ? [<Fragment key={replyKeys.live}>{null}<BotMessage bot={bot} message={liveMessage} onAction={act} quote={false} starts={typingStarts} time={false} onReply={reply} onApplet={openApplet} live={live} follow={followEnd} /></Fragment>] : [],
          workShown.map((bubble, at) => <Fragment key={bubble.key}>{null}<BotMessage bot={bot} message={bubble.message} onAction={act} quote={false} starts={at === 0 && !liveShown && typingStarts} time={false} onReply={reply} onApplet={openApplet} live={bubble.live} follow={followEnd} /></Fragment>))}
        {resumed && <p className="bot-system-line" role="status" data-work-id={resumed.id}><span>{resumedWorkLine(bot.name, resumed)}</span></p>}
        {/* A bot of another computer is resumed from here only with Full bot access there. */}
        {bot.state === 'paused' && <p className="bot-paused-line" role="status">{(pauseLine ?? (bot.stateText.startsWith('Paused') ? bot.stateText : 'Paused')).replace(/\.$/, '')}.{canSetup && <> <button type="button" onClick={() => void store().resume(bot.id)}>Resume</button></>}</p>}
      </div>
        {browserShown && <BotBrowserPreview key={bot.id} bot={bot} anchor={composerArea} />}
      </div>
      <div className="chat-input-area bot-input-area" data-applet-composer ref={composerArea}>
        {(unseen || away) && <button type="button" className="bot-jump" onClick={toEnd}><ArrowDown size={14} aria-hidden />{unseen ? 'New message' : 'Go to latest'}</button>}
        {!unreachable && !!pinnedOff.length && <div className="bot-pins" role="status" aria-label="Waiting on you">{pinnedOff.map((item) => <PinnedLine key={item.kind} botId={bot.id} item={item} />)}</div>}
        {!unreachable && !!bot.threads?.length && <BotThreadApprovals key={bot.id} botId={bot.id} threads={bot.threads} />}
        {/* Its computer is offline: the chat is the copy kept here, and nothing can be sent until it is back. */}
        {unreachable && bot.lives && <p className="bot-away-note" role="status">{bot.lives.name} is offline</p>}
        {/* A secret the bot asked for: typed into its private card, never into the chat. */}
        {!remote && <BotSecretRequests homeThreadId={bot.homeThreadId} botName={bot.name} />}
        {/* /secform: the values go once to the secret store of the bot's computer, for the bot, never into the chat. A bot of
            another computer gets them over the encrypted link between the two (`bots.secrets.share`). */}
        {secform && !unreachable && (remote || bot.homeThreadId) && (
          <div className="secform-dock">
            <SecformCard
              fields={secform}
              audiences={[{ value: `bot:${bot.id}`, label: `${bot.name} only` }]}
              {...(remote && bot.lives ? { storedOn: bot.lives.name } : {})}
              onCancel={() => setSecform(null)}
              onSave={async (save) => {
                if (remote) await botsClient().shareSecrets(bot.id, { fields: save.fields, expiry: save.expiry, singleUse: save.singleUse })
                else await secretsClient.share({ threadId: bot.homeThreadId!, fields: save.fields, expiry: save.expiry, singleUse: save.singleUse, audience: { kind: 'bot', botId: bot.id } })
                secretShares.refresh()
                setSecform(null)
              }}
            />
          </div>
        )}
        {/* Computer use one of the bot's turns asked to set up: whatever is chosen applies from its next turn. */}
        {!remote && <ComputerUseSetupCard threadId={bot.homeThreadId} />}
        {/* A pasted key: kept as a secret (for a bot of another computer, in that computer's store) or sent as text. */}
        {!unreachable && pasted.offer}
        {!unreachable && <ComposerNoticeProvider>
          <ComposerNoticeSource notice={error ? { tone: 'error', title: error, onDismiss: () => useBotsStore.setState({ error: null, errorBotId: null }) } : null} />
          {/* Answered here for a bot on another computer too: that computer takes it as this person's (#2045). */}
          <BotChainHoldNotice botId={bot.id} botName={bot.name} hold={bot.chainHold} />
          {remote && <BotChatGrantNotice botName={bot.name} state={chatGrant} onEnd={endGrant} />}
          <ComposerNoticeSlot />
          <BotBackgroundWork key={`background:${bot.id}`} bot={bot} />
          {replying && <div className="bot-quote bot-replying" data-author={replying.author} role="status" aria-label={`Replying to ${quoteOwner(replying, bot.name)}: ${quoteLine(replying, byId.get(replying.id))}`}>
            <QuoteLine quote={replying} botName={bot.name} source={byId.get(replying.id)} />
            <button type="button" aria-label="Don't reply to this message" title="Cancel reply" onClick={() => store().setReplyingTo(bot.id, null)}><X size={14} aria-hidden /></button>
          </div>}
          {/* A bot picks its own model: no model picker, context ring, permission mode or skills. Its `/` commands are
              the owner's, run by Mousse and never sent (runBotCommand.ts). */}
          <ChatComposer
            key={bot.id}
            input={draft}
            onInputChange={pasted.change}
            keyHint={pasted.keyHint}
            attachedFiles={files}
            onAttachedFilesChange={(next) => store().setAttachments(bot.id, next)}
            mentionBots={mentionBots}
            chipTypedBots
            commandSuggestions={commandSuggestions}
            // A bot of another computer takes words, files and the `/` commands (run there): no dropped references (a
            // dropped thread goes in as its link instead), and a pasted key is offered to keep in its computer's secret
            // store, as `/secform` does. Every bot takes thread links and `#` tags, whose links name each thread's computer,
            // and none is given a private thread.
            {...(!remote ? {
              references,
              onAddReference: (reference: ChatReference) => addBotReference(bot.id, reference),
              onRemoveReference: (id: string) => store().removeReference(bot.id, id)
            } : { dropThreadsAsLinks: true })}
            onReferenceError={(message: string) => useBotsStore.setState({ error: message, errorBotId: bot.id })}
            pastedThreadRefusal={botThreadReferenceRefusal}
            threadTagRefusal={botTagRefusal}
            // A bot of another computer takes what its computer checks: fewer bytes than this computer's own bots.
            messageLimit={remote ? MAX_REMOTE_BOT_CHAT_BYTES : MAX_BOT_CHAT_TEXT}
            voiceMessages={NO_VOICE}
            onVoiceMessagesChange={ignore}
            enabledSkills={NO_SKILLS}
            disableSkillsPicker
            slashCommands={false}
            placeholder={`Message ${bot.name}`}
            stoppable={working && !bot.chat?.fromBot}
            extraActions={<>
              {remote && <BotChatGrantButton botId={bot.id} botName={bot.name} grant={chatGrant.grant} onGrant={setGrant} field={composerField} />}
              <BotEmojiButton field={composerField} value={draft} onChange={pasted.change} />
            </>}
            onSend={() => { if (pasted.beforeSend()) void submitBotChat(bot.id) }}
            onStop={() => void store().stop(bot.id)}
            lastPrompt={lastPrompt}
            voiceChat={voiceChat}
            onVoiceChatStateChange={setVoiceState}
          />
        </ComposerNoticeProvider>}
      </div>
    </section>
    {appletOpen && <BotAppletPane botId={bot.id} applet={appletOpen} onClose={() => setAppletOpen(null)} {...(appletsRemote ? { remote: appletsRemote } : {})} />}
    </div>
    {/* A bot of another computer: its browser, and its Agent settings at Full; its files folder stays on its computer, and a file it handed over opens from its copy here. */}
    <BotSidePanel bot={bot} state={side} browser={browser} folder={filesFolder} file={file} opened={fileOpened} onFile={setFile} {...(remote ? { views: REMOTE_SIDE_VIEWS } : {})} />
    {memoryOpen && <BotMemoryDialog bot={bot} {...(memoryOpen.focus ? { focus: memoryOpen.focus } : {})} />}
  </ImageGalleryProvider></BotFilesProvider></BotSameFilesContext.Provider></SecretSharesContext.Provider>
}
