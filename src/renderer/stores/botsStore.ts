import type { FileAsset } from '../../shared/types'
import { botActionRefusal } from '../../shared/bots/personal/actionRefusal'
import { useEffect } from 'react'
import { create } from 'zustand'
import { mayAnswerCard } from '../../shared/spokenWords'
import { withDraftAppended } from '../hooks/useThreadQueue'
import { BOT_TYPING_SIGNAL_MS, waitsOnOwner, type BotChatMessage, type BotChatQuote, type BotChip, type BotDetail, type BotSummary } from '../../shared/bots/personal/chat'
import { presenceBusy, summaryPresence, type BotPresenceState } from '../../shared/bots/personal/presence'
import type { BotTalkUsage } from '../../shared/bots/personal/talkUsage'
import type { BotLook } from '../../shared/bots/personal/look'
import type { BotMemoryEntry } from '../../shared/bots/personal/memory'
import type { BotCardAnswer } from '../../shared/bots/personal/questions'
import type { BotModelPick, BotModelSlots } from '../../shared/bots/personal/definition'
import { BOT_SANDBOX_DRAFT_DEFAULT, type NewBotSandbox } from '../../shared/bots/personal/sandbox'
import { withMark, noMarks, type BotMark, type BotMarksByRef } from '../../shared/bots/personal/marks'
import { DEFAULT_BOT_FILTER, type BotListFilter, type BotStateFilter } from '../lib/botList'
import { attachmentTooLargeText } from '../../shared/bots/personal/attachments'
import { MAX_BOT_CHAT_ATTACHMENT_BYTES, MAX_BOT_CHAT_ATTACHMENTS, MAX_REMOTE_BOT_CHAT_BYTES, type BotAskAnswer, type BotChatAttachment, type BotComputerChoice, type BotElsewhereComputer, type BotShownRows, type BotsPersonalV2Result, type BotWebPicturePiece } from '../../shared/bots/personal/methods'
import type { BotTransferResult } from '../../shared/bots/personal/transfer'
import { MESSAGE_TOO_LONG } from '../lib/composerFilePaths'
import type { BotFaceState } from '../components/bots/face/BotFace'
import type { AttachedFile } from '../components/ChatComposer'
import { attachmentPath, createPersonalBotsClient, errorText, personalBotsEvents, type PersonalBotsClient } from '../services/personalBotsClient'
import { keepEqualById } from '../lib/keepEqual'
import { botRetryOf } from '../components/bots/botRetry'
import { expandComposerQuotes, insertQuoteToken, registerQuote, sentQuoteSourcesOf } from '../lib/composerQuotes'
import { expandComposerThreadChips } from '../lib/composerThreadChips'
import { expandComposerBotChips, tagTypedBots } from '../lib/composerBotChips'
import { expandComposerAttachmentChips } from '../lib/composerAttachmentChips'
import { formatSentChip } from '../../shared/inlineAttachments'
import { clearBotLiveReplies, dropEndedReplies, noteBotRead, noteBotReply, noteBots, noteThreadMessage, setBotLiveReplySources } from './botLiveReplies'
import { adoptFilePreview } from '../components/bots/fileImageCache'
import { copyRemotePictures, filesToSend, forgetFailedRemoteFiles, forgetRemoteBot, holdRemotePreview, isRemoteBot, onRemoteFileCopied, placeRemoteFiles, readRemoteCopy, recheckRemoteCopies, remoteBotPicturesOf, remoteWebPictureHash, resetRemoteBotFiles, setRemoteBotLookup, type RemoteFileRead } from './remoteBotFiles'
import { againPictures, resetRemotePictures } from '../lib/remotePictures'
import type { ChatReference } from '../../shared/chatReferences'
import { threadLink } from '../../shared/threadLink'
import { notSentOnItsWay, sendUntilSettled, settleBotSend } from './botSendRetry'
import type { SentQuoteSource } from '../../shared/quoteSources'

/**
 * The owner's bots in the Chats tab (Bot Phase 1 §5.12): the list, each bot's chat as far as it
 * was read, the live chip of a working bot, owner messages on their way, and About's detail.
 * Pushed by `bots.changed`, `bots.message` and `bots.activity`; while the Chats tab is open,
 * `useBotsPolling` lists them again every 30 seconds while the window shows, and as soon as it shows
 * again, in case an event was missed. A list that changed nothing keeps the objects held, so nothing renders again for it.
 */

/** Messages one chat page asks for. */
/** A record without one key. */
function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

/** A record without the given keys. */
function withoutKeys<T>(record: Record<string, T>, keys: readonly string[]): Record<string, T> {
  return keys.reduce((kept, key) => withoutKey(kept, key), record)
}

export interface BotActionRefusal { reason: string; text: string }

export const BOT_CHAT_PAGE = 50
/** How long the face plays "done" after a working bot goes idle with a good outcome. */
export const BOT_HAPPY_MS = 2500
/** A fallback for a missed push: every change to a bot is pushed. */
const POLL_MS = 30_000

export interface BotChatCache {
  messages: BotChatMessage[]
  /** Older messages exist before the first one held. */
  hasMore: boolean
  loadingOlder: boolean
  /** The newest page was read (`loadChat`): messages put here before that (a send, a push) are not the whole chat. */
  loaded: boolean
  /** A page held came from the copy of a bot of another computer that did not answer: a message missing may still exist. */
  stale: boolean
  /**
   * Every message with something that waits on the owner (`waitsOnOwner`), whatever its age, oldest first: the newest
   * page's `open`, kept current by each message that comes. The needs-you slot draws from it, not from `messages`, which
   * may hold only the newest page.
   */
  open: BotChatMessage[]
}

/** A chat with nothing read yet. */
export const EMPTY_BOT_CHAT: BotChatCache = { messages: [], hasMore: false, loadingOlder: false, loaded: false, stale: false, open: [] }

/**
 * How a page of older messages ended: `loaded` brought older ones; `exhausted` showed nothing older exists; `failed`
 * could not tell (the read failed, or came from a stale copy); `cancelled` the profile changed or the bot went.
 */
export type BotOlderLoad = 'loaded' | 'exhausted' | 'failed' | 'cancelled'
/**
 * Looking for a message: `found` it is held; `gone` the whole chat was read and it is not there; `failed` the chat
 * could not be read far enough to tell; `cancelled` whoever asked moved on, or the profile changed.
 */
export type BotMessageSearch = 'found' | 'gone' | 'failed' | 'cancelled'

/** A `/` command that asks first (`/forget`, `/forget history`, `/reset`). */
export type BotConfirmCommand = 'forget' | 'forget-history' | 'reset'
export type BotDialog =
  | { kind: 'rename' | 'look' | 'delete' | 'fullTrust'; botId: string }
  | { kind: 'confirm'; botId: string; command: BotConfirmCommand }
  | { kind: 'transfer'; botId: string; targetNode?: string }

/** A line Mousse shows in a bot's chat for the owner alone (a `/` command's result): never sent, never the bot's. */
export interface BotLocalNote { id: string; at: string; text: string; error?: true }

/**
 * What the owner has put into New bot so far. It lives here, not in the dialog, so nothing that
 * closes or remounts the dialog loses it; Create bot clears it once the bot is made.
 */
export interface NewBotDraft {
  /** Picked when the dialog first opens: one the owner's other bots don't wear. */
  look: BotLook | null
  name: string
  description: string
  /**
   * The bot's models (#673), each a pick or null (Talk: Pick a model; Work: Same model). null until its computer's
   * choices come: then the owner's last bot's picks that are still offered, else the suggested one for Talk
   * (`seedNewBotRows`). Create bot waits until Talk holds a pick.
   */
  slots: BotShownRows | null
  /** The Images row (#1088): a model to make pictures with, or null (none, the default). */
  image: BotModelPick | null
  /**
   * Lives on: another computer the bot is made on (one where this computer has Full), or null for this
   * computer, the default. Picking another clears the model rows and the Images row, which are that computer's.
   */
  node: string | null
  /**
   * What should bots call you? (docs/plans/what-bots-call-you.md): what the owner typed on What it does, saved when the
   * bot is made on this computer while that field shows.
   */
  ownerName: string
  /** Sandbox: off by default, with the public web once turned on. Sent only to a service that takes it. */
  sandbox: NewBotSandbox
  /** The step New bot shows, so closing and reopening returns to it. */
  step: NewBotStep
}
/** New bot's steps: the look, then what it does (name, sentence and model), whose More options (`more`) hold the rest. */
export type NewBotStep = 'look' | 'about' | 'more'
const EMPTY_NEW_BOT: NewBotDraft = { look: null, name: '', description: '', slots: null, image: null, node: null, ownerName: '', sandbox: BOT_SANDBOX_DRAFT_DEFAULT, step: 'look' }

/**
 * The step that can fix a refused create: a model no longer offered, and a name or sentence the service refuses, are
 * What it does's. Anything else (no answer, a busy service) stays where Create bot was pressed.
 */
export function newBotStepForFailure(cause: unknown, current: NewBotStep): NewBotStep {
  const code = failureCode(cause)
  if (code === 'model_unavailable' || code === 'invalid_params' || code === 'bot_invalid') return 'about'
  return current
}

const failureCode = (cause: unknown): string => (cause && typeof cause === 'object' && 'code' in cause ? String((cause as { code: unknown }).code) : '')

/** What New bot sends to make a bot: `node` is the other computer it lives on (Lives on), absent for this computer. */
export interface NewBotCreateInput { look: BotLook; name?: string; description: string; slots?: BotModelSlots; image?: BotModelPick; sandbox?: NewBotSandbox; node?: string; /** Installed extensions to connect at once (this computer only). */ extensions?: string[] }

/**
 * A create that was sent and never confirmed (#2746): the answer was lost, timed out or the computer went away with it
 * on its way, so the bot may or may not be there. What was sent, where it went and its request id stay together until a
 * definite answer, whatever the draft, the computers or their models do meanwhile: asking again sends exactly them, and
 * the bot's computer answers with the bot it already made for that id, or makes it once. Kept for this window's
 * session, like the draft; a reload or another profile forgets it.
 */
export interface NewBotSent {
  input: NewBotCreateInput
  clientRequestId: string
  /** The other computer it went to, by its name then; null for this computer. */
  where: string | null
  /**
   * waiting: asked again by itself once that computer answers again, until `until`; checking: being asked again now;
   * unresolved: the wait ran out, or asking again did not settle it either. Only Try again asks then.
   */
  phase: 'waiting' | 'checking' | 'unresolved'
  until: number
  /** Why asking again failed when the failure says nothing about the first request (offline again, refused for access). */
  lastError?: string
  /** The New bot it was sent from (`create`'s `from`): only that one, while it is open, is handed the bot once confirmed. */
  from?: string
}

/** App's own New bot, however often it opens (`create`'s `from`); each one opened for an automation has its own. */
export const NEW_BOT_HOST = 'new-bot'
/**
 * Failures that leave open whether the create was carried out: it may have made the bot. `service_timeout` and
 * `service_connection_lost` are how a window's request to this computer's service fails in transit; asking again with
 * the same request id is safe even when it never left (`Not connected`).
 */
const UNCONFIRMED_CREATE = new Set(['outcome_uncertain', 'deadline_exceeded', 'timeout', 'cancelled', 'workspace_connection_lost', 'service_timeout', 'service_connection_lost', 'service_reconnecting'])
/** Refusals of the request itself by the service that would make the bot: no bot was made for it. */
const REFUSED_CREATE = new Set(['invalid_params', 'bot_invalid', 'model_unavailable'])
/** How often an unconfirmed create checks whether its computer answers again, and for how long, before asking once more. */
const NEW_BOT_RECHECK = { everyMs: 5_000, forMs: 120_000 }
let newBotRecheck = NEW_BOT_RECHECK
/** Tests shorten the wait for an unconfirmed create; null puts the real one back. */
export function setNewBotRecheckForTests(timing: { everyMs: number; forMs: number } | null): void { newBotRecheck = timing ?? NEW_BOT_RECHECK }

