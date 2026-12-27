import type { PrivateWith } from '../../../shared/groupPermissions'
import type { GroupView } from '../../stores/groupsStore'
import { ChipPicker, type ChipItem } from './ChipPicker'
import { RosterAvatar } from './GroupEditors'
import { parseWireBotLook } from './groupBotLooks'
import { sameNames } from './sameNames'

/** Chooses the people and bots a private conversation is for. Those a bot brings along are shown with the readers. */
export function PrivatePeople({ view: { group, channel }, to, mentioned, there, disabled, open, onChange }: {
  view: GroupView
  to: PrivateWith
  /** Bots named in the words: in it as long as they are. */
  mentioned: string[]
  /** Already in it. */
  there?: PrivateWith
  disabled: boolean
  open?: boolean
  onChange(to: PrivateWith): void
}) {
  const out = new Set([...(there?.memberIds ?? []), ...(there?.botIds ?? []), ...mentioned, group.myMemberId])
  const bots = group.bots.filter((b) => !b.inactive && channel.botIds.includes(b.botId) && !out.has(b.botId))
  const people = group.members.filter((m) => !out.has(m.memberId))
  const marks = sameNames([...bots.map((b) => ({ id: b.botId, name: b.name })), ...people.map((m) => ({ id: m.memberId, name: m.name }))])
  const items: ChipItem[] = [
    ...bots.map((b) => ({ id: b.botId, name: b.name, mark: marks.get(b.botId), leading: <RosterAvatar name={b.name} bot look={parseWireBotLook(b.look)} /> })),
    ...people.map((m) => ({ id: m.memberId, name: m.name, mark: marks.get(m.memberId), leading: <RosterAvatar name={m.name} /> }))
  ]
  const toggle = (id: string) => {
    const kind = bots.some((b) => b.botId === id) ? 'botIds' : 'memberIds'
    onChange({ ...to, [kind]: to[kind].includes(id) ? to[kind].filter((one) => one !== id) : [...to[kind], id] })
  }
  return <ChipPicker items={items} chosen={[...to.botIds, ...to.memberIds]} onToggle={toggle} disabled={disabled} label="Add a bot or a person" open={open} />
}
