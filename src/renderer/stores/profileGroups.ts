import { useEffect, useRef } from 'react'
import { createStore } from 'zustand/vanilla'
import { joinGroupHistory, type GroupHistory } from '../../shared/groupHistory'
import { GROUP_CACHED, GROUP_CHAT_METHODS, GROUP_REACTION_METHODS, GROUP_SENT_IDS, GROUP_TRANSFER_METHODS, GROUP_TRUST_METHODS, groupMentionsFit } from '../../shared/groups'
import type {
  GroupCachedInput,
  GroupCachedReply,
  GroupForgotten,
  GroupInfo,
  GroupPage,
  GroupCalls,
  GroupCapabilities,
  GroupCreationAdapter,
  GroupMethod,
  GroupsAdapter,
  GroupSend,
  GroupSummary,
  GroupUnsentCalls,
  GroupWatchEvent, GroupNotLive, GroupWatchReply, GroupLimits, GroupUncapped,
  HostedGroupCalls,
  HostedGroupMethod,
  HostedGroupsState,
  KeptGroupSend,
  DevicesInput,
  DevicesResult,
  PendingTransferOffer,
  TransferAcceptInput,
  TransferAcceptResult,
  TransferOfferInput,
  TransferOfferResult,
  TransferStatusInput
} from '../../shared/groups'
import { forgetAccount, forgetPermissions, goesFirst, linkPermissions, permissionsChanged, permissionsMissed, resetPermissions } from './groupPermissions'
import { privateDraftChanged } from './privateDrafts'
import type { GroupFileCalls } from '../../shared/groupFiles'
import { createGroupFiles } from './groupFiles'
import { isBehind, useGroupsStore, type Behind, type GroupsState, type GroupView, summaryOf } from './groupsStore'
import { afterRevision, otherGroups } from './otherGroups'
import { passes, readRetry, type ReadRetry } from './groupReads'
import {
  afterSave, canSendText, channelBots, draftReply, draftText, draftTo, editDraft, joinDrafts, lockDraft, replyDraft, selectedIds, sentText,
  type GroupDraft, type GroupEdit, type GroupReply
} from '../components/groups/groupMentions'
import type { PrivateWith } from '../../shared/groupPermissions'
import { showToast } from '../components/ui/Toast'
import { createGroupEarlier } from './groupEarlier'
import { createGroupReactions } from './groupReactions'
import { createGroupOutbox, nobodys, unsent, type ParkedMessages } from './groupOutbox'
import { offersServers, serverCreation } from './serverGroupCreation'
import { hostedCreation } from './hostedGroupCreation'
import { CHAT_JOIN_METHODS, chatGroupJoin } from './chatGroupJoin'

type Calls = GroupCalls & GroupFileCalls & HostedGroupCalls & GroupUnsentCalls & { [GROUP_CACHED]: [GroupCachedInput, GroupCachedReply] } & { 'groups.capabilities': [Record<string, never>, GroupCapabilities] }

/** The messages shown for one channel, with the people and bots that wrote them. */
export type ShownHistory = GroupHistory & Pick<GroupInfo, 'members' | 'bots'> & {
  /** The server had no messages up to this one when it was asked for them (`groupEarlier`). */
  stop?: string
}
/** Where a scrolled-up reader is: the first message in sight and its distance from the top. */
export type ReadingPlace = { messageId: string; offset: number }
/** Channels whose messages a window keeps, so switching back shows them at once. */
const SHOWN_CHANNELS = 20
/** The newest messages kept of a channel that is not on screen. The one on screen keeps all that were read. */
const OFF_SCREEN_MESSAGES = 240
/** While MMS can't tell whose Groups these are, it is asked again after these waits, then after the last one. */
/** Older messages read to close a gap before starting over at the latest ones. Counted, as a page with files is short. */
const GAP_MESSAGES = 48
// Each profile attachment owns its own store. Display names and revisions can change.
const channelKey = (group: GroupSummary, channelId: string) =>
  JSON.stringify([group.groupId, channelId, group.myMemberId])
const key = (view: GroupView) => channelKey(view.group, view.channel.channelId)
/** The box of a private conversation in that channel, or of a new one under a message: a draft of its own. */
const privateKey = (view: GroupView, place: string) => JSON.stringify([...(JSON.parse(key(view)) as string[]), place])
/** The channel a draft belongs to, also of a private one. */
const channelOf = (id: string) => JSON.stringify((JSON.parse(id) as string[]).slice(0, 3))
const state = useGroupsStore.getState
const offline = () => Object.assign(new Error(), { code: 'offline' })
/** Whether this profile had Groups when they were last listed, so its window connects to them before Chats is opened. */
const hadGroupsKey = (profile: string) => `mousse.groups.had.${profile}`
function hadGroups(profile: string): boolean {
  try {
    return localStorage.getItem(hadGroupsKey(profile)) === '1'
  } catch {
    return false
  }
}
export const pageHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

/**
 * Why a message is still in its box: it could not be kept until it is sent. `unprotected`: this computer has no vault to
 * encrypt it with. `unsaved`: it could not be written. `full`: too many wait. `invalid`: MMS rejected the request itself.
 * `unavailable`: MMS could not confirm the account or accept saves just now. `later`: Mousse can't take it just now.
 */
export type NotKept = 'unprotected' | 'unsaved' | 'full' | 'invalid' | 'unavailable' | 'later'
const NOT_KEPT: Record<string, NotKept> = {
  unprotected: 'unprotected',
  storage_unavailable: 'unsaved',
  unavailable: 'unavailable',
  limit: 'full',
  invalid_params: 'invalid',
  invalid_request: 'invalid',
  id_conflict: 'invalid'
}