interface BotsState {
  profileId: string | null
  bots: BotSummary[]
  /** The other computers where this one has Full: New bot's "Lives on" offers those online. */
  remoteComputers: BotElsewhereComputer[]
  /** Every paired other computer with online and Full-bot-access state (for moving bots between computers). */
  allComputers: BotComputerChoice[]
  loaded: boolean
  /**
   * Why the bots of the other computers could not be listed just now, while the ones listed before stay as last known;
   * absent once they are listed again.
   */
  remoteListProblem?: string
  chats: Record<string, BotChatCache>
  /** A chat's first load while it runs, or after it failed (until Retry). Absent once the chat is held. */
  chatLoad: Record<string, 'loading' | 'failed'>
  /** The current step of a working bot. */
  live: Record<string, { activationId: string; chip?: BotChip }>
  /** The live chip of each running activation (the chat's turn and each piece of work), by activation id. */
  activity: Record<string, BotChip>
  /** What each running activation said it is doing now, its latest line before a step, by activation id. */
  statuses: Record<string, string>
  /** Owner messages sent and not yet confirmed, shown as sent. */
  pending: Record<string, BotChatMessage[]>
  /** The bubbles in `pending` whose send failed on its way (no answer in time, the connection down): "Not sent · Retry". */
  unsent: Record<string, true>
  details: Record<string, BotDetail>
  /** Until when (epoch ms) a bot's face plays "done". */
  happy: Record<string, number>
  drafts: Record<string, string>
  /** The files in each bot's composer: picked, dropped or pasted. */
  attachments: Record<string, AttachedFile[]>
  /** The thread pills in each bot's composer (Copy reference, pasted): sent as their links, which the bot reads by reference. */
  references: Record<string, ChatReference[]>
  /** The message each bot's composer replies to (Reply on a message), shown above the box until sent or dismissed. */
  replyingTo: Record<string, BotChatQuote>
  error: string | null
  /** The bot `error` is about; null when it is about none (a new bot). Only that bot's chat shows it. */
  errorBotId: string | null
  busy: boolean
  newBotOpen: boolean
  newBotDraft: NewBotDraft
  /** A create sent and not confirmed: New bot shows it and asks again only with it. */
  newBotSent: NewBotSent | null
  /** An unconfirmed create the owner set aside to make a new one: New bot says it may still have made a bot. */
  newBotEarlier: { where: string | null } | null
  /** A create is on its way (sent, or asked again): New bot opened for something else waits for it before it takes its own words. */
  newBotSending: boolean
  /** How many creates were refused so far: New bot reads its choices again after each (a model gone, say). */
  newBotRefusals: number
  aboutOpen: boolean
  /** About brings this part into view once it opens: Pick a model's rows. */
  aboutFocus: 'runs-on' | null
  dialog: BotDialog | null
  /** Each bot's memory as About and the Memory dialog show it: the entries every turn carries, with their words. */
  memory: Record<string, BotMemoryEntry[]>
  /** Why a bot's memory could not be read. */
  memoryError: Record<string, string>
  /** The Memory dialog: whose, and the words of an entry to show first (a reply's "Saved to memory"). */
  memoryOpen: { botId: string; focus?: string } | null
  /** Each chat's own lines from `/` commands, oldest first; kept in this window only. */
  notes: Record<string, BotLocalNote[]>
  /** Each bot's slots and the models it can pick, for `/model`'s list and its suggestions (`bots.model.get`). */
  modelInfo: Record<string, BotsPersonalV2Result<'bots.model.get'>>
  /**
   * For each of this computer's bots: the bots of other computers, not shared with this one, the owner may tag in its
   * chat, and what became of those tags (`bots.reach.list`).
   */
  reach: Record<string, BotsPersonalV2Result<'bots.reach.list'>>
  /** Every bot of another computer `reach` listed in this window, by id: a chip already sent keeps its look after it drops out. */
  reachSeen: Record<string, { name: string; computer?: string }>
  /** Reads `reach` again for bot `botId`; for a bot of another computer, the marks this computer keeps of its tags. */
  loadReach(botId: string): Promise<void>
  /**
   * The usage of the provider each bot of another computer talks on, as its computer told it while a window here showed
   * its chat (`bots.usage`); null when that computer is too old to tell. This computer's bots read their own.
   */
  talkUsage: Record<string, BotTalkUsage | null>
  /**
   * The revision of each such bot's model rows there, as its computer told it with the usage to a window at Full
   * (`BotTalkRow.rows`): a change there (Talk, a work row, Images, a custom slot) reads `modelInfo` again.
   */
  modelRows: Record<string, string>
  /** Adds a line to the bot's chat for the owner alone. */
  addNote(botId: string, text: string, error?: boolean): void
  /** Reads the bot's slots and models again (`modelInfo`); the error's words when they could not be read, else null. */
  loadModelInfo(botId: string): Promise<string | null>
  activate(profileId: string): void
  refresh(): Promise<void>
  loadChat(botId: string): Promise<void>
  loadOlder(botId: string): Promise<BotOlderLoad>
  /** Loads older pages until the message is held; `isCurrent` false after any page stops it (`cancelled`). */
  findMessage(botId: string, messageId: string, isCurrent?: () => boolean): Promise<BotMessageSearch>
  markRead(botId: string): void
  /**
   * The owner typed in the bot's message box: its service hears it at most every `BOT_TYPING_SIGNAL_MS`
   * (`bots.chat.typing`), and holds the bot's messages until theirs lands or a few seconds after they stop.
   */
  typing(botId: string): void
  /**
   * Something the bot kept for its owner (`BotChatMessage.waiting`) comes into the chat: the one they picked, or, without
   * `messageId`, at most one as they come to the chat (`bots.chat.bringUp`). Settles once it is in the chat.
   */
  bringUp(botId: string, messageId?: string): Promise<void>
  /**
   * What this computer marks on the bots it lists, by bot ref (`bot-marks.json` on this computer): pinned, hidden, muted,
   * marked unread. Read once the list shows, and again when any window here changes them.
   */
  marks: BotMarksByRef
  /** The Bots list's filter: kept per profile on this computer, Show hidden for the session only. */
  filter: BotListFilter
  /**
   * The Bots list shows: reads this computer's marks and the saved filter, once a profile. Nothing of it is read at app
   * open or while the sidebar shows threads.
   */
  showList(): void
  loadMarks(): Promise<void>
  /** Sets or clears one mark at once; the service's answer then stands, and a refusal puts the marks back. */
  setMark(botId: string, mark: BotMark, on: boolean): Promise<void>
  setFilter(change: Partial<BotListFilter>): void
  /**
   * "Mark as read" in a bot's menu: clears its marked unread here, and reads its chat to the newest message on the bot's
   * computer, even when its chat was never opened here. Nothing is sent while that computer is offline.
   */
  readAll(botId: string): Promise<void>
  /**
   * This window shows (or stops showing) the chat of a bot of another computer: its chat streams here while it does
   * (`bots.focus`). Said again when the window's service connection opens again, which let go of it.
   */
  focusRemote(botId: string, focused: boolean): void
  setDraft(botId: string, text: string): void
  setAttachments(botId: string, attachments: AttachedFile[]): void
  addReference(botId: string, reference: ChatReference): void
  removeReference(botId: string, referenceId: string): void
  /** Reply to a message (null: not any more). */
  setReplyingTo(botId: string, quote: BotChatQuote | null): void
  send(botId: string, spokenText?: string, onSaved?: (message: BotChatMessage) => void, options?: { spoken?: true; requestId?: string }): Promise<void>
  /**
   * Retry on the bot's failed message `messageId`: the owner's words and files of the turn that failed are sent again
   * (`botRetryOf`), once however often it is pressed. Nothing when that message offers no Retry.
   */
  retry(botId: string, messageId: string): Promise<void>
  /** Sends a message shown as not sent (`unsent`) again, with its request id, so a copy that arrived is not doubled. */
  retryUnsent(botId: string, bubbleId: string): Promise<void>
  /** Stops the turn the chat shows (`BotSummary.chat`'s `activationId`), or the owner's reply without it. */
  stop(botId: string, activationId?: string): Promise<void>
  /** Stops one piece of work (the line above the composer); the chat goes on. */
  stopWork(botId: string, workId: string): Promise<void>
  /** Resumes bot work waiting on an explicit browser human-handoff ask, once. */
  resumeBrowserAsk(botId: string, workId: string, askId: string): Promise<void>
  answer(botId: string, askId: string, answer: BotAskAnswer): Promise<void>
  snoozeReminder(botId: string, messageId: string, choice: import('../../shared/bots/personal/chat').BotSnoozeChoice): Promise<boolean>
  /**
   * The owner taps one of a question's answers (or sends a card's answers together): it is their reply to the question,
   * which the bot answers. False when it was not sent (the error says why, or the service has no buttons for questions).
   */
  answerAction(botId: string, actionId: string, digest: string, answer: 'send' | 'not_now'): Promise<BotActionRefusal | null>
  /** The owner's Continue or Stop on what the bot holds for them (`BotSummary.chainHold`). Rejects with why it did nothing. */
  answerChainHold(botId: string, holdId: string, answer: 'continue' | 'stop'): Promise<void>
  answerQuestion(botId: string, questionId: string, answer: BotCardAnswer | BotCardAnswer[]): Promise<boolean>
  /** Skip in the needs-you slot: the question closes with no answer; true once it went through. */
  skipQuestion(botId: string, questionId: string): Promise<boolean>
  /**
   * The owner's reaction on one of the bot's messages: shown at once, and put back as it was when the service refuses
   * it. `null` removes it. It never starts a turn.
   */
  react(botId: string, messageId: string, emoji: string | null): Promise<void>
  /** Undo on Mousse's line about settings the bot changed. */
  undoSettings(botId: string, messageId: string): Promise<void>
  exportMemory(botId: string, askId: string): Promise<void>
  /**
   * A bot of another computer's memory export, into `dir`, a folder on that computer picked by browsing it; then Allow.
   * Resolves with why it was refused (that computer's words for a folder it does not save into), for the picker to say.
   */
  exportMemoryTo(botId: string, askId: string, dir: string): Promise<string | undefined>
  openNewBot(): void
  /** Closes New bot; what was put in stays for the next time it opens. */
  closeNewBot(): void
  setNewBotDraft(change: Partial<Omit<NewBotDraft, 'step'>>): void
  /**
   * New bot's rows once the choices come: the draft's rows, else `last` (the owner's last bot's picks), each kept only
   * while `offered` (a pick no longer offered is empty again). `suggested` fills Talk where nothing was picked. Seeding is
   * not putting anything in.
   */
  seedNewBotRows(last: BotShownRows | undefined, offered: (pick: BotModelPick) => boolean, suggested?: BotModelPick): void
  /** Moves New bot to a step; moving alone is not putting anything in. */
  setNewBotStep(step: NewBotStep): void
  /**
   * One create at a time: a second call while one is on its way gets the same answer. `node`: made on that other
   * computer (New bot's "Lives on"), where this one has Full. While a create is unconfirmed (`newBotSent`),
   * it asks again with that one instead, whatever `input` says.
   */
  create(input: NewBotCreateInput, from?: string): Promise<BotSummary | null>
  /** Asks again with the unconfirmed create, exactly as it was sent, to the same computer. */
  retryCreate(): Promise<BotSummary | null>
  /** Sets the unconfirmed create aside so the draft can be changed and sent as a new request, which may make a second bot. */
  createAnew(): void
  update(botId: string, change: { name?: string; look?: BotLook }): Promise<boolean>
  /**
   * The owner edits the bot's prompt in About (its description; null: back to the default). Its next turn works under
   * it. Why it failed, in words, or null; the failure stays with the editor, not the chat.
   */
  setPrompt(botId: string, description: string | null): Promise<string | null>
  pause(botId: string): Promise<void>
  resume(botId: string): Promise<void>
  /** Private: only the bot's own computer shows it, and it takes no offered messages. Off, my other devices show it too. */
  setPrivate(botId: string, on: boolean): Promise<void>
  remove(botId: string): Promise<boolean>
  /** Moves a bot from its current computer to `targetNode` (`'this_computer'` or a node id). */
  transfer(botId: string, targetNode: string): Promise<BotTransferResult | null>
  loadDetail(botId: string): Promise<void>
  setPermission(botId: string, permissionId: string, enabled: boolean): Promise<void>
  revokePermission(botId: string, permissionId: string): Promise<void>
  removeSchedule(botId: string, scheduleId: string): Promise<void>
  /** Pause and Resume on an automation's row. Rejects with why, for the row to say. */
  setSchedulePaused(botId: string, scheduleId: string, paused: boolean): Promise<void>
  /** Whether it was cancelled; when not, the chat says why. */
  cancelReminder(botId: string, reminderId: string): Promise<boolean>
  /** Undo on a reminder's row: one cancelled a moment ago waits again. Rejects when it can't come back. */
  restoreReminder(botId: string, reminderId: string): Promise<void>
  loadMemory(botId: string): Promise<void>
  openMemory(botId: string, focus?: string): void
  closeMemory(): void
  /** Forgets one entry; the error's words when it was not forgotten, else null. */
  forgetMemory(botId: string, id: string): Promise<string | null>
  /** New words for an entry (`ref`, the version shown); the error's words when they were not saved, else null. */
  editMemory(botId: string, ref: string, text: string): Promise<string | null>
  /** "Ask the bot about this": the entry goes into the composer as a quote, not sent, and the dialog closes. */
  askAboutMemory(botId: string, text: string): void
}

let client: PersonalBotsClient | null = null
/** The client the store talks through; tests pass a fake. */
export function setBotsClient(next: PersonalBotsClient | null): void { client = next }
function bots(): PersonalBotsClient {
  return client ?? (client = createPersonalBotsClient(window.mousse.platformRequest))
}
/** The client the bot screens talk through (About's model and computer). */
export function botsClient(): PersonalBotsClient {
  return bots()
}

let epoch = 0
let refreshOperation: Promise<void> | undefined
/** A refresh was asked for while a list was on its way: that list may predate the change, so one more follows it. */
let refreshAgain = false
let unsubscribe: Array<() => void> = []
/**
 * Each bot's last send whose words came back after a failure: the same words sent again to the same quoted message
 * reuse its request id. A different (or cleared) quote is a different message, with its own id.
 */
const failedSends = new Map<string, { text: string; replyToId?: string; clientRequestId: string; quotes?: SentQuoteSource[] }>()
/** Each failed message's Retry, by its id: the request id it sends with, so a second press is the same send. */
const retrySends = new Map<string, string>()
/** The id of the bubble shown while the message sent with `clientRequestId` is on its way. */
export const pendingId = (clientRequestId: string) => `pending:${clientRequestId}`
/** The owner's messages among `incoming` that carry the request id they were sent with. */
const ownSent = (incoming: readonly BotChatMessage[]) => incoming.filter((message): message is BotChatMessage & { clientRequestId: string } => message.author === 'owner' && Boolean(message.clientRequestId))
/**
 * `botId`'s bubbles still on their way without those `incoming` shows saved, matched by request id (never by text or by
 * id), so two identical messages on their way stay two. Every read that brings messages in clears them: an event, an
 * answer, or the chat read again after the connection came back.
 */
