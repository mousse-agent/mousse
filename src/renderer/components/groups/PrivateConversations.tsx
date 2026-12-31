import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { joinGroupHistory, type GroupHistory } from '../../../shared/groupHistory'
import type { ApprovalCard, GroupAudience, GroupReplier, GroupRequest, PrivateConversation, PrivateWith } from '../../../shared/groupPermissions'
import { ArrowLeft, Lock, UserPlus, X } from '../../lib/icons'
import { changePermissions, isRefusal, permissionCall, permissionsChanged, useApprovals, useGroupRead, useMessagesIn, useOffered, usePrivateHere, usePrivateList } from '../../stores/groupPermissions'
import type { GroupView } from '../../stores/groupsStore'
import { keepDrafts, swapDraft, takeOverDrafts, useOtherDrafts } from '../../stores/privateDrafts'
import { forgetChanged, openPrivate, privateChat, startPrivate, usePrivate } from '../../stores/privateConversations'
import { pageHidden, type ProfileChat } from '../../stores/profileGroups'
import { ComposerNotice } from '../ComposerNotice'
import { DelayedLoader } from '../ui/DelayedLoader'
import { AudienceLine, PrivateReaders, ReaderRows, useServerAway } from './GroupAudience'
import { because, readerWords } from './readerWords'
import { GroupApprovalCard } from './GroupApprovalCard'
import { formatReplyQuote, GroupChatComposer, GroupTranscript, lastOwnWords, type ComposerPrivacy, type GroupDisplayMessage, type UnderMessage } from './GroupConversation'
import { GroupMessageText } from './GroupMessageText'
import { GroupRequestLine } from './GroupRequestLine'
import { GroupBotFace, PersonFace } from './GroupFace'
import { canSendText, draftReply, draftText, draftTo, selectedIds, channelBots, type GroupReply } from './groupMentions'
import { CANT_CONFIRM, NOT_AVAILABLE, refusedWords } from './groupNotices'
import { onPanelEscape } from './groupPanel'
import { PrivatePeople } from './PrivatePeople'

const never = () => () => {}
const NOBODY: PrivateWith = { memberIds: [], botIds: [] }
const NO_REQUESTS: GroupRequest[] = []
const names = (list: readonly { memberId: string; name: string }[]) =>
  list.length < 2 ? (list[0]?.name ?? '') : `${list.slice(0, -1).map((r) => r.name).join(', ')} and ${list.at(-1)!.name}`

/** Who came or went since the person last saw the readers: what they are asked about before the words go out. */
function changedWords(before: GroupAudience, now: GroupAudience): string {
  const added = now.readers.filter((r) => !before.readers.some((b) => b.memberId === r.memberId))
  if (!added.length) return 'The readers changed. Nothing was sent.'
  const who = names(added)
  return `${who} ${added.length === 1 ? 'was' : 'were'} added. Nothing was sent. ${who} would read this too.`
}
const changedNotice = (before: GroupAudience, now: GroupAudience | undefined, send: () => void, keep: () => void): ReactNode =>
  now && now.version !== before.version ? (
    <ComposerNotice
      tone="warning"
      wrap
      title={changedWords(before, now)}
      actions={[
        { label: 'Keep as draft', onClick: keep },
        { label: 'Send', primary: true, onClick: send }
      ]}
    />
  ) : null

/**
 * The lock of a box that starts a private conversation: the channel's own box, or the one under a message (`under`).
 * Who would read it is asked for again with every person and bot chosen, and only an answer for exactly those can send.
 */
