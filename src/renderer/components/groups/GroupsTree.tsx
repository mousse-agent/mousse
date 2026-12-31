import { useEffect, type KeyboardEvent } from 'react'
import { ChevronRight, Hash, Info, Lock, Plus, User, WifiOff } from '../../lib/icons'
import { foldText } from '../../commands/paletteRank'
import { queryWords } from '../../lib/threadFilter'
import { useChatsStore } from '../../stores/chatsStore'
import { openPendingGroup, standsFor, useGroupCreations } from '../../stores/groupCreations'
import { canApprove, canCreate, offers, orderedChannels, unreachableWords, useGroupsStore } from '../../stores/groupsStore'
import { ChatAvatar } from '../chats/ChatAvatar'
import { Collapse } from '../ui/Collapse'
import { DelayedLoader } from '../ui/DelayedLoader'
import { useGroupPermissions, useOffered, usePrivateList } from '../../stores/groupPermissions'
import { useServerAway } from './GroupAudience'
import { GroupDeparture } from './GroupDeparture'
import { GroupMenu } from './GroupMenu'
import { NeedsYourOk } from './NeedsYourOk'
import { openInGroup } from './groupSection'
import { UnsentGroupMessages } from './UnsentGroupMessages'
import '../../styles/groups.css'

const NOT_LIVE = "No live updates until this Group's server is updated"

