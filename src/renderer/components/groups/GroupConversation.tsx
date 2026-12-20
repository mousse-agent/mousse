import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { useStore } from 'zustand'
import { BOT_COLOUR_HEX, normalizeBotLook, type BotLook } from '../../../shared/bots/personal/look'
import { isGroupMessageText, groupMessageTooLong, type GroupPage } from '../../../shared/groups'
import { ArrowUp, RefreshCw } from '../../lib/icons'
import type { ProfileChat } from '../../stores/profileGroups'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { BotFace } from '../bots/face/BotFace'
import { ChatAvatar } from '../chats/ChatsSidebar'
import { parseWireBotLook } from './groupBotLooks'
import '../../styles/botTag.css'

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
  const [messages, setMessages] = useState<GroupPage['messages']>([])
  const [status, setStatus] = useState<'loading' | 'ready' | 'gap' | 'error'>('loading')
  const [errorMessage, setErrorMessage] = useState('Could not load messages.')
  // Retention removed messages before the first one shown here.
  const [removed, setRemoved] = useState(false)
  const head = useRef<string | undefined>(undefined)
  const log = useRef<HTMLDivElement>(null)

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
  const valid = isGroupMessageText(draft)
  const tooLong = !pending && !valid && groupMessageTooLong(draft)
  const enabled = status === 'ready' && canPost && !pending?.busy && !!(pending || valid)
  return (
    <>
      <div
        ref={log}
        className="chat-transcript"
        role="log"
        aria-label={'#' + channel.name + ' messages'}
      >
        {removed && <p className="chat-start-hint">Older messages were removed.</p>}
        {!visibleMessages.length && status === 'ready' && !removed && (
          <p className="chat-start-hint">No messages yet.</p>
        )}
        {visibleMessages.map((message) => {
          const senderBot = message.botId
            ? group.bots.find((b) => b.botId === message.botId)
            : undefined
          const sender = message.botId
            ? (senderBot?.name ?? 'Former bot')
            : (group.members.find((m) => m.memberId === message.memberId)?.name ?? 'Former member')
          const senderLook = message.botId
            ? (botLooks?.get(message.botId) ?? parseWireBotLook(senderBot?.look))
            : undefined
          // Only the message the mentions were verified against: a sequence alone may name another message.
          const marked = liveMentions?.get(message.sequence)
          const mentions =
            message.mentions ?? (marked?.messageId === message.messageId ? marked.mentions : undefined)
          return (
            <article key={message.messageId} className="chat-participant-message">
              {senderLook ? (
                <BotFace look={senderLook} state="idle" size={34} view="head" still />
              ) : (
                <ChatAvatar name={sender} />
              )}
              <div className="chat-participant-message-body">
                <div className="chat-message-meta">
                  <strong>{sender}</strong>
                </div>
                <div style={{ whiteSpace: 'pre-wrap' }} dir="auto">
                  {message.text}
                </div>
                {!!mentions?.length && (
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
                )}
              </div>
            </article>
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
          className="agent-chat-composer"
          onSubmit={(event) => {
            event.preventDefault()
            if (!enabled) return
            void chat.send(view, pending ? undefined : draft)
          }}
        >
          <textarea
            aria-label={'Message #' + channel.name}
            placeholder={'Message #' + channel.name}
            value={pending?.input.text ?? draft}
            readOnly={!!pending}
            onChange={(event) => chat.edit(view, event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                if (!pending) event.currentTarget.form?.requestSubmit()
              }
            }}
          />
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
