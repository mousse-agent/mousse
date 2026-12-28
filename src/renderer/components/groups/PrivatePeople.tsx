import { useRef, useState } from 'react'
import type { PrivateWith } from '../../../shared/groupPermissions'
import type { GroupView } from '../../stores/groupsStore'
import { Users } from '../../lib/icons'
import { useGroupRead, useOffered } from '../../stores/groupPermissions'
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
  /** Already in it. Its bots were chosen when it began and stay the same: only people are offered then. */
  there?: PrivateWith
  disabled: boolean
  open?: boolean
  onChange(to: PrivateWith): void
}) {
  const out = new Set([...(there?.memberIds ?? []), ...(there?.botIds ?? []), ...mentioned, group.myMemberId])
  const bots = there ? [] : group.bots.filter((b) => !b.inactive && channel.botIds.includes(b.botId) && !out.has(b.botId))
  const people = group.members.filter((m) => !out.has(m.memberId))
  const marks = sameNames([...bots.map((b) => ({ id: b.botId, name: b.name })), ...people.map((m) => ({ id: m.memberId, name: m.name }))])
  // A role adds the people who are in it now, each by name: who joins it later does not come in.
  const offered = useOffered(group.groupId)('groups.roles.list')
  const { value: listed } = useGroupRead('groups.roles.list', offered ? { groupId: group.groupId } : undefined)
  const ids = new Set(people.map((m) => m.memberId))
  const roles = new Map(listed?.roles.flatMap((r) => {
    const members = r.memberIds.filter((id) => ids.has(id))
    return members.length ? [['role:' + r.roleId, { name: r.name, members }] as const] : []
  }))
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set())
  const whole = [...roles].filter(([id, r]) => ticked.has(id) && r.members.every((one) => to.memberIds.includes(one))).map(([id]) => id)
  const items: ChipItem[] = [
    ...bots.map((b) => ({ id: b.botId, name: b.name, mark: marks.get(b.botId), leading: <RosterAvatar name={b.name} bot look={parseWireBotLook(b.look)} /> })),
    ...[...roles].map(([id, r]) => ({
      id, name: r.name, several: true as const, detail: r.members.map((m) => people.find((p) => p.memberId === m)!.name).join(', '),
      leading: <span className="group-initial"><Users size={14} /></span>
    })),
    ...people.map((m) => ({ id: m.memberId, name: m.name, mark: marks.get(m.memberId), leading: <RosterAvatar name={m.name} /> }))
  ]
  // Those chosen by name. A role that is taken off again leaves them, and those another ticked role has too.
  const byName = useRef(new Set(to.memberIds))
  const toggle = (id: string) => {
    const role = roles.get(id)
    if (role) {
      const others = whole.filter((one) => one !== id)
      if (!whole.includes(id)) {
        setTicked(new Set([...others, id]))
        return onChange({ ...to, memberIds: [...new Set([...to.memberIds, ...role.members])] })
      }
      setTicked(new Set(others))
      const kept = new Set([...byName.current, ...others.flatMap((one) => roles.get(one)!.members)])
      return onChange({ ...to, memberIds: to.memberIds.filter((one) => !role.members.includes(one) || kept.has(one)) })
    }
    if (to.memberIds.includes(id)) byName.current.delete(id)
    else byName.current.add(id)
    const kind = bots.some((b) => b.botId === id) ? 'botIds' : 'memberIds'
    onChange({ ...to, [kind]: to[kind].includes(id) ? to[kind].filter((one) => one !== id) : [...to[kind], id] })
  }
  return <ChipPicker items={items} chosen={[...to.botIds, ...to.memberIds, ...whole]} onToggle={toggle} disabled={disabled} label={there ? 'Add a person' : 'Add a bot or a person'} open={open} />
}
