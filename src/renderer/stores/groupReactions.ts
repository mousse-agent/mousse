import { createStore } from 'zustand/vanilla'
import { GROUP_REACTION_IDS, type GroupReactionCalls, type GroupReactions, type GroupWatchEvent } from '../../shared/groups'
import { showToast } from '../components/ui/Toast'
import { passes, readRetry } from './groupReads'

type Call = <M extends keyof GroupReactionCalls>(method: M, input: GroupReactionCalls[M][0]) => Promise<GroupReactionCalls[M][1]>
/** A channel of one membership: `id` is its key in the chat. */
export type ReactionPlace = { id: string; groupId: string; channelId: string }
/** `wanted`: what this person picked, until the server has it. */
type Entry = GroupReactions & { wanted?: { emoji: string | null } }
export type MessageReactions = GroupReactions['reactions']

/** Channels whose reactions a window keeps, as it keeps their messages. */
const KEPT_CHANNELS = 20

/** What a message shows: what the server said, with this person's own pick where the server does not have it yet. */
export function shownReactions({ reactions, wanted }: Entry, me: string): MessageReactions {
  if (!wanted) return reactions
  const { emoji: picked } = wanted
  const next = reactions.map((r) => {
    const others = r.memberIds.filter((id) => id !== me)
    if (r.emoji !== picked) return { ...r, memberIds: others }
    return r.memberIds.includes(me) ? r : { ...r, memberIds: [...others, me] }
  })
  if (picked !== null && !reactions.some((r) => r.emoji === picked)) next.push({ emoji: picked, memberIds: [me] })
  return next.filter((r) => r.memberIds.length)
}

/**
 * The reactions of the channel on screen. The server keeps them: they are read for the messages shown, and again for a
 * message when its Group says they changed, or for all of them when changes may have been missed. A message without an
 * entry was not read, or its server keeps no reactions: nothing is offered on it.
 */
