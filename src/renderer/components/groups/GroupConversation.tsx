import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { useStore, type StoreApi } from 'zustand'
import type { BotWatcherCard } from '../../../shared/bots/personal/cards'
import type { BotChip } from '../../../shared/bots/personal/chat'
import { BOT_COLOUR_HEX, normalizeBotLook } from '../../../shared/bots/personal/look'
import { readGroupQuestion } from '../../../shared/groupQuestions'
import { GROUP_SEND_MENTIONS, groupMentionLimit, groupMentionsFit, groupMessageTooLong, type GroupInfo, type GroupPage, type GroupSend, type GroupSummary } from '../../../shared/groups'
import { ArrowUpRight, Lock, LockOpen } from '../../lib/icons'
import { replyOpening, sentMessageWords } from '../../lib/composerReply'
import { botThreadReferenceRefusal, botThreadRefusal } from '../../lib/threadReference'
import { parseThreadLink } from '../../../shared/threadLink'
import { CopyButton } from '../../chat/components/agent-elements/copy-button'
import { ReadAloudButton } from '../../readAloud/ReadAloudButton'
import { groupTimeline, type Outgoing } from '../../stores/groupOutbox'
import { pageHidden, type NotKept, type ProfileChat, type ShownHistory } from '../../stores/profileGroups'
import { GROUPS_BUSY, useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { BubbleTime, clampBotTools, DayLine, ReplyButton, SendingIcon, useReclampOpenTools, WorkedToggle } from '../bots/BotBubbleParts'
import { BotComposer } from '../bots/BotComposer'
import { BotSteps } from '../bots/BotSteps'
import { useBubbleTime } from '../bots/bubbleTime'
import { jumpToMessage } from '../bots/botMessageJump'
import { replyOnDoubleClick } from '../bots/replyGesture'
import { BotFace } from '../bots/face/BotFace'
import { placeMessages } from '../bots/messageGroups'
import { ChatAvatar } from '../chats/ChatsSidebar'
import { ComposerNotice, ComposerNoticeSlot } from '../ComposerNotice'
import type { ComposerKeyHint } from '../PastedKeyHint'
import { WithSentQuotes } from '../QuotePill'
import { ThreadChip } from '../ThreadChip'
import { showToast } from '../ui/Toast'
import { canSendText, draftMentions, draftReply, draftText, mentionChoices, selectedIds, sentText, type GroupEdit, type GroupReply } from './groupMentions'
import { parseWireBotLook } from './groupBotLooks'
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
import { GroupQuestionCard, groupQuestionsOf, type GroupQuestions } from './GroupQuestionCard'
import '../../styles/bots.css'
import '../../styles/botTag.css'

/** Optional bot run details attached to a Group bot message when supplied. */
export type GroupBotRunMeta = {
  workedMs?: number
  chips?: readonly BotChip[]
  commands?: readonly BotWatcherCard[]
}

/** Renderer view of a Group message; wire fields beyond `GroupPage` remain optional until Spaces emits them. */
export type GroupDisplayMessage = GroupPage['messages'][number] & {
  at?: string
  botRun?: GroupBotRunMeta
}

/** Takes a private message towards the channel. It is asked about first: more people would read it. */
export type BringToChannel = { label: string; ask(sender: string, text: string): void }

/** What a surface may draw under a message, such as a count of its replies. It says nothing about the message itself. */
export type UnderMessage = (message: GroupDisplayMessage) => ReactNode

function groupSenderKey(message: GroupDisplayMessage): string {
  return message.botId ? `bot:${message.botId}` : `member:${message.memberId}`
}

/** When it was sent, if it carries a time that can be read. */
function sentAt({ at }: GroupDisplayMessage): string | undefined {
  return at && !Number.isNaN(Date.parse(at)) ? at : undefined
}

export function formatReplyQuote(sender: string, text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  return lines.map((line, index) => (index === 0 ? `> ${sender}: ${line}` : `> ${line}`)).join('\n') + '\n\n'
}

/** What a message says in words: a bot's question without its codes, and nothing of what the message quotes itself. */
function ownWords({ botId, text, files, fallback }: GroupDisplayMessage, drafts: readonly GroupDraftFile[] = []): string {
  const asked = botId ? readGroupQuestion(text) : undefined
  if (asked) return asked.lead || asked.question.question
  return (fallback || !text.trim() ? '' : sentMessageWords(text)) || (files ?? drafts).map((file) => file.name).join(', ')
}

function senderName({ botId, memberId }: Pick<GroupDisplayMessage, 'botId' | 'memberId'>, group: Pick<GroupInfo, 'members' | 'bots'>): string {
  return botId
    ? (group.bots.find((b) => b.botId === botId)?.name ?? 'Former bot')
    : (group.members.find((m) => m.memberId === memberId)?.name ?? 'Former member')
}

const flat = (text: string) => text.replace(/\s+/g, ' ').trim()

/** The message a quote's words came from: the nearest of `earlier`, by the sender a reply names when one fits. */
export function quotedMessage(quote: string, earlier: readonly GroupDisplayMessage[], group: Pick<GroupInfo, 'members' | 'bots'>): GroupDisplayMessage | undefined {
  const words = flat(quote).replace(/…$/, '')
  if (!words) return undefined
  const newestFirst = [...earlier].reverse()
  // Someone may have another name by now: then the words alone say which.
  const unnamed = words.slice(words.indexOf(': ') + 2)
  return (
    newestFirst.find((m) => `${senderName(m, group)}: ${flat(ownWords(m))}`.startsWith(words)) ??
    newestFirst.find((m) => flat(ownWords(m)).includes(words)) ??
    (words.includes(': ') && unnamed ? newestFirst.find((m) => flat(ownWords(m)).startsWith(unnamed)) : undefined)
  )
}

/** The person's last message here, on its way or sent, which Up in an empty box brings back. */
export function lastOwnWords(messages: readonly GroupDisplayMessage[] | undefined, outgoing: readonly Outgoing[] | undefined, me: string): string | undefined {
  const text = outgoing?.at(-1)?.input.text ?? [...(messages ?? [])].reverse().find((m) => !m.botId && m.memberId === me && !isTransferControlMessage(m.text))?.text
  return text && sentMessageWords(text)
}

function MentionChips({
  mentions,
  group
}: {
  mentions: readonly string[]
  group: Pick<GroupInfo, 'members' | 'bots'>
}) {
  if (!mentions.length) return null
  return (
    <span className="chat-network-mentions">
      {mentions.map((id) => {
        const bot = group.bots.find((b) => b.botId === id)
        if (bot) {
          const look = parseWireBotLook(bot.look)
          if (look) {
            return (
              <span
                key={id}
                className="bot-tag is-group"
                style={{ '--tag-colour': BOT_COLOUR_HEX[normalizeBotLook(look).colour] } as CSSProperties}
              >
                <span className="bot-tag-face" aria-hidden>
                  <BotFace look={look} state="idle" size={16} view="head" still />
                </span>
                <span className="bot-tag-name">{bot.name}</span>
              </span>
            )
          }
          return (
            <span key={id} className="bot-tag is-gone">
              {bot.name}
            </span>
          )
        }
        const member = group.members.find((m) => m.memberId === id)
        return (
          <span key={id} className="bot-tag is-gone">
            {member?.name ?? id}
          </span>
        )
      })}
    </span>
  )
}

/** Under a message that could not be delivered. Until then only the clock in its bubble says it is on its way. */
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

function GroupMessageRow({
  groupId,
  channelId,
  group,
  message,
  mentions,
  starts,
  ends,
  at,
  canReply,
  questions,
  onReply,
  onAskPrivately,
  bring,
  rowKey,
  outgoing,
  chat,
  chatKey,
  under,
  branches,
  reactions,
  drafts,
  files,
  onSize,
  onShowQuote
}: {
  groupId: string
  channelId: string
  group: Pick<GroupInfo, 'myMemberId' | 'members' | 'bots'>
  message: GroupDisplayMessage
  mentions?: readonly string[]
  starts: boolean
  ends: boolean
  /** The time it shows, if any: the last of a run in one minute shows it (messageGroups.ts). */
  at?: string
  canReply: boolean
  questions: GroupQuestions
  onReply: (reply: GroupReply) => void
  onAskPrivately?: (messageId: string) => void
  bring?: BringToChannel
  rowKey: string
  outgoing?: Outgoing
  chat: { outbox: TranscriptOutbox }
  chatKey: string
  under?: ReactNode
  /** The conversations that branch off here, from the bubble's own edge. */
  branches?: ReactNode
  /** Absent where nobody can react: in a private conversation, or without a client and server that keep reactions. */
  reactions?: RowReactions
  /** The files of a message this window wrote, until it is read back. */
  drafts?: readonly GroupDraftFile[]
  files?: GroupFiles
  onSize: () => void
  onShowQuote: (quote: string) => void
}) {
  const [stepsOpen, setStepsOpen] = useState(false)
  const bubble = useRef<HTMLDivElement>(null)
  const tools = useRef<HTMLSpanElement>(null)
  useBubbleTime(bubble, tools)
  const isBot = Boolean(message.botId)
  const asked = isBot ? readGroupQuestion(message.text) : undefined
  // The line that stands in for files is for an app that shows none.
  const text = message.fallback ? '' : message.text
  const attached = files && (message.files || drafts) && (
    <GroupMessageFiles files={message.files} drafts={drafts} source={files} at={{ groupId, channelId, messageId: message.messageId }} onSize={onSize} />
  )
  const isOwn = !isBot && message.memberId === group.myMemberId
  const senderBot = message.botId ? group.bots.find((b) => b.botId === message.botId) : undefined
  const sender = senderName(message, group)
  const senderLook = isBot ? parseWireBotLook(senderBot?.look) : undefined
  // Bot run details only ever show for bot messages that carry them; person messages never show them.
  const runMeta = isBot ? message.botRun : undefined
  const reply = () => onReply({ messageId: message.messageId, sender, text: replyOpening(ownWords(message, drafts)) })
  const hasSteps = Boolean(runMeta && ((runMeta.chips?.length ?? 0) > 0 || (runMeta.commands?.length ?? 0) > 0))
  const clampTools = () => {
    if (tools.current) clampBotTools(tools.current)
  }

  const askPrivately = onAskPrivately && !outgoing && (
    <button type="button" className="bot-reply-button" title="Ask privately" aria-label="Ask privately" onClick={() => onAskPrivately(message.messageId)}>
      <Lock size={14} />
    </button>
  )
  const bringIt = bring && !outgoing && (
    <button type="button" className="bot-reply-button" title={bring.label} aria-label={bring.label} onClick={() => bring.ask(sender, text)}>
      <ArrowUpRight size={14} />
    </button>
  )

  // Until this message's reactions were read it is not known whether its server keeps any.
  const reacted = outgoing ? undefined : reactions?.of(message.messageId)
  const mine = reacted?.find((r) => r.memberIds.includes(group.myMemberId))?.emoji
  const react = (emoji: string | null) => reactions?.react(message.messageId, emoji)
  // After a pick the bar goes, and stays gone while the pointer stays on the message; the focus goes to the bubble.
  const [quiet, setQuiet] = useState(false)
  const reactionBar = reacted && (
    <BotReactionBar
      current={mine}
      onReact={react}
      onPicked={() => {
        setQuiet(true)
        bubble.current?.focus({ preventScroll: true })
      }}
      onFocus={() => setQuiet(false)}
    />
  )
  const badges = !!reacted?.length && (
    <GroupReactionBadges reactions={reacted} mine={mine} nameOf={(memberId) => senderName({ memberId }, group)} onReact={react} />
  )
  const unquiet = quiet ? () => setQuiet(false) : undefined

  if (isOwn) {
    const sending = outgoing?.state === 'queued'
    return (
      <article
        className={`chat-participant-message from-person bot-you${starts ? ' is-group-start' : ''}${quiet ? ' is-react-quiet' : ''}`}
        data-message-id={message.messageId}
        data-row={rowKey}
        onMouseLeave={unquiet}
      >
        <div className="bot-you-line">
          <span className="bot-you-actions">
            {reactionBar}
            {text && <CopyButton text={text} />}
            {/* It has no ID to reply to before the server has it. The button keeps its room, so nothing moves then. */}
            {canReply && <ReplyButton onReply={reply} disabled={!!outgoing} />}
            {askPrivately}
            {bringIt}
          </span>
          <div className="bot-you-content">
            <div ref={bubble} tabIndex={reactionBar ? -1 : undefined} data-mousse="user-message" className="bot-you-bubble">
              {attached}
              <div className="group-message-text" dir="auto">
                <WithSentQuotes text={text} render={withThreadChips} onShowQuote={onShowQuote} />
              </div>
              {!!mentions?.length && <MentionChips mentions={mentions} group={group} />}
              {at ? <BubbleTime at={at} pending={sending} /> : sending && <SendingIcon />}
            </div>
            {badges}
            {branches && <div className="group-branches-off">{branches}</div>}
          </div>
        </div>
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
      </article>
    )
  }

  const fromStyle = senderLook
    ? ({ '--from-colour': BOT_COLOUR_HEX[normalizeBotLook(senderLook).colour] } as CSSProperties)
    : undefined

  return (
    <article
      className={`chat-participant-message from-agent bot-message${senderLook ? ' is-from-bot' : ''}${starts ? ' is-group-start' : ''}${quiet ? ' is-react-quiet' : ''}`}
      data-message-id={message.messageId}
      data-row={rowKey}
      style={fromStyle}
      onMouseEnter={clampTools}
      onFocus={clampTools}
      onMouseLeave={unquiet}
    >
      <div className="bot-from-row">
        {ends ? (
          senderLook ? (
            <BotFace look={senderLook} state="idle" size={28} view="head" still className="bot-from-face" />
          ) : (
            <span className="bot-from-face" aria-hidden="true">
              <ChatAvatar name={sender} />
            </span>
          )
        ) : (
          <span className="group-avatar-spacer" aria-hidden="true" />
        )}
        <div className="bot-message-line">
          <div ref={bubble} tabIndex={-1} data-mousse="assistant-message" className="bot-bubble">
            {starts && (
              <span className={`bot-from-name${senderLook ? '' : ' group-person-name'}`}>
                <strong>{sender}</strong>
              </span>
            )}
            {attached}
            {message.mark?.earlierTo && <p className="group-mark">Earlier today, to “{message.mark.earlierTo}”</p>}
            <div className="group-message-text" dir="auto" data-read-aloud-key={`group:${groupId}:${channelId}:${message.messageId}`}>
              {asked ? asked.lead : isBot ? text : <WithSentQuotes text={text} render={plainWords} onShowQuote={onShowQuote} />}
            </div>
            {asked && (
              <GroupQuestionCard
                question={asked.question}
                botName={sender}
                settlement={questions.settled.get(message.messageId)}
              />
            )}
            {!!mentions?.length && <MentionChips mentions={mentions} group={group} />}
            {stepsOpen && hasSteps && (
              <BotSteps botId={message.botId!} chips={runMeta?.chips ?? []} commands={runMeta?.commands} />
            )}
            {(hasSteps || at) && (
              <div className="bot-bubble-foot">
                {hasSteps && (
                  <WorkedToggle ms={runMeta?.workedMs} open={stepsOpen} onToggle={() => setStepsOpen((open) => !open)} />
                )}
                {at && <BubbleTime at={at} />}
              </div>
            )}
          </div>
          <span ref={tools} className="bot-message-tools">
            {reactionBar}
            <span className="bot-message-actions">
              {text && (
                <ReadAloudButton
                  speechKey={`group:${groupId}:${channelId}:${message.messageId}`}
                  markdown={text}
                />
              )}
              {text && <CopyButton text={text} />}
              {canReply && <ReplyButton onReply={reply} />}
              {askPrivately}
              {bringIt}
            </span>
          </span>
        </div>
      </div>
      {badges}
      {branches && <div className="group-branches-off">{branches}</div>}
      {under}
    </article>
  )
}

const plainWords = (words: string) => words
const THREAD_LINKS = /(mousse:\/\/thread\/[\w-]+(?::[\w-]+)?\/?)/i
/** The person's own words, each thread they tagged as its chip. A link from someone else is of a thread not on this account. */
const withThreadChips = (words: string) =>
  words.split(THREAD_LINKS).map((part, index) => {
    const threadId = index % 2 ? parseThreadLink(part) : null
    return threadId ? <ThreadChip key={index} threadId={threadId} /> : part
  })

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
function isTransferControlMessage(text: string): boolean {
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
  'trust_failed'
])