function withoutSent(state: Pick<BotsState, 'pending' | 'unsent'>, botId: string, incoming: readonly BotChatMessage[]): Partial<Pick<BotsState, 'pending' | 'unsent'>> {
  const before = state.pending[botId]
  if (!before?.length) return {}
  const sent = new Set(ownSent(incoming).map((message) => pendingId(message.clientRequestId)))
  const after = before.filter((message) => !sent.has(message.id))
  if (after.length === before.length) return {}
  // One shown as not sent that turns out saved is sent: Retry has nothing left to do.
  const gone = before.filter((message) => sent.has(message.id) && (state.unsent[message.id] || unsentSends.has(message.id)))
  for (const message of gone) {
    // Its composer pictures were handed to the saved message (`handOverPreviews`), or are let go here.
    for (const url of unsentSends.get(message.id)?.previews ?? []) if (!handedOver.delete(url)) URL.revokeObjectURL(url)
    unsentSends.delete(message.id)
  }
  const unsent = gone.length ? Object.fromEntries(Object.entries(state.unsent).filter(([id]) => !gone.some((message) => message.id === id))) as Record<string, true> : undefined
  return { pending: { ...state.pending, [botId]: after }, ...(unsent ? { unsent } : {}) }
}
/**
 * The sends shown as not sent, by bubble id: one more attempt with the same request id (`retryUnsent`), and the composer
 * pictures the bubble still shows, let go once it is sent.
 */
const unsentSends = new Map<string, { botId: string; clientRequestId: string; attempt: () => Promise<BotChatMessage>; previews: readonly string[]; overlap: boolean }>()
/** The not-sent bubbles whose Retry is on its way: a second click sends nothing more. */
const retryingUnsent = new Set<string>()
/** Sends still waiting for their answer end with their message, seen saved. */
const settleSends = (incoming: readonly BotChatMessage[]) => { for (const message of ownSent(incoming)) settleBotSend(message.clientRequestId, message) }
/** Composer pictures already handed over (or revoked) while their message was being sent; `send` settles the rest. */
const handedOver = new Set<string>()

/**
 * The composer's pictures of a message being sent, handed to its confirmed copy's files, so a pasted image stays in
 * place from sending to sent instead of waiting empty for the file to be read. A picture with no matching file goes.
 */
function handOverPreviews(botId: string, pending: readonly BotChatMessage[], incoming: readonly BotChatMessage[]): void {
  for (const message of incoming) {
    if (message.author !== 'owner' || !message.clientRequestId) continue
    const sent = pending.find((entry) => entry.id === pendingId(message.clientRequestId!))
    sent?.attachments?.forEach((file, index) => {
      if (!file.previewUrl || handedOver.has(file.previewUrl)) return
      handedOver.add(file.previewUrl)
      const copy = message.attachments?.[index]
      // A file sent to a bot of another computer shows at its place there until its copy here is read.
      if (copy?.path && copy.name === file.name) adoptFilePreview(copy.path, file.previewUrl)
      else if (copy?.remote && copy.name === file.name) holdRemotePreview(botId, copy.remote, file.previewUrl)
      else URL.revokeObjectURL(file.previewUrl)
    })
  }
}
/**
 * Whether a page reached the chat's first message. A bot of another computer answers with what fits one reply, so only
 * an empty page shows its start; a bot here sends a full page unless it has no more.
 */
const reachesStart = (botId: string, page: { messages: readonly unknown[] }): boolean => !page.messages.length || (!isRemoteBot(botId) && page.messages.length < BOT_CHAT_PAGE)
/** Each bot's page of older messages on its way. */
const olderLoads = new Map<string, Promise<BotOlderLoad>>()
let pendingCreate: { key: string; clientRequestId: string } | undefined
let createOperation: Promise<BotSummary | null> | undefined
/** The next check of whether an unconfirmed create's computer answers again. */
let recheckTimer: ReturnType<typeof setTimeout> | undefined
/** Each open New bot's hand for a bot confirmed by asking again, by its `from`: a create goes back only where it was sent from. */
const confirmed = new Map<string, (bot: BotSummary) => void>()
/**
 * While a New bot is open, it is handed the bot when a create it sent, and was not confirmed, is confirmed by asking
 * again (Try again, or by itself). Returns the way to stop, for closing or unmounting.
 */
export function onNewBotConfirmed(from: string, hand: (bot: BotSummary) => void): () => void {
  confirmed.set(from, hand)
  return () => { if (confirmed.get(from) === hand) confirmed.delete(from) }
}
function stopRecheck(): void {
  if (recheckTimer !== undefined) clearTimeout(recheckTimer)
  recheckTimer = undefined
}
/** Bots made here that no list has carried yet. */
const created = new Set<string>()
const readSeq = new Map<string, number>()
/** When this window last told each bot's service that its owner types (`typing`). */
const typingSent = new Map<string, number>()
/** The bots of other computers whose chats this window shows, by how many views show each (`focusRemote`). */
const focusedRemote = new Map<string, number>()
/** This computer's bots whose `reach` this window asked for, read or not: a reconnect reads each again. */
const reachAsked = new Set<string>()

/** How many `bots.model.get` reads each bot's `modelInfo` has asked: only the newest one's answer is kept. */
const modelReads = new Map<string, number>()
/** Bots deleted in this profile: a list that was on its way when one was deleted never brings it back. */
const removed = new Set<string>()
/**
 * Each message's reactions on their way (`botId:messageId`): the reaction the service last confirmed, and the newest
 * pick's number. A refused pick puts back the confirmed one, never another pick's, and only the newest pick is shown.
 */
const reactions = new Map<string, { confirmed: string | undefined; latest: number }>()
let reactionPicks = 0
/** The service does not know the method (an older one), by its code or, over IPC, its message. */
const missingMethod = (cause: unknown) => ['method_not_available', 'method_not_found', 'unknown_method', 'platform_method_not_allowed'].includes(String((cause as { code?: unknown } | null)?.code ?? ''))
  || /method[ _]not[ _](?:allowed|found|available)|unknown[ _]method|domain method is unavailable|not allowlisted/i.test(errorText(cause))
const utf8 = new TextEncoder()

/**
 * Why the bots of the other computers could not be listed: the service here lists none now, does not know the method
 * (older, or restarting), or failed.
 */
type RemoteListProblem = 'unavailable' | 'unknown' | 'failed'
const REMOTE_LIST_PROBLEMS: Readonly<Record<RemoteListProblem, string>> = {
  unavailable: 'Other computers aren’t connected right now.',
  unknown: 'Mousse here can’t list bots of other computers right now.',
  failed: 'Couldn’t load bots of other computers.'
}

/**
 * What a list that could not read the other computers' bots says, with `kept` of them shown as last known; undefined
 * when there is nothing to say (no other computer's bot was known, and none may exist: no Bridge, or an older service).
 */
function remoteListNotice(problem: RemoteListProblem | undefined, kept: number): string | undefined {
  if (!problem || (problem !== 'failed' && !kept)) return undefined
  return kept ? `${REMOTE_LIST_PROBLEMS[problem]} Showing their bots as last known.` : REMOTE_LIST_PROBLEMS[problem]
}

/**
 * The bots of the owner's other computers (`bots.remote.list`), or why they could not be read now (`problem`): the ones
 * listed before then stay, as last known.
 */
async function remoteList(): Promise<{ bots: BotSummary[]; computers: BotElsewhereComputer[]; allComputers: BotComputerChoice[] } | { problem: RemoteListProblem }> {
  try {
    const listed = await bots().remoteList()
    // A service that lists no other computer right now (its Bridge is not running): not that they have no bots.
    if (listed.unavailable) return { problem: 'unavailable' }
    const computers = listed.computers ?? []
    const allComputers: BotComputerChoice[] = listed.allComputers ?? computers.map((computer) => ({
      id: computer.node,
      name: computer.name,
      ...(computer.offline ? { offline: true as const, unavailable: `${computer.name} is offline.` } : {})
    }))
    return { bots: listed.bots.filter((bot) => bot.lives), computers, allComputers }
  } catch (cause) {
    return { problem: missingMethod(cause) ? 'unknown' : 'failed' }
  }
}

const filterKey = (profileId: string) => `mousse-profile-${profileId}-bots-filter`
const STATE_FILTERS: readonly BotStateFilter[] = ['all', 'needs', 'working']

/** The profile's saved Bots filter on this computer; Show hidden is never saved. */
function savedFilter(profileId: string): BotListFilter {
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(filterKey(profileId)) ?? 'null') as Partial<Record<keyof BotListFilter, unknown>> | null
    return {
      computer: typeof saved?.computer === 'string' && saved.computer ? saved.computer : 'all',
      state: STATE_FILTERS.includes(saved?.state as BotStateFilter) ? saved!.state as BotStateFilter : 'all',
      hideOffline: saved?.hideOffline === true,
      showHidden: false
    }
  } catch {
    return DEFAULT_BOT_FILTER
  }
}

function saveFilter(profileId: string | null, filter: BotListFilter): void {
  if (!profileId) return
  const { showHidden: _session, ...kept } = filter
  try { globalThis.localStorage?.setItem(filterKey(profileId), JSON.stringify(kept)) } catch { /* kept for this session */ }
}

/**
 * Marks changes sent and not answered yet, and the newest one's number: only the answer to the newest change stands,
 * and a list read while one is on its way is not shown over it.
 */
let marksInFlight = 0
/** The Bots list showed in this profile: its marks and saved filter were read then (`showList`), never at app open. */
let listShown = false
let marksLatest = 0

const happyTimers = new Map<string, ReturnType<typeof setTimeout>>()

const bySeq = (a: BotChatMessage, b: BotChatMessage) => a.seq - b.seq
/** Reads the copy here of a file of a bot of another computer. */
export const readRemoteFile: RemoteFileRead = (botId, ref, hash, width, messageId) => bots().remoteFile(botId, ref, hash, width, messageId)
/**
 * The bytes of a picture from the web a message of `botId` shows, read a piece at a time from the computer that fetched
 * and kept it (`bots.chat.webPicture`): this one, or the bot's computer for a qualified id.
 */
export async function readBotWebPicture(botId: string, messageId: string, src: string, width?: number): Promise<FileAsset> {
  // A bot of another computer: its copy kept on this computer (`bots.remote.webPicture`), read from there only when
  // there is none for this message yet, or the message now names other bytes (`hash`), so a window or app opened again
  // shows it without asking.
  if (isRemoteBot(botId)) {
    return readRemoteCopy((await bots().remoteWebPicture(botId, messageId, src, remoteWebPictureHash(botId, src), width)).path)
  }
  // `width`: drawn as wide as its box by the computer that keeps it, when that computer draws one.
  const first = await bots().webPicture(botId, messageId, src, 0, width)
  const whole = new Uint8Array(first.size)
  const changed = () => Object.assign(new Error('The picture changed while it was read.'), { code: 'conflict', details: { reason: 'web_unreachable' } })
  const decode = (dataB64: string) => Uint8Array.from(atob(dataB64), (char) => char.charCodeAt(0))
  const head = decode(first.dataB64)
  if (first.offset !== 0 || head.length > whole.length || (!head.length && whole.length)) throw changed()
  whole.set(head, 0)
  // The pieces after the first are all its size (the last may be shorter), so several are asked for at once.
  const offsets: number[] = []
  for (let offset = head.length; offset < whole.length; offset += head.length) offsets.push(offset)
  const asked: Array<Promise<BotWebPicturePiece>> = []
  const ask = (index: number) => {
    const piece = bots().webPicture(botId, messageId, src, offsets[index]!, width)
    piece.catch(() => undefined)
    asked[index] = piece
  }
  for (let index = 0; index < Math.min(WEB_PICTURE_PIECES_AT_ONCE, offsets.length); index++) ask(index)
  for (let index = 0; index < offsets.length; index++) {
    const piece = await asked[index]!
    if (index + WEB_PICTURE_PIECES_AT_ONCE < offsets.length) ask(index + WEB_PICTURE_PIECES_AT_ONCE)
    const offset = offsets[index]!
    const bytes = decode(piece.dataB64)
    // A copy let go and fetched again between pieces may differ: start over on the next look rather than mix two.
    if (piece.size !== first.size || piece.offset !== offset || piece.mime !== first.mime || piece.thumb?.of !== first.thumb?.of || bytes.length !== Math.min(head.length, whole.length - offset)) throw changed()
    whole.set(bytes, offset)
  }
  return { data: whole, mimeType: first.mime, size: first.size }
}
/** Pieces of one picture from the web asked for at once. */
const WEB_PICTURE_PIECES_AT_ONCE = 4
/**
 * `botId`'s `messages` with `incoming` added or replaced by id, in seq order. A bot of another computer's files are
 * placed (`remoteBotFiles.ts`), and its pictures without a copy here are read. One that still waits on the list above
 * the message box (`waiting`) is not in the chat: only `withOpen` keeps it.
 */
function upsert(botId: string, messages: BotChatMessage[], incoming: BotChatMessage[]): BotChatMessage[] {
  const placed = placeRemoteFiles(botId, incoming)
  copyRemotePictures(botId, placed, readRemoteFile)
  const byId = new Map(messages.map((message) => [message.id, message]))
  for (const message of placed) if (!message.waiting) byId.set(message.id, message)
  return [...byId.values()].sort(bySeq)
}
/**
 * What waits on the owner (`BotChatCache.open`) once `incoming` came: each one added, replaced, or let go when it no
 * longer waits; oldest first. The same list when none of them is or was waiting.
 */
