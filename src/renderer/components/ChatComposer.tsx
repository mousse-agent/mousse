import { searchedFolders, useFilesChanged } from '../lib/filesChanged'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import { SECFORM_COMMAND } from '../../shared/secform'
import type { ComponentProps, CSSProperties, ReactNode } from 'react'
import { File as FileIcon, IconPhoto, MessageSquare, Mic, Plus, RefreshCw, Reply, X } from '../lib/icons'
import { ComposerReplyBar, type ComposerReplyBarProps } from './ComposerReplyBar'
import { ComposerLinkPreview } from './LinkPreview'
import { useLinkPreview, useSettledLink } from '../lib/linkPreviews'
import { previewLinkIn, withoutLinkPreviews } from '../../shared/linkPreview'
import { ComposerAskHint, ComposerReviewBar } from './ComposerReviewBar'
import { ReviewAccountRowContent, ReviewModelRowContent, reviewMenuRows, reviewRowPick, reviewRowPickable, reviewModelDetail, type ReviewMenuRow } from './ReviewModelMenu'
import { COMPOSER_REVIEW_EVENT, REVIEW_COMPOSER_ATTRIBUTE, findModelMentionAtCaret, parseAskDraft, targetPick, type ComposerReviewDetail, type ComposerReviewTarget } from '../lib/composerReview'
import { noteReviewEffort, reviewAccountOf, reviewPickFor, type ReviewModel, type ReviewPick } from '../lib/modelReviewTargets'
import {
  REVIEW_CHIP_HEAD,
  findReviewChips,
  plainOrphanReviewChips,
  plainReviewChips,
  registerReviewChip,
  reviewChipParts,
  reviewChipRegistry,
  reviewChipRemoval,
  syncReviewChips
} from '../lib/composerReviewChips'
import type {
  FileSearchResponse,
  SkillChatMode
} from '../../shared/types'
import {
  applyMentionPick,
  filterComposerCommandSuggestions,
  filterSkillSuggestions,
  findInlineSkillToken,
  findEmojiQueryAtCaret,
  findMentionQueryAtCaret,
  findSlashQueryAtCaret,
  findThreadTagQueryAtCaret,
  isImeComposing,
  isMentionResultCurrent,
  fileMentionSuggestions,
  mentionItemReference,
  moveSelection,
  parseSkillsPickerQuery,
  pickerKeyAction,
  removeInlineSkillToken,
  slashSuggestions,
  type ComposerCommandDef,
  type ComposerSkill,
  type FileMentionItem
} from '../../shared/composerCommands'
import { ComposerEmojiStrip } from './ComposerEmojiStrip'
import { CommandRowContent, ComposerSuggestionList, MarkedText, markQuery, MentionRowContent, SkillRowContent, type SuggestionRow } from './ComposerSuggestionList'
import { ComposerFooter, STEER_BINDING, formatRecordingTime as formatDuration, isSteerKey, type ComposerRunProps } from './ComposerFooter'
import { markSteerKey, steersOnEnter, type SendMode } from '../lib/steerKey'
import { useThreadSendMode } from '../lib/sendMode'
import { FileAttachment } from '../chat/components/agent-elements/input/file-attachment'
import { viewKindForPath } from '../utils/fileEditor'
import { ImageGalleryProvider } from '../chat/components/agent-elements/image-gallery'
import { compactBitmap } from '../lib/pastedBitmap'
import { dataTransferFiles, isBitmapStandIn, nameDataTransferFiles, withClipboardOriginal } from '../utils/imageAttachments'
import { fileAttachments } from '../lib/composerFilePaths'
import { ATTACHMENT_LINES_ROOM, isLongPaste, longPasteFile, pastedTextBlock, pastedTextName } from '../lib/longPaste'
import { PastedTextPreview } from './PastedTextPreview'
import { formatAttachedFilesMarker } from '../../shared/attachedFilesMarker'
import type { ChatReference } from '../../shared/chatReferences'
import { formatChatReferences, MOUSSE_REFERENCE_MIME, parseChatReference, parseReferenceDragData } from '../../shared/chatReferences'
import { ownFileDrop, startDragOut } from '../lib/fileDragOut'
import { ChatReferencePill, REFERENCE_ICONS, openChatReference, referenceTitle } from './ReferencePill'
import { referenceIdOf, threadIdsInText } from '../lib/threadReference'
import { insertTranscript } from '../dictation/insertTranscript'
import { findWords } from '../dictation/missingSpeech'
import { useDictation } from '../dictation/useDictation'
import { useVoiceChat, type VoiceChat, type VoiceChatSource } from '../voice/useVoiceChat'
import type { VoiceSessionState } from '../voice/VoiceSession'
import { useCommand } from '../commands/commandRegistry'
import { formatBinding } from '../../shared/commands'
import { registerComposerDraftFlush, useAppStore } from '../stores/appStore'
import { openSettingsSection } from '../lib/settingsNavigation'
import { COMPOSER_SEND_EVENT } from '../lib/composerEvents'
import { takesConnectingHandover, useConnectingText, useServiceConnecting } from '../lib/serviceConnection'
import { ConnectingDots } from './ConnectingDots'
import { useComposerNotice } from './ComposerNotice'
import { composerMarkdownSpans, listContinuation, type MarkdownKind } from '../lib/composerMarkdown'
import {
  COMPOSER_QUOTE_EVENT,
  QUOTE_TAG_LENGTH,
  deleteQuoteTokenAt,
  expandComposerQuotes,
  findQuoteTokens,
  insertQuoteToken,
  quoteRegistry,
  quoteTokenAround,
  registerQuote,
  type ComposerQuoteDetail,
  type QuoteSource
} from '../lib/composerQuotes'
import {
  chipThreadLinks,
  expandComposerThreadChips,
  findThreadChips,
  rangeOverChips,
  registerThreadChip,
  threadChipAround,
  threadChipAtEdge,
  threadChipLabel,
  threadChipParts,
  threadChipRegistry
} from '../lib/composerThreadChips'
import { lastMessageFailure } from '../../shared/setupFailure'
import { threadLinkStatus } from '../../shared/threadAttention'
import { threadLink } from '../../shared/threadLink'
import { parseRef } from '../../shared/ref'
import { parseQualifiedId } from '../../shared/threadRef'
import { linkedThreadIdHere, threadComputerState, useComputers, useComputersStore, useSelfComputerKnown } from '../lib/computers'
import { matchEmoji, useEmoji, type EmojiMatch } from '../lib/emojiSearch'
import { threadTagDetail, threadTagFooter, threadTagRows, useThreadTagSearch, type ThreadTagRow } from '../lib/threadTags'
import { openFileInPanel, openLinkedThread } from '../utils/chatLinks'
import {
  attachmentChipKey,
  attachmentChipParts,
  attachmentChipRegistry,
  chipInsertion,
  expandComposerAttachmentChips,
  findAttachmentChips,
  hasTextAround,
  referenceChipKey,
  registerAttachmentChip,
  unregisterAttachmentChips,
  wordEdge,
  plainOrphanChips,
  ATTACHMENT_CHIP_HEAD,
  type AttachmentChipEntry,
  type AttachmentChipSpan
} from '../lib/composerAttachmentChips'
import { formatSentChip } from '../../shared/inlineAttachments'
import {
  botChipParts,
  botChipRegistry,
  chipBotTags,
  chipTypedBotNames,
  expandComposerBotChips,
  findBotChips,
  matchTaggableBots,
  registerBotChip,
  type TaggableBot
} from '../lib/composerBotChips'
import type { ComposerNames, NameRow } from '../lib/composerNames'
import { DEFAULT_BOT_LOOK, BOT_COLOUR_HEX, normalizeBotLook, type BotLook } from '../../shared/bots/personal/look'
import { BotFace } from './bots/face/BotFace'

import { admitAttachments, type ChipStatus } from '../lib/attachmentPreparation'
import { countRender } from '../chat/components/agent-elements/render-counts'
import { errorText } from '../lib/errorText'
import { runsWithoutAi } from '../lib/slashCommands'
import { PastedKeyHint, keyHintSent, useKeyHint, type ComposerKeyHint } from './PastedKeyHint'

export interface AttachedFile {
  id: string
  file: File
  previewUrl?: string
  /** Where the file already is on the thread's computer (a queued message given back): sent as this path. */
  path?: string
  /** What the chip and the message call the file, when not its file name: "Pasted text, 1,240 lines". */
  label?: string
  /** A long text paste kept as a file: it can be opened, and put back into the box as text. */
  pastedText?: boolean
  /** An image sent as its path, not inline: its original beside a smaller copy, or one that can't go inline. */
  asPath?: boolean
}

/** What the chip and the message call an attached file. */
export const attachedFileName = (attached: AttachedFile): string => attached.label ?? attached.file.name

export interface VoiceMessage {
  id: string
  blob: Blob
  duration: number
  url: string
}

/** A row of the composer's own `/` list (`commandSuggestions`): its label and action, and the text picking it puts in. */
export interface ComposerCommandSuggestion {
  key: string
  label: string
  description: string
  /** The box's text after picking it. */
  fill: string
  /** Enter (or a click) on it sends the box when it already reads `fill`, so a finished command runs in one press. */
  complete: boolean
  /** Why it can't run here: greyed, saying so, and picking it does nothing. */
  disabled?: string
}

const NO_COMMAND_SUGGESTIONS: ComposerCommandSuggestion[] = []
const NO_THREADS: never[] = []
const NO_PROJECTS: never[] = []
const NO_TAG_ROWS: ThreadTagRow[] = []
const NO_EMOJI: EmojiMatch[] = []

const HAS_TEXT = /\S/

/** How long typing rests before a draft the composer holds itself (`draftKey`) goes to its parent. */
export const COMPOSER_DRAFT_FLUSH_MS = 250

/**
 * The text a composer that holds its own draft shows (`draftKey`): `value` as typed, `prop` the parent's draft it last
 * matched. One object per draft key, changed in place, so the flush on a thread switch still has the old thread's text.
 */
export interface ComposerDraft {
  value: string
  key: string | undefined
  prop: string
}

/**
 * Takes the parent's draft (`prop`) into the composer's own. Another key starts from the parent's draft. Text typed
 * since the last flush stays when the parent's draft only grew at its end (a line an applet or panel appended): the
 * addition goes after it. Any other change from the parent (a clear on send, a message given back) replaces it.
 */
export function adoptComposerDraft(draft: ComposerDraft, prop: string, key: string | undefined): ComposerDraft {
  if (draft.key !== key) return { value: prop, key, prop }
  if (prop === draft.prop) return draft
  if (draft.value !== draft.prop && prop.length > draft.prop.length && prop.startsWith(draft.prop)) {
    draft.value += prop.slice(draft.prop.length)
  } else draft.value = prop
  draft.prop = prop
  return draft
}

const DRAFT_MIN_HEIGHT = 64
const DRAFT_MAX_HEIGHT = 200

/** The text box as its height was last measured. */
export interface DraftSize {
  value: string
  width: number
  height: number
}

/**
 * Whether the box's height cannot differ from the last measure: same width and the same text, or a box already at its
 * tallest whose text only grew at its end.
 */
export function draftHeightUnchanged(last: DraftSize, next: { value: string; width: number }): boolean {
  if (last.width !== next.width) return false
  if (last.value === next.value) return true
  return last.height >= DRAFT_MAX_HEIGHT && next.value.length > last.value.length && next.value.startsWith(last.value)
}

export interface ChatComposerProps {
  input: string
  /** A new draft; with `draftKey`, the key it was typed under (the thread may have changed since). */
  onInputChange: (value: string, draftKey?: string) => void
  /**
   * With a key, the composer keeps the draft as it is typed and gives it to `onInputChange` once typing rests, on blur,
   * before a send, when the key changes and when it unmounts: a keystroke redraws the composer only.
   */
  draftKey?: string
  /** Set to a call that gives the parent the draft typed so far at once (with `draftKey`). */
  draftFlushRef?: { current: (() => void) | null }
  attachedFiles: AttachedFile[]
  onAttachedFilesChange: (files: AttachedFile[]) => void
  voiceMessages: VoiceMessage[]
  onVoiceMessagesChange: (voices: VoiceMessage[]) => void
  references?: ChatReference[]
  /** Without it the composer takes no references: a dragged chat or thread is not dropped here (see `dropThreadsAsLinks`). */
  onAddReference?: (reference: ChatReference) => void | Promise<void>
  /**
   * A composer that takes no references but does take thread links (a bot of another computer): a thread dragged here
   * goes into the text as its link's chip, as a `#` pick leaves it, named with this computer so the other one finds it.
   */
  dropThreadsAsLinks?: boolean
  onRemoveReference?: (id: string) => void
  onReferenceError?: (message: string) => void
  /** Why a pasted thread link may not go in this chat, else null; a refused paste is not inserted. */
  pastedThreadRefusal?: (threadId: string) => string | null
  enabledSkills: ComposerSkill[]
  /** Why the skills cannot be listed now (another computer's, not read): the skills list says it instead of "No skills". */
  skillsUnavailable?: string
  /**
   * Where the skills list's Settings link goes: this computer's Integrations by default. Null shows no link (a chat on
   * another computer, whose skills no page here sets up).
   */
  onOpenSkillsSettings?: (() => void) | null
  /**
   * The model picker and context ring (see `ComposerFooter`). A thread's composer has them; a bot's
   * has none, as a bot picks its own model.
   */
  run?: ComposerRunProps
  /** `/` commands (`/clear`, `/compact`, …) are offered while typing; a bot's composer has none. */
  slashCommands?: boolean
  /**
   * The parent's own `/` list (a bot's chat commands): the rows for what the box holds now, or none. Shown with the same
   * keys as the thread's list: arrows move, Enter and Tab pick, Escape closes.
   */
  commandSuggestions?: (input: string) => ComposerCommandSuggestion[]
  loading?: boolean
  /** A run Stop can end, including one waiting on an approval or an answer; defaults to `loading`. */
  stoppable?: boolean
  stopping?: boolean
  disabled?: boolean
  readOnly?: boolean
  /** Accessible label for the message textarea when the placeholder alone is not enough. */
  ariaLabel?: string
  placeholder?: string
  /**
   * When false, hides the Attach button and file input, ignores dropped/pasted files, and pastes long text directly
   * instead of turning it into a text-file attachment (e.g. Spaces Groups, which send text only).
   */
  allowAttachments?: boolean
  /** Without attachments: a file was pasted or dropped and not taken, so the caller can say why. */
  onFilesRefused?: () => void
  /**
   * The thread or bot this composer writes to, kept with the text quoted here (`registerQuote`), so that only this
   * conversation's agent is told where in it the text was. Absent: nothing is told.
   */
  conversation?: string
  /** Text quoted into this composer stays out of local storage (`registerQuote`): a Group's messages are not kept there. */
  quotesInMemory?: boolean
  /**
   * Overrides the default non-empty trimmed check used to enable Send and Enter-to-send (e.g. signed Group text rules
   * that count U+FEFF as content and enforce byte/surrogate limits without trimming).
   */
  isTextValid?: (value: string) => boolean
  /**
   * Receives the inline `@skill` token (if any) so the parent can send this
   * prompt in skill mode without flipping the global chat mode. `steer` is set
   * when the text was sent as a steer during a run: it goes into the running turn.
   */
  onSend: (skillMode?: SkillChatMode, options?: { steer?: boolean }) => void
  /**
   * The steer chord in an empty composer while a reply runs: Send now on the newest message that waits (queued, or
   * steered and not read yet). Returns whether the press was for one.
   */
  onSendNewestNow?: () => boolean
  /** What the send button says it does, when the parent sends somewhere other than the thread (see `ComposerFooter`). */
  sendLabel?: string
  sendIcon?: ComponentProps<typeof ComposerFooter>['sendIcon']
  onStop?: () => void
  /** The thread's last sent prompt, which Up in an empty box brings back. */
  lastPrompt?: () => string | undefined
  /** When true, `/skills` is treated as literal text instead of opening the skill picker. */
  disableSkillsPicker?: boolean
  /** A row above the input, such as a subagent asking a question; it brings its own layout. */
  banner?: ReactNode
  /** A key in the draft: one quiet line under the composer to save it as a secret, never a block on Send. */
  keyHint?: ComposerKeyHint
  /**
   * Bots the `@` list offers to tag (a bot's chat: the owner's other bots; a thread: the owner's bots). A pick leaves the bot's chip, its face and
   * name, which goes as the bot's tag (`lib/composerBotChips.ts`); a tag of one of them typed, pasted or brought back
   * by Up becomes its chip too.
   */
  mentionBots?: readonly TaggableBot[]
  /** A Group: whom `@` names there, in place of bots to tag. */
  groupMentions?: ComposerNames
  /** A bot's chat: `@Name` typed for one of `mentionBots`, then a space or a new line, becomes its chip as a pick would. */
  chipTypedBots?: boolean
  /**
   * Turns on `#` thread tags (agent threads and bot chats): `#` lists the owner's threads on every computer by title, and
   * a pick leaves the thread's chip, its link naming the thread's computer. Says why a thread can't be tagged in this
   * chat (the short line its row shows, greyed), else null.
   */
  threadTagRefusal?: (threadId: string) => string | null
  /** Searches the project's files and folders for an `@` mention; rejects when there is no project to search. */
  searchMentions?: (query: string) => Promise<FileSearchResponse>
  /**
   * Which thread and project `searchMentions` answers for. Results from another scope are
   * dropped, and picked files get this thread and project on their reference.
   */
  mentionScope?: { scopeKey: string; threadId?: string; projectId?: string }
  /** The thread's permission mode and how to change it (see `ComposerFooter`). */
  permission?: ComponentProps<typeof ComposerFooter>['permission']
  /** Buttons of the caller's own in the footer, left of Attach (see `ComposerFooter`). */
  extraActions?: ReactNode
  /**
   * The thread whose composer Enter follows the profile's send mode in (Queue or Steer, `lib/sendMode.ts`) while a
   * reply runs; the mode button left of send shows and switches it for every thread. Absent (a bot's chat, which never steers): Enter queues and there is
   * no button.
   */
  sendModeThreadId?: string
  /** The most characters a message carries: text pasted past it goes on the message as a text file. */
  messageLimit?: number
  /** What getting each attached image ready came to, by attachment id (`useAttachmentPreparation`): shown on its chip. */
  attachmentStatus?: ReadonlyMap<string, ChipStatus>
  /** Why Send is held (an attachment still being prepared, or one that can't be sent); Send stays disabled with this tooltip. */
  sendBlocked?: string | null
  /** No AI is connected: Send takes only a command that needs none (`/new`). */
  noAi?: boolean
  /**
   * Files attached here are checked as they come (`admitAttachments`): one the message can't take is not attached, and
   * `onRefused` gets a line naming it. `remote`: the thread runs on another computer, which takes the files it takes
   * with a message and within one message's limits there.
   */
  attachRules?: { remote: boolean; onRefused: (line: string) => void }
  /**
   * Whether the composer says Connecting…; by default, while the app is not connected to its service
   * (`useServiceConnecting`). Its placeholder says so, dots move behind its text and its toolbar's controls fade out;
   * the draft stays and can be edited, and nothing is sent.
   */
  connecting?: boolean
  /** Enter while connecting still reaches `onSend`: the parent keeps the message and sends it once connected. */
  sendsWhenConnected?: boolean
  /**
   * The conversation voice chat talks to. With it, an empty box with no run offers Voice chat where Send was; while it
   * runs, the footer is the voice bar and the words heard show in the box.
   */
  voiceChat?: VoiceChatSource
  /**
   * A voice chat the chat view runs in place of `voiceChat`, so it outlives this composer: a new chat's composer is
   * mounted again on the thread its first spoken message made, and voice chat goes on there.
   */
  voiceSession?: VoiceChat
  /** What voice chat is doing, or null when it is not running (a bot chat's face follows it). */
  onVoiceChatStateChange?: (state: VoiceSessionState | null) => void
  /**
   * The message the next one replies to (`lib/composerReply.ts`): its opening shows above the text box, and × or
   * Escape in the box cancels it.
   */
  reply?: ComposerReplyBarProps
  /** Shows a preview of a video, reel or post linked in the draft, which the sent message shows too. Absent in a private thread. */
  linkPreviews?: boolean
  /** Changes each time Reply is pressed on a message: the text box takes focus then. */
  replyFocusKey?: number
  /**
   * Direct reviews (issue #3456): the `@` list offers models, a draft opening "ask <model> …" offers Tab to ask it
   * directly, and with a review target set the next message starts that read-only review instead of a turn of the
   * thread. Absent where the thread offers none.
   */
  review?: ComposerReviewProps
}

