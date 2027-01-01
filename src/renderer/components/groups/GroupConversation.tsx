import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useStore, type StoreApi } from 'zustand'
import type { BotWatcherCard } from '../../../shared/bots/personal/cards'
import type { BotChip } from '../../../shared/bots/personal/chat'
import { groupList, isInList, MAIN_LIST, type GroupStretch } from '../../../shared/groupCopy'
import type { GroupMessage } from '../../../shared/groupMessages'
import type { PrivateMessage } from '../../../shared/groupPermissions'
import { readGroupQuestion } from '../../../shared/groupQuestions'
import { GROUP_SEND_MENTIONS, groupMentionLimit, groupMentionsFit, groupMessageTooLong, type GroupInfo, type GroupSend, type GroupSummary } from '../../../shared/groups'
import { groupLine } from '../../../shared/groupWords'
import { ArrowUpRight, Check, Lock, LockOpen } from '../../lib/icons'
import { replyOpening, sentMessageWords } from '../../lib/composerReply'
import { motionOff, scaleMotionMs } from '../../lib/motion'
import { botThreadReferenceRefusal, botThreadRefusal } from '../../lib/threadReference'
import { CopyButton } from '../../chat/components/agent-elements/copy-button'
import { ReadAloudButton } from '../../readAloud/ReadAloudButton'
import { groupTimeline, type Outgoing, type TimelineRow } from '../../stores/groupOutbox'
import { pageHidden, type ShownChannel } from '../../stores/groupHistory'
import type { NotKept, ProfileChat, ReadingPlace } from '../../stores/profileGroups'
import type { SeenAnswer } from '../../stores/groupChanges'
import { BEHIND, GROUPS_BUSY, isBehind, useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { BubbleTime, DayLine, ReplyButton, SendingIcon, WorkedToggle } from '../bots/BotBubbleParts'
import { BotComposer } from '../bots/BotComposer'
import { BotSteps } from '../bots/BotSteps'
import { jumpToMessage } from '../bots/botMessageJump'
import { replyOnRow } from '../bots/replyGesture'
import { botDayLabel, botGroupTime, placeMessages } from '../bots/messageGroups'
import { ComposerNotice, ComposerNoticeSlot } from '../ComposerNotice'
import type { ComposerKeyHint } from '../PastedKeyHint'
import { showToast } from '../ui/Toast'
import { canSendText, draftReply, draftText, namesIn, sentText, type GroupEdit, type GroupReply, type MessageNames } from './groupMentions'
import { useGroupMentions } from './useGroupMentions'
import { GroupBotFace, PersonFace } from './GroupFace'
import { Who, type GroupPeople } from './GroupWho'
import { removeUnsent } from './UnsentGroupMessages'
import { useAskPrivately, useKeptDrafts, useNewPrivate, useUnderMessages } from './PrivateConversations'
import { filesProblem, filesWarnings, GroupMessageFiles, useComposerFiles, type ComposerFiles } from './GroupMessageFiles'
import { ImageGalleryProvider } from '../../chat/components/agent-elements/image-gallery'
import { isGroupPicture, type GroupDraftFile } from '../../../shared/groupFiles'
import type { ChipStatus } from '../../lib/attachmentPreparation'
import type { BoxFile, GroupFiles } from '../../stores/groupFiles'
import { attachmentChipKey, attachmentChipRegistry, findAttachmentChips, unregisterAttachmentChips } from '../../lib/composerAttachmentChips'
import { GroupReactionBadges, useGroupReactions, type RowReactions } from './GroupReactions'
import { BotReactionBar } from '../bots/BotReactions'
import { GroupMessageText } from './GroupMessageText'
import { GroupQuestionCard, groupQuestionsOf, type GroupQuestions } from './GroupQuestionCard'
import { senderName } from './GroupFaces'
import { keepTabStop, onRowKeys } from './groupRowKeys'
import { NewLine } from './RepliesLine'
import { AnswerMark, answerWords, ChosenAnswer, shownAnswers, useAnswers, useAnswersLeft, UseThisAnswer, type RowAnswers } from './ChosenAnswer'
import { EditedMark, RemovedRow, RowMenu, useMessageChanges, type RowChanges } from './MessageChanges'
import { NewReplies } from './NewReplies'
import { useNewLine, type NewFrom } from './useNewLine'
import { useReplyBranches } from './useReplyBranches'
import { useSeen } from './useSeen'
import { useShownChannel } from './useShownChannel'
import '../../styles/bots.css'
import '../../styles/group-rows.css'
import '../../styles/group-replies.css'

/** Optional bot run details attached to a Group bot message when supplied. */
export type GroupBotRunMeta = {
  workedMs?: number
  chips?: readonly BotChip[]
  commands?: readonly BotWatcherCard[]
}

/** A message as a transcript shows it, of a channel or of a private conversation, which says less of its messages. */
export type GroupDisplayMessage = PrivateMessage & Partial<Omit<GroupMessage, keyof PrivateMessage>> & { botRun?: GroupBotRunMeta; waits?: true; answer?: SeenAnswer }
/** The messages of a transcript, up to `head`, with the people and bots that wrote them. `part`: the numbers they are whole for. */
export type TranscriptHistory = Pick<GroupInfo, 'members' | 'bots'> & { head: string; floor?: string; part?: Pick<GroupStretch, 'from' | 'to'>; messages: readonly GroupDisplayMessage[] }
/** A channel's own messages. Undefined while only replies in it were read. */
const transcriptOf = ({ copy, members, bots }: ShownChannel): TranscriptHistory | undefined =>
  copy.lists.has(MAIN_LIST) ? { head: copy.head, floor: copy.floor, part: copy.lists.get(MAIN_LIST), messages: groupList(copy), members, bots } : undefined

/** Takes a private message towards the channel. It is asked about first: more people would read it. */
export type BringToChannel = { label: string; ask(sender: string, text: string): void }

/** What a surface may draw under a message, such as a count of its replies. It says nothing about the message itself. */
export type UnderMessage = (message: GroupDisplayMessage) => ReactNode

function groupSenderKey(message: GroupDisplayMessage): string {
  return message.botId ? `bot:${message.botId}` : `member:${message.memberId}`
}

/** When its server took it, or until then when it was written. A private message does not say. */
function sentAt({ committed, created = committed }: GroupDisplayMessage): string | undefined {
  const at = committed ?? created
  return at === undefined ? undefined : new Date(at).toISOString()
}

export function formatReplyQuote(sender: string, text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  return lines.map((line, index) => (index === 0 ? `> ${sender}: ${line}` : `> ${line}`)).join('\n') + '\n\n'
}

/** What a message says in words: a bot's question without its codes, and nothing of what the message quotes itself. */
export function ownWords({ botId, text, files, fallback }: GroupDisplayMessage, drafts: readonly GroupDraftFile[] = []): string {
  const asked = botId ? readGroupQuestion(text) : undefined
  if (asked) return asked.lead || asked.question.question
  return (fallback || !text.trim() ? '' : sentMessageWords(text)) || (files ?? drafts).map((file) => file.name).join(', ')
}

const flat = (text: string) => text.replace(/\s+/g, ' ').trim()

/** The message a quote's words came from: the nearest of `earlier`, by the sender a reply names when one fits. */
export function quotedMessage(quote: string, earlier: readonly GroupDisplayMessage[], group: Pick<GroupInfo, 'members' | 'bots'>): GroupDisplayMessage | undefined {
  const newestFirst = [...earlier].reverse()
  // A reply names the words without their marks. Older ones, and those of other apps, have the marks too.
  for (const said of [(text: string) => groupLine(text, Infinity), flat]) {
    const words = said(quote).replace(/…$/, '')
    if (!words) return undefined
    // Someone may have another name by now: then the words alone say which.
    const unnamed = words.slice(words.indexOf(': ') + 2)
    const found =
      newestFirst.find((m) => `${senderName(m, group)}: ${said(ownWords(m))}`.startsWith(words)) ??
      newestFirst.find((m) => said(ownWords(m)).includes(words)) ??
      (words.includes(': ') && unnamed ? newestFirst.find((m) => said(ownWords(m)).startsWith(unnamed)) : undefined)
    if (found) return found
  }
  return undefined
}

/** The person's last message here, on its way or sent, which Up in an empty box brings back. */
export function lastOwnWords(messages: readonly GroupDisplayMessage[] | undefined, outgoing: readonly Outgoing[] | undefined, me: string): string | undefined {
  const text = outgoing?.at(-1)?.input.text ?? [...(messages ?? [])].reverse().find((m) => !m.botId && m.memberId === me && !isTransferControlMessage(m.text))?.text
  return text && sentMessageWords(text)
}

/** Under a message that could not be delivered. Until then only a clock says it is on its way. */
function NotSentLine({ maybe, tooManyFiles, tooManyMentions, onRetry, onRemove }: { maybe?: boolean; tooManyFiles?: boolean; tooManyMentions?: boolean; onRetry(): void; onRemove(): void }) {
  const label = tooManyFiles
    ? 'Not sent: too many files in one message'
    : tooManyMentions
      ? `${maybe ? 'May not have been sent' : 'Not sent'}: mention up to ${GROUP_SEND_MENTIONS} bots`
      : maybe
        ? 'May not have been sent'
        : 'Not sent'
  return (
    <p className="bot-not-sent" role="alert">
      {label} ·{' '}
      {!tooManyFiles && (
        <>
          <button type="button" title="Retrying never sends it twice" onClick={onRetry}>
            Retry
          </button>{' '}
          ·{' '}
        </>
      )}
      <button type="button" onClick={onRemove}>
        Remove
      </button>
    </p>
  )
}

/** How a message that just came slides in. */
const ARRIVE = [{ opacity: 0, translate: '0 8px' }, { opacity: 1, translate: '0 0' }]
const ARRIVE_MS = 200

function GroupMessageRow({
  groupId,
  channelId,
  group,
  message,
  starts,
  canReply,
  questions,
  onReply,
  onAskPrivately,
  bring,
  rowKey,
  outgoing,
  chat,
  chatKey,
  about,
  under,
  branches,
  reactions,
  changes,
  answers,
  outdated,
  drafts,
  files,
  onSize,
  onShowQuote
}: {
  groupId: string
  channelId: string
  group: GroupPeople
  message: GroupDisplayMessage
  /** The first of a run from one sender: it shows who that is. */
  starts: boolean
  canReply: boolean
  questions: GroupQuestions
  onReply: (reply: GroupReply, message: GroupDisplayMessage) => void
  onAskPrivately?: (messageId: string) => void
  bring?: BringToChannel
  rowKey: string
  outgoing?: Outgoing
  chat: { outbox: TranscriptOutbox }
  chatKey: string
  /** Over the words: what the message replies to, or where else it stands. */
  about?: ReactNode
  under?: ReactNode
  /** The conversations that branch off here, right under the words. */
  branches?: ReactNode
  /** Absent where nobody can react: in a private conversation. */
  reactions?: RowReactions
  /** Absent where nothing can be changed or taken back: in a private conversation. */
  changes?: RowChanges
  /** Absent where nobody chooses an answer: in a private conversation. */
  answers?: RowAnswers
  /** A bot's answer to earlier words of its question, said once for all its messages. */
  outdated: boolean
  /** The files of a message this window wrote, until it is read back. */
  drafts?: readonly GroupDraftFile[]
  files?: GroupFiles
  onSize: () => void
  onShowQuote: (quote: string) => void
}) {
  const [stepsOpen, setStepsOpen] = useState(false)
  const row = useRef<HTMLElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const isBot = Boolean(message.botId)
  const asked = isBot ? readGroupQuestion(message.text) : undefined
  // The line that stands in for files is for an app that shows none.
  const text = message.fallback ? '' : message.text
  const isOwn = !isBot && message.memberId === group.myMemberId
  const sender = senderName(message, group)
  // Bot run details only ever show for bot messages that carry them; person messages never show them.
  const runMeta = isBot ? message.botRun : undefined
  const reply = () => onReply({ messageId: message.messageId, sender, text: replyOpening(groupLine(ownWords(message, drafts))) }, message)
  const hasSteps = Boolean(runMeta && ((runMeta.chips?.length ?? 0) > 0 || (runMeta.commands?.length ?? 0) > 0))
  const speechKey = `group:${groupId}:${channelId}:${message.messageId}`

  const reacted = outgoing ? undefined : reactions?.of(message)
  const mine = reacted?.filter((r) => r.memberIds.includes(group.myMemberId)).map((r) => r.emoji) ?? []
  const react = (emoji: string, on: boolean) => reactions?.react(message.messageId, emoji, on)

  const at = sentAt(message)
  const said = useMemo(() => at && botGroupTime(at), [at])
  const sending = message.waits || (isOwn && outgoing?.state === 'queued')
  const mayEdit = !outgoing && changes?.may(message).edit
  const editor = changes?.editor(message)
  const focusRow = () => row.current?.focus({ preventScroll: true })
  // Beside the name, or in the margin where there is none.
  const time = at ? <BubbleTime at={at} pending={sending} /> : sending && <SendingIcon />

  return (
    <article
      ref={row}
      className={`chat-participant-message group-row${starts ? ' is-group-start' : ''}${isOwn ? ' is-own' : ''}`}
      data-message-id={message.messageId}
      data-row={rowKey}
      data-names-me={(!isOwn && (message.everyone || message.people?.includes(group.myMemberId))) || undefined}
      tabIndex={-1}
      aria-label={[isOwn ? 'You' : sender, said, groupLine(ownWords(message, drafts)), message.edited && 'edited', answerWords(message, group)].filter(Boolean).join(', ')}
      onKeyDown={(event) => {
        if (!mayEdit || event.target !== event.currentTarget || event.key.toLowerCase() !== 'e' || event.ctrlKey || event.metaKey || event.altKey) return
        event.preventDefault()
        changes!.edit(message.messageId)
      }}
    >
      <div className="group-row-side">
        {!starts ? time : (
          <Who id={message.botId ?? message.memberId} group={group} face>
            {message.botId ? <GroupBotFace bot={group.bots.find((b) => b.botId === message.botId) ?? { botId: message.botId }} size={32} /> : <PersonFace person={{ memberId: message.memberId, name: sender }} group={group} />}
          </Who>
        )}
      </div>
      <div className="group-row-body">
        {starts && (
          <div className="group-row-by">
            <strong><Who id={message.botId ?? message.memberId} group={group}>{isOwn ? 'You' : sender}</Who></strong>
            {isBot && <span className="group-row-bot">Bot</span>}
            {time}
          </div>
        )}
        {about}
        {outdated && <p className="group-row-note">Answered before the question was edited</p>}
        <div ref={content} tabIndex={-1} data-mousse={isOwn ? 'user-message' : 'assistant-message'} className="group-row-content">
          {files && (message.files || drafts) && (
            <GroupMessageFiles files={message.files} drafts={drafts} source={files} at={{ groupId, channelId, messageId: message.messageId }} onSize={onSize} />
          )}
          {message.mark?.earlierTo && <p className="group-mark">Earlier today, to “{message.mark.earlierTo}”</p>}
          {(!editor || editor.newer) && (
            <div className="group-message-text" dir="auto" data-read-aloud-key={isOwn ? undefined : speechKey}>
              <GroupMessageText text={asked ? asked.lead : text} by={isBot ? 'bot' : isOwn ? 'me' : 'person'} named={message} group={group} onShowQuote={onShowQuote} />
              {message.edited && <EditedMark at={message.edited} />}
            </div>
          )}
          {editor?.box}
          {asked && (
            <GroupQuestionCard
              question={asked.question}
              botName={sender}
              settlement={questions.settled.get(message.messageId)}
            />
          )}
          {stepsOpen && hasSteps && (
            <BotSteps botId={message.botId!} chips={runMeta?.chips ?? []} commands={runMeta?.commands} />
          )}
          {hasSteps && (
            <WorkedToggle ms={runMeta?.workedMs} open={stepsOpen} onToggle={() => setStepsOpen((open) => !open)} />
          )}
        </div>
        {reacted && <GroupReactionBadges reactions={reacted} me={group.myMemberId} nameOf={(memberId) => senderName({ memberId }, group)} onReact={react} focusRow={focusRow} />}
        {answers && <AnswerMark message={message} answers={answers} group={group} focusRow={focusRow} />}
        {answers && <ChosenAnswer message={message} group={group} files={files} at={{ groupId, channelId }} answers={answers} onSize={onSize} />}
        {branches && <div className="group-branches-off">{branches}</div>}
        {outgoing?.state === 'failed' && (
          <NotSentLine
            maybe={outgoing.maybe}
            tooManyFiles={outgoing.tooManyFiles}
            tooManyMentions={outgoing.tooManyMentions}
            onRetry={() => chat.outbox.retry(chatKey, outgoing.input.clientMessageId)}
            onRemove={() => removeUnsent(chat, chatKey, outgoing.input.clientMessageId)}
          />
        )}
        {under}
      </div>
      {!editor && <div className="group-row-tools">
        {answers && !outgoing && <UseThisAnswer message={message} answers={answers} focusRow={focusRow} />}
        {reacted && <BotReactionBar current={mine} onPick={(emoji) => react(emoji, !mine.includes(emoji))} onPicked={() => content.current?.focus({ preventScroll: true })} />}
        {text && !isOwn && <ReadAloudButton speechKey={speechKey} markdown={text} />}
        {text && <CopyButton text={text} />}
        {/* It has no ID to reply to before the server has it. The button keeps its room, so nothing moves then. */}
        {canReply && <ReplyButton onReply={reply} disabled={!!outgoing} />}
        {onAskPrivately && !outgoing && (
          <button type="button" className="bot-reply-button" title="Ask privately" aria-label="Ask privately" onClick={() => onAskPrivately(message.messageId)}>
            <Lock size={14} />
          </button>
        )}
        {bring && !outgoing && (
          <button type="button" className="bot-reply-button" title={bring.label} aria-label={bring.label} onClick={() => bring.ask(sender, text)}>
            <ArrowUpRight size={14} />
          </button>
        )}
        {changes && !outgoing && <RowMenu message={message} changes={changes} answers={answers} row={() => row.current} />}
      </div>}
    </article>
  )
}

const TRANSFER_CONTROL_PREFIXES = ['[mousse:transfer:offer:v1] ', '[mousse:transfer:accept:v1] ']
/** Only a well-formed control envelope (prefix + JSON object with a transferId) is hidden; other text shows. */
const HEX16 = /^[0-9a-f]{32}$/
const keysAre = (body: Record<string, unknown>, keys: string[]) =>
  Object.keys(body).length === keys.length && keys.every((k) => k in body)

/**
 * Hide only what the client itself writes and reads back: the exact offer or acceptance envelope, with the
 * client's field set, 16-byte hex ids and in-range numbers (not the sender's role, which a transfer changes).
 * Other text shows as written.
 */
export function isTransferControlMessage(text: string): boolean {
  const offer = text.startsWith(TRANSFER_CONTROL_PREFIXES[0])
  if (!offer && !text.startsWith(TRANSFER_CONTROL_PREFIXES[1])) return false
  let body: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(text.slice(TRANSFER_CONTROL_PREFIXES[offer ? 0 : 1].length))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false
    body = parsed as Record<string, unknown>
  } catch {
    return false
  }
  const ids =
    typeof body.transferId === 'string' &&
    HEX16.test(body.transferId) &&
    typeof body.revision === 'string' &&
    /^[0-9]{1,20}$/.test(body.revision)
  if (!ids || !Number.isSafeInteger(body.expires) || (body.expires as number) < 0) return false
  return offer
    ? keysAre(body, ['transferId', 'successorId', 'revision', 'expires']) &&
        typeof body.successorId === 'string' &&
        HEX16.test(body.successorId)
    : keysAre(body, ['transferId', 'revision', 'expires', 'acceptance']) &&
        typeof body.acceptance === 'string' &&
        /^(?:[0-9a-f]{2})+$/.test(body.acceptance)
}

