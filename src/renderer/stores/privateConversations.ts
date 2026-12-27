import { create } from 'zustand'
import { createStore } from 'zustand/vanilla'
import type { GroupReceipt } from '../../shared/groups'
import type { GroupAudience, PrivateConversation, PrivateWith } from '../../shared/groupPermissions'
import { afterSave, draftText, joinDrafts, selectedIds, channelBots, type GroupDraft, type GroupEdit } from '../components/groups/groupMentions'
import type { Outgoing } from './groupOutbox'
import { isRefusal, onPermissionsForgotten, permissionCall, permissionsChanged } from './groupPermissions'
import type { GroupView } from './groupsStore'
import type { ProfileChat, ReadingPlace } from './profileGroups'

/**
 * Private conversations of the open Group: which one is beside the channel, and the messages on their way to one. They
 * go out one at a time under the same ID for every try, with the readers the person saw. They stay in this window alone.
 */

/** `under`: a new one about that message. `conversationId`: one that is there. Neither: the list. */
export type PrivateAt = { groupId: string; channelId: string; conversationId?: string; under?: string }
type State = {
  at?: PrivateAt
  /** Boxes whose message came back because others would read it now. */
  changed: ReadonlyMap<string, { before: GroupAudience }>
}
export const usePrivate = create<State>(() => ({ changed: new Map() }))
export const openPrivate = (at: PrivateAt | undefined) => usePrivate.setState({ at })

const RETRY_MS = [1000, 2000, 4000]
const messageId = () => crypto.randomUUID().replaceAll('-', '')
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code

type OnItsWay = Outgoing & { audience: GroupAudience; draft: GroupDraft; send(): Promise<GroupReceipt>; back(): void }
const outgoing = createStore(() => ({
  channels: new Map<string, readonly OnItsWay[]>(),
  written: new Map<string, Outgoing['input']>()
}))
const running = new Set<string>()
const list = (key: string) => outgoing.getState().channels.get(key) ?? []
function put(key: string, messages: readonly OnItsWay[]) {
  const channels = new Map(outgoing.getState().channels)
  if (messages.length) channels.set(key, messages)
  else channels.delete(key)
  outgoing.setState({ channels })
}
const change = (key: string, id: string, next: Partial<OnItsWay>) =>
  put(key, list(key).map((m) => (m.input.clientMessageId === id ? { ...m, ...next } : m)))
const drop = (key: string, id: string) => put(key, list(key).filter((m) => m.input.clientMessageId !== id))

/** Another account, or access lost: nothing written before goes out, or is shown. */
onPermissionsForgotten((groupId) => {
  const about = (key: string) => groupId === undefined || JSON.parse(key)[0] === groupId
  outgoing.setState((s) => ({
    channels: new Map([...s.channels].filter(([key]) => !about(key))),
    written: groupId === undefined ? new Map() : s.written
  }))
  usePrivate.setState((s) => ({
    at: s.at && about(JSON.stringify([s.at.groupId])) ? undefined : s.at,
    changed: new Map([...s.changed].filter(([key]) => !about(key)))
  }))
})

async function run(key: string) {
  if (running.has(key)) return
  running.add(key)
  try {
    for (;;) {
      const next = list(key).find((m) => m.state === 'queued')
      if (!next) return
      await deliver(key, next)
    }
  } finally {
    running.delete(key)
  }
}
async function deliver(key: string, message: OnItsWay) {
  const id = message.input.clientMessageId
  const still = () => list(key).some((m) => m.input.clientMessageId === id)
  let maybe = message.maybe
  for (let attempt = 0; still(); attempt++) {
    try {
      const { messageId, sequence } = await message.send()
      if (!still()) return
      outgoing.setState((s) => ({ written: new Map(s.written).set(messageId, message.input) }))
      change(key, id, { state: 'sent', messageId, sequence, maybe: false })
      return permissionsChanged({ groupId: message.input.groupId, what: 'private' })
    } catch (error) {
      if (!still()) return
      const code = codeOf(error)
      // Nothing went out: the words go back to their box, to be sent or kept.
      if (code === 'readers_changed') {
        drop(key, id)
        message.back()
        usePrivate.setState((s) => ({ changed: new Map(s.changed).set(key, { before: message.audience }) }))
        return permissionsChanged({ groupId: message.input.groupId, what: 'audience' })
      }
      const refused = isRefusal(code)
      maybe ||= !refused && code !== 'offline' && code !== 'busy' && code !== 'rate_limited'
      if (refused || attempt >= RETRY_MS.length) return change(key, id, { state: 'failed', maybe })
      await wait(RETRY_MS[attempt]!)
    }
  }
}