export function useNewPrivate(chat: ProfileChat, view: GroupView, under?: string): ComposerPrivacy | undefined {
  const { group, channel } = view
  const { groupId, myMemberId } = group
  const { channelId } = channel
  const offers = useOffered(groupId)
  const offered = offers('groups.private.start') && offers('groups.private.preview')
  const has = usePrivateHere(groupId)
  const place = under === undefined ? undefined : 'under:' + under
  const id = place === undefined ? chat.key(view) : chat.privateKey(view, place)
  const draft = useStore(chat.store, (s) => s.drafts.get(id))
  const to = draftTo(draft)
  const text = draft === undefined ? '' : draftText(draft)
  const mentioned = to && draft !== undefined ? [...selectedIds(draft, channelBots(view))] : []
  // A bot mentioned in the words is asked too, so it reads them.
  const chosen = to && { memberIds: [...to.memberIds].sort(), botIds: [...new Set([...to.botIds, ...mentioned])].sort() }
  const someone = !!chosen && chosen.memberIds.length + chosen.botIds.length > 0
  const away = useServerAway()
  const { value: asked, failed, reload } = useGroupRead(
    'groups.private.preview',
    offered && someone ? { groupId, channelId, ...chosen, ...(under === undefined ? {} : { under }) } : undefined
  )
  const audience = away ? undefined : asked
  const [sending, setSending] = useState(false)
  const [problem, setProblem] = useState('')
  const [opening, setOpening] = useState(false)
  const changed = usePrivate((s) => s.changed.get(id))
  useEffect(() => setProblem(''), [text, id])
  useEffect(() => setOpening(false), [id])
  // A lock closed by an earlier version of what is offered stays closed: such words never go to the channel.
  if (!offered && !to) return undefined

  async function send() {
    if (!offered || !to || !chosen || !someone || !audience || audience.unconfirmed || sending || !canSendText(text, draftReply(draft))) return
    setSending(true)
    setProblem('')
    forgetChanged(id)
    const done = await startPrivate(chat, view, id, { to: chosen, audience, under })
    setSending(false)
    if ('conversation' in done) openPrivate({ groupId, channelId, conversationId: done.conversation.conversationId })
    else if ('unknown' in done) setProblem(CANT_CONFIRM)
    else if ('refused' in done) setProblem(refusedWords(done.refused))
  }
  const unlock = () => {
    setOpening(false)
    forgetChanged(id)
    chat.lock(view, undefined, place)
  }
  const everyone = channel.isGeneral ? 'Everyone in the Group' : `Everyone in #${channel.name}`
  return {
    closed: !!to,
    // The one under a message is always private.
    toggle:
      under !== undefined
        ? undefined
        : () => (!to ? chat.lock(view, NOBODY) : text.trim() ? setOpening(true) : unlock()),
    ready: offered && someone && !!audience && !audience.unconfirmed && !sending,
    sending,
    send: () => void send(),
    readers: to && (
      <div className="group-private-to">
        {!offered ? (
          // Words written behind the lock stay behind it, wherever they can't go now.
          <p className="group-private-readers">
            <Lock size={13} aria-hidden="true" />
            <span role="status">{has === 'no' ? 'Private conversations aren’t available in this Group. This stays here and isn’t sent.' : 'Can’t check who would read this right now.'}</span>
          </p>
        ) : !someone ? (
          <p className="group-private-readers">
            <Lock size={13} aria-hidden="true" />
            <span>Choose who this is for, or mention a bot.</span>
          </p>
        ) : audience && !audience.unconfirmed ? (
          <PrivateReaders audience={audience} me={myMemberId} />
        ) : (
          <p className="group-private-readers">
            <Lock size={13} aria-hidden="true" />
            <span role="status">{away || failed || audience?.unconfirmed ? 'Can’t check who would read this right now.' : 'Checking who would read this…'}</span>
            {(failed || audience?.unconfirmed) && (
              <button type="button" className="group-approval-quiet" onClick={reload}>
                Try again
              </button>
            )}
          </p>
        )}
        {has !== 'no' && <PrivatePeople view={view} to={to} mentioned={mentioned} disabled={sending} onChange={(next) => chat.lock(view, next, place)} />}
      </div>
    ),
    notices: (
      <>
        {opening && to && (
          <ComposerNotice
            tone="warning"
            wrap
            title={`${everyone} will be able to read this.`}
            actions={[
              { label: 'Keep private', onClick: () => setOpening(false) },
              { label: 'Unlock', primary: true, onClick: unlock }
            ]}
          />
        )}
        {problem && <ComposerNotice tone="error" wrap title={problem} />}
        <OtherDraft chat={chat} view={view} id={id} />
        {changed && !opening && changedNotice(changed.before, audience, () => void send(), () => forgetChanged(id))}
      </>
    )
  }
}

/** Keeps this channel's locked drafts in step with the person's other devices, where the service keeps them. */
export function useKeptDrafts(chat: ProfileChat, view: GroupView) {
  const { groupId } = view.group
  const { channelId } = view.channel
  const offers = useOffered(groupId)
  const on = offers('groups.private.drafts.list') && offers('groups.private.drafts.save')
  const { value } = useGroupRead('groups.private.drafts.list', on ? { groupId, channelId } : undefined, useMessagesIn(groupId))
  const ready = useStore(chat.store, (s) => s.owner !== undefined && !s.holding)
  useEffect(() => {
    if (on) keepDrafts(chat, groupId, true)
  }, [chat, groupId, on])
  useEffect(() => {
    if (value && ready) takeOverDrafts(chat, view, value.drafts)
  }, [chat, view, value, ready])
}