export interface ComposerReviewProps {
  models: readonly ReviewModel[]
  target?: ComposerReviewTarget
  /** A model and account for the next message; `anchor` also sets the reply or text it reviews. */
  onPick: (pick: ReviewPick, anchor?: Pick<ComposerReviewTarget, 'anchor' | 'excerpt'>) => void
  onRemove: () => void
  onRemoveAnchor: () => void
  onRunWithoutReadOnly: () => void
  /** Send with a target: starts the review with what the box holds, never a turn of the thread. */
  onSubmit: () => void
}

/** A row of the `@` list: a file or folder, a bot to tag, somebody in a Group, or a model. Skills are offered by `/`, not here. */
type ComposerMention =
  | FileMentionItem
  | { kind: 'bot'; bot: TaggableBot }
  | { kind: 'name'; row: NameRow }
  | { kind: 'model'; row: Exclude<ReviewMenuRow, { kind: 'head' }> }

/** Model rows the `@` list shows: a few while nothing is typed, more once a query narrows them. */
const MODEL_MENTION_ROWS_IDLE = 5
const MODEL_MENTION_ROWS = 8

/** A chip under the pointer: a thread chip (and whether on its remove mark) or an attachment chip, by its place in its list. */
interface ChipHit {
  kind: 'thread' | 'attachment'
  index: number
  close: boolean
}

/** What a copied selection with chips carries for this composer, so pasting it back keeps the chips. */
const COMPOSER_TEXT_MIME = 'application/x-mousse-composer-text'

const MENTION_SEARCH_DEBOUNCE_MS = 120
const MENTION_ROW_LIMIT = 20

interface MentionSearchState {
  scopeKey: string
  query: string
  /** Absolute root the result paths are relative to. */
  root: string
  results: FileSearchResponse['results']
  indexing: boolean
  truncated: boolean
  /** The search was refused (no project, or an older service). */
  failed: boolean
}

/** Caret of a text box, or -1 while a range is selected. */
/**
 * A kept-mounted pane that is not the one in view is inert; its composer must not answer shortcuts. A side chat's
 * composer answers only while focus is in that side chat: the thread's own composer keeps every other key.
 */
function isShown(input: HTMLElement | null): boolean {
  if (input?.closest('[inert]')) return false
  const sideChat = input?.closest('[data-side-chat]')
  return !sideChat || sideChat.contains(document.activeElement)
}

const openIntegrations = () => openSettingsSection('integrations')

function readCaret(node: HTMLTextAreaElement): number {
  return node.selectionStart === node.selectionEnd ? node.selectionStart : -1
}