function withOpen(botId: string, open: BotChatMessage[], incoming: readonly BotChatMessage[]): BotChatMessage[] {
  if (!incoming.some((message) => waitsOnOwner(message) || open.some((held) => held.id === message.id))) return open
  const byId = new Map(open.map((message) => [message.id, message]))
  for (const message of placeRemoteFiles(botId, [...incoming])) {
    if (waitsOnOwner(message)) byId.set(message.id, message)
    else byId.delete(message.id)
  }
  return [...byId.values()].sort(bySeq)
}
/**
 * A bot's summary as a call answered it. A bot of another computer keeps where it lives: its computer's answer never
 * says (the list adds it), so a rename or a pause from here doesn't make it look like this computer's own.
 */
const replaceBot = (list: BotSummary[], bot: BotSummary) =>
  removed.has(bot.id) ? list : list.some((entry) => entry.id === bot.id)
    ? list.map((entry) => (entry.id === bot.id ? (entry.lives && !bot.lives ? { ...bot, lives: entry.lives } : bot) : entry))
    : [...list, bot]

/** The computers as listed before when nothing about them changed, so New bot does not render again. */
const keepEqualByNode = (before: BotElsewhereComputer[], next: BotElsewhereComputer[]): BotElsewhereComputer[] =>
  JSON.stringify(before) === JSON.stringify(next) ? before : next
const keepEqualComputers = (before: BotComputerChoice[], next: BotComputerChoice[]): BotComputerChoice[] =>
  JSON.stringify(before) === JSON.stringify(next) ? before : next

/** A composer file as `bots.chat.send` names it: its name and its path on this computer. */
async function attachmentOf(attached: AttachedFile): Promise<BotChatAttachment> {
  return { name: attached.file.name || 'file', path: await attachmentPath(attached.file) }
}

/**
 * Why these files can't be sent, or null when they can. A bot of another computer takes files as large as this one's;
 * its computer, when older, is named by the router (`bots.chat.send`).
 */
function attachmentsRefusal(files: readonly AttachedFile[]): string | null {
  if (files.length > MAX_BOT_CHAT_ATTACHMENTS) return `Attach at most ${MAX_BOT_CHAT_ATTACHMENTS} files.`
  const large = files.find((attached) => attached.file.size > MAX_BOT_CHAT_ATTACHMENT_BYTES)
  return large ? attachmentTooLargeText(large.file.name, MAX_BOT_CHAT_ATTACHMENT_BYTES) : null
}

/** The face of each presence: busy ones work, free rests. */
const PRESENCE_FACES: Record<BotPresenceState, BotFaceState> = { free: 'idle', typing: 'working', working: 'working', offline: 'working', needs_you: 'needs_you', paused: 'paused', stuck: 'stuck' }

/** The face a bot shows now: its presence, or "done" for a moment after it finished well. */
export function botFaceState(bot: BotSummary, happyUntil: number | undefined, now = Date.now()): BotFaceState {
  const face = PRESENCE_FACES[summaryPresence(bot).state]
  return face === 'idle' && happyUntil !== undefined && happyUntil > now ? 'happy' : face
}

/** Bots whose detail a chat card shows (an automation's state): read again on each change, as About's is. */
const detailWatchers = new Map<string, number>()

/**
 * Keeps `botId`'s detail fresh while a card shows it. The first card to show it reads it again: a detail kept from an
 * earlier look missed every change made while nothing watched it (a reminder said since, an automation removed).
 * Returns the stop.
 */
export function watchBotDetail(botId: string): () => void {
  const first = !detailWatchers.has(botId)
  detailWatchers.set(botId, (detailWatchers.get(botId) ?? 0) + 1)
  if (first || !useBotsStore.getState().details[botId]) void useBotsStore.getState().loadDetail(botId)
  return () => {
    const left = (detailWatchers.get(botId) ?? 1) - 1
    if (left > 0) detailWatchers.set(botId, left)
    else detailWatchers.delete(botId)
  }
}

