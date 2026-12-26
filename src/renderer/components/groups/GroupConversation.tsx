import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { useStore } from 'zustand'
import type { BotWatcherCard } from '../../../shared/bots/personal/cards'
import type { BotChip } from '../../../shared/bots/personal/chat'
import { BOT_COLOUR_HEX, normalizeBotLook, type BotLook } from '../../../shared/bots/personal/look'
import { readGroupQuestion, type GroupAnswer } from '../../../shared/groupQuestions'
import { isGroupMessageText, groupMessageTooLong, type GroupInfo, type GroupPage, type GroupSummary } from '../../../shared/groups'
import { CopyButton } from '../../chat/components/agent-elements/copy-button'
import { ReadAloudButton } from '../../readAloud/ReadAloudButton'
import { groupTimeline, type Outgoing } from '../../stores/groupOutbox'
import { pageHidden, type ProfileChat, type ShownHistory } from '../../stores/profileGroups'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { BubbleTime, clampBotTools, ReplyButton, SendingIcon, useReclampOpenTools, WorkedToggle } from '../bots/BotBubbleParts'
import { BotComposer } from '../bots/BotComposer'
import { BotSteps } from '../bots/BotSteps'
import { BotFace } from '../bots/face/BotFace'
import type { PlainMentionConfig } from '../ChatComposer'
import { ChatAvatar } from '../chats/ChatsSidebar'
import { ComposerNotice, ComposerNoticeSlot } from '../ComposerNotice'
import { parseWireBotLook } from './groupBotLooks'
import { useGroupBotOnline } from './groupBotPresence'
import { answerKey, GroupQuestionCard, groupQuestionsOf, type GroupQuestions } from './GroupQuestionCard'
import {
  formatMentionList,
  mentionQueryAt,
  resolveBotMentions
} from './groupMentions'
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

function groupSenderKey(message: GroupDisplayMessage): string {
  return message.botId ? `bot:${message.botId}` : `member:${message.memberId}`
}

function formatReplyQuote(sender: string, text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  return lines.map((line, index) => (index === 0 ? `> ${sender}: ${line}` : `> ${line}`)).join('\n') + '\n\n'
}