const TRANSIENT_OPEN_ERRORS = new Set([
  'busy',
  'rate_limited',
  'unavailable',
  'timeout',
  'offline',
  'disconnected',
  'pass_required',
  'pass_expired',
  'pass_invalid',
  'storage_unavailable',
  'trust_failed',
  'update_required',
  'server_update_required'
])

function openErrorMessage(code?: string): string {
  // `busy` is also this computer's own Group client with too much to do; only `rate_limited` is the server's word.
  if (code === 'busy') return GROUPS_BUSY
  if (code === 'rate_limited') return 'The Group server is busy right now.'
  if (code === 'unavailable' || code === 'timeout') return "Could not reach this Group's server right now."
  if (code === 'offline' || code === 'disconnected') return 'You are offline. Reconnect to load messages.'
  if (code === 'pass_required' || code === 'pass_expired' || code === 'pass_invalid')
    return 'Could not confirm access to this Group right now.'
  if (isBehind(code)) return BEHIND[code]
  return 'Could not load messages.'
}

/** Why a message is still in its box. Where it could be sent all the same, the person says so. */
const NOT_KEPT: Record<NotKept, { title: string; tooltip?: string }> = {
  unprotected: {
    title: 'This computer has no keyring to keep an unsent message safe. Sent now, it is lost if Mousse closes too soon.',
    tooltip: 'Mousse keeps a message on this computer until it is sent, encrypted by the system’s keyring. Without one it is never written to disk.'
  },
  unsaved: { title: 'The message could not be saved on this computer. Sent now, it is lost if Mousse closes too soon.' },
  full: { title: 'Too many messages are waiting to be sent. Remove some, then send this one.' },
  invalid: { title: 'This message can’t be saved on this computer. Change it and try again.' },
  unavailable: { title: 'Mousse can’t save this message right now. Try again in a moment.' },
  later: { title: 'Mousse can’t send this just now. Try again in a moment.' }
}