export function createGroupReactions(call: Call, offered: () => boolean) {
  const store = createStore<{ channels: ReadonlyMap<string, ReadonlyMap<string, Entry>> }>(() => ({ channels: new Map() }))
  type Kept = ReactionPlace & {
    entries: Map<string, Entry>
    /** The messages on screen, oldest first. */
    shown: readonly string[]
    /** Asked about since the channel was opened. */
    asked: Set<string>
    /** To be read, also again. */
    due: Set<string>
    reading: boolean
    /** Its server keeps none, or refused: new messages do not ask again, only opening it or a word that it works. */
    refused: boolean
    /** Messages with a pick on its way: a newer one waits for it, so they arrive in order. */
    sending: Set<string>
    /** How often each message was in doubt: what was asked before the last time says nothing about it. */
    doubts: Map<string, number>
  }
  // One that was forgotten is not in here any more: what was asked for it before is dropped.
  const kept = new Map<string, Kept>()
  let open: Kept | undefined
  const retry = readRetry(() => void (open && read(open)))
  const holds = (place: Kept) => kept.get(place.id) === place

  function publish() {
    store.setState({ channels: new Map([...kept].map(([id, { entries }]) => [id, new Map(entries)])) })
  }
  /** Forgets the reactions of messages that are not kept any more, but for a pick on its way. */
  function only(place: Kept, messageIds: readonly string[]) {
    const left = new Set(messageIds)
    let had = false
    for (const id of new Set([...place.asked, ...place.entries.keys()])) {
      if (left.has(id) || place.sending.has(id)) continue
      place.asked.delete(id)
      place.due.delete(id)
      had = place.entries.delete(id) || had
    }
    if (had) publish()
  }
  /** An answer older than what is known changes nothing. */
  function take(place: Kept, { messageId, version, reactions }: GroupReactions) {
    const before = place.entries.get(messageId)
    if (before && BigInt(version) < BigInt(before.version)) return
    place.entries.set(messageId, { messageId, version, reactions, ...(before?.wanted ? { wanted: before.wanted } : {}) })
  }
  async function read(place: Kept): Promise<void> {
    if (place.reading || place !== open || !place.due.size) return
    // The latest messages first, as they are what is looked at.
    const messageIds = place.shown.filter((id) => place.due.has(id)).slice(-GROUP_REACTION_IDS)
    if (!messageIds.length) return place.due.clear()
    // One that changes while it is being read is due again.
    for (const id of messageIds) place.due.delete(id)
    const asked = new Map(messageIds.map((id) => [id, place.doubts.get(id)]))
    // One in doubt since is due again, and only that answer counts.
    const counts = (id: string) => asked.get(id) === place.doubts.get(id)
    place.reading = true
    try {
      const { messages } = await call('groups.reactions', { groupId: place.groupId, channelId: place.channelId, messageIds })
      if (!holds(place)) return
      const named = new Set(messages.map((m) => m.messageId))
      for (const id of messageIds) if (!named.has(id) && counts(id)) place.entries.delete(id)
      for (const message of messages) if (counts(message.messageId)) take(place, message)
      retry.stop()
      publish()
    } catch (error) {
      if (!holds(place)) return
      if (passes(error)) {
        for (const id of messageIds) place.due.add(id)
        if (place === open) retry.failed(error)
      } else {
        // Refused, or a server that keeps none. The channel's own read and its watch say what became of the access.
        place.refused = true
        place.due.clear()
        place.entries.clear()
        publish()
      }
      return
    } finally {
      place.reading = false
    }
    return read(place)
  }
  function again(place: Kept, messageIds: Iterable<string>) {
    place.refused = false
    for (const id of messageIds) place.due.add(id)
    void read(place)
  }
  /**
   * Nobody told what happened to these meanwhile. A server restored from a backup counts from a lower version again, so
   * what it says next is taken whatever its version. What is known stays on screen until then.
   */
  function doubt(place: Kept, messageIds: Iterable<string>) {
    for (const id of messageIds) {
      place.doubts.set(id, (place.doubts.get(id) ?? 0) + 1)
      const entry = place.entries.get(id)
      if (entry) place.entries.set(id, { ...entry, version: '0' })
    }
  }
  function anew(place: Kept, messageIds: readonly string[]) {
    doubt(place, messageIds)
    again(place, messageIds)
  }
  return {
    store,
    /** These messages of a channel are on screen. */
    show(at: ReactionPlace, shown: readonly string[]) {
      if (!offered()) return
      const place: Kept = kept.get(at.id) ?? {
        ...at, entries: new Map(), shown, asked: new Set(), due: new Set(), reading: false, refused: false, sending: new Set(), doubts: new Map()
      }
      // Opened again: what is kept shows at once, and nobody told what changed since.
      if (place !== open) {
        retry.stop()
        // Also what was asked about and not answered yet: that answer can be of before a restore too.
        doubt(place, new Set([...place.entries.keys(), ...place.asked]))
        place.asked.clear()
        place.refused = false
      }
      open = place
      kept.delete(at.id)
      kept.set(at.id, place)
      while (kept.size > KEPT_CHANNELS) kept.delete(kept.keys().next().value!)
      place.shown = shown
      only(place, shown)
      const fresh = shown.filter((id) => !place.asked.has(id))
      for (const id of fresh) place.asked.add(id)
      if (fresh.length && !place.refused) again(place, fresh)
    },
    /** Of a channel that is not on screen, only these messages are still kept. */
    keep(id: string, messageIds: readonly string[]) {
      const place = kept.get(id)
      if (!place) return
      place.shown = messageIds
      only(place, messageIds)
    },
    hide(id: string) {
      if (open?.id !== id) return
      retry.stop()
      open = undefined
    },
    /** Changes may have been missed: there were no live updates for a while. */
    refresh(id: string) {
      if (open?.id === id) anew(open, open.shown)
    },
    changed({ groupId, channelId, messageId, version }: Extract<GroupWatchEvent, { reason: 'reaction' }>) {
      // Any other channel is read when it is opened.
      if (!open || open.groupId !== groupId || open.channelId !== channelId) return
      if (messageId === undefined) anew(open, open.shown)
      else if (open.shown.includes(messageId)) {
        // This window's own pick, mostly: its answer had it already.
        const known = open.entries.get(messageId)
        if (!known || version === undefined || BigInt(version) > BigInt(known.version)) again(open, [messageId])
      }
    },
    /** Sets this person's reaction: shown at once. When it fails, what the server has shows again, and it is said. */
    async react(id: string, messageId: string, emoji: string | null) {
      const place = kept.get(id)
      if (!place?.entries.has(messageId)) return
      const want = (choice: Entry['wanted']) => {
        const entry = place.entries.get(messageId)
        if (!entry) return
        const { wanted: _, ...rest } = entry
        place.entries.set(messageId, choice ? { ...rest, wanted: choice } : rest)
      }
      want({ emoji })
      publish()
      if (place.sending.has(messageId)) return
      place.sending.add(messageId)
      try {
        for (;;) {
          const asked = place.entries.get(messageId)?.wanted
          if (!asked) return
          const doubts = place.doubts.get(messageId)
          const reply = await call('groups.react', {
            groupId: place.groupId, channelId: place.channelId, messageId, emoji: asked.emoji
          })
          if (!holds(place)) return
          if (doubts === place.doubts.get(messageId)) take(place, reply)
          // It can be of before the server was restored, and what was read since of before this pick.
          else again(place, [messageId])
          // Another pick came meanwhile: that one goes out now.
          if (place.entries.get(messageId)?.wanted !== asked) continue
          want(undefined)
          return publish()
        }
      } catch {
        if (!holds(place)) return
        // Without an answer it may have arrived all the same: only the server says. It is never sent again by itself.
        want(undefined)
        publish()
        anew(place, [messageId])
        showToast({ key: 'groups.react', tone: 'attention', message: 'Your reaction could not be changed. Try again in a moment.' })
      } finally {
        place.sending.delete(messageId)
      }
    },
    /** Access to all Groups, to one or to a channel was lost, or may have changed. */
    forget(groupId?: string, channelId?: string) {
      let had = false
      for (const [id, place] of [...kept]) {
        if ((groupId ?? place.groupId) !== place.groupId || (channelId ?? place.channelId) !== place.channelId) continue
        kept.delete(id)
        had = true
        if (open === place) {
          retry.stop()
          open = undefined
        }
      }
      if (had) publish()
    }
  }
}