function MentionChips({
  mentions,
  group,
  botLooks
}: {
  mentions: readonly string[]
  group: Pick<GroupInfo, 'members' | 'bots'>
  botLooks?: ReadonlyMap<string, BotLook>
}) {
  if (!mentions.length) return null
  return (
    <span className="chat-network-mentions">
      {mentions.map((id) => {
        const bot = group.bots.find((b) => b.botId === id)
        if (bot) {
          const look = botLooks?.get(bot.botId) ?? parseWireBotLook(bot.look)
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
function NotSentLine({ maybe, onRetry, onRemove }: { maybe?: boolean; onRetry(): void; onRemove(): void }) {
  return (
    <p className="bot-not-sent" role="alert">
      {maybe ? 'May not have been sent' : 'Not sent'} ·{' '}
      <button type="button" title="Retrying never sends it twice" onClick={onRetry}>
        Retry
      </button>{' '}
      ·{' '}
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
  botLooks,
  starts,
  ends,
  canReply,
  questions,
  unanswerable,
  onAnswer,
  onReply,
  rowKey,
  outgoing,
  chat,
  chatKey
}: {
  groupId: string
  channelId: string
  group: Pick<GroupInfo, 'myMemberId' | 'members' | 'bots'>
  message: GroupDisplayMessage
  mentions?: readonly string[]
  botLooks?: ReadonlyMap<string, BotLook>
  starts: boolean
  ends: boolean
  canReply: boolean
  questions: GroupQuestions
  /** Why this person can't answer a bot's question here. */
  unanswerable: (botId: string) => string | undefined
  onAnswer: (botId: string, answer: GroupAnswer) => Promise<string | undefined>
  onReply: (sender: string, text: string) => void
  rowKey: string
  outgoing?: Outgoing
  chat: ProfileChat
  chatKey: string
}) {
  const [stepsOpen, setStepsOpen] = useState(false)
  const tools = useRef<HTMLSpanElement>(null)
  const isBot = Boolean(message.botId)
  const asked = isBot ? readGroupQuestion(message.text) : undefined
  const { text } = message
  const memberName = (id: string) => group.members.find((m) => m.memberId === id)?.name ?? 'Former member'
  const isOwn = !isBot && message.memberId === group.myMemberId
  const senderBot = message.botId ? group.bots.find((b) => b.botId === message.botId) : undefined
  const sender = isBot
    ? (senderBot?.name ?? 'Former bot')
    : memberName(message.memberId)
  const senderLook = isBot ? (botLooks?.get(message.botId!) ?? parseWireBotLook(senderBot?.look)) : undefined
  // Bot run details only ever show for bot messages that carry them; person messages never show them.
  const runMeta = isBot ? message.botRun : undefined
  const hasSteps = Boolean(runMeta && ((runMeta.chips?.length ?? 0) > 0 || (runMeta.commands?.length ?? 0) > 0))
  const clampTools = () => {
    if (tools.current) clampBotTools(tools.current)
  }

  if (isOwn) {
    return (
      <article
        className={`chat-participant-message from-person bot-you${starts ? ' is-group-start' : ''}`}
        data-message-id={message.messageId}
        data-row={rowKey}
      >
        <div className="bot-you-line">
          <span className="bot-you-actions">
            <CopyButton text={text} />
            {canReply && <ReplyButton onReply={() => onReply(sender, text)} />}
          </span>
          <div className="bot-you-content">
            <div data-mousse="user-message" className="bot-you-bubble">
              <div className="group-message-text" dir="auto">
                {text}
              </div>
              {!!mentions?.length && <MentionChips mentions={mentions} group={group} botLooks={botLooks} />}
              {message.at && <BubbleTime at={message.at} />}
              {outgoing?.state === 'queued' && <SendingIcon />}
            </div>
          </div>
        </div>
        {outgoing?.state === 'failed' && (
          <NotSentLine
            maybe={outgoing.maybe}
            onRetry={() => chat.outbox.retry(chatKey, outgoing.input.clientMessageId)}
            onRemove={() => chat.outbox.remove(chatKey, outgoing.input.clientMessageId)}
          />
        )}
      </article>
    )
  }

  const fromStyle = senderLook
    ? ({ '--from-colour': BOT_COLOUR_HEX[normalizeBotLook(senderLook).colour] } as CSSProperties)
    : undefined

  return (
    <article
      className={`chat-participant-message from-agent bot-message${senderLook ? ' is-from-bot' : ''}${starts ? ' is-group-start' : ''}`}
      data-message-id={message.messageId}
      data-row={rowKey}
      style={fromStyle}
      onMouseEnter={clampTools}
      onFocus={clampTools}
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
          <div tabIndex={-1} data-mousse="assistant-message" className="bot-bubble">
            {starts && (
              <span className={`bot-from-name${senderLook ? '' : ' group-person-name'}`}>
                <strong>{sender}</strong>
              </span>
            )}
            <div className="group-message-text" dir="auto" data-read-aloud-key={`group:${groupId}:${channelId}:${message.messageId}`}>
              {asked ? asked.lead : text}
            </div>
            {asked && (
              <GroupQuestionCard
                question={asked.question}
                botName={sender}
                settlement={questions.settled.get(message.messageId)}
                mine={questions.answers.get(answerKey(group.myMemberId, message.messageId))}
                unavailable={unanswerable(message.botId!)}
                onAnswer={(answer) => onAnswer(message.botId!, answer)}
              />
            )}
            {!!mentions?.length && <MentionChips mentions={mentions} group={group} botLooks={botLooks} />}
            {stepsOpen && hasSteps && (
              <BotSteps botId={message.botId!} chips={runMeta?.chips ?? []} commands={runMeta?.commands} />
            )}
            {(hasSteps || message.at) && (
              <div className="bot-bubble-foot">
                {hasSteps && (
                  <WorkedToggle ms={runMeta?.workedMs} open={stepsOpen} onToggle={() => setStepsOpen((open) => !open)} />
                )}
                {message.at && <BubbleTime at={message.at} />}
              </div>
            )}
          </div>
          {/* Reactions are omitted because the Spaces engine has no reaction operation yet. */}
          <span ref={tools} className="bot-message-tools">
            <span className="bot-message-actions">
              <ReadAloudButton
                speechKey={`group:${groupId}:${channelId}:${message.messageId}`}
                markdown={text}
              />
              <CopyButton text={text} />
              {canReply && <ReplyButton onReply={() => onReply(sender, text)} />}
            </span>
          </span>
        </div>
      </div>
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
  if (code === 'busy' || code === 'rate_limited') return 'The Group server is busy right now.'
  if (code === 'unavailable' || code === 'timeout') return "Could not reach this Group's server right now."
  if (code === 'offline' || code === 'disconnected') return 'You are offline. Reconnect to load messages.'
  if (code === 'pass_required' || code === 'pass_expired' || code === 'pass_invalid')
    return 'Could not confirm access to this Group right now.'
  return 'Could not load messages.'
}

function GroupChatComposer({
  chat,
  view,
  botLooks,
  composerArea,
  disabled
}: {
  chat: ProfileChat
  view: GroupView
  botLooks?: ReadonlyMap<string, BotLook>
  composerArea: RefObject<HTMLDivElement | null>
  disabled: boolean
}) {
  const { channel, group } = view
  const draft = useStore(chat.store, (s) => s.drafts.get(chat.key(view)) ?? '')
  const sendMentions = useGroupsStore((s) => s.sendMentions)
  const botOnline = useGroupBotOnline()
  const [sentNotice, setSentNotice] = useState<string | null>(null)
  const composerField = useCallback(
    () => composerArea.current?.querySelector<HTMLTextAreaElement>('textarea') ?? null,
    [composerArea]
  )
  const channelBotIds = channel.botIds ?? []
  const channelBots = useMemo(
    () => group.bots.filter((b) => !b.inactive && channelBotIds.includes(b.botId)),
    [group.bots, channelBotIds]
  )
  const outsideBots = useMemo(
    () => group.bots.filter((b) => !b.inactive && !channelBotIds.includes(b.botId)),
    [group.bots, channelBotIds]
  )
  const matchedChannelBots = resolveBotMentions(draft, channelBots)
  const matchedOutsideBots = resolveBotMentions(draft, outsideBots)
  const valid = isGroupMessageText(draft)
  const tooLong = !valid && groupMessageTooLong(draft)

  const plainMentions = useMemo<PlainMentionConfig>(
    () => ({
      ariaLabel: 'Mention a bot',
      findQuery: (text, caret) => {
        const hit = mentionQueryAt(text, caret)
        return hit ? { index: hit.start, query: hit.query } : null
      },
      match: (query) => {
        const wanted = query.trim().toLowerCase()
        return channelBots
          .filter((b) => b.name.toLowerCase().includes(wanted))
          .map((bot) => {
            const look = botLooks?.get(bot.botId) ?? parseWireBotLook(bot.look)
            const online = botOnline(bot)
            return {
              key: bot.botId,
              insertText: bot.name,
              content: (
                <span className="group-mention-row">
                  <span className="group-mention-avatar" aria-hidden>
                    {look ? (
                      <BotFace look={look} state="idle" size={18} view="head" still />
                    ) : (
                      <ChatAvatar name={bot.name} />
                    )}
                  </span>
                  <span className="group-mention-name">{bot.name}</span>
                  {online !== undefined && (
                    <span
                      className={'group-mention-dot' + (online ? ' is-online' : '')}
                      aria-label={online ? 'Online' : 'Offline'}
                    />
                  )}
                </span>
              )
            }
          })
      },
      footer: sendMentions ? undefined : "Bot mentions aren't active in this Group build yet."
    }),
    [channelBots, botLooks, sendMentions, botOnline]
  )

  const handleInputChange = useCallback(
    (value: string) => {
      chat.edit(view, value)
      setSentNotice(null)
    },
    [chat, view]
  )

  const handleSend = useCallback(() => {
    if (!valid) return
    const mentionIds = sendMentions ? matchedChannelBots.map((b) => b.botId) : []
    if (!sendMentions && matchedChannelBots.length) {
      const names = formatMentionList(
        matchedChannelBots.map((b) => b.name),
        ''
      )
      const verb = matchedChannelBots.length === 1 ? "wasn't" : "weren't"
      setSentNotice(
        `Goes out as plain text. ${names} ${verb} notified because bot mentions aren't active in this Group build yet.`
      )
    } else {
      setSentNotice(null)
    }
    chat.send(view, draft, mentionIds)
  }, [valid, sendMentions, matchedChannelBots, chat, view, draft])

  const notices = (
    <div className="group-composer-notices">
      <ComposerNoticeSlot />
      {matchedChannelBots.length > 0 && !sendMentions && (
        <ComposerNotice
          tone="info"
          title={`Bot mentions aren't active in this Group build yet. ${formatMentionList(matchedChannelBots.map((b) => b.name))} will send as plain text.`}
        />
      )}
      {matchedOutsideBots.length > 0 && (
        <ComposerNotice
          tone="info"
          title={`${formatMentionList(matchedOutsideBots.map((b) => b.name), '')} ${matchedOutsideBots.length === 1 ? "isn't" : "aren't"} in #${channel.name}.`}
        />
      )}
      {!draft && sentNotice && <ComposerNotice tone="info" title={sentNotice} />}
      {tooLong && <ComposerNotice tone="error" title="Shorten your message to send it." />}
    </div>
  )

  return (
    <div className="chat-input-area group-input-area" ref={composerArea}>
      <BotComposer
        field={composerField}
        disabled={disabled}
        notices={notices}
        input={draft}
        onInputChange={handleInputChange}
        ariaLabel={'Message #' + channel.name}
        placeholder={'Message #' + channel.name}
        allowAttachments={false}
        isTextValid={isGroupMessageText}
        plainMentions={plainMentions}
        onSend={handleSend}
      />
    </div>
  )
}

const NONE: readonly Outgoing[] = []
/** The channels whose last read was refused, so their details are read once and not for every refusal. */
const refused = new Set<string>()
/** A reader this close to the end is reading the latest messages: new ones scroll into view. */
const AT_END_PX = 24

type TranscriptChannel = { groupId: string; channelId: string; name: string; myMemberId: string }

/**
 * A channel's messages. It follows the latest message only while the reader is at the end (or just sent one here);
 * otherwise the message they are reading stays where it is, also when older ones are added or removed above it.
 */
function GroupTranscript({
  chat,
  chatKey,
  channel,
  history,
  botLooks,
  mentionsOf,
  busy,
  empty,
  answering,
  onReply
}: {
  chat: ProfileChat
  chatKey: string
  channel: TranscriptChannel
  history: ShownHistory | undefined
  botLooks?: ReadonlyMap<string, BotLook>
  mentionsOf?: (message: GroupDisplayMessage) => readonly string[] | undefined
  busy?: boolean
  empty?: boolean
  /** How this person answers a bot's question here. Absent while the channel is not open: its questions only show. */
  answering?: { unanswerable: (botId: string) => string | undefined; onAnswer: (botId: string, answer: GroupAnswer) => Promise<string | undefined> }
  onReply?: (sender: string, text: string) => void
}) {
  const log = useRef<HTMLDivElement>(null)
  const place = useRef(chat.place())
  useReclampOpenTools(log)
  const messages = history?.messages
  const outgoing = useStore(chat.outbox.store, (s) => s.channels.get(chatKey) ?? NONE)
  const written = useStore(chat.outbox.store, (s) => s.written)
  const questions = useMemo(() => groupQuestionsOf(messages ?? [], mentionsOf), [messages, mentionsOf])
  // A settled question says so itself; only one out of sight leaves its line.
  const visible = useMemo(
    () =>
      groupTimeline<GroupDisplayMessage>(messages ?? [], outgoing, written, channel.myMemberId).filter(
        (r) => !isTransferControlMessage(r.message.text) && !questions.told.has(r.message.messageId)
      ),
    [messages, outgoing, written, channel.myMemberId, questions]
  )
  const newest = visible.at(-1)
  const sending = newest?.outgoing?.state === 'queued' ? newest.key : undefined
  const followed = useRef(sending)
  const head = history?.head
  // Once the server's copies are on screen the ones written here are done.
  useEffect(() => {
    if (head !== undefined) chat.outbox.settle(chatKey, head)
  }, [chat, chatKey, head, outgoing])
  useLayoutEffect(() => {
    const view = log.current
    if (!view) return
    // A message sent from this window is followed to the end once. One's own from another device is like any other.
    if (sending && sending !== followed.current) chat.keepPlace((place.current = undefined))
    followed.current = sending
    const reading = place.current
    if (!reading) view.scrollTop = view.scrollHeight
    else {
      const row = view.querySelector<HTMLElement>(`[data-row="${CSS.escape(reading.messageId)}"]`)
      if (row) view.scrollTop += row.getBoundingClientRect().top - view.getBoundingClientRect().top - reading.offset
    }
  }, [visible, sending, chat])
  const onScroll = () => {
    const view = log.current!
    const top = view.getBoundingClientRect().top
    const row =
      view.scrollHeight - view.scrollTop - view.clientHeight <= AT_END_PX
        ? undefined
        : [...view.querySelectorAll<HTMLElement>('[data-row]')].find((r) => r.getBoundingClientRect().bottom > top)
    place.current = row && { messageId: row.dataset.row!, offset: row.getBoundingClientRect().top - top }
    chat.keepPlace(place.current)
  }
  // Retention removed messages before the first one shown here.
  const removed = history?.floor !== undefined && history.floor !== '0'
  return (
    <div
      ref={log}
      className="chat-transcript group-transcript"
      role="log"
      aria-label={'#' + channel.name + ' messages'}
      aria-busy={busy || undefined}
      onScroll={onScroll}
    >
      {removed && <p className="chat-start-hint">Older messages were removed.</p>}
      {empty && !visible.length && !removed && <p className="chat-start-hint">No messages yet.</p>}
      {visible.map(({ key: rowKey, message, mentions: carried, outgoing: unconfirmed }, index) => {
          const senderKey = groupSenderKey(message)
          const starts = index === 0 || groupSenderKey(visible[index - 1]!.message) !== senderKey
          const ends = index === visible.length - 1 || groupSenderKey(visible[index + 1]!.message) !== senderKey
          return (
            <GroupMessageRow
              key={rowKey}
              rowKey={rowKey}
              outgoing={unconfirmed}
              chat={chat}
              chatKey={chatKey}
              groupId={channel.groupId}
              channelId={channel.channelId}
              group={{ myMemberId: channel.myMemberId, members: history?.members ?? [], bots: history?.bots ?? [] }}
              message={message}
              mentions={carried ?? mentionsOf?.(message)}
              botLooks={botLooks}
              starts={starts}
              ends={ends}
              canReply={!!onReply}
              questions={questions}
              unanswerable={answering?.unanswerable ?? notOpen}
              onAnswer={answering?.onAnswer ?? noAnswer}
              onReply={onReply ?? ignoreReply}
            />
          )
        })}
    </div>
  )
}
const ignoreReply = () => {}
const notOpen = () => ''
const noAnswer = async () => undefined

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
  const draft = useStore(chat.store, (s) => s.drafts.get(id)) ?? ''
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
  botLooks
}: {
  chat: ProfileChat
  view: GroupView
  botLooks?: ReadonlyMap<string, BotLook>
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
  const sendMentions = useGroupsStore((s) => s.sendMentions)
  const unanswerable = (botId: string) => {
    if (!group.bots.some((b) => b.botId === botId && !b.inactive) || !(channel.botIds ?? []).includes(botId)) return 'This bot is no longer here.'
    if (!canPost) return 'Only admins can answer in this channel.'
    return sendMentions ? undefined : "Answering a bot isn't active in this Group build yet."
  }
  const handleReply = (sender: string, text: string) => {
    const quote = formatReplyQuote(sender, text)
    const current = chat.store.getState().drafts.get(id) ?? ''
    const next = current.trim() ? `${quote}${current}` : quote
    chat.edit(view, next)
    requestAnimationFrame(() => {
      const input = composerArea.current?.querySelector<HTMLTextAreaElement>('textarea')
      if (!input) return
      input.focus()
      input.setSelectionRange(next.length, next.length)
    })
  }
  return (
    <>
      <GroupTranscript
        chat={chat}
        chatKey={id}
        channel={{ groupId: group.groupId, channelId: channel.channelId, name: channel.name, myMemberId: group.myMemberId }}
        history={history && { ...history, members: group.members, bots: group.bots }}
        botLooks={botLooks}
        mentionsOf={mentionsOf}
        empty={status === 'ready' && !!history}
        answering={{ unanswerable, onAnswer: (botId, answer) => chat.answer(view, botId, answer) }}
        onReply={canPost ? handleReply : undefined}
      />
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
          botLooks={botLooks}
          composerArea={composerArea}
          disabled={closed}
        />
      )}
    </>
  )
}