export const useBotsStore = create<BotsState>((set, get) => {
  const fail = (owner: number, cause: unknown, botId: string | null = null) => { if (owner === epoch) set({ error: errorText(cause), errorBotId: botId, busy: false }) }
  const cacheOf = (botId: string): BotChatCache => get().chats[botId] ?? EMPTY_BOT_CHAT
  const putMessages = (botId: string, incoming: BotChatMessage[]) => {
    const placed = placeRemoteFiles(botId, incoming)
    if (!removed.has(botId)) handOverPreviews(botId, get().pending[botId] ?? [], placed)
    putConfirmed(botId, placed)
  }
  setRemoteBotLookup((botId) => Boolean(get().bots.find((bot) => bot.id === botId)?.lives))
  // A file of a bot of another computer was copied here: its chat shows it.
  onRemoteFileCopied((botId) => set((state) => {
    const cache = state.chats[botId]
    const messages = cache ? placeRemoteFiles(botId, cache.messages) : undefined
    return cache && messages !== cache.messages ? { chats: { ...state.chats, [botId]: { ...cache, messages: messages! } } } : {}
  }))
  /** What came for a bot's chat while a page of it is read: newer than that page. One list for each read. */
  const reads = new Map<string, Set<BotChatMessage[]>>()
  const startRead = (botId: string): BotChatMessage[] => {
    const came: BotChatMessage[] = []
    reads.set(botId, (reads.get(botId) ?? new Set()).add(came))
    return came
  }
  const putConfirmed = (botId: string, incoming: BotChatMessage[]) => {
    for (const came of reads.get(botId) ?? []) came.push(...incoming)
    set((state) => {
      if (removed.has(botId)) return {}
      const cache = state.chats[botId] ?? EMPTY_BOT_CHAT
      // One older than what is loaded comes with its own page: in front here, `loadOlder` would start at it and skip
      // the messages between.
      const oldest = cache.hasMore ? cache.messages[0]?.seq ?? -Infinity : -Infinity
      return { chats: { ...state.chats, [botId]: { ...cache, messages: upsert(botId, cache.messages, incoming.filter((message) => message.seq >= oldest)), open: withOpen(botId, cache.open, incoming) } }, ...withoutSent(state, botId, incoming) }
    })
    settleSends(incoming)
  }
  /**
   * A send from this window answered (or seen saved): its bubble gives way to the saved message, which takes the pictures
   * shown while it was on its way (unless its copy came first and took them); any left over are let go. The saved
   * message, or undefined when the window moved on to another profile meanwhile.
   */
  const settleSent = (owner: number, botId: string, shown: BotChatMessage, previews: readonly string[], sent: BotChatMessage): BotChatMessage | undefined => {
    const [message] = placeRemoteFiles(botId, [sent])
    if (owner === epoch) handOverPreviews(botId, [shown], [message!])
    for (const url of previews) if (!handedOver.delete(url)) URL.revokeObjectURL(url)
    if (owner !== epoch) return undefined
    set((state) => ({ pending: { ...state.pending, [botId]: (state.pending[botId] ?? []).filter((entry) => entry.id !== shown.id) }, unsent: withoutKey(state.unsent, shown.id) }))
    putConfirmed(botId, [message!])
    return message
  }
  /** A list with the bots made here that no list carried yet: one asked for before a bot was made doesn't drop it. */
  const withCreated = (listed: BotSummary[]): BotSummary[] => {
    for (const bot of listed) created.delete(bot.id)
    return created.size ? [...listed, ...get().bots.filter((bot) => created.has(bot.id))] : listed
  }
  const putBot = (bot: BotSummary) => set((state) => ({ bots: replaceBot(state.bots, bot), ...celebrate(state.bots, [bot]) }))
  /**
   * Sends a create with its request id: the first time (`again` null), or once more as the unconfirmed one (`again`),
   * which is never rebuilt from the draft, the computers or their models.
   */
  const sendCreate = (input: NewBotCreateInput, clientRequestId: string, again: NewBotSent | null, from?: string, auto = false): Promise<BotSummary | null> => {
    const owner = epoch
    stopRecheck()
    set({ busy: true, newBotSending: true, error: null, errorBotId: null, ...(again ? { newBotSent: withoutLastError({ ...again, phase: 'checking' }) } : {}) })
    // A refusal New bot can fix: on the step that fixes it, with its choices read again (the shared way for Create bot,
    // Try again and the ask that runs by itself).
    const refused = (cause: unknown) => set((state) => ({
      newBotSent: null, newBotRefusals: state.newBotRefusals + 1, error: createFailureText(cause), errorBotId: null, busy: false, newBotSending: false,
      newBotDraft: { ...state.newBotDraft, step: newBotStepForFailure(cause, state.newBotDraft.step) }
    }))
    const operation = (async () => {
      try {
        const made = await bots().create({ ...input, clientRequestId })
        if (owner !== epoch) return null
        // Made on another computer: it lives there, where this computer has Full.
        const there = input.node ? get().remoteComputers.find((computer) => computer.node === input.node) : undefined
        const bot: BotSummary = input.node && !made.lives ? { ...made, lives: { node: input.node, name: there?.name ?? again?.where ?? 'the other computer' } } : made
        pendingCreate = undefined
        created.add(bot.id)
        // Read before the dialog can close: only the New bot it was sent from, if still open, is handed it, and only App's
        // own New bot closes for it; one opened since for something else stays open, its request now settled.
        const origin = again ? again.from : from
        const hand = origin ? confirmed.get(origin) : undefined
        const closes = origin === undefined || origin === NEW_BOT_HOST
        set((state) => ({ bots: replaceBot(state.bots, bot), busy: false, newBotSending: false, newBotOpen: closes ? false : state.newBotOpen, newBotDraft: EMPTY_NEW_BOT, newBotSent: null, newBotEarlier: null }))
        if (again) hand?.(bot)
        return bot
      } catch (cause) {
        if (owner !== epoch) return null
        const code = failureCode(cause)
        if (again && REFUSED_CREATE.has(code)) {
          // The bot's computer read this request and refused it: no bot was made for it, then or now. From here it is an
          // ordinary refusal, and the same words sent again keep the request id.
          pendingCreate = { key: JSON.stringify(input), clientRequestId }
          refused(cause)
        } else if (again && auto && code === 'computer_offline' && Date.now() < again.until) {
          // The ask that runs by itself, refused before anything was sent (that computer went again between its list and
          // this ask; a send that was on its way is `outcome_uncertain` instead): it waits for that computer once more,
          // until the same deadline, and asks again with the same request.
          set({ newBotSent: { ...withoutLastError(again), phase: 'waiting' }, busy: false, newBotSending: false })
          watchSent(owner)
        } else if (again) {
          // No answer again, offline again, or refused before it was read (access lowered meanwhile): the first request
          // is still unknown. Only Try again asks next.
          const lastError = UNCONFIRMED_CREATE.has(code) ? undefined : errorText(cause)
          set({ newBotSent: { ...withoutLastError(again), phase: 'unresolved', ...(lastError ? { lastError } : {}) }, busy: false, newBotSending: false })
        } else if (UNCONFIRMED_CREATE.has(code)) {
          pendingCreate = undefined
          const where = input.node ? (get().remoteComputers.find((computer) => computer.node === input.node)?.name ?? 'The other computer') : null
          set({ newBotSent: { input, clientRequestId, where, phase: 'waiting', until: Date.now() + newBotRecheck.forMs, ...(from ? { from } : {}) }, busy: false, newBotSending: false })
          watchSent(owner)
        } else {
          refused(cause)
        }
        // An answer that never came may still have made the bot: the list shows it if so.
        void get().refresh()
        return null
      }
    })()
    createOperation = operation
    void operation.finally(() => { if (createOperation === operation) createOperation = undefined })
    return operation
  }
  /** Asks again with the unconfirmed create as it was sent: by itself once its computer answers (`auto`), or Try again. */
  const resend = (auto: boolean): Promise<BotSummary | null> => {
    if (createOperation) return createOperation
    const sent = get().newBotSent
    return sent ? sendCreate(sent.input, sent.clientRequestId, sent, undefined, auto) : Promise.resolve(null)
  }
  /**
   * An unconfirmed create waits for its computer to answer a list again (this computer's own list for a bot made
   * here), then asks once more with the same request. It stops when the wait runs out, the owner asks or sets it
   * aside, or the profile changes.
   */
  const watchSent = (owner: number) => {
    stopRecheck()
    const tick = async () => {
      recheckTimer = undefined
      const sent = get().newBotSent
      if (owner !== epoch || sent?.phase !== 'waiting') return
      const expire = () => set({ newBotSent: { ...sent, phase: 'unresolved' } })
      // The wait ends at `until` whatever the lists do: a list still on its way then answers nothing.
      const left = sent.until - Date.now()
      if (left <= 0) { expire(); return }
      const node = sent.input.node
      const listed = node
        ? remoteList().then((list) => 'computers' in list && list.computers.some((computer) => computer.node === node && !computer.offline))
        : bots().list().then(() => true, () => false)
      let deadline: ReturnType<typeof setTimeout> | undefined
      const answers = await Promise.race([listed, new Promise<boolean>((resolve) => { deadline = setTimeout(() => resolve(false), left) })])
      clearTimeout(deadline)
      if (owner !== epoch || get().newBotSent !== sent) return
      if (Date.now() >= sent.until) { expire(); return }
      if (answers) { void resend(true); return }
      recheckTimer = setTimeout(() => { void tick() }, Math.min(newBotRecheck.everyMs, sent.until - Date.now()))
    }
    recheckTimer = setTimeout(() => { void tick() }, Math.min(newBotRecheck.everyMs, newBotRecheck.forMs))
  }
  /** "Done": a bot that was busy and is now free after a good run plays happy for a moment. */
  const celebrate = (before: BotSummary[], after: BotSummary[]): Pick<BotsState, 'happy'> | Record<string, never> => {
    const happy = { ...get().happy }
    let changed = false
    for (const bot of after) {
      const previous = before.find((entry) => entry.id === bot.id)
      if (!previous || !presenceBusy(summaryPresence(previous)) || summaryPresence(bot).state !== 'free' || bot.lastOutcome !== 'ok') continue
      happy[bot.id] = Date.now() + BOT_HAPPY_MS
      changed = true
      clearTimeout(happyTimers.get(bot.id))
      happyTimers.set(bot.id, setTimeout(() => {
        happyTimers.delete(bot.id)
        set((state) => { const { [bot.id]: _done, ...rest } = state.happy; return { happy: rest } })
      }, BOT_HAPPY_MS))
    }
    return changed ? { happy } : {}
  }
  const subscribe = () => {
    for (const stop of unsubscribe) stop()
    const events = personalBotsEvents()
    // The thread serving the chat streams the reply as it is written (botLiveReplies.ts).
    const orchestrator = (window.mousse as Partial<typeof window.mousse> | undefined)?.orchestrator
    unsubscribe = [
      orchestrator?.onThreadMessage?.(({ threadId, message }) => noteThreadMessage(threadId, message)),
      orchestrator?.onThreadMessageUpdated?.(({ threadId, message }) => noteThreadMessage(threadId, message)),
      events.onChanged?.((event) => {
        // Only this computer's marks changed (from this window or another here): the list itself did not.
        if (event?.marks) {
          if (listShown) void get().loadMarks()
          return
        }
        // Only a chat's grant ("Allow for this chat") opened or ended: that chat reads it again (`useChatGrant`).
        if (event?.grant) return
        // Only what became of a tag this computer carried on from that chat: its marks are read again (`BotCarrier`).
        if (event?.reach) {
          if (event.botId && reachAsked.has(event.botId)) void get().loadReach(event.botId)
          return
        }
        const listed = get().refresh()
        // About, and a chat card that shows one of the bot's automations (`watchBotDetail`), read its runs again.
        if (event?.botId && (get().aboutOpen || detailWatchers.has(event.botId)) && get().details[event.botId]) void get().loadDetail(event.botId)
        // The window's service connection was opened again: a chat it holds reads its newest rows, which also fills
        // any it missed (#1042). With a bot named, only that bot's chat stream opened again (a bot of another computer).
        // Then only what running turns still write is live there: what ended meanwhile is in those rows.
        if (event?.reread) for (const botId of event.botId ? [event.botId] : Object.keys(get().chats)) if (get().chats[botId]) void Promise.all([listed, get().loadChat(botId)]).then(() => dropEndedReplies(botId))
        // A connection opened again let go of the other computers' chats this window showed: it holds them again.
        if (event?.reread && !event.botId) for (const botId of focusedRemote.keys()) void bots().focus(botId, true).catch(() => undefined)
        // What a chat here may tag on other computers (`reach`) is read again too, after a reconnect: every chat this
        // window asked for, also one whose first read failed while disconnected.
        if (event?.reread && !event.botId) for (const botId of reachAsked) void get().loadReach(botId)
      }),
      events.onReply?.((event) => noteBotReply(event)),
      events.onUsage?.((event) => {
        if (typeof event?.botId !== 'string') return
        const rows = typeof event.rows === 'string' ? event.rows : undefined
        set((state) => ({
          talkUsage: { ...state.talkUsage, [event.botId]: event.usage ?? null },
          ...(rows !== state.modelRows[event.botId] ? { modelRows: rows ? { ...state.modelRows, [event.botId]: rows } : withoutKey(state.modelRows, event.botId) } : {})
        }))
      }),
      events.onMessage?.((event) => { if (event?.botId && event.message) putMessages(event.botId, [event.message]) }),
      events.onActivity?.((event) => {
        if (!event?.botId) return
        if (event.answers) noteBotRead(event.botId, event.activationId, event.answers)
        set((state) => ({
          live: { ...state.live, [event.botId]: { activationId: event.activationId, ...(event.chip ? { chip: event.chip } : {}) } },
          activity: event.chip ? { ...state.activity, [event.activationId]: event.chip } : withoutKey(state.activity, event.activationId),
          // Each event carries the status as it is now: one without it clears it.
          statuses: event.status ? (state.statuses[event.activationId] === event.status ? state.statuses : { ...state.statuses, [event.activationId]: event.status }) : withoutKey(state.statuses, event.activationId)
        }))
      })
    ].filter((stop): stop is () => void => typeof stop === 'function')
  }

  return {
    profileId: null, bots: [], remoteComputers: [], allComputers: [], loaded: false, chats: {}, chatLoad: {}, live: {}, activity: {}, statuses: {}, pending: {}, unsent: {}, details: {}, happy: {}, drafts: {}, attachments: {}, references: {}, replyingTo: {},
    error: null, errorBotId: null, busy: false, newBotOpen: false, newBotDraft: EMPTY_NEW_BOT, newBotSent: null, newBotEarlier: null, newBotSending: false, newBotRefusals: 0, aboutOpen: false, aboutFocus: null, dialog: null,
    memory: {}, memoryError: {}, memoryOpen: null, notes: {}, modelInfo: {}, reach: {}, reachSeen: {}, talkUsage: {}, modelRows: {}, marks: {}, filter: DEFAULT_BOT_FILTER,

    activate(profileId) {
      if (get().profileId === profileId) return
      epoch += 1
      refreshOperation = undefined
      refreshAgain = false
      failedSends.clear()
      unsentSends.clear()
      retryingUnsent.clear()
      olderLoads.clear()
      pendingCreate = undefined
      createOperation = undefined
      stopRecheck()
      created.clear()
      readSeq.clear()
      focusedRemote.clear()
      removed.clear()
      reactions.clear()
      resetRemoteBotFiles()
      resetRemotePictures()
      clearBotLiveReplies()
      set({ profileId, bots: [], remoteComputers: [], allComputers: [], remoteListProblem: undefined, loaded: false, chats: {}, chatLoad: {}, live: {}, activity: {}, statuses: {}, pending: {}, unsent: {}, details: {}, happy: {}, drafts: {}, attachments: {}, references: {}, replyingTo: {},
        error: null, errorBotId: null, busy: false, newBotOpen: false, newBotDraft: EMPTY_NEW_BOT, newBotSent: null, newBotEarlier: null, newBotSending: false, newBotRefusals: 0, aboutOpen: false, aboutFocus: null, dialog: null,
        memory: {}, memoryError: {}, memoryOpen: null, notes: {}, modelInfo: {}, reach: {}, reachSeen: {}, talkUsage: {}, modelRows: {}, marks: {}, filter: DEFAULT_BOT_FILTER })
      marksInFlight = 0
      listShown = false
      subscribe()
      void get().refresh()
    },

    showList() {
      const { profileId } = get()
      if (listShown || !profileId) return
      listShown = true
      set({ filter: savedFilter(profileId) })
      void get().loadMarks()
    },

    async loadMarks() {
      const owner = epoch
      const asked = marksLatest
      try {
        const marks = await bots().marks()
        // A change made here since, or still on its way, is not undone by what was read before it.
        if (owner !== epoch || asked !== marksLatest || marksInFlight) return
        set({ marks })
      } catch {
        // A missed read is retried on the next change.
      }
    },

    async setMark(botId, mark, on) {
      const owner = epoch
      const id = ++marksLatest
      const before = get().marks
      const next = withMark(before[botId], mark, on, new Date().toISOString())
      set({ marks: noMarks(next) ? withoutKey(before, botId) : { ...before, [botId]: next } })
      marksInFlight += 1
      try {
        const marks = await bots().setMark(botId, mark, on)
        if (owner === epoch && id === marksLatest) set({ marks })
      } catch (cause) {
        if (owner === epoch && id === marksLatest) set({ marks: before, error: errorText(cause), errorBotId: null })
      } finally {
        if (owner === epoch) marksInFlight = Math.max(0, marksInFlight - 1)
      }
    },

    setFilter(change) {
      const filter = { ...get().filter, ...change }
      set({ filter })
      saveFilter(get().profileId, filter)
    },

    async readAll(botId) {
      if (get().marks[botId]?.unread) void get().setMark(botId, 'unread', false)
      const bot = get().bots.find((entry) => entry.id === botId)
      // Read state lives with the bot: nothing is sent to a computer that is offline.
      if (!bot?.unread || bot.lives?.offline) return
      const owner = epoch
      try {
        // Another computer's bot whose chat no view holds open gets no new messages here, so the copy kept of its chat
        // can be behind: its own computer is asked for its newest message, which is what gets marked read.
        const stale = Boolean(bot.lives) && !focusedRemote.has(botId)
        const cached = stale ? undefined : cacheOf(botId).messages.at(-1)?.seq
        const seq = cached ?? (await bots().messages(botId, { limit: 1 })).messages.at(-1)?.seq
        if (seq === undefined || owner !== epoch) return
        readSeq.set(botId, Math.max(readSeq.get(botId) ?? 0, seq))
        set((state) => ({ bots: state.bots.map((entry) => (entry.id === botId && entry.unread ? { ...entry, unread: 0 } : entry)) }))
        await bots().markRead(botId, seq)
      } catch (cause) {
        readSeq.delete(botId)
        if (owner === epoch) set({ error: errorText(cause), errorBotId: null })
      }
    },

    async refresh() {
      // A change pushed while a list is on its way (a thread the bot just started, its status) may be missing from that
      // list, which the service read before the change: the list is read once more after it, never dropped.
      if (refreshOperation) {
        refreshAgain = true
        return refreshOperation
      }
      const owner = epoch
      const operation = (async () => {
        do {
          refreshAgain = false
          try {
            const [local, read] = await Promise.all([bots().list(), remoteList()])
            if (owner !== epoch) return
            const listed = 'problem' in read ? undefined : read
            const remote = listed?.bots
            // The other computers' bots join the list; when they can't be read now, the ones listed before stay.
            const elsewhere = remote ?? get().bots.filter((bot) => bot.lives)
            const remoteComputers = listed ? keepEqualByNode(get().remoteComputers, listed.computers) : get().remoteComputers
            const allComputers = listed ? keepEqualComputers(get().allComputers, listed.allComputers) : get().allComputers
            const list = withCreated([...local, ...elsewhere].filter((bot) => !removed.has(bot.id)))
            // A chat held from a computer that was offline reads its newest rows once that computer is back.
            const back = elsewhere.filter((bot) => !bot.lives?.offline && get().bots.some((before) => before.id === bot.id && before.lives?.offline) && get().chats[bot.id])
            // A bot of another computer that left the list read now (this device lost access to it) takes its copy here
            // with it: messages, draft, notes and read mark.
            const gone = remote ? get().bots.filter((bot) => bot.lives && !list.some((kept) => kept.id === bot.id)).map((bot) => bot.id) : []
            for (const botId of gone) readSeq.delete(botId)
            set((state) => {
              // A list that brought nothing new keeps the bots held, so the open chat does not render again.
              const bots = keepEqualById(state.bots, list)
              // Its marks go with it (the service drops its own copy of them too).
              const dropped = gone.length ? {
                chats: withoutKeys(state.chats, gone), chatLoad: withoutKeys(state.chatLoad, gone), drafts: withoutKeys(state.drafts, gone),
                notes: withoutKeys(state.notes, gone), replyingTo: withoutKeys(state.replyingTo, gone), marks: withoutKeys(state.marks, gone)
              } : {}
              // A live chip lasts while its bot works.
              const working = Object.entries(state.live).filter(([id]) => list.some((bot) => bot.id === id && presenceBusy(summaryPresence(bot))))
              const live = working.length === Object.keys(state.live).length ? state.live : Object.fromEntries(working)
              // A chip lasts while its activation (a chat turn or a piece of work) runs.
              const running = new Set(list.flatMap((bot) => [...(bot.chat ? [bot.chat.activationId] : []), ...(bot.work ?? []).map((item) => item.id)]))
              const kept = Object.entries(state.activity).filter(([id]) => running.has(id))
              const activity = kept.length === Object.keys(state.activity).length ? state.activity : Object.fromEntries(kept)
              const said = Object.entries(state.statuses).filter(([id]) => running.has(id))
              const statuses = said.length === Object.keys(state.statuses).length ? state.statuses : Object.fromEntries(said)
              const remoteListProblem = remoteListNotice('problem' in read ? read.problem : undefined, elsewhere.length)
              return { bots, remoteComputers, allComputers, loaded: true, remoteListProblem, live, activity, statuses, ...dropped, ...celebrate(state.bots, bots) }
            })
            for (const bot of back) void get().loadChat(bot.id)
          } catch {
            // A missed list is listed again by the next event or poll; the open chat keeps what it has.
            if (owner === epoch) set({ loaded: true })
          }
        } while (refreshAgain && owner === epoch)
      })()
      refreshOperation = operation
      try { await operation } finally { if (refreshOperation === operation) refreshOperation = undefined }
    },

    async loadChat(botId) {
      const owner = epoch
      // A chat with nothing held yet says it is loading, and that it failed with Retry; one already shown just updates.
      const first = !get().chats[botId]
      if (first) set((state) => ({ chatLoad: { ...state.chatLoad, [botId]: 'loading' } }))
      // Pictures of a bot of another computer that could not be read are tried again as its chat is read again.
      forgetFailedRemoteFiles(botId)
      againPictures(remoteBotPicturesOf(botId))
      // Its copies known here are asked for again: kept on this computer as recently shown, or read again if let go.
      recheckRemoteCopies(botId, readRemoteFile)
      const asked = cacheOf(botId).messages.at(-1)?.seq ?? 0
      const came = startRead(botId)
      try {
        // A bot of another computer names no limit: its computer still sends its newest page, and a copy here, read when
        // it does not answer, comes whole, so a quote of any message the copy holds still lands.
        const page = await bots().messages(botId, isRemoteBot(botId) ? {} : { limit: BOT_CHAT_PAGE })
        if (owner !== epoch) return
        if (!removed.has(botId)) handOverPreviews(botId, get().pending[botId] ?? [], page.messages)
        set((state) => {
          if (removed.has(botId)) return {}
          const chatLoad = withoutKey(state.chatLoad, botId)
          // A page from the bot short of the start that does not reach what is held leaves a gap (rows were missed), and
          // so may what a stale copy was mixed with: it starts the chat over. A stale copy never drops a row held.
          const current = state.chats[botId]
          const first = Math.min(...page.messages.map((message) => message.seq))
          const more = !reachesStart(botId, page)
          const gap = !page.stale && more && (Boolean(current?.stale) || !(current?.messages ?? []).some((message) => message.seq === first))
          // A page that reaches the start is the whole chat: a message held when it was asked for that isn't in it was
          // deleted (the chat was cleared from another device).
          const whole = !page.stale && !more
          const held = (current?.messages ?? []).filter((message) => (whole ? message.seq > asked : !gap || message.seq > first))
          // What came while the page was read is newer than it. One older than the page comes with its own.
          const messages = upsert(botId, held, [...page.messages, ...came.filter((message) => !more || message.seq >= first)])
          // What waits on the owner: the page's `open`, whatever its age. A copy, which has none, keeps what was held.
          const open = withOpen(botId, page.open ? withOpen(botId, [], page.open) : current?.open ?? [], [...page.messages, ...came])
          const { [botId]: _old, ...live } = state.live
          return {
            // A stale copy short of a page is not the whole chat: `stale` keeps it from reading as such.
            chats: { ...state.chats, [botId]: { messages, hasMore: more, loadingOlder: false, loaded: true, stale: Boolean(page.stale), open } },
            // A message this window sent that the read shows saved (its answer lost with the connection) is sent.
            ...withoutSent(state, botId, page.messages),
            live: page.live ? { ...live, [botId]: page.live } : live,
            ...(page.live?.status ? { statuses: { ...state.statuses, [page.live.activationId]: page.live.status } } : {}),
            chatLoad
          }
        })
        settleSends(page.messages)
      } catch (cause) {
        if (owner !== epoch) return
        const held = get().chats[botId]
        if (held) {
          fail(owner, cause, botId)
          // What is held may lack newer messages: it shows no message gone until a read succeeds.
          set((state) => (state.chats[botId] ? { chats: { ...state.chats, [botId]: { ...state.chats[botId]!, loaded: false } } } : {}))
        } else set((state) => ({ chatLoad: { ...state.chatLoad, [botId]: 'failed' } }))
      } finally { reads.get(botId)?.delete(came) }
    },

    loadOlder(botId) {
      // A page already on its way is the one asked for again: whoever waits on it waits for that page.
      const loading = olderLoads.get(botId)
      if (loading) return loading
      if (removed.has(botId)) return Promise.resolve('cancelled')
      const cache = cacheOf(botId)
      // Only a chat read from the bot itself, not a copy or a read that failed, can show its start was reached.
      const proven = () => { const now = cacheOf(botId); return now.loaded && !now.stale }
      if (cache.loadingOlder) return Promise.resolve('failed')
      if (!cache.hasMore || !cache.messages.length) return Promise.resolve(proven() ? 'exhausted' : 'failed')
      const owner = epoch
      const beforeSeq = cache.messages[0]!.seq
      set((state) => ({ chats: { ...state.chats, [botId]: { ...cache, loadingOlder: true } } }))
      const came = startRead(botId)
      const operation: Promise<BotOlderLoad> = (async (): Promise<BotOlderLoad | 'moved'> => {
        try {
          const page = await bots().messages(botId, { beforeSeq, limit: BOT_CHAT_PAGE })
          if (owner !== epoch || removed.has(botId)) return 'cancelled'
          // The chat started over meanwhile (`loadChat`): the page is older than a chat that no longer starts at its cursor.
          if (cacheOf(botId).messages[0]?.seq !== beforeSeq) {
            set((state) => (state.chats[botId] ? { chats: { ...state.chats, [botId]: { ...state.chats[botId]!, loadingOlder: false } } } : {}))
            return 'moved'
          }
          const start = reachesStart(botId, page)
          const older = page.messages.some((message) => message.seq < beforeSeq)
          // A page from the bot that reaches the start ends the chat; nothing older from a copy, or short of the start, proves nothing.
          const outcome: BotOlderLoad = older ? 'loaded' : start && !page.stale ? 'exhausted' : 'failed'
          set((state) => {
            const current = state.chats[botId] ?? cache
            const stale = current.stale || Boolean(page.stale)
            const hasMore = outcome === 'failed' ? current.hasMore : !start
            const from = hasMore ? Math.min(...page.messages.map((message) => message.seq)) : -Infinity
            const brought = [...page.messages, ...came.filter((message) => message.seq < beforeSeq && message.seq >= from)]
            return { chats: { ...state.chats, [botId]: { ...current, messages: upsert(botId, current.messages, brought), open: withOpen(botId, current.open, brought), hasMore, loadingOlder: false, stale } } }
          })
          return outcome === 'exhausted' && !proven() ? 'failed' : outcome
        } catch (cause) {
          if (owner !== epoch) return 'cancelled'
          set((state) => ({ error: errorText(cause), errorBotId: botId, chats: { ...state.chats, [botId]: { ...cacheOf(botId), loadingOlder: false } } }))
          return 'failed'
        } finally {
          reads.get(botId)?.delete(came)
          if (owner === epoch) olderLoads.delete(botId)
        }
        // A dropped page is asked for again, from where the chat starts now.
      })().then((outcome) => (outcome === 'moved' ? get().loadOlder(botId) : outcome))
      olderLoads.set(botId, operation)
      return operation
    },

    async findMessage(botId, messageId, isCurrent = () => true) {
      const owner = epoch
      const held = () => cacheOf(botId).messages.some((message) => message.id === messageId)
      for (;;) {
        if (owner !== epoch || !isCurrent()) return 'cancelled'
        if (held()) return 'found'
        // Absence counts only for a chat read from the bot itself, back to its first message; a copy is still searched.
        const cache = cacheOf(botId)
        if (!cache.hasMore) return cache.loaded && !cache.stale ? 'gone' : 'failed'
        const outcome = await get().loadOlder(botId)
        if (owner !== epoch || !isCurrent()) return 'cancelled'
        if (held()) return 'found'
        if (outcome === 'exhausted') return 'gone'
        if (outcome !== 'loaded') return outcome
      }
    },

    markRead(botId) {
      const { messages, open } = cacheOf(botId)
      // What waits on the list above the message box is in sight too, and may be newer than the chat's last message.
      const last = [...messages.slice(-1), ...open].sort(bySeq).at(-1)
      if (!last || (readSeq.get(botId) ?? 0) >= last.seq) return
      // Read state lives with the bot: a computer that is offline is told once it is back and its chat is read again.
      if (get().bots.find((bot) => bot.id === botId)?.lives?.offline) return
      readSeq.set(botId, last.seq)
      set((state) => ({ bots: state.bots.map((bot) => (bot.id === botId && bot.unread ? { ...bot, unread: 0 } : bot)) }))
      void bots().markRead(botId, last.seq).catch(() => readSeq.delete(botId))
    },

    typing(botId) {
      const now = Date.now()
      if (now - (typingSent.get(botId) ?? -Infinity) < BOT_TYPING_SIGNAL_MS) return
      // A computer that is offline holds nothing: its bots post nothing to hold.
      if (get().bots.find((bot) => bot.id === botId)?.lives?.offline) return
      typingSent.set(botId, now)
      void bots().typing(botId).catch(() => typingSent.delete(botId))
    },

    async bringUp(botId, messageId) {
      if (!cacheOf(botId).open.some((message) => message.waiting && (messageId === undefined || message.id === messageId))) return
      if (get().bots.find((bot) => bot.id === botId)?.lives?.offline) return
      const owner = epoch
      if (messageId !== undefined) set({ error: null })
      try {
        const message = await bots().bringUp(botId, messageId)
        // One no longer waiting here was brought up, and maybe answered, before this answer came: that is newer.
        if (message && owner === epoch && cacheOf(botId).open.some((held) => held.id === message.id && held.waiting)) putMessages(botId, [message])
      } catch (cause) {
        // Nobody asked for the one that comes up by itself: it only stays on the list.
        if (messageId !== undefined) fail(owner, cause, botId)
      }
    },

    focusRemote(botId, focused) {
      const count = (focusedRemote.get(botId) ?? 0) + (focused ? 1 : -1)
      if (count > 0) focusedRemote.set(botId, count)
      else focusedRemote.delete(botId)
      // Only the first view to show it and the last to leave it tell the service.
      if (focused ? count === 1 : count <= 0) void bots().focus(botId, focused).catch(() => undefined)
    },

    addNote(botId, text, error) {
      const note: BotLocalNote = { id: `note:${crypto.randomUUID()}`, at: new Date().toISOString(), text, ...(error ? { error: true as const } : {}) }
      set((state) => ({ notes: { ...state.notes, [botId]: [...(state.notes[botId] ?? []), note] } }))
    },

    async loadModelInfo(botId) {
      const owner = epoch
      // A read asked for later wins: one that started before a change and answers after it is older than what is shown.
      const asked = (modelReads.get(botId) ?? 0) + 1
      modelReads.set(botId, asked)
      try {
        const info = await bots().model(botId)
        if (owner === epoch && modelReads.get(botId) === asked) set((state) => ({ modelInfo: { ...state.modelInfo, [botId]: info } }))
        return null
      } catch (cause) {
        return errorText(cause)
      }
    },

    async loadReach(botId) {
      // A bot of another computer: answered here, with the marks of the tags this computer carried on (`BotCarrier`).
      reachAsked.add(botId)
      const owner = epoch
      try {
        const view = await bots().reach(botId)
        if (owner === epoch) set((state) => ({
          reach: { ...state.reach, [botId]: view },
          reachSeen: view.bots.length ? { ...state.reachSeen, ...Object.fromEntries(view.bots.map((entry) => [entry.id, { name: entry.name, ...(entry.computer ? { computer: entry.computer } : {}) }])) } : state.reachSeen
        }))
      } catch {
        // An older service, or none now: nothing across computers is offered.
      }
    },

    setDraft(botId, text) {
      // The places of a failed send are those of the draft given back, as it is: words typed again are nobody's quote.
      const failed = failedSends.get(botId)
      if (failed?.quotes && text !== get().drafts[botId]) failedSends.set(botId, { ...failed, quotes: undefined })
      set((state) => ({ drafts: { ...state.drafts, [botId]: text } }))
    },
    setAttachments(botId, attachments) { set((state) => ({ attachments: { ...state.attachments, [botId]: attachments } })) },
    addReference(botId, reference) {
      set((state) => {
        const current = state.references[botId] ?? []
        if (current.some((entry) => entry.id === reference.id)) return {}
        return { references: { ...state.references, [botId]: [...current, reference] } }
      })
    },
    removeReference(botId, referenceId) {
      set((state) => ({ references: { ...state.references, [botId]: (state.references[botId] ?? []).filter((entry) => entry.id !== referenceId) } }))
    },
    setReplyingTo(botId, quote) {
      set((state) => {
        const replyingTo = { ...state.replyingTo }
        if (quote) replyingTo[botId] = quote
        else delete replyingTo[botId]
        return { replyingTo }
      })
    },

    async send(botId, spokenText, onSaved, options) {
      // The owner's message ends the hold on the bot's messages: the next key they press starts one again at once.
      typingSent.delete(botId)
      // A file's chip goes as its bracket (`[image: shot.png]`), as a thread's prompt sends it: the bot reads which file
      // is meant where (it gets every file by its path), and the bubble draws the bracket as the file's chip again.
      const typedText = spokenText?.trim() ?? expandComposerAttachmentChips(
        expandComposerBotChips(expandComposerThreadChips(expandComposerQuotes(get().drafts[botId] ?? ''))),
        (entry) => formatSentChip({ kind: entry.kind, name: entry.name }) || entry.name
      ).trim()
      // A bot of another computer takes words and files; this computer's threads are not sent there.
      const remote = isRemoteBot(botId)
      // An `@Name` typed without picking it, for a bot of another computer a message here reaches, goes as its tag too.
      const typed = remote ? typedText : tagTypedBots(typedText, get().reach[botId]?.bots ?? [])
      const attachments = get().attachments[botId] ?? []
      const references = remote ? [] : get().references[botId] ?? []
      // Words said in voice chat are no answer to a card (`mayAnswerCard`): its "Answering" line stays in the composer.
      const quoted = get().replyingTo[botId]
      const replyTo = quoted && !mayAnswerCard(options) && get().chats[botId]?.open.some((message) => message.id === quoted.id) ? undefined : quoted
      // Each thread pill goes as its link on a line of its own: the chat shows it as the thread's chip, and the bot reads
      // the thread by reference.
      const text = [typed, references.flatMap((reference) => (reference.threadId ? [threadLink(reference.threadId)] : [])).join('\n')].filter(Boolean).join('\n\n')
      if (!text && !attachments.length) return
      const refusal = attachmentsRefusal(attachments)
      if (refusal) {
        set({ error: refusal, errorBotId: botId })
        if (spokenText !== undefined) throw new Error(refusal)
        return
      }
      // A bot of another computer takes as many UTF-8 bytes as its computer checks: a longer message stays in the box.
      if (remote && utf8.encode(text).byteLength > MAX_REMOTE_BOT_CHAT_BYTES) {
        set({ error: MESSAGE_TOO_LONG, errorBotId: botId })
        if (spokenText !== undefined) throw new Error(MESSAGE_TOO_LONG)
        return
      }
      const owner = epoch
      // The same words sent again after a failure reuse their request id, so they are not sent twice. Words sent
      // again while the first are still on their way are a second message, with their own id.
      const previous = failedSends.get(botId)
      // Where its quotes were selected in this chat: the bot is told, and the quote leads back there. A draft given back
      // after a failure has the quotes as text, so the failed send's sources stand for them; the same words selected
      // again somewhere else are another message. Matched by the words before a bot named in them became its tag.
      const quotes = spokenText === undefined ? sentQuoteSourcesOf(get().drafts[botId] ?? '', typedText, botId).filter((source): source is SentQuoteSource => 'start' in source) : []
      const admission = previous?.text === text && previous.replyToId === replyTo?.id && (!quotes.length || JSON.stringify(quotes) === JSON.stringify(previous.quotes))
        ? previous
        : { text, ...(replyTo ? { replyToId: replyTo.id } : {}), ...(quotes.length ? { quotes } : {}), clientRequestId: options?.requestId ?? crypto.randomUUID() }
      failedSends.delete(botId)
      const shown: BotChatMessage = {
        seq: Number.MAX_SAFE_INTEGER, id: pendingId(admission.clientRequestId), at: new Date().toISOString(), author: 'owner', kind: 'text',
        text, chips: [], ...(attachments.length ? { attachments: attachments.map((attached) => ({ name: attached.file.name, path: '', ...(attached.previewUrl ? { previewUrl: attached.previewUrl } : {}) })) } : {}),
        ...(replyTo ? { replyTo } : {}), ...(admission.quotes ? { quotes: admission.quotes } : {})
      }
      set((state) => ({
        error: null,
        drafts: spokenText === undefined ? { ...state.drafts, [botId]: '' } : state.drafts,
        attachments: { ...state.attachments, [botId]: [] },
        references: { ...state.references, [botId]: [] },
        replyingTo: replyTo ? withoutKey(state.replyingTo, botId) : state.replyingTo,
        pending: { ...state.pending, [botId]: [...(state.pending[botId] ?? []), shown] }
      }))
      const previews = attachments.flatMap((attached) => (attached.previewUrl ? [attached.previewUrl] : []))
      let attempt: (() => Promise<BotChatMessage>) | undefined
      try {
        const files = await Promise.all(attachments.map(attachmentOf))
        const sendOptions = { ...(options?.spoken ? { spoken: true as const } : {}), ...(admission.quotes ? { quotes: admission.quotes } : {}) }
        attempt = () => bots().send(botId, text, admission.clientRequestId, files, replyTo?.id, ...(Object.keys(sendOptions).length ? [sendOptions] as const : []))
        // Sent again with the same request id while no answer comes, and ended in a bounded time (`botSendRetry.ts`).
        // A message with files is sent again only after an attempt failed, never beside one still going up.
        const message = settleSent(owner, botId, shown, previews, await sendUntilSettled(admission.clientRequestId, attempt, { overlap: files.length === 0 }))
        if (message) onSaved?.(message)
      } catch (cause) {
        if (owner !== epoch) return
        // It failed on its way and may have arrived: the bubble stays in the chat, "Not sent · Retry", with its words and
        // pictures; Retry sends it again with the same request id, so it is never saved twice.
        if (attempt && notSentOnItsWay(cause)) {
          unsentSends.set(shown.id, { botId, clientRequestId: admission.clientRequestId, attempt, previews, overlap: attachments.length === 0 })
          set((state) => (state.pending[botId]?.some((entry) => entry.id === shown.id) ? { unsent: { ...state.unsent, [shown.id]: true } } : {}))
          if (spokenText !== undefined) throw cause
          return
        }
        // Nothing was sent: the words and files go back into the composer.
        failedSends.set(botId, admission)
        set((state) => ({
          error: errorText(cause),
          errorBotId: botId,
          drafts: { ...state.drafts, [botId]: spokenText === undefined ? state.drafts[botId] || typed : withDraftAppended(state.drafts[botId] ?? '', typed) },
          // The unsent threads come back, before any pasted while it was sending.
          references: { ...state.references, [botId]: [...references, ...(state.references[botId] ?? []).filter((entry) => !references.some((sent) => sent.id === entry.id))] },
          attachments: { ...state.attachments, [botId]: state.attachments[botId]?.length ? state.attachments[botId]! : attachments },
          replyingTo: replyTo && !state.replyingTo[botId] ? { ...state.replyingTo, [botId]: replyTo } : state.replyingTo,
          pending: { ...state.pending, [botId]: (state.pending[botId] ?? []).filter((entry) => entry.id !== shown.id) }
        }))
        if (spokenText !== undefined) throw cause
      }
    },

    async retryUnsent(botId, bubbleId) {
      const unsent = unsentSends.get(bubbleId)
      const shown = get().pending[botId]?.find((entry) => entry.id === bubbleId)
      if (!unsent || unsent.botId !== botId || !shown || retryingUnsent.has(bubbleId)) return
      retryingUnsent.add(bubbleId)
      const owner = epoch
      set((state) => ({ error: null, unsent: withoutKey(state.unsent, bubbleId) }))
      try {
        settleSent(owner, botId, shown, unsent.previews, await sendUntilSettled(unsent.clientRequestId, unsent.attempt, { overlap: unsent.overlap }))
        unsentSends.delete(bubbleId)
      } catch (cause) {
        if (owner !== epoch || !get().pending[botId]?.some((entry) => entry.id === bubbleId)) return
        if (notSentOnItsWay(cause)) {
          set((state) => ({ unsent: { ...state.unsent, [bubbleId]: true } }))
          return
        }
        // Refused this time: the bubble goes, and the words and their quote go back into the composer, as a first
        // send's do. A quote picked since stays.
        unsentSends.delete(bubbleId)
        for (const url of unsent.previews) if (!handedOver.delete(url)) URL.revokeObjectURL(url)
        set((state) => ({
          error: errorText(cause),
          errorBotId: botId,
          drafts: { ...state.drafts, [botId]: state.drafts[botId] || shown.text },
          replyingTo: shown.replyTo && !state.replyingTo[botId] ? { ...state.replyingTo, [botId]: shown.replyTo } : state.replyingTo,
          pending: { ...state.pending, [botId]: (state.pending[botId] ?? []).filter((entry) => entry.id !== bubbleId) }
        }))
      } finally {
        retryingUnsent.delete(bubbleId)
      }
    },

    async retry(botId, messageId) {
      const messages = cacheOf(botId).messages
      const failed = messages.find((message) => message.id === messageId)
      const again = failed ? botRetryOf(messages, failed) : null
      if (!again) return
      const owner = epoch
      const clientRequestId = retrySends.get(messageId) ?? crypto.randomUUID()
      retrySends.set(messageId, clientRequestId)
      set({ error: null })
      try {
        // A file of a bot of another computer is sent again from its copy here, read first when there is none.
        const files = await filesToSend(botId, again.attachments, readRemoteFile)
        const message = await bots().send(botId, again.text, clientRequestId, files, again.replyTo, ...(again.quotes ? [{ quotes: again.quotes }] as const : []))
        if (owner !== epoch) return
        putMessages(botId, [message])
      } catch (cause) { fail(owner, cause, botId) }
    },

    async stop(botId, activationId) {
      const owner = epoch
      try { await bots().stop(botId, activationId); if (owner === epoch) void get().refresh() } catch (cause) { fail(owner, cause, botId) }
    },

    async stopWork(botId, workId) {
      const owner = epoch
      try { await bots().stopWork(botId, workId); if (owner === epoch) void get().refresh() } catch (cause) { fail(owner, cause, botId) }
    },

    async resumeBrowserAsk(botId, workId, askId) {
      const owner = epoch
      try { await bots().resumeBrowserAsk(botId, workId, askId); if (owner === epoch) void get().refresh() } catch (cause) { fail(owner, cause, botId) }
    },

    async answer(botId, askId, answer) {
      const owner = epoch
      set({ error: null })
      try {
        const message = await bots().answer(botId, askId, answer)
        if (owner !== epoch) return
        putMessages(botId, [message])
        void get().refresh()
      } catch (cause) { fail(owner, cause, botId) }
    },

    async snoozeReminder(botId, messageId, choice) {
      const owner = epoch
      set({ error: null })
      try {
        const message = await bots().snoozeReminder(botId, messageId, choice)
        if (owner !== epoch) return false
        putMessages(botId, [message])
        void get().refresh()
        return true
      } catch (cause) {
        if (owner !== epoch) return false
        fail(owner, cause, botId)
        void get().loadChat(botId)
        return false
      }
    },
    async answerAction(botId, actionId, digest, answer) {
      const card = get().chats[botId]?.messages.find(message => message.action?.actionId === actionId)?.action
      const names = { botName: get().bots.find(bot => bot.id === botId)?.name, serverName: card?.serverName }
      const owner = epoch
      try {
        await bots().answerAction(botId, actionId, digest, answer)
        if (owner === epoch) { await get().loadChat(botId); void get().refresh() }
        return null
      } catch (cause) {
        if (owner !== epoch) throw cause
        await get().loadChat(botId)
        const refusal = botActionRefusal(cause, names)
        // A gone row unmounts its card, so its refusal belongs in the chat's existing notice.
        if (owner === epoch && !get().chats[botId]?.messages.some(message => message.action?.actionId === actionId)) fail(owner, refusal ? { message: refusal.text } : cause, botId)
        return refusal ?? { reason: String((cause as { code?: unknown } | null)?.code ?? 'request_failed'), text: errorText(cause) }
      }
    },
    async answerChainHold(botId, holdId, answer) {
      const owner = epoch
      try {
        await bots().answerChainHold(botId, holdId, answer)
      } finally {
        // Sent, stopped or answered elsewhere first: the chat and the card follow what the service holds now.
        if (owner === epoch) { void get().loadChat(botId); void get().refresh() }
      }
    },
    async answerQuestion(botId, questionId, answer) {
      const owner = epoch
      set({ error: null })
      try {
        // An answer is sent once: a second one while it is on its way is the component's to hold off.
        const { message, question } = await bots().answerQuestion(botId, questionId, answer, crypto.randomUUID())
        if (owner !== epoch) return false
        putMessages(botId, question ? [question, message] : [message])
        void get().refresh()
        return true
      } catch (cause) {
        if (owner !== epoch) return false
        fail(owner, cause, botId)
        // Answered meanwhile (on another device) or no longer open: the chat reads the question as it is now.
        const code = String((cause as { code?: unknown } | null)?.code ?? '')
        if (code === 'question_answered' || code === 'question_closed') void get().loadChat(botId)
        return false
      }
    },

    async skipQuestion(botId, questionId) {
      const owner = epoch
      set({ error: null })
      try {
        const { question } = await bots().skipQuestion(botId, questionId)
        if (owner !== epoch) return false
        if (question) putMessages(botId, [question])
        void get().refresh()
        return true
      } catch (cause) {
        if (owner !== epoch) return false
        fail(owner, cause, botId)
        // Answered meanwhile (on another device) or no longer open: the chat reads the question as it is now.
        const code = String((cause as { code?: unknown } | null)?.code ?? '')
        if (code === 'question_answered' || code === 'question_closed') void get().loadChat(botId)
        return false
      }
    },

    async react(botId, messageId, emoji) {
      const owner = epoch
      const before = get().chats[botId]?.messages.find((message) => message.id === messageId)
      if (!before) return
      const key = `${botId}:${messageId}`
      const pick = ++reactionPicks
      const entry = reactions.get(key) ?? { confirmed: before.reaction, latest: pick }
      entry.latest = pick
      reactions.set(key, entry)
      const shown = (reaction: string | undefined) => {
        const now = get().chats[botId]?.messages.find((message) => message.id === messageId)
        if (!now) return
        const { reaction: _old, ...rest } = now
        putMessages(botId, [reaction === undefined ? rest : { ...rest, reaction }])
      }
      shown(emoji ?? undefined)
      set({ error: null })
      try {
        const message = await bots().react(botId, messageId, emoji)
        if (owner !== epoch) return
        entry.confirmed = message.reaction
        if (entry.latest !== pick) return
        reactions.delete(key)
        putMessages(botId, [message])
      } catch (cause) {
        if (owner !== epoch || entry.latest !== pick) return
        reactions.delete(key)
        shown(entry.confirmed)
        fail(owner, cause, botId)
      }
    },

    async undoSettings(botId, messageId) {
      const owner = epoch
      set({ error: null })
      try {
        const message = await bots().undoSettings(botId, messageId)
        if (owner === epoch) putMessages(botId, [message])
      } catch (cause) {
        if (owner === epoch) fail(owner, cause, botId)
      }
    },

    async loadMemory(botId) {
      const owner = epoch
      try {
        const listing = await bots().memory(botId)
        if (owner !== epoch) return
        const entries = listing.entries.filter((entry) => entry.status === 'active' && entry.text)
        set((state) => ({ memory: { ...state.memory, [botId]: keepEqualById(state.memory[botId] ?? [], entries) }, memoryError: withoutKey(state.memoryError, botId) }))
      } catch (cause) {
        if (owner === epoch) set((state) => ({ memoryError: { ...state.memoryError, [botId]: errorText(cause) } }))
      }
    },

    openMemory(botId, focus) {
      set({ memoryOpen: { botId, ...(focus ? { focus } : {}) } })
      void get().loadMemory(botId)
    },

    closeMemory() { set({ memoryOpen: null }) },

    async forgetMemory(botId, id) {
      const owner = epoch
      try {
        await bots().forgetMemory(botId, id)
        if (owner === epoch) set((state) => ({ memory: { ...state.memory, [botId]: (state.memory[botId] ?? []).filter((entry) => entry.id !== id) } }))
        return null
      } catch (cause) {
        return errorText(cause)
      }
    },

    async editMemory(botId, ref, text) {
      const owner = epoch
      try {
        const entry = await bots().editMemory(botId, ref, text)
        if (owner === epoch) set((state) => ({ memory: { ...state.memory, [botId]: (state.memory[botId] ?? []).map((item) => (item.id === entry.id ? entry : item)) } }))
        return null
      } catch (cause) {
        return errorText(cause)
      }
    },

    askAboutMemory(botId, text) {
      // The composer's reply pill, at the end of what is already typed; on send it becomes the words in quotes.
      const token = registerQuote(text)
      set((state) => {
        const draft = state.drafts[botId] ?? ''
        return { memoryOpen: null, drafts: { ...state.drafts, [botId]: insertQuoteToken(draft, draft.length, draft.length, token).value } }
      })
      window.requestAnimationFrame(() => {
        const field = document.querySelector<HTMLTextAreaElement>('.bot-input-area .composer-input')
        field?.focus()
        field?.setSelectionRange(field.value.length, field.value.length)
      })
    },

    async exportMemory(botId, askId) {
      const owner = epoch
      set({ error: null })
      try {
        const dir = await window.mousse.dialog.pickFolder({ title: 'Choose a folder for the bot’s memory', buttonLabel: 'Save here' })
        // Cancelled: the card stays open, so the owner can pick again or say Not now.
        if (!dir || owner !== epoch) return
        await bots().exportMemory(botId, dir)
        if (owner !== epoch) return
        const message = await bots().answer(botId, askId, 'allow')
        if (owner === epoch) putMessages(botId, [message])
      } catch (cause) { fail(owner, cause, botId) }
    },

    async exportMemoryTo(botId, askId, dir) {
      const owner = epoch
      try {
        await bots().exportMemory(botId, dir)
        if (owner !== epoch) return undefined
        const message = await bots().answer(botId, askId, 'allow')
        if (owner === epoch) putMessages(botId, [message])
        return undefined
      } catch (cause) {
        return errorText(cause)
      }
    },

    openNewBot() { set({ newBotOpen: true, error: null, errorBotId: null }) },

    closeNewBot() { set({ newBotOpen: false, error: null }) },

    setNewBotDraft(change) { set((state) => ({ newBotDraft: { ...state.newBotDraft, ...change } })) },

    seedNewBotRows(last, offered, suggested) {
      set((state) => {
        const { slots, step } = state.newBotDraft
        const rows = slots ?? last
        const keep = (pick: BotModelPick | null | undefined) => (pick && offered(pick) ? pick : null)
        // A pick that is gone leaves its row empty, for the owner to pick again; only a row never picked is suggested.
        const next = { talk: rows?.talk ? keep(rows.talk) : suggested ?? null, work: keep(rows?.work) }
        // A refused create whose Work pick is the one gone shows Work, under More options.
        const workGone = step === 'about' && state.error !== null && state.errorBotId === null && slots?.work && !next.work && next.talk
        return { newBotDraft: { ...state.newBotDraft, slots: next, ...(workGone ? { step: 'more' as const } : {}) } }
      })
    },

    setNewBotStep(step) { set((state) => ({ error: state.errorBotId === null ? null : state.error, newBotDraft: { ...state.newBotDraft, step } })) },

    create(input, from) {
      if (createOperation) return createOperation
      // An unconfirmed create is only ever sent again as it was (#2746).
      if (get().newBotSent) return get().retryCreate()
      const key = JSON.stringify(input)
      if (pendingCreate?.key !== key) pendingCreate = { key, clientRequestId: crypto.randomUUID() }
      return sendCreate(input, pendingCreate.clientRequestId, null, from)
    },

    retryCreate() {
      return resend(false)
    },

    createAnew() {
      const sent = get().newBotSent
      if (!sent || createOperation) return
      stopRecheck()
      // A new request from here: what is sent next gets its own id.
      pendingCreate = undefined
      set({ newBotSent: null, newBotEarlier: { where: sent.where }, error: null, errorBotId: null })
    },

    async update(botId, change) {
      const owner = epoch
      set({ busy: true, error: null })
      try {
        const bot = await bots().update(botId, change)
        if (owner !== epoch) return false
        putBot(bot)
        set({ busy: false })
        return true
      } catch (cause) { fail(owner, cause, botId); return false }
    },

    async setPrompt(botId, description) {
      const owner = epoch
      try {
        const bot = await bots().update(botId, { description })
        if (owner === epoch) putBot(bot)
        return null
      } catch (cause) {
        return errorText(cause)
      }
    },

    async pause(botId) {
      const owner = epoch
      try { const bot = await bots().pause(botId); if (owner === epoch) putBot(bot) } catch (cause) { fail(owner, cause, botId) }
    },

    async resume(botId) {
      const owner = epoch
      try { const bot = await bots().resume(botId); if (owner === epoch) putBot(bot) } catch (cause) { fail(owner, cause, botId) }
    },

    async setPrivate(botId, on) {
      const owner = epoch
      try {
        const bot = await bots().setPrivate(botId, on)
        // One of another computer, made private, is seen there alone from now on: its list takes it out here.
        if (owner === epoch && !get().bots.find((entry) => entry.id === botId)?.lives) putBot(bot)
      } catch (cause) { fail(owner, cause, botId) }
    },

    async remove(botId) {
      const owner = epoch
      set({ busy: true, error: null })
      try {
        await bots().remove(botId)
        if (owner !== epoch) return false
        removed.add(botId)
        set((state) => {
          const { [botId]: _chat, ...chats } = state.chats
          const { [botId]: _detail, ...details } = state.details
          const { [botId]: _live, ...live } = state.live
          const { [botId]: _pending, ...pending } = state.pending
          return { bots: state.bots.filter((bot) => bot.id !== botId), chats, details, live, pending, busy: false, dialog: null, aboutOpen: false }
        })
        return true
      } catch (cause) { fail(owner, cause, botId); return false }
    },

    async transfer(botId, targetNode) {
      const owner = epoch
      set({ busy: true, error: null, errorBotId: null })
      try {
        const result = await bots().transfer(botId, targetNode)
        if (owner !== epoch) return null
        // A private one is seen on the computer it moved to alone: it leaves the list here, as one deleted.
        const seen = !(result.bot.private && result.bot.lives)
        if (seen) created.add(result.bot.id)
        readSeq.delete(botId)
        set((state) => {
          const movedMarks = state.marks[botId]
          const marksWithoutOld = withoutKey(state.marks, botId)
          const marks = movedMarks ? { ...marksWithoutOld, [result.bot.id]: movedMarks } : marksWithoutOld
          const remaining = state.bots.filter((bot) => bot.id !== botId && bot.id !== result.bot.id)
          return {
            bots: seen ? [...remaining, result.bot] : remaining,
            chats: withoutKey(state.chats, botId),
            chatLoad: withoutKey(state.chatLoad, botId),
            details: withoutKey(state.details, botId),
            modelInfo: withoutKey(state.modelInfo, botId),
            talkUsage: withoutKey(state.talkUsage, botId),
            modelRows: withoutKey(state.modelRows, botId),
            live: withoutKey(state.live, botId),
            pending: withoutKey(state.pending, botId),
            marks,
            busy: false,
            dialog: null,
            error: null,
            errorBotId: null
          }
        })
        void get().refresh()
        return result
      } catch (cause) {
        fail(owner, cause, botId)
        return null
      }
    },

    async loadDetail(botId) {
      const owner = epoch
      try {
        const detail = await bots().get(botId)
        if (owner === epoch && !removed.has(botId)) set((state) => ({ details: { ...state.details, [botId]: detail }, bots: replaceBot(state.bots, detail.summary) }))
      } catch (cause) { fail(owner, cause, botId) }
    },

    async setPermission(botId, permissionId, enabled) {
      const owner = epoch
      try {
        const detail = await bots().setPermission(botId, permissionId, enabled)
        if (owner === epoch) set((state) => ({ details: { ...state.details, [botId]: detail } }))
      } catch (cause) { fail(owner, cause, botId) }
    },

    async revokePermission(botId, permissionId) {
      const owner = epoch
      try {
        const detail = await bots().revokePermission(botId, permissionId)
        if (owner === epoch) set((state) => ({ details: { ...state.details, [botId]: detail } }))
      } catch (cause) { fail(owner, cause, botId) }
    },

    async removeSchedule(botId, scheduleId) {
      const owner = epoch
      try {
        const detail = await bots().removeSchedule(botId, scheduleId)
        if (owner === epoch) set((state) => ({ details: { ...state.details, [botId]: detail } }))
      } catch (cause) { fail(owner, cause, botId) }
    },

    async setSchedulePaused(botId, scheduleId, paused) {
      const owner = epoch
      const detail = await bots().setSchedulePaused(botId, scheduleId, paused)
      if (owner === epoch) set((state) => ({ details: { ...state.details, [botId]: detail } }))
    },

    async cancelReminder(botId, reminderId) {
      const owner = epoch
      try {
        const detail = await bots().cancelReminder(botId, reminderId)
        if (owner === epoch) set((state) => ({ details: { ...state.details, [botId]: detail } }))
        return true
      } catch (cause) {
        fail(owner, cause, botId)
        return false
      }
    },

    async restoreReminder(botId, reminderId) {
      const owner = epoch
      const detail = await bots().restoreReminder(botId, reminderId)
      if (owner === epoch) set((state) => ({ details: { ...state.details, [botId]: detail } }))
    }
  }
})