/** The lock of a message box. Closed, what is written goes to the readers it names and never to the channel. */
export type ComposerPrivacy = {
  closed: boolean
  /** Absent where a box is always private. */
  toggle?: () => void
  /** The lock is there and can't be pressed right now (`useAskedAgain`). */
  held?: true
  /** The readers of exactly this message are known, so it can go. */
  ready: boolean
  sending?: boolean
  send(): void
  /** Who would read it, above the box, before anything is typed. */
  readers?: ReactNode
  notices?: ReactNode
}

/** The message box of a channel, or of another conversation in it with a `label` and a draft of its own. */
export function GroupChatComposer({
  chat,
  view,
  composerArea,
  disabled: off,
  label = 'Message #' + view.channel.name,
  privacy,
  onReply,
  lastPrompt,
  files,
  changing,
  everyone = false,
  said = NOTHING_SAID,
  notices: more,
  actions
}: {
  chat: Pick<ProfileChat, 'store' | 'key' | 'edit'> & { send(view: GroupView, text: string, anyway?: boolean): unknown }
  view: GroupView
  composerArea: RefObject<HTMLDivElement | null>
  disabled: boolean
  label?: string
  privacy?: ComposerPrivacy
  /** Changes what the box replies to; absent where a box takes no replies. */
  onReply?: (reply: GroupReply | undefined) => void
  lastPrompt?: () => string | undefined
  /** Absent where a message carries none: in a private conversation. */
  files?: ComposerFiles
  /** The message whose words are changed here. It keeps its files, asks no bot anything and tells nobody. */
  changing?: MessageNames & Pick<GroupDisplayMessage, 'files'>
  /** Whether `@channel` is offered: not where most of the channel would not see it. */
  everyone?: boolean
  /** The messages this box is under, the nearest last. */
  said?: () => readonly GroupDisplayMessage[]
  notices?: ReactNode
  /** Before the buttons of the box. */
  actions?: ReactNode
}) {
  const disabled = off || !!privacy?.sending
  const closed = !!privacy?.closed
  const message = useStore(chat.store, (s) => s.drafts.get(chat.key(view)) ?? '')
  const draft = draftText(message)
  const reply = draftReply(message)
  const edit = useCallback((text: string, edit: GroupEdit) => chat.edit(view, text, edit), [chat, view])
  const { composer: groupMentions, names } = useGroupMentions(view, message, edit, { onlyBots: closed, everyone, adds: !closed && !changing, said })
  const before = changing && namesIn(changing)
  const added = before && { bot: names.mentions.some((id) => !before.includes(id)), person: namesIn({ ...names, mentions: [] }).some((id) => !before.includes(id)) }
  // Chosen for one box and one set of readers: sending a key privately says nothing about sending one to the channel.
  const box = chat.key(view)
  const keyHint = useMemo<ComposerKeyHint>(() => ({ chat: `group:${closed ? 'private:' : ''}${box}`, text: 'Looks like a key. Whoever reads this message can use it.' }), [closed, box])
  // More than the old limit only where this Group's live watch takes them. Private messages keep it.
  const limits = useGroupsStore((s) => (closed ? undefined : s.limits.get(view.group.groupId)))
  const mentionLimit = groupMentionLimit(limits)
  const tooMany = !groupMentionsFit(names.mentions.length, limits)
  const composerField = useCallback(
    () => composerArea.current?.querySelector<HTMLTextAreaElement>('textarea') ?? null,
    [composerArea]
  )
  const notKept = useStore(chat.store, (s) => s.notKept.get(chat.key(view)))
  const held = files?.held
  const besides = held ?? changing?.files
  const isValid = useCallback((text: string) => canSendText(text, reply, besides), [reply, besides])
  const attachedFiles = useMemo(() => held?.map((one) => one.attached), [held])
  const attachmentStatus = useMemo(
    () => new Map((held ?? []).flatMap((one): [string, ChipStatus][] =>
      one.state === 'adding' ? [[one.attached.id, { tone: 'pending', label: 'Adding', title: 'Getting it ready to send.' }]]
        : one.state === 'failed' ? [[one.attached.id, { tone: 'error', label: 'Not added', title: 'Try again, or remove it.' }]] : [])),
    [held]
  )
  const problem = held && filesProblem(held)
  const warnings = held && !closed && !problem ? filesWarnings(held) : []
  // A message goes with all of its files or not at all, and never around the lock.
  const filesHold = !held?.length ? null
    : closed ? 'Files can’t be sent privately yet'
      : problem ? 'Try the file again, or remove it'
        : held.some((one) => one.state === 'adding') ? 'Getting the files ready'
          : !files!.offered ? 'This Group can’t take files right now' : null
  const valid = !tooMany && isValid(draft)
  const tooLong = !valid && groupMessageTooLong(sentText(draft, reply))

  // Capture the old range before the browser changes it. Replacing a selection with identical text fires
  // input but no React change, so that case also has to clear the picks that were replaced.
  const replacing = useRef<GroupEdit | undefined>(undefined)
  const hasPicks = typeof message !== 'string'
  useLayoutEffect(() => {
    const field = composerField()
    if (!field || !hasPicks) return
    let beforeText: string
    const before = () => {
      beforeText = field.value
      replacing.current = { start: field.selectionStart, end: field.selectionEnd }
    }
    const input = () => {
      if (!replacing.current) return
      // A backwards deletion begins before the old caret.
      replacing.current.start = Math.min(replacing.current.start, field.selectionStart)
      if (field.value === beforeText) {
        chat.edit(view, beforeText, replacing.current)
        replacing.current = undefined
      }
    }
    field.addEventListener('beforeinput', before)
    field.addEventListener('input', input)
    return () => {
      replacing.current = undefined
      field.removeEventListener('beforeinput', before)
      field.removeEventListener('input', input)
    }
  }, [composerField, hasPicks, chat, view])
  const handleInputChange = useCallback((value: string) => {
    chat.edit(view, value, replacing.current)
    replacing.current = undefined
  }, [chat, view])
  const sendPrivately = privacy?.send
  const ready = !!privacy?.ready
  const send = useCallback((anyway?: boolean) => {
    if (!valid || disabled || filesHold) return
    if (!closed) void chat.send(view, draft, anyway)
    else if (ready) sendPrivately?.()
  }, [valid, disabled, filesHold, chat, view, draft, closed, ready, sendPrivately])
  const handleSend = useCallback(() => send(), [send])

  const removeFiles = (gone: readonly BoxFile[]) => {
    const ids = new Set(gone.map((one) => one.attached.id))
    const keys = new Set([...ids].map(attachmentChipKey))
    let value = composerField()?.value ?? draft
    const spans = findAttachmentChips(value, attachmentChipRegistry())
      .filter((span) => keys.has(span.key))
      .sort((a, b) => b.index - a.index)
    for (const key of keys) unregisterAttachmentChips(key)
    for (const span of spans) {
      let start = span.index
      let end = span.index + span.length
      if (value[end] === ' ' && (start === 0 || /\s/.test(value[start - 1]!))) end += 1
      else if (start > 0 && value[start - 1] === ' ' && (end === value.length || /\s/.test(value[end]!))) start -= 1
      value = value.slice(0, start) + value.slice(end)
      chat.edit(view, value, { start, end })
    }
    files!.set((held ?? []).filter((one) => !ids.has(one.attached.id)).map((one) => one.attached))
  }

  const notices = (
    <div className="group-composer-notices">
      <ComposerNoticeSlot />
      {privacy?.notices}
      {more}
      {added?.bot && <ComposerNotice tone="info" wrap title="A bot does not answer an edited message. To ask it, write a new one." />}
      {added?.person && <ComposerNotice tone="info" wrap title="Nobody is told about an edit. To tell them, write a new message." />}
      {tooMany && (
        <ComposerNotice
          tone="error"
          title={`Mention up to ${mentionLimit ?? GROUP_SEND_MENTIONS} bots (${names.mentions.length} picked).`}
          actions={[{ label: 'Keep as text', disabled, onClick: () => chat.edit(view, draft, { start: 0, end: draft.length }) }]}
        />
      )}
      {closed && !!held?.length && (
        <ComposerNotice tone="info" title="Files can’t be sent privately yet." actions={[{ label: 'Remove files', disabled, onClick: () => removeFiles(held!) }]} />
      )}
      {!closed && problem && <ComposerNotice tone="error" wrap title={problem} actions={[{ label: 'Try again', disabled, onClick: files!.retry }]} />}
      {warnings.map(({ title, about }) => (
        <ComposerNotice
          key={title}
          tone="warning"
          wrap
          title={title}
          actions={[{ label: 'Remove', disabled, onClick: () => removeFiles(about) }]}
        />
      ))}
      {tooLong && <ComposerNotice tone="error" title="Shorten your message to send it." />}
      {valid && notKept && !closed && (
        <ComposerNotice
          tone="warning"
          wrap
          {...NOT_KEPT[notKept]}
          actions={
            notKept === 'unprotected' || notKept === 'unsaved'
              ? held?.length ? [{ label: 'Try again', primary: true, disabled, onClick: () => send() }] : [{ label: 'Send anyway', primary: true, disabled, onClick: () => send(true) }]
              : notKept === 'unavailable'
                ? [{ label: 'Try again', disabled, onClick: () => send() }]
                : []
          }
        />
      )}
      {privacy?.readers}
    </div>
  )

  return (
    <div className="chat-input-area group-input-area" data-private={closed || undefined} ref={composerArea}>
      <BotComposer
        field={composerField}
        disabled={disabled}
        notices={notices}
        input={draft}
        onInputChange={handleInputChange}
        ariaLabel={closed && privacy?.toggle ? 'Ask privately' : label}
        placeholder={closed && privacy?.toggle ? 'Ask privately' : label}
        // Offered only where the Group's client and server both take files: anywhere else they would be lost.
        allowAttachments={!!files?.offered && !closed}
        onFilesRefused={closed ? sayNoPrivateFiles : files?.refuse}
        attachedFiles={attachedFiles}
        onAttachedFilesChange={files?.set}
        attachmentStatus={attachmentStatus}
        // A file makes Send ready by itself: what else is wrong with the message has to hold it here.
        sendBlocked={filesHold ?? (tooMany ? `Mention up to ${mentionLimit ?? GROUP_SEND_MENTIONS} bots` : held?.length && !valid ? 'Shorten your message to send it' : null)}
        messageLimit={16 * 1024}
        quotesInMemory
        reply={reply && onReply && {
          text: `${reply.sender}: ${reply.text}`,
          onCancel: () => onReply(undefined),
          onShow: () => showGroupMessage(composerArea.current, reply.messageId)
        }}
        groupMentions={groupMentions}
        lastPrompt={lastPrompt}
        keyHint={keyHint}
        // A thread goes as its link. A private one is never named to other people.
        pastedThreadRefusal={botThreadReferenceRefusal}
        threadTagRefusal={tagRefusal}
        dropThreadsAsLinks
        onReferenceError={sayRefused}
        leadingActions={
          actions ?? (privacy?.toggle && (
            <button
              type="button"
              className="group-lock"
              aria-pressed={closed}
              title={closed ? 'Private. Press to write to the channel' : 'Ask privately'}
              aria-label="Private"
              aria-disabled={privacy.held}
              disabled={disabled}
              onClick={privacy.toggle}
            >
              {closed ? <Lock size={16} /> : <LockOpen size={16} />}
            </button>
          ))
        }
        isTextValid={tooMany || (closed && !ready) ? never : isValid}
        sendLabel={changing && 'Save'}
        sendIcon={changing && Check}
        onSend={handleSend}
      />
    </div>
  )
}

