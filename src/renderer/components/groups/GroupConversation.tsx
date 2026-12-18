import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { isGroupMessageText, groupMessageTooLong, type GroupPage } from '../../../shared/groups'
import { ArrowUp, RefreshCw } from '../../lib/icons'
import type { ProfileChat } from '../../stores/profileGroups'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { ChatAvatar } from '../chats/ChatsSidebar'

export function GroupConversation({ chat, view }: { chat: ProfileChat; view: GroupView }) {
  const { channel, group } = view
  const canPost = !channel.adminsOnly || group.role !== 'member'
  const pending = useStore(chat.store, (s) => s.pending.get(chat.key(view)))
  const revision = useStore(chat.store, (s) => s.revision)
  const live = useStore(chat.store, (s) => s.live)
  const liveMentions = useStore(chat.store, (s) => s.liveMentions.get(chat.key(view)))
  const draft = useStore(chat.store, (s) => s.drafts.get(chat.key(view)) ?? '')
  const [messages, setMessages] = useState<GroupPage['messages']>([])
  const [status, setStatus] = useState<'loading' | 'ready' | 'gap' | 'error'>('loading')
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
        if (error?.code === 'access_denied' || error?.code === 'trust_failed') {
          chat.forgetDrafts(group, channel.channelId)
          const groups = useGroupsStore.getState()
          groups.leave()
          void groups.refresh()
          return
        }
        if (error?.code === 'limit' && after !== undefined) setStatus('gap')
        else {
          head.current = undefined
          setMessages([])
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
        {!messages.length && status === 'ready' && !removed && (
          <p className="chat-start-hint">No messages yet.</p>
        )}
        {messages.map((message) => {
          const sender =
            group.members.find((m) => m.memberId === message.memberId)?.name ?? 'Former member'
          // Only the message the mentions were verified against: a sequence alone may name another message.
          const marked = liveMentions?.get(message.sequence)
          const mentions = marked?.messageId === message.messageId ? marked.mentions : undefined
          return (
            <article key={message.messageId} className="chat-participant-message">
              <ChatAvatar name={sender} />
              <div className="chat-participant-message-body">
                <div className="chat-message-meta">
                  <strong>{sender}</strong>
                </div>
                <div style={{ whiteSpace: 'pre-wrap' }} dir="auto">
                  {message.text}
                </div>
                {!!mentions?.length && (
                  <span className="chat-network-mentions">
                    {mentions
                      .map(
                        (id) =>
                          group.bots.find((b) => b.botId === id)?.name ??
                          group.members.find((m) => m.memberId === id)?.name ??
                          id
                      )
                      .join(', ')}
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
        {status === 'error' && <span role="alert">Could not load messages.</span>}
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