// A live reply follows its bot's chat turn and its messages: its message takes its place.
setBotLiveReplySources({ bots: () => useBotsStore.getState().bots, messages: (botId) => { const chat = useBotsStore.getState().chats[botId]; return chat ? [...chat.messages, ...chat.open] : [] } })
useBotsStore.subscribe((state, previous) => { if (state.bots !== previous.bots || state.chats !== previous.chats) noteBots() })
// A bot of another computer that leaves the list takes what this window kept of its files with it.
useBotsStore.subscribe((state, previous) => {
  if (state.bots === previous.bots) return
  const present = new Set(state.bots.map((bot) => bot.id))
  for (const bot of previous.bots) if (bot.lives && !present.has(bot.id)) forgetRemoteBot(bot.id)
})

/** Failures whose words come from the service and are meant for the owner as they are. */
const PLAIN_CREATE_FAILURES = new Set(['invalid_params', 'bot_invalid', 'bots_unavailable', 'model_unavailable'])

/**
 * What New bot says when Create bot fails and the bot was not made. A create that may have been made is not a failure:
 * New bot shows it as unconfirmed (`NewBotSent`). Sent again unchanged, a create reuses its request id.
 */
export function createFailureText(cause: unknown): string {
  const text = errorText(cause)
  if (PLAIN_CREATE_FAILURES.has(failureCode(cause)) && text) return text
  return 'Mousse couldn’t finish making the bot. What you wrote is kept: press Create bot to try again.'
}