/** What the person wrote in this box on another device, when both had to be kept. */
function OtherDraft({ chat, view, id }: { chat: ProfileChat; view: GroupView; id: string }) {
  const other = useOtherDrafts((s) => s.others.get(id)?.[0])
  const box = useStore(chat.store, (s) => s.drafts.get(id))
  // Open words are never taken out of their box for private ones.
  if (!other || (box !== undefined && id === chat.key(view) && !draftTo(box) && draftText(box).trim())) return null
  return (
    <ComposerNotice
      tone="info"
      title="You wrote something else here on another device."
      detail={other.draft.text}
      actions={[{ label: 'Show it', title: 'What is in the box now is kept too', onClick: () => void swapDraft(chat, view, id, other) }]}
    />
  )
}

const MOST_FACES = 3
/** Who replied, each once: a few faces, one over the other, and how many more there are. */
function Repliers({ repliers, group }: { repliers: GroupReplier[]; group: GroupView['group'] }) {
  const idOf = (r: GroupReplier) => (r.botId === undefined ? r.memberId : 'bot:' + r.botId)
  const each = [...new Map(repliers.map((r) => [idOf(r), r])).values()]
  const shown = each.length > MOST_FACES + 1 ? each.slice(0, MOST_FACES) : each
  return (
    <span className="group-replies-faces" aria-hidden="true">
      {shown.map((r) => {
        const bot = r.botId === undefined ? undefined : group.bots.find((b) => b.botId === r.botId)
        const name = r.botId === undefined ? (group.members.find((m) => m.memberId === r.memberId)?.name ?? 'Former member') : (bot?.name ?? 'Former bot')
        return (
          <span key={idOf(r)} title={name}>
            {r.botId === undefined ? <PersonFace person={{ memberId: r.memberId, name }} /> : <GroupBotFace bot={bot ?? { botId: r.botId }} size={18} />}
          </span>
        )
      })}
      {each.length > shown.length && <small>+{each.length - shown.length}</small>}
    </span>
  )
}

/**
 * Under a message: the private conversations about it that this person can open now, each as one branch. Others see
 * nothing, not even a gap. How many replies there are and whose is what the service says: never what is loaded here.
 */
function PrivateReplies({ conversations, open, group }: { conversations: PrivateConversation[]; open?: string; group: GroupView['group'] }) {
  return conversations.map(({ groupId, channelId, conversationId, count, unread, repliers }) => (
    <button
      key={conversationId}
      type="button"
      className="group-replies"
      aria-expanded={open === conversationId}
      onClick={() => openPrivate(open === conversationId ? undefined : { groupId, channelId, conversationId })}
    >
      <Repliers repliers={repliers!} group={group} />
      <span className="group-replies-count">{count === 1 ? '1 reply' : `${count.toLocaleString()} replies`}</span>
      {unread > 0 && <small aria-label={`${unread} unread`}>{unread} new</small>}
      <Lock size={13} role="img" aria-label="Private" />
      <span className="group-replies-open">{open === conversationId ? 'Close' : 'Open'}</span>
    </button>
  ))
}

/**
 * What goes under the messages of one conversation: its private conversations, where a request stands, and the card that
 * waits for this person. `rest`: the cards whose message is not on screen, so none is missed.
 */