function conversation(
  call: <M extends GroupMethod | keyof GroupUnsentCalls | keyof GroupFileCalls | typeof GROUP_CACHED>(method: M, input: Calls[M][0]) => Promise<Calls[M][1]>,
  includeMeta: () => boolean = () => false,
  online: () => boolean = () => true,
  readsOlder: () => boolean = () => false,
  /** Whether the Group's client can say which of the messages it reads are sends of ours that got no answer. */
  findsSent: () => boolean = () => false,
  parked?: ParkedMessages,
  /** Until MMS knows that the window shows again: it would refuse what is asked before. */
  shown: () => Promise<unknown> | undefined = () => undefined,
  /** Whether the Group's client knows a send again after a restart, so it can be kept until it is confirmed. */
  recovers: () => boolean = () => false,
  /** MMS holds the Groups of another account than it told, or can't tell any more: it is asked again (`identify`). */
  askOwner: () => void = () => undefined,
  /** Whether the Group's client keeps reactions. */
  reacts: () => boolean = () => false
) {
  const store = createStore(() => ({
    drafts: new Map<string, GroupDraft>(),
    // The messages of the channels shown lately, least recently first.
    history: new Map<string, ShownHistory>(),
    // Live-arrived mention IDs per channel and message sequence, with the ID of the message they were verified
    // against (bounded to 240 per channel, but for the messages on screen).
    liveMentions: new Map<string, Map<string, { messageId: string; mentions: readonly string[] }>>(),
    /** The channels whose message is still in its box, as it could not be kept. */
    notKept: new Map<string, NotKept>(),
    /** Whose Groups these are, while that is known. */
    owner: undefined as string | undefined,
    /** Drafts of a Group shown are kept out of reach until the Groups were listed again. */
    holding: false,
    /** The view whose messages its server gave last. A Group read again is another view, and its messages are read again. */
    read: undefined as GroupView | undefined,
    /** The newest revision told of the Group on screen: until its details are as new, they are not what it is now. */
    told: undefined as { groupId: string; revision: string } | undefined,
    revision: 0,
    // Live updates of the open Group: `reconnecting` after its watch failed or ended unexpectedly.
    // `full`: the client already watches as many Groups as it can.
    live: 'off' as 'off' | 'on' | 'reconnecting' | 'full'
  }))
  // How far the messages of a channel are past their time, or were removed, since this window runs. Nothing lifts it: not
  // a channel that starts over or is opened again, and not a server that still has them, or has them back from a backup.
  const over = new Map<string, string>()
  function raise(groupId: string, channelId: string, upTo = '0'): string | undefined {
    const at = scopeOf(groupId, channelId)
    if (BigInt(upTo) > BigInt(over.get(at) ?? '0')) over.set(at, upTo)
    return over.get(at)
  }
  function show(id: string, history: GroupHistory, { members, bots }: Pick<GroupInfo, 'members' | 'bots'>, stop?: string) {
    const next = new Map(store.getState().history)
    const [groupId, channelId] = JSON.parse(id) as string[]
    const gone = raise(groupId, channelId, history.floor)
    const messages = gone ? history.messages.filter((m) => BigInt(m.sequence) > BigInt(gone)) : history.messages
    const before = next.get(id)
    const last = before?.messages.at(-1)?.messageId
    // It belongs to the messages it was found with: a channel that starts over at the latest ones asks its server again.
    if (last !== undefined && messages.some((m) => m.messageId === last)) stop ??= before?.stop
    if (stop && messages[0] && BigInt(messages[0].sequence) <= BigInt(stop)) stop = undefined
    next.delete(id)
    next.set(id, { head: history.head, floor: gone, messages, members, bots, ...(stop ? { stop } : {}) })
    while (next.size > SHOWN_CHANNELS) next.delete(next.keys().next().value!)
    // Only the channel on screen is shown: the others give back what was read of them page by page.
    for (const [other, kept] of next)
      if (other !== id && kept.messages.length > OFF_SCREEN_MESSAGES) {
        const messages = kept.messages.slice(-OFF_SCREEN_MESSAGES)
        next.set(other, { ...kept, messages })
        reactions.keep(other, messages.map((m) => m.messageId))
      }
    store.setState({ history: next })
  }
  // Unsent text nobody can reach now, by channel and member: its Group is not listed, or it is not known whose Groups
  // these are. In memory only. It comes back when they are the same account's and a new list shows that Group, channel
  // and membership.
  const held = new Map<string, GroupDraft>()
  // Whose text that is, as MMS says whose Groups these are. `unsure`: it could not say since.
  let owner: string | undefined
  let unsure = false
  // Another account than the one that opened what is shown, until the Group answers it.
  let switched = false
  // The view whose messages were last read to the end: a gap in it is one the reader saw open.
  let caughtUp: GroupView | undefined
  // The channel whose messages could not be read, until they are or another one is opened.
  let failing: { id: string; error: unknown; retry: ReadRetry } | undefined
  // The reader's place in the channel last shown, kept while its view is read again.
  let place: { target: object; at: ReadingPlace } | undefined
  const reactions = createGroupReactions(call, reacts)
  const files = createGroupFiles(call, recovers)
  function invalidate() {
    store.setState((s) => ({ revision: s.revision + 1 }))
  }
  function current(view: GroupView): boolean {
    const s = state()
    return s.view === view && s.online && s.chat?.store === store
  }
  const restoring = new Map<string, Promise<void>>()
  // Losses of access or of the account so far: of all Groups, of a Group, or of a channel.
  const losses = new Map<string, number>()
  const scopeOf = (groupId = '', channelId = '') => JSON.stringify([groupId, channelId])
  const lose = (groupId?: string, channelId?: string) => {
    forgetPermissions(groupId, channelId)
    reactions.forget(groupId, channelId)
    earlier.forget((id) => {
      const [group, channel] = JSON.parse(id) as string[]
      return (groupId ?? group) === group && (channelId ?? channel) === channel
    })
    files.forget(groupId, channelId)
    const at = scopeOf(groupId, channelId)
    losses.set(at, (losses.get(at) ?? 0) + 1)
  }
  /** Changes when this channel is lost, so nothing asked for before that is shown. Losing another one changes nothing. */
  const holds = (groupId: string, channelId: string) =>
    [scopeOf(), scopeOf(groupId), scopeOf(groupId, channelId)].map((at) => losses.get(at) ?? 0).join()
  /** Shows what this computer kept of a listed channel while its details and new messages are read. */
  function restore(group: GroupSummary, channelId: string): Promise<void> {
    const id = channelKey(group, channelId)
    if (store.getState().history.has(id)) return Promise.resolve()
    const running = restoring.get(id) ?? fetchKept(group, channelId, id).finally(() => restoring.delete(id))
    restoring.set(id, running)
    return running
  }
  function forgetHistory(id?: string) {
    const history = new Map(id === undefined ? [] : store.getState().history)
    if (id !== undefined) history.delete(id)
    store.setState({ history })
  }
  async function fetchKept(group: GroupSummary, channelId: string, id: string) {
    const input = { groupId: group.groupId, channelId, ...(includeMeta() ? { includeMeta: true as const } : {}) }
    // An older service keeps nothing, and a failure here is not one of the Group: its own reads say what is wrong.
    const before = holds(group.groupId, channelId)
    const page = await call(GROUP_CACHED, input).then((reply) => reply?.page, () => null)
    const s = state()
    const listed = s.groups.find((g) => g.groupId === group.groupId)
    if (
      !page ||
      before !== holds(group.groupId, channelId) ||
      s.chat?.store !== store ||
      s.target?.groupId !== group.groupId ||
      s.target.channelId !== channelId ||
      page.groupId !== group.groupId ||
      page.channelId !== channelId ||
      page.myMemberId !== listed?.myMemberId ||
      channelKey(listed, channelId) !== id ||
      !listed.channels.some((c) => c.channelId === channelId) ||
      store.getState().history.has(id)
    )
      return
    // A kept message is no proof that a send without an answer arrived, and beside that send it may be there twice. What
    // is kept is shown up to the first such message, and the server is asked for the rest.
    const doubtful = outbox.doubtful(id, page.messages, page.myMemberId)[0]
    const messages = doubtful ? page.messages.slice(0, page.messages.indexOf(doubtful)) : page.messages
    if (doubtful && !messages.length) return
    const head = doubtful ? messages.at(-1)!.sequence : page.head
    show(id, { ...page, head, messages }, page)
    outbox.read(id, head)
  }
  function markRead(page: GroupPage) {
    const { groupId, channelId } = page
    if (
      page.maxRead !== undefined ||
      state().groups.some(
        (g) =>
          g.groupId === groupId && g.channels.some((c) => c.channelId === channelId && c.unread)
      )
    ) {
      useGroupsStore.setState({
        groups: state().groups.map((g) =>
          g.groupId !== groupId
            ? g
            : {
                ...g,
                channels: g.channels.map((c) => {
                  if (c.channelId !== channelId) return c
                  const maxRead =
                    page.maxRead !== undefined &&
                    (c.maxRead === undefined || BigInt(page.maxRead) > BigInt(c.maxRead))
                      ? page.maxRead
                      : c.maxRead
                  return { ...c, unread: 0, ...(maxRead !== undefined ? { maxRead } : {}) }
                })
              }
        )
      })
    }
  }
  /**
   * One page of a read that began at `since`. Once access or the account is lost that read shows nothing more and asks
   * for nothing more, whether its last request was answered or failed.
   *
   * The Group's client is asked which messages are sends of ours that got no answer. Those are confirmed before the page
   * is given back, so none is shown beside itself, and what it said goes no further.
   */
  async function ask<M extends 'groups.open' | 'groups.history'>(view: GroupView, method: M, input: Calls[M][0], since: string) {
    const { groupId, myMemberId } = view.group
    const { channelId } = view.channel
    const id = key(view)
    const asked = new Set<string>()
    const unasked = () => (findsSent() ? outbox.unsure(id).filter((one) => !asked.has(one)).slice(0, GROUP_SENT_IDS) : [])
    async function once<N extends 'groups.open' | 'groups.history'>(method: N, input: Calls[N][0], clientMessageIds: string[]) {
      const stopped = () => !current(view) || since !== holds(groupId, channelId)
      if (stopped()) throw offline()
      for (const one of clientMessageIds) asked.add(one)
      const page: GroupPage = await call(method, clientMessageIds.length ? { ...input, clientMessageIds } : input)
      if (stopped()) throw offline()
      outbox.arrived(id, page.messages)
      return page
    }
    const page = await once(method, input, unasked())
    // More of them than one request may ask about, or one sent while it was on its way: these messages are looked at
    // again for the rest. That does not mark anything as read.
    for (let rest = unasked(); rest.length; rest = unasked()) {
      const doubtful = outbox.doubtful(id, page.messages, myMemberId)
      if (!doubtful.length) break
      const from = BigInt(doubtful[0].sequence)
      for (let before = BigInt(doubtful.at(-1)!.sequence) + 1n; before > from; ) {
        const { messages } = await once('groups.history', { groupId, channelId, before: String(before) }, rest)
        if (!messages.length) break
        before = BigInt(messages[0].sequence)
      }
    }
    return { ...page, messages: page.messages.map(({ clientMessageId: _, ...message }) => message) }
  }
  async function read(view: GroupView, since: string, after?: string) {
    const groupId = view.group.groupId,
      channelId = view.channel.channelId
    const told = shown()
    if (told) await told
    // Reading marks as read, and nobody can see it: MMS answers the same for one that was on its way.
    if (pageHidden()) throw Object.assign(new Error(), { code: 'withdrawn' })
    const page = await ask(view, 'groups.open', {
      groupId,
      channelId,
      ...(after === undefined ? {} : { after }),
      ...(includeMeta() ? { includeMeta: true } : {})
    }, since)
    if (page.groupId !== groupId || page.channelId !== channelId) throw offline()
    outbox.read(key(view), page.head)
    markRead(page)
    return page
  }
  const earlier = createGroupEarlier({
    key,
    offered: readsOlder,
    shown: (view) => store.getState().history.get(key(view)),
    answered: (view) => current(view) && store.getState().read === view,
    holds: (view) => holds(view.group.groupId, view.channel.channelId),
    async read(view, before, since) {
      const told = shown()
      if (told) await told
      const { groupId } = view.group
      const { channelId } = view.channel
      const page = await ask(view, 'groups.history', { groupId, channelId, before, ...(includeMeta() ? { includeMeta: true } : {}) }, since)
      if (page.groupId !== groupId || page.channelId !== channelId) throw offline()
      return page
    },
    show: (view, history, stop) => show(key(view), history, view.group, stop),
    refused(view) {
      // As for any refusal: nothing of it stays, and the channel's own read says what became of the access.
      reactions.forget(view.group.groupId, view.channel.channelId)
      files.forget(view.group.groupId, view.channel.channelId)
      forgetHistory(key(view))
      invalidate()
    },
    outdated: invalidate
  })
  const toldUnmarked = new Set<string>()
  const outbox = createGroupOutbox({
    online,
    async send({ files, ...input }, saved) {
      const { clientMessageId } = input
      if (files) {
        // Only what is kept on this computer has files to upload.
        if (!saved) throw Object.assign(new Error(), { code: 'file_missing' })
        for (let done = false; !done; )
          ({ done } = await call('groups.files.upload', { clientMessageId }).catch((error: unknown) => {
            throw Object.assign(new Error(), { code: (error as { code?: string } | null)?.code, uploading: true })
          }))
      }
      return saved ? call('groups.unsent.send', { clientMessageId }) : call('groups.send', input)
    },
    mark: (clientMessageId, state, maybe) => call('groups.unsent.mark', { clientMessageId, state, maybe }),
    unmarked: (state, error, clientMessageId) => {
      if (state === 'queued') return showToast({ key: 'groups.unmarked', tone: 'attention', message: 'Mousse can’t send this just now. Try again in a moment.' })
      // It is tried again soon, and with the next list. Until it is kept, closing the window warns.
      if (toldUnmarked.has(clientMessageId) || PASSING.has((error as { code?: unknown } | null)?.code)) return
      toldUnmarked.add(clientMessageId)
      showToast({ key: 'groups.unmarked', tone: 'attention', message: 'Mousse couldn’t save that a Group message was not sent. It may be sent by itself after a restart. Remove it if it should not be.' })
    },
    remove: (clientMessageId) => call('groups.unsent.remove', { clientMessageId }),
    behind: (groupId) => isBehind(state().behind.get(groupId) ?? state().groups.find((g) => g.groupId === groupId)?.unreachable),
    sent: (id) => {
      const { view } = state()
      if (view && key(view) === id) invalidate()
    },
    denied: (id) => {
      const { view } = state()
      if (view && current(view) && key(view) === id) void state().refresh()
    },
    failed: (id, maybe) => {
      const { view } = state()
      // In the open channel the message says so itself.
      if (view && key(view) === id) return
      const where = outbox.store.getState().missing.has(id) ? 'It is under Unsent messages in Groups.' : 'Open its channel to try again.'
      showToast({ key: 'groups.failed', tone: 'attention', message: `A Group message ${maybe ? 'may not have been' : 'was not'} sent. ${where}` })
    }
  }, parked, true)
  // The channels of the last complete list, until the connection or the account changes.
  let listedNow: ReadonlySet<string> | undefined
  const channelsOf = (groups: GroupSummary[]) => new Set(groups.flatMap((g) => g.channels.map((c) => channelKey(g, c.channelId))))
  let taking = 0
  let askedFor: ReadonlySet<string> | undefined
  let toldUnreadable = false
  /**
   * What was written here before and is not confirmed goes on, now that the Groups were listed: for this account, and
   * for the very same enrollment, Group and channel only, as their IDs are in the key. New messages wait for that.
   */
  async function goOn() {
    const allowed = listedNow
    if (!allowed) return
    // At once: the answer below can take long, and what is tried again meanwhile goes by this list too.
    outbox.allow(allowed, saving)
    if (!recovers()) return outbox.listed()
    // Whose kept messages may be shown is not known yet: `identify` comes back here. What is only in this window goes out.
    if (!owner || unsure) return outbox.listed()
    const turn = ++taking
    const known = outbox.saved()
    const whose = owner
    try {
      const { messages, unreadable } = await call('groups.unsent.list', { owner: whose })
      if (turn !== taking || owner !== whose || unsure) return
      outbox.restore(
        messages.map((m) => ({ ...m, channel: JSON.stringify([m.input.groupId, m.input.channelId, m.myMemberId]) })),
        unreadable,
        known
      )
      // One was saved although its answer was lost: it is not in its box any more.
      for (const { input } of messages) for (const id of [...tried.keys()]) kept(id, input)
      if (unreadable.length && !toldUnreadable) {
        toldUnreadable = true
        showToast({ key: 'groups.unreadable', tone: 'attention', message: 'Mousse can’t read some unsent Group messages right now. They stay on this computer.' })
      }
    } catch (error) {
      // What this window has itself still goes out, unless the connection or the account changed.
      if (turn !== taking || !online() || owner !== whose) return
      const code = (error as { code?: string } | null)?.code
      if (code === 'stale_revision' || code === 'unavailable') {
        // Once for each list, so that a service which contradicts itself is not asked forever.
        if (askedFor === allowed) return
        askedFor = allowed
        holdDrafts()
        return askOwner()
      }
    }
    outbox.listed()
  }
  /** Whose Groups these are is not known now: the text and the messages wait, out of reach, until it is. */
  function holdDrafts() {
    unsure = true
    for (const [id, text] of store.getState().drafts) held.set(id, joinDrafts(held.get(id), text))
    store.setState({ drafts: new Map(), owner: undefined, holding: true })
    outbox.own(undefined)
    void goOn()
  }
  // Only the same words addressed to the same bots can reuse a send ID.
  const tried = new Map<string, { input: GroupSend; draft: GroupDraft }>()
  const saving = new Set<string>()
  /** The person sends without a vault here, now that they know. */
  let unprotected = false
  /** That message is on its way: the box has only what was written after it. */
  function kept(id: string, { clientMessageId }: GroupSend) {
    const attempt = tried.get(id)
    if (attempt?.input.clientMessageId !== clientMessageId) return
    tried.delete(id)
    if (attempt.input.files) files.taken(id, attempt.input.files)
    const drafts = new Map(store.getState().drafts)
    for (const texts of [drafts, held]) {
      const now = texts.get(id)
      if (!now) continue
      const rest = afterSave(now, attempt.draft)
      if (rest) texts.set(id, rest)
      else texts.delete(id)
    }
    store.setState({ drafts })
    say(id)
  }
  function say(id: string, why?: NotKept) {
    if (store.getState().notKept.get(id) === why) return
    const notKept = new Map(store.getState().notKept)
    if (why) notKept.set(id, why)
    else notKept.delete(id)
    store.setState({ notKept })
  }
  return {
    store,
    reactions,
    earlier,
    files,
    outbox,
    key,
    channelKey,
    invalidate,
    place: () => (place && place.target === state().target ? place.at : undefined),
    keepPlace(at: ReadingPlace | undefined) {
      const target = state().target
      place = at && target ? { target, at } : undefined
    },
    restore,
    privateKey,
    /** `place`: of a private conversation. Emptying a box leaves its lock and its reply as they are. */
    edit(view: GroupView, text: string, edit?: GroupEdit, place?: string) {
      const id = place === undefined ? key(view) : privateKey(view, place)
      if (
        !current(view) ||
        (place === undefined && view.channel.adminsOnly && view.group.role === 'member')
      )
        return
      const before = store.getState().drafts.get(id)
      this.setDraft(id, text || draftTo(before) || draftReply(before) ? editDraft(view, before ?? '', text, edit) : '')
      say(id)
    },
    /** Makes what is in the box a reply to this message, or no reply. `place`: of a private conversation. */
    reply(view: GroupView, to: GroupReply | undefined, place?: string) {
      if (!current(view) || (place === undefined && view.channel.adminsOnly && view.group.role === 'member')) return
      const id = place === undefined ? key(view) : privateKey(view, place)
      this.setDraft(id, replyDraft(store.getState().drafts.get(id) ?? '', to))
      say(id)
    },
    /** `kept`: it comes from what is kept of this person's drafts, so there is nothing to keep. */
    setDraft(id: string, draft: GroupDraft, kept = false) {
      const drafts = new Map(store.getState().drafts)
      if (draft) drafts.set(id, draft)
      else drafts.delete(id)
      store.setState({ drafts })
      if (!kept) privateDraftChanged(id, draft)
    },
    /** Closes the lock of a box for these people and bots, or opens it. */
    lock(view: GroupView, to: PrivateWith | undefined, place?: string) {
      if (!current(view)) return
      const id = place === undefined ? key(view) : privateKey(view, place)
      this.setDraft(id, lockDraft(store.getState().drafts.get(id) ?? '', to))
    },
    /** Access or posting rights were lost. Without posting rights alone (`keepHistory`) the messages stay readable. */
    forgetDrafts(group?: GroupSummary, channelId?: string, keepHistory = false) {
      if (!keepHistory) lose(group?.groupId, channelId)
      files.clear((id) => {
        const [groupId, channel] = JSON.parse(id) as string[]
        return (!group || groupId === group.groupId) && (!channelId || channel === channelId)
      })
      const drafts = new Map(store.getState().drafts)
      const history = new Map(store.getState().history)
      const liveMentions = new Map(store.getState().liveMentions)
      for (const id of [...held.keys()]) {
        const [groupId, channel] = JSON.parse(id) as string[]
        if ((!group || groupId === group.groupId) && (!channelId || channel === channelId)) held.delete(id)
      }
      if (!group) {
        drafts.clear()
        history.clear()
        liveMentions.clear()
      } else if (channelId) {
        const k = channelKey(group, channelId)
        drafts.delete(k)
        if (!keepHistory) history.delete(k)
        liveMentions.delete(k)
      } else {
        for (const channel of group.channels) {
          const k = channelKey(group, channel.channelId)
          drafts.delete(k)
          history.delete(k)
          liveMentions.delete(k)
        }
      }
      // What was written privately there goes with it. Losing only the right to post leaves it.
      if (group && !keepHistory)
        for (const id of [...drafts.keys()]) {
          const [groupId, channel, , place] = JSON.parse(id) as string[]
          if (place !== undefined && groupId === group.groupId && (!channelId || channel === channelId)) drafts.delete(id)
        }
      store.setState({ drafts, history, liveMentions })
    },
    recordMentions(
      group: GroupSummary,
      channelId: string,
      sequence: string,
      messageId: string,
      mentions: readonly string[]
    ) {
      if (!mentions.length) return
      const id = channelKey(group, channelId)
      const liveMentions = new Map(store.getState().liveMentions)
      const entries = new Map(liveMentions.get(id))
      entries.set(sequence, { messageId, mentions })
      const { view } = state()
      const first = view && key(view) === id ? store.getState().history.get(id)?.messages[0]?.sequence : undefined
      for (const oldest of entries.keys()) {
        if (entries.size <= 240 || (first !== undefined && BigInt(oldest) >= BigInt(first))) break
        entries.delete(oldest)
      }
      liveMentions.set(id, entries)
      store.setState({ liveMentions })
    },
    /** The server says these messages cannot be read: they are not shown beside that error. */
    forgetHistory(view: GroupView) {
      reactions.forget(view.group.groupId, view.channel.channelId)
      files.forget(view.group.groupId, view.channel.channelId)
      forgetHistory(key(view))
    },
    /** Another account signed in, or out: nothing read before is shown again. */
    forgetAllHistory() {
      lose()
      forgetHistory()
    },
    /** MMS deleted what it kept, for whichever window lost access or because its time was over. */
    forgotten({ groupId, channelId, before }: GroupForgotten) {
      const about = (id: string) => {
        const [group, channel] = JSON.parse(id) as string[]
        return (groupId ?? group) === group && (channelId ?? channel) === channel
      }
      lose(groupId, channelId)
      const floor = before && groupId && channelId ? raise(groupId, channelId, String(BigInt(before) - 1n)) : undefined
      store.setState((s) => ({
        history: new Map(
          [...s.history].flatMap(([id, shown]) => {
            if (!about(id)) return [[id, shown] as const]
            const messages = before ? shown.messages.filter((m) => BigInt(m.sequence) >= BigInt(before)) : []
            if (!before || !messages.length) return []
            return [[id, { ...shown, messages, floor }] as const]
          })
        ),
        liveMentions: new Map(
          [...s.liveMentions].flatMap(([id, marked]) => {
            if (!about(id)) return [[id, marked] as const]
            const left = before ? [...marked].filter(([sequence]) => BigInt(sequence) >= BigInt(before)) : []
            return left.length ? [[id, new Map(left)] as const] : []
          })
        )
      }))
      // The open channel asks the server what it may still show. While its own leave is being settled it stays as it is.
      const view = state().view
      if (view && about(key(view)) && state().departure?.view.group.groupId !== view.group.groupId)
        invalidate()
    },
    /** The Group refused this device: nothing of it is shown, or sent to it, until it admits it (`outbox.admit`). */
    forgetGroupHistory(groupId: string) {
      lose(groupId)
      outbox.refuse(groupId)
      const others = ([id]: [string, unknown]) => JSON.parse(id)[0] !== groupId
      store.setState((s) => ({ history: new Map([...s.history].filter(others)), liveMentions: new Map([...s.liveMentions].filter(others)) }))
    },
    /**
     * Whose Groups MMS says these are (`local`: of no account), or null when it can't tell. True when it is known again
     * and text waits for a new list. Text written before it was ever known is nobody's.
     */
    identify(now: string | null): boolean {
      if (now === null) {
        // Once: what is written while it can't tell stays where it is being written.
        if (!unsure) holdDrafts()
        return false
      }
      const known = !unsure && owner === now
      if (owner !== now) {
        forgetAccount()
        this.forgetDrafts()
        tried.clear()
        store.setState({ notKept: new Map() })
        // That was the choice of the person before.
        unprotected = false
        switched = owner !== undefined
      }
      // The last list was read as another account: nothing goes out by it.
      const other = owner !== undefined && owner !== now
      if (other) listedNow = undefined
      const again = other || (unsure && held.size > 0)
      owner = now
      if (!outbox.own(now))
        showToast({ key: 'groups.nobody', tone: 'attention', message: 'A Group message may not have been sent. Mousse could not tell who was signed in when it was written.' })
      unsure = false
      store.setState({ owner, holding: held.size > 0 })
      if (!known) void goOn()
      return again
    },
    holdDrafts,
    switched: () => switched,
    /** The Group answered this account. */
    answered() {
      switched = false
    },
    reconcile(groups: GroupSummary[]) {
      const allowed = channelsOf(groups)
      listedNow = allowed
      void goOn()
      // As for text below: only a list that has the Group says that its channel is gone.
      const here = new Set(groups.filter((g) => g.channels.length).map((g) => g.groupId))
      files.clear((id) => !allowed.has(id) && here.has(JSON.parse(id)[0]))
      const { drafts, history, liveMentions } = store.getState()
      if (!drafts.size && !history.size && !liveMentions.size && !held.size) return void store.setState({ holding: unsure })
      const kept = new Map([...drafts].filter(([id]) => allowed.has(channelOf(id))))
      // A Group that is not listed can be back. One listed without the channel, or with another membership, says it is gone.
      // One without any channel says nothing: it is only offered, or cannot be read right now.
      const listed = new Set(groups.filter((g) => g.channels.length).map((g) => g.groupId))
      for (const [id, text] of drafts) if (!listed.has(JSON.parse(id)[0])) held.set(id, joinDrafts(held.get(id), text))
      for (const [id, text] of [...held]) {
        if (!listed.has(JSON.parse(id)[0]) || (allowed.has(channelOf(id)) && unsure)) continue
        held.delete(id)
        if (allowed.has(channelOf(id))) kept.set(id, kept.has(id) ? joinDrafts(text, kept.get(id)!) : text)
      }
      store.setState({
        holding: unsure,
        drafts: kept,
        history: new Map([...history].filter(([id]) => allowed.has(id))),
        liveMentions: new Map([...liveMentions].filter(([id]) => allowed.has(id)))
      })
    },
    /**
     * Reads what is new since the messages shown, and joins it to them. `latest` starts over at the latest messages.
     * Fails with `limit` when messages the reader had open cannot be joined to the new ones: they stay as they are.
     */
    async readNew(view: GroupView, latest = false) {
      const id = key(view)
      const since = holds(view.group.groupId, view.channel.channelId)
      if (!latest && !store.getState().history.has(id)) await restore(view.group, view.channel.channelId)
      const known = latest ? undefined : store.getState().history.get(id)
      // The first read of a view asks for the last kept message once more: one that is not the same means the server
      // was restored from a backup and went on differently.
      const last = caughtUp === view ? undefined : known?.messages.at(-1)
      // Another read may have shown more meanwhile, or this one did: whichever reaches further is the newer one.
      const extend = (history: GroupHistory) => {
        const shown = store.getState().history.get(id)
        const further = !!shown && BigInt(shown.head) > BigInt(history.head)
        const joined = shown && (further ? joinGroupHistory(history, shown) : joinGroupHistory(shown, history))
        show(id, joined ?? history, view.group)
      }
      let page: GroupPage
      try {
        page = await read(view, since, last ? String(BigInt(last.sequence) - 1n) : known?.head)
        if (last && BigInt(last.sequence) > BigInt(page.floor ?? '0') && page.messages[0]?.messageId !== last.messageId)
          throw Object.assign(new Error(), { code: 'invalid_request' })
        if (latest) show(id, page, view.group)
        else extend(page)
      } catch (error) {
        const code = (error as { code?: string } | null)?.code
        // `limit`: more is new than one page holds. `invalid_request`: the server is behind what is shown (restored
        // from a backup) or differs from it, so what is shown is not its history any more.
        if (!known || (code !== 'limit' && code !== 'invalid_request')) throw error
        const open = code === 'limit' && caughtUp === view
        if (open && !readsOlder()) throw error
        page = await read(view, since)
        let recent: GroupHistory = page
        // Messages being read stay in place until the gap is closed. A channel just opened shows the latest at once.
        if (!open) show(id, joinGroupHistory(known, page) ?? page, view.group)
        const joined = () => !!joinGroupHistory(known, recent)
        for (let back = 0; code === 'limit' && back < GAP_MESSAGES && readsOlder() && !joined() && recent.messages.length; ) {
          const older = await ask(view, 'groups.history', {
            groupId: page.groupId,
            channelId: page.channelId,
            before: recent.messages[0].sequence,
            ...(includeMeta() ? { includeMeta: true } : {})
          }, since).catch((failed: { code?: string } | null) => {
            if (failed?.code === 'access_denied' || failed?.code === 'offline') throw failed
          })
          const longer = older?.messages.length ? joinGroupHistory(older, recent) : null
          if (!longer) break
          back += older!.messages.length
          recent = longer
          if (!open) extend(recent)
        }
        const whole = joinGroupHistory(known, recent)
        if (whole) extend(whole)
        else if (open) throw error
      }
      caughtUp = view
    },
    /**
     * Shows the newest messages (`readNew`). When that fails and can work later, the channel is asked to read again by
     * itself. Until the wait its server asked for is over it fails without asking, unless the person did (`hurry`).
     */
    async open(view: GroupView, latest = false) {
      const id = key(view)
      if (failing && failing.id !== id) {
        failing.retry.stop()
        failing = undefined
      }
      if (failing?.retry.held()) throw failing.error
      failing?.retry.stop()
      try {
        await this.readNew(view, latest)
        if (current(view) && store.getState().read !== view) store.setState({ read: view })
      } catch (error) {
        if (!current(view)) throw error
        const retry = failing?.retry ?? readRetry(invalidate)
        failing = { id, error, retry }
        retry.failed(error)
        throw error
      }
      if (failing?.id !== id) return
      failing.retry.stop()
      failing = undefined
    },
    hurry() {
      failing?.retry.hurry()
    },
    /** A complete list that was read quietly. What waits goes on by it, also what a window that closed had not sent yet. */
    relisted(groups: GroupSummary[]) {
      listedNow = channelsOf(groups)
      void goOn()
    },
    /** The connection, the Group's client or the account changed: nothing goes out before the Groups are listed again. */
    interrupt() {
      listedNow = undefined
      taking++
      outbox.interrupt(unsure || owner === undefined)
    },
    /** Whether leaving now loses a message that was sent. */
    losing: () => saving.size > 0 || outbox.sending(),
    /**
     * Keeps the message on this computer, then empties its box and shows it in the channel; the outbox delivers it in the
     * background. What can't be kept stays in the box, which says why, until the person sends it `anyway`: then it is in
     * this window alone. So it is, without asking, while the Group's client can't know a send again later.
     */
    async send(view: GroupView, text: string, anyway = false) {
      const { group, channel } = view
      if (!current(view) || (channel.adminsOnly && group.role === 'member')) return
      const id = key(view)
      // Pressed twice, or while the last one is still being saved.
      if (saving.has(id)) return
      const draft = store.getState().drafts.get(id) ?? text
      // Behind the lock: it goes to its own readers, never to the channel (`privateConversations`).
      if (draftText(draft) !== text || draftTo(draft)) return
      // All of them or none: a file still being added, or one that failed, holds the message back.
      const attached = files.ready(id)
      if (!attached || !canSendText(text, draftReply(draft), attached)) return
      // A message with files is always kept first: its files are nowhere else.
      if (attached.length && !recovers()) return
      const words = sentText(text, draftReply(draft))
      const mentions = typeof draft === 'string' ? [] : [...selectedIds(draft, channelBots(view))].sort()
      // Past the old limits only where this Group's live watch takes it; MMS checks it again as it sends.
      if (!groupMentionsFit(mentions.length, state().limits.get(group.groupId))) return
      const before = tried.get(id)?.input
      const input: GroupSend = before?.text === words && before.mentions.join() === mentions.join() &&
          (before.files ?? []).map((f) => f.fileId).join() === attached.map((f) => f.fileId).join() ? before : {
        groupId: group.groupId,
        channelId: channel.channelId,
        clientMessageId: messageId(),
        text: words,
        mentions,
        ...(attached.length ? { files: attached } : {}),
        ...(recovers() ? { createdAt: Date.now() } : {})
      }
      tried.set(id, { input, draft })
      const known = () => (unsure ? undefined : owner)
      const whose = known()
      const written = { groupName: group.name, channelName: channel.name }
      const here = () => {
        kept(id, input)
        outbox.add(id, input, written)
      }
      if (input.createdAt === undefined) return here()
      if (anyway && !input.files && whose !== undefined) {
        const last = store.getState().notKept.get(id)
        if (last === 'unprotected' || last === 'unsaved') {
          unprotected ||= last === 'unprotected'
          return here()
        }
      }
      saving.add(id)
      try {
        // An unknown owner never skips saving. Only an older service that never reports owners (`''`) falls back to `unsaved`.
        if (whose === undefined) throw Object.assign(new Error(), { code: online() ? 'unavailable' : 'offline' })
        if (whose === '') throw Object.assign(new Error(), { code: online() ? 'storage_unavailable' : 'offline' })
        const after = outbox.head(id)
        const { order } = await call('groups.unsent.save', {
          input: input as KeptGroupSend,
          owner: whose,
          myMemberId: group.myMemberId,
          groupName: group.name,
          channelName: channel.name,
          ...(after === undefined ? {} : { after })
        })
        // Someone else signed in meanwhile: it waits for its owner.
        if (owner !== whose) return
        kept(id, input)
        if (known() === whose) outbox.add(id, input, { ...written, saved: order })
      } catch (error) {
        if (known() !== whose) return
        const why = NOT_KEPT[(error as { code?: string } | null)?.code ?? ''] ?? 'later'
        if (why === 'unprotected' && unprotected && !input.files) here()
        else say(id, why)
      } finally {
        saving.delete(id)
      }
    },
  }
}
/** 128 random bits: the Group's client names the message after them. */
const messageId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
export type ProfileChat = ReturnType<typeof conversation>
/** The Group edits a chat Group client can advertise. Rename, removal, retention, posting and mute it cannot (yet). */
// The adapter method the window calls, and the client operation that serves it.
const CHAT_EDIT_OPS = {
  'groups.channels.create': 'groups.channels.create',
  'groups.channels.update': 'groups.channels.update',
  'groups.permissions': 'groups.permissions',
  'groups.policy.set': 'groups.retention',
  'groups.channels.posting': 'groups.channels.posting',
  'groups.channels.mute': 'groups.channels.mute',
  'groups.leave': 'groups.leave',
  'groups.delete': 'groups.delete',
  'groups.bots': 'groups.bots.remove'
} as const satisfies Partial<Record<keyof GroupsAdapter, GroupMethod>>
export const CHAT_EDIT_METHODS = Object.keys(CHAT_EDIT_OPS) as (keyof typeof CHAT_EDIT_OPS)[]
export type ChatEdit = (typeof CHAT_EDIT_METHODS)[number]
// Join request approvals need all three: read, decide, and read back a lost decision.
const APPROVAL_METHODS = ['groups.pending.list', 'groups.pending.decide', 'groups.commands.status'] as const
type ApprovalMethod = (typeof APPROVAL_METHODS)[number]
export type TransferPort = {
  offer(input: TransferOfferInput): Promise<TransferOfferResult>
  pending(input: { groupId: string }): Promise<{ groupId: string; offers: PendingTransferOffer[] }>
  accept(input: TransferAcceptInput): Promise<TransferAcceptResult>
  status(input: TransferStatusInput): Promise<TransferOfferResult>
}
// Bots that wait for their owner's approval, and taking one out. Only attached when advertised.
export const MEMBER_BOT_METHODS = ['groups.bots.pending', 'groups.bots.remove'] as const
type MemberBotMethod = (typeof MEMBER_BOT_METHODS)[number]
export type ChatPort = Pick<
  GroupsAdapter,
  'online' | 'subscribe' | 'groups.list' | 'groups.info' | 'groups.channels.info'