/** Scrolls to a message of the conversation this box is in, while it is loaded. */
function showGroupMessage(box: HTMLElement | null, messageId: string) {
  showMessageIn(box?.parentElement?.querySelector<HTMLElement>('[role="log"]'), messageId)
}
/** Transcripts that scroll by themselves to a message: that is not the reader asking for older ones. */
const jumping = new WeakSet<HTMLElement>()
export function showMessageIn(log: HTMLElement | null | undefined, messageId: string | undefined) {
  const row = messageId === undefined ? null : log?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`)
  if (log && row) {
    jumping.add(log)
    void jumpToMessage(log, row).finally(() => jumping.delete(log))
  } else showToast({ key: 'groups.quote', message: 'That message isn’t loaded here.' })
}
const tagRefusal = (threadId: string) => botThreadRefusal(threadId)?.row ?? null
const sayNoPrivateFiles = () => void showToast({ key: 'groups.files', tone: 'attention', message: 'Files can’t be sent privately yet.' })
const sayRefused = (message: string) => void showToast({ key: 'groups.reference', tone: 'attention', message })

const never = () => false
const NOTHING_SAID = () => []
const NONE: readonly Outgoing[] = []
/** What a transcript needs of the messages on their way: a channel's outbox, or a private conversation's. */
export type TranscriptOutbox = {
  store: StoreApi<{ channels: ReadonlyMap<string, readonly Outgoing[]>; written: ReadonlyMap<string, GroupSend> }>
  settle(channel: string, head: string, of?: (input: GroupSend) => boolean): void
  retry(channel: string, id: string): void
  remove(channel: string, id: string): Promise<boolean>
}
/** The channels whose last read was refused, so their details are read once and not for every refusal. */
const refused = new Set<string>()
/** A reader this close to the end is reading the latest messages: new ones scroll into view. */
const AT_END_PX = 24

/** Messages before the first one shown, while there are any. `load(true)` is Retry. */
export type EarlierMessages = { state: 'idle' | 'loading' | 'failed'; load(again?: boolean): void }
export function useEarlierMessages(chat: ProfileChat, view: GroupView, list = MAIN_LIST): EarlierMessages | undefined {
  const { earlier } = chat.history
  const state = useStore(earlier.store, () => earlier.state(view, list))
  // Offered once the server answered this view, not for what this computer kept alone.
  useStore(chat.store, (s) => s.read)
  const more = useStore(chat.history.store, () => earlier.more(view, list))
  return useMemo(() => (more ? { state, load: (again?: boolean) => void earlier.load(view, list, again) } : undefined), [earlier, view, list, more, state])
}
function EarlierLine({ earlier: { state, load }, of }: { earlier: EarlierMessages; of: string }) {
  if (state === 'failed')
    return (
      <div className="group-earlier">
        <span role="alert">Couldn’t load earlier {of}.</span>
        <button type="button" className="settings-btn" onClick={() => load(true)}>
          Retry
        </button>
      </div>
    )
  return (
    <div className="group-earlier">
      <button type="button" className="settings-btn" aria-disabled={state === 'loading' || undefined} onClick={() => load()}>
        {state === 'loading' ? `Loading earlier ${of}…` : `Earlier ${of}`}
      </button>
    </div>
  )
}
/**
 * What holds a row in place: its words, as the name above them comes and goes with the message before it. A message of
 * files alone has no words on screen, and its files stand for them.
 */
function wordsOf(row: HTMLElement): HTMLElement {
  const words = row.querySelector<HTMLElement>('.group-message-text')
  return words?.hasChildNodes() ? words : (row.querySelector<HTMLElement>('.group-files') ?? row)
}

const NOBODY = { members: [], bots: [] }
type TranscriptChannel = { groupId: string; channelId: string; name: string; myMemberId: string }

/**
 * A channel's messages. It follows the latest message only while the reader is at the end (or just sent one here);
 * otherwise the message they are reading stays where it is, also when older ones are added or removed above it.
 */
export function GroupTranscript({
  chat,
  chatKey,
  channel,
  history,
  people = NOBODY,
  busy,
  empty,
  onReply,
  onAskPrivately,
  bring,
  about,
  under,
  replies,
  reactions,
  changes,
  answers,
  earlier,
  files,
  lead,
  parent,
  newFrom,
  own,
  onLeave,
  place: logRef,
  label = '#' + channel.name + ' messages'
}: {
  chat: Pick<ProfileChat, 'place' | 'keepPlace'> & { outbox: TranscriptOutbox }
  chatKey: string
  channel: TranscriptChannel
  history: TranscriptHistory | undefined
  /** Who is in the Group, for the words written here before the messages were read. */
  people?: Pick<GroupInfo, 'members' | 'bots'>
  busy?: boolean
  empty?: boolean
  onReply?: (reply: GroupReply, message: GroupDisplayMessage) => void
  onAskPrivately?: (messageId: string) => void
  bring?: BringToChannel
  /** Over the words of a message. */
  about?: UnderMessage
  under?: UnderMessage
  /** Conversations about a message, which branch off right under it. */
  replies?: UnderMessage
  reactions?: RowReactions
  changes?: RowChanges
  answers?: RowAnswers
  /** Asked for as the reader scrolls up near the first message. */
  earlier?: EarlierMessages
  files?: GroupFiles
  /** Before the first message. */
  lead?: ReactNode
  /** The message these are replies to stands first, with `after` between it and them. */
  parent?: { message?: GroupDisplayMessage; after: ReactNode }
  newFrom?: NewFrom
  /** Which of this person's messages on their way stand here, and which wait for these messages to have them. */
  own?: { shows(input: GroupSend): boolean; settles(input: GroupSend): boolean }
  /** The keyboard goes back to the box. */
  onLeave?: () => void
  place?: (log: HTMLElement | null) => void
  label?: string
}) {
  const log = useRef<HTMLDivElement>(null)
  const place = useRef(chat.place())
  const messages = history?.messages
  const floor = history?.floor ?? '0'
  const part = history?.part
  const all = useStore(chat.outbox.store, (s) => s.channels.get(chatKey) ?? NONE)
  const outgoing = useMemo(() => (own ? all.filter((m) => own.shows(m.input)) : all), [all, own])
  const { members, bots } = history ?? people
  const written = useStore(chat.outbox.store, (s) => s.written)
  const questions = useMemo(() => groupQuestionsOf(messages ?? []), [messages])
  // A settled question says so itself; only one out of sight leaves its line.
  const top = parent?.message
  const visible = useMemo(
    (): TimelineRow<GroupDisplayMessage>[] =>
      groupTimeline<GroupDisplayMessage>([...(top ? [top] : []), ...(messages ?? [])], outgoing, written, channel.myMemberId).filter(
        ({ message }: TimelineRow<GroupDisplayMessage>) =>
          message === top ||
          // One that was removed leaves its place where others replied, and where its writer can write it again or
          // others still see it.
          (message.removed
            ? !!message.replies?.count || !!changes?.writeAgain(message.messageId) || (message.waits && message.memberId === channel.myMemberId)
            : !isTransferControlMessage(message.text) && !questions.told.has(message.messageId))
      ),
    [top, messages, outgoing, written, channel.myMemberId, questions, changes]
  )
  // Placed as in a bot chat, once it is known which rows show. A person and a bot are never one sender. The message
  // replied to stands alone, and so does a reply among the channel's own messages.
  const inReplies = !!parent
  // In the channel itself a chosen answer or replies under a message end its run too: what comes next says who wrote
  // it, or it would read as part of them.
  const inChannel = !inReplies && !!answers
  const branches = useMemo(() => visible.map(({ message }) => replies?.(message)), [visible, replies])
  const places = useMemo(() => {
    let run = 0
    return placeMessages(
      visible.map(({ message }, index) => {
        const author = `${run}/${groupSenderKey(message)}${(inReplies ? message === top : message.parentId) || message.removed ? message.messageId : ''}`
        if (inChannel && (branches[index] || (message.answer && message.answer.state !== 'none'))) run++
        return { author, at: sentAt(message) }
      })
    )
  }, [visible, branches, inChannel, inReplies, top])
  const newest = visible.at(-1)
  // A reply that stands in the channel too was written in another box.
  const sending = newest?.outgoing?.state === 'queued' && (inReplies || !newest.message.parentId) ? newest.key : undefined
  const followed = useRef(sending)
  const latest = useRef<string>(undefined)
  const lastTop = useRef(0)
  /** Its width and height when it was last put in place. */
  const room = useRef<string>(undefined)
  /** The new messages it was scrolled to. */
  const opened = useRef<string>(undefined)
  /** The reader was somewhere in it already: they are not taken to the new messages. */
  const returned = useRef(!!place.current)
  const head = history?.head
  // Once the server's copies are on screen the ones written here are done.
  useEffect(() => {
    if (head !== undefined) chat.outbox.settle(chatKey, head, own?.settles)
  }, [chat, chatKey, head, all, own])
  const keepPlace = (at: ReadingPlace | undefined) =>
    chat.keepPlace((place.current = at && { ...at, sequence: visible.find((row) => row.key === at.messageId)?.message.sequence }))
  /** At the end for who reads the latest messages; otherwise the message being read goes back to where it was. */
  const settle = (view: HTMLElement) => {
    const reading = place.current
    if (!reading) view.scrollTop = view.scrollHeight
    else {
      const row = view.querySelector<HTMLElement>(`[data-row="${CSS.escape(reading.messageId)}"]`)
      if (row) view.scrollTop += wordsOf(row).getBoundingClientRect().top - view.getBoundingClientRect().top - reading.offset
    }
    lastTop.current = view.scrollTop
    room.current = roomOf(view)
  }
  /** The rows before, for the one that takes the place of a removed one. */
  const rows = useRef<readonly string[]>([])
  useLayoutEffect(() => {
    const view = log.current
    // Nothing of it is here while it is read again after the connection was lost.
    if (!view || (!messages && place.current)) return
    const reading = place.current
    const keys = visible.map((row) => row.key)
    // It is still there, but not in the part that is here while more of it is read: it comes back.
    const n = BigInt(reading?.sequence ?? 0)
    const away = n > BigInt(floor) && !!part && (n < BigInt(part.from) || n > BigInt(part.to))
    const gone = reading && !away && !keys.includes(reading.messageId) ? rows.current.indexOf(reading.messageId) : -1
    if (reading && gone >= 0) {
      const next = rows.current.slice(gone).find((key) => keys.includes(key))
      keepPlace(next === undefined ? undefined : { ...reading, messageId: next })
    }
    rows.current = keys
    // A message sent from this window is followed to the end once. One's own from another device is like any other.
    if (sending && sending !== followed.current) keepPlace(undefined)
    followed.current = sending
    if (newFrom && returned.current) {
      returned.current = false
      opened.current = newFrom.at
    }
    // Opened with more new messages than fit: it begins where they do.
    const first = newFrom && opened.current !== newFrom.at ? view.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(newFrom.at)}"]`) : null
    if (first) {
      opened.current = newFrom!.at
      const line = first.previousElementSibling!.getBoundingClientRect().top
      if (view.scrollHeight - view.scrollTop - (line - view.getBoundingClientRect().top) > view.clientHeight)
        keepPlace({ messageId: first.dataset.row!, offset: wordsOf(first).getBoundingClientRect().top - line + NEW_LINE_PX })
    }
    settle(view)
    keepTabStop(view)
    // What comes in while this is open slides in. What it opened with is simply there.
    const since = busy ? -1 : visible.findIndex((row) => row.key === latest.current)
    latest.current = busy ? undefined : visible.at(-1)?.key
    if (since < 0 || motionOff()) return
    for (const { key } of visible.slice(since + 1))
      view.querySelector(`[data-row="${CSS.escape(key)}"]`)?.animate?.(ARRIVE, { duration: scaleMotionMs(ARRIVE_MS), easing: 'ease-out' })
  }, [visible, messages, floor, part, sending, chat, earlier?.state, busy, newFrom])
  const onScroll = () => {
    const view = log.current!
    if (!messages && place.current) return
    // It got another width or height, and the browser moved it: the reader did not.
    if (room.current !== roomOf(view)) return settle(view)
    const top = view.getBoundingClientRect().top
    const before = place.current
    const was = before && view.querySelector<HTMLElement>(`[data-row="${CSS.escape(before.messageId)}"]`)
    // Something above it changed its size and the browser kept it where it was: the reader did not scroll.
    const still = !!was && Math.abs(wordsOf(was).getBoundingClientRect().top - top - before.offset) < 1
    const row =
      view.scrollHeight - view.scrollTop - view.clientHeight <= AT_END_PX
        ? undefined
        : [...view.querySelectorAll<HTMLElement>('[data-row]')].find((r) => r.getBoundingClientRect().bottom > top)
    keepPlace(row && { messageId: row.dataset.row!, offset: wordsOf(row).getBoundingClientRect().top - top })
    // Up, and within a screen of the first message. A page that comes in moves the view down, so it asks for no other.
    const up = !still && view.scrollTop < lastTop.current
    lastTop.current = view.scrollTop
    if (up && view.scrollTop < view.clientHeight && !jumping.has(view)) earlier?.load()
  }
  // A picture took its room. A jump to a message is left to end where it goes.
  const onSize = () => {
    if (log.current && !jumping.has(log.current)) settle(log.current)
  }
  // So do reactions, and what goes under a message: at the end they would be out of sight.
  useLayoutEffect(onSize, [reactions, changes, answers, replies, under, about])
  // And with less room beside them the words take more lines.
  const sized = useRef(onSize)
  sized.current = onSize
  useEffect(() => {
    if (!log.current || typeof ResizeObserver === 'undefined') return
    const sizes = new ResizeObserver(() => sized.current())
    sizes.observe(log.current)
    return () => sizes.disconnect()
  }, [])
  /** The pictures here that are read, for stepping through them. */
  const pictures = () =>
    visible.flatMap(({ message }) =>
      (message.files ?? []).filter(isGroupPicture).flatMap((file) => {
        const of = { groupId: channel.groupId, channelId: channel.channelId, messageId: message.messageId, file }
        const url = files?.shown(of)
        return url ? [{ id: [of.groupId, of.channelId, of.messageId, file.index].join('/'), url, filename: file.name }] : []
      })
    )
  // Retention removed messages before the first one shown here.
  const removed = floor !== '0'
  const hold = useCallback((node: HTMLDivElement | null) => {
    log.current = node
    logRef?.(node)
  }, [logRef])
  const between = (
    <>
      {parent?.after}
      {earlier && <EarlierLine earlier={earlier} of={inReplies ? 'replies' : 'messages'} />}
    </>
  )
  return (
    <div
      ref={hold}
      className="chat-transcript group-transcript"
      role="log"
      aria-label={label}
      aria-busy={busy || undefined}
      onScroll={onScroll}
      // At the top already, or with too few messages to scroll, no scroll says so.
      onWheel={earlier && ((event) => {
        if (event.deltaY >= 0 || event.currentTarget.scrollTop > 0) return
        // A busy window hears of the wheel after it scrolled and before the scroll: the reader is at the top now.
        onScroll()
        earlier.load()
      })}
      onFocus={(event) => keepTabStop(event.currentTarget, event.target.closest<HTMLElement>('.group-row'))}
      onKeyDown={onLeave && ((event) => onRowKeys(event, onLeave))}
      data-quote-source
      {...replyOnRow}
    >
      {lead}
      {!top && between}
      {removed && !earlier && <p className="chat-start-hint">Older messages were removed.</p>}
      {empty && !visible.length && !removed && <p className="chat-start-hint">No messages yet.</p>}
      <ImageGalleryProvider images={pictures}>
      {visible.map(({ key: rowKey, message, outgoing: unconfirmed, files: drafts }, index) => {
          const place = places[index]!
          return (
            <Fragment key={rowKey}>
              {/* Among replies it is today until a line says otherwise. */}
              {place.day && !(inReplies && !index && place.day === TODAY) && <DayLine day={place.day} />}
              {message.messageId === newFrom?.at && <NewLine count={newFrom.count} />}
              {message.removed ? (
                <RemovedRow rowKey={rowKey} message={message} me={channel.myMemberId} onWriteAgain={changes?.writeAgain(message.messageId)} branches={branches[index]} />
              ) : <GroupMessageRow
                rowKey={rowKey}
                outgoing={unconfirmed}
                chat={chat}
                chatKey={chatKey}
                groupId={channel.groupId}
                channelId={channel.channelId}
                group={{ groupId: channel.groupId, myMemberId: channel.myMemberId, members, bots }}
                message={message}
                starts={place.starts}
                canReply={!!onReply}
                questions={questions}
                onReply={onReply ?? ignoreReply}
                onAskPrivately={onAskPrivately}
                bring={bring}
                about={about?.(message)}
                under={under?.(message)}
                branches={branches[index]}
                reactions={reactions}
                changes={changes}
                answers={answers}
                outdated={!!message.question?.changed && (place.starts || visible[index - 1]!.message.question?.messageId !== message.question.messageId)}
                drafts={drafts}
                files={files}
                onSize={onSize}
                onShowQuote={(quote) => showMessageIn(log.current, quotedMessage(quote, visible.slice(0, index).map((r) => r.message), { members, bots })?.messageId)}
              />}
              {message === top && between}
            </Fragment>
          )
        })}
      </ImageGalleryProvider>
    </div>
  )
}
const ignoreReply = () => {}
const roomOf = (view: HTMLElement) => `${view.clientWidth}x${view.clientHeight}`
const TODAY = botDayLabel(new Date().toISOString())
/** Room over the line of the first new message, when a list opens there. */
const NEW_LINE_PX = 8

