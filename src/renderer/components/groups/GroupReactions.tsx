import { useEffect, useMemo, useRef } from 'react'
import { useStore } from 'zustand'
import { shownReactions, type MessageReactions } from '../../stores/groupReactions'
import type { GroupView } from '../../stores/groupsStore'
import type { ProfileChat } from '../../stores/profileGroups'
import { toggled } from '../bots/BotReactions'

/** The reactions of a transcript's messages. `of` a message nobody can react to here is undefined. */
export type RowReactions = {
  of(messageId: string): MessageReactions | undefined
  react(messageId: string, emoji: string | null): void
}

/** Reads the reactions of the channel on screen, and follows them. */
export function useGroupReactions(
  chat: Pick<ProfileChat, 'store' | 'key' | 'reactions'>,
  view: GroupView,
  messages: readonly { messageId: string }[] | undefined
): RowReactions | undefined {
  const { reactions } = chat
  const id = chat.key(view)
  const { groupId, myMemberId } = view.group
  const { channelId } = view.channel
  const live = useStore(chat.store, (s) => s.live)
  const entries = useStore(reactions.store, (s) => s.channels.get(id))
  // Also after access was lost and given again: the messages are read anew then, and their reactions with them.
  useEffect(() => {
    if (messages?.length) reactions.show({ id, groupId, channelId }, messages.map((m) => m.messageId))
  }, [reactions, id, groupId, channelId, messages])
  useEffect(() => () => reactions.hide(id), [reactions, id])
  // Live updates begin, or came back: what changed before was not told.
  const was = useRef(live)
  useEffect(() => {
    if (live === 'on' && was.current !== 'on') reactions.refresh(id)
    was.current = live
  }, [reactions, id, live])
  // Without live updates, coming back to the window is what brings changes, as for messages.
  useEffect(() => {
    if (live === 'on') return
    const back = () => {
      if (document.visibilityState !== 'hidden') reactions.refresh(id)
    }
    document.addEventListener('visibilitychange', back)
    return () => document.removeEventListener('visibilitychange', back)
  }, [reactions, id, live])
  return useMemo(
    () =>
      entries && {
        of: (messageId) => {
          const entry = entries.get(messageId)
          return entry && shownReactions(entry, myMemberId)
        },
        react: (messageId, emoji) => void reactions.react(id, messageId, emoji)
      },
    [entries, myMemberId, reactions, id]
  )
}

/**
 * Under a message: each emoji with how many people chose it. Pressing one sets it as yours, or takes yours away. The one
 * just `picked` here pops in.
 */
export function GroupReactionBadges({ reactions, mine, picked, nameOf, onReact }: {
  reactions: MessageReactions
  mine?: string
  picked: string | null
  nameOf(memberId: string): string
  onReact(emoji: string | null): void
}) {
  return (
    <div className="group-reactions" role="group" aria-label="Reactions">
      {reactions.map(({ emoji, memberIds }) => (
        <button
          key={emoji}
          type="button"
          className="group-reaction"
          aria-pressed={emoji === mine}
          data-picked={emoji === picked || undefined}
          aria-label={`${emoji} ${memberIds.length}`}
          title={memberIds.map(nameOf).join(', ')}
          onClick={() => onReact(toggled(mine, emoji))}
        >
          <span aria-hidden>{emoji}</span>
          <span aria-hidden>{memberIds.length}</span>
        </button>
      ))}
    </div>
  )
}