export function ChatComposer({
  input: inputProp,
  onInputChange: onInputChangeProp,
  draftKey,
  draftFlushRef,
  attachedFiles,
  onAttachedFilesChange,
  voiceMessages,
  onVoiceMessagesChange,
  references = [],
  onAddReference,
  dropThreadsAsLinks = false,
  onRemoveReference = () => {},
  onReferenceError = () => {},
  pastedThreadRefusal,
  threadTagRefusal,
  enabledSkills,
  skillsUnavailable,
  onOpenSkillsSettings = openIntegrations,
  run,
  slashCommands = true,
  commandSuggestions,
  loading = false,
  stoppable = loading,
  stopping = false,
  disabled = false,
  readOnly = false,
  ariaLabel,
  placeholder,
  allowAttachments = true,
  onFilesRefused,
  conversation,
  quotesInMemory = false,
  isTextValid,
  onSend,
  onSendNewestNow,
  linkPreviews = false,
  sendLabel,
  sendIcon,
  onStop,
  lastPrompt,
  disableSkillsPicker = false,
  banner,
  keyHint,
  mentionBots,
  groupMentions,
  chipTypedBots = false,
  searchMentions,
  mentionScope,
  permission,
  sendModeThreadId,
  extraActions,
  messageLimit = Infinity,
  attachmentStatus,
  sendBlocked: held = null,
  noAi = false,
  attachRules,
  connecting: connectingProp,
  sendsWhenConnected = false,
  voiceChat: voiceChatSource,
  voiceSession,
  onVoiceChatStateChange,
  reply,
  replyFocusKey,
  review
}: ChatComposerProps) {
  countRender('ChatComposer')
  // The draft as typed, held here while `draftKey` is set (`adoptComposerDraft`); the parent hears of it on a flush.
  const ownsDraft = draftKey !== undefined
  const draftRef = useRef<ComposerDraft>({ value: inputProp, key: draftKey, prop: inputProp })
  if (ownsDraft) draftRef.current = adoptComposerDraft(draftRef.current, inputProp, draftKey)
  const input = ownsDraft ? draftRef.current.value : inputProp
  const [, redrawDraft] = useReducer((count: number) => count + 1, 0)
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const onInputChangeRef = useRef(onInputChangeProp)
  onInputChangeRef.current = onInputChangeProp
  const flushDraftOf = useCallback((draft: ComposerDraft) => {
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current)
      draftTimerRef.current = null
    }
    if (draft.value === draft.prop) return
    draft.prop = draft.value
    onInputChangeRef.current(draft.value, draft.key)
  }, [])
  const flushDraft = useCallback(() => flushDraftOf(draftRef.current), [flushDraftOf])
  const onInputChange = useCallback((value: string) => {
    if (!ownsDraft) {
      onInputChangeRef.current(value)
      return
    }
    const draft = draftRef.current
    if (draft.value === value) return
    draft.value = value
    redrawDraft()
    // The parent hears at once when the draft gains its first text or loses its last (a new chat on another computer
    // is made then, the sidebar marks the draft); edits in between wait for typing to rest.
    if (HAS_TEXT.test(value) !== HAS_TEXT.test(draft.prop)) {
      flushDraftOf(draft)
      return
    }
    if (draftTimerRef.current !== null) clearTimeout(draftTimerRef.current)
    draftTimerRef.current = setTimeout(() => {
      draftTimerRef.current = null
      flushDraftOf(draft)
    }, COMPOSER_DRAFT_FLUSH_MS)
  }, [ownsDraft, flushDraftOf])
  // A thread switch or unmount gives the draft typed so far to the key it was typed under.
  useLayoutEffect(() => {
    const draft = draftRef.current
    return () => flushDraftOf(draft)
  }, [draftKey, flushDraftOf])
  // Closing the window saves the draft typed so far too.
  useEffect(() => (ownsDraft ? registerComposerDraftFlush(flushDraft) : undefined), [ownsDraft, flushDraft])
  useLayoutEffect(() => {
    if (!draftFlushRef) return
    draftFlushRef.current = flushDraft
    return () => {
      if (draftFlushRef.current === flushDraft) draftFlushRef.current = null
    }
  }, [draftFlushRef, flushDraft])
  const fileInputRef = useRef<HTMLInputElement>(null)
  const attachmentsRowRef = useRef<HTMLDivElement>(null)
  const composerInputRef = useRef<HTMLTextAreaElement>(null)
  const platform = useAppStore((state) => state.appInfo?.platform) ?? ''
  const serviceConnecting = useServiceConnecting()
  const connectingText = useConnectingText()
  // Taking the warm start composer's place, this one starts as that one ended (Connecting…) and fades to connected.
  const [handover, setHandover] = useState(() => connectingProp === undefined && takesConnectingHandover())
  useEffect(() => {
    if (!handover) return
    // Two frames: the first paints it as the warm start left it, so the fade starts from there.
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => setHandover(false)) })
    return () => cancelAnimationFrame(frame)
  }, [handover])
  const connecting = connectingProp ?? (serviceConnecting || handover)
  // A model menu left open when the connection dropped closes with the rest of the toolbar.
  const closeModelMenu = run?.modelMenuOpen ? run.onModelMenuOpenChange : undefined
  useEffect(() => { if (connecting) closeModelMenu?.(false) }, [connecting, closeModelMenu])
  // The send mode is a choice only while a reply runs: idle, Enter just sends. A card that takes the message (an open
  // question, a waiting approval: `sendLabel`) keeps Enter for itself.
  const [threadSendMode, setThreadSendMode] = useThreadSendMode(sendModeThreadId)
  const sendModeShown = Boolean(sendModeThreadId) && loading && !sendLabel
  const sendMode: SendMode = sendModeShown ? threadSendMode : 'queue'
  const switchSendMode = () => setThreadSendMode(sendMode === 'steer' ? 'queue' : 'steer')
  useCommand('composer.switchSendMode', switchSendMode, () => sendModeShown && !disabled && isShown(composerInputRef.current))
  // The prompt Up brought back, until it is sent or edited: Escape clears it again.
  const recalledRef = useRef<string | null>(null)
  // Two composers can be mounted at once (the local thread behind a remote one): the shown one answers.
  useCommand('composer.focus', () => composerInputRef.current?.focus(), () => !disabled && isShown(composerInputRef.current))
  // Reply pressed on a message: the box takes focus, caret where it was, to write the reply.
  // Only a press after this composer mounted counts: one mounted again later does not take focus for an earlier one.
  const seenReplyFocusRef = useRef(replyFocusKey)
  useEffect(() => {
    if (replyFocusKey === undefined || replyFocusKey === seenReplyFocusRef.current) return
    seenReplyFocusRef.current = replyFocusKey
    composerInputRef.current?.focus()
  }, [replyFocusKey])
  // A box disabled while it had focus (a new thread's first send prepares its workspace) gets focus back once enabled,
  // unless focus has gone somewhere else meanwhile.
  const focusedWhenDisabledRef = useRef(false)
  useLayoutEffect(() => {
    const node = composerInputRef.current
    if (disabled) return
    if (focusedWhenDisabledRef.current && node && document.activeElement === document.body) node.focus()
    focusedWhenDisabledRef.current = false
  }, [disabled])
  if (disabled && !focusedWhenDisabledRef.current && composerInputRef.current && document.activeElement === composerInputRef.current) {
    focusedWhenDisabledRef.current = true
  }
  const backdropRef = useRef<HTMLDivElement>(null)
  // The box's height follows its text. Measuring forces a layout, so it runs once per frame, before that frame paints,
  // and not at all when the height cannot have changed (`draftHeightUnchanged`).
  const draftSizeRef = useRef<DraftSize | null>(null)
  const resizeFrameRef = useRef<number | null>(null)
  const measureDraft = useCallback(() => {
    resizeFrameRef.current = null
    const inputElement = composerInputRef.current
    if (!inputElement) return
    // Live words are in the backdrop alone: the box takes the height of its text, and shows the latest words.
    const backdrop = backdropRef.current
    const wordsEnd = backdrop?.querySelector<HTMLElement>('[data-live-words-end]')
    if (backdrop && wordsEnd) {
      const { paddingTop, paddingBottom } = getComputedStyle(backdrop)
      const padding = parseFloat(paddingTop) + parseFloat(paddingBottom)
      inputElement.style.height = `${(backdrop.firstElementChild as HTMLElement).offsetHeight + padding}px`
      const end = wordsEnd.offsetTop + wordsEnd.offsetHeight + padding - backdrop.clientHeight
      if (end > backdrop.scrollTop) backdrop.scrollTop = end
      draftSizeRef.current = null
      return
    }
    inputElement.style.removeProperty('height')
    const next = { value: inputElement.value, width: inputElement.clientWidth }
    const last = draftSizeRef.current
    // A field sized by CSS (`field-sizing: content`, as the bot composer is) follows its text on its own. Collapsing it
    // to 0px to measure scrollHeight shrinks the composer for one layout pass and makes Chromium clamp the transcript's
    // scrollTop upward.
    if (getComputedStyle(inputElement).getPropertyValue('field-sizing') === 'content') {
      draftSizeRef.current = { ...next, height: last?.height ?? DRAFT_MIN_HEIGHT }
      if (backdropRef.current) backdropRef.current.scrollTop = inputElement.scrollTop
      return
    }
    if (last && draftHeightUnchanged(last, next)) {
      draftSizeRef.current = { ...next, height: last.height }
      if (backdropRef.current) backdropRef.current.scrollTop = inputElement.scrollTop
      return
    }
    // An empty box is always the shortest. Chromium counts a wrapped placeholder in an empty box's scrollHeight, so an
    // empty box measured while narrow (a side panel opening) would otherwise stay at the tallest height.
    let height = DRAFT_MIN_HEIGHT
    if (next.value) {
      inputElement.style.height = '0px'
      height = Math.max(DRAFT_MIN_HEIGHT, Math.min(DRAFT_MAX_HEIGHT, inputElement.scrollHeight))
      inputElement.style.removeProperty('height')
    }
    inputElement.style.setProperty('--draft-input-height', `${height}px`)
    draftSizeRef.current = { ...next, height }
    if (backdropRef.current) backdropRef.current.scrollTop = inputElement.scrollTop
  }, [])
  const resizeDraft = useCallback(() => {
    if (resizeFrameRef.current === null) resizeFrameRef.current = requestAnimationFrame(measureDraft)
  }, [measureDraft])
  // A cancelled frame is forgotten too: a remount (StrictMode's in development) would otherwise never measure again.
  useEffect(() => () => {
    if (resizeFrameRef.current !== null) cancelAnimationFrame(resizeFrameRef.current)
    resizeFrameRef.current = null
  }, [])
  useLayoutEffect(() => { resizeDraft() }, [input, resizeDraft])
  useEffect(() => {
    const inputElement = composerInputRef.current
    if (!inputElement) return
    // Compared with the width of the last measure, not one read when watching began: the box can be measured at another
    // width in between, and would keep that height.
    const observer = new ResizeObserver(() => {
      if (inputElement.clientWidth !== draftSizeRef.current?.width) resizeDraft()
    })
    observer.observe(inputElement)
    return () => observer.disconnect()
  }, [resizeDraft])

  const suggestionRefs = useRef(new Map<number, HTMLButtonElement>())
  const registerSuggestionRow = (index: number, element: HTMLButtonElement | null) => {
    if (element) suggestionRefs.current.set(index, element)
    else suggestionRefs.current.delete(index)
  }
  const [suggestionsDismissed, setSuggestionsDismissed] = useState(false)
  const [selectedSuggestion, setSelectedSuggestion] = useState(0)
  // Caret of the text box, or -1 while a range is selected (a range is never a mention).
  // Moving the caret across ordinary text does not trigger a React re-render; state updates only
  // when entering, moving within, or leaving an `@mention`, a `:name` or mid-message `/skill` query.
  const caretRef = useRef(0)
  const mentionCaretRef = useRef(0)
  const [caret, setCaretState] = useState(0)
  const threadTagsOnRef = useRef(false)
  threadTagsOnRef.current = threadTagRefusal !== undefined
  const reviewOnRef = useRef(false)
  reviewOnRef.current = review !== undefined
  const groupMentionsRef = useRef(groupMentions)
  groupMentionsRef.current = groupMentions
  const setCaret = useCallback((next: number, value = inputValueRef.current) => {
    caretRef.current = next
    const inQuery = (at: number) =>
      findMentionQueryAtCaret(value, at) !== null ||
      findSlashQueryAtCaret(value, at) !== null ||
      findEmojiQueryAtCaret(value, at) !== null ||
      (threadTagsOnRef.current && findThreadTagQueryAtCaret(value, at) !== null) ||
      (reviewOnRef.current && findModelMentionAtCaret(value, at) !== null) ||
      !!groupMentionsRef.current?.further(value, at)
    if (!inQuery(next) && !inQuery(mentionCaretRef.current)) return
    if (next === mentionCaretRef.current) return
    mentionCaretRef.current = next
    setCaretState(next)
  }, [])
  // True between compositionstart and compositionend of an input method.
  const composingRef = useRef(false)
  const [mentionSearch, setMentionSearch] = useState<MentionSearchState | null>(null)
  const searchMentionsRef = useRef(searchMentions)
  searchMentionsRef.current = searchMentions
  const currentMentionRef = useRef<{ scopeKey: string; query: string }>({ scopeKey: '', query: '' })
  const shownMentionKeyRef = useRef('')
  // The `@` query (scope and text) the person last moved the selection in.
  const mentionMovedRef = useRef('')
  const inputValueRef = useRef(input)
  inputValueRef.current = input
  // The selection (or caret) when dictation started, with the text it was taken from.
  const dictationRangeRef = useRef<{ start: number; end: number; value: string } | null>(null)
  // Dictated text replaces the selection made before dictation started, even if the caret moved since.
  // If the text changed while recording, that range no longer means the same words, so it goes at the caret.
  const dictationSpot = useCallback((current: string) => {
    const range = dictationRangeRef.current
    if (range && range.value === current) return range
    const node = composerInputRef.current
    return { start: node?.selectionStart ?? current.length, end: node?.selectionEnd ?? current.length }
  }, [])
  // The finished text goes there, or `instead` of what was heard of it before, and the box gets focus.
  const insertDictation = (text: string, instead?: string) => {
    const current = composerInputRef.current?.value ?? inputValueRef.current
    const { start, end } = findWords(current, instead) ?? dictationSpot(current)
    dictationRangeRef.current = null
    const inserted = insertTranscript(current, start, end, text)
    setSuggestionsDismissed(false)
    setSelectedSuggestion(0)
    onInputChange(inserted.value)
    requestAnimationFrame(() => {
      const target = composerInputRef.current
      if (!target) return
      target.focus()
      target.setSelectionRange(inserted.caret, inserted.caret)
    })
  }
  const dictation = useDictation({ disabled: disabled || readOnly, ...(draftKey !== undefined ? { draftKey } : {}), onTranscript: insertDictation })
  const { isRecording, recordingPending, transcribing, recordingDuration } = dictation
  const ownVoiceChat = useVoiceChat(voiceSession ? undefined : voiceChatSource)
  const voiceChat = voiceSession ?? ownVoiceChat
  const voiceState = voiceChat.snapshot?.state ?? null
  const voiceActive = voiceState !== null
  // The words heard so far, of voice chat or dictation. The backdrop alone draws them, where the finished text will go:
  // the draft and what the person types into it stay as they are (measureDraft sizes the box to them).
  const liveWords = voiceActive ? voiceChat.snapshot?.words ?? null : dictation.words
  useLayoutEffect(() => { resizeDraft() }, [liveWords, resizeDraft])
  const voiceStateListener = useRef(onVoiceChatStateChange)
  voiceStateListener.current = onVoiceChatStateChange
  useEffect(() => { voiceStateListener.current?.(voiceState) }, [voiceState])
  useEffect(() => () => voiceStateListener.current?.(null), [])
  // A composer hidden with its pane (another view in front, a kept-mounted pane put away) ends its voice chat.
  const endVoiceChat = voiceChat.end
  useEffect(() => {
    const node = composerInputRef.current
    if (!voiceActive || !node || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => !entry.isIntersecting)) endVoiceChat()
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [voiceActive, endVoiceChat])
  useComposerNotice(voiceChat.error ? { tone: 'error', title: voiceChat.error, onDismiss: voiceChat.dismissError } : null)
  const startDictation = () => {
    const node = composerInputRef.current
    dictationRangeRef.current = node ? { start: node.selectionStart, end: node.selectionEnd, value: node.value } : null
    dictation.start()
  }
  // The dictation key starts recording, idle or while a run goes, and finishes it (Done) while recording.
  useCommand(
    'composer.dictate',
    () => (isRecording ? dictation.stop() : startDictation()),
    () => !disabled && !voiceActive && isShown(composerInputRef.current) && (isRecording || (!connecting && !recordingPending && !transcribing))
  )
  const [pendingReferences, setPendingReferences] = useState(0)
  // Dictation and reference progress share the composer's one notice line, so the composer never changes height.
  useComposerNotice(pendingReferences > 0 ? { tone: 'info', title: 'Attaching reference…' } : null)
  useComposerNotice(recordingPending ? { tone: 'info', title: 'Requesting microphone access…' } : null)
  // The first use downloads the recommended local model, then records.
  useComposerNotice(dictation.downloading ? {
    tone: 'info',
    title: `Downloading ${dictation.downloading}…`,
    actions: [{ label: 'Cancel download', icon: <X size={14} strokeWidth={1.8} />, onClick: dictation.cancelDownload }]
  } : null)
  useComposerNotice(dictation.notice ? { tone: 'info', title: dictation.notice } : null)
  useComposerNotice(dictation.error ? {
    tone: 'error',
    title: dictation.error.message,
    actions: [{ label: 'Retry microphone', icon: <RefreshCw size={14} strokeWidth={1.8} />, disabled: disabled || recordingPending || transcribing, onClick: startDictation }],
    onDismiss: dictation.dismissError
  } : null)
  useComposerNotice(dictation.missing ? {
    tone: 'error',
    title: dictation.missing.message,
    actions: [{ label: 'Retry', icon: <RefreshCw size={14} strokeWidth={1.8} />, disabled: isRecording || recordingPending || transcribing, onClick: dictation.hearMissing }],
    onDismiss: dictation.dismissMissing
  } : null)
  // With the picker disabled, `/skills` stays literal text so it is sent to the agent as a prompt.
  const skillsPickerDisabled = disableSkillsPicker
  // Inline `@skill` token embedded in the typed text (painted as a pill by
  // the input backdrop). The global chat mode is untouched: the skill applies
  // to the submitted prompt only (passed to onSend as a mode override), and
  // the token is stripped from the sent text. Backspace deletes it like text.
  const skillToken = skillsPickerDisabled
    ? null
    : findInlineSkillToken(input, enabledSkills)
  // Reply pills: text quoted from the conversation, at their place in the typed text (`lib/composerQuotes.ts`).
  const quoteSpans = useMemo(() => findQuoteTokens(input, quoteRegistry()), [input])
  // Thread chips: a thread's link shown as its chip at its place in the text (`lib/composerThreadChips.ts`). A thread
  // this window does not list, or one this chat may not point at, stays a link.
  const threadChips = useMemo(() => findThreadChips(input, threadChipRegistry()), [input])
  // A link copied on this computer names it by its id (`cmp_…`): knowing that id turns such a pasted link into its chip.
  useSelfComputerKnown()
  const selfComputer = useComputersStore((state) => state.selfComputer)
  // The computer id the text's links were last turned into chips with: a draft read before it was known is read again.
  const chippedWithComputerRef = useRef(selfComputer)
  // Attachment chips: an attachment or reference placed among the text, at its place (`lib/composerAttachmentChips.ts`).
  const attachmentChips = useMemo(() => findAttachmentChips(input, attachmentChipRegistry()), [input])
  // Bot chips: a bot tagged with `@`, its face and name at its place (`lib/composerBotChips.ts`).
  const botChips = useMemo(() => findBotChips(input, botChipRegistry()), [input])
  // The review chip: the model the next message goes to as a review, where it was tagged (`lib/composerReviewChips.ts`).
  const reviewChips = useMemo(() => findReviewChips(input, reviewChipRegistry()), [input])
  // Every chip that edits as one character: thread chips, attachment chips, bot chips and the review chip.
  const atomicChips = useMemo(
    () => (attachmentChips.length || botChips.length || reviewChips.length
      ? [...threadChips, ...attachmentChips, ...botChips, ...reviewChips].sort((a, b) => a.index - b.index)
      : threadChips),
    [threadChips, attachmentChips, botChips, reviewChips]
  )
  // Thread links become their chips, then the tags of the bots this composer offers become theirs.
  const chipLinks = (text: string, within?: { start: number; end: number }) => {
    const threads = chipThreadLinks(text, (threadId) => (pastedThreadRefusal?.(threadId) ? null : threadChipLabel(threadId)), registerThreadChip, within)
    if (!mentionBots?.length) return threads
    const range = within && { start: threads.map(within.start), end: threads.map(within.end) }
    const bots = chipBotTags(threads.value, (botId) => mentionBots.find((bot) => bot.id === botId)?.name ?? null, registerBotChip, range)
    const tagged = bots.value === threads.value ? threads : { value: bots.value, map: (offset: number) => bots.map(threads.map(offset)) }
    // A name typing just finished (`within`): `@Name` for one of the bots offered becomes its chip, as a pick would.
    if (!chipTypedBots || !within) return tagged
    const typedRange = { start: tagged.map(within.start), end: tagged.map(within.end) }
    // A bot this computer passes the message on to (`via`) becomes a chip only when picked: a typed name stays the name.
    const named = chipTypedBotNames(tagged.value, mentionBots.filter((bot) => !bot.via), registerBotChip, typedRange)
    return named.value === tagged.value ? tagged : { value: named.value, map: (offset: number) => named.map(tagged.map(offset)) }
  }
  const hasChipLinks = (text: string) => {
    const lower = text.toLowerCase()
    return lower.includes('mousse://thread/') || (Boolean(mentionBots?.length) && (lower.includes('mousse://bot/') || (chipTypedBots && text.includes('@'))))
  }
  // The text box's value as its own typing last left it; any other `input` was set from outside (a draft, Up, a
  // queued message given back), and its links become chips.
  const nativeValueRef = useRef<string | null>(null)
  // How often something was typed (or pasted) into the box.
  const typedRef = useRef(0)
  // A link the last typing may have finished (a space or new line after it), or a drop, to turn into a chip.
  const pendingChipRef = useRef<{ start: number; end: number } | null>(null)
  // True while the composer edits the text box itself, so that edit is not looked at again.
  const selfEditRef = useRef(false)
  const [chipHover, setChipHover] = useState<ChipHit | null>(null)
  const chipPressRef = useRef<ChipHit | null>(null)

  const hasAttachments = attachedFiles.length > 0 || voiceMessages.length > 0 || references.length > 0
  const rowHasImages = attachedFiles.some((attached) => attached.previewUrl !== undefined && !attachmentStatus?.get(attached.id)?.noPreview)
  const trimmedInput = removeInlineSkillToken(input, skillsPickerDisabled ? [] : enabledSkills).trim()
  const skillsPickerQuery = skillsPickerDisabled ? null : parseSkillsPickerQuery(input)
  const skillSuggestions =
    skillsPickerQuery !== null ? filterSkillSuggestions(enabledSkills, skillsPickerQuery) : []
  const showSkillsPicker = !disabled && !suggestionsDismissed && skillsPickerQuery !== null

  // `@query` at the caret: files and folders (and bots, where offered). File rows show only while the
  // stored search belongs to the current thread, project and query, so a pick can never choose a
  // row from an earlier query or another thread.
  const mentionQuery = !disabled && !readOnly && skillsPickerQuery === null
    ? findMentionQueryAtCaret(input, caret) ?? (review ? findModelMentionAtCaret(input, caret) : groupMentions?.further(input, caret) ?? null)
    : null
  const mentionScopeKey = mentionScope?.scopeKey
  currentMentionRef.current = { scopeKey: mentionScopeKey ?? '', query: mentionQuery?.query ?? '' }
  const mentionResult =
    mentionQuery && mentionScopeKey && mentionSearch &&
    isMentionResultCurrent(mentionSearch, { scopeKey: mentionScopeKey, query: mentionQuery.query })
      ? mentionSearch
      : null
  const fileMentions: FileMentionItem[] = mentionQuery && mentionResult && !mentionResult.failed
    ? fileMentionSuggestions(mentionResult.results, { limit: MENTION_ROW_LIMIT })
    : []
  // Bots to tag come first, when this composer offers any (a bot's chat, a thread's).
  const botMentions = mentionQuery && mentionBots?.length ? matchTaggableBots(mentionBots, mentionQuery.query) : []
  // Moving back over a choice (or deleting its trailing space) must not pick another one with the same name.
  const picked = mentionQuery && groupMentions?.picked.some((span) => mentionQuery.index >= span.start && mentionQuery.index < span.end)
  const nameMentions = useMemo(
    () => (mentionQuery && !picked && groupMentions?.offer(mentionQuery.query)) || [],
    // Only for what is typed: the row under the hand stays that row.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mentionQuery?.index, mentionQuery?.query, picked]
  )
  const namesToAdd = (mentionQuery && !picked && groupMentions?.toAdd(mentionQuery.query)) || []
  // Models to review with come first, where the thread offers reviews (Favorites and Recent ones before the rest); a
  // model with several accounts opens to them with Right or its chevron, or when the query names one.
  const [modelMentionsOpen, setModelMentionsOpen] = useState<ReadonlySet<string>>(() => new Set())
  const modelMentions: ComposerMention[] = mentionQuery && review?.models.length
    ? reviewMenuRows(review.models, {
        query: mentionQuery.query,
        expanded: modelMentionsOpen,
        limit: mentionQuery.query ? MODEL_MENTION_ROWS : MODEL_MENTION_ROWS_IDLE
      }).flatMap((row) => (row.kind === 'head' ? [] : [{ kind: 'model' as const, row }]))
    : []
  const mentionItems: ComposerMention[] = [
    ...modelMentions,
    ...botMentions.map((bot) => ({ kind: 'bot' as const, bot })),
    ...[...nameMentions, ...namesToAdd].map((row) => ({ kind: 'name' as const, row })),
    ...fileMentions
  ]
  const mentionFooter = mentionResult?.failed
    ? 'File search needs a project'
    : mentionResult?.indexing
      ? 'Indexing files…'
      : mentionResult?.truncated && mentionResult.results.length > 0
        ? 'First matches only'
        : null
  // With nothing to pick and nothing to say the list stays closed, so Enter sends the text as typed.
  const showMentionPicker =
    !disabled && !readOnly && !suggestionsDismissed && mentionQuery !== null &&
    (mentionItems.length > 0 || mentionFooter !== null)

  // `#query` at the caret: the owner's threads to tag, in the same list as `@`. The threads this window lists answer at
  // once; the title search of every computer adds the rest as it comes, and names the computers it did not reach.
  const tagQuery = threadTagRefusal && !disabled && skillsPickerQuery === null && mentionQuery === null ? findThreadTagQueryAtCaret(input, caret) : null
  const tagListed = useAppStore((state) => (tagQuery ? state.threads : NO_THREADS))
  const tagProjects = useAppStore((state) => (tagQuery ? state.projects : NO_PROJECTS))
  const { byNode: tagComputers } = useComputers(tagQuery !== null)
  const { search: tagSearch, pending: tagPending } = useThreadTagSearch(tagQuery?.query ?? null)
  const tagExclude = mentionScope?.threadId
  const tagRows = useMemo(
    () => tagQuery
      ? threadTagRows(tagQuery.query, { threads: tagListed, projects: tagProjects, computers: tagComputers, exclude: tagExclude, found: tagSearch?.results, refusal: threadTagRefusal })
      : NO_TAG_ROWS,
    [tagQuery?.query, tagListed, tagProjects, tagComputers, tagExclude, tagSearch, threadTagRefusal]
  )
  const tagFooter = !tagQuery ? null : tagPending && tagRows.length === 0 ? 'Searching your computers\u2026' : threadTagFooter(tagSearch?.skipped ?? [])
  const showTagPicker = !disabled && !suggestionsDismissed && !showMentionPicker && tagQuery !== null && (tagRows.length > 0 || tagFooter !== null)

  // `/` lists commands and matching skills at the start of a one-word message, and skills only after whitespace
  // mid-message. With no match the list stays closed, so Enter sends the text as typed.
  const slash = disabled || showSkillsPicker || showMentionPicker || showTagPicker
    ? null
    : slashSuggestions(input, caret, {
        commands: slashCommands
          ? filterComposerCommandSuggestions(input).filter((command) => !skillsPickerDisabled || command.name !== 'skills')
          : [],
        skills: skillsPickerDisabled ? [] : enabledSkills,
        // A bot's composer leaves the start of the message to its own commands.
        skillsAtStart: Boolean(slashCommands)
      })
  const suggestions = slash?.items ?? []
  const slashQueryText = slash?.range ? input.slice(slash.range.index + 1, slash.range.end) : ''
  const showSuggestions = !disabled && !suggestionsDismissed && suggestions.length > 0
  const ownSuggestions = commandSuggestions && !showSuggestions && !showSkillsPicker && !showMentionPicker && !showTagPicker ? commandSuggestions(input) : NO_COMMAND_SUGGESTIONS
  const showOwnSuggestions = !disabled && !suggestionsDismissed && ownSuggestions.length > 0

  // `:name` at the caret: the emoji it matches, in a strip above it. With no match Enter sends the text as typed.
  const emojiQuery = disabled || readOnly || showSuggestions || showSkillsPicker || showMentionPicker || showTagPicker || showOwnSuggestions
    ? null
    : findEmojiQueryAtCaret(input, caret)
  const emojiEntries = useEmoji(emojiQuery !== null)
  const emojiQueryText = emojiQuery?.query
  const emojiMatches = useMemo(() => (emojiQueryText === undefined ? NO_EMOJI : matchEmoji(emojiEntries, emojiQueryText)), [emojiEntries, emojiQueryText])
  const showEmojiPicker = !suggestionsDismissed && emojiMatches.length > 0
  const pickerOpen = showSuggestions || showSkillsPicker || showMentionPicker || showTagPicker || showOwnSuggestions || showEmojiPicker
  const pickerItemCount = showMentionPicker
    ? mentionItems.length
    : showTagPicker
      ? tagRows.length
    : showSkillsPicker
      ? skillSuggestions.length
      : showOwnSuggestions
        ? ownSuggestions.length
        : showEmojiPicker
          ? emojiMatches.length
          : suggestions.length
  // Pasted pictures still being read from the clipboard or made smaller: Send waits for them, so each stays with its
  // message. A paste the composer outlives (a thread switched away) never attaches.
  const [pendingPastes, setPendingPastes] = useState(0)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  // `/skills` is a local UI command — never send it as a chat message.
  // While a turn is active, ordinary sends are still allowed (they stack on the per-thread queue).
  const keyShape = useKeyHint(keyHint, input).shape
  // "ask <model> …" opening the draft: one quiet line offers Tab to ask that model directly. Escape hides it for this
  // draft; Enter sends the draft to the thread as written.
  const reviewTarget = review?.target
  const askParsed = review && !reviewTarget && !disabled ? parseAskDraft(input, review.models) : null
  // An account picked from the hint holds for the draft and the "ask <model>" it was picked for: another thread, or
  // another model or account typed, drops it; editing what the model is asked keeps it.
  const askKey = askParsed ? `${draftKey ?? ''}\0${askParsed.word}` : null
  const [askDismissed, setAskDismissed] = useState<string | null>(null)
  const [askAccount, setAskAccount] = useState<{ key: string; pick: ReviewPick } | null>(null)
  // A level typed after an account was picked still holds, where that account offers it.
  const askPick = askParsed
    ? askAccount && askAccount.key === askKey
      ? askParsed.effort && reviewAccountOf(review?.models ?? [], askAccount.pick)?.account.efforts.includes(askParsed.effort)
        ? { ...askAccount.pick, effort: askParsed.effort }
        : askAccount.pick
      : askParsed.pick
    : null
  useEffect(() => {
    if (askAccount && askAccount.key !== askKey) setAskAccount(null)
  }, [askAccount, askKey])
  // Escape hides the hint until the draft stops asking (or asks another model), or the thread changes.
  const askDismissKey = askParsed ? `${draftKey ?? ''}\0${askParsed.pick.model}` : null
  useEffect(() => {
    if (askDismissKey === null || askDismissKey !== askDismissed) setAskDismissed(null)
  }, [askDismissKey, askDismissed])
  const askShown = askParsed !== null && askPick !== null && askDismissed !== askDismissKey && !pickerOpen
  // Tab on "ask <model> …": the opening becomes the model's chip and a space, and the caret stays in what it is asked
  // (right after the chip when nothing more was typed, so Backspace takes it straight back).
  const acceptAsk = () => {
    if (!askParsed || !askPick || !review) return
    const value = input
    const rest = askParsed.rest.replace(/^\s+/, '')
    const restStart = value.length - rest.length
    const token = registerReviewChip(askPick)
    const node = composerInputRef.current
    const caretWas = node && node.value === value ? node.selectionEnd : value.length
    const caret = token.length + 1 + Math.max(0, caretWas - restStart)
    if (askParsed.effort) noteReviewEffort(askPick.instanceId, askPick.model, askParsed.effort)
    replaceDraft(value, `${token} ${rest}`, caret)
    review.onPick(askPick)
    setAskAccount(null)
  }
  const textReady = isTextValid ? isTextValid(input) : trimmedInput.length > 0
  const sendBlocked = held ?? (noAi && (hasAttachments || !runsWithoutAi(input)) ? 'Connect an AI first' : null)
  const canSend =
    (textReady || hasAttachments || Boolean(reviewTarget)) &&
    !isRecording &&
    !recordingPending &&
    !transcribing &&
    pendingReferences === 0 &&
    pendingPastes === 0 &&
    !disabled &&
    !sendBlocked &&
    (!connecting || sendsWhenConnected) &&
    skillsPickerQuery === null &&
    !voiceActive
  // Voice chat is offered while the box holds nothing to send. The footer shows it only with no run going.
  const voiceOffered = Boolean(voiceChatSource || voiceSession) && !voiceActive && input.trim() === '' && !hasAttachments &&
    !isRecording && !recordingPending && !transcribing && pendingReferences === 0 && !connecting

  useEffect(() => {
    if (!pickerOpen) return
    setSelectedSuggestion((current) =>
      pickerItemCount === 0 ? 0 : Math.min(current, pickerItemCount - 1)
    )
  }, [pickerOpen, pickerItemCount])

  useEffect(() => {
    if (pickerOpen) {
      suggestionRefs.current.get(selectedSuggestion)?.scrollIntoView({ block: 'nearest' })
    }
  }, [selectedSuggestion, pickerOpen])

  // Search the project for the typed query after a short pause. The effect re-runs when the query, the scope or the
  // files change (or their index is ready); a response is kept only while it still belongs to the query and scope.
  const mentionQueryText = mentionQuery?.query
  const [mentionFilesChanged, setMentionFilesChanged] = useState(0)
  useFilesChanged(mentionQueryText !== undefined && mentionScope ? searchedFolders(mentionScope.threadId, mentionScope.projectId) : null, (changed) => {
    if (changed.has('files') || changed.has('search')) setMentionFilesChanged((count) => count + 1)
  })
  useEffect(() => {
    setMentionSearch((current) => (current && current.scopeKey === mentionScopeKey ? current : null))
    // `@model:account` names a model's account, never a file: no search for it.
    if (mentionQueryText === undefined || mentionQueryText.includes(':') || !mentionScopeKey || !searchMentionsRef.current) return
    const scopeKey = mentionScopeKey
    const query = mentionQueryText
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const owned = () => !cancelled && isMentionResultCurrent({ scopeKey, query }, currentMentionRef.current)
    const run = () => {
      const request = searchMentionsRef.current
      if (!request) return
      void Promise.resolve()
        .then(() => request(query))
        .then(
          (response) => {
            if (!owned()) return
            const shownKey = `${scopeKey}\u0000${query}`
            if (shownMentionKeyRef.current !== shownKey) {
              shownMentionKeyRef.current = shownKey
              // Model and bot rows show before the search answers: a row already chosen among them stays chosen.
              if (mentionMovedRef.current !== shownKey) setSelectedSuggestion(0)
            }
            setMentionSearch({
              scopeKey,
              query,
              root: response.root,
              results: response.results,
              indexing: response.indexing,
              truncated: response.truncated,
              failed: false
            })
          },
          () => {
            if (!owned()) return
            setMentionSearch({ scopeKey, query, root: '', results: [], indexing: false, truncated: false, failed: true })
          }
        )
    }
    timer = setTimeout(run, MENTION_SEARCH_DEBOUNCE_MS)
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [mentionQueryText, mentionScopeKey, mentionFilesChanged])

  const addFiles = useCallback(
    (files: Array<File | Omit<AttachedFile, 'id'>>) => {
      if (!files.length) return
      const entries = files.map((entry) => (entry instanceof File ? { file: entry } : entry))
      const admitted = attachRules ? admitAttachments(attachedFiles, entries, { remote: attachRules.remote }) : { accepted: entries }
      if (admitted.refusal) attachRules?.onRefused(admitted.refusal)
      if (!admitted.accepted.length) return
      const next: AttachedFile[] = admitted.accepted.map((attached) => {
        return {
          ...attached,
          id: crypto.randomUUID(),
          previewUrl: attached.file.type.startsWith('image/') ? URL.createObjectURL(attached.file) : undefined
        }
      })
      onAttachedFilesChange([...attachedFiles, ...next])
      return next
    },
    [attachedFiles, onAttachedFilesChange, attachRules]
  )

  // An attachment removed while it had chips, kept so an undo that brings a chip back brings the attachment back too.
  const removedRef = useRef(new Map<string, { file: AttachedFile; at: number } | { reference: ChatReference }>())
  useEffect(() => () => {
    for (const removed of removedRef.current.values()) if ('file' in removed && removed.file.previewUrl) URL.revokeObjectURL(removed.file.previewUrl)
  }, [])

  // Removing an attachment takes its chips out of the text; `keepText` leaves the text to an undo that takes them out.
  const removeFile = (id: string, keepText = false) => {
    const at = attachedFiles.findIndex((f) => f.id === id)
    const target = attachedFiles[at]
    const key = attachmentChipKey(id)
    // With `keepText` an undo of the edit that goes with this removal may bring a chip back.
    if (target && (keepText || hasChips(key))) removedRef.current.set(key, { file: target, at })
    else if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl)
    if (!keepText) dropChips(key)
    onAttachedFilesChange(attachedFiles.filter((f) => f.id !== id))
  }

  const removeReference = (id: string) => {
    const key = referenceChipKey(id)
    const target = references.find((reference) => reference.id === id)
    if (target && hasChips(key)) removedRef.current.set(key, { reference: target })
    dropChips(key)
    onRemoveReference(id)
  }

  const hasChips = (key: string) =>
    findAttachmentChips(composerInputRef.current?.value ?? inputValueRef.current, attachmentChipRegistry()).some((span) => span.key === key)

  // A chip back in the text (an undo) whose attachment was removed: the attachment goes back to the row.
  useEffect(() => {
    const removed = removedRef.current
    if (!removed.size) return
    const back = new Set(findAttachmentChips(input, attachmentChipRegistry()).map((span) => span.key).filter((key) => removed.has(key)))
    if (!back.size) return
    let files = attachedFiles
    for (const key of back) {
      const entry = removed.get(key)!
      removed.delete(key)
      if ('file' in entry) {
        if (files.some((f) => f.id === entry.file.id)) continue
        files = [...files.slice(0, entry.at), entry.file, ...files.slice(entry.at)]
      } else if (!references.some((reference) => reference.id === entry.reference.id)) {
        takeReference(entry.reference)
      }
    }
    if (files !== attachedFiles) onAttachedFilesChange(files)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the text changes
  }, [input])

  // Puts the text box at `next` as one edit undo can take back, replacing only the stretch that changed. Without focus
  // in the box (a chip removed from elsewhere) the text is set as it is, and focus stays where it was.
  const replaceText = (next: string) => {
    const node = composerInputRef.current
    const value = node?.value ?? inputValueRef.current
    if (next === value) return
    if (!node || document.activeElement !== node) {
      onInputChange(next)
      return
    }
    let head = 0
    while (head < value.length && value[head] === next[head]) head += 1
    let tail = 0
    while (tail < value.length - head && tail < next.length - head && value[value.length - 1 - tail] === next[next.length - 1 - tail]) tail += 1
    editRange(node, head, value.length - tail, next.slice(head, next.length - tail))
  }

  // Takes every chip of `key` out of the text, each with the space put in beside it; `forget` also forgets them, so one
  // an undo brings back reads as its plain name.
  const dropChips = (key: string, forget = false) => {
    const value = composerInputRef.current?.value ?? inputValueRef.current
    const spans = findAttachmentChips(value, attachmentChipRegistry()).filter((span) => span.key === key)
    if (forget) unregisterAttachmentChips(key)
    if (!spans.length) return
    let next = ''
    let from = 0
    for (const span of spans) {
      let start = span.index
      let end = span.index + span.length
      const spaceBefore = start - 1 >= from && value[start - 1] === ' '
      if (value[end] === ' ' && (start === 0 || /\s/.test(value[start - 1]!))) end += 1
      else if (spaceBefore && (end === value.length || /\s/.test(value[end]!))) start -= 1
      next += value.slice(from, start)
      from = end
    }
    replaceText(next + value.slice(from))
  }

  const attachmentEntry = (attached: AttachedFile): AttachmentChipEntry => ({
    key: attachmentChipKey(attached.id),
    name: attachedFileName(attached),
    kind: attached.file.type.startsWith('image/') && !attached.pastedText ? 'image' : 'file'
  })
  const referenceEntry = (reference: ChatReference): AttachmentChipEntry => ({
    key: referenceChipKey(reference.id),
    name: reference.title,
    kind: reference.kind === 'review-comment' || reference.kind === 'github' ? 'file' : reference.kind
  })

  // Puts chips for `entries` over `start`..`end`, as typing would, when the text has words of its own besides: in an
  // empty composer an attachment shows in the attachments row only. Returns whether they went in.
  // Returns the text with the chips in, or null where none went in.
  const placeChips = (start: number, end: number, entries: AttachmentChipEntry[]): string | null => {
    const node = composerInputRef.current
    if (!node || !entries.length || disabled) return null
    const value = node.value
    if (!hasTextAround(value, start, end)) return null
    const range = rangeOverChips(atomicChips, Math.min(start, value.length), Math.min(end, value.length))
    const insertion = chipInsertion(value, range.start, range.end, entries.map(registerAttachmentChip))
    if (document.activeElement !== node) node.focus()
    editRange(node, range.start, range.end, insertion.text)
    const caretAt = range.start + insertion.caret
    node.setSelectionRange(caretAt, caretAt)
    setCaret(caretAt)
    return value.slice(0, range.start) + insertion.text + value.slice(range.end)
  }

  // The reference already in the row for the same file, folder, thread or other target, which a chip can point at again.
  const sameReference = (reference: ChatReference): ChatReference | undefined => {
    const target = (item: ChatReference) => item.path ?? item.threadId ?? item.projectId ?? item.url ?? item.tabId
    return references.find((item) => item.kind === reference.kind && target(item) !== undefined && target(item) === target(reference))
  }

  const openAttachmentChip = (span: AttachmentChipSpan) => {
    if (span.key.startsWith('ref:')) {
      const reference = references.find((item) => referenceChipKey(item.id) === span.key)
      if (reference) openChatReference(reference)
      return
    }
    const attached = attachedFiles.find((item) => attachmentChipKey(item.id) === span.key)
    if (!attached) return
    if (attached.pastedText) {
      void previewPastedText(attached.id)
      return
    }
    // An image or video opens the preview its tile in the row opens.
    const tile = attachmentsRowRef.current?.querySelector<HTMLElement>(`[data-attachment-id="${CSS.escape(attached.id)}"]`)
    const open = tile?.querySelector<HTMLButtonElement>('button[aria-label^="Open "], button[aria-label^="Preview "]')
    if (open) open.click()
    else if (attached.path) openFileInPanel({ path: attached.path })
  }

  const attachmentChipTitle = (span: AttachmentChipSpan): string => {
    if (span.key.startsWith('ref:')) {
      const reference = references.find((item) => referenceChipKey(item.id) === span.key)
      return reference ? referenceTitle(reference) : span.name
    }
    const attached = attachedFiles.find((item) => attachmentChipKey(item.id) === span.key)
    return attached?.path ?? (attached ? attachedFileName(attached) : span.name)
  }

  // The long paste Undo takes back while the box is as the paste left it.
  // `chip`: the paste also put its chip in the text, which the box's own undo takes out.
  const pasteUndo = useRef<{ id: string; input: string; chip: boolean } | null>(null)
  const [previewing, setPreviewing] = useState<{ id: string; name: string; text: string } | null>(null)

  /** Puts a long paste back into the box as text, where its chip is or else where the caret is, and drops its chip. */
  const insertPastedText = async (id: string) => {
    const attached = attachedFiles.find((f) => f.id === id)
    if (!attached) return
    const text = await attached.file.text()
    setPreviewing(null)
    pasteUndo.current = null
    const target = composerInputRef.current
    const chip = target && findAttachmentChips(target.value, attachmentChipRegistry()).find((span) => span.key === attachmentChipKey(id))
    if (target && chip) {
      // One edit: Undo puts the chip back, and with it the attachment.
      target.focus()
      editRange(target, chip.index, chip.index + chip.length, text)
      removeFile(id, true)
      return
    }
    removeFile(id)
    if (!target) return
    target.focus()
    // Typed in, so Undo takes it out again.
    editRange(target, target.selectionStart, target.selectionEnd, text)
  }

  const previewPastedText = async (id: string) => {
    const attached = attachedFiles.find((f) => f.id === id)
    if (attached) setPreviewing({ id, name: attachedFileName(attached), text: await attached.file.text() })
  }

  const removeVoice = (id: string) => {
    const voice = voiceMessages.find((v) => v.id === id)
    if (voice) URL.revokeObjectURL(voice.url)
    onVoiceMessagesChange(voiceMessages.filter((v) => v.id !== id))
  }

  const handleFileSelect = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files
    if (!files?.length) return
    addFiles(Array.from(files))
    event.target.value = ''
  }

  const filePasteKey = useRef({ held: false, consumed: false })
  useEffect(() => {
    const reset = () => { filePasteKey.current = { held: false, consumed: false } }
    const release = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === 'v' || event.key === 'Control' || event.key === 'Meta') reset()
    }
    window.addEventListener('keyup', release)
    window.addEventListener('blur', reset)
    return () => {
      window.removeEventListener('keyup', release)
      window.removeEventListener('blur', reset)
    }
  }, [])

  // Pasted files (images, videos, any file) are attached; a paste without files pastes its text, unless the text is
  // long (`LONG_PASTE_BYTES`): then it goes on the message as a text file, which the chip can put back as text.
  // Pasted screenshots are numbered after the message's images, never taking a name still here or kept for an undo.
  const heldAttachments = () => {
    const held = [...attachedFiles, ...[...removedRef.current.values()].flatMap((entry) => ('file' in entry ? [entry.file] : []))]
    return {
      images: attachedFiles.filter((attached) => attached.file.type.startsWith('image/') && !attached.pastedText).length,
      names: held.map(attachedFileName)
    }
  }
  // Each pasted file gets its chip at the caret (a selection stays: a file never replaces words).
  const attachPasted = (files: File[]) => {
    const added = addFiles(files)
    const at = composerInputRef.current?.selectionEnd ?? input.length
    if (added?.length) placeChips(at, at, added.map(attachmentEntry))
  }
  // A paste that waits on the clipboard's original picture attaches with what the composer holds by then.
  const latestPaste = useRef({ heldAttachments, attachPasted })
  latestPaste.current = { heldAttachments, attachPasted }

  const handlePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const raw = dataTransferFiles(event.clipboardData)
    const files = allowAttachments ? nameDataTransferFiles(raw, heldAttachments()) : []
    const node = event.currentTarget
    if (files.length === 0) {
      // Text copied from this composer with chips in it goes back with its chips, while their attachments are here.
      const copied = event.clipboardData?.getData(COMPOSER_TEXT_MIME) ?? ''
      if (copied && findAttachmentChips(copied, attachmentChipRegistry()).length > 0) {
        event.preventDefault()
        const range = rangeOverChips(atomicChips, node.selectionStart, node.selectionEnd)
        editRange(node, range.start, range.end, copied)
        return
      }
      const text = event.clipboardData?.getData('text/plain') ?? ''
      if (raw.length && !text && onFilesRefused) {
        event.preventDefault()
        onFilesRefused()
        return
      }
      // A thread link (Copy reference) is pasted as text, unless this chat may not point at that thread.
      const refused = pastedThreadRefusal ? threadIdsInText(text).map(pastedThreadRefusal).find(Boolean) : null
      if (refused) {
        event.preventDefault()
        onReferenceError(refused)
        return
      }
      const selected = event.currentTarget.selectionEnd - event.currentTarget.selectionStart
      if (!allowAttachments || !isLongPaste(text, messageLimit - ATTACHMENT_LINES_ROOM - (input.length - selected))) {
        // A paste replaces whole chips, never half of one; thread links in it go in as chips, in one undo step.
        const range = rangeOverChips(atomicChips, node.selectionStart, node.selectionEnd)
        const chipped = chipLinks(text)
        if (chipped.value !== text) {
          event.preventDefault()
          editRange(node, range.start, range.end, chipped.value)
        } else if (range.start !== node.selectionStart || range.end !== node.selectionEnd) {
          node.setSelectionRange(range.start, range.end)
        }
        return
      }
      event.preventDefault()
      const added = addFiles([{ file: longPasteFile(text), label: pastedTextName(text), pastedText: true }])
      if (added?.[0]) {
        const at = node.selectionEnd
        const chipped = placeChips(at, at, [attachmentEntry(added[0])])
        pasteUndo.current = { id: added[0].id, input: chipped ?? input, chip: chipped !== null }
      }
      return
    }
    event.preventDefault()
    if (filePasteKey.current.held) {
      if (filePasteKey.current.consumed) return
      filePasteKey.current.consumed = true
    }
    // A picture copied as an image comes as a PNG the window made from its bitmap: the picture's own file or JPEG
    // bytes, when the clipboard has them too, go instead, so the photo is sent as it is. A bitmap alone goes as
    // lossless WebP when that is clearly smaller than the PNG.
    const standIns = raw.filter(isBitmapStandIn)
    if (standIns.length !== 1) {
      attachPasted(files)
      return
    }
    setPendingPastes((count) => count + 1)
    void (async () => {
      let replaced = raw
      try {
        const read = window.mousse?.clipboard?.originalImage
        const original = read ? await read().catch(() => null) : null
        replaced = original
          ? withClipboardOriginal(raw, original)
          : await Promise.all(raw.map((file) => (file === standIns[0] ? compactBitmap(file) : file)))
      } finally {
        if (mountedRef.current) {
          const { heldAttachments: heldNow, attachPasted: attachNow } = latestPaste.current
          attachNow(nameDataTransferFiles(replaced, heldNow()))
          setPendingPastes((count) => count - 1)
        }
      }
    })()
  }

  const applySuggestion = (command: ComposerCommandDef) => {
    if (command.name === 'skills') {
      // Keep the slash token so the skills picker opens immediately.
      onInputChange('/skills ')
      setSuggestionsDismissed(false)
      setSelectedSuggestion(0)
      requestAnimationFrame(() => composerInputRef.current?.focus())
      return
    }
    onInputChange(`/${command.name}${command.argsHint ? ' ' : ''}`)
    setSuggestionsDismissed(true)
    requestAnimationFrame(() => composerInputRef.current?.focus())
  }

  // A row of the parent's own list: a finished command the box already reads is sent; otherwise the box takes the row's
  // text and the list follows it (after `/model ` it offers the slots).
  const pickOwnSuggestion = (row: ComposerCommandSuggestion | undefined, run = true) => {
    if (!row || row.disabled) return
    if (run && row.complete && input.trim().toLowerCase() === row.fill.trim().toLowerCase()) {
      submitRef.current()
      return
    }
    setSuggestionsDismissed(false)
    setSelectedSuggestion(0)
    commitEdit({ value: row.fill, caret: row.fill.length })
  }

  // Put the text box at `edit`: new value, caret after the inserted text, focus kept.
  const commitEdit = (edit: { value: string; caret: number }, change = onInputChange) => {
    change(edit.value)
    setCaret(edit.caret, edit.value)
    const typed = typedRef.current
    requestAnimationFrame(() => {
      const target = composerInputRef.current
      // Typed on by then: the caret is where that left it.
      if (!target || typedRef.current !== typed) return
      target.focus()
      target.setSelectionRange(edit.caret, edit.caret)
    })
    revealCaret()
  }

  // Scrolls the box to its caret when that is out of view, which the browser does after typing but not after an edit made
  // here. In a frame of its own after `measureDraft`: the box then has its height, and the backdrop its text and scroll.
  const revealCaret = () => {
    resizeDraft()
    requestAnimationFrame(() => {
      const node = composerInputRef.current
      const backdrop = backdropRef.current
      // Live words are in the backdrop alone, which `measureDraft` keeps on the latest of them.
      if (!node || !backdrop || node.scrollHeight <= node.clientHeight || backdrop.querySelector('[data-live-words-end]')) return
      const line = backdropRectAt(node.selectionEnd) ?? backdropRectAt(node.selectionEnd - 1)
      if (!line) return
      const box = backdrop.getBoundingClientRect()
      const by = Math.max(line.bottom - box.bottom, 0) || Math.min(line.top - box.top, 0)
      if (!by) return
      node.scrollTop += by
      backdrop.scrollTop = node.scrollTop
    })
  }

  // Put `text` over `start`..`end` as typing would, so undo takes it back; without the editing command, as `commitEdit`.
  // The caret goes after `text`, or to `caret`.
  const editRange = (node: HTMLTextAreaElement, start: number, end: number, text: string, caret?: number) => {
    node.setSelectionRange(start, end)
    selfEditRef.current = true
    let done = false
    try {
      done = Boolean(text ? document.execCommand?.('insertText', false, text) : document.execCommand?.('delete'))
    } finally {
      selfEditRef.current = false
    }
    if (!done) commitEdit({ value: node.value.slice(0, start) + text + node.value.slice(end), caret: caret ?? start + text.length })
    else if (caret !== undefined) {
      node.setSelectionRange(caret, caret)
      setCaret(caret, node.value)
    }
    revealCaret()
  }

  // `value`, the text as it is, made `next` as one edit undo takes back (only the stretch that changed is replaced), the
  // caret at `caret`. A box without focus takes it first; one not shown just gets the text.
  const replaceDraft = (value: string, next: string, caret: number) => {
    const node = composerInputRef.current
    if (!node || !isShown(node)) {
      onInputChange(next)
      return
    }
    if (node.value !== value) {
      commitEdit({ value: next, caret })
      return
    }
    if (document.activeElement !== node) node.focus()
    let head = 0
    while (head < value.length && head < next.length && value[head] === next[head]) head += 1
    let tail = 0
    while (tail < value.length - head && tail < next.length - head && value[value.length - 1 - tail] === next[next.length - 1 - tail]) tail += 1
    editRange(node, head, value.length - tail, next.slice(head, next.length - tail), caret)
  }

  // Text put in from outside (a draft kept across a restart) may hold chips whose attachments, or whose review model's
  // token, are gone: they read as their plain names.
  useLayoutEffect(() => {
    if (input === nativeValueRef.current || (!input.includes(ATTACHMENT_CHIP_HEAD) && !input.includes(REVIEW_CHIP_HEAD))) return
    const plain = plainOrphanReviewChips(plainOrphanChips(input, attachmentChipRegistry()), reviewChipRegistry())
    if (plain !== input) onInputChange(plain)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the text changes
  }, [input])

  // Links put in from outside the text box become chips; so does a link typing just finished, or one a drop brought.
  useLayoutEffect(() => {
    const node = composerInputRef.current
    const pending = pendingChipRef.current
    pendingChipRef.current = null
    // This computer's id came in: links to its threads (`cmp_<this computer>:…`) left as text become chips now.
    if (chippedWithComputerRef.current !== selfComputer) {
      chippedWithComputerRef.current = selfComputer
      if (input === nativeValueRef.current) nativeValueRef.current = null
    }
    if (!node || !hasChipLinks(input)) {
      nativeValueRef.current = input
      return
    }
    if (input !== nativeValueRef.current) {
      nativeValueRef.current = input
      const chipped = chipLinks(input)
      if (chipped.value === input) return
      const focused = document.activeElement === node
      const start = chipped.map(node.selectionStart)
      const end = chipped.map(node.selectionEnd)
      nativeValueRef.current = chipped.value
      // A prompt Up brought back is still that prompt: Escape clears it.
      if (recalledRef.current === input) recalledRef.current = chipped.value
      onInputChange(chipped.value)
      if (focused) requestAnimationFrame(() => composerInputRef.current?.setSelectionRange(start, end))
      return
    }
    if (!pending) return
    // After this commit, as an edit of its own: an editing command run while React commits would be undone by it.
    requestAnimationFrame(() => {
      const target = composerInputRef.current
      if (!target || target.selectionStart !== target.selectionEnd) return
      const value = target.value
      const chipped = chipLinks(value, pending)
      if (chipped.value === value) return
      // Only the changed stretch is replaced, as one edit undo can take back.
      let head = 0
      while (head < value.length && value[head] === chipped.value[head]) head += 1
      let tail = 0
      while (tail < value.length - head && value[value.length - 1 - tail] === chipped.value[chipped.value.length - 1 - tail]) tail += 1
      const caretAt = chipped.map(target.selectionStart)
      editRange(target, head, value.length - tail, chipped.value.slice(head, chipped.value.length - tail))
      target.setSelectionRange(caretAt, caretAt)
    })
    // Runs for a new `input`, or once this computer's id is known: the helpers it calls are rebuilt every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [input, selfComputer])

  // The chip under the pointer: a thread chip (and whether the pointer is on its remove mark) or an attachment chip.
  const chipAt = (x: number, y: number): ChipHit | null => {
    const backdrop = backdropRef.current
    if (!backdrop || atomicChips.length === 0) return null
    const holds = (rect: DOMRect) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
    for (const element of backdrop.querySelectorAll<HTMLElement>('[data-thread-chip], [data-attachment-chip]')) {
      if (![...element.getClientRects()].some(holds)) continue
      if (element.dataset.attachmentChip !== undefined) return { kind: 'attachment', index: Number(element.dataset.attachmentChip), close: false }
      const close = element.querySelector('[data-thread-chip-close]')?.getBoundingClientRect()
      return { kind: 'thread', index: Number(element.dataset.threadChip), close: Boolean(close && holds(close)) }
    }
    return null
  }
  const onChipPointer = (event: React.MouseEvent<HTMLTextAreaElement>) => {
    const hit = event.buttons === 0 && !disabled ? chipAt(event.clientX, event.clientY) : null
    if (hit?.kind !== chipHover?.kind || hit?.index !== chipHover?.index || hit?.close !== chipHover?.close) setChipHover(hit)
  }
  // A press on a chip opens its thread, or on its remove mark takes the chip out; it never moves the caret.
  const onChipMouseDown = (event: React.MouseEvent<HTMLTextAreaElement>) => {
    chipPressRef.current = null
    if (event.button !== 0 || event.shiftKey || disabled) return
    const hit = chipAt(event.clientX, event.clientY)
    if (!hit) return
    event.preventDefault()
    chipPressRef.current = hit
  }
  const onChipClick = (event: React.MouseEvent<HTMLTextAreaElement>) => {
    const pressed = chipPressRef.current
    chipPressRef.current = null
    if (!pressed) return
    const hit = chipAt(event.clientX, event.clientY)
    if (!hit || hit.kind !== pressed.kind || hit.index !== pressed.index) return
    // An attachment chip opens what it stands for: an image or pasted text in its preview, a reference where it points.
    if (hit.kind === 'attachment') {
      const span = attachmentChips[hit.index]
      if (span) openAttachmentChip(span)
      return
    }
    const chip = threadChips[hit.index]
    if (!chip) return
    if (hit?.close) {
      const node = event.currentTarget
      node.focus()
      editRange(node, chip.index, chip.index + chip.length, '')
      setChipHover(null)
    } else {
      openLinkedThread(chip.threadId)
    }
  }
  // A copied or cut selection holding chips carries their links and names; pasted back here, its attachment chips stay.
  const copyChips = (event: React.ClipboardEvent<HTMLTextAreaElement>, cut: boolean) => {
    if (atomicChips.length === 0) return
    const node = event.currentTarget
    const range = rangeOverChips(atomicChips, node.selectionStart, node.selectionEnd)
    const selected = node.value.slice(range.start, range.end)
    const text = expandComposerAttachmentChips(expandComposerBotChips(expandComposerThreadChips(plainReviewChips(selected))), (entry) => entry.name)
    if (text === selected) return
    event.preventDefault()
    event.clipboardData.setData('text/plain', text)
    // Pasted back here, attachment chips stay; the review chip is its words, so a draft never holds a second one.
    if (findAttachmentChips(selected, attachmentChipRegistry()).length > 0) event.clipboardData.setData(COMPOSER_TEXT_MIME, plainReviewChips(selected))
    if (cut && !disabled) editRange(node, range.start, range.end, '')
  }

  const applySkill = (skillId: string, range?: { index: number; end: number }) => {
    // Embed as an inline `@skill` token instead of switching the global chat
    // mode. The `/skills …` command becomes the token; other text is kept so
    // the skill sits between the user's typing. A picked `@query` is replaced
    // by the same token typing the full name would leave.
    const skill =
      enabledSkills.find((entry) => entry.id === skillId) ??
      enabledSkills.find((entry) => entry.name === skillId)
    const name = skill?.name ?? skillId
    const node = composerInputRef.current
    if (range) {
      commitEdit(applyMentionPick(input, range, `@${name} `))
    } else if (parseSkillsPickerQuery(input) !== null) {
      onInputChange(`@${name} `)
    } else {
      const caret = node?.selectionStart ?? input.length
      const caretEnd = node?.selectionEnd ?? caret
      const before = input.slice(0, caret)
      const after = input.slice(caretEnd)
      const sepBefore = before.length > 0 && !/\s$/.test(before) ? ' ' : ''
      const sepAfter = after.length > 0 && !/^\s/.test(after) ? ' ' : ''
      onInputChange(`${before}${sepBefore}@${name}${sepAfter}${after}`)
      const nextCaret = (before + sepBefore + `@${name}` + sepAfter).length
      requestAnimationFrame(() => {
        const target = composerInputRef.current
        if (!target) return
        target.focus()
        target.setSelectionRange(nextCaret, nextCaret)
      })
    }
    setSuggestionsDismissed(true)
    setSelectedSuggestion(0)
    requestAnimationFrame(() => composerInputRef.current?.focus())
  }

  // A whole name typed to its end, which the character after it says, is picked as from the list.
  const nameTyped = ({ inputType, data }: InputEvent, node: HTMLTextAreaElement) => {
    if (!groupMentions || !/^insert(Text|LineBreak)$/.test(inputType) || !/^[\s.,;:!?)\]}]$/.test(data ?? '\n')) return
    const named = groupMentions.typed(node.value, node.selectionStart - 1)
    if (!named) return
    const words = `@${named.name}`
    // In the box itself, at once: the next letter may be on its way already, and goes where the caret is.
    if (node.value.slice(named.start, named.end) !== words) {
      node.setRangeText(words, named.start, named.end, 'preserve')
      nativeValueRef.current = node.value
    }
    groupMentions.pick(node.value, named, named.id)
  }

  // Puts a name in place of `range`, and a space after it unless the text goes on with one.
  const nameEdit = (range: { start: number; end: number }, name: string) => {
    const gap = /^[\s.,;:!?)\]}]/.test(input.slice(range.end)) ? '' : ' '
    const next = applyMentionPick(input, { index: range.start, end: range.end }, `@${name}${gap}`)
    if (input[range.end] === ' ') next.caret++
    return next
  }

  // Somebody added from the `@` list is named where that was asked for, as soon as they are there.
  const arrived = groupMentions?.arrived
  useEffect(() => {
    const node = composerInputRef.current
    if (!arrived || !node) return
    const next = nameEdit(arrived, arrived.name)
    const pick = (value: string) => groupMentions?.pick(value, arrived, arrived.id)
    // Only the box that has the keyboard takes a caret: whoever went on elsewhere stays there.
    if (document.activeElement !== node) pick(next.value)
    else commitEdit({ value: next.value, caret: node.selectionStart > arrived.end ? node.selectionStart + next.value.length - input.length : next.caret }, pick)
    setSuggestionsDismissed(true)
    // Once for each.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [arrived])

  // Picks a row of the `@` list. Text from an input method that is still composing is never replaced.
  const pickMention = (item: ComposerMention | undefined) => {
    if (!item || !mentionQuery || composingRef.current) return
    const range = { index: mentionQuery.index, end: Math.min(Math.max(caret, 0), input.length) }
    // A model (or one of its accounts) becomes the review target: its chip goes in place of the `@query`, with a space
    // after it unless the text goes on with one, and any other review chip goes, as one edit (a draft names one model).
    if (item.kind === 'model') {
      const pick = reviewRowPickable(item.row) ? reviewRowPick(item.row) : null
      if (!pick || !review) return
      // A level named in the query (`@opus:xhigh`) is remembered as one picked from the level list is.
      if (item.row.kind === 'model' && item.row.match.effort && pick.effort) noteReviewEffort(pick.instanceId, pick.model, pick.effort)
      const token = registerReviewChip(pick)
      const gap = /^[\s.,;:!?)\]}]/.test(input.slice(range.end)) ? '' : ' '
      let next = input.slice(0, range.index) + token + gap + input.slice(range.end)
      let caretAt = range.index + token.length + gap.length
      const moved = next.length - input.length
      for (const span of [...reviewChips].reverse()) {
        if (span.index < range.end && span.index + span.length > range.index) continue
        const at = span.index >= range.end ? span.index + moved : span.index
        const cut = reviewChipRemoval(next, at, at + span.length)
        next = next.slice(0, cut.start) + next.slice(cut.end)
        if (cut.start < caretAt) caretAt -= cut.end - cut.start
      }
      replaceDraft(input, next, caretAt)
      review.onPick(pick)
      setSuggestionsDismissed(true)
      setSelectedSuggestion(0)
      setModelMentionsOpen(new Set())
      return
    }
    // A bot leaves its chip in place of the `@query`, and a space after it unless the text goes on with one.
    if (item.kind === 'bot') {
      const gap = /^[\s.,;:!?)\]}]/.test(input.slice(range.end)) ? '' : ' '
      commitEdit(applyMentionPick(input, range, `${registerBotChip({ botId: item.bot.id, name: item.bot.name })}${gap}`))
      setSuggestionsDismissed(true)
      setSelectedSuggestion(0)
      return
    }
    if (item.kind === 'name') {
      const { row } = item
      const at = { start: range.index, end: range.end }
      if (row.adds) row.adds(at)
      else commitEdit(nameEdit(at, row.name), (value) => groupMentions?.pick(value, at, row.id))
      setSuggestionsDismissed(true)
      setSelectedSuggestion(0)
      return
    }
    if (
      !mentionScope ||
      !mentionResult ||
      mentionResult.failed ||
      !isMentionResultCurrent(mentionResult, { scopeKey: mentionScope.scopeKey, query: mentionQuery.query })
    ) return
    const picked = mentionItemReference(
      item,
      mentionResult.root,
      { threadId: mentionScope.threadId, projectId: mentionScope.projectId },
      `${item.kind}:${crypto.randomUUID()}`
    )
    // A file already in the row is pointed at again, not added twice. Among text the pick leaves its chip in place of
    // the `@query`; alone in the box it goes to the row only.
    const existing = sameReference(picked)
    const reference = existing ?? picked
    // A space after the chip, unless the text goes on with one or with punctuation.
    const gap = /^[\s.,;:!?)\]}]/.test(input.slice(range.end)) ? '' : ' '
    const chip = hasTextAround(input, range.index, range.end) ? `${registerAttachmentChip(referenceEntry(reference))}${gap}` : ''
    commitEdit(applyMentionPick(input, range, chip))
    setSuggestionsDismissed(true)
    setSelectedSuggestion(0)
    if (!existing) takeReference(reference)
  }

  // Picks a row of the `#` list: the thread's chip goes in place of the `#query`, and a space after it unless the text
  // goes on with one, as one edit undo takes back. A greyed row (a thread this chat may not point at) is not picked.
  const pickThreadTag = (row: ThreadTagRow | undefined) => {
    if (!row || row.refused || !tagQuery || composingRef.current) return
    const end = Math.min(Math.max(caret, 0), input.length)
    const gap = /^[\s.,;:!?)\]}]/.test(input.slice(end)) ? '' : ' '
    const token = registerThreadChip(threadLink(row.linkId), { title: row.title, ...(row.computer ? { computer: row.computer } : {}) })
    const node = composerInputRef.current
    if (node && document.activeElement === node && node.value === input) editRange(node, tagQuery.index, end, `${token}${gap}`)
    else commitEdit(applyMentionPick(input, { index: tagQuery.index, end }, `${token}${gap}`))
    setSuggestionsDismissed(true)
    setSelectedSuggestion(0)
  }

  // Picks an emoji of the strip: it goes in place of the `:name`, as one edit undo takes back.
  const pickEmoji = (match: EmojiMatch | undefined) => {
    if (!match || !emojiQuery || composingRef.current) return
    const end = emojiQuery.index + 1 + emojiQuery.query.length
    replaceDraft(input, input.slice(0, emojiQuery.index) + match.emoji + input.slice(end), emojiQuery.index + match.emoji.length)
    setSuggestionsDismissed(true)
    setSelectedSuggestion(0)
  }

  // A skill picked from the `/` list becomes the same inline `@skill` token an `@` pick leaves, so it is never sent
  // as an unknown command.
  const pickSlashSkill = (skill: ComposerSkill) => {
    if (!slash?.range || composingRef.current) return
    applySkill(skill.id, slash.range)
  }

  // The preview the sent message will show; × sends the message without one (`withoutLinkPreviews`).
  const draftLink = useMemo(() => (linkPreviews ? previewLinkIn(input) : null), [linkPreviews, input])
  const [dismissedLink, setDismissedLink] = useState<string>()
  const shownLink = useSettledLink(draftLink && draftLink.address !== dismissedLink ? draftLink : null)
  const linkPreview = useLinkPreview(shownLink)

  const submit = (options?: { steer?: boolean }) => {
    if (!canSend) return
    if (draftLink && draftLink.address === dismissedLink) onInputChange(withoutLinkPreviews(input))
    setDismissedLink(undefined)
    // With a review target the message starts that review, never a turn (or a steer) of the thread.
    if (review?.target) {
      recalledRef.current = null
      flushDraft()
      review.onSubmit()
      return
    }
    keyHintSent(keyHint, input)
    const skillMode: SkillChatMode | undefined = skillToken
      ? { type: 'skill', skillId: skillToken.skillId }
      : undefined
    recalledRef.current = null
    flushDraft()
    if (options?.steer) onSend(skillMode, options)
    else onSend(skillMode)
  }

  // The Changes tab's "Send N comments" sends what the shown composer holds, its review comments included.
  const submitRef = useRef(submit)
  submitRef.current = submit
  useEffect(() => {
    const onRequest = () => {
      if (isShown(composerInputRef.current)) submitRef.current()
    }
    window.addEventListener(COMPOSER_SEND_EVENT, onRequest)
    return () => window.removeEventListener(COMPOSER_SEND_EVENT, onRequest)
  }, [])

  // Reply on text selected in the conversation: its pill goes in at the caret (or over the selected text).
  const quoteRef = useRef<(text: string, source?: QuoteSource) => void>(() => undefined)
  quoteRef.current = (text, source) => {
    const node = composerInputRef.current
    if (!node || disabled) return
    const current = node.value
    commitEdit(insertQuoteToken(current, node.selectionStart ?? current.length, node.selectionEnd ?? current.length, registerQuote(text, quotesInMemory, source, conversation)))
  }
  // Review with… on text selected in the conversation: the model and account it picked, and the text as the excerpt.
  const reviewRef = useRef(review)
  reviewRef.current = review
  useEffect(() => {
    const onReview = (event: Event) => {
      const detail = (event as CustomEvent<ComposerReviewDetail>).detail
      if (!detail || detail.target !== composerInputRef.current || !reviewRef.current) return
      reviewRef.current.onPick(detail.pick, {
        excerpt: detail.excerpt,
        ...(detail.excerpt.messageId ? { anchor: { messageId: detail.excerpt.messageId, text: detail.excerpt.text } } : {})
      })
      composerInputRef.current?.focus()
    }
    window.addEventListener(COMPOSER_REVIEW_EVENT, onReview)
    return () => window.removeEventListener(COMPOSER_REVIEW_EVENT, onReview)
  }, [])
  // The review chip and the review target name the same model, one per draft (issue #3496). An edit of the text decides
  // when the text changed: a chip deleted (Backspace, Delete, a cut, typing over it) removes the target, and one brought
  // back (Undo, a draft kept across a restart) names its model again, with the reply or text it reviewed when it is the
  // one just removed. A target changed from outside the text (Review with…, another account or level, ×, a review that
  // started) decides when it changed: the chip follows where it is, or goes in at the start, as one edit undo takes back.
  const reviewSyncRef = useRef<{ key: string | null; text: string | null; target: string | null; was?: ComposerReviewTarget }>({ key: null, text: null, target: null })
  const removedReviewRef = useRef<{ key: string; token: string; target: ComposerReviewTarget } | null>(null)
  const reviewOn = review !== undefined
  useEffect(() => {
    const current = reviewRef.current
    if (!current) {
      reviewSyncRef.current = { key: null, text: null, target: null }
      return
    }
    const key = draftKey ?? ''
    const target = current.target
    const targetToken = target ? registerReviewChip(target) : null
    const textToken = (reviewChips.find((span) => span.token === targetToken) ?? reviewChips[0])?.token ?? null
    const prev = reviewSyncRef.current
    reviewSyncRef.current = { key, text: textToken, target: targetToken, ...(target ? { was: target } : {}) }
    if (textToken === targetToken && reviewChips.length <= 1) return
    // A draft just shown (another thread, a composer mounted again): a chip it holds names the target when there is none.
    const textDecides = prev.key !== key
      ? textToken !== null && targetToken === null
      : textToken !== prev.text && targetToken === prev.target
    if (textDecides) {
      if (textToken === null) {
        if (prev.text && target) removedReviewRef.current = { key, token: prev.text, target }
        current.onRemove()
        return
      }
      const removed = removedReviewRef.current
      if (removed?.key === key && removed.token === textToken) {
        removedReviewRef.current = null
        const { anchor, excerpt } = removed.target
        current.onPick(targetPick(removed.target), { ...(anchor ? { anchor } : {}), ...(excerpt ? { excerpt } : {}) })
      } else {
        current.onPick(reviewPickFor(current.models, reviewChipRegistry().get(textToken)!))
      }
      return
    }
    if (!targetToken && prev.was && textToken) removedReviewRef.current = { key, token: textToken, target: prev.was }
    // After this commit, as an edit of its own (`replaceDraft`), from the text and target as they are by then.
    requestAnimationFrame(() => {
      const node = composerInputRef.current
      const latest = reviewRef.current
      if (!node || !latest) return
      const value = node.value
      const token = latest.target ? registerReviewChip(latest.target) : null
      const edit = syncReviewChips(value, findReviewChips(value, reviewChipRegistry()), token, node.selectionEnd)
      if (edit) replaceDraft(value, edit.value, edit.caret)
    })
    // Runs when the text's chips, the target or the draft change; the callbacks are read from `reviewRef`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewOn, review?.target, reviewChips, draftKey])
  useEffect(() => {
    const onQuote = (event: Event) => {
      const detail = (event as CustomEvent<ComposerQuoteDetail>).detail
      if (detail?.target === composerInputRef.current) quoteRef.current(detail.text, detail.source)
    }
    window.addEventListener(COMPOSER_QUOTE_EVENT, onQuote)
    return () => window.removeEventListener(COMPOSER_QUOTE_EVENT, onQuote)
  }, [])

  const handleInputScroll = (e: React.UIEvent<HTMLTextAreaElement>) => {
    // The token backdrop paints behind the textarea: keep it scroll-locked.
    if (backdropRef.current) backdropRef.current.scrollTop = e.currentTarget.scrollTop
  }

  // Skill and quote tokens are painted as pills behind the text that spells them.
  const skillIndex = skillToken?.index
  const skillLength = skillToken?.length
  const names = groupMentions?.picked
  const inputBackdrop = useMemo(() => {
    const spot = dictationSpot(input)
    const words = liveWords && { ...insertTranscript(input, spot.start, spot.end, liveWords.settled + liveWords.open), open: liveWords.open.trim().length }
    const text = words?.value ?? input
    // Live words push what follows them along; a token they replace is gone.
    const placed = <T extends { start: number; end: number }>(spans: T[]): T[] => !words ? spans : spans.flatMap((span) => {
      if (span.end <= spot.start) return [span]
      const by = text.length - input.length
      return span.start >= spot.end ? [{ ...span, start: span.start + by, end: span.end + by }] : []
    })
    const chip = skillIndex !== undefined && skillLength !== undefined ? { start: skillIndex, end: skillIndex + skillLength } : null
    const quotes = quoteSpans.map((span) => ({ start: span.index, end: span.index + span.length }))
    const threads = threadChips.map((span, index) => ({
      start: span.index,
      end: span.index + span.length,
      threadId: span.threadId,
      hover: chipHover?.kind === 'thread' && chipHover.index === index ? (chipHover.close ? 'close' as const : 'chip' as const) : null
    }))
    const attachments = attachmentChips.map((span, index) => ({
      start: span.index,
      end: span.index + span.length,
      kind: span.kind,
      hover: chipHover?.kind === 'attachment' && chipHover.index === index
    }))
    // A bot chip's face is the bot's look now, when this composer offers it; any other draws the default face.
    const bots = botChips.map((span) => ({
      start: span.index,
      end: span.index + span.length,
      look: mentionBots?.find((bot) => bot.id === span.botId)?.look
    }))
    const reviews = reviewChips.map((span) => ({ start: span.index, end: span.index + span.length }))
    return (
      <>
        {renderMarkdownBackdrop(
          text, placed(chip ? [chip] : [])[0] ?? null, placed(quotes), placed(threads), placed(attachments), placed(bots), placed(reviews), placed([...(names ?? [])]),
          words && { start: words.caret - words.open, end: words.caret }
        )}
        {text.endsWith('\n') ? '\u200B' : null}
      </>
    )
  }, [input, skillIndex, skillLength, quoteSpans, threadChips, attachmentChips, botChips, reviewChips, mentionBots, names, chipHover, liveWords, dictationSpot])

  // Shift+Enter (or a picker-free new line) on a list item starts the next item, as the textarea's own
  // typing would: undo and the input event stay native.
  const continueList = (target: HTMLTextAreaElement): boolean => {
    const edit = listContinuation(target.value, target.selectionStart, target.selectionEnd)
    if (!edit) return false
    editRange(target, edit.start, edit.end, edit.text)
    return true
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Undo right after a long paste takes its chip off, as it would take pasted text out.
    const undone = pasteUndo.current
    if (undone && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z') {
      pasteUndo.current = null
      if (e.currentTarget.value === undone.input && attachedFiles.some((f) => f.id === undone.id)) {
        // With a chip, the box's own undo takes the chip out of the text in the same step.
        if (undone.chip) {
          removeFile(undone.id, true)
          return
        }
        e.preventDefault()
        removeFile(undone.id)
        return
      }
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
      if (!e.repeat) filePasteKey.current = { held: true, consumed: false }
      if (e.repeat && filePasteKey.current.consumed) {
        e.preventDefault()
        return
      }
    }

    // An input method that is composing text owns every key: Enter commits its text, it never picks or sends.
    const keyInfo = {
      key: e.key,
      shiftKey: e.shiftKey,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      altKey: e.altKey,
      isComposing: e.nativeEvent.isComposing || composingRef.current,
      keyCode: e.keyCode
    }
    if (isImeComposing(keyInfo)) return

    // One keyboard map for every picker: arrows, pages and Home/End move (Left and Right alone in the emoji strip), Enter
    // and Tab pick, Escape closes. With no `@` rows Enter falls through and sends the text as typed.
    const picker = showMentionPicker ? 'mention' : showTagPicker ? 'tag' : showSkillsPicker ? 'skills' : showSuggestions ? 'slash' : showOwnSuggestions ? 'own' : showEmojiPicker ? 'emoji' : null
    // Right opens a model's accounts in the `@` list, Left closes them again.
    if (picker === 'mention' && (e.key === 'ArrowRight' || e.key === 'ArrowLeft') && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      const item = mentionItems[selectedSuggestion]
      const row = item?.kind === 'model' ? item.row : undefined
      const model = row ? (row.kind === 'model' ? row.match.model : row.model) : undefined
      if (row && model && model.accounts.length > 1) {
        const open = modelMentionsOpen.has(model.key)
        if (e.key === 'ArrowRight' ? !open && row.kind === 'model' : open) {
          e.preventDefault()
          setModelMentionsOpen((current) => {
            const next = new Set(current)
            if (e.key === 'ArrowRight') next.add(model.key)
            else next.delete(model.key)
            return next
          })
          if (e.key === 'ArrowLeft') setSelectedSuggestion(Math.max(0, mentionItems.findIndex((entry) => entry.kind === 'model' && entry.row.kind === 'model' && entry.row.match.model.key === model.key)))
          return
        }
      }
    }
    if (picker) {
      const action = pickerKeyAction(keyInfo, { count: pickerItemCount, swallowWhenEmpty: picker === 'skills', row: picker === 'emoji' })
      if (action) {
        e.preventDefault()
        if (action.type === 'move') {
          if (picker === 'mention') mentionMovedRef.current = `${mentionScopeKey ?? ''}\u0000${mentionQuery?.query ?? ''}`
          setSelectedSuggestion((current) => moveSelection(current, action.key, pickerItemCount))
        } else if (action.type === 'dismiss') {
          setSuggestionsDismissed(true)
        } else if (action.type === 'pick') {
          if (picker === 'mention') {
            pickMention(mentionItems[selectedSuggestion])
          } else if (picker === 'tag') {
            pickThreadTag(tagRows[selectedSuggestion])
          } else if (picker === 'skills') {
            const skill = skillSuggestions[selectedSuggestion]
            if (skill) applySkill(skill.id)
          } else if (picker === 'own') {
            // Tab only fills in; Enter also runs a finished command.
            pickOwnSuggestion(ownSuggestions[selectedSuggestion], e.key !== 'Tab')
          } else if (picker === 'emoji') {
            pickEmoji(emojiMatches[selectedSuggestion])
          } else {
            const item = suggestions[selectedSuggestion]
            if (item?.kind === 'skill') {
              pickSlashSkill(item.skill)
            } else if (item) {
              const suggestion = item.command
              // An exact command that needs no text is already complete: execute it instead of
              // making users press Enter twice (first to re-apply the same suggestion).
              // `/secform for email, password` too: its row stays while its fields are typed, and Enter opens the form.
              if (e.key === 'Enter' && suggestion.argument !== 'required' && (input.trim().toLowerCase() === `/${suggestion.name}` || (suggestion.name === SECFORM_COMMAND && /^\/secform\s/i.test(input)))) {
                submit()
              } else {
                applySuggestion(suggestion)
              }
            }
          }
        }
        return
      }
    }
    const unmodified = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey
    // "ask <model> …": Tab makes it a direct review of that model, Escape hides the offer for this draft.
    if (askShown && unmodified && e.key === 'Tab') {
      e.preventDefault()
      acceptAsk()
      return
    }
    if (askShown && unmodified && e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      setAskDismissed(askDismissKey)
      return
    }
    // Enter with a review target starts the review whatever the send mode or chord (Shift+Enter still breaks the line):
    // it never queues or steers a turn, not even the empty-composer "send the queued message now" chord.
    if (reviewTarget && e.key === 'Enter' && !e.shiftKey && !composingRef.current) {
      e.preventDefault()
      submit()
      return
    }
    // A thread or attachment chip goes as one character would: Backspace after it or Delete before it removes all of it
    // (undo brings it back; an attachment stays in the row), the arrows step over it, and typing over a selection that
    // cuts into one replaces all of it.
    if (atomicChips.length > 0) {
      const node = e.currentTarget
      const { selectionStart: start, selectionEnd: end } = node
      if (start === end && (e.key === 'Backspace' || e.key === 'Delete')) {
        // The review chip goes with the space put in after it, from right after that space too: Backspace just after a
        // pick takes the pick back.
        const reviewChip = e.key === 'Backspace' && node.value[start - 1] === ' '
          ? reviewChips.find((span) => span.index + span.length === start - 1)
          : undefined
        const chip = threadChipAtEdge(atomicChips, start, e.key) ?? reviewChip
        if (chip) {
          e.preventDefault()
          // An attachment chip goes with one of the spaces put in beside it, and so does the review chip.
          const value = node.value
          const end = chip.index + chip.length
          if ('pick' in chip) {
            const cut = chip === reviewChip ? { start: chip.index, end: start } : reviewChipRemoval(value, chip.index, end)
            editRange(node, cut.start, cut.end, '')
            return
          }
          const spaced = 'key' in chip && value[end] === ' ' && (chip.index === 0 || /\s/.test(value[chip.index - 1]!))
          editRange(node, chip.index, spaced ? end + 1 : end, '')
          return
        }
      } else if (start === end && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
        const chip = e.key === 'ArrowRight'
          ? atomicChips.find((span) => span.index === start)
          : atomicChips.find((span) => span.index + span.length === start)
        if (chip) {
          e.preventDefault()
          const to = e.key === 'ArrowRight' ? chip.index + chip.length : chip.index
          node.setSelectionRange(to, to)
          setCaret(to)
          return
        }
      } else if (start !== end && (e.key === 'Backspace' || e.key === 'Delete' || e.key === 'Enter' || (e.key.length === 1 && !e.ctrlKey && !e.metaKey))) {
        const range = rangeOverChips(atomicChips, start, end)
        if (range.start !== start || range.end !== end) node.setSelectionRange(range.start, range.end)
      }
    }
    // A Reply pill goes as one character would: Backspace after it or Delete before it removes all of it.
    if ((e.key === 'Backspace' || e.key === 'Delete') && quoteSpans.length > 0) {
      const node = e.currentTarget
      if (node.selectionStart === node.selectionEnd) {
        const edit = deleteQuoteTokenAt(input, quoteSpans, node.selectionStart, e.key)
        if (edit) {
          e.preventDefault()
          commitEdit(edit)
          return
        }
      }
    }
    if (e.key === 'Backspace' && input.length === 0 && references.length > 0) {
      e.preventDefault()
      removeReference(references[references.length - 1].id)
      return
    }
    const plainKey = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey
    // Up in an empty box brings back the last prompt, caret at its end.
    if (e.key === 'ArrowUp' && plainKey && input.length === 0) {
      const recalled = lastPrompt?.()
      if (recalled) {
        e.preventDefault()
        recalledRef.current = recalled
        commitEdit({ value: recalled, caret: recalled.length })
      }
      return
    }
    // Escape cancels a reply first; the words typed (or brought back by Up) stay.
    if (e.key === 'Escape' && plainKey && reply) {
      e.preventDefault()
      e.stopPropagation()
      reply.onCancel()
      return
    }
    if (e.key === 'Escape' && recalledRef.current !== null && input === recalledRef.current) {
      e.preventDefault()
      e.stopPropagation()
      recalledRef.current = null
      onInputChange('')
      setCaret(0)
      return
    }
    if (e.key === 'Enter' && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      if (continueList(e.currentTarget)) e.preventDefault()
      return
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (readOnly) return
      // One press, one action: a held chord's repeats must not go on to stop the command the message now waits for.
      if (e.repeat && isSteerKey(e, platform)) return
      // During a run Enter follows the thread's send mode and Ctrl+Enter (Cmd+Enter on macOS) does the other one;
      // Alt+Enter, the earlier steer key, still steers. With no run every Enter sends.
      // With nothing typed, the chord does Send now on the newest message that waits: also while an approved command
      // still runs (the turn can be stopped but does not count as running).
      if ((loading || stoppable) && !connecting && isSteerKey(e, platform) && trimmedInput.length === 0 && !hasAttachments && onSendNewestNow?.()) {
        markSteerKey()
        return
      }
      const steer = loading && steersOnEnter(e, platform, sendMode)
      // The chord pressed again a moment later finds an empty composer: it must not answer an approval then.
      if (loading && (steer || isSteerKey(e, platform))) markSteerKey()
      submit(steer ? { steer: true } : undefined)
    }
  }

  const handleStop = () => {
    onStop?.()
  }

  const handleDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (disabled || readOnly) return
    if (((onAddReference || dropThreadsAsLinks) && event.dataTransfer.types.includes(MOUSSE_REFERENCE_MIME)) || ((allowAttachments || onFilesRefused) && event.dataTransfer.types.includes('Files'))) {
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
    }
  }

  // Adds a reference to the row; a chip placed for it before it was added goes again if it can't be added.
  const takeReference = (reference: ChatReference) => {
    if (!onAddReference) return
    setPendingReferences((count) => count + 1)
    void Promise.resolve().then(() => onAddReference(reference)).catch((error) => {
      dropChips(referenceChipKey(reference.id), true)
      onReferenceError(errorText(error))
    }).finally(() => setPendingReferences((count) => count - 1))
  }

  // A reference dropped on the text gets its chip at the drop point (one already in the row is pointed at again).
  const dropReference = (reference: ChatReference, at: number | null) => {
    const existing = sameReference(reference)
    const target = existing ?? reference
    if (at !== null) placeChips(at, at, [referenceEntry(target)])
    if (!existing) takeReference(target)
  }

  // Where in the text a drop at the pointer lands, or null for a drop outside the text box.
  const dropOffset = (event: React.DragEvent): number | null => {
    const node = composerInputRef.current
    if (!node || event.target !== node) return null
    const position = document.caretPositionFromPoint?.(event.clientX, event.clientY)
    const at = position && position.offsetNode === node
      ? Math.min(position.offset, node.value.length)
      : backdropOffsetAt(event.clientX, event.clientY) ?? node.selectionEnd
    return wordEdge(node.value, at)
  }

  // The text offset under a point, read from the backdrop, which draws the box's text glyph for glyph.
  const backdropOffsetAt = (x: number, y: number): number | null => {
    const backdrop = backdropRef.current
    if (!backdrop || typeof document.caretRangeFromPoint !== 'function') return null
    const node = composerInputRef.current
    const previous = { backdrop: backdrop.style.pointerEvents, input: node?.style.pointerEvents ?? '' }
    backdrop.style.pointerEvents = 'auto'
    if (node) node.style.pointerEvents = 'none'
    let range: Range | null = null
    try {
      range = document.caretRangeFromPoint(x, y)
    } finally {
      backdrop.style.pointerEvents = previous.backdrop
      if (node) node.style.pointerEvents = previous.input
    }
    if (!range || !backdrop.contains(range.startContainer)) return null
    let offset = 0
    const walker = document.createTreeWalker(backdrop, NodeFilter.SHOW_TEXT)
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      if (text === range.startContainer) return Math.min(offset + range.startOffset, inputValueRef.current.length)
      offset += text.textContent?.length ?? 0
    }
    return null
  }

  // Where the character at `offset` is drawn, read from the backdrop too.
  const backdropRectAt = (offset: number): DOMRect | null => {
    const backdrop = backdropRef.current
    if (!backdrop) return null
    let before = 0
    const walker = document.createTreeWalker(backdrop, NodeFilter.SHOW_TEXT)
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const length = text.textContent?.length ?? 0
      if (offset < before + length) {
        const range = document.createRange()
        range.setStart(text, offset - before)
        range.setEnd(text, offset - before + 1)
        return range.getBoundingClientRect()
      }
      before += length
    }
    return null
  }

  // A thread dropped where references are not taken goes in as its link's chip at the drop point, else at the caret,
  // with a space either side unless the text has one; a thread this chat may not point at is refused as a paste is.
  const dropThreadLink = (threadId: string, title: string, at: number | null) => {
    const node = composerInputRef.current
    if (!node) return
    const linkId = referenceIdOf(threadId)
    const refused = pastedThreadRefusal?.(linkId)
    if (refused) return onReferenceError(refused)
    const token = registerThreadChip(threadLink(linkId), threadChipLabel(linkId) ?? { title })
    const value = node.value
    const focused = document.activeElement === node
    const start = at ?? (focused ? node.selectionStart : value.length)
    const end = at ?? (focused ? node.selectionEnd : value.length)
    const range = rangeOverChips(atomicChips, Math.min(start, value.length), Math.min(end, value.length))
    const before = range.start > 0 && !/\s/.test(value[range.start - 1]!) ? ' ' : ''
    const after = /^[\s.,;:!?)\]}]/.test(value.slice(range.end)) ? '' : ' '
    if (!focused) node.focus()
    editRange(node, range.start, range.end, `${before}${token}${after}`)
  }

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    if (disabled || readOnly) return
    const at = dropOffset(event)
    const reference = onAddReference || dropThreadsAsLinks ? parseReferenceDragData(event.dataTransfer) : null
    if (reference && onAddReference) {
      event.preventDefault()
      event.stopPropagation()
      dropReference(reference, at)
      return
    }
    if (reference?.kind === 'thread' && reference.threadId) {
      event.preventDefault()
      event.stopPropagation()
      dropThreadLink(reference.threadId, reference.title, at)
      return
    }
    if (!allowAttachments && !onFilesRefused) return
    const files = Array.from(event.dataTransfer.files)
    if (!files.length) return
    event.preventDefault()
    // A file this window drags out (a file tree row, a chip) means here what the window's own drag meant.
    const own = ownFileDrop(files)
    if (own?.kind === 'ignore') return
    if (own?.kind === 'reference') {
      const parsed = parseChatReference({ ...own.reference, id: own.reference.id ?? `${own.reference.kind}:${crypto.randomUUID()}` })
      if (parsed && onAddReference) dropReference(parsed, at)
      return
    }
    if (!allowAttachments) return onFilesRefused?.()
    // Dropped on the text among words, each file also gets its chip at the drop point.
    const added = addFiles(files)
    if (added?.length && at !== null) placeChips(at, at, added.map(attachmentEntry))
  }

  return (
    <div data-mousse="composer" className="composer" onDragOver={handleDragOver} onDrop={handleDrop}>
      <ConnectingDots shown={connecting} instant={handover} />
      {banner}
      {previewing && (
        <PastedTextPreview
          name={previewing.name}
          text={previewing.text}
          onClose={() => setPreviewing(null)}
          onInsert={() => void insertPastedText(previewing.id)}
        />
      )}
      {reply && <ComposerReplyBar text={reply.text} onCancel={reply.onCancel} onShow={reply.onShow} />}
      {review && reviewTarget ? (
        <ComposerReviewBar
          target={reviewTarget}
          models={review.models}
          onPick={(pick) => review.onPick(pick)}
          onRemove={() => {
            review.onRemove()
            composerInputRef.current?.focus()
          }}
          onRemoveAnchor={() => {
            review.onRemoveAnchor()
            composerInputRef.current?.focus()
          }}
          onRunWithoutReadOnly={review.onRunWithoutReadOnly}
          focusInput={() => composerInputRef.current?.focus()}
        />
      ) : review && askShown && askPick ? (
        <ComposerAskHint
          pick={askPick}
          models={review.models}
          {...(askParsed?.effort ? { effort: askParsed.effort } : {})}
          onAccept={() => {
            acceptAsk()
            composerInputRef.current?.focus()
          }}
          onPickAccount={(pick) => {
            if (askKey) setAskAccount({ key: askKey, pick })
            composerInputRef.current?.focus()
          }}
        />
      ) : null}
      {hasAttachments && (
        <div className="composer-attachments">
          <div ref={attachmentsRowRef} className="composer-attachments-scroll">
            {/* An attached image opens a preview that steps through the other attached images. */}
            <ImageGalleryProvider images={() => attachedFiles.flatMap(({ id, file, previewUrl }) => (previewUrl && !attachmentStatus?.get(id)?.noPreview ? [{ id, url: previewUrl, filename: file.name }] : []))}>
              {attachedFiles.map((attached) => {
                const { id, file, path, pastedText } = attached
                const status = attachmentStatus?.get(id)
                // An image that can't be read here shows as a file chip, not a broken thumbnail.
                const previewUrl = status?.noPreview ? undefined : attached.previewUrl
                const videoFile = !pastedText && !status?.noPreview && file.size > 0 &&
                  (file.type.startsWith('video/') || (!file.type.startsWith('image/') && viewKindForPath(file.name) === 'video'))
                  ? file
                  : undefined
                return (
                  <FileAttachment
                    key={id}
                    id={id}
                    // Beside image thumbnails a file is a tile of the same size, so the row reads as one.
                    display={previewUrl === undefined && rowHasImages ? 'tile' : 'chip'}
                    filename={attachedFileName(attached)}
                    size={path ? undefined : file.size}
                    title={pastedText ? 'Sent to the agent as a text file. Click to view.' : path}
                    isImage={previewUrl !== undefined}
                    url={previewUrl}
                    videoFile={videoFile}
                    onOpen={pastedText ? () => void previewPastedText(id) : undefined}
                    onInsertText={pastedText ? () => void insertPastedText(id) : undefined}
                    className={pastedText ? 'max-w-[280px]' : undefined}
                    status={status}
                    onRemove={() => removeFile(id)}
                    onDragStart={(event) => startDragOut(event, {
                      name: file.name,
                      threadId: mentionScope?.threadId,
                      projectId: mentionScope?.projectId,
                      ...(path ? { item: { kind: 'attachment' as const, path, name: file.name } } : { composerFile: file }),
                      // Dropped back on the composer, it is already attached.
                      inApp: { kind: 'ignore' }
                    })}
                  />
                )
              })}
            </ImageGalleryProvider>
            {references.map((reference) => (
              <ChatReferencePill key={reference.id} reference={reference} tile={rowHasImages} onRemove={() => removeReference(reference.id)} />
            ))}
            {voiceMessages.map(({ id, duration }) => (
              <div key={id} className="composer-attachment-pill composer-attachment-pill-voice">
                <Mic size={12} strokeWidth={2} />
                <span>Voice {formatDuration(duration)}</span>
                <button
                  type="button"
                  className="composer-attachment-remove"
                  onClick={() => removeVoice(id)}
                  aria-label="Remove voice message"
                >
                  <X size={12} strokeWidth={2} />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {shownLink && linkPreview && (
        <ComposerLinkPreview link={shownLink} preview={linkPreview} onDismiss={() => { setDismissedLink(shownLink.address); composerInputRef.current?.focus() }} />
      )}

      <div className="composer-input-wrap">
        <div ref={backdropRef} className="composer-input-backdrop" aria-hidden="true">
          <div className="relative">{inputBackdrop}</div>
        </div>
        <textarea
          ref={composerInputRef}
          className={`composer-input composer-input-mirrored${chipHover ? ' composer-input-on-chip' : ''}`}
          value={input}
          // On an attachment chip the pointer shows where its file is.
          title={chipHover?.kind === 'attachment' && attachmentChips[chipHover.index] ? attachmentChipTitle(attachmentChips[chipHover.index]!) : undefined}
          onChange={(e) => {
            const typed = e.nativeEvent as InputEvent
            setSuggestionsDismissed(!!groupMentions && (typed.inputType === 'insertFromPaste' || typed.inputType === 'insertFromDrop'))
            setSelectedSuggestion(0)
            setCaret(readCaret(e.target), e.target.value)
            nativeValueRef.current = e.target.value
            typedRef.current += 1
            // A space or new line typed after a thread link, or a drop, may make a chip (see the effect above).
            if (!selfEditRef.current) {
              const at = e.target.selectionStart - (typed.data?.length ?? 1)
              if (typed.inputType === 'insertFromDrop') pendingChipRef.current = { start: 0, end: e.target.value.length }
              else if (typed.inputType === 'insertLineBreak' || (typed.inputType === 'insertText' && typed.data && /^\s+$/.test(typed.data)))
                pendingChipRef.current = { start: at, end: at }
            }
            onInputChange(e.target.value)
            nameTyped(typed, e.target)
          }}
          onMouseMove={onChipPointer}
          onMouseLeave={() => setChipHover(null)}
          onMouseDown={onChipMouseDown}
          onClick={onChipClick}
          onCopy={(e) => copyChips(e, false)}
          onCut={(e) => copyChips(e, true)}
          onSelect={(e) => {
            // The caret never rests inside a Reply pill, so typing can't split one.
            const node = e.currentTarget
            const inside = node.selectionStart === node.selectionEnd
              ? quoteTokenAround(quoteSpans, node.selectionStart) ?? threadChipAround(atomicChips, node.selectionStart)
              : undefined
            if (inside) {
              const end = inside.index + inside.length
              const next = node.selectionStart - inside.index < end - node.selectionStart ? inside.index : end
              node.setSelectionRange(next, next)
            }
            setCaret(readCaret(node))
          }}
          onKeyUp={(e) => setCaret(readCaret(e.currentTarget))}
          onCompositionStart={() => { composingRef.current = true }}
          onCompositionEnd={(e) => {
            composingRef.current = false
            setCaret(readCaret(e.currentTarget))
          }}
          onKeyDown={handleKeyDown}
          onScroll={handleInputScroll}
          onPaste={handlePaste}
          onFocus={resizeDraft}
          onBlur={() => {
            flushDraft()
            if (groupMentions) setSuggestionsDismissed(true)
          }}
          // Voice chat sends its words as the message, never leaving them in the draft. The box cannot be typed in until
          // it ends.
          readOnly={voiceActive || readOnly}
          data-live-words={liveWords ? '' : undefined}
          aria-placeholder={liveWords ? liveWords.settled + liveWords.open : undefined}
          aria-label={ariaLabel}
          placeholder={
            liveWords ? ''
            : voiceActive ? (voiceState === 'muted' ? 'Muted'
              : voiceState === 'needs-you' ? 'Answer above to go on · Esc ends voice chat' : 'Speak · Esc ends voice chat')
            : connecting ? connectingText : placeholder ?? (loading
              ? sendMode === 'steer'
                ? `Sends into this reply now · ${formatBinding(STEER_BINDING, platform)} sends it after`
                : `Sends after this reply · ${formatBinding(STEER_BINDING, platform)} sends it now`
              : 'Ask anything · / commands and skills · @ files')
          }
          rows={3}
          disabled={disabled}
          {...(review ? { [REVIEW_COMPOSER_ATTRIBUTE]: '' } : {})}
          aria-autocomplete={groupMentions ? 'list' : undefined}
          aria-expanded={pickerOpen}
          aria-controls={pickerOpen ? 'composer-command-suggestions' : undefined}
          aria-activedescendant={
            pickerOpen && pickerItemCount > 0
              ? `composer-command-suggestion-${selectedSuggestion}`
              : undefined
          }
        />
      </div>

      {showMentionPicker && (
        <ComposerSuggestionList
          ariaLabel={groupMentions ? 'Mention somebody' : modelMentions.length ? 'Models, bots and files' : botMentions.length && !fileMentions.length ? 'Bots to tag' : 'File and folder suggestions'}
          rows={mentionItems.map(
            (item): SuggestionRow => item.kind === 'model'
              ? item.row.kind === 'model'
                ? {
                    key: item.row.key,
                    content: (
                      <ReviewModelRowContent
                        match={item.row.match}
                        query={mentionQuery?.query}
                        expanded={item.row.expanded}
                        onToggle={() => {
                          const key = (item.row as Extract<ReviewMenuRow, { kind: 'model' }>).match.model.key
                          setModelMentionsOpen((current) => {
                            const next = new Set(current)
                            if (next.has(key)) next.delete(key)
                            else next.add(key)
                            return next
                          })
                        }}
                      />
                    ),
                    ...(reviewRowPickable(item.row) ? {} : { disabled: reviewModelDetail(item.row.match) })
                  }
                : {
                    key: item.row.key,
                    content: <ReviewAccountRowContent account={item.row.account} nested checked={reviewTarget?.instanceId === item.row.account.instanceId && reviewTarget.model === item.row.model.model} />,
                    ...(reviewRowPickable(item.row) ? {} : { disabled: item.row.account.statusText })
                  }
              : item.kind === 'bot'
              ? { key: `bot:${item.bot.id}`, content: <BotMentionRow bot={item.bot} query={mentionQuery?.query} /> }
              : item.kind === 'name'
              ? { key: `name:${item.row.id}`, content: <NamedRow {...item.row} adds={!!item.row.adds} oneLine query={mentionQuery?.query} /> }
              : { key: `${item.kind}:${item.path}`, content: <MentionRowContent item={item} /> }
          )}
          selected={selectedSuggestion}
          onHover={setSelectedSuggestion}
          onPick={(index) => pickMention(mentionItems[index])}
          footer={mentionFooter}
          registerRow={registerSuggestionRow}
        />
      )}

      {showTagPicker && (
        <ComposerSuggestionList
          ariaLabel="Threads to tag"
          rows={tagRows.map((row): SuggestionRow => ({
            key: `thread:${row.linkId}`,
            content: <ThreadTagRowContent row={row} query={tagQuery?.query ?? ''} />,
            ...(row.refused ? { disabled: row.refused } : {}),
            ...(row.state === 'offline' || row.state === 'not-shared' ? { muted: true } : {})
          }))}
          selected={selectedSuggestion}
          onHover={setSelectedSuggestion}
          onPick={(index) => pickThreadTag(tagRows[index])}
          footer={tagFooter}
          registerRow={registerSuggestionRow}
        />
      )}

      {showSkillsPicker && (
        <ComposerSuggestionList
          ariaLabel="Skill suggestions"
          rows={skillSuggestions.map(
            (skill): SuggestionRow => ({
              key: skill.id,
              content: <SkillRowContent skill={skill} query={skillsPickerQuery ?? ''} />
            })
          )}
          selected={selectedSuggestion}
          onHover={setSelectedSuggestion}
          onPick={(index) => {
            const skill = skillSuggestions[index]
            if (skill) applySkill(skill.id)
          }}
          emptyText={
            skillsUnavailable
              ? skillsUnavailable
              : enabledSkills.length > 0
                ? 'No skills match that filter.'
                : onOpenSkillsSettings
                  ? <>No skills · <button type="button" className="composer-command-suggestion-empty-link" onClick={onOpenSkillsSettings}>Settings</button></>
                  : 'No skills'
          }
          registerRow={registerSuggestionRow}
        />
      )}

      {showSuggestions && (
        <ComposerSuggestionList
          ariaLabel={slash?.midMessage ? 'Skill suggestions' : 'Slash command suggestions'}
          rows={suggestions.map(
            (item): SuggestionRow =>
              item.kind === 'skill'
                ? { key: `skill:${item.skill.id}`, content: <SkillRowContent skill={item.skill} query={slashQueryText} /> }
                : {
                    key: item.command.name,
                    content: (
                      <CommandRowContent
                        label={`/${item.command.name}${item.command.argsHint ? ` ${item.command.argsHint}` : ''}`}
                        description={item.command.description}
                        query={slashQueryText ? `/${slashQueryText}` : ''}
                      />
                    )
                  }
          )}
          selected={selectedSuggestion}
          onHover={setSelectedSuggestion}
          onPick={(index) => {
            const item = suggestions[index]
            if (item?.kind === 'skill') pickSlashSkill(item.skill)
            else if (item) applySuggestion(item.command)
          }}
          footer={slash?.midMessage ? 'Skills only mid-message' : undefined}
          registerRow={registerSuggestionRow}
        />
      )}

      {showOwnSuggestions && (
        <ComposerSuggestionList
          ariaLabel="Command suggestions"
          rows={ownSuggestions.map(
            (row): SuggestionRow => ({
              key: row.key,
              content: <CommandRowContent label={row.label} description={row.description} />,
              ...(row.disabled ? { disabled: row.disabled } : {})
            })
          )}
          selected={selectedSuggestion}
          onHover={setSelectedSuggestion}
          onPick={(index) => pickOwnSuggestion(ownSuggestions[index])}
          registerRow={registerSuggestionRow}
        />
      )}

      {showEmojiPicker && emojiQuery && (
        <ComposerEmojiStrip
          emoji={emojiMatches}
          selected={selectedSuggestion}
          anchor={() => backdropRectAt(emojiQuery.index)}
          onHover={setSelectedSuggestion}
          onPick={(index) => pickEmoji(emojiMatches[index])}
        />
      )}

      {allowAttachments && (
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="*/*"
          className="composer-file-input"
          onChange={handleFileSelect}
          aria-hidden="true"
          tabIndex={-1}
        />
      )}

      <ComposerFooter
        run={run}
        onAttachClick={allowAttachments ? () => fileInputRef.current?.click() : undefined}
        loading={loading}
        stoppable={stoppable}
        stopping={stopping}
        disabled={disabled}
        canSend={canSend}
        sendBlocked={sendBlocked}
        isRecording={isRecording}
        recordingPending={recordingPending}
        transcribing={transcribing}
        onSend={() => submit(sendMode === 'steer' ? { steer: true } : undefined)}
        sendLabel={sendLabel}
        sendIcon={sendIcon}
        onStop={handleStop}
        onStartRecording={readOnly ? undefined : startDictation}
        onStopRecording={dictation.stop}
        onCancelRecording={dictation.cancel}
        recordingDuration={recordingDuration}
        recordingLevels={dictation.levels}
        {...(voiceOffered ? { onStartVoiceChat: voiceChat.start } : {})}
        {...(voiceChat.snapshot ? {
          voiceBar: {
            state: voiceChat.snapshot.state,
            levels: voiceChat.snapshot.levels,
            onMute: voiceChat.setMuted,
            onSendNow: voiceChat.sendNow,
            onEnd: voiceChat.end,
            onInterrupt: voiceChat.interrupt
          }
        } : {})}
        allowAttachWhileLoading
        permission={permission}
        extraActions={extraActions}
        connecting={connecting}
        connectingNote={connecting && (input.length > 0 || hasAttachments) ? connectingText : null}
        {...(sendModeShown ? { sendMode: { mode: sendMode, onSwitch: switchSendMode } } : {})}
      />
      {keyHint && keyShape && (
        <PastedKeyHint
          hint={keyHint}
          latest={() => inputValueRef.current}
          value={input.slice(keyShape.start, keyShape.end)}
          onReplace={onInputChange}
          onSend={() => submit(sendMode === 'steer' ? { steer: true } : undefined)}
          sendDisabled={!canSend}
        />
      )}
    </div>
  )
}

/**
 * The message a send carries. Images travel as separate vision payloads; every other file is listed with its path
 * (`filePaths`, by attached id, from `composerFilePaths`) so the model can read it. Without a path (a draft measured
 * before sending) a file is listed by name.
 */
export function buildComposerMessageContent(
  input: string,
  attachedFiles: AttachedFile[],
  voiceMessages: VoiceMessage[],
  references: ChatReference[] = [],
  filePaths: ReadonlyMap<string, string> = new Map(),
  pastedTexts: ReadonlyArray<{ name: string; text: string }> = []
): string {
  const parts: string[] = []
  const typed = expandComposerAttachmentChips(
    expandComposerBotChips(expandComposerThreadChips(expandComposerQuotes(plainReviewChips(input)))),
    (entry) => sentChipText(entry, attachedFiles, references)
  ).trim()
  if (typed) parts.push(typed)
  for (const pasted of pastedTexts) parts.push(pastedTextBlock(pasted.name, pasted.text))

  const files = fileAttachments(attachedFiles).map((attached) => ({ name: attachedFileName(attached), path: filePaths.get(attached.id) ?? attached.path }))
  if (files.length) parts.push(formatAttachedFilesMarker(files))

  if (voiceMessages.length) {
    const voiceList = voiceMessages
      .map((v) => `Voice message (${formatDuration(v.duration)})`)
      .join(', ')
    parts.push(`[${voiceList}]`)
  }

  if (references.length) parts.push(formatChatReferences(references))

  return parts.join('\n\n')
}

/**
 * What an attachment chip says in the sent text (`shared/inlineAttachments.ts`): an image the agent gets inline with its
 * place among the message's images, a file sent as a path by its name in the files marker, a reference by its kind and
 * title. A chip whose attachment is not among these says what it was.
 */
function sentChipText(entry: AttachmentChipEntry, attachedFiles: readonly AttachedFile[], references: readonly ChatReference[]): string {
  if (entry.key.startsWith('ref:')) {
    const reference = references.find((item) => referenceChipKey(item.id) === entry.key)
    if (reference?.kind === 'review-comment' || reference?.kind === 'github') return reference.title
    if (reference) return formatSentChip({ kind: reference.kind, name: reference.title })
    return formatSentChip({ kind: entry.kind, name: entry.name })
  }
  const attached = attachedFiles.find((item) => attachmentChipKey(item.id) === entry.key)
  if (!attached) return formatSentChip({ kind: entry.kind, name: entry.name })
  const asPath = new Set(fileAttachments(attachedFiles))
  if (asPath.has(attached)) return formatSentChip({ kind: 'file', name: attachedFileName(attached) })
  const images = attachedFiles.filter((item) => !asPath.has(item))
  return formatSentChip({ kind: 'image', name: attachedFileName(attached), image: images.indexOf(attached) + 1 })
}

const MARKDOWN_CLASS: Record<MarkdownKind, string> = {
  marker: 'composer-md-marker',
  bold: 'composer-md-bold',
  italic: 'composer-md-italic',
  strike: 'composer-md-strike',
  code: 'composer-md-code',
  codeblock: 'composer-md-codeblock',
  heading: 'composer-md-heading',
  quote: 'composer-md-quote',
  list: 'composer-md-list',
  link: 'composer-md-link'
}

/**
 * The draft as the backdrop paints it: Markdown spans, with the inline `@skill` token's pill on top.
 * Every character stays the width the textarea gives it, so the caret sits on the painted text.
 */
function renderMarkdownBackdrop(
  text: string,
  chip: { start: number; end: number } | null,
  quotes: Array<{ start: number; end: number }> = [],
  threads: Array<{ start: number; end: number; threadId: string; hover: 'chip' | 'close' | null }> = [],
  attachments: Array<{ start: number; end: number; kind: AttachmentChipEntry['kind']; hover: boolean }> = [],
  bots: Array<{ start: number; end: number; look?: BotLook }> = [],
  reviews: Array<{ start: number; end: number }> = [],
  names: Array<{ start: number; end: number; draw(words: string): ReactNode }> = [],
  /** Live words that may still change. The live words end where they do. */
  open: { start: number; end: number } | null = null
): ReactNode[] {
  const cuts = [...(chip ? [chip.start, chip.end] : []), ...(open ? [open.start, open.end] : []), ...[...quotes, ...threads, ...attachments, ...bots, ...reviews, ...names].flatMap((token) => [token.start, token.end])]
  const nodes: ReactNode[] = []
  for (const span of composerMarkdownSpans(text)) {
    const bounds = [...new Set([span.start, ...cuts.filter((cut) => cut > span.start && cut < span.end), span.end])].sort((a, b) => a - b)
    for (let i = 0; i < bounds.length - 1; i += 1) {
      const start = bounds[i]
      const end = bounds[i + 1]
      // A bot chip is drawn whole: the bot's face in the token's blank slot, then its name, in its colour.
      const bot = bots.find((item) => start >= item.start && end <= item.end)
      if (bot) {
        if (start === bot.start) nodes.push(<ComposerBotChip key={start} token={text.slice(bot.start, bot.end)} look={bot.look} />)
        continue
      }
      const name = names.find((item) => start >= item.start && end <= item.end)
      if (name) {
        if (start === name.start) nodes.push(<Fragment key={start}>{name.draw(text.slice(name.start, name.end))}</Fragment>)
        continue
      }
      // The review chip is drawn whole: `@Model`, and the account beside it quieter.
      const review = reviews.find((item) => start >= item.start && end <= item.end)
      if (review) {
        if (start === review.start) nodes.push(<ComposerReviewChip key={start} token={text.slice(review.start, review.end)} />)
        continue
      }
      // A Reply pill is drawn whole, without Markdown: its reply icon in the token's blank first slot, then the preview.
      // A thread chip is drawn whole too: its icon and status dot in the token's blank slots.
      const threadIndex = threads.findIndex((item) => start >= item.start && end <= item.end)
      if (threadIndex >= 0) {
        const thread = threads[threadIndex]
        if (start === thread.start) {
          nodes.push(<ComposerThreadChip key={start} index={threadIndex} token={text.slice(thread.start, thread.end)} threadId={thread.threadId} hover={thread.hover} />)
        }
        continue
      }
      // An attachment chip is drawn whole: its icon in the token's blank slot, then its name.
      const attachmentIndex = attachments.findIndex((item) => start >= item.start && end <= item.end)
      if (attachmentIndex >= 0) {
        const attachment = attachments[attachmentIndex]
        if (start === attachment.start) {
          nodes.push(<ComposerAttachmentChip key={start} index={attachmentIndex} token={text.slice(attachment.start, attachment.end)} kind={attachment.kind} hover={attachment.hover} />)
        }
        continue
      }
      const quote = quotes.find((item) => start >= item.start && end <= item.end)
      if (quote) {
        if (start === quote.start) {
          const token = text.slice(quote.start, quote.end)
          nodes.push(
            <span key={start} className="composer-token-chip composer-quote-chip">
              <span className="composer-quote-tag">{token.slice(0, QUOTE_TAG_LENGTH)}<Reply size={13} strokeWidth={2.2} className="composer-quote-icon" aria-hidden /></span>
              {token.slice(QUOTE_TAG_LENGTH)}
            </span>
          )
        }
        continue
      }
      const classes = span.kinds.map((kind) => MARKDOWN_CLASS[kind])
      if (chip && start >= chip.start && end <= chip.end) classes.push('composer-token-chip')
      if (open && start >= open.start && end <= open.end) classes.push('live-words-open')
      const piece = text.slice(start, end)
      nodes.push(classes.length ? <span key={start} className={classes.join(' ')}>{piece}</span> : piece)
      if (end === open?.end) nodes.push(<span key="live-words-end" data-live-words-end="" />)
    }
  }
  return nodes
}

/** A bot chip as the input backdrop draws it, over the token's own glyphs: the bot's face in its blank slot, then its name. */
function ComposerBotChip({ token, look }: { token: string; look?: BotLook }) {
  const parts = botChipParts(token)
  const shown = look ?? DEFAULT_BOT_LOOK
  return (
    <span className="composer-thread-chip composer-bot-chip" style={{ '--tag-colour': BOT_COLOUR_HEX[normalizeBotLook(shown).colour] } as CSSProperties}>
      <span className="composer-chip-slot">{parts.head}<span className="composer-bot-chip-face"><BotFace look={shown} state="idle" size={14} view="head" still /></span></span>
      {parts.rest}
    </span>
  )
}

/** The review chip as the input backdrop draws it, over the token's own glyphs: `@Model`, then the account, quieter. */
function ComposerReviewChip({ token }: { token: string }) {
  const parts = reviewChipParts(token)
  return (
    <span className="composer-thread-chip composer-review-chip">
      {parts.head}
      {parts.model}
      {parts.account && <span className="composer-thread-chip-computer">{parts.account}</span>}
      {parts.tail}
    </span>
  )
}

/**
 * A bot in the `@` list: its face, its name with the typed part marked, and what it does. A bot of another computer
 * says which, and while that computer is offline its face is away and the line says so.
 */
function BotMentionRow({ bot, query = '' }: { bot: TaggableBot; query?: string }) {
  const where = bot.computer ? (bot.offline ? `${bot.computer} · offline` : bot.computer) : undefined
  // A bot of another computer not shared with this one: the message goes there, to be picked up.
  const line = [where, bot.via ?? (bot.across ? 'goes to your other computer' : undefined), bot.description].filter(Boolean).join(' · ')
  return <NamedRow name={bot.name} description={line} query={query} offline={bot.offline} face={<BotFace look={bot.look} state="idle" size={18} view="head" still away={bot.offline === true} />} />
}

/** A bot, a person or everyone in the `@` list. */
function NamedRow({ face, name, description, query = '', offline, oneLine, adds }: { face: ReactNode; name: string; description?: string; query?: string; offline?: boolean; oneLine?: boolean; adds?: boolean }) {
  return (
    <span className="composer-suggestion-row" data-offline={offline ? '' : undefined} data-one-line={oneLine ? '' : undefined}>
      <span className="composer-suggestion-icon composer-suggestion-bot" aria-hidden="true">{face}</span>
      <span className="composer-suggestion-text">
        <span className="composer-command-suggestion-name"><MarkedText segments={markQuery(name, query)} /></span>
        {description ? <span className="composer-command-suggestion-description">{description}</span> : null}
      </span>
      {adds ? <Plus size={14} strokeWidth={1.8} aria-hidden="true" className="composer-suggestion-adds" /> : null}
    </span>
  )
}

/** A thread in the `#` list: its title with the typed part marked, then "<project> · <computer>" and its state. */
function ThreadTagRowContent({ row, query }: { row: ThreadTagRow; query: string }) {
  const detail = threadTagDetail(row)
  return (
    <span className="composer-suggestion-row">
      <span className="composer-suggestion-icon composer-suggestion-icon-thread" role="img" aria-label="Thread" title="Thread">
        <MessageSquare size={14} strokeWidth={1.8} />
      </span>
      <span className="composer-suggestion-text">
        <span className="composer-command-suggestion-name"><MarkedText segments={markQuery(row.title, query)} /></span>
        {detail ? <span className="composer-command-suggestion-description">{detail}</span> : null}
      </span>
    </span>
  )
}

/** An attachment chip as the input backdrop draws it, over the token's own glyphs: the icon in its blank slot, then the name. */
function ComposerAttachmentChip({ index, token, kind, hover }: { index: number; token: string; kind: AttachmentChipEntry['kind']; hover: boolean }) {
  const parts = attachmentChipParts(token)
  const Icon = kind === 'image' ? IconPhoto : kind === 'file' ? FileIcon : REFERENCE_ICONS[kind]
  return (
    <span className="composer-thread-chip composer-attachment-chip" data-attachment-chip={index} {...(hover ? { 'data-hover': 'chip' } : {})}>
      <span className="composer-chip-slot">{parts.head}<Icon size={12} strokeWidth={2} className="composer-thread-chip-icon" aria-hidden /></span>
      {parts.rest}
    </span>
  )
}

/**
 * A thread chip as the input backdrop draws it, over the token's own glyphs: the icon in the first blank slot, the
 * title (and the computer for another computer's thread), and the thread's status dot in the last slot, which shows the
 * remove mark while the pointer is on the chip.
 */
function ComposerThreadChip({ index, token, threadId: linked, hover }: { index: number; token: string; threadId: string; hover: 'chip' | 'close' | null }) {
  const threadId = useAppStore((state) => linkedThreadIdHere(linked, useComputersStore.getState(), state.threads))
  const thread = useAppStore((state) => state.threads.find((entry) => entry.id === threadId))
  const activity = useAppStore((state) => state.threadActivity[threadId])
  const lastPhase = useAppStore((state) => state.turnStates[threadId]?.phase)
  const node = thread?.node ?? parseQualifiedId(threadId)?.node
  const { byNode } = useComputers(node !== undefined)
  const computer = node ? byNode[node] : undefined
  // A thread of another computer reads as that computer is: away (offline, not sharing), or, when this window does not
  // list it (one found by the `#` search), quiet rather than gone.
  const reach = node ? (thread ? threadComputerState(thread, computer) : computer && !computer.online ? 'offline' : 'online') : 'online'
  const status = reach !== 'online'
    ? reach
    : thread
      ? threadLinkStatus(activity, lastPhase, false, lastMessageFailure(thread) !== undefined, thread.lastRun)
      : node || parseRef(threadId) ? 'quiet' : 'missing'
  const parts = threadChipParts(token)
  return (
    <span
      className="composer-thread-chip"
      data-thread-chip={index}
      data-status={status}
      {...(thread?.archivedAt !== undefined ? { 'data-archived': '' } : {})}
      {...(hover ? { 'data-hover': hover } : {})}
    >
      <span className="composer-chip-slot">{parts.head}<MessageSquare size={12} strokeWidth={2} className="composer-thread-chip-icon" aria-hidden /></span>
      {parts.title}
      {parts.computer && <span className="composer-thread-chip-computer">{parts.computer}</span>}
      {parts.gap}
      <span className="composer-chip-slot" data-thread-chip-close="">
        {parts.dot}
        {hover ? <X size={11} strokeWidth={2.4} className="composer-thread-chip-remove" aria-hidden /> : <span className="composer-thread-chip-dot" />}
      </span>
      {parts.tail}
    </span>
  )
}
