/** @jsxRuntime automatic */
import { useEffect, useLayoutEffect, useRef } from 'react'
import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import type { GroupSend } from '../../../src/shared/groups'
import { ChatAvatar } from '../../../src/renderer/components/chats/ChatsSidebar'
import { ChatWorkspace } from '../../../src/renderer/components/chats/ChatWorkspace'
import { GroupChatComposer, GroupTranscript, type GroupDisplayMessage } from '../../../src/renderer/components/groups/GroupConversation'
import { GroupWorkspace } from '../../../src/renderer/components/groups/GroupWorkspace'
import { Checkbox } from '../../../src/renderer/components/ui/Tick'
import { ArrowLeft, Reply, X } from '../../../src/renderer/lib/icons'
import { createGroupOutbox } from '../../../src/renderer/stores/groupOutbox'
import { useGroupsStore, type GroupView } from '../../../src/renderer/stores/groupsStore'
import type { ProfileChat, ReadingPlace } from '../../../src/renderer/stores/profileGroups'
import { QUESTION, type atlasChat, type SampleMessage } from './chat'
import './replies.css'

/**
 * Replies under a message, in the sample chat only: the app has none, and Spaces carries none. The messages, the box and
 * the sending are the app's own; which message has replies, the panel and "Also send to channel" are kept here.
 */

type Channel = { groupId: string; channelId: string }
type ConversationState = ReturnType<ProfileChat['store']['getState']>
const sameChannel = (a: Channel, b: Channel | null | undefined) => a.groupId === b?.groupId && a.channelId === b.channelId
const counted = (n: number) => (n === 1 ? '1 reply' : n + ' replies')

/** One message and the replies under it, with a draft, an outbox and a reading place of their own. */
function createThread(sample: ReturnType<typeof atlasChat>, channel: Channel, parent: SampleMessage, replies: readonly SampleMessage[]) {
  const id = [channel.groupId, channel.channelId, parent.messageId].join('/')
  const conversation = createStore<ConversationState>(() => ({ drafts: new Map(), notKept: new Map(), history: new Map(), liveMentions: new Map(), revision: 0, live: 'on' }))
  // Counted from the question, which has another place in the channel.
  const store = createStore(() => ({ messages: [parent, ...replies].map((m, i) => ({ ...m, sequence: String(i + 1) })), also: false }))
  let arrived = store.getState().messages
  let place: ReadingPlace | undefined
  const both = new Set<string>()
  const outbox = createGroupOutbox({
    online: () => true,
    send: (message: GroupSend) =>
      sample.take(message, () => {
        const { text, clientMessageId } = message
        const sequence = String(arrived.length + 1)
        const messageId = `${parent.messageId}-reply-${sequence}`
        const memberId = sample.me(channel.groupId)
        arrived = [...arrived, { messageId, sequence, memberId, text, ...(sample.dated ? { at: new Date().toISOString() } : {}) }]
        if (both.delete(clientMessageId)) sample.post(channel.groupId, channel.channelId, text, parent.messageId)
        return { messageId, sequence }
      }),
    sent() {
      store.setState({ messages: arrived })
      // The open channel is read again, as after word of a new message.
      useGroupsStore.getState().chat?.invalidate()
    },
    denied() {},
    failed() {}
  })
  const chat: Pick<ProfileChat, 'store' | 'outbox' | 'key' | 'place' | 'keepPlace' | 'edit' | 'send'> = {
    store: conversation,
    outbox,
    key: () => id,
    place: () => place,
    keepPlace: (at) => {
      place = at
    },
    edit: (_view, text) => conversation.setState({ drafts: new Map(text ? [[id, text]] : []) }),
    send(_view, text) {
      const clientMessageId = crypto.randomUUID().replaceAll('-', '')
      if (store.getState().also) both.add(clientMessageId)
      conversation.setState({ drafts: new Map() })
      store.setState({ also: false })
      outbox.add(id, { ...channel, clientMessageId, text, mentions: [] })
    }
  }
  return { id, channel, parent, store, chat }
}
type Thread = ReturnType<typeof createThread>

/** The replies in the sample: those to Sam's question in #design. */
export function sampleReplies(sample: ReturnType<typeof atlasChat>, replies: readonly SampleMessage[]) {
  const design = { groupId: 'atlas', channelId: 'design' }
  const parent = sample.messages(design.groupId, design.channelId).find((m) => m.text === QUESTION)!
  const threads = [createThread(sample, design, parent, replies)]
  return {
    shown: createStore(() => ({ thread: undefined as Thread | undefined })),
    of: ({ messageId, replyTo }: SampleMessage, channel: Channel) =>
      threads.find((t) => sameChannel(t.channel, channel) && t.parent.messageId === (replyTo ?? messageId))
  }
}
type Replies = ReturnType<typeof sampleReplies>

