import type { CSSProperties, ReactNode } from 'react'
import { create } from 'zustand'
import type { GroupInfo } from '../../../shared/groups'

/** A Group, wherever its people and bots are named or drawn. */
export type GroupPeople = Pick<GroupInfo, 'groupId' | 'myMemberId' | 'members' | 'bots'>

/** Whose card is open, and beside what it opened. */
export const useGroupCard = create<{ at?: { id: string; pressed: HTMLElement } }>(() => ({}))
export const closeGroupCard = () => useGroupCard.setState({ at: undefined })

/** A picture, name or chip of somebody in the Group: a press opens their card. Who left has none, and can't be pressed. */
export function Who({ id, group, face, className = 'group-who', style, children }: {
  id: string
  group: Pick<GroupInfo, 'members' | 'bots'>
  /** The picture beside a name that does the same: the keyboard stops at the name. */
  face?: boolean
  className?: string
  style?: CSSProperties
  children: ReactNode
}) {
  const who = group.members.find((m) => m.memberId === id) ?? group.bots.find((b) => b.botId === id)
  if (!who) return children
  return (
    <button
      type="button"
      className={className + (face ? ' is-face' : '')}
      style={style}
      tabIndex={face ? -1 : undefined}
      aria-label={face ? who.name : undefined}
      aria-haspopup="dialog"
      onClick={({ currentTarget }) =>
        useGroupCard.setState(({ at }) => {
          if (at?.pressed === currentTarget) return { at: undefined }
          // A chip in a card goes on to the next card, in the same place.
          return { at: { id, pressed: at && currentTarget.closest('.group-card') ? at.pressed : currentTarget } }
        })
      }
    >
      {children}
    </button>
  )
}