function navigate(event: KeyboardEvent<HTMLElement>) {
  const button = (event.target as HTMLElement).closest('button')
  const branch = button?.closest('section')
  if (!button || !branch) return
  const toggle = branch.querySelector<HTMLButtonElement>('[data-toggle]')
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

/**
 * Unread private messages, counted apart: the channel's own count leaves them out. Each Group is asked once what works
 * there, and only one with private conversations for them.
 */
function PrivateUnread({ groupId, channelId }: { groupId: string; channelId?: string }) {
  const service = useGroupPermissions((s) => s.offered.has('groups.private.list'))
  const offered = useOffered(service ? groupId : undefined)
  const { conversations, failed, behind } = usePrivateList(groupId, channelId, offered('groups.private.list'))
  const away = useServerAway()
  const open = useGroupsStore((s) => s.target?.groupId === groupId)
  // Only what is confirmed as it is now: nothing while its word is lost or being renewed.
  const unread = failed || behind || (away && open) ? 0 : (conversations?.reduce((sum, c) => sum + c.unread, 0) ?? 0)
  return unread > 0 && (
    <small className="group-unread-private" aria-label={unread + ' unread private'} title="Unread private messages">
      <Lock size={10} aria-hidden="true" />
      {unread}
    </small>
  )
}

/** What waits for the person in a channel: its own messages, and replies that count for them. */
const unreadIn = (channel: { unread: number; unreadReplies: number }) => channel.unread + channel.unreadReplies

export function GroupsTree({ active, searchQuery = '' }: { active: boolean; searchQuery?: string }) {
  const {
    groups: listed,
    notLive,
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
    loadRequests,
    chat
  } = useGroupsStore()
  const pending = useGroupCreations((s) => s.items)
  const shownPending = useGroupCreations((s) => s.shown)
  // A list can show the new Group before its receipt is here: it stays one row.
  const groups = pending.length
    ? listed.filter((group) => group.groupId === target?.groupId || !pending.some((item) => standsFor(item, group)))
    : listed
  const listAlert = listError ?? (error && !target ? error : null)
  // Read each Group's join requests once per connection, so a waiting one shows a count here without asking again.
  useEffect(() => {
    if (!approvals || !online) return
    for (const group of listed)
      if (canApprove(group) && !group.unreachable && !useGroupsStore.getState().requests.has(group.groupId))
        void loadRequests(group.groupId)
  }, [approvals, online, listed, loadRequests])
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
      {!filtering && <NeedsYourOk groups={listed} />}
      {filteredGroups.map(({ group, channels }) => {
        const { groupId, name, discovered, unreachable } = group
        // Only offered, or never read here: nothing to unfold.
        const bare = !group.channels.length
        const unfolded = !bare && (filtering || expanded.has(groupId))
        // Nothing private is asked of one that can't answer.
        const answers = !bare && !discovered && !unreachable
        const unread = group.channels.reduce((sum, c) => sum + unreadIn(c), 0)
        const waiting = !unreachable && canApprove(group) ? (requests.get(groupId)?.items.length ?? 0) : 0
        return (
          <section key={groupId} aria-label={name}>
            <div className="group-line group-head">
              <button
                className="group-link"
                data-toggle={bare ? undefined : ''}
                aria-expanded={bare ? undefined : unfolded}
                aria-label={
                  (discovered ? 'Open ' : bare ? 'Group settings for ' : unfolded ? 'Collapse ' : 'Expand ') +
                  name +
                  (unreachable ? ', not reachable right now: ' + unreachableWords(unreachable) : '')
                }
                onClick={() => (bare ? void open(groupId, undefined, discovered ? undefined : 'group') : toggle(groupId))}
              >
                {!bare && <ChevronRight size={14} />}
                <ChatAvatar name={name} />
                <span className="chat-list-name">{name}</span>
                {unreachable && <span className="group-off">{unreachableWords(unreachable)}</span>}
                {!unfolded && answers && <PrivateUnread groupId={groupId} />}
                {!unfolded && unread > 0 && <small className="bot-row-unread" aria-label={unread + ' unread'}>{unread}</small>}
              </button>
              {waiting > 0 && (
                <button
                  className="group-requests-count"
                  title="Join requests"
                  aria-label={waiting + (waiting === 1 ? ' join request' : ' join requests') + ' in ' + name}
                  onClick={() => void openInGroup(groupId, 'group', 'people')}
                >
                  <User size={12} />
                  {waiting}
                </button>
              )}
              {!bare && <GroupMenu group={group} waiting={waiting} />}
            </div>
            <Collapse open={unfolded} animate={!filtering} className="group-branches" itemCount={channels.length}>
              {channels.map((c) => {
                const selected =
                  active && target?.groupId === groupId && target.channelId === c.channelId
                const Icon = c.isGeneral ? Hash : Lock
                const unread = unreadIn(c)
                return (
                  <div
                    className="group-line"
                    data-selected={selected || undefined}
                    key={c.channelId}
                  >
                    <button
                      data-channel=""
                      className="group-link"
                      data-unread={unread > 0 || undefined}
                      aria-label={'Open #' + c.name}
                      aria-current={selected || undefined}
                      onClick={() => void open(groupId, c.channelId)}
                    >
                      <Icon size={14} />
                      <span>{c.name}</span>
                      {notLive.get(groupId)?.has(c.channelId) && (
                        <span className="group-not-live" role="img" aria-label="No live updates" title={NOT_LIVE}>
                          <WifiOff size={12} />
                        </span>
                      )}
                      {answers && <PrivateUnread groupId={groupId} channelId={c.channelId} />}
                      {unread > 0 && (
                        <small className="bot-row-unread" aria-label={unread + ' unread'}>{unread}</small>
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
              {offers({ edits, groups: listed }, 'groups.channels.create', groupId) && canCreate(group) && (
                <button
                  className="group-link"
                  disabled={!online}
                  onClick={() => void openInGroup(groupId, 'create')}
                >
                  <Plus size={14} />
                  Add channel
                </button>
              )}
            </Collapse>
          </section>
        )
      })}
      {pending.map(({ request: { opId, name }, error: failed, made }) => {
        if (!words.every((w) => foldText(name + ' general').includes(w))) return null
        const selected = active && !target && shownPending === opId
        const show = () => void openPendingGroup(opId)
        const why = !failed ? 'Being set up' : !made ? 'Not set up' : failed === 'unopened' ? 'Not ready' : unreachableWords(failed)
        return (
          <section key={opId} aria-label={name}>
            <div className="group-line" data-selected={(failed && selected) || undefined}>
              <button
                className="group-link"
                aria-label={`Open ${name}, ${why.toLowerCase()}`}
                aria-current={(failed && selected) || undefined}
                onClick={show}
              >
                <ChatAvatar name={name} />
                <span className="chat-list-name">{name}</span>
                {failed ? (
                  <span className="group-off">{why}</span>
                ) : (
                  <DelayedLoader size="small" label={'Setting up ' + name} className="group-pending" />
                )}
              </button>
            </div>
            {!failed && (
              <div className="group-branches">
                <div className="group-line" data-selected={selected || undefined}>
                  <button
                    data-channel=""
                    className="group-link"
                    aria-label={'Open #general in ' + name}
                    aria-current={selected || undefined}
                    onClick={show}
                  >
                    <Hash size={14} />
                    <span>general</span>
                  </button>
                </div>
              </div>
            )}
          </section>
        )
      })}
      {chat && !filtering && <UnsentGroupMessages chat={chat} />}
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