/** Under a message with replies: who wrote some, and how many. Under a reply also sent here: what it replies to. */
function RepliesLink({ thread, message, view, open, onToggle }: { thread: Thread; message: SampleMessage; view: GroupView; open: boolean; onToggle(from: HTMLElement): void }) {
  const messages = useStore(thread.store, (s) => s.messages)
  const name = (id: string) => view.group.members.find((m) => m.memberId === id)?.name ?? 'Former member'
  const replies = messages.slice(1)
  const people = [...new Set(replies.map((m) => m.memberId))].slice(-3)
  return (
    <button type="button" className="sample-replies-link" aria-expanded={open} onClick={(event) => onToggle(event.currentTarget)}>
      {message.replyTo ? (
        <>
          <Reply size={13} aria-hidden="true" />
          <span>
            Reply to {name(thread.parent.memberId)}: {thread.parent.text}
          </span>
        </>
      ) : (
        <>
          <span className="sample-replies-people" aria-hidden="true">
            {people.map((id) => (
              <ChatAvatar key={id} name={name(id)} />
            ))}
          </span>
          <span>{counted(replies.length)}</span>
        </>
      )}
    </button>
  )
}

function RepliesPanel({ thread, view, onClose }: { thread: Thread; view: GroupView; onClose(): void }) {
  const { group, channel } = view
  const { messages, also } = useStore(thread.store)
  const composerArea = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const box = composerArea.current?.querySelector('textarea')
    box?.focus()
    box?.setSelectionRange(box.value.length, box.value.length)
  }, [thread])
  const back = 'Back to #' + channel.name
  return (
    <aside
      className="group-details sample-replies"
      aria-label="Replies"
      onKeyDown={(event) => {
        // An open emoji picker closes first.
        if (event.key !== 'Escape' || event.defaultPrevented || event.currentTarget.querySelector('[aria-haspopup][aria-expanded="true"]')) return
        event.stopPropagation()
        onClose()
      }}
    >
      <header>
        <button className="settings-icon-btn sample-replies-back" title={back} aria-label={back} onClick={onClose}>
          <ArrowLeft size={16} />
        </button>
        <h2>Replies</h2>
        <button className="settings-icon-btn sample-replies-close" title="Close" aria-label="Close replies" onClick={onClose}>
          <X size={16} />
        </button>
      </header>
      <section className="chat-conversation group-conversation">
        <GroupTranscript
          chat={thread.chat}
          chatKey={thread.id}
          channel={{ groupId: group.groupId, channelId: thread.id, name: channel.name, myMemberId: group.myMemberId }}
          history={{ head: messages.at(-1)!.sequence, messages, members: group.members, bots: group.bots }}
          label="Replies"
          under={(message) =>
            message.messageId === thread.parent.messageId && <div className="sample-replies-count">{counted(messages.length - 1)}</div>
          }
        />
        <GroupChatComposer chat={thread.chat} view={view} composerArea={composerArea} disabled={false} label="Reply" />
        <label className="sample-replies-also">
          <Checkbox checked={also} onChange={(event) => thread.store.setState({ also: event.target.checked })} />
          Also send to #{channel.name}
        </label>
      </section>
    </aside>
  )
}

const transcript = () => document.querySelector<HTMLElement>('.group-workspace > .chat-conversation .group-transcript')

/** The app's own Group page with replies beside the channel. Another channel or Channel info closes them. */
export function ReplyWorkspace({ replies }: { replies: Replies }) {
  const inGroup = useGroupsStore((s) => s.connected && !!s.target)
  const view = useGroupsStore((s) => s.view)
  const chat = useGroupsStore((s) => s.chat)
  const thread = useStore(replies.shown, (s) => s.thread)
  const opener = useRef<HTMLElement | null>(null)
  /** Where the channel was being read, before the panel changes its width or, in a narrow window, covers it. */
  const reading = useRef<{ at: ReadingPlace | undefined } | undefined>(undefined)
  const show = (next: Thread | undefined) => {
    if (transcript()?.clientHeight) reading.current = { at: chat?.place() }
    replies.shown.setState({ thread: next })
  }
  const close = () => {
    show(undefined)
    requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }))
  }
  const toggle = (next: Thread, from: HTMLElement) => {
    if (thread === next) return close()
    opener.current = from
    useGroupsStore.getState().show(null)
    show(next)
  }
  useLayoutEffect(() => {
    const log = transcript()
    if (!log?.clientHeight || !reading.current) return
    const { at } = reading.current
    const row = at && log.querySelector(`[data-row="${CSS.escape(at.messageId)}"]`)
    if (row) log.scrollTop += row.getBoundingClientRect().top - log.getBoundingClientRect().top - at.offset
    else if (!at) log.scrollTop = log.scrollHeight
  }, [thread])
  useEffect(
    () =>
      useGroupsStore.subscribe(({ target, panel }) => {
        const open = replies.shown.getState().thread
        if (!open || (!panel && sameChannel(open.channel, target))) return
        // Channel info takes the panel's place: the channel is read on from where it is now.
        if (sameChannel(open.channel, target) && transcript()?.clientHeight) reading.current = { at: useGroupsStore.getState().chat?.place() }
        replies.shown.setState({ thread: undefined })
      }),
    [replies]
  )
  if (!inGroup) return <ChatWorkspace />
  const under = (message: GroupDisplayMessage) => {
    const found = view && replies.of(message, { groupId: view.group.groupId, channelId: view.channel.channelId })
    return found && <RepliesLink thread={found} message={message} view={view} open={thread === found} onToggle={(from) => toggle(found, from)} />
  }
  return <GroupWorkspace under={under} beside={thread && view && <RepliesPanel key={thread.id} thread={thread} view={view} onClose={close} />} />
}
