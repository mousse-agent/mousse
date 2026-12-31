import { createStore } from 'zustand/vanilla'
import type { GroupMessageCalls, GroupReaction } from '../../shared/groupMessages'
import { showToast } from '../components/ui/Toast'
import type { GroupHistory } from './groupHistory'

type Call = <M extends 'groups.react' | 'groups.messages.get'>(method: M, input: GroupMessageCalls[M][0]) => Promise<GroupMessageCalls[M][1]>
/** What this person picked on a message, by emoji: put on, or taken off. */
type Picks = ReadonlyMap<string, boolean>

/** What a message shows: what the server said, with this person's own picks where the server does not have them yet. */
export function shownReactions(reactions: readonly GroupReaction[] = [], picks: Picks | undefined, me: string): readonly GroupReaction[] {
  if (!picks?.size) return reactions
  const all = [...reactions, ...[...picks.keys()].filter((emoji) => !reactions.some((r) => r.emoji === emoji)).map((emoji) => ({ emoji, memberIds: [] }))]
  return all
    .map((r) => {
      const on = picks.get(r.emoji)
      if (on === undefined || on === r.memberIds.includes(me)) return r
      return { ...r, memberIds: on ? [...r.memberIds, me] : r.memberIds.filter((id) => id !== me) }
    })
    .filter((r) => r.memberIds.length)
}

/** Puts a person's emoji on messages and takes them off: at once on screen, then at the server, which has the last word. */
export function createGroupReactions(call: Call, history: () => Pick<GroupHistory, 'take'>) {
  const store = createStore(() => ({ picks: new Map<string, Picks>() }))
  const sending = new Set<string>()
  function pick(messageId: string, emoji: string, on?: boolean) {
    const picks = new Map(store.getState().picks)
    const of = new Map(picks.get(messageId))
    if (on === undefined) of.delete(emoji)
    else of.set(emoji, on)
    if (of.size) picks.set(messageId, of)
    else picks.delete(messageId)
    store.setState({ picks })
  }
  return {
    store,
    /** When it fails, what the server has shows again, and it is said. */
    async react(groupId: string, channelId: string, messageId: string, emoji: string, on: boolean) {
      const at = messageId + emoji
      pick(messageId, emoji, on)
      // The newest pick goes out once the one before it was answered, so they arrive in order.
      if (sending.has(at)) return
      sending.add(at)
      const wanted = () => store.getState().picks.get(messageId)?.get(emoji)
      try {
        for (let asked: boolean | undefined; asked !== wanted(); ) {
          const next = (asked = wanted()!)
          await history().take(groupId, channelId, async () => [(await call('groups.react', { groupId, channelId, messageId, emoji, on: next })).message])
        }
      } catch {
        // Without an answer it may have arrived all the same: only the server says. It is never sent again by itself.
        await history().take(groupId, channelId, async () => (await call('groups.messages.get', { groupId, channelId, messageIds: [messageId] })).messages).catch(() => undefined)
        showToast({ key: 'groups.react', tone: 'attention', message: 'Your reaction could not be changed. Try again in a moment.' })
      } finally {
        sending.delete(at)
        pick(messageId, emoji)
      }
    }
  }
}
