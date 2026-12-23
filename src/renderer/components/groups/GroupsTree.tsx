import { useEffect, type KeyboardEvent } from 'react'
import { ChevronDown, ChevronRight, Hash, Info, Lock, Plus, User } from '../../lib/icons'
import { foldText } from '../../commands/paletteRank'
import { queryWords } from '../../lib/threadFilter'
import { useChatsStore } from '../../stores/chatsStore'
import { canApprove, canCreate, offers, orderedChannels, unreachableWords, useGroupsStore } from '../../stores/groupsStore'
import { GroupDeparture } from './GroupDeparture'
import '../../styles/groups.css'

function navigate(event: KeyboardEvent<HTMLElement>) {
  const button = (event.target as HTMLElement).closest('button')
  const branch = button?.closest('section')
  if (!button || !branch) return
  const toggle = branch.querySelector<HTMLButtonElement>('button[aria-expanded]')
  const open = toggle?.getAttribute('aria-expanded') === 'true'
  const buttons = [
    ...event.currentTarget.querySelectorAll('button:not(:disabled)')
  ] as HTMLButtonElement[]
  const index = buttons.indexOf(button)
  switch (event.key) {
    case 'ArrowDown':
      buttons[index + 1]?.focus()
      break
    case 'ArrowUp':
      buttons[index - 1]?.focus()
      break
    case 'ArrowLeft':
      if (!toggle) return
      if (button === toggle && open) toggle.click()
      else toggle.focus()
      break
    case 'ArrowRight':
      if (!toggle) return
      if (!open) toggle.click()
      else branch.querySelector<HTMLButtonElement>('[data-channel]')?.focus()
      break
    default:
      return
  }
  event.preventDefault()
  event.stopPropagation()
}

export function GroupsTree({ active, searchQuery = '' }: { active: boolean; searchQuery?: string }) {
  const {
    groups,
    expanded,
    toggle,
    target,
    error,
    listError,
    online,
    refresh,
    edits,
    requests,
    approvals,
    loadRequests
  } = useGroupsStore()
  const listAlert = listError ?? (error && !target ? error : null)
  // Read each Group's join requests once per connection, so a waiting one shows a count here without asking again.
  useEffect(() => {
    if (!approvals || !online) return
    for (const group of groups)
      if (canApprove(group) && !group.unreachable && !useGroupsStore.getState().requests.has(group.groupId))
        void loadRequests(group.groupId)
  }, [approvals, online, groups, loadRequests])
  const open = useChatsStore((s) => s.openGroup)
  const words = queryWords(searchQuery)
  const filtering = words.length > 0
  const filteredGroups = filtering
    ? groups.flatMap((group) => {
        const groupName = foldText(group.name)
        const groupMatches = words.every((w) => groupName.includes(w))
        const matchingChannels = group.channels.filter((c) => {
          const hay = foldText(`${group.name} ${c.name}`)
          return words.every((w) => hay.includes(w))
        })
        if (!groupMatches && !matchingChannels.length) return []
        return [{ group, channels: groupMatches ? orderedChannels(group) : orderedChannels({ ...group, channels: matchingChannels }) }]
      })
    : groups.map((group) => ({ group, channels: orderedChannels(group) }))
  return (
    <nav className="groups-tree settings-scope" aria-label="Group channels" onKeyDown={navigate}>
      <GroupDeparture />
      {filteredGroups.map(({ group, channels }) => {
        const { groupId, name, discovered, unreachable } = group
        // Only offered, or never read here: nothing to unfold.
        const bare = !group.channels.length
        const unfolded = !bare && (filtering || expanded.has(groupId))
        const Toggle = unfolded ? ChevronDown : ChevronRight
        const unread = group.channels.reduce((sum, c) => sum + c.unread, 0)
        const waiting = !unreachable && canApprove(group) ? (requests.get(groupId)?.items.length ?? 0) : 0
        return (
          <section key={groupId} aria-label={name}>
            <div className="group-line">
              <button
                className="group-link"
                aria-label={
                  discovered
                    ? 'Open ' + name
                    : 'Group info for ' +
                      name +
                      (unreachable ? ', not reachable right now: ' + unreachableWords(unreachable) : '') +
                      (waiting > 0 ? ', ' + waiting + (waiting === 1 ? ' join request' : ' join requests') : '')
                }
                onClick={() => void open(groupId, undefined, discovered ? undefined : 'group')}
              >
                <span className="group-symbol">
                  <Hash size={16} />
                </span>
                <span className="chat-list-name">{name}</span>
                {unreachable && <span className="group-off">{unreachableWords(unreachable)}</span>}
                {!unfolded && unread > 0 && <small aria-label={unread + ' unread'}>{unread}</small>}
                {waiting > 0 && (
                  <small
                    className="group-requests-count"
                    title="Join requests"
                    aria-label={waiting + (waiting === 1 ? ' join request' : ' join requests')}
                  >
                    <User size={12} />
                    {waiting}
                  </small>
                )}
              </button>
              {!bare && (
                <button
                  className="settings-icon-btn"
                  title={unfolded ? 'Collapse' : 'Expand'}
                  aria-label={(unfolded ? 'Collapse ' : 'Expand ') + name}
                  aria-expanded={unfolded}
                  onClick={() => toggle(groupId)}
                >
                  <Toggle size={15} />
                </button>
              )}
            </div>
            {unfolded && (
              <div className="group-branches">
                {channels.map((c) => {
                  const selected =
                    active && target?.groupId === groupId && target.channelId === c.channelId
                  const Icon = c.isGeneral ? Hash : Lock
                  return (
                    <div
                      className="group-line"
                      data-selected={selected || undefined}
                      key={c.channelId}
                    >
                      <button
                        data-channel=""
                        className="group-link"
                        aria-label={'Open #' + c.name}
                        aria-current={selected || undefined}
                        onClick={() => void open(groupId, c.channelId)}
                      >
                        <Icon size={14} />
                        <span>{c.name}</span>
                        {c.unread > 0 && (
                          <small aria-label={c.unread + ' unread'}>{c.unread}</small>
                        )}
                      </button>
                      <button
                        className="settings-icon-btn group-info-icon"
                        title="Channel info"
                        aria-label={'Channel info for ' + c.name}
                        onClick={() => void open(groupId, c.channelId, 'channel')}
                      >
                        <Info size={14} />
                      </button>
                    </div>
                  )
                })}
                {offers({ edits, groups }, 'groups.channels.create', groupId) && canCreate(group) && (
                  <button
                    className="group-link"
                    disabled={!online}
                    onClick={() => void open(groupId, undefined, 'create')}
                  >
                    <Plus size={14} />
                    Add channel
                  </button>
                )}
              </div>
            )}
          </section>
        )
      })}
      {listAlert && (
        <p role={groups.length ? 'status' : 'alert'}>
          {listAlert}{' '}
          <button className="settings-btn" onClick={() => void refresh()}>
            Retry
          </button>
        </p>
      )}
    </nav>
  )
}