/** Why the open channel could not be read again, above the messages it keeps showing. */
export function ChannelErrorBar({
  error,
  retrying,
  onRetry
}: {
  error: { message: string; retryable: boolean; retryAfterMs?: number }
  retrying: boolean
  onRetry: () => void
}) {
  return (
    <div className="group-history-actions" role={retrying ? 'status' : 'alert'}>
      <span>{error.message}</span>
      {retrying && (
        <span>
          {error.retryAfterMs ? `Retrying in ${Math.max(1, Math.ceil(error.retryAfterMs / 1000))}s…` : 'Retrying…'}
        </span>
      )}
      {error.retryable && (
        <button className="settings-btn" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  )
}

const noField = () => null
/**
 * The messages of a listed channel while its details are read: those this computer kept, then the newest ones. Nothing
 * can be sent or changed until all of it was answered; `fallback` shows while there is no message yet.
 */
export function GroupChannelPreview({
  chat,
  group,
  channel,
  notice,
  fallback
}: {
  chat: ProfileChat
  group: GroupSummary
  channel: GroupSummary['channels'][number]
  notice?: ReactNode
  fallback: ReactNode
}) {
  const id = chat.channelKey(group, channel.channelId)
  const shown = useStore(chat.history.store, (s) => s.channels.get(id))
  const history = useMemo(() => shown && transcriptOf(shown), [shown])
  const opened = useStore(chat.history.store, (s) => s.opened)
  const newFrom = useNewLine(history?.messages, { me: group.myMemberId, unread: opened?.unread ?? 0, ready: !!opened?.read, seen: false })
  const answers = useMemo(() => shownAnswers(shown?.copy.messages), [shown])
  const draft = useStore(chat.store, (s) => draftText(s.drafts.get(id) ?? ''))
  useEffect(() => {
    void chat.history.restore(group, channel.channelId)
    // Each open of a channel asks once; a refreshed list row is the same channel.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat, id])
  if (!history) return fallback
  return (
    <>
      {notice}
      <GroupTranscript
        chat={chat}
        chatKey={id}
        channel={{ groupId: group.groupId, channelId: channel.channelId, name: channel.name, myMemberId: group.myMemberId }}
        history={history}
        newFrom={newFrom}
        answers={answers}
        busy
      />
      <div className="chat-input-area group-input-area">
        <BotComposer
          field={noField}
          input={draft}
          onInputChange={ignoreReply}
          placeholder={'Message #' + channel.name}
          disabled
          allowAttachments={false}
          onSend={ignoreReply}
        />
      </div>
    </>
  )
}

/** `covered`: the panel beside it lies over it. `hidden`: and is somebody's details, so nothing of it is read meanwhile. */
export function GroupConversation({
  chat,
  view,
  covered = false,
  hidden = false
}: {
  chat: ProfileChat
  view: GroupView
  covered?: boolean
  hidden?: boolean
}) {
  const { channel, group } = view
  const id = chat.key(view)
  const canPost = !channel.adminsOnly || group.role !== 'member'
  const live = useStore(chat.store, (s) => s.live)
  const behind = useGroupsStore((s) => s.behind.get(group.groupId))
  const shown = useShownChannel(chat, view)
  const { members, bots } = group
  const history = useMemo(() => shown && transcriptOf({ ...shown, members, bots }), [shown, members, bots])
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(history ? 'ready' : 'loading')
  const [errorMessage, setErrorMessage] = useState('Could not load messages.')
  const composerArea = useRef<HTMLDivElement>(null)
  /** The channel refuses to be read although the Group answered: nothing is written to it either. */
  const [closed, setClosed] = useState(false)
  const retry = useRef(() => {})
  const under = useRef(hidden)
  under.current = hidden
  const shows = useRef(() => {})
  useEffect(() => {
    if (!hidden) shows.current()
  }, [hidden])

  useEffect(() => {
    let live = true
    let reading = false
    let again = false
    // A read failed: it is done once more when something says that it may work now, and the chat asks for it after a
    // while when that can help. A refusal waits for the list or the live connection, as another request that worked
    // says nothing about it.
    let owed: 'words' | 'openings' | undefined
    // Reading marks as read: while nobody can see the channel it waits until it shows again, whatever asked for it.
    let held = false
    let refusedShown = false
    const read = () => {
      if (reading) {
        again = true
        return
      }
      held = pageHidden() || under.current
      if (held) return
      owed = undefined
      reading = true
      const asked = useGroupsStore.getState()
      void chat.history.open(view).then(
        () => {
          refused.delete(id)
          refusedShown = false
          chat.outbox.admit(view.group.groupId)
          chat.outbox.admit(id)
          if (!live) return
          setClosed(false)
          setStatus('ready')
        },
        (error) => {
          if (!live || useGroupsStore.getState().view !== view) return
          if (error?.code === 'withdrawn' && !refusedShown) {
            // The window was hidden before this went out. It may show again already: then once more, now.
            refusedShown = again = !pageHidden()
            held = !again
            return
          }
          if (error?.code === 'access_denied' && !refused.has(id)) {
            // Lost, or refused for a moment: the Group's own details say which. Refused again although they were read,
            // it is tried again below like any other failure.
            refused.add(id)
            chat.history.forget(view)
            void useGroupsStore.getState().refresh()
            return
          }
          if (error?.code === 'access_denied') {
            chat.outbox.refuse(id)
            setClosed(true)
          }
          if (!TRANSIENT_OPEN_ERRORS.has(error?.code)) chat.history.forget(view)
          setErrorMessage(openErrorMessage(error?.code))
          setStatus('error')
          owed = error?.code === 'access_denied' ? 'openings' : 'words'
          // It was said while this read was on its way, too late for it.
          again ||= saidSince(asked)
        }
      ).finally(() => {
        reading = false
        if (!live || !again) return
        again = false
        read()
      })
    }
    const saidSince = (before: ReturnType<typeof useGroupsStore.getState>, now = useGroupsStore.getState()) =>
      !!owed && (now[owed] !== before[owed] || now.openings !== before.openings)
    const visible = () => {
      if (document.visibilityState === 'hidden') return
      // Without live updates, coming back to it is what brings new messages.
      if (held || owed || !chat.history.live(id)) read()
    }
    read()
    shows.current = visible
    document.addEventListener('visibilitychange', visible)
    const stop = chat.store.subscribe((now, before) => {
      // A refused channel is read again only after its wait: MMS drops what it kept on a refusal, and says so here.
      if (now.revision !== before.revision && !refused.has(id)) read()
    })
    const stopWords = useGroupsStore.subscribe((now, before) => {
      if (saidSince(before, now)) read()
    })
    retry.current = () => {
      chat.history.hurry()
      read()
    }
    return () => {
      live = false
      stopWords()
      document.removeEventListener('visibilitychange', visible)
      stop()
    }
  }, [chat, view, id])
  const reactions = useGroupReactions(chat, view)
  const earlier = useEarlierMessages(chat, view)
  const boxFiles = useComposerFiles(chat, view)
  const [log, setLog] = useState<HTMLElement | null>(null)
  const seen = useSeen(log) && !covered
  useEffect(() => (seen ? chat.history.show(view) : undefined), [chat, view, seen])
  const counts = useGroupsStore((s) => s.groups.find((g) => g.groupId === group.groupId)?.channels.find((c) => c.channelId === channel.channelId))
  // Its messages can be here before its details, and count as read since.
  const [{ unread, read }] = useState(() => chat.history.store.getState().opened ?? { unread: counts?.unread ?? 0, read: false })
  const answered = useStore(chat.store, (s) => s.read === view)
  const newFrom = useNewLine(history?.messages, { me: group.myMemberId, unread, ready: answered || read, seen, maxRead: shown?.copy.lists.get(MAIN_LIST)?.maxRead })
  const ask = useAskPrivately(chat, view)
  const own = useUnderMessages(view, undefined, history?.messages, ask, chat)
  const replies = useReplyBranches(chat, view, shown?.copy, own.replies)
  const changes = useMessageChanges(chat, view, shown?.copy)
  const answers = useAnswers(chat, view, shown?.copy)
  useAnswersLeft(chat, view)
  const privacy = useNewPrivate(chat, view)
  useKeptDrafts(chat, view)
  const askPrivately = useMemo(() => ask && ((messageId: string) => ask(messageId, { memberIds: [], botIds: [] })), [ask])
  const focusBox = useCallback(() => composerArea.current?.querySelector('textarea')?.focus(), [])
  const lastPrompt = () => void changes.editLast(chat.outbox.store.getState().channels.get(id)?.filter((m) => replies.own.shows(m.input)))
  return (
    <>
      <NewReplies log={log} to={replies.waiting} messages={shown?.copy.messages} unread={counts?.unreadReplies ?? 0} onOpen={replies.show} />
      <GroupTranscript
        place={setLog}
        chat={chat}
        chatKey={id}
        channel={{ groupId: group.groupId, channelId: channel.channelId, name: channel.name, myMemberId: group.myMemberId }}
        history={history}
        people={group}
        empty={status === 'ready' && !!history}
        own={replies.own}
        newFrom={newFrom}
        onReply={canPost ? replies.onReply : undefined}
        onAskPrivately={askPrivately}
        about={replies.about}
        under={own.under}
        replies={replies.under}
        reactions={reactions}
        changes={changes.rows}
        answers={answers}
        earlier={earlier}
        files={chat.files}
        onLeave={focusBox}
      />
      {own.rest}
      {(status !== 'ready' || live === 'reconnecting' || live === 'full') && (
        <div className="group-history-actions">
          {status === 'error' && <span role="alert">{errorMessage}</span>}
          {status === 'error' && (
            <button className="settings-btn" onClick={() => retry.current()}>
              Retry
            </button>
          )}
          {status === 'loading' && <span role="status">Loading messages…</span>}
          {live === 'reconnecting' && status === 'ready' && <span role="status">{behind ? BEHIND[behind] : 'Reconnecting…'}</span>}
          {live === 'full' && status === 'ready' && (
            <span role="status">Too many Groups open for live updates. New messages show when you come back to this window.</span>
          )}
        </div>
      )}
      {!canPost ? (
        <p className="chat-composer-error">Only admins can post in this channel.</p>
      ) : (
        <GroupChatComposer
          chat={chat}
          view={view}
          composerArea={composerArea}
          disabled={closed}
          privacy={privacy}
          everyone
          said={() => history?.messages ?? []}
          lastPrompt={lastPrompt}
          notices={changes.notices}
          files={boxFiles}
        />
      )}
    </>
  )
}
