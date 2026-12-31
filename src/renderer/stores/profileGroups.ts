import { useEffect, useRef } from 'react'
import { createStore } from 'zustand/vanilla'
import { GROUP_CACHED, GROUP_CHAT_METHODS, GROUP_TRANSFER_METHODS, GROUP_TRUST_METHODS, groupMentionsFit } from '../../shared/groups'
import type {
  GroupCachedInput,
  GroupCachedReply,
  GroupForgotten,
  GroupInfo,
  GroupCalls,
  GroupCapabilities,
  GroupCreationAdapter,
  GroupMethod,
  GroupsAdapter,
  GroupSend,
  GroupSummary,
  GroupUnsentCalls,
  GroupWatched, GroupWatchEvent, GroupWatchReply, GroupLimits, GroupUncapped,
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
import type { GroupChangeCalls } from '../../shared/groupChanges'
import type { GroupPictureCalls } from '../../shared/groupPictures'
import { createGroupChanges, isEditBox } from './groupChanges'
import { createGroupFiles } from './groupFiles'
import { createGroupPictures } from './groupPictures'
import { isBehind, useGroupsStore, type Behind, type GroupsState, type GroupView, summaryOf } from './groupsStore'
import { afterRevision, otherGroups } from './otherGroups'
import { passes } from './groupReads'
import {
  afterSave, canSendText, channelNames, draftNames, draftReply, draftText, draftTo, editDraft, joinDrafts, lockDraft, replyDraft, sameNamesIn, sentText,
  type GroupDraft, type GroupEdit, type GroupReply
} from '../components/groups/groupMentions'
import { isInList, MAIN_LIST } from '../../shared/groupCopy'
import type { PrivateWith } from '../../shared/groupPermissions'
import { showToast } from '../components/ui/Toast'
import { createGroupHistory, pageHidden } from './groupHistory'
import { createGroupReactions } from './groupReactions'
import { isRepliesBox, repliesBox, repliesOpen } from './groupReplies'
import { createGroupOutbox, nobodys, unsent, type ParkedMessages } from './groupOutbox'
import { offersServers, serverCreation } from './serverGroupCreation'
import { hostedCreation } from './hostedGroupCreation'
import { CHAT_JOIN_METHODS, chatGroupJoin } from './chatGroupJoin'

type Calls = GroupCalls & GroupChangeCalls & GroupFileCalls & GroupPictureCalls & HostedGroupCalls & GroupUnsentCalls & { [GROUP_CACHED]: [GroupCachedInput, GroupCachedReply] } & { 'groups.capabilities': [Record<string, never>, GroupCapabilities] }

/** Where a scrolled-up reader is: the first message in sight, its number and its distance from the top. */
export type ReadingPlace = { messageId: string; offset: number; sequence?: string }
// Each profile attachment owns its own store. Display names and revisions can change.
const channelKey = (group: Pick<GroupSummary, 'groupId' | 'myMemberId'>, channelId: string) =>
  JSON.stringify([group.groupId, channelId, group.myMemberId])
const key = (view: GroupView) => channelKey(view.group, view.channel.channelId)
/** The box of a private conversation in that channel, of a new one under a message, of replies or of a message being changed: a draft of its own. */
const privateKey = (view: GroupView, place: string) => JSON.stringify([...(JSON.parse(key(view)) as string[]), place])
/** The channel a draft belongs to, also one with a place of its own. */
const channelOf = (id: string) => JSON.stringify((JSON.parse(id) as string[]).slice(0, 3))
const placeOf = (id: string) => (JSON.parse(id) as string[])[3]
/** Whether this person may write in a box: only admins may where a channel says so, also in replies. */
const canWrite = ({ channel, group }: GroupView, place?: string) =>
  !channel.adminsOnly || group.role !== 'member' || (place !== undefined && !isRepliesBox(place))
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
  call: <M extends GroupMethod | keyof GroupChangeCalls | keyof GroupUnsentCalls | keyof GroupFileCalls | keyof GroupPictureCalls | typeof GROUP_CACHED>(method: M, input: Calls[M][0]) => Promise<Calls[M][1]>,
  online: () => boolean = () => true,
  parked?: ParkedMessages,
  /** Until MMS knows that the window shows again: it would refuse what is asked before. */
  shown: () => Promise<unknown> | undefined = () => undefined,
  /** Whether the Group's client knows a send again after a restart, so it can be kept until it is confirmed. */
  recovers: () => boolean = () => false,
  /** MMS holds the Groups of another account than it told, or can't tell any more: it is asked again (`identify`). */
  askOwner: () => void = () => undefined
) {
  const store = createStore(() => ({
    drafts: new Map<string, GroupDraft>(),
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
  // Unsent text nobody can reach now, by channel and member: its Group is not listed, or it is not known whose Groups
  // these are. In memory only. It comes back when they are the same account's and a new list shows that Group, channel
  // and membership.
  const held = new Map<string, GroupDraft>()
  // Whose text that is, as MMS says whose Groups these are. `unsure`: it could not say since.
  let owner: string | undefined
  let unsure = false
  // Another account than the one that opened what is shown, until the Group answers it.
  let switched = false
  // The reader's place in the channel last shown, kept while its view is read again.
  let place: { target: object; at: ReadingPlace } | undefined
  const files = createGroupFiles(call, recovers)
  const pictures = createGroupPictures(call)
  function invalidate() {
    store.setState((s) => ({ revision: s.revision + 1 }))
  }
  function current(view: GroupView): boolean {
    const s = state()
    return s.view === view && s.online && s.chat?.store === store
  }
  const history = createGroupHistory({
    call, key, channelKey, current, invalidate,
    shows: shown,
    read: (view) => store.setState({ read: view }),
    isRead: (view) => store.getState().read === view,
    reading: () => (place && place.target === state().target ? place.at.sequence : undefined),
    outbox: () => outbox,
    lost: forgetPermissions,
    forgetFiles: (groupId, channelId) => files.forget(groupId, channelId),
    pictures
  })
  const reactions = createGroupReactions(call, () => history)
  const changes = createGroupChanges({
    call,
    files,
    owner: () => (unsure ? undefined : owner),
    history: () => history,
    key: (view, place) => (place === undefined ? key(view) : privateKey(view, place)),
    draft: (id) => store.getState().drafts.get(id),
    setDraft,
    onScreen({ groupId, channelId }) {
      const { view } = state()
      return !!view && current(view) && view.group.groupId === groupId && view.channel.channelId === channelId
    }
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
      // With live updates it comes by itself.
      const { view } = state()
      if (view && key(view) === id && !history.live(id)) invalidate()
    },
    denied: (id) => {
      const { view } = state()
      if (view && current(view) && key(view) === id) void state().refresh()
    },
    failed: (id, maybe, { channelId, parentId }) => {
      const { view } = state()
      // On screen the message says so itself.
      const here = view && key(view) === id
      if (here && (!parentId || repliesOpen(channelId, parentId))) return
      const where = outbox.store.getState().missing.has(id) ? 'It is under Unsent messages in Groups.' : `Open its ${here ? 'replies' : 'channel'} to try again.`
      showToast({ key: 'groups.failed', tone: 'attention', message: `A Group message ${maybe ? 'may not have been' : 'was not'} sent. ${where}` })
    }
  }, parked, true)
  outbox.store.subscribe(history.settled)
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
    outbox.allow(allowed, [...saving].map(channelOf))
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
  /** `kept`: it comes from what is kept of this person's drafts, so there is nothing to keep. */
  function setDraft(id: string, draft: GroupDraft, kept = false) {
    const drafts = new Map(store.getState().drafts)
    if (draft) drafts.set(id, draft)
    else drafts.delete(id)
    store.setState({ drafts })
    const place = placeOf(id)
    if (!kept && !isRepliesBox(place) && !isEditBox(place)) privateDraftChanged(id, draft)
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
    history,
    reactions,
    changes,
    files,
    pictures,
    outbox,
    key,
    channelKey,
    invalidate,
    place: () => (place && place.target === state().target ? place.at : undefined),
    keepPlace(at: ReadingPlace | undefined) {
      const target = state().target
      place = at && target ? { target, at } : undefined
    },
    privateKey,
    /** `place`: of a box with a draft of its own. Emptying a box leaves its lock and its reply as they are. */
    edit(view: GroupView, text: string, edit?: GroupEdit, place?: string) {
      const id = place === undefined ? key(view) : privateKey(view, place)
      if (!current(view) || !canWrite(view, place)) return
      const before = store.getState().drafts.get(id)
      this.setDraft(id, text || draftTo(before) || draftReply(before) ? editDraft(view, before ?? '', text, edit) : '')
      say(id)
    },
    /** Makes what is in the box of a private conversation a reply to this message there, or no reply. */
    reply(view: GroupView, to: GroupReply | undefined, place: string) {
      if (!current(view)) return
      const id = privateKey(view, place)
      this.setDraft(id, replyDraft(store.getState().drafts.get(id) ?? '', to))
      say(id)
    },
    setDraft,
    /** Closes the lock of a box for these people and bots, or opens it. */
    lock(view: GroupView, to: PrivateWith | undefined, place?: string) {
      if (!current(view)) return
      const id = place === undefined ? key(view) : privateKey(view, place)
      this.setDraft(id, lockDraft(store.getState().drafts.get(id) ?? '', to))
    },
    /** Access or posting rights were lost. Without posting rights alone (`keepHistory`) the messages stay readable. */
    forgetDrafts(group?: GroupSummary, channelId?: string, keepHistory = false) {
      if (!keepHistory) {
        history.forgotten({ groupId: group?.groupId, channelId })
        changes.forget(group?.groupId, channelId)
      }
      files.clear((id) => {
        const [groupId, channel] = JSON.parse(id) as string[]
        return (!group || groupId === group.groupId) && (!channelId || channel === channelId)
      })
      const drafts = new Map(store.getState().drafts)
      for (const id of [...held.keys()]) {
        const [groupId, channel] = JSON.parse(id) as string[]
        if ((!group || groupId === group.groupId) && (!channelId || channel === channelId)) held.delete(id)
      }
      for (const id of [...drafts.keys()]) {
        const [groupId, channel, , place] = JSON.parse(id) as string[]
        if (group && (groupId !== group.groupId || (channelId && channel !== channelId))) continue
        // What was written privately there goes with it. Losing only the right to post leaves it.
        if (!group || !keepHistory || place === undefined || isRepliesBox(place)) drafts.delete(id)
      }
      store.setState({ drafts })
    },
    /** Another account signed in, or out: nothing read before is shown again. */
    forgetAllHistory() {
      history.forgotten({})
    },
    /** MMS deleted what it kept, for whichever window lost access or because its time was over. */
    forgotten(what: GroupForgotten) {
      history.forgotten(what)
      const { groupId, channelId } = what
      // The open channel asks the server what it may still show. While its own leave is being settled it stays as it is.
      const { view, departure } = state()
      if (view && (groupId ?? view.group.groupId) === view.group.groupId && (channelId ?? view.channel.channelId) === view.channel.channelId && departure?.view.group.groupId !== view.group.groupId)
        invalidate()
    },
    /** The Group refused this device: nothing of it is shown, or sent to it, until it admits it (`outbox.admit`). */
    forgetGroupHistory(groupId: string) {
      history.forgotten({ groupId })
      outbox.refuse(groupId)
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
      void changes.read()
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
      pictures.again()
      void goOn()
      // As for text below: only a list that has the Group says that its channel is gone.
      const here = new Set(groups.filter((g) => g.channels.length).map((g) => g.groupId))
      files.clear((id) => !allowed.has(channelOf(id)) && here.has(JSON.parse(id)[0]))
      history.only(allowed)
      const { drafts } = store.getState()
      if (!drafts.size && !held.size) return void store.setState({ holding: unsure })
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
        drafts: kept
      })
    },
    /** A complete list that was read quietly. What waits goes on by it, also what a window that closed had not sent yet. */
    relisted(groups: GroupSummary[]) {
      listedNow = channelsOf(groups)
      pictures.again()
      void goOn()
    },
    /** The connection, the Group's client or the account changed: nothing goes out before the Groups are listed again. */
    interrupt() {
      listedNow = undefined
      taking++
      outbox.interrupt(unsure || owner === undefined)
    },
    /** Whether leaving now loses a message that was sent. */
    losing: () => saving.size > 0 || outbox.sending() || changes.losing(),
    /**
     * Keeps the message on this computer, then empties its box and shows it in the channel; the outbox delivers it in the
     * background. What can't be kept stays in the box, which says why, until the person sends it `anyway`: then it is in
     * this window alone. So it is, without asking, while the Group's client can't know a send again later.
     * `reply`: from the box under a message's replies. Whether it left the box: it is sent from here, or its own row says
     * why not.
     */
    async send(view: GroupView, text: string, anyway = false, reply?: Pick<GroupSend, 'parentId' | 'alsoInChannel'> & { parentId: string }): Promise<boolean> {
      const { group, channel } = view
      if (!current(view) || !canWrite(view)) return false
      const sentTo = key(view)
      const id = reply ? privateKey(view, repliesBox(reply.parentId)) : sentTo
      // Pressed twice, or while the last one is still being saved.
      if (saving.has(id)) return false
      const draft = store.getState().drafts.get(id) ?? text
      // Behind the lock: it goes to its own readers, never to the channel (`privateConversations`).
      if (draftText(draft) !== text || draftTo(draft)) return false
      // All of them or none: a file still being added, or one that failed, holds the message back.
      const attached = files.ready(id)
      if (!attached || !canSendText(text, undefined, attached)) return false
      // A message with files is always kept first: its files are nowhere else.
      if (attached.length && !recovers()) return false
      const words = sentText(text)
      const names = draftNames(draft, channelNames(view))
      // Past the old limits only where this Group's live watch takes it; MMS checks it again as it sends.
      if (!groupMentionsFit(names.mentions.length, state().limits.get(group.groupId))) return false
      const before = tried.get(id)?.input
      const input: GroupSend = before?.text === words && sameNamesIn(before, names) &&
          (before.files ?? []).map((f) => f.fileId).join() === attached.map((f) => f.fileId).join() && before.alsoInChannel === reply?.alsoInChannel ? before : {
        groupId: group.groupId,
        channelId: channel.channelId,
        clientMessageId: messageId(),
        text: words,
        ...names,
        ...reply,
        ...(attached.length ? { files: attached } : {}),
        ...(recovers() ? { createdAt: Date.now() } : {})
      }
      tried.set(id, { input, draft })
      const known = () => (unsure ? undefined : owner)
      const whose = known()
      const written = { groupName: group.name, channelName: channel.name }
      const here = () => {
        kept(id, input)
        outbox.add(sentTo, input, written)
        return true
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
        const after = outbox.head(sentTo)
        const { order } = await call('groups.unsent.save', {
          input: input as KeptGroupSend,
          owner: whose,
          myMemberId: group.myMemberId,
          groupName: group.name,
          channelName: channel.name,
          ...(after === undefined ? {} : { after })
        })
        // Someone else signed in meanwhile: it waits for its owner.
        if (owner !== whose) return false
        kept(id, input)
        if (known() === whose) outbox.add(sentTo, input, { ...written, saved: order })
        return true
      } catch (error) {
        if (known() !== whose) return false
        const why = NOT_KEPT[(error as { code?: string } | null)?.code ?? ''] ?? 'later'
        if (why === 'unprotected' && unprotected && !input.files) return here()
        say(id, why)
        return false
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
  let recoverable = false
  const chat = conversation(call, () => current() && ready, parked.get(profile), beforeRead, () => recoverable, () => {
    ownerOwed = true
    void rehost()
  })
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
  async function watch(groupId: string, channelIds: string[]) {
    const token = generation
    try {
      const reply = (await request('groups.watch', { groupId, channelIds })) as Partial<GroupWatchReply> | null
      if (token === generation) {
        noteBehind(groupId)
        chat.outbox.updated(groupId)
      }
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
    },
    unwatch: (groupId) => void request('groups.unwatch', { groupId }).catch(() => {}),
    read: (groupId) => call('groups.info', { groupId }),
    held: () => {
      const { refreshing, target, view, channelError } = state()
      return watchInFlight || refreshing || (!!target && !view && !channelError)
    },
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
              const now = info.channels.find((now) => now.channelId === c.channelId)
              if (!now) return c
              const seen = c.channelId === view?.channel.channelId && chat.history.sees(view, MAIN_LIST)
              return { ...c, unread: seen ? c.unread : now.unread, unreadReplies: now.unreadReplies }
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
    watch(target, channelIds).then(
      (reply) => {
        if (outdated()) return
        watchInFlight = false
        queueMicrotask(followOthersNow)
        watchOpenedAt = Date.now()
        // One refused lately starts from where its waits were: it may only be ended again.
        if (Date.now() - watchRefusedAt >= 60_000) watchRetryAttempt = 0
        clearWatchRetry()
        const { channels: listed, revision, limits, uncapped } = reply ?? {}
        const channels = Array.isArray(listed) ? listed : []
        cover(target, channels)
        asked = new Set(channelIds)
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
        if (missed && details) {
          behind = shown.group.revision
          void state().reread('told')
        } else if (missed)
          for (const { channelId, maxRead } of channels)
            if (maxRead !== undefined) readUpTo(target, channelId, maxRead)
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
  /** The channels the watch of the shown Group covers now. Its answer says so, and an event that can come before it. */
  function cover(groupId: string, channels: readonly GroupWatched[]) {
    const before = covered
    covered = new Set(channels.map((c) => c.channelId))
    // What came in a channel between the read that showed it and now was not told: its count is read once.
    if (before && channels.some((c) => !before.has(c.channelId))) others.read(groupId)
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
    // What the shown Group is asked for now goes first.
    queueMicrotask(followOthersNow)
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
        // One added while there was no watch: the server says nothing of it, so the running watch is asked to take it up.
        const group = state().view?.group
        const lacks = (id: string) => !covered!.has(id) && !asked.has(id)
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
  /** This person read the main list of a channel up to here, on any device. */
  function readUpTo(groupId: string, channelId: string, maxRead: string) {
    const channel = state().groups.find((g) => g.groupId === groupId)?.channels.find((c) => c.channelId === channelId)
    if (!channel || (channel.maxRead !== undefined && BigInt(maxRead) <= BigInt(channel.maxRead))) return
    const head = heads.get(groupId)?.get(channelId)
    const all = head !== undefined && BigInt(maxRead) >= BigInt(head)
    chat.history.mark(groupId, channelId, { unread: all ? 0 : channel.unread, maxRead })
    if (!all && channel.unread) void state().reread('told')
  }
  function changed(event: GroupWatchEvent) {
    if (!current() || !watchable || state().chat !== chat) return
    if (event.reason === 'permissions') return permissionsChanged(event)
    // Who is in the Group or its channels decides who can read them.
    if (event.reason === 'revision') {
      if (event.groupId === watching) chat.store.setState({ told: { groupId: event.groupId, revision: event.revision } })
      permissionsMissed(event.groupId)
    }
    // mousse-spaces#152 (docs/groups-wire-caps.md): what its server takes changed. The client checks each send itself.
    if (event.reason === 'limits') return noteLimits(event.groupId, event.limits)
    if (event.reason === 'uncapped') return noteUncapped(event.groupId, event.uncapped)
    if (event.reason === 'coverage') {
      chat.history.covered(event.groupId, event.channels)
      if (event.groupId !== watching || !covered) return
      cover(event.groupId, event.channels)
      const live = chat.store.getState().live
      if (live === 'on' || live === 'off') chat.store.setState({ live: liveFor(state().view?.channel.channelId) })
      return
    }
    // What an ended watch said of its server says nothing about the next one.
    if (event.reason === 'ended') {
      noteLimits(event.groupId)
      noteUncapped(event.groupId)
      if (isBehind(event.error)) noteBehind(event.groupId, event.error)
      chat.history.ended(event.groupId)
    }
    if (event.reason === 'messages' || event.reason === 'reset' || event.reason === 'read') chat.history.heard(event)
    // A reaction or an edit changes no count, and is no answer to anything.
    const fresh = event.reason === 'messages' && event.messages.some((m) => BigInt(m.sequence) > BigInt(event.known))
    if (event.reason === 'messages') {
      const known = heads.get(event.groupId)
      for (const { sequence } of event.messages) if (known && BigInt(sequence) > BigInt(known.get(event.channelId) ?? '0')) known.set(event.channelId, sequence)
      if (!fresh && !event.messages.some((m) => m.removed)) return
    }
    if (event.groupId !== watching) {
      others.changed(event)
      // An answer to an ownership offer is a message there, and has to be handled within a minute.
      if (fresh) state().bumpTransferSignal()
      if (event.reason === 'ended' && (event.error === 'access_denied' || event.error === 'trust_failed')) showRefused(event.groupId)
      return
    }
    const view = state().view
    if (event.reason === 'reset') return
    if (event.reason === 'messages') {
      const here = view?.group.groupId === event.groupId && view.channel.channelId === event.channelId
      // What comes into a list on screen is read as it comes.
      if (!here || event.messages.some((m) => !chat.history.sees(view, isInList(m, MAIN_LIST) ? MAIN_LIST : m.parentId!))) others.read(event.groupId)
      if (fresh) state().bumpTransferSignal()
    } else if (event.reason === 'read' && event.parentId !== undefined) others.read(event.groupId)
    else if (event.reason === 'read') readUpTo(event.groupId, event.channelId, event.maxRead)
    else if (event.reason === 'revision') {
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
    recoverable = has('groups.send.recoverable')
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
    chats?.onGroupChanges?.((what) => {
      if (current() && what.profileId === profile) void chat.changes.read()
    }),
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
      if (change.reason === 'send') {
        const { view } = state()
        if (!view || !chat.history.live(chat.key(view))) chat.invalidate()
      }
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