const picked = (view: GroupView, draft: GroupDraft) => [...selectedIds(draft, channelBots(view))].sort()

/** The box and the messages of one private conversation, in the form a channel's have. */
export function privateChat(chat: ProfileChat, conversationId: string) {
  const places = new Map<string, ReadingPlace | undefined>()
  const key = (view: GroupView) => chat.privateKey(view, conversationId)
  return {
    store: chat.store,
    key,
    edit: (view: GroupView, text: string, edit?: GroupEdit) => chat.edit(view, text, edit, conversationId),
    place: () => places.get(conversationId),
    keepPlace: (at: ReadingPlace | undefined) => void places.set(conversationId, at),
    /** `audience`: the readers named above the box as this is pressed. */
    send(view: GroupView, text: string, audience: GroupAudience) {
      const id = key(view)
      const draft = chat.store.getState().drafts.get(id) ?? text
      if (draftText(draft) !== text) return
      const { groupId } = view.group
      const input = { groupId, channelId: view.channel.channelId, clientMessageId: messageId(), text, mentions: picked(view, draft) }
      const { channelId: _, groupId: __, ...message } = input
      chat.setDraft(id, '')
      usePrivate.setState((s) => ({ changed: new Map([...s.changed].filter(([k]) => k !== id)) }))
      put(id, [
        ...list(id),
        {
          input,
          state: 'queued',
          since: Date.now(),
          order: Date.now(),
          audience,
          draft,
          send: () => permissionCall('groups.private.send', { groupId, conversationId, ...message, audienceVersion: audience.version }),
          back: () => {
            const now = chat.store.getState().drafts.get(id)
            chat.setDraft(id, now ? joinDrafts(draft, now) : draft)
          }
        }
      ])
      void run(id)
    },
    outbox: {
      store: outgoing,
      settle(at: string, head: string) {
        const messages = list(at)
        const open = messages.filter((m) => m.state !== 'sent' || BigInt(m.sequence!) > BigInt(head))
        if (open.length !== messages.length) put(at, open)
      },
      retry(at: string, id: string) {
        if (!list(at).some((m) => m.input.clientMessageId === id && m.state === 'failed')) return
        change(at, id, { state: 'queued' })
        void run(at)
      },
      async remove(at: string, id: string) {
        if (list(at).some((m) => m.input.clientMessageId === id && m.state === 'failed')) drop(at, id)
        return true
      }
    }
  }
}
export type PrivateChat = ReturnType<typeof privateChat>

/** The first message of a new one, by its box: sent again unchanged it is the same one, so it is never started twice. */
const starting = new Map<string, { same: string; clientMessageId: string }>()
export type Started = { conversation: PrivateConversation } | { changed: true } | { refused: string } | { unknown: true }

/**
 * Starts a private conversation with what is in this box. The words stay there until the answer: nothing says that they
 * were sent before they were. `under`: the message it is about.
 */
export async function startPrivate(
  chat: ProfileChat,
  view: GroupView,
  id: string,
  { to, audience, under }: { to: PrivateWith; audience: GroupAudience; under?: string }
): Promise<Started> {
  const { drafts } = chat.store.getState()
  const draft = drafts.get(id)
  if (!draft) return { refused: 'invalid_request' }
  const { groupId } = view.group
  const { channelId } = view.channel
  const what = { groupId, channelId, ...to, text: draftText(draft), mentions: picked(view, draft), ...(under ? { under } : {}) }
  const same = JSON.stringify(what)
  const before = starting.get(id)
  const clientMessageId = before?.same === same ? before.clientMessageId : messageId()
  starting.set(id, { same, clientMessageId })
  try {
    const { conversation } = await permissionCall('groups.private.start', { ...what, clientMessageId, audienceVersion: audience.version })
    starting.delete(id)
    // What was written meanwhile stays, still behind the lock.
    const now = chat.store.getState().drafts.get(id)
    if (now) chat.setDraft(id, now === draft ? '' : afterSave(now, draft))
    permissionsChanged({ groupId, what: 'private' })
    return { conversation }
  } catch (error) {
    const code = codeOf(error)
    if (!isRefusal(code)) return { unknown: true }
    starting.delete(id)
    if (code !== 'readers_changed') return { refused: code! }
    usePrivate.setState((s) => ({ changed: new Map(s.changed).set(id, { before: audience }) }))
    permissionsChanged({ groupId, what: 'audience' })
    return { changed: true }
  }
}
export const forgetChanged = (id: string) =>
  usePrivate.setState((s) => ({ changed: new Map([...s.changed].filter(([key]) => key !== id)) }))
