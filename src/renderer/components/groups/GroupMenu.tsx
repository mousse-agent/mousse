import { useRef } from 'react'
import type { GroupSummary } from '../../../shared/groups'
import { MoreHorizontal } from '../../lib/icons'
import { canCreate, canInvite, offers, useGroupsStore, type Panel } from '../../stores/groupsStore'
import { MenuButton, type MenuItem } from '../changes/MenuButton'
import { openInGroup, type GroupSection } from './groupSection'

/** What can be done with a Group from its row, each only where this person and this connection may. */
export function GroupMenu({ group, waiting }: { group: GroupSummary; waiting: number }) {
  const { edits, groups, online, invitations } = useGroupsStore()
  const { groupId, name } = group
  const state = { edits, groups }
  const row = useRef<HTMLSpanElement>(null)
  const go = (panel: Panel, section?: GroupSection) => () => {
    // What opens gives the focus back to the button, as the menu's own row is gone by then.
    row.current?.querySelector('button')?.focus()
    void openInGroup(groupId, panel, section)
  }
  const items: MenuItem[] = []
  if (invitations && offers(state, 'groups.invite', groupId) && canInvite(group))
    items.push({ label: 'Invite people', disabled: !online, onSelect: go('invite') })
  if (offers(state, 'groups.channels.create', groupId) && canCreate(group))
    items.push({ label: 'Add channel', disabled: !online, onSelect: go('create') })
  if (items.length) items[items.length - 1].lineAfter = true
  items.push(
    { label: 'People & requests', hint: waiting ? String(waiting) : undefined, onSelect: go('group', 'people') },
    { label: 'Bots', onSelect: go('group', 'bots') },
    { label: 'Group settings', onSelect: go('group', 'general') }
  )
  return (
    <span ref={row} className="group-menu">
      <MenuButton label={'Group menu for ' + name} title="Group menu" className="settings-icon-btn" items={items}>
        <MoreHorizontal size={15} />
      </MenuButton>
    </span>
  )
}