export function useUnderMessages(view: GroupView, conversationId: string | undefined, shown: readonly { messageId: string }[] | undefined, ask?: Asking, chat?: ProfileChat) {
  const { groupId, myMemberId } = view.group
  const { channelId } = view.channel
  const offers = useOffered(groupId)
  const at = usePrivate((s) => s.at)
  const lists = offers('groups.private.list')
  const { conversations, failed, behind } = usePrivateList(groupId, channelId, lists)
  // What can't be confirmed as this person's to open now is not shown: neither that it is there, nor how much is in it.
  const away = useServerAway()
  const listed = away || failed || behind ? undefined : conversations
  const { value: asked } = useGroupRead('groups.requests.list', offers('groups.requests.list') ? { groupId, channelId, conversationId } : undefined, useMessagesIn(groupId))
  const { cards } = useApprovals()
  // A private draft under a message is found where it was begun. Nothing is looked for where none can be.
  const drafts = useSyncExternalStore(chat?.store.subscribe ?? never, () => chat?.store.getState().drafts)
  const begun = (messageId: string) => {
    const draft = ask && chat && at?.under !== messageId && drafts?.get(chat.privateKey(view, 'under:' + messageId))
    return !!draft && !!draftText(draft).trim()
  }
  const mine = useMemo(
    () => cards.filter((c) => c.groupId === groupId && c.channelId === channelId && c.conversationId === conversationId),
    [cards, groupId, channelId, conversationId]
  )
  const requests = asked?.requests ?? NO_REQUESTS
  const card = useCallback(
    (c: ApprovalCard) => (
      <GroupApprovalCard
        key={c.approvalId}
        card={c}
        me={myMemberId}
        botName={view.group.bots.find((b) => b.botId === c.botId)?.name ?? 'Your bot'}
      />
    ),
    [myMemberId, view.group.bots]
  )
  const under: UnderMessage = useCallback(
    (message: GroupDisplayMessage) => {
      const { messageId, mark } = message
      // An answer that was given privately is the branch it is in.
      const states = requests.filter((r) => r.messageId === messageId && !(lists && r.notice === 'answered_privately'))
      const waiting = mine.filter((c) => (c.state === 'today' ? c.sentAs === messageId : c.messageId === messageId))
      const by = mark?.okBy && view.group.members.find((m) => m.memberId === mark.okBy)?.name
      const draft = begun(messageId)
      if (!states.length && !waiting.length && !by && !draft) return null
      return (
        <div className="group-under">
          {by && <p className="group-mark">Sent with {mark!.okBy === myMemberId ? 'your' : `${by}’s`} OK</p>}
          {draft && (
            <button type="button" className="group-private-link" onClick={() => openPrivate({ groupId, channelId, under: messageId })}>
              <Lock size={13} aria-hidden="true" />
              <span>Private draft</span>
            </button>
          )}
          {states.map((request) => (
            <GroupRequestLine
              key={request.requestId}
              request={request}
              group={view.group}
              me={myMemberId}
              onOpen={(id) => openPrivate({ groupId, channelId, conversationId: id })}
              onAskOwner={ask && ((memberId) => ask(messageId, { memberIds: [memberId], botIds: [] }))}
              onAskPrivately={ask && ((botId) => ask(messageId, { memberIds: [], botIds: [botId] }))}
            />
          ))}
          {waiting.map(card)}
        </div>
      )
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `begun` reads `drafts`, `at` and `view`.
    [lists, requests, mine, at, view, myMemberId, groupId, channelId, card, ask, drafts, chat]
  )
  const rest = mine.filter(
    (c) => c.state !== 'today' && !shown?.some((m) => m.messageId === c.messageId) && (c.state === 'open' || c.state === 'nothing' || c.state === 'void' || c.state === 'sending')
  )
  const replies: UnderMessage = useCallback(
    ({ messageId }) => {
      const here = listed?.filter((c) => c.under === messageId && c.count > 0 && c.repliers?.length) ?? []
      return here.length ? <PrivateReplies conversations={here} open={at?.conversationId} group={view.group} /> : null
    },
    [listed, at, view.group]
  )
  return { under, replies, rest: rest.length ? <div className="group-under group-under-rest">{rest.map(card)}</div> : null }
}
export type Asking = (messageId: string, to: PrivateWith) => void

/** Opens the box under a message. The author of that message is not told. */
export function useAskPrivately(chat: ProfileChat | null, view: GroupView): Asking | undefined {
  const { groupId } = view.group
  const { channelId } = view.channel
  const offers = useOffered(groupId)
  const offered = !!chat && offers('groups.private.start') && offers('groups.private.preview')
  const ask = useCallback<Asking>(
    (under, to) => {
      const id = chat!.privateKey(view, 'under:' + under)
      // What was begun there goes on, with whoever is asked now.
      const before = draftTo(chat!.store.getState().drafts.get(id))
      const all = (a: string[], b: string[] = []) => [...new Set([...b, ...a])]
      chat!.lock(view, { memberIds: all(to.memberIds, before?.memberIds), botIds: all(to.botIds, before?.botIds) }, 'under:' + under)
      openPrivate({ groupId, channelId, under })
    },
    [chat, view, groupId, channelId]
  )
  return offered ? ask : undefined
}

/**
 * Goes to the private conversation with one person: the one there is with nobody else, or the channel's box with its lock
 * closed for them. Nothing where neither can be.
 */
export function useMessagePerson(chat: ProfileChat | null, view: GroupView, memberId: string): (() => void) | undefined {
  const { group, channel } = view
  const { groupId, myMemberId } = group
  const { channelId } = channel
  const offers = useOffered(groupId)
  const here = usePrivateHere(groupId)
  const other = memberId !== myMemberId && here === 'yes'
  const { conversations } = usePrivateList(groupId, channelId, other)
  // Not before it is known whether there is one: a second would be begun.
  if (!chat || !other || !conversations) return undefined
  const there = conversations.find(({ under, audience: { readers, bots } }) => {
    const others = readers.filter((r) => r.memberId !== myMemberId)
    // Who reads along because of an office is there with anybody, also when it is the one to write to.
    return under === undefined && !bots.length && others.some((r) => r.memberId === memberId) && others.every((r) => r.memberId === memberId || because(r, bots))
  })
  if (there) return () => openPrivate({ groupId, channelId, conversationId: there.conversationId })
  const canPost = !channel.adminsOnly || group.role !== 'member'
  // While it is asked again what works here, the box says so itself, and goes on after.
  const refused = offers('groups.private.list') && !(offers('groups.private.start') && offers('groups.private.preview'))
  if (!canPost || refused) return undefined
  return () => {
    const draft = chat.store.getState().drafts.get(chat.key(view))
    // Words that were begun privately go on, with this person too: the line above the box names every reader.
    const before = draft !== undefined && draftText(draft).trim() ? draftTo(draft) : undefined
    openPrivate(undefined)
    chat.lock(view, { memberIds: [...new Set([...(before?.memberIds ?? []), memberId])], botIds: before?.botIds ?? [] })
    // The box may only just be back, from behind the settings.
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.group-workspace > .group-conversation .group-input-area textarea')?.focus())
  }
}

/** Set on the page while a full dialog is over it (`coverMotion`). */
const DIALOG = 'data-motion-foreground-active'
/**
 * Whether `place` can be seen. It stays mounted while the window is hidden, and behind another page or a dialog: the page
 * around it is then `hidden`, `inert` or not displayed (`KeepMounted`, App).
 */
function useSeen(place: HTMLElement | null): boolean {
  const watch = useCallback((changed: () => void) => {
    const covered = new MutationObserver(changed)
    for (let node = place; node; node = node.parentElement) covered.observe(node, { attributes: true, attributeFilter: ['hidden', 'inert', 'style', DIALOG] })
    document.addEventListener('visibilitychange', changed)
    return () => {
      covered.disconnect()
      document.removeEventListener('visibilitychange', changed)
    }
  }, [place])
  return useSyncExternalStore(watch, () => {
    if (!place || pageHidden() || place.closest(`[hidden], [inert], [${DIALOG}]`)) return false
    for (let node: HTMLElement | null = place; node; node = node.parentElement) if (node.style.display === 'none') return false
    return true
  })
}

/** The private conversations of this channel that this person is in, beside it. */
export function PrivatePanel({ chat, view, message }: { chat: ProfileChat; view: GroupView; message(id: string): GroupDisplayMessage | undefined }) {
  const at = usePrivate((s) => s.at)
  const { groupId } = view.group
  const { channelId } = view.channel
  const here = at?.groupId === groupId && at.channelId === channelId ? at : undefined
  const { conversations, failed, behind } = usePrivateList(groupId, channelId, !!here)
  const [panel, setPanel] = useState<HTMLElement | null>(null)
  const seen = useSeen(panel)
  // Another channel closes it. Its words stay in their own box.
  useEffect(() => {
    if (at && !here) openPrivate(undefined)
  }, [at, here])
  // Closed, the keyboard goes on from where it was opened.
  const open = !!here
  useLayoutEffect(() => {
    if (!open) return
    const from = document.activeElement
    return () => {
      if (from instanceof HTMLElement && from.isConnected) from.focus()
    }
  }, [open])
  if (!here) return null
  const conversation = conversations?.find((c) => c.conversationId === here.conversationId)
  const close = () => openPrivate(undefined)
  const listing = here.conversationId === undefined && here.under === undefined
  return (
    <aside ref={setPanel} className="group-details group-private" aria-label={listing ? 'Private conversations' : 'Private conversation'} onKeyDown={(event) => onPanelEscape(event, close)}>
      <header>
        {!listing && (
          <button type="button" className="settings-icon-btn" title="All private conversations" aria-label="All private conversations" onClick={() => openPrivate({ groupId, channelId })}>
            <ArrowLeft size={16} />
          </button>
        )}
        <h2>{listing ? 'Private conversations' : 'Private'}</h2>
        <button type="button" className="settings-icon-btn" title="Close" aria-label="Close private conversation" onClick={close}>
          <X size={16} />
        </button>
      </header>
      {listing ? (
        <PrivateList chat={chat} view={view} conversations={conversations} failed={failed} current={!failed && !behind} />
      ) : here.under !== undefined && here.conversationId === undefined ? (
        <NewPrivate key={here.under} chat={chat} view={view} under={here.under} about={message(here.under)} />
      ) : conversation ? (
        <Conversation key={conversation.conversationId} chat={chat} view={view} conversation={conversation} current={!failed && !behind} seen={seen} about={conversation.under === undefined ? undefined : message(conversation.under)} />
      ) : conversations || (failed && isRefusal(failed)) ? (
        <p className="group-private-none">{NOT_AVAILABLE}</p>
      ) : failed ? (
        <p className="group-private-none">Can’t open this right now. It is tried again when you are back online.</p>
      ) : (
        <DelayedLoader size="small" label="Opening" />
      )}
    </aside>
  )
}

function PrivateList({ chat, view, conversations, failed, current }: { chat: ProfileChat; view: GroupView; conversations?: PrivateConversation[]; failed?: string; current: boolean }) {
  // Names that may be old are not shown.
  const named = !useServerAway() && current
  const drafts = useStore(chat.store, (s) => s.drafts)
  const { groupId, myMemberId } = view.group
  const { channelId } = view.channel
  const begun = [...drafts].flatMap(([key, draft]) => {
    const [group, channel, member, place] = JSON.parse(key) as string[]
    const mine = group === groupId && channel === channelId && member === myMemberId && place?.startsWith('under:')
    return mine && draftText(draft).trim() ? [{ under: place.slice('under:'.length), text: draftText(draft) }] : []
  })
  if (!conversations) return failed ? <p className="group-private-none">Can’t show these right now.</p> : <DelayedLoader size="small" label="Loading" />
  if (!conversations.length && !begun.length) return <p className="group-private-none">None yet. Close the lock in the message box to start one.</p>
  return (
    <ul className="group-private-list">
      {begun.map(({ under, text }) => (
        <li key={under}>
          <button type="button" onClick={() => openPrivate({ groupId, channelId, under })}>
            <span>
              <strong>Draft</strong>
            </span>
            <span dir="auto">{text}</span>
          </button>
        </li>
      ))}
      {conversations.map((c) => (
        <li key={c.conversationId}>
          <button type="button" onClick={() => openPrivate({ groupId: c.groupId, channelId: c.channelId, conversationId: c.conversationId })}>
            <span>
              <strong>{named && !c.audience.unconfirmed ? readerWords(c.audience, view.group.myMemberId, { most: 4 }).replace(/^you, /, '').replace(/^you and /, '') : 'Private conversation'}</strong>
              {named && c.unread > 0 && <small aria-label={`${c.unread} unread`}>{c.unread}</small>}
            </span>
            {c.last && <span dir="auto">{c.last.text}</span>}
          </button>
        </li>
      ))}
    </ul>
  )
}

function About({ view, message }: { view: GroupView; message?: GroupDisplayMessage }) {
  if (!message) return null
  const name = message.botId
    ? view.group.bots.find((b) => b.botId === message.botId)?.name
    : view.group.members.find((m) => m.memberId === message.memberId)?.name
  return (
    <blockquote className="group-private-about" dir="auto">
      <strong>{name ?? 'Former member'}</strong>
      <div className="group-message-text">
        <GroupMessageText text={message.text} by="bot" named={message.mentions} group={view.group} />
      </div>
    </blockquote>
  )
}

function useFocusBox(area: React.RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const box = area.current?.querySelector('textarea')
    box?.focus()
    box?.setSelectionRange(box.value.length, box.value.length)
  }, [area])
}

