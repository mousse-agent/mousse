import type { CSSProperties, ReactNode } from 'react'
import type { GroupInfo } from '../../../shared/groups'
import { openBotSheet } from './groupDetails'
import '../../styles/group-person.css'

/** A Group, wherever its people and bots are named or drawn. */
export type GroupPeople = Pick<GroupInfo, 'groupId' | 'myMemberId' | 'members' | 'bots'>

/** A picture, name or chip of somebody in the Group: a press opens their details. Who left has none, and can't be pressed. */
export function Who({ id, group, face, className = 'group-who', style, children }: {
  id: string
  group: Pick<GroupInfo, 'groupId' | 'members' | 'bots'>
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
      onClick={() => openBotSheet({ groupId: group.groupId, ...('botId' in who ? { botId: id } : { memberId: id }) })}
    >
      {children}
    </button>
  )
}
