import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { groupList } from '../../../shared/groupCopy'
import type { GroupMessage } from '../../../shared/groupMessages'
import type { GroupSend } from '../../../shared/groups'
import { groupLine } from '../../../shared/groupWords'
import { ChevronLeft, X } from '../../lib/icons'
import { openReplies, repliesBox, useReplies, type RepliesAt } from '../../stores/groupReplies'
import type { ProfileChat } from '../../stores/profileGroups'
import type { GroupView } from '../../stores/groupsStore'
import { DelayedLoader } from '../ui/DelayedLoader'
import { Checkbox } from '../ui/Tick'
import { AudienceLine, useChannelAudience } from './GroupAudience'
import { useAnswers } from './ChosenAnswer'
import { GroupChatComposer, GroupTranscript, ownWords, showMessageIn, useEarlierMessages, type GroupDisplayMessage } from './GroupConversation'
import { nameOrYou } from './GroupFaces'
import { useComposerFiles } from './GroupMessageFiles'
import { onPanelEscape } from './groupPanel'
import { useGroupReactions } from './GroupReactions'
import { useMessageChanges } from './MessageChanges'
import { RepliesDivider } from './RepliesLine'
import { useNewLine } from './useNewLine'
import { useRepliesRead } from './useRepliesRead'
import { useSeen } from './useSeen'
import { useShownChannel } from './useShownChannel'

/** The replies to one message, beside its channel or `over` it. Another channel closes them. What was written stays in their box. */
export function RepliesPanel({ chat, view, over, hidden }: { chat: ProfileChat; view: GroupView; over: boolean; hidden: boolean }) {
  const at = useReplies((s) => s.at)
  const here = at && at.groupId === view.group.groupId && at.channelId === view.channel.channelId
  useEffect(() => {
    if (at && !here) openReplies(undefined)
  }, [at, here])
  return here ? <Replies key={at.messageId} chat={chat} view={view} at={at} over={over} hidden={hidden} /> : null
}

const NO_PLACE = { place: () => undefined, keepPlace: () => {} }
const FAILED: Record<string, string> = { gone: 'These replies are no longer kept.', access_denied: 'You can’t open these replies any more.' }

/** What the box says before anything is written in it: whom it answers. */
function boxLabel(parent: GroupMessage | undefined, { group, channel }: GroupView): string {
  if (parent && !parent.removed) {
    const { botId, memberId } = parent
    if (!botId && memberId === group.myMemberId) return 'Add a reply'
    const writer = botId ? group.bots.find((b) => b.botId === botId) : group.members.find((m) => m.memberId === memberId)
    if (writer) return 'Reply to ' + writer.name
  }
  return 'Reply in #' + channel.name
}

