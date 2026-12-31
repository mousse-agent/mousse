import type { GroupInfo } from '../../../shared/groups'
import { GroupBotFace, PersonFace } from './GroupFace'

type Sender = { memberId: string; botId?: string }
export type GroupPeople = Pick<GroupInfo, 'members' | 'bots'>

export function senderName({ botId, memberId }: Sender, group: GroupPeople): string {
  return botId
    ? (group.bots.find((b) => b.botId === botId)?.name ?? 'Former bot')
    : (group.members.find((m) => m.memberId === memberId)?.name ?? 'Former member')
}

/** The same, as the rows call who is reading. */
export const nameOrYou = (sender: Sender, group: GroupPeople & { myMemberId: string }) => (!sender.botId && sender.memberId === group.myMemberId ? 'You' : senderName(sender, group))

const MOST_FACES = 3
/** A few people and bots, each once, one face over the other. `more`: how many there are beside those shown. */
export function GroupFaces({ of, group, more = true }: { of: readonly Sender[]; group: GroupPeople; more?: boolean }) {
  const idOf = (one: Sender) => (one.botId === undefined ? one.memberId : 'bot:' + one.botId)
  const each = [...new Map(of.map((one) => [idOf(one), one])).values()]
  const shown = each.length > MOST_FACES + (more ? 1 : 0) ? each.slice(0, MOST_FACES) : each
  return (
    <span className="group-replies-faces" aria-hidden="true">
      {shown.map((one) => {
        const { botId, memberId } = one
        const name = senderName(one, group)
        return (
          <span key={idOf(one)} title={name}>
            {botId ? <GroupBotFace bot={group.bots.find((b) => b.botId === botId) ?? { botId }} size={18} /> : <PersonFace person={{ memberId, name }} />}
          </span>
        )
      })}
      {more && each.length > shown.length && <small>+{each.length - shown.length}</small>}
    </span>
  )
}