function openErrorMessage(code?: string): string {
  // `busy` is also this computer's own Group client with too much to do; only `rate_limited` is the server's word.
  if (code === 'busy') return GROUPS_BUSY
  if (code === 'rate_limited') return 'The Group server is busy right now.'
  if (code === 'unavailable' || code === 'timeout') return "Could not reach this Group's server right now."
  if (code === 'offline' || code === 'disconnected') return 'You are offline. Reconnect to load messages.'
  if (code === 'pass_required' || code === 'pass_expired' || code === 'pass_invalid')
    return 'Could not confirm access to this Group right now.'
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
  files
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
}) {
  const disabled = off || !!privacy?.sending
  const closed = !!privacy?.closed
  const message = useStore(chat.store, (s) => s.drafts.get(chat.key(view)) ?? '')
  const draft = draftText(message)
  const reply = draftReply(message)
  const { active, bots } = useMemo(() => mentionChoices(view), [view])
  const selected = selectedIds(message, active)
  // Chosen for one box and one set of readers: sending a key privately says nothing about sending one to the channel.
  const box = chat.key(view)
  const keyHint = useMemo<ComposerKeyHint>(() => ({ chat: `group:${closed ? 'private:' : ''}${box}`, text: 'Looks like a key. Whoever reads this message can use it.' }), [closed, box])
  // More than the old limit only where this Group's live watch takes them. Private messages keep it.
  const limits = useGroupsStore((s) => (closed ? undefined : s.limits.get(view.group.groupId)))
  const mentionLimit = groupMentionLimit(limits)
  const tooMany = !groupMentionsFit(selected.size, limits)
  const composerField = useCallback(
    () => composerArea.current?.querySelector<HTMLTextAreaElement>('textarea') ?? null,
    [composerArea]
  )
  const notKept = useStore(chat.store, (s) => s.notKept.get(chat.key(view)))
  const held = files?.held
  const isValid = useCallback((text: string) => canSendText(text, reply, held), [reply, held])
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
  const groupMentions = {
    bots,
    picked: draftMentions(message),
    pick: (value: string, edit: GroupEdit) => chat.edit(view, value, edit)
  }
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
      {selected.size > 0 && (
        <ComposerNotice
          tone={tooMany ? 'error' : 'info'}
          title={tooMany ? `Mention up to ${mentionLimit ?? GROUP_SEND_MENTIONS} bots (${selected.size} picked).` : 'Mentioning ' + bots
            .filter((bot) => selected.has(bot.id))
            .map((bot) => bot.description ? `@${bot.name} (${bot.description})` : `@${bot.name}`).join(', ')}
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
          privacy?.toggle && (
            <button
              type="button"
              className="group-lock"
              aria-pressed={closed}
              title={closed ? 'Private. Press to write to the channel' : 'Ask privately'}
              aria-label="Private"
              disabled={disabled}
              onClick={privacy.toggle}
            >
              {closed ? <Lock size={16} /> : <LockOpen size={16} />}
            </button>
          )
        }
        isTextValid={tooMany || (closed && !ready) ? never : isValid}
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
function showMessageIn(log: HTMLElement | null | undefined, messageId: string | undefined) {
  const row = messageId === undefined ? null : log?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`)
  if (log && row) {
    jumping.add(log)
    void jumpToMessage(log, row).finally(() => jumping.delete(log))
  } else showToast({ key: 'groups.quote', message: 'That message isn’t loaded here.' })
}
const tagRefusal = (threadId: string) => botThreadRefusal(threadId)?.row ?? null
const sayRefused = (message: string) => void showToast({ key: 'groups.reference', tone: 'attention', message })

const never = () => false
const NONE: readonly Outgoing[] = []
/** What a transcript needs of the messages on their way: a channel's outbox, or a private conversation's. */
export type TranscriptOutbox = {
  store: StoreApi<{ channels: ReadonlyMap<string, readonly Outgoing[]>; written: ReadonlyMap<string, GroupSend> }>
  settle(channel: string, head: string): void
  retry(channel: string, id: string): void
  remove(channel: string, id: string): Promise<boolean>
}
/** The channels whose last read was refused, so their details are read once and not for every refusal. */
const refused = new Set<string>()
/** A reader this close to the end is reading the latest messages: new ones scroll into view. */
const AT_END_PX = 24

/** Messages before the first one shown, while there are any. `load(true)` is Retry. */
export type EarlierMessages = { state: 'idle' | 'loading' | 'failed'; load(again?: boolean): void }
function useEarlierMessages(chat: ProfileChat, view: GroupView): EarlierMessages | undefined {
  const reading = useStore(chat.earlier.store, (s) => s.channels.get(chat.key(view)))
  // Offered once the server answered this view, not for what this computer kept alone.
  useStore(chat.store, (s) => s.read)
  // One that failed before the channel was opened again says nothing now.
  const state = reading && (reading.state === 'loading' || reading.view === view) ? reading.state : 'idle'
  const more = chat.earlier.more(view)
  return useMemo(() => (more ? { state, load: (again?: boolean) => void chat.earlier.load(view, again) } : undefined), [chat, view, more, state])
}
function EarlierLine({ earlier: { state, load } }: { earlier: EarlierMessages }) {
  if (state === 'failed')
    return (
      <div className="group-earlier">
        <span role="alert">Couldn’t load earlier messages.</span>
        <button type="button" className="settings-btn" onClick={() => load(true)}>
          Retry
        </button>
      </div>
    )
  return (
    <div className="group-earlier">
      <button type="button" className="settings-btn" aria-disabled={state === 'loading' || undefined} onClick={() => load()}>
        {state === 'loading' ? 'Loading earlier messages…' : 'Earlier messages'}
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
  mentionsOf,
  busy,
  empty,
  onReply,
  onAskPrivately,
  bring,
  under,
  replies,
  reactions,
  earlier,
  files,
  lead,
  label = '#' + channel.name + ' messages'
}: {
  chat: Pick<ProfileChat, 'place' | 'keepPlace'> & { outbox: TranscriptOutbox }
  chatKey: string
  channel: TranscriptChannel
  history: ShownHistory | undefined
  mentionsOf?: (message: GroupDisplayMessage) => readonly string[] | undefined
  busy?: boolean
  empty?: boolean
  onReply?: (reply: GroupReply) => void
  onAskPrivately?: (messageId: string) => void
  bring?: BringToChannel
  under?: UnderMessage
  /** Conversations about a message, which branch off right under it. */
  replies?: UnderMessage
  reactions?: RowReactions
  /** Asked for as the reader scrolls up near the first message. */
  earlier?: EarlierMessages
  files?: GroupFiles
  /** Before the first message. */
  lead?: ReactNode
  label?: string
}) {
  const log = useRef<HTMLDivElement>(null)
  const place = useRef(chat.place())
  useReclampOpenTools(log)
  const messages = history?.messages
  const outgoing = useStore(chat.outbox.store, (s) => s.channels.get(chatKey) ?? NONE)
  const written = useStore(chat.outbox.store, (s) => s.written)
  const questions = useMemo(() => groupQuestionsOf(messages ?? []), [messages])
  // A settled question says so itself; only one out of sight leaves its line.
  const visible = useMemo(
    () =>
      groupTimeline<GroupDisplayMessage>(messages ?? [], outgoing, written, channel.myMemberId).filter(
        (r) => !isTransferControlMessage(r.message.text) && !questions.told.has(r.message.messageId)
      ),
    [messages, outgoing, written, channel.myMemberId, questions]
  )
  // Placed as in a bot chat, once it is known which rows show. A person and a bot are never one sender.
  const places = useMemo(
    () =>
      placeMessages(
        visible.map(({ message }) => ({
          author: groupSenderKey(message),
          at: sentAt(message)
        }))
      ),
    [visible]
  )
  const newest = visible.at(-1)
  const sending = newest?.outgoing?.state === 'queued' ? newest.key : undefined
  const followed = useRef(sending)
  const lastTop = useRef(0)
  const head = history?.head
  // Once the server's copies are on screen the ones written here are done.
  useEffect(() => {
    if (head !== undefined) chat.outbox.settle(chatKey, head)
  }, [chat, chatKey, head, outgoing])
  /** At the end for who reads the latest messages; otherwise the message being read goes back to where it was. */
  const settle = (view: HTMLElement) => {
    const reading = place.current
    if (!reading) view.scrollTop = view.scrollHeight
    else {
      const row = view.querySelector<HTMLElement>(`[data-row="${CSS.escape(reading.messageId)}"]`)
      if (row) view.scrollTop += wordsOf(row).getBoundingClientRect().top - view.getBoundingClientRect().top - reading.offset
    }
    lastTop.current = view.scrollTop
  }
  useLayoutEffect(() => {
    const view = log.current
    if (!view) return
    // A message sent from this window is followed to the end once. One's own from another device is like any other.
    if (sending && sending !== followed.current) chat.keepPlace((place.current = undefined))
    followed.current = sending
    settle(view)
  }, [visible, sending, chat, earlier?.state])
  const onScroll = () => {
    const view = log.current!
    const top = view.getBoundingClientRect().top
    const before = place.current
    const was = before && view.querySelector<HTMLElement>(`[data-row="${CSS.escape(before.messageId)}"]`)
    // Something above it changed its size and the browser kept it where it was: the reader did not scroll.
    const still = !!was && Math.abs(wordsOf(was).getBoundingClientRect().top - top - before.offset) < 1
    const row =
      view.scrollHeight - view.scrollTop - view.clientHeight <= AT_END_PX
        ? undefined
        : [...view.querySelectorAll<HTMLElement>('[data-row]')].find((r) => r.getBoundingClientRect().bottom > top)
    place.current = row && { messageId: row.dataset.row!, offset: wordsOf(row).getBoundingClientRect().top - top }
    chat.keepPlace(place.current)
    // Up, and within a screen of the first message. A page that comes in moves the view down, so it asks for no other.
    const up = !still && view.scrollTop < lastTop.current
    lastTop.current = view.scrollTop
    if (up && view.scrollTop < view.clientHeight && !jumping.has(view)) earlier?.load()
  }
  // A picture took its room. A jump to a message is left to end where it goes.
  const onSize = () => {
    if (log.current && !jumping.has(log.current)) settle(log.current)
  }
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
  const removed = history?.floor !== undefined && history.floor !== '0'
  return (
    <div
      ref={log}
      className="chat-transcript group-transcript"
      role="log"
      aria-label={label}
      aria-busy={busy || undefined}
      onScroll={onScroll}
      // At the top already, or with too few messages to scroll, no scroll says so.
      onWheel={earlier && ((event) => event.deltaY < 0 && event.currentTarget.scrollTop <= 0 && earlier.load())}
      data-quote-source
      {...replyOnDoubleClick}
    >
      {lead}
      {earlier && <EarlierLine earlier={earlier} />}
      {removed && !earlier && <p className="chat-start-hint">Older messages were removed.</p>}
      {empty && !visible.length && !removed && <p className="chat-start-hint">No messages yet.</p>}
      <ImageGalleryProvider images={pictures}>
      {visible.map(({ key: rowKey, message, mentions: carried, outgoing: unconfirmed, files: drafts }, index) => {
          const place = places[index]!
          return (
            <Fragment key={rowKey}>
              {place.day && <DayLine day={place.day} />}
              <GroupMessageRow
                rowKey={rowKey}
                outgoing={unconfirmed}
                chat={chat}
                chatKey={chatKey}
                groupId={channel.groupId}
                channelId={channel.channelId}
                group={{ myMemberId: channel.myMemberId, members: history?.members ?? [], bots: history?.bots ?? [] }}
                message={message}
                mentions={carried ?? mentionsOf?.(message)}
                starts={place.starts}
                ends={place.ends}
                at={place.time ? sentAt(message) : undefined}
                canReply={!!onReply}
                questions={questions}
                onReply={onReply ?? ignoreReply}
                onAskPrivately={onAskPrivately}
                bring={bring}
                under={under?.(message)}
                branches={replies?.(message)}
                reactions={reactions}
                drafts={drafts}
                files={files}
                onSize={onSize}
                onShowQuote={(quote) => showMessageIn(log.current, quotedMessage(quote, visible.slice(0, index).map((r) => r.message), { members: history?.members ?? [], bots: history?.bots ?? [] })?.messageId)}
              />
            </Fragment>
          )
        })}
      </ImageGalleryProvider>
    </div>
  )
}
const ignoreReply = () => {}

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
 * The messages this computer kept of a listed channel, shown while its details are read. Nothing can be sent or
 * changed until the server answered; `fallback` shows when nothing is kept.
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
  const history = useStore(chat.store, (s) => s.history.get(id))
  const draft = useStore(chat.store, (s) => draftText(s.drafts.get(id) ?? ''))
  useEffect(() => {
    void chat.restore(group, channel.channelId)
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

export function GroupConversation({
  chat,
  view,
  under: replies
}: {
  chat: ProfileChat
  view: GroupView
  under?: UnderMessage
}) {
  const { channel, group } = view
  const id = chat.key(view)
  const canPost = !channel.adminsOnly || group.role !== 'member'
  const live = useStore(chat.store, (s) => s.live)
  const notLive = useGroupsStore((s) => live !== 'on' && !!s.notLive.get(group.groupId)?.has(channel.channelId))
  const liveMentions = useStore(chat.store, (s) => s.liveMentions.get(id))
  // Only the message the mentions were verified against: a sequence alone may name another message.
  const mentionsOf = useCallback((message: GroupDisplayMessage) => {
    const marked = liveMentions?.get(message.sequence)
    return message.mentions ?? (marked?.messageId === message.messageId ? marked.mentions : undefined)
  }, [liveMentions])
  const history = useStore(chat.store, (s) => s.history.get(id))
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(history ? 'ready' : 'loading')
  const [errorMessage, setErrorMessage] = useState('Could not load messages.')
  const composerArea = useRef<HTMLDivElement>(null)
  /** The channel refuses to be read although the Group answered: nothing is written to it either. */
  const [closed, setClosed] = useState(false)
  const retry = useRef(() => {})

  useEffect(() => {
    let live = true
    let reading = false
    let again = false
    // A read failed: it is done once more when something says that it may work now, and the chat asks for it after a
    // while when that can help. A refusal waits for the list or the live connection, as another request that worked
    // says nothing about it.
    let owed: 'words' | 'openings' | undefined
    // Reading marks as read: while nobody can see the window it waits until it shows again, whatever asked for it.
    let held = false
    let refusedShown = false
    // More is new than can be joined to what is shown: the next read starts over at the latest messages.
    let latest = false
    const read = () => {
      if (reading) {
        again = true
        return
      }
      held = pageHidden()
      if (held) return
      owed = undefined
      reading = true
      const startOver = latest
      latest = false
      const asked = useGroupsStore.getState()
      const shown = !startOver && chat.store.getState().history.has(id)
      void chat.open(view, startOver).then(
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
            latest ||= startOver
            refusedShown = again = !pageHidden()
            held = !again
            return
          }
          if (error?.code === 'access_denied' && !refused.has(id)) {
            // Lost, or refused for a moment: the Group's own details say which. Refused again although they were read,
            // it is tried again below like any other failure.
            refused.add(id)
            chat.forgetHistory(view)
            void useGroupsStore.getState().refresh()
            return
          }
          if (error?.code === 'limit' && shown) {
            latest = true
            again = true
            return
          }
          if (error?.code === 'access_denied') {
            chat.outbox.refuse(id)
            setClosed(true)
          }
          if (!TRANSIENT_OPEN_ERRORS.has(error?.code)) chat.forgetHistory(view)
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
      // Without live updates, coming back to the window is what brings new messages.
      if (document.visibilityState === 'hidden' || (!held && !owed && chat.store.getState().live === 'on')) return
      read()
    }
    read()
    document.addEventListener('visibilitychange', visible)
    const stop = chat.store.subscribe((now, before) => {
      // A refused channel is read again only after its wait: MMS drops what it kept on a refusal, and says so here.
      if (now.revision !== before.revision && !refused.has(id)) read()
    })
    const stopWords = useGroupsStore.subscribe((now, before) => {
      if (saidSince(before, now)) read()
    })
    retry.current = () => {
      chat.hurry()
      read()
    }
    return () => {
      live = false
      stopWords()
      document.removeEventListener('visibilitychange', visible)
      stop()
    }
  }, [chat, view, id])
  const reactions = useGroupReactions(chat, view, history?.messages)
  const earlier = useEarlierMessages(chat, view)
  const boxFiles = useComposerFiles(chat, view)
  const ask = useAskPrivately(chat, view)
  const own = useUnderMessages(view, undefined, history?.messages, ask, chat)
  const privacy = useNewPrivate(chat, view)
  useKeptDrafts(chat, view)
  const askPrivately = useMemo(() => ask && ((messageId: string) => ask(messageId, { memberIds: [], botIds: [] })), [ask])
  const under: UnderMessage = (message) => {
    const mine = own.under(message)
    const other = replies?.(message)
    return mine && other ? <>{other}{mine}</> : mine || other
  }
  // The one way a message becomes the reply of this box, whatever asked for it. The words typed stay as they are.
  const handleReply = useCallback((reply: GroupReply | undefined) => {
    chat.reply(view, reply)
    requestAnimationFrame(() => composerArea.current?.querySelector<HTMLTextAreaElement>('textarea')?.focus())
  }, [chat, view])
  const lastPrompt = () => lastOwnWords(history?.messages, chat.outbox.store.getState().channels.get(id), group.myMemberId)
  return (
    <>
      <GroupTranscript
        chat={chat}
        chatKey={id}
        channel={{ groupId: group.groupId, channelId: channel.channelId, name: channel.name, myMemberId: group.myMemberId }}
        history={history && { ...history, members: group.members, bots: group.bots }}
        mentionsOf={mentionsOf}
        empty={status === 'ready' && !!history}
        onReply={canPost ? handleReply : undefined}
        onAskPrivately={askPrivately}
        under={under}
        replies={own.replies}
        reactions={reactions}
        earlier={earlier}
        files={chat.files}
      />
      {own.rest}
      {(status !== 'ready' || live === 'reconnecting' || live === 'full' || notLive) && (
        <div className="group-history-actions">
          {status === 'error' && <span role="alert">{errorMessage}</span>}
          {status === 'error' && (
            <button className="settings-btn" onClick={() => retry.current()}>
              Retry
            </button>
          )}
          {status === 'loading' && <span role="status">Loading messages…</span>}
          {live === 'reconnecting' && status === 'ready' && <span role="status">Reconnecting…</span>}
          {live === 'off' && notLive && status === 'ready' && (
            <span role="status">Not live: this Group's server needs an update. New messages show when you come back to this window.</span>
          )}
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
          onReply={handleReply}
          lastPrompt={lastPrompt}
          files={boxFiles}
        />
      )}
    </>
  )
}