function Replies({ chat, view, at, over, hidden }: { chat: ProfileChat; view: GroupView; at: RepliesAt; over: boolean; hidden: boolean }) {
  const { group, channel } = view
  const { groupId, myMemberId } = group
  const { channelId } = channel
  const { messageId: parentId, reply } = at
  const id = chat.key(view)
  const { failed, unread, retry } = useRepliesRead(chat, view, parentId, hidden)
  const copy = useShownChannel(chat, view)?.copy
  const held = copy?.lists.get(parentId)
  // While the channel starts over, what was here stays.
  const last = useRef<{ parent?: GroupMessage; messages?: readonly GroupMessage[] }>({})
  if (copy && held) last.current = { parent: copy.messages.get(parentId), messages: groupList(copy, parentId) }
  const { messages } = last.current
  const parent = copy?.messages.get(parentId) ?? last.current.parent

  const [log, setLog] = useState<HTMLElement | null>(null)
  const seen = useSeen(log)
  useEffect(() => (seen ? chat.history.show(view, parentId) : undefined), [chat, view, parentId, seen])
  const newFrom = useNewLine(messages, { me: myMemberId, unread, ready: !!messages, seen, maxRead: held?.maxRead, inReplies: true })

  const area = useRef<HTMLDivElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const focusBox = useCallback(() => (area.current?.querySelector('textarea') ?? close.current)?.focus(), [])
  // Closed, the keyboard goes on from the message it was opened at.
  useLayoutEffect(() => {
    const from = document.activeElement
    const row = from?.closest<HTMLElement>('.group-row') ?? from
    return () => {
      if (row instanceof HTMLElement && row.isConnected) row.focus({ preventScroll: true })
    }
  }, [])
  // Opened again it is the same panel, and the person wants to write in it.
  useEffect(focusBox, [at, focusBox])
  // Opened for one of them, such as the chosen answer: that one is shown, once the ones after it are read.
  const ready = !!messages
  useEffect(() => {
    if (!ready || !log || !reply) return
    let here = true
    const row = () => log.querySelector(`[data-message-id="${CSS.escape(reply)}"]`)
    const read = () => !here || !!chat.history.store.getState().channels.get(id)?.copy.messages.has(reply)
    void (row() ? Promise.resolve() : chat.history.earlier.upTo(view, parentId, read)).then(() => requestAnimationFrame(() => here && row() && showMessageIn(log, reply)))
    return () => {
      here = false
    }
    // Another state of the channel is not another wish to see it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, log, reply, at])

  const reactions = useGroupReactions(chat, view)
  const earlier = useEarlierMessages(chat, view, parentId)
  const readers = useChannelAudience(view)
  const own = useMemo(() => {
    const here = (input: GroupSend) => input.parentId === parentId
    return { shows: here, settles: here }
  }, [parentId])
  const sending = useStore(chat.outbox.store, (s) => s.channels.get(id))
  const waiting = sending?.filter((m) => own.shows(m.input) && (m.state !== 'sent' || !messages?.some((one) => one.messageId === m.messageId))).length ?? 0
  const history = useMemo(
    () => ({ head: held?.live ? copy!.head : '0', messages: messages ?? [], members: group.members, bots: group.bots }),
    [held?.live, copy, messages, group.members, group.bots]
  )
  const about = useCallback(
    (message: GroupDisplayMessage) =>
      message.alsoInChannel ? <p className="group-row-note">Also in #{channel.name}</p> : null,
    [channel.name]
  )

  const [also, setAlso] = useState(false)
  const alsoNow = useRef(also)
  alsoNow.current = also
  const box = useMemo(() => {
    const place = repliesBox(parentId)
    const key = (v: GroupView) => chat.privateKey(v, place)
    return {
      store: chat.store,
      files: chat.files,
      key,
      edit: (v: GroupView, text: string, edit?: Parameters<ProfileChat['edit']>[2]) => chat.edit(v, text, edit, place),
      async send(v: GroupView, text: string, anyway?: boolean) {
        // It is asked for every reply anew. One that stayed in the box keeps it.
        if (await chat.send(v, text, anyway, { parentId, ...(alsoNow.current ? { alsoInChannel: true } : {}) })) setAlso(false)
      }
    }
  }, [chat, parentId])
  const files = useComposerFiles(box, view)
  const changes = useMessageChanges(chat, view, copy, parentId)
  const answers = useAnswers(chat, view, copy, true)
  const lastPrompt = () => void changes.editLast(sending?.filter((m) => own.shows(m.input)))
  const canPost = !channel.adminsOnly || group.role !== 'member'
  const count = Math.max(parent?.replies?.count ?? 0, messages?.filter((m) => !m.removed).length ?? 0) + waiting
  return (
    <aside hidden={hidden} className="group-details group-replies-panel" aria-label="Replies" onKeyDown={(event) => onPanelEscape(event, () => openReplies(undefined))}>
      <header>
        <div>
          <h2>Replies</h2>
          <AudienceLine {...readers} me={myMemberId} />
        </div>
        {/* One button, wherever it stands: the keyboard stays on it when the window gets another width. */}
        <button
          ref={close}
          type="button"
          className={over ? 'group-replies-back' : 'settings-icon-btn'}
          title={over ? undefined : 'Close'}
          aria-label={over ? 'Back to #' + channel.name : 'Close replies'}
          onClick={() => openReplies(undefined)}
        >
          {over ? <><ChevronLeft size={16} aria-hidden="true" /><span>#{channel.name}</span></> : <X size={16} />}
        </button>
      </header>
      <section className="chat-conversation group-conversation">
        <ParentStrip log={log} parent={parent} view={view} />
        <GroupTranscript
          place={setLog}
          chat={{ ...NO_PLACE, outbox: chat.outbox }}
          chatKey={id}
          channel={{ groupId, channelId, name: channel.name, myMemberId }}
          history={history}
          people={group}
          busy={!messages}
          own={own}
          parent={{
            message: parent,
            after: (
              <>
                {!parent && messages && <p className="group-reply-expired">An older message that is no longer kept.</p>}
                <RepliesDivider count={count} />
                {!messages && !failed && (parent?.replies || !parent) && <DelayedLoader size="small" label="Loading replies" />}
                {failed && !messages && (
                  <div className="group-earlier">
                    <span role="alert">{FAILED[failed] ?? 'Couldn’t load the replies.'}</span>
                    {!FAILED[failed] && (
                      <button type="button" className="settings-btn" onClick={retry}>
                        Retry
                      </button>
                    )}
                  </div>
                )}
              </>
            )
          }}
          newFrom={newFrom}
          about={about}
          reactions={reactions}
          changes={changes.rows}
          answers={answers}
          earlier={earlier}
          files={chat.files}
          onLeave={focusBox}
          label={'Replies in #' + channel.name}
        />
        {canPost ? (
          <GroupChatComposer
            chat={box}
            view={view}
            composerArea={area}
            disabled={failed === 'access_denied' || failed === 'gone'}
            label={boxLabel(parent, view)}
            said={() => [...(copy ? groupList(copy) : []), ...(parent ? [parent] : []), ...history.messages]}
            lastPrompt={lastPrompt}
            files={files}
            actions={
              // A click leaves the keyboard in the box, where Enter sends.
              <label className="group-also" onMouseDown={(event) => event.preventDefault()} title={`Everyone who reads #${channel.name} sees it among the channel’s messages too`}>
                <Checkbox checked={also} onChange={(event) => setAlso(event.target.checked)} />
                <span>Also in #{channel.name}</span>
              </label>
            }
          />
        ) : (
          <p className="chat-composer-error">Only admins can post in this channel.</p>
        )}
      </section>
    </aside>
  )
}

/** While the message itself is out of sight: who asked what, in one line over the replies. It leads back to it. */
function ParentStrip({ log, parent, view }: { log: HTMLElement | null; parent?: GroupMessage; view: GroupView }) {
  const [away, setAway] = useState(false)
  const messageId = parent?.messageId
  useEffect(() => {
    const row = messageId && log?.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`)
    if (!row || typeof IntersectionObserver === 'undefined') return setAway(false)
    const watch = new IntersectionObserver((changes) => setAway(!changes.at(-1)!.isIntersecting), { root: log })
    watch.observe(row)
    return () => watch.disconnect()
  }, [log, messageId])
  if (!away || !log || !parent || parent.removed) return null
  const show = () => {
    // This line goes once the message is there: the keyboard goes on from the message.
    log.querySelector<HTMLElement>('.group-row')?.focus({ preventScroll: true })
    showMessageIn(log, messageId)
  }
  return (
    <button type="button" className="group-parent-strip" title="Go to the message" onClick={show}>
      <strong>{nameOrYou(parent, view.group)}</strong>
      <span dir="auto">{groupLine(ownWords(parent))}</span>
    </button>
  )
}