> &
  Partial<
    Pick<
      GroupsAdapter,
      ChatEdit | 'groups.invite' | 'join' | ApprovalMethod | MemberBotMethod
    >
  > & {
    chat: ProfileChat
    creation?: GroupCreationAdapter
    /** This member's devices in a Group on a private server, when the client offers them (D4). */
    'groups.devices'?: (input: DevicesInput) => Promise<DevicesResult>
    /** Ownership transfer ops when advertised by the client (Rule 7). */
    transfer?: TransferPort
    // Only what the client advertised in its hello (Rule 7). The rest stays absent.
    edits: ReadonlySet<ChatEdit>
  }

/** What takes a place at the Groups client, and is needed before anything is said about it. */
const FIRST: ReadonlySet<string> = new Set([...GROUP_CHAT_METHODS, 'groups.history'])

/** The Group client or the service can't answer now. Any other failure of `groups.capabilities` or `groups.hosted.state` is an older service's. */
/** How a service from before a method answers it. */
const NOT_ASKED_YET = new Set<unknown>(['method_not_found', 'method_not_available', 'unknown_method', 'unsupported'])
const PASSING = new Set<unknown>(['unavailable', 'busy', 'offline'])

/** What each profile left behind still held when this window left it, for when it comes back. */
const parked = new Map<string, ParkedMessages>()
function park(profile: string, messages: ParkedMessages) {
  parked.delete(profile)
  // What MMS keeps comes back from there. What was written while no account was ever known goes out only with Retry.
  const here = new Map(
    [...messages]
      .map(([id, all]) => [id, all.filter((m) => !m.saved).map((m) => (m.state === 'queued' && nobodys(m) ? { ...m, state: 'failed' as const } : m))] as const)
      .filter(([, left]) => left.length)
  )
  if (here.size) parked.set(profile, here)
  if ([...messages.values()].flat().some((m) => m.state === 'queued'))
    showToast({ key: 'groups.unsent', tone: 'attention', message: 'A Group message is not sent yet. Go back to that profile to send it.' })
}