function NewPrivate({ chat, view, under, about }: { chat: ProfileChat; view: GroupView; under: string; about?: GroupDisplayMessage }) {
  const area = useRef<HTMLDivElement>(null)
  useFocusBox(area)
  const place = 'under:' + under
  const box = useMemo(
    () => ({
      store: chat.store,
      key: (v: GroupView) => chat.privateKey(v, place),
      edit: (v: GroupView, text: string, edit?: Parameters<ProfileChat['edit']>[2]) => chat.edit(v, text, edit, place),
      send: () => undefined
    }),
    [chat, place]
  )
  const privacy = useNewPrivate(chat, view, under)
  return (
    <section className="chat-conversation group-conversation">
      <div className="group-private-start">
        <About view={view} message={about} />
      </div>
      <GroupChatComposer chat={box} view={view} composerArea={area} disabled={false} label="Ask privately" privacy={privacy} />
    </section>
  )
}

/** `current`: the list `conversation` is from is the newest there is. Its readers are named, and written to, only then. */
function Conversation({ chat, view, conversation, current, seen, about }: { chat: ProfileChat; view: GroupView; conversation: PrivateConversation; current: boolean; seen: boolean; about?: GroupDisplayMessage }) {
  const { group, channel } = view
  const { groupId, myMemberId } = group
  const { conversationId } = conversation
  const area = useRef<HTMLDivElement>(null)
  useFocusBox(area)
  const own = useMemo(() => privateChat(chat, conversationId), [chat, conversationId])
  const id = own.key(view)
  const offers = useOffered(groupId)
  // Reading marks as read.
  const { value: page, failed } = useGroupRead('groups.private.open', { groupId, conversationId }, seen)
  const away = useServerAway()
  const audience = away || !current || conversation.audience.unconfirmed ? undefined : conversation.audience
  // Older pages read here. A newer page that does not join them is another history, or later words only: it stands alone.
  const [older, setOlder] = useState<GroupHistory>()
  const [reading, setReading] = useState(false)
  const history = page && ((older && joinGroupHistory(older, page)) || page)
  const first = history?.messages[0]
  // `history.floor` carries max(retentionFloor, readsFrom - 1) from native/MMS; fall back to `readsFrom.at - 1` if omitted.
  const floor = BigInt(history?.floor ?? '0')
  const validReadsFrom = !conversation.readsFrom || /^(0|[1-9]\d{0,18})$/.test(conversation.readsFrom.at)
  const joinedBefore =
    conversation.readsFrom && validReadsFrom && BigInt(conversation.readsFrom.at) > 0n
      ? BigInt(conversation.readsFrom.at) - 1n
      : 0n
  const earliestExcluded = floor > joinedBefore ? floor : joinedBefore
  const more =
    !!first &&
    validReadsFrom &&
    BigInt(first.sequence) > earliestExcluded + 1n &&
    offers('groups.private.history')
  async function earlier() {
    setReading(true)
    try {
      const before = await permissionCall('groups.private.history', { groupId, conversationId, before: first!.sequence })
      setOlder(joinGroupHistory(before, history!) ?? undefined)
    } catch {
      /* The button stays, to try again. */
    } finally {
      setReading(false)
    }
  }
  const [people, setPeople] = useState(false)
  const [readers, setReaders] = useState(false)
  const [bringing, setBringing] = useState<{ sender: string; text: string }>()
  // Only a person can do this, and only after the one line about who will read it.
  const bring = useMemo(
    () =>
      channel.adminsOnly && group.role === 'member'
        ? undefined
        : { label: `Bring to #${channel.name}`, ask: (sender: string, text: string) => setBringing({ sender, text }) },
    [channel.adminsOnly, channel.name, group.role]
  )
  // The channel's box is behind its own lock now: these words would go to other people than the line says.
  const inTheWay = useStore(chat.store, (s) => !!draftTo(s.drafts.get(chat.key(view))))
  const toChannel = () => {
    const now = draftText(chat.store.getState().drafts.get(chat.key(view)) ?? '')
    chat.edit(view, formatReplyQuote(bringing!.sender, bringing!.text) + now)
    setBringing(undefined)
  }
  const reply = useCallback((to: GroupReply | undefined) => {
    own.reply(view, to)
    requestAnimationFrame(() => area.current?.querySelector('textarea')?.focus())
  }, [own, view])
  const lastPrompt = () => lastOwnWords(history?.messages, own.outbox.store.getState().channels.get(id), myMemberId)
  const changed = usePrivate((s) => s.changed.get(id))
  const { under, replies, rest } = useUnderMessages(view, conversationId, history?.messages)
  const send = () => {
    const draft = chat.store.getState().drafts.get(id)
    if (audience && draft !== undefined) own.send(view, draftText(draft), audience)
  }
  if (failed && !page && isRefusal(failed)) return <p className="group-private-none">{NOT_AVAILABLE}</p>
  const from = conversation.readsFrom
  return (
    <section className="chat-conversation group-conversation">
      <div className="group-private-top">
        <AudienceLine audience={audience} me={myMemberId} onOpen={audience && (() => setReaders((open) => !open))} />
        {offers('groups.private.people') && audience && (
          <button type="button" className="settings-icon-btn" title="Add people" aria-label="Add people to this conversation" aria-expanded={people} onClick={() => setPeople((open) => !open)}>
            <UserPlus size={14} />
          </button>
        )}
      </div>
      {readers && audience && <ReaderRows audience={audience} group={group} />}
      {people && <AddReaders view={view} conversation={conversation} audience={audience} onDone={() => setPeople(false)} />}
      <About view={view} message={about} />
      {more && (
        <button type="button" className="settings-btn group-private-earlier" disabled={reading} onClick={() => void earlier()}>
          Earlier messages
        </button>
      )}
      <GroupTranscript
        chat={own}
        chatKey={id}
        channel={{ groupId, channelId: conversationId, name: channel.name, myMemberId }}
        history={history && { ...history, members: group.members, bots: group.bots }}
        people={group}
        label="Private messages"
        busy={!page && !failed}
        under={under}
        replies={replies}
        onReply={reply}
        bring={bring}
        lead={from && <p className="chat-start-hint">{from.reason === 'new_owner' ? 'You read this from when the Group became yours.' : 'You read this from when you were added.'}</p>}
      />
      {rest}
      <GroupChatComposer
        chat={{ ...own, send: () => undefined }}
        view={view}
        composerArea={area}
        disabled={false}
        label="Reply privately"
        onReply={reply}
        lastPrompt={lastPrompt}
        privacy={{
          closed: true,
          ready: !!audience,
          send,
          readers: audience ? undefined : (
            <p className="group-private-readers">
              <Lock size={13} aria-hidden="true" />
              <span role="status">Can’t check who would read this right now.</span>
            </p>
          ),
          notices: (
            <>
              {bringing &&
                (inTheWay ? (
                  <ComposerNotice tone="info" wrap title={`Send or open the private draft in #${channel.name} first.`} onDismiss={() => setBringing(undefined)} />
                ) : (
                  <ComposerNotice
                    tone="warning"
                    wrap
                    title={`${channel.isGeneral ? 'Everyone in the Group' : `Everyone in #${channel.name}`} will be able to read this.`}
                    actions={[
                      { label: 'Keep private', onClick: () => setBringing(undefined) },
                      { label: 'Bring', title: 'Puts it in the message box, to be sent by you', primary: true, onClick: toChannel }
                    ]}
                  />
                ))}
              {changed && changedNotice(changed.before, audience, send, () => forgetChanged(id))}
              <OtherDraft chat={chat} view={view} id={id} />
            </>
          )
        }}
      />
    </section>
  )
}

/** Adds people to a private conversation. They read what comes after, and the bot stops using what came before. */
function AddReaders({ view, conversation, audience, onDone }: { view: GroupView; conversation: PrivateConversation; audience?: GroupAudience; onDone(): void }) {
  const [to, setTo] = useState(NOBODY)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const { groupId, conversationId, channelId } = conversation
  const offers = useOffered(groupId)
  const previewOffered = offers('groups.private.preview')
  const adding = to.memberIds.length + to.botIds.length > 0
  // `groups.private.people` replaces the whole chosen set and rejects any other bot set, so send current readers + added + current bots.
  const whole = useMemo(
    () =>
      audience && adding
        ? {
            memberIds: [...new Set([...audience.readers.map((r) => r.memberId), ...to.memberIds])].sort(),
            botIds: [...new Set([...audience.bots.map((b) => b.botId), ...to.botIds])].sort()
          }
        : undefined,
    [audience, adding, to.memberIds, to.botIds]
  )
  const { value: asked, failed: previewFailed, reload: reloadPreview } = useGroupRead(
    'groups.private.preview',
    previewOffered && whole ? { groupId, channelId, ...whole } : undefined
  )
  const away = useServerAway()
  const preview = away ? undefined : asked
  const previewReady = !previewOffered || (!!preview && !preview.unconfirmed)
  async function add() {
    if (!audience || !whole || !previewReady) return
    setBusy(true)
    setProblem('')
    const answer = await changePermissions('groups.private.people', conversationId, { groupId, conversationId, ...whole, audienceVersion: audience.version })
    setBusy(false)
    if ('unknown' in answer) return setProblem(CANT_CONFIRM)
    permissionsChanged({ groupId, what: 'audience' })
    permissionsChanged({ groupId, what: 'private' })
    if ('done' in answer) return onDone()
    setProblem(answer.refused === 'readers_changed' ? 'The readers changed. Check them and add again.' : refusedWords(answer.refused))
  }
  // Whoever is in it already is not offered. While the readers are checked again the choice stays, and nobody is added.
  const current = audience ?? conversation.audience
  const there = { memberIds: current.readers.map((r) => r.memberId), botIds: current.bots.map((b) => b.botId) }
  return (
    <div className="group-private-add" data-channel={channelId}>
      <PrivatePeople view={view} to={to} mentioned={[]} there={there} disabled={busy} onChange={setTo} open />
      {previewOffered && whole && (
        preview && !preview.unconfirmed ? (
          <PrivateReaders audience={preview} me={view.group.myMemberId} />
        ) : (
          <p className="group-private-readers">
            <Lock size={13} aria-hidden="true" />
            <span role="status">{away || previewFailed || preview?.unconfirmed ? 'Can’t check who would read this right now.' : 'Checking who would read this…'}</span>
            {(previewFailed || preview?.unconfirmed) && (
              <button type="button" className="group-approval-quiet" onClick={reloadPreview}>
                Try again
              </button>
            )}
          </p>
        )
      )}
      <p>They read from now on. What came before stays closed to them.</p>
      <span>
        <button type="button" className="settings-btn" disabled={busy} onClick={onDone}>
          Cancel
        </button>
        <button type="button" className="settings-btn ui-btn-primary" disabled={busy || !audience || !previewReady || !adding} onClick={() => void add()}>
          Add
        </button>
      </span>
      {problem && <p role="alert">{problem}</p>}
    </div>
  )
}
