import { useMemo } from 'react'
import { useStore } from 'zustand'
import type { GroupMessage, GroupReaction } from '../../../shared/groupMessages'
import { shownReactions } from '../../stores/groupReactions'
import type { GroupView } from '../../stores/groupsStore'
import type { ProfileChat } from '../../stores/profileGroups'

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

/**
 * Under a message: each emoji with how many people chose it. Pressing one puts yours on it, or takes yours away. The one
 * just `picked` here pops in.
 */
export function GroupReactionBadges({ reactions, me, picked, nameOf, onReact }: {
  reactions: readonly GroupReaction[]
  me: string
  picked: string | null
  nameOf(memberId: string): string
  onReact(emoji: string, on: boolean): void
}) {
  return (
    <div className="group-reactions" role="group" aria-label="Reactions">
      {reactions.map(({ emoji, memberIds }) => {
        const mine = memberIds.includes(me)
        return (
          <button
            key={emoji}
            type="button"
            className="group-reaction"
            aria-pressed={mine}
            data-picked={emoji === picked || undefined}
            aria-label={`${emoji} ${memberIds.length}`}
            title={memberIds.map(nameOf).join(', ')}
            onClick={() => onReact(emoji, !mine)}
          >
            <span aria-hidden>{emoji}</span>
            <span aria-hidden>{memberIds.length}</span>
          </button>
        )
      })}
    </div>
  )
}
