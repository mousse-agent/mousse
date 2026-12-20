import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { useStore } from 'zustand'
import type { BotWatcherCard } from '../../../shared/bots/personal/cards'
import type { BotChip } from '../../../shared/bots/personal/chat'
import { BOT_COLOUR_HEX, normalizeBotLook, type BotLook } from '../../../shared/bots/personal/look'
import { isGroupMessageText, groupMessageTooLong, type GroupInfo, type GroupPage } from '../../../shared/groups'
import { CopyButton } from '../../chat/components/agent-elements/copy-button'
import { ArrowUp, RefreshCw } from '../../lib/icons'
import { ReadAloudButton } from '../../readAloud/ReadAloudButton'
import type { ProfileChat } from '../../stores/profileGroups'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { BubbleTime, clampBotTools, ReplyButton, useReclampOpenTools, WorkedToggle } from '../bots/BotBubbleParts'
import { BotSteps } from '../bots/BotSteps'
import { BotFace } from '../bots/face/BotFace'
import { ChatAvatar } from '../chats/ChatsSidebar'
import { parseWireBotLook } from './groupBotLooks'
import {
  applyMention,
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
  group: GroupInfo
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
  onReply
}: {
  groupId: string
  channelId: string
  group: GroupInfo
  message: GroupDisplayMessage
  mentions?: readonly string[]
  botLooks?: ReadonlyMap<string, BotLook>
  starts: boolean
  ends: boolean
  canReply: boolean
  onReply: (sender: string, text: string) => void
}) {
  const [stepsOpen, setStepsOpen] = useState(false)
  const tools = useRef<HTMLSpanElement>(null)
  const isBot = Boolean(message.botId)
  const isOwn = !isBot && message.memberId === group.myMemberId
  const senderBot = message.botId ? group.bots.find((b) => b.botId === message.botId) : undefined
  const sender = isBot
    ? (senderBot?.name ?? 'Former bot')
    : (group.members.find((m) => m.memberId === message.memberId)?.name ?? 'Former member')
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
      >
        <div className="bot-you-line">
          <span className="bot-you-actions">
            <CopyButton text={message.text} />
            {canReply && <ReplyButton onReply={() => onReply(sender, message.text)} />}
          </span>
          <div className="bot-you-content">
            <div data-mousse="user-message" className="bot-you-bubble">
              <div className="group-message-text" dir="auto">
                {message.text}
              </div>
              {!!mentions?.length && <MentionChips mentions={mentions} group={group} botLooks={botLooks} />}
              {message.at && <BubbleTime at={message.at} />}
            </div>
          </div>
        </div>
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
            <div className="group-message-text" dir="auto">
              {message.text}
            </div>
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
                markdown={message.text}
              />
              <CopyButton text={message.text} />
              {canReply && <ReplyButton onReply={() => onReply(sender, message.text)} />}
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
  const canPost = !channel.adminsOnly || group.role !== 'member'
  const pending = useStore(chat.store, (s) => s.pending.get(chat.key(view)))
  const revision = useStore(chat.store, (s) => s.revision)
  const live = useStore(chat.store, (s) => s.live)
  const liveMentions = useStore(chat.store, (s) => s.liveMentions.get(chat.key(view)))
  const draft = useStore(chat.store, (s) => s.drafts.get(chat.key(view)) ?? '')
  const sendMentions = useGroupsStore((s) => s.sendMentions)
  const [messages, setMessages] = useState<GroupDisplayMessage[]>([])
  const [status, setStatus] = useState<'loading' | 'ready' | 'gap' | 'error'>('loading')
  const [errorMessage, setErrorMessage] = useState('Could not load messages.')
  // Retention removed messages before the first one shown here.
  const [removed, setRemoved] = useState(false)
  const [caret, setCaret] = useState<number>(draft.length)
  const [pickerDismissedAt, setPickerDismissedAt] = useState<number | null>(null)
  const [pickerIndex, setPickerIndex] = useState(0)
  const [sentNotice, setSentNotice] = useState<string | null>(null)
  const head = useRef<string | undefined>(undefined)
  const log = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  useReclampOpenTools(log)

  useEffect(() => {
    let live = true
    const after = head.current
    setStatus('loading')
    void chat.open(view, after).then(
      (page) => {
        if (!live) return
        head.current = page.head
        // Retention removed everything up to the floor: drop those rows from what is shown too,
        // on the first read and on every later one, and say that older messages were removed.
        const floor = page.floor ? BigInt(page.floor) : 0n
        if (floor) setRemoved(true)
        else if (after === undefined) setRemoved(false)
        const kept = (rows: GroupPage['messages']) =>
          floor ? rows.filter((m) => BigInt(m.sequence) > floor) : rows
        setMessages((previous) =>
          after === undefined
            ? kept(page.messages)
            : kept([...previous, ...page.messages]).slice(-240)
        )
        setStatus('ready')
      },
      (error) => {
        if (!live || useGroupsStore.getState().view !== view) return
        if (error?.code === 'access_denied') {
          chat.forgetDrafts(group, channel.channelId)
          const groups = useGroupsStore.getState()
          groups.leave()
          void groups.refresh()
          return
        }
        if (error?.code === 'limit' && after !== undefined) setStatus('gap')
        else {
          if (!TRANSIENT_OPEN_ERRORS.has(error?.code)) {
            head.current = undefined
            setMessages([])
          }
          setErrorMessage(openErrorMessage(error?.code))
          setStatus('error')
        }
      }
    )
    return () => {
      live = false
    }
  }, [chat, view, revision, group, channel.channelId])
  useLayoutEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight
  }, [messages])
  const visibleMessages = messages.filter((m) => !isTransferControlMessage(m.text))
  const channelBotIds = channel.botIds ?? []
  const channelBots = group.bots.filter((b) => channelBotIds.includes(b.botId))
  const outsideBots = group.bots.filter((b) => !channelBotIds.includes(b.botId))
  const matchedChannelBots = pending ? [] : resolveBotMentions(draft, channelBots)
  const matchedOutsideBots = pending ? [] : resolveBotMentions(draft, outsideBots)
  const activeQuery =
    !pending && canPost ? mentionQueryAt(draft, Math.min(caret, draft.length)) : null
  const filteredBots =
    activeQuery && activeQuery.start !== pickerDismissedAt
      ? channelBots.filter((b) =>
          b.name.toLowerCase().includes(activeQuery.query.trim().toLowerCase())
        )
      : []
  const pickerOpen = filteredBots.length > 0
  const selectedPickerIndex = pickerOpen ? Math.min(pickerIndex, filteredBots.length - 1) : 0
  const valid = isGroupMessageText(draft)
  const tooLong = !pending && !valid && groupMessageTooLong(draft)
  const enabled = status === 'ready' && canPost && !pending?.busy && !!(pending || valid)
  const pickBot = (bot: GroupView['group']['bots'][number]) => {
    if (!activeQuery) return
    const next = applyMention(draft, activeQuery.start, Math.min(caret, draft.length), bot.name)
    chat.edit(view, next.text)
    setCaret(next.caret)
    setPickerDismissedAt(null)
    setPickerIndex(0)
    setSentNotice(null)
    requestAnimationFrame(() => {
      composer.current?.focus()
      composer.current?.setSelectionRange(next.caret, next.caret)
    })
  }
  const canReply = canPost && !pending
  const handleReply = (sender: string, text: string) => {
    if (!canReply) return
    const quote = formatReplyQuote(sender, text)
    const current = chat.store.getState().drafts.get(chat.key(view)) ?? ''
    const next = current.trim() ? `${quote}${current}` : quote
    chat.edit(view, next)
    requestAnimationFrame(() => {
      const input = composer.current
      if (!input) return
      input.focus()
      input.setSelectionRange(next.length, next.length)
    })
  }
  return (
    <>
      <div
        ref={log}
        className="chat-transcript group-transcript"
        role="log"
        aria-label={'#' + channel.name + ' messages'}
      >
        {removed && <p className="chat-start-hint">Older messages were removed.</p>}
        {!visibleMessages.length && status === 'ready' && !removed && (
          <p className="chat-start-hint">No messages yet.</p>
        )}
        {visibleMessages.map((message, index) => {
          const senderKey = groupSenderKey(message)
          const starts = index === 0 || groupSenderKey(visibleMessages[index - 1]!) !== senderKey
          const ends =
            index === visibleMessages.length - 1 || groupSenderKey(visibleMessages[index + 1]!) !== senderKey
          // Only the message the mentions were verified against: a sequence alone may name another message.
          const marked = liveMentions?.get(message.sequence)
          const mentions =
            message.mentions ?? (marked?.messageId === message.messageId ? marked.mentions : undefined)
          return (
            <GroupMessageRow
              key={message.messageId}
              groupId={group.groupId}
              channelId={channel.channelId}
              group={group}
              message={message}
              mentions={mentions}
              botLooks={botLooks}
              starts={starts}
              ends={ends}
              canReply={canReply}
              onReply={handleReply}
            />
          )
        })}
      </div>
      <div className="group-history-actions">
        {status === 'gap' && (
          <span role="alert">Some messages are missing. Show the latest messages instead?</span>
        )}
        {status === 'error' && <span role="alert">{errorMessage}</span>}
        {status === 'loading' && <span role="status">Loading messages…</span>}
        {live === 'paused' && status !== 'loading' && <span role="status">Live updates paused.</span>}
        {live === 'full' && status !== 'loading' && (
          <span role="status">Too many Groups open for live updates. Refresh to see new messages.</span>
        )}
        <button
          className="settings-btn"
          disabled={status === 'loading'}
          onClick={() => {
            if (status === 'gap') head.current = undefined
            chat.invalidate()
          }}
        >
          <RefreshCw size={13} />
          {status === 'gap' ? 'Show latest' : status === 'error' ? 'Retry' : 'Refresh messages'}
        </button>
      </div>
      {!canPost ? (
        <p className="chat-composer-error">Only admins can post in this channel.</p>
      ) : (
        <form
          className="agent-chat-composer group-composer"
          onSubmit={(event) => {
            event.preventDefault()
            if (!enabled) return
            if (pending) {
              void chat.send(view, undefined)
              return
            }
            const mentionIds = sendMentions ? matchedChannelBots.map((b) => b.botId) : []
            if (!sendMentions && matchedChannelBots.length) {
              const names = formatMentionList(
                matchedChannelBots.map((b) => b.name),
                ''
              )
              const verb = matchedChannelBots.length === 1 ? "wasn't" : "weren't"
              setSentNotice(
                `Sent as plain text. ${names} ${verb} notified because bot mentions aren't active in this Group build yet.`
              )
            } else {
              setSentNotice(null)
            }
            setPickerDismissedAt(null)
            setPickerIndex(0)
            void chat.send(view, draft, mentionIds)
          }}
        >
          {pickerOpen && (
            <div className="group-mention-picker" role="listbox" aria-label="Mention a bot">
              {filteredBots.map((bot, index) => {
                const look = botLooks?.get(bot.botId) ?? parseWireBotLook(bot.look)
                const selected = index === selectedPickerIndex
                return (
                  <button
                    key={bot.botId}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={'group-mention-option' + (selected ? ' is-selected' : '')}
                    onMouseDown={(event) => {
                      event.preventDefault()
                      pickBot(bot)
                    }}
                  >
                    <span className="group-mention-avatar" aria-hidden>
                      {look ? (
                        <BotFace look={look} state="idle" size={18} view="head" still />
                      ) : (
                        <ChatAvatar name={bot.name} />
                      )}
                    </span>
                    <span className="group-mention-name">{bot.name}</span>
                    <span
                      className={'group-mention-dot' + (bot.online ? ' is-online' : '')}
                      aria-label={bot.online ? 'Online' : 'Offline'}
                    />
                  </button>
                )
              })}
              {!sendMentions && (
                <div className="group-mention-hint">
                  Bot mentions aren&apos;t active in this Group build yet.
                </div>
              )}
            </div>
          )}
          <textarea
            ref={composer}
            aria-label={'Message #' + channel.name}
            placeholder={'Message #' + channel.name}
            value={pending?.input.text ?? draft}
            readOnly={!!pending}
            onChange={(event) => {
              const value = event.target.value
              const nextCaret = event.target.selectionStart ?? value.length
              chat.edit(view, value)
              setCaret(nextCaret)
              setPickerDismissedAt(null)
              setPickerIndex(0)
              setSentNotice(null)
            }}
            onClick={(event) => setCaret(event.currentTarget.selectionStart ?? draft.length)}
            onKeyUp={(event) => {
              if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown' && event.key !== 'Enter') {
                setCaret(event.currentTarget.selectionStart ?? draft.length)
              }
            }}
            onKeyDown={(event) => {
              if (pickerOpen && !event.nativeEvent.isComposing) {
                if (event.key === 'ArrowDown') {
                  event.preventDefault()
                  setPickerIndex((i) => (i + 1) % filteredBots.length)
                  return
                }
                if (event.key === 'ArrowUp') {
                  event.preventDefault()
                  setPickerIndex((i) => (i - 1 + filteredBots.length) % filteredBots.length)
                  return
                }
                if (event.key === 'Enter' || event.key === 'Tab') {
                  event.preventDefault()
                  pickBot(filteredBots[selectedPickerIndex])
                  return
                }
                if (event.key === 'Escape' && activeQuery) {
                  event.preventDefault()
                  setPickerDismissedAt(activeQuery.start)
                  return
                }
              }
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                if (!pending) event.currentTarget.form?.requestSubmit()
              }
            }}
          />
          {!pending && matchedChannelBots.length > 0 && !sendMentions && (
            <p className="group-mention-notice" role="status">
              Bot mentions aren&apos;t active in this Group build yet.{' '}
              {formatMentionList(matchedChannelBots.map((b) => b.name))} will send as plain text.
            </p>
          )}
          {!pending && matchedOutsideBots.length > 0 && (
            <p className="group-mention-notice" role="status">
              {formatMentionList(
                matchedOutsideBots.map((b) => b.name),
                ''
              )}{' '}
              {matchedOutsideBots.length === 1 ? "isn't" : "aren't"} in #{channel.name}.
            </p>
          )}
          {!pending && !draft && sentNotice && (
            <p className="group-mention-notice" role="status">
              {sentNotice}
            </p>
          )}
          <div className="agent-chat-composer-controls">
            {tooLong && <span role="alert">Shorten your message to send it.</span>}
            {pending?.busy ? (
              <span role="status">Sending…</span>
            ) : pending ? (
              <>
                <span role="alert">Delivery unconfirmed. Retry with the same message.</span>
                <button type="button" className="settings-btn" onClick={() => chat.discard(view)}>
                  Dismiss
                </button>
                <button className="settings-btn ui-btn-primary" disabled={!enabled} type="submit">
                  Retry send
                </button>
              </>
            ) : (
              <button
                type="submit"
                className="chat-send-button"
                aria-label="Send message"
                disabled={!enabled}
              >
                <ArrowUp size={16} />
              </button>
            )}
          </div>
        </form>
      )}
    </>
  )
}