/** A copy of an unconfirmed create without the reason its last ask failed. */
function withoutLastError(sent: NewBotSent): NewBotSent {
  if (sent.lastError === undefined) return sent
  const { lastError: _dropped, ...rest } = sent
  return rest
}

let pollers = 0
let pollTimer: ReturnType<typeof setInterval> | undefined

/** A poll tick: a hidden window (minimised) lists nothing, and lists again as soon as it shows. */
function pollVisible(): void {
  if (document.visibilityState !== 'hidden') void useBotsStore.getState().refresh()
}

/**
 * Lists the bots now and every 30 seconds while a view that shows them is mounted: the Chats tab's
 * sidebar and the chat pane. The sidebar can be shown without the pane (after a restart the pane
 * opens on Projects), so each lists them; they share one timer. A hidden window skips the ticks.
 */
export function useBotsPolling(): void {
  const profileId = useBotsStore((s) => s.profileId)
  useEffect(() => {
    void useBotsStore.getState().refresh()
    pollers += 1
    if (pollTimer === undefined) {
      pollTimer = setInterval(pollVisible, POLL_MS)
      document.addEventListener('visibilitychange', pollVisible)
    }
    return () => {
      pollers -= 1
      if (pollers === 0 && pollTimer !== undefined) {
        clearInterval(pollTimer)
        pollTimer = undefined
        document.removeEventListener('visibilitychange', pollVisible)
      }
    }
  }, [profileId])
}
