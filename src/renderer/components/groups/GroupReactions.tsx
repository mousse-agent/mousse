import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { useStore } from 'zustand'
import type { GroupMessage, GroupReaction } from '../../../shared/groupMessages'
import { shownReactions } from '../../stores/groupReactions'
import type { GroupView } from '../../stores/groupsStore'
import type { ProfileChat } from '../../stores/profileGroups'
import { BotReactionBar } from '../bots/BotReactions'
import { list } from './readerWords'
import '../../styles/group-reactions.css'

/** The reactions of a transcript's messages, and how this person changes their own. */
export type RowReactions = {
  of(message: Pick<GroupMessage, 'messageId' | 'reactions'>): readonly GroupReaction[]
  react(messageId: string, emoji: string, on: boolean): void
}

export function useGroupReactions({ reactions }: Pick<ProfileChat, 'reactions'>, { group, channel }: GroupView): RowReactions {
  const picks = useStore(reactions.store, (s) => s.picks)
  const { groupId, myMemberId } = group
  const { channelId } = channel
  return useMemo(
    () => ({
      of: (message) => shownReactions(message.reactions, picks.get(message.messageId), myMemberId),
      react: (messageId, emoji, on) => void reactions.react(groupId, channelId, messageId, emoji, on)
    }),
    [picks, myMemberId, reactions, groupId, channelId]
  )
}

/** What is read aloud has an end. The tip has everybody, and scrolls. */
const MOST_NAMES = 60
/** "You, Sam and Lee". */
export function whoReacted(memberIds: readonly string[], me: string, nameOf: (memberId: string) => string, most = Infinity): string {
  const ids = memberIds.includes(me) ? [me, ...memberIds.filter((id) => id !== me)] : memberIds
  const more = ids.length > most + 1 ? ids.length - most : 0
  const names = (more ? ids.slice(0, most) : ids).map((id) => (id === me ? 'You' : nameOf(id)))
  return list(more ? [...names, `${more} more`] : names)
}

/**
 * Under a message: each emoji with how many people chose it, and their names under the pointer or with the keyboard on it.
 * Pressing one puts yours on it, or takes yours away. After them is another way to add one.
 */
export function GroupReactionBadges({ reactions, me, nameOf, onReact, focusRow }: {
  reactions: readonly GroupReaction[]
  me: string
  nameOf(memberId: string): string
  onReact(emoji: string, on: boolean): void
  focusRow(): void
}) {
  // One that comes while its message is on screen pops in. What was there is simply there.
  const [there, setThere] = useState(false)
  useEffect(() => setThere(true), [])
  const pressed = useRef<string>(undefined)
  if (!reactions.length) return null
  const press = (event: MouseEvent, { emoji, memberIds }: GroupReaction) => {
    // The last one of an emoji goes, and the next emoji takes its place: the second click of two is not for that one.
    if (event.detail > 1 && pressed.current !== emoji) return
    pressed.current = emoji
    const mine = memberIds.includes(me)
    // This button goes, and the keyboard stays at the message.
    if (mine && memberIds.length === 1) focusRow()
    onReact(emoji, !mine)
  }
  return (
    <div className="group-reactions" role="group" aria-label="Reactions">
      {reactions.map((one) => (
        <Reaction key={one.emoji} emoji={one.emoji} count={one.memberIds.length} mine={one.memberIds.includes(me)} who={(most) => whoReacted(one.memberIds, me, nameOf, most)} comes={there} onPress={(event) => press(event, one)} />
      ))}
      <BotReactionBar label="Add another reaction" current={reactions.filter((r) => r.memberIds.includes(me)).map((r) => r.emoji)} onPick={(emoji) => onReact(emoji, !reactions.some((r) => r.emoji === emoji && r.memberIds.includes(me)))} onPicked={focusRow} />
    </div>
  )
}

function Reaction({ emoji, count, mine, who, comes, onPress }: { emoji: string; count: number; mine: boolean; who(most?: number): string; comes: boolean; onPress(event: MouseEvent): void }) {
  const [came] = useState(comes)
  // What the last change was: the number rolls on from the one before, and the emoji says whether it was mine.
  const [now, setNow] = useState<{ count: number; mine: boolean; from?: number; by?: 'me' | 'other' }>({ count, mine })
  if (now.count !== count || now.mine !== mine) setNow({ count, mine, from: now.count, by: now.mine === mine ? 'other' : 'me' })
  const { from = count, by } = now
  return (
    <button type="button" className="group-reaction" aria-pressed={mine} data-comes={came || undefined} aria-label={`${emoji} ${count}, ${who(MOST_NAMES)}`} title={who()} data-tooltip-on-focus="" onClick={onPress}>
      <span key={`${count} ${mine}`} className="group-reaction-emoji" data-more={count > from ? by : undefined} data-emoji={emoji} aria-hidden>{emoji}</span>
      <span className="group-reaction-count" aria-hidden>
        <span key={count} data-from={from === count ? undefined : from} data-way={count > from ? 'up' : 'down'}>{count}</span>
      </span>
    </button>
  )
}