// One attachment per window binding. Discovery is lazy, and a failed probe
// leaves local Chats (and older services without these calls) alone.
export function profileGroups(profile: string) {
  let live = true,
    ready = true,
    requested = false,
    probing = false,
    generation = 0
  let notify: (() => void) | undefined
  let first: GroupCalls['groups.list'][1] | undefined
  const current = () => live && state().profile === profile
  async function call<M extends keyof Calls>(
    method: M,
    input: Calls[M][0]
  ): Promise<Calls[M][1]> {
    const token = generation
    if (!current() || !ready) throw offline()
    const request = window.mousse.platformRequest.request<Calls[M][1]>(method, input)
    const result = await (FIRST.has(method) ? goesFirst(request) : request)
      .catch((error: unknown) => {
        const code = (error as { code?: string })?.code
        if (
          code === 'service_timeout' ||
          code === 'service_connection_lost' ||
          code === 'service_reconnecting' ||
          token !== generation
        )
          throw offline()
        throw error
      })
    if (!current() || token !== generation) throw offline()
    return result
  }
  let showing: Promise<unknown> | undefined
  let showAgain = false
  let messageMeta = false
  let olderPages = false
  let sentNames = false
  let recoverable = false
  let reactable = false
  const chat = conversation(call, () => messageMeta, () => current() && ready, () => olderPages, () => sentNames, parked.get(profile), beforeRead, () => recoverable, () => {
    ownerOwed = true
    void rehost()
  }, () => reactable)
  parked.delete(profile)
  // Closing would lose a message on its way: say so once, then let the person close anyway.
  let warnedAt = 0
  const onUnload = (event: BeforeUnloadEvent) => {
    if (!chat.losing() && ![...parked.values()].some(unsent)) return
    if (Date.now() - warnedAt < 10_000) return
    warnedAt = Date.now()
    event.preventDefault()
    event.returnValue = ''
    showToast({ key: 'groups.unsent', tone: 'attention', message: 'A Group message is not sent yet. Close again to close anyway.' })
  }
  const WATCH_RETRY_DELAYS_MS = [2000, 4000, 8000, 15000, 30000]
  // Live updates (`groups.watch`), only when this profile's client advertised them. Without that, nothing changes.
  let watchable = false
  // The Group this window asked to watch; it stays set while reconnecting, until the window opens another Group.
  let watching: string | null = null
  // The channels its watch covers, once the watch answered. Another channel of the Group is read only when opened.
  let covered: ReadonlySet<string> | null = null
  // The channels it was asked for: one that the client could not cover is not asked for again.
  let asked: ReadonlySet<string> = new Set()
  // The Group's revision on screen when its watch came back and said another one, until its details are read again.
  let behind: string | undefined
  let watchInFlight = false
  // Only the answer to the newest question counts: an older one can be of a watch given up since.
  let watchAsks = 0
  let watchOpenedAt = 0
  let watchRetryAttempt = 0
  let watchRefusedAt = 0
  let watchRetryTimer: ReturnType<typeof setTimeout> | undefined
  // Watch again once something happens: the window comes back, or the Groups are listed again.
  let pendingReconnect = false
  // This watch replaces one that stopped, so what came between them is read once.
  let interrupted = false
  const liveFor = (channelId?: string) => (covered && channelId && covered.has(channelId) ? 'on' : 'off')
  const request = (method: 'groups.capabilities' | 'groups.watch' | 'groups.unwatch' | 'groups.away', input: unknown) =>
    window.mousse.platformRequest.request<unknown>(method, input)
  /** What the server of a Group can't keep live. Only its newest answer counts, so nothing is left after an update. */
  function noteCoverage(groupId: string, notLive?: GroupNotLive) {
    const before = state().notLive
    if (!notLive && !before.has(groupId)) return
    const next = new Map(before)
    if (notLive) next.set(groupId, new Set(notLive.channelIds))
    else next.delete(groupId)
    useGroupsStore.setState({ notLive: next })
  }
  /** What messages to this Group may go past: only while its watch says so, as its newest answer. */
  function noteLimits(groupId: string, limits?: GroupLimits) {
    const before = state().limits
    if (JSON.stringify(before.get(groupId) ?? null) === JSON.stringify(limits ?? null)) return
    const next = new Map(before)
    if (limits) next.set(groupId, limits)
    else next.delete(groupId)
    useGroupsStore.setState({ limits: next })
  }
  /** Owner-device uncapped gates for this Group: only while its watch says so. */
  function noteUncapped(groupId: string, uncapped?: GroupUncapped) {
    const before = state().uncapped
    if (JSON.stringify(before.get(groupId) ?? null) === JSON.stringify(uncapped ?? null)) return
    const next = new Map(before)
    if (uncapped) next.set(groupId, uncapped)
    else next.delete(groupId)
    useGroupsStore.setState({ uncapped: next })
  }
  // The service that refused what older ones do not know, until this window connects again (`generation`).
  let plainFor: number | undefined
  /**
   * Asks for a watch. After an update the window can be newer than the service it runs with, which refuses `shown` and
   * more than eight channels as malformed. It is then asked once the way it knows, with the channel on screen first.
   */
  async function askToWatch(groupId: string, channelIds: string[], shown?: true) {
    const token = generation
    const plain = () => request('groups.watch', { groupId, channelIds: channelIds.slice(0, 8) })
    if (plainFor === token) return plain()
    try {
      return await request('groups.watch', { groupId, channelIds, ...(shown ? { shown } : {}) })
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 'invalid_params' || token !== generation) throw error
      const reply = await plain()
      plainFor = token
      return reply
    }
  }
  // The uncovered channel of the watched Group that its server was last asked to watch instead of another.
  let moved: string | undefined
  /** Its row says so, and the channel on screen. Only a watch that starts says that it is over. */
  function noteBehind(groupId: string, code?: Behind) {
    const before = state().behind
    if (before.get(groupId) === code) return
    const next = new Map(before)
    if (code) next.set(groupId, code)
    else next.delete(groupId)
    useGroupsStore.setState({ behind: next })
  }
  /** Starts the live updates of a Group. */
  async function watch(groupId: string, channelIds: string[], shown?: true) {
    const token = generation
    try {
      const reply = (await askToWatch(groupId, channelIds, shown)) as Partial<GroupWatchReply> | null
      if (token === generation) noteBehind(groupId)
      return reply
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (token === generation && isBehind(code)) noteBehind(groupId, code)
      throw error
    }
  }
  // How far each channel of a Group had come when the server last said so, by a message or as its watch started.
  const heads = new Map<string, Map<string, string>>()
  const noteHeads = (groupId: string, channels: unknown) => {
    if (Array.isArray(channels)) heads.set(groupId, new Map(channels.map((c: GroupWatchReply['channels'][number]) => [c.channelId, c.head])))
  }
  // The other listed Groups, for their unread counts.
  const others = otherGroups({
    async watch(groupId, channelIds) {
      const token = generation
      const reply = await watch(groupId, channelIds)
      if (token === generation) noteHeads(groupId, reply?.channels)
      return reply
    },
    note: noteCoverage,
    unwatch: (groupId) => void request('groups.unwatch', { groupId }).catch(() => {}),
    read: (groupId) => call('groups.info', { groupId }),
    held: () => watchInFlight,
    show(info) {
      if (!current() || state().chat !== chat) return
      const { groups, view } = state()
      const before = groups.find((g) => g.groupId === info.groupId)
      if (!before || BigInt(info.revision) < BigInt(before.revision)) return
      // Of the Group on screen only the counts: its details are read with its view. The open channel is being read.
      const shown = info.groupId === state().target?.groupId
      const next = shown
        ? {
            ...before,
            channels: before.channels.map((c) => {
              const unread = info.channels.find((now) => now.channelId === c.channelId)?.unread
              return unread === undefined || c.channelId === view?.channel.channelId ? c : { ...c, unread }
            })
          }
        : { ...before, ...summaryOf(info, before.hosted), unreachable: undefined }
      useGroupsStore.setState({ groups: groups.map((g) => (g === before ? next : g)) })
    }
  })
  const followOthersNow = () => {
    if (watchable && current() && ready && state().chat === chat) followOthers()
  }
  /** The rows of Groups whose live updates ended with a refusal, and the channels they had, until a list says more. */
  const refused = new Map<string, { row: GroupSummary; channelIds: string[] }>()
  /** Access to a listed Group ended: its row says so at once, and nothing else of it is shown. */
  function showRefused(groupId: string) {
    const { groups } = state()
    const before = groups.find((g) => g.groupId === groupId)
    if (!before || before.discovered || before.unreachable) return
    const row: GroupSummary = { ...before, channels: [], unreachable: 'access_denied' }
    refused.set(groupId, { row, channelIds: before.channels.map((c) => c.channelId) })
    useGroupsStore.setState({ groups: groups.map((g) => (g === before ? row : g)) })
  }
  function followOthers() {
    const { groups } = state()
    for (const [id, { row }] of refused) if (!groups.includes(row)) refused.delete(id)
    const listed = groups.filter((g) => !g.discovered && (!g.unreachable || refused.has(g.groupId)))
    others.follow(
      // One refused is watched again at the next word, with the channels it had.
      listed.map((g) => ({ groupId: g.groupId, channelIds: refused.get(g.groupId)?.channelIds ?? g.channels.map((c) => c.channelId) })),
      // The Group on screen has its own, but for one that could not be read: its connection is made from here, and
      // MMS says when that worked.
      watching ?? (state().channelError ? null : (state().target?.groupId ?? null))
    )
  }
  function clearWatchRetry() {
    if (watchRetryTimer !== undefined) {
      clearTimeout(watchRetryTimer)
      watchRetryTimer = undefined
    }
    pendingReconnect = false
  }
  function scheduleWatchRetry(target: string) {
    if (watchRetryTimer !== undefined) {
      clearTimeout(watchRetryTimer)
      watchRetryTimer = undefined
    }
    if (!watchable || !current() || !ready || state().chat !== chat || watching !== target) return
    if (pageHidden()) {
      pendingReconnect = true
      return
    }
    pendingReconnect = false
    const delay = WATCH_RETRY_DELAYS_MS[Math.min(watchRetryAttempt, WATCH_RETRY_DELAYS_MS.length - 1)]!
    watchRetryAttempt = Math.min(watchRetryAttempt + 1, WATCH_RETRY_DELAYS_MS.length - 1)
    watchRetryTimer = setTimeout(() => {
      watchRetryTimer = undefined
      if (!watchable || !current() || !ready || state().chat !== chat || watching !== target) return
      if (pageHidden()) {
        pendingReconnect = true
        return
      }
      openWatch(target)
    }, delay)
  }
  const opening = () => useGroupsStore.setState((now) => ({ openings: now.openings + 1 }))
  /** Asking again after a wait would only repeat the question: something has to change first. */
  function waitForWord() {
    clearWatchRetry()
    pendingReconnect = true
  }
  function reconnectNow() {
    if (!pendingReconnect || !watching || pageHidden()) return
    if (!watchable || !current() || !ready || state().chat !== chat) return
    pendingReconnect = false
    openWatch(watching)
  }
  function openWatch(target: string) {
    if (watchInFlight || !watchable || !current() || !ready || state().chat !== chat || watching !== target) return
    const view = state().view
    if (view?.group.groupId !== target) return
    watchInFlight = true
    const open = view.channel.channelId
    const channelIds = [open, ...view.group.channels.map((c) => c.channelId).filter((id) => id !== open)]
    const token = generation
    const ask = ++watchAsks
    const outdated = () => token !== generation || ask !== watchAsks || watching !== target
    moved = open
    watch(target, channelIds, true).then(
      (reply) => {
        if (outdated()) return
        watchInFlight = false
        queueMicrotask(followOthersNow)
        watchOpenedAt = Date.now()
        // One refused lately starts from where its waits were: it may only be ended again.
        if (Date.now() - watchRefusedAt >= 60_000) watchRetryAttempt = 0
        clearWatchRetry()
        const { channels: listed, revision, notLive, limits, uncapped } = reply ?? {}
        const channels = Array.isArray(listed) ? listed : []
        const before = covered
        covered = new Set(channels.map((c) => c.channelId))
        asked = new Set(channelIds)
        // What came in a channel between the read that showed it and now was not told: its count is read once.
        if (before && channels.some((c) => !before.has(c.channelId))) others.read(target)
        noteCoverage(target, notLive)
        noteLimits(target, limits)
        noteUncapped(target, uncapped)
        // Another channel was opened meanwhile.
        queueMicrotask(follow)
        const shown = state().view
        chat.store.setState({ live: liveFor(shown?.group.groupId === target ? shown.channel.channelId : undefined) })
        const here = shown?.group.groupId === target
        const known = heads.get(target)
        noteHeads(target, channels)
        // What came while nothing watched is read once: the Group's details unless they are still the same, which reads
        // the channel too, how far it was read elsewhere, and what an ownership offer came to.
        const missed = interrupted
        interrupted = false
        if (missed && revision !== undefined) chat.store.setState({ told: { groupId: target, revision } })
        if (missed) permissionsMissed(target, true)
        // What could not be read on the way is read now.
        opening()
        state().resumeOwed('back')
        // A message in another channel does not change the Group's revision: their counts are read for it, once.
        const further = channels.some(({ channelId, head }) => {
          const before = known?.get(channelId)
          return channelId !== shown?.channel.channelId && (before === undefined ? missed : before !== head)
        })
        const details = missed && here && (revision === undefined || revision !== shown.group.revision)
        // Messages that arrived between the first read and the watch's start are read now, after the shown head.
        if (!details && here && covered.has(shown.channel.channelId)) chat.invalidate()
        if (missed && details) {
          behind = shown.group.revision
          void state().reread('told')
        } else if (missed)
          for (const { channelId, maxRead } of channels)
            if (maxRead !== undefined) changed({ groupId: target, channelId, reason: 'read', maxRead })
        // Reading the Group again brings the counts too.
        if (further && !state().refreshing) others.read(target)
        if (missed) state().bumpTransferSignal()
      },
      (error: unknown) => {
        if (outdated()) return
        watchInFlight = false
        queueMicrotask(followOthersNow)
        covered = null
        interrupted = true
        const code = (error as { code?: string } | null)?.code
        // Not one of these channels any more: as when a running watch ends for it.
        if (code === 'access_denied') return changed({ groupId: target, reason: 'ended', error: code })
        // The Group changed since its channels were read: the next watch asks for those it has now.
        if (code === 'stale_revision') void state().reread('told')
        const full = code === 'limit'
        chat.store.setState({ live: full ? 'full' : 'reconnecting' })
        if (full) waitForWord()
        else scheduleWatchRetry(target)
      }
    )
  }
  /** `keep`: the Group is still listed, so its watch goes on for its unread counts. */
  function unwatch(keep = false) {
    const groupId = watching
    // A later visit starts a new watch and cannot tell what this one missed.
    if (interrupted && groupId) permissionsMissed(groupId, true)
    const coveredThen = covered ?? []
    const kept = keep && covered && state().groups.find((g) => g.groupId === groupId && !g.unreachable)
    clearWatchRetry()
    watchInFlight = false
    watchAsks++
    watchOpenedAt = 0
    watchRetryAttempt = 0
    interrupted = false
    moved = undefined
    watching = null
    covered = null
    chat.store.setState({ live: 'off' })
    if (kept) {
      others.adopt(kept.groupId, [...coveredThen, ...asked])
      // Its details were not read again before it left the screen, so a channel added meanwhile is not known yet.
      if (kept.revision === behind) others.read(kept.groupId)
    } else if (groupId) void request('groups.unwatch', { groupId }).catch(() => {})
    behind = undefined
  }
  // Follows the Group the window shows. A refresh clears the view for a moment but keeps the target, so it keeps the watch.
  function follow() {
    if (!watchable || !current() || !ready || state().chat !== chat) {
      others.reset()
      return void (watching && unwatch())
    }
    followShown()
    followOthers()
  }
  function followShown() {
    const target = state().target?.groupId ?? null
    if (target === watching) {
      // Another channel of the watched Group: live only if the watch covers it.
      const live = chat.store.getState().live
      if (covered && (live === 'on' || live === 'off')) {
        const channelId = state().view?.channel.channelId
        const next = liveFor(channelId)
        if (next !== live) chat.store.setState({ live: next })
        // The server can't watch it beside the others: it takes the place of one, as the person looks at it.
        if (channelId && channelId !== moved && state().notLive.get(target ?? '')?.has(channelId)) {
          const others = [...state().notLive.get(target!)!].filter((id) => id !== channelId)
          noteCoverage(target!, others.length ? { channelIds: others, reason: 'server_update' } : undefined)
          openWatch(target!)
        }
        // One added while there was no watch: the server says nothing of it, so the running watch is asked to take it up.
        const group = state().view?.group
        const lacks = (id: string) => !covered!.has(id) && !asked.has(id) && !state().notLive.get(target!)?.has(id)
        if (group?.groupId === target && group.channels.some((c) => lacks(c.channelId))) openWatch(target)
      } else if (target && !covered && !watchInFlight && watchRetryTimer === undefined && !pendingReconnect && (live === 'reconnecting' || live === 'full')) {
        openWatch(target)
      }
      return
    }
    if (watching) unwatch(true)
    const view = state().view
    if (!target || view?.group.groupId !== target) return
    watching = target
    openWatch(target)
  }
  // Plus tells MMS when the account's Groups change, and MMS has the windows read them again. A window that comes back
  // to the front asks too: MMS then reads what it could not before, or all of it while Plus can't tell. It never asks
  // while it just stays there.
  function onFocusSync() {
    if (pageHidden()) return
    heard()
    if (ownerOwed || clientOwed) void rehost()
    if (owed) void relist()
    if (!current() || !ready || !hostedState?.linked) return
    void call('groups.hosted.sync', {}).catch(() => undefined)
  }
  // MMS says once that the list changed. It is owed until a list from after that was read: the window may still be
  // connecting, reading an older list, or without an answer.
  let owed = 0
  async function relist() {
    const asked = owed
    // A first page kept from before is no answer either.
    first = undefined
    const done = current() && (await state().relist())
    if (asked !== owed || !owed) return
    if (done) owed = 0
    if (done) {
      reconnectNow()
      others.wake()
    }
  }
  let remembered = hadGroups(profile)
  function rememberGroups(now: GroupsState) {
    // Only a list that was read says that there are none.
    if (now.chat !== chat || !now.connected || now.refreshing || now.listError) return
    const has = now.groups.some((g) => !g.discovered)
    if (has === remembered) return
    remembered = has
    try {
      if (has) localStorage.setItem(hadGroupsKey(profile), '1')
      else localStorage.removeItem(hadGroupsKey(profile))
    } catch {
      /* Without storage the window connects when Chats is opened. */
    }
  }
  /** What kept an owed list from being read is over: another read ended, or the Groups are connected or online again. */
  function owedCanRun(now: GroupsState, before: GroupsState) {
    if (!owed || state().chat !== chat) return
    if ((before.refreshing && !now.refreshing) || (now.connected && !before.connected) || (now.online && !before.online))
      void relist()
  }
  /** Tells MMS whether anyone can see this window, before anything else is asked. An older service does not know it. */
  function sayVisible() {
    if (!current() || !ready || !requested) return
    const away = pageHidden()
    showAgain = false
    const said: Promise<unknown> = request('groups.away', { away }).catch((error: unknown) => {
      if (showing !== said) return
      const code = (error as { code?: string })?.code
      showAgain = passes(error) || code === 'service_timeout' || code === 'service_connection_lost' || code === 'service_reconnecting'
    })
    showing = away ? undefined : said
    void said.then(() => {
      if (showing === said) showing = undefined
    })
  }
  // Use the channel's read retry for a missed report. Older services that don't know groups.away still read normally.
  function beforeRead() {
    if (showAgain && !pageHidden()) sayVisible()
    return showing?.then(() => {
      if (showAgain) throw offline()
    })
  }
  function onVisibilityChange() {
    if (pageHidden()) return
    onFocusSync()
    reconnectNow()
    others.wake()
  }
  function changed(event: GroupWatchEvent) {
    if (!current() || !watchable || state().chat !== chat) return
    if (event.reason === 'permissions') return permissionsChanged(event)
    if (event.reason === 'reaction') return chat.reactions.changed(event)
    // Who is in the Group or its channels decides who can read them.
    if (event.reason === 'revision') {
      if (event.groupId === watching) chat.store.setState({ told: { groupId: event.groupId, revision: event.revision } })
      permissionsMissed(event.groupId)
    }
    // mousse-spaces#152 (docs/groups-wire-caps.md): what its server takes changed. The client checks each send itself.
    if (event.reason === 'limits') return noteLimits(event.groupId, event.limits)
    if (event.reason === 'uncapped') return noteUncapped(event.groupId, event.uncapped)
    if (event.reason === 'coverage') {
      noteCoverage(event.groupId, event.notLive)
      if (event.groupId !== watching || !covered) return
      covered = new Set(event.channelIds)
      const live = chat.store.getState().live
      if (live === 'on' || live === 'off') chat.store.setState({ live: liveFor(state().view?.channel.channelId) })
      return
    }
    // What an ended watch could not cover says nothing about the next one.
    if (event.reason === 'ended') {
      noteCoverage(event.groupId)
      noteLimits(event.groupId)
      noteUncapped(event.groupId)
      if (isBehind(event.error)) noteBehind(event.groupId, event.error)
    }
    if (event.reason === 'message') {
      const known = heads.get(event.groupId)
      const before = known?.get(event.channelId)
      if (known && (before === undefined || BigInt(event.head) > BigInt(before))) known.set(event.channelId, event.head)
    }
    if (event.groupId !== watching) {
      others.changed(event)
      // An answer to an ownership offer is a message there, and has to be handled within a minute.
      if (event.reason === 'message') state().bumpTransferSignal()
      if (event.reason === 'ended' && (event.error === 'access_denied' || event.error === 'trust_failed')) showRefused(event.groupId)
      return
    }
    const view = state().view
    if (event.reason === 'message') {
      if (event.mentions?.length && event.messageId) {
        const group =
          view?.group.groupId === event.groupId
            ? view.group
            : state().groups.find((g) => g.groupId === event.groupId)
        if (group) chat.recordMentions(group, event.channelId, event.head, event.messageId, event.mentions)
      }
      if (view?.group.groupId === event.groupId && view.channel.channelId === event.channelId) chat.invalidate()
      else others.read(event.groupId)
      state().bumpTransferSignal()
    } else if (event.reason === 'read') {
      // Read-position sync updates `maxRead` monotonically without pausing live updates.
      const prevGroups = state().groups
      let updated = false
      let hadUnread = false
      const groups = prevGroups.map((g) => {
        if (g.groupId !== event.groupId) return g
        return {
          ...g,
          channels: g.channels.map((c) => {
            if (c.channelId !== event.channelId) return c
            if (c.maxRead !== undefined && BigInt(event.maxRead) <= BigInt(c.maxRead)) return c
            updated = true
            if (c.unread > 0) hadUnread = true
            return { ...c, maxRead: event.maxRead }
          })
        }
      })
      if (updated) {
        useGroupsStore.setState({ groups })
        if (hadUnread) void state().reread('told')
      }
    } else if (event.reason === 'revision') {
      if (covered) covered = afterRevision(covered, event)
      asked = afterRevision(asked, event)
      if (view?.group.groupId === event.groupId && event.channelsRemoved?.includes(view.channel.channelId)) {
        // Deleted, or this person is no longer let in: nothing of it is shown while the Group is read again.
        void state().refresh()
        chat.forgotten({ groupId: event.groupId, channelId: view.channel.channelId })
      } else void state().reread('told')
    }
    else if (event.error === 'unwatched') {
      clearWatchRetry()
      covered = null
      chat.store.setState({ live: 'off' })
    } else if (event.error === 'access_denied') {
      others.refused(event.groupId)
      clearWatchRetry()
      covered = null
      chat.store.setState({ live: 'off' })
      // A leave or delete of this Group is unconfirmed: losing access is expected, and its own receipt read,
      // not this event, settles it. Keep the view and the Check again state, without the messages.
      if (state().departure?.view.group.groupId === event.groupId) return chat.forgetGroupHistory(event.groupId)
      // Removed from the Group, or refused for a moment: nothing of it is shown until it is read again, which also
      // watches it again. One refused again soon after waits, like any watch that ended.
      chat.forgetGroupHistory(event.groupId)
      const again = Date.now() - watchRefusedAt < 60_000
      watchRefusedAt = Date.now()
      if (again) {
        interrupted = true
        waitForWord()
      } else unwatch()
      void state().refresh()
    } else {
      covered = null
      interrupted = true
      // The server went back to an earlier state: what is shown may not be in it.
      if (event.error === 'reset_required') chat.forgetGroupHistory(event.groupId)
      if (watchOpenedAt && Date.now() - watchOpenedAt > 10_000) watchRetryAttempt = 0
      const full = event.error === 'limit'
      chat.store.setState({ live: full ? 'full' : 'reconnecting' })
      if (full) waitForWord()
      else scheduleWatchRetry(event.groupId)
    }
  }
  const port: ChatPort = {
    chat,
    online: () => current() && ready,
    subscribe(fn) {
      notify = fn
      return () => {
        notify = undefined
      }
    },
    async 'groups.list'(input) {
      const cached = first
      first = undefined
      const page = cached ?? (await call('groups.list', input))
      if (page.hostedInvites) port['groups.invite'] ??= (input) => call('groups.invite', input)
      return page
    },
    'groups.info': (input) => call('groups.info', { ...input, includeLook: true }),
    'groups.channels.info': (input) => call('groups.channels.info', input),
    edits: new Set()
  }
  // Offer exactly what the client advertised. An older client or service (no `groups.capabilities`) offers none.
  function attachCapabilities(capabilities: readonly string[]) {
    const has = (method: string) => capabilities.includes(method)
    watchable = has('groups.watch')
    const edits = new Set<ChatEdit>(CHAT_EDIT_METHODS.filter((method) => has(CHAT_EDIT_OPS[method])))
    // Removing a bot affects other people: only where a lost answer can be read back.
    if (!has('groups.commands.status')) edits.delete('groups.bots')
    port.edits = edits
    messageMeta = has('groups.messages.meta')
    olderPages = has('groups.history')
    sentNames = olderPages && has('groups.messages.sent')
    recoverable = has('groups.send.recoverable')
    reactable = GROUP_REACTION_METHODS.every(has)
    for (const method of CHAT_EDIT_METHODS)
      if (edits.has(method)) port[method] = ((input: never) => call(CHAT_EDIT_OPS[method], input)) as never
      else delete port[method]
    // The client takes exactly its own fields.
    if (edits.has('groups.bots'))
      port['groups.bots'] = ({ action: _, ...input }) => call('groups.bots.remove', input)
    if (has('groups.commands.status'))
      port['groups.commands.status'] = (input) => call('groups.commands.status', input)
    else delete port['groups.commands.status']
    // Approvals need the status read too, to settle a lost decision.
    for (const method of ['groups.pending.list', 'groups.pending.decide'] as const)
      if (APPROVAL_METHODS.every(has)) port[method] = ((input: never) => call(method, input)) as never
      else delete port[method]
    if (has('groups.invite')) port['groups.invite'] = (input) => call('groups.invite', input)
    else delete port['groups.invite']
    if (has('groups.devices')) port['groups.devices'] = (input) => call('groups.devices', input)
    else delete port['groups.devices']
    if (GROUP_TRANSFER_METHODS.every(has)) {
      port.transfer = {
        offer: (input) => call('groups.transfer.offer', input),
        pending: (input) => call('groups.transfer.pending', input),
        accept: (input) => call('groups.transfer.accept', input),
        status: (input) => call('groups.transfer.status', input)
      }
    } else delete port.transfer
    for (const method of MEMBER_BOT_METHODS)
      if (has(method)) port[method] = ((input: never) => call(method, input)) as never
      else delete port[method]
    trusts = GROUP_TRUST_METHODS.every(has)
    port.join = CHAT_JOIN_METHODS.every(has)
      ? chatGroupJoin(`chat:${profile}`, call, () => hostedBase, trusts ? call : undefined)
      : undefined
    if (!port.join) delete port.join
    servers = offersServers(capabilities)
    linkPermissions(call as never, capabilities)
    composeCreation()
  }
  // A signal while a hosted read or a discovery runs (networking turned on: the helper starts, then serves Plus) is
  // read once more after it.
  let again = false
  async function discover() {
    requested = true
    // Asked again while discovering (networking came on meanwhile): the hosted state is read again once it ends.
    if (probing) return void (again = true)
    if (!current() || !ready || state().connected) return
    const token = generation
    probing = true
    try {
      const page = await call('groups.list', {})
      if (token !== generation || !current() || state().connected) return
      // A page that was loaded again shares its connection with the one before, which said that it was hidden as it went.
      sayVisible()
      // Hosted Groups need a helper that serves Plus Spaces: with an older one nothing changes.
      const ask = ++hostedAsks
      const hosted = await readHosted()
      if (token !== generation || !current() || state().connected) return
      if (ask === hostedAsks) whose(hosted)
      attachCreation(hosted)
      // Not known is not none: a window that took it so would offer nothing more until it reconnects.
      let advertised: GroupCapabilities | undefined
      let waited = false
      for (;;) {
        let known = true
        const since = words
        advertised = await call('groups.capabilities', {}).catch((error: unknown) => {
          // Only a service from before this question offers nothing. After any other failure it is not known.
          known = NOT_ASKED_YET.has((error as { code?: unknown } | null)?.code)
          return undefined
        })
        if (token !== generation || !current() || state().connected) return
        if (known) break
        waited = true
        // MMS starts its client again by itself, and says when it runs.
        if (since === words) await word()
        if (token !== generation || !current() || state().connected) return
      }
      const listed: string[] = Array.isArray(advertised?.capabilities) ? advertised.capabilities : []
      attachCapabilities(listed)
      first = waited ? undefined : page
      await state().connect(profile, port)
    } catch {
      /* No provisioned chat capability. */
    } finally {
      if (token === generation) probing = false
      if (again) void rehost()
    }
  }
  // Whoever waits for something to change: MMS says something, the window comes back, or this ends.
  const waiting = new Set<() => void>()
  // One said while a question was on its way counts too.
  let words = 0
  const word = () => new Promise<void>((resolve) => void waiting.add(resolve))
  function heard() {
    words++
    const all = [...waiting]
    waiting.clear()
    for (const go of all) go()
  }
  let hostedKey = ''
  // The scope last served, kept while no helper serves one.
  let accountKey = ''
  let hostedState: HostedGroupsState | undefined
  let servers = false
  let trusts = false
  function attachCreation(hosted: HostedGroupsState | undefined) {
    hostedKey = hosted?.available ? hosted.recoveryScope : ''
    accountKey = hostedKey || accountKey
    hostedState = hosted
    composeCreation()
  }
  // Plus-hosted creation when the helper serves it, and the profile's own server when its client offers pairing.
  // The Plus adapter alone: a Mousse Plus invitation signs in and checks Plus the same way before applying.
  let hostedBase: ReturnType<typeof hostedCreation> | undefined
  function composeCreation() {
    const base = (hostedBase = hostedState?.available ? hostedCreation(hostedState, call) : undefined)
    port.creation = servers && hostedState ? serverCreation(call, hostedState, base, trusts ? call : undefined) : base
  }
  // The helper can start after this window attached, and a sign-in or sign-out rotates the account scope: read the
  // hosted state again on those signals and reconnect only when it changed, as `connect` rotates `creation`.
  let rereading = false
  // MMS could not say whose Groups these are: it is asked once more at its next word, or when the helper changes.
  let ownerOwed = false
  // A first sign-in can finish before the new chat client answers. Its next list can arrive under the same account.
  let clientOwed = false
  // False once an older service shows it says nothing about the owner: then text is kept by Group, channel and
  // membership alone. Until then no answer means not known.
  let ownerTold: boolean | undefined
  // Only the answer to the newest question says whose Groups these are: an older one can be about the account before.
  let hostedAsks = 0
  /** The hosted state, or undefined when it can't be read now. */
  async function readHosted(): Promise<HostedGroupsState | undefined> {
    try {
      const hosted = await call('groups.hosted.state', {})
      ownerTold ||= hosted.groupsOwner !== undefined
      return hosted
    } catch (error) {
      if (!PASSING.has((error as { code?: unknown } | null)?.code)) ownerTold ??= false
      return undefined
    }
  }
  /** Notes whose Groups these are. True when text waits for a new list. While MMS can't tell, or did not answer, that is owed. */
  function whose(hosted: HostedGroupsState | undefined): boolean {
    const now = hosted?.groupsOwner ?? (ownerTold === false ? '' : null)
    ownerOwed = now === null
    return chat.identify(now)
  }
  async function rehost() {
    if (!current() || !ready || !requested) return
    if (rereading) return void (again = true)
    rereading = true
    again = false
    const token = generation
    const ask = ++hostedAsks
    try {
      const hosted = await readHosted()
      if (token !== generation || !current()) return
      // Something changed since this was asked, maybe the account: only the next answer counts.
      if (again) return
      const waiting = ask === hostedAsks && whose(hosted)
      // A failed probe says nothing about the account or helper: keep the current session and list.
      if (!hosted) return
      const next = hosted.available ? hosted.recoveryScope : ''
      if (next === hostedKey && !clientOwed) return void (waiting && state().refresh())
      if (state().chat === chat) {
        const changed = !!next && !!accountKey && next !== accountKey
        // With no chat profile yet MMS can provision one only after sign-in. Read the new client's
        // advertised methods before reconnecting, leaving an existing applicant and its preview intact.
        let attached = false
        if ((changed || clientOwed) && hosted.linked && !port.join) {
          const since = words
          let older = false
          const offered = await call('groups.capabilities', {}).catch((error: unknown) => {
            older = NOT_ASKED_YET.has((error as { code?: unknown } | null)?.code)
            return undefined
          })
          if (again || token !== generation || !current() || state().chat !== chat) return
          if (Array.isArray(offered?.capabilities) && offered.capabilities.length) {
            attachCapabilities(offered.capabilities)
            attached = true
          }
          // MMS also answers with an empty list while there is no provisioned client.
          clientOwed = !attached && !older
          if (clientOwed && since !== words) again = true
        } else if (changed) clientOwed = false
        if (next === hostedKey && !attached) return void (waiting && state().refresh())
        attachCreation(hosted)
        // Reconnect for a new account or the first client. A helper restart alone says nothing about the Groups shown.
        if (!changed && !attached) {
          useGroupsStore.setState({
            creation: port.creation
              ? { port: port.creation, scope: port.creation.recoveryScope, ...(next ? {} : { away: true as const }) }
              : null
          })
          if (waiting) void state().refresh()
        } else {
          if (changed) {
            chat.forgetAllHistory()
            // Nothing written under the last account goes out before the Groups of this one are listed.
            chat.interrupt()
          }
          // MMS clears an account that left. Here the helper may only not have read its sign-in yet.
          await state().connect(profile, port)
        }
      } else if (!state().connected && next) void discover()
    } finally {
      rereading = false
      // A discovery that still runs reads it again when it ends: asking until then would never pause.
      // An answer dropped because the client restarted meanwhile is asked for again too.
      if ((again || token !== generation) && !probing) void rehost()
    }
  }
  function connection(up: boolean) {
    if (!current()) return
    generation++
    first = undefined
    probing = false
    ready = up
    // What was deleted while the service was away was not told: show what it still keeps.
    chat.forgetAllHistory()
    resetPermissions()
    // The service or its client restarted: watch again once the Group shows.
    if (watching) unwatch()
    // The watches of the other Groups went with the connection too, and nothing says so.
    others.reset()
    chat.interrupt()
    // The account may have changed while the service was away: `rehost` below asks.
    if (up && ownerTold !== false) chat.holdDrafts()
    if (notify) notify()
    else if (up && requested) void discover()
    if (up && notify) void rehost()
  }
  const { app, chats, netEngine } = window.mousse
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', sayVisible, true)
    document.addEventListener('visibilitychange', onVisibilityChange)
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', onFocusSync)
    window.addEventListener('beforeunload', onUnload)
  }
  const off = [
    () => {
      owed = 0
    },
    useGroupsStore.subscribe(owedCanRun),
    useGroupsStore.subscribe(rememberGroups),
    () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', sayVisible, true)
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onFocusSync)
        window.removeEventListener('beforeunload', onUnload)
      }
    },
    netEngine?.onChanged?.((change) => {
      if (!change.profileId || change.profileId === profile) void rehost()
    }),
    app?.onServiceConnectionChanged?.((s) => connection(s === 'ready')),
    app?.onWindowReconnected?.(() => connection(true)),
    chats?.onGroupWatch?.(changed),
    chats?.onGroupsForgotten?.((what) => {
      if (current() && what.profileId === profile) chat.forgotten(what)
    }),
    useGroupsStore.subscribe(follow),
    chats?.onGroupsChanged?.((change) => {
      if (!current() || change.profileId !== profile) return
      useGroupsStore.setState((now) => ({ words: now.words + 1 }))
      heard()
      if (ownerOwed || clientOwed) void rehost()
      if (change.reason === 'list') {
        opening()
        state().resumeOwed('list')
        owed++
        return void relist()
      }
      if (change.reason === 'send') state().resumeOwed('answer')
      if (!notify) return
      if (change.reason === 'send') chat.invalidate()
      else {
        const wasReady = ready
        // Only the client restarted: with live updates, read the Groups again once and watch again.
        // Without live updates this stays as before: the view waits for Refresh Groups.
        if (wasReady && watchable) {
          generation++
          first = undefined
          probing = false
          if (watching) unwatch()
          others.reset()
          chat.interrupt()
          notify()
        } else {
          connection(false)
          ready = wasReady
        }
      }
    })
  ]
  return {
    discover,
    dispose() {
      queueMicrotask(heard)
      off.forEach((stop) => stop?.())
      unwatch()
      others.reset(true)
      park(profile, chat.outbox.park())
      live = false
      linkPermissions(undefined)
      if (state().chat === chat) void state().connect(profile, null)
    }
  }
}

export function useProfileGroups(profile: string | null, visible: boolean) {
  const link = useRef<ReturnType<typeof profileGroups> | null>(null)
  useEffect(() => {
    if (!profile) return
    const session = profileGroups(profile)
    link.current = session
    return () => {
      session.dispose()
      link.current = null
    }
  }, [profile])
  useEffect(() => {
    // A message in a Group is alerted whatever the window shows, so one that has Groups does not wait for Chats.
    if (visible || (profile && hadGroups(profile))) void link.current?.discover()
  }, [profile, visible])
}

/** Tells the main process which channel is on screen (`onScreen`: the Group's page is), so it does not alert its messages. */
export function useViewedGroup(onScreen: boolean) {
  const groupId = useGroupsStore((s) => (onScreen && s.connected ? s.target?.groupId : undefined))
  const channelId = useGroupsStore((s) => (onScreen && s.connected ? s.target?.channelId : undefined))
  useEffect(() => {
    void window.mousse.app.setViewedGroup?.(groupId && channelId ? { groupId, channelId } : null)?.catch(() => undefined)
  }, [groupId, channelId])
}
