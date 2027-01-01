import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Hash, Lock, MessageLock, Settings, UserPlus, Users, X } from '../../lib/icons'
import { canCreate, offers, type EditMethod, useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { useAskedAgain, useOffered, usePrivateList } from '../../stores/groupPermissions'
import { openReplies, useReplies } from '../../stores/groupReplies'
import { openPrivate, usePrivate } from '../../stores/privateConversations'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { AudienceLine, useChannelAudience, useServerAway } from './GroupAudience'
import { because, CANT_CHECK, CHECKING } from './readerWords'
import { GroupBotSettings } from './GroupBotSettings'
import { GroupBotSheet } from './GroupBotSheet'
import { GroupPhoneBot } from './GroupPhoneBot'
import { ChannelEditor } from './GroupEditors'
import { closeDetails, useDetails } from './groupDetails'
import { whoRow } from './GroupFace'
import { GroupInvitationDialog } from './GroupInvitationDialog'
import { ChannelErrorBar, GroupChannelPreview, GroupConversation } from './GroupConversation'
import { GroupBots, useBotSetup } from './GroupResponders'
import { GroupChannelReads } from './GroupChannelReads'
import { GroupPerson } from './GroupPerson'
import { GroupRollup } from './GroupRollup'
import { GroupSchedules } from './GroupSchedules'
import { GroupSettings, GroupSwitch } from './GroupSettings'
import { PrivatePanel } from './PrivateConversations'
import { RepliesPanel } from './GroupReplies'
import { useNarrow } from './useSeen'
import { useGroupSection } from './groupSection'
import { onPanelEscape, OverChannel, usePanelFocus } from './groupPanel'
import '../../styles/groups.css'
import '../../styles/group-permissions.css'

/** The open channel beside its messages: its bots and people, and what can be set for it. */
function InfoPanel({ view, hidden }: { view: GroupView; hidden: boolean }) {
  const { group, channel } = view
  const state = useGroupsStore()
  const { show, save, online, busy } = state
  // A chat Group client offers only what it advertised; the rest reads as text (Rule 7).
  const can = (method: EditMethod) => offers(state, method, group.groupId)
  const disabled = busy || !online
  const members = group.members.filter((m) => channel.memberIds.includes(m.memberId))
  const bots = group.bots.filter((b) => channel.botIds.includes(b.botId))
  const setup = useBotSetup(view)
  const Icon = channel.isGeneral ? Hash : Lock
  const close = useRef<HTMLButtonElement>(null)
  usePanelFocus(close)
  const { audience, checking } = useChannelAudience(view)
  return (
    <>
    <aside hidden={hidden} className="group-details" aria-label="Channel info" onKeyDown={(event) => onPanelEscape(event, () => show(null))}>
      <header>
        <h2 tabIndex={-1}>Channel info</h2>
        <button
          ref={close}
          className="settings-icon-btn"
          aria-label="Close Channel info"
          title="Close"
          onClick={() => show(null)}
        >
          <X size={16} />
        </button>
      </header>
      <div className="group-channel-about">
        <h3>
          <Icon size={15} aria-hidden="true" />
          {channel.name}
        </h3>
        {/* The people below are the readers, each with why. Who comes later is the one thing they don't show. */}
        <p>{audience ? `People ${channel.isGeneral ? 'who join' : 'added'} later can read earlier messages too.` : checking ? CHECKING : CANT_CHECK}</p>
        <div className="group-info-actions">
          {can('groups.channels.update') && channel.canManage && !channel.isGeneral && (
            <button className="settings-btn" disabled={disabled} onClick={() => show('access')}>
              Manage access
            </button>
          )}
        </div>
      </div>
      <SettingsGroup>
        <GroupSwitch
          label="Mute notifications"
          checked={channel.muted}
          change={(next) => void save(view, { kind: 'mute', muted: next })}
          offered={can('groups.channels.mute')}
          disabled={disabled}
        />
        <GroupSwitch
          label="Only admins can post"
          checked={channel.adminsOnly}
          change={(next) => void save(view, { kind: 'posting', adminsOnly: next })}
          offered={can('groups.channels.posting')}
          disabled={disabled || group.role === 'member'}
        />
      </SettingsGroup>
      <GroupRollup view={view} listed={setup.responders.listed} />
      {/* Before the people, who can be many: whether a bot just added is ready shows without scrolling. */}
      <GroupBots view={view} bots={bots} whole={false} responders={setup.responders} onEdit={setup.edit} titleAction={setup.menu} />
      <GroupChannelReads view={view} />
      <GroupSchedules view={view} />
      {audience ? (
        <SettingsGroup title={'Who can read · ' + audience.readers.length}>
          {audience.readers.map((reader) => {
            const role = group.members.find((m) => m.memberId === reader.memberId)?.role
            return (
              <SettingsRow
                key={reader.memberId}
                {...whoRow(group, reader, reader.name + (reader.memberId === group.myMemberId ? ' (you)' : ''))}
                control={because(reader, audience.bots) || (role === 'member' ? null : role)}
              />
            )
          })}
        </SettingsGroup>
      ) : (
        // Who is in the channel is known; that they are all who can read it is not.
        <SettingsGroup title={'People · ' + members.length}>
          {members.map((m) => (
            <SettingsRow
              key={m.memberId}
              {...whoRow(group, m, m.name + (m.memberId === group.myMemberId ? ' (you)' : ''))}
              control={m.role === 'member' ? null : m.role}
            />
          ))}
        </SettingsGroup>
      )}
    </aside>
    {setup.dialog}
    </>
  )
}

export function GroupWorkspace() {
  const {
    view, panel, show, error, channelError, channelRetrying, online, chat,
    refresh, reread, target, groups, open
  } = useGroupsStore()
  if (!view) {
    const selectedGroup = target ? groups.find((g) => g.groupId === target.groupId) : undefined
    const selectedChannel = selectedGroup?.channels.find((c) => c.channelId === target?.channelId)
    const Icon = !selectedChannel || selectedChannel.isGeneral ? Hash : Lock
    const failed = channelError && target && (
      <div className="chat-workspace-empty group-identity">
        <span className="group-symbol">
          <Icon size={24} />
        </span>
        <h2>#{selectedChannel?.name ?? 'general'}</h2>
        <p role={channelRetrying ? 'status' : 'alert'}>{channelError.message}</p>
        {channelRetrying && (
          <p role="status">
            {channelError.retryAfterMs
              ? `Retrying in ${Math.max(1, Math.ceil(channelError.retryAfterMs / 1000))}s…`
              : 'Retrying…'}
          </p>
        )}
        {channelError.retryable && (
          <button
            className="settings-btn"
            onClick={() => void (selectedGroup ? open(target.groupId, target.channelId, panel) : refresh())}
          >
            Retry
          </button>
        )}
      </div>
    )
    return (
      <main
        className="chat-workspace group-workspace settings-scope"
        aria-label="Chats workspace"
        aria-busy={(!channelError && !error) || undefined}
      >
        <section className="chat-conversation group-conversation">
          {selectedGroup && (
            <header className="chat-conversation-header">
              <span className="group-symbol">
                <Icon size={16} />
              </span>
              <div>
                <h1>#{selectedChannel?.name ?? 'general'}</h1>
                <span>{selectedGroup.name}</span>
              </div>
            </header>
          )}
          {chat && target && selectedGroup && selectedChannel ? (
            <GroupChannelPreview
              chat={chat}
              group={selectedGroup}
              channel={selectedChannel}
              notice={
                channelError && (
                  <ChannelErrorBar
                    error={channelError}
                    retrying={channelRetrying}
                    onRetry={() => void open(target.groupId, target.channelId, panel)}
                  />
                )
              }
              fallback={failed}
            />
          ) : (
            failed
          )}
        </section>
      </main>
    )
  }
  return (
    <GroupWorkspaceContent
      view={view}
      panel={panel}
      show={show}
      error={error}
      channelError={channelError}
      channelRetrying={channelRetrying}
      onRetry={() => void reread()}
      online={online}
      chat={chat}
    />
  )
}

/** Under this width a channel and what is beside it would both be too narrow to read: the replies, or somebody's details. */
const BOTH_PX = 700
const DETAILS_PX = 600

function GroupWorkspaceContent({
  view,
  panel,
  show: showPanel,
  error,
  channelError,
  channelRetrying,
  onRetry,
  online,
  chat
}: {
  view: GroupView
  panel: ReturnType<typeof useGroupsStore.getState>['panel']
  show: ReturnType<typeof useGroupsStore.getState>['show']
  error: string | null
  channelError: ReturnType<typeof useGroupsStore.getState>['channelError']
  channelRetrying: boolean
  onRetry: () => void
  online: boolean
  chat: ReturnType<typeof useGroupsStore.getState>['chat']
}) {
  const { group, channel } = view
  const Icon = channel.isGeneral ? Hash : Lock
  // The details of a person or a bot lie over what is beside the messages, or in their place. That is kept as it is under
  // them, with what was being changed in it.
  const details = !!useDetails(view)
  const settings = panel === 'group'
  const show: typeof showPanel = (next) => {
    closeDetails()
    showPanel(next)
  }
  const openSettings = () => {
    useGroupSection.setState({ section: 'general' })
    show('group')
  }
  const members = group.members.filter((m) => channel.memberIds.includes(m.memberId))
  const bots = group.bots.filter((b) => channel.botIds.includes(b.botId))
  const readers = useChannelAudience(view)
  const invitations = useGroupsStore((s) => s.invitations)
  const privately = useOffered(group.groupId)('groups.private.list')
  const askedAgain = useAskedAgain(group.groupId, 'groups.private.list')
  const { conversations, failed: unlisted, behind } = usePrivateList(group.groupId, channel.channelId, privately)
  const away = useServerAway()
  const unread = unlisted || behind || away ? 0 : (conversations?.reduce((sum, c) => sum + c.unread, 0) ?? 0)
  const at = usePrivate((s) => s.at)
  const replies = useReplies((s) => s.at)
  // One panel at a time: opening one closes the others.
  useEffect(() => {
    if (!panel) return
    openPrivate(undefined)
    openReplies(undefined)
  }, [panel])
  const opened = useRef(panel)
  useEffect(() => {
    if (opened.current !== panel) closeDetails()
    opened.current = panel
  }, [panel])
  useEffect(() => {
    if (!at) return
    openReplies(undefined)
    closeDetails()
    showPanel(null)
  }, [at, showPanel])
  useEffect(() => {
    if (!replies) return
    openPrivate(undefined)
    closeDetails()
    showPanel(null)
  }, [replies, showPanel])
  // Without room for both, what is beside the channel lies over it, and the channel stays where it was.
  const [workspace, setWorkspace] = useState<HTMLElement | null>(null)
  const narrow = useNarrow(workspace, details ? DETAILS_PX : BOTH_PX)
  const covered = narrow && (details || !!replies)
  const message = (id: string) => chat?.history.store.getState().channels.get(chat.key(view))?.copy.messages.get(id)
  const canInviteHere = !!invitations?.allowed(view)
  return (
    <main
      ref={setWorkspace}
      className="chat-workspace group-workspace settings-scope"
      aria-label="Chats workspace"
      data-covered={covered || undefined}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented && replies && !details && !(event.target as HTMLElement).closest('[role="dialog"], [role="menu"]')) openReplies(undefined)
      }}
    >
      {/* In place of the messages, which are not read as seen while nobody can see them. What is being written is kept. */}
      {settings && <GroupSettings view={view} hidden={details} />}
      {(!settings || details) && <section className="chat-conversation group-conversation">
        <header className="chat-conversation-header">
          <span className="group-symbol">
            <Icon size={16} />
          </span>
          <div>
            <h1>
              <button onClick={() => show('channel')}>#{channel.name}</button>
            </h1>
            <div className="group-subtitle">
              <button onClick={openSettings}>{group.name}</button>
              <AudienceLine {...readers} me={group.myMemberId} onOpen={() => show('channel')} />
            </div>
          </div>
          <div className="group-header-actions">
            {canInviteHere && (
              <button
                className="settings-icon-btn"
                title="Invite people"
                aria-label="Invite people"
                onClick={() => show('invite')}
              >
                <UserPlus size={16} />
              </button>
            )}
            {/* The same for everyone who can ask privately, so it says nothing about anybody else. */}
            {(privately || askedAgain) && (
              <button
                className="settings-icon-btn group-private-open"
                title="Private conversations"
                aria-disabled={!privately || undefined}
                aria-label={'Private conversations' + (unread ? `, ${unread} unread` : '')}
                aria-expanded={!!at && !details}
                onClick={() => privately && openPrivate(at && !details ? undefined : { groupId: group.groupId, channelId: channel.channelId })}
              >
                <MessageLock size={16} />
                {unread > 0 && <small aria-hidden="true">{unread}</small>}
              </button>
            )}
            <button
              className="settings-icon-btn"
              title="Channel info"
              aria-label="Channel info"
              onClick={() => show('channel')}
            >
              <Users size={16} />
            </button>
            <button
              className="settings-icon-btn"
              title="Group settings"
              aria-label="Group settings"
              onClick={openSettings}
            >
              <Settings size={16} />
            </button>
          </div>
        </header>
        {!online && <p role="status">Offline. Reconnect to edit settings.</p>}
        {channelError ? (
          <ChannelErrorBar error={channelError} retrying={channelRetrying} onRetry={onRetry} />
        ) : (
          error && <p role="alert">{error}</p>
        )}
        {chat ? (
          <GroupConversation key={chat.key(view)} chat={chat} view={view} covered={covered} hidden={narrow && details} />
        ) : (
          <div className="chat-workspace-empty group-identity">
            <span className="group-symbol">
              <Icon size={24} />
            </span>
            <h2>#{channel.name}</h2>
            <p>
              {channel.isGeneral ? 'Everyone in this Group' : members.map((m) => m.name).join(', ')}
            </p>
            {!!bots.length && (
              <p>
                {bots
                  .map((b) => b.name + (b.inactive ? ' (Inactive)' : ''))
                  .join(', ')}
              </p>
            )}
            <button className="settings-btn" onClick={() => show('channel')}>
              View channel info
            </button>
          </div>
        )}
      </section>}
      <OverChannel.Provider value={covered ? channel.name : undefined}>
        <GroupBotSettings view={view} />
        {chat && <GroupPerson view={view} chat={chat} show={show} />}
      </OverChannel.Provider>
      {(panel === 'channel' || panel === 'access') && <InfoPanel view={view} hidden={details} />}
      {!panel && chat && <PrivatePanel chat={chat} view={view} message={message} hidden={details} />}
      {!panel && chat && <RepliesPanel chat={chat} view={view} over={narrow} hidden={details} />}
      {panel === 'create' && canCreate(group) && <ChannelEditor view={view} creating />}
      {panel === 'access' && channel.canManage && !channel.isGeneral && (
        <ChannelEditor view={view} creating={false} />
      )}
      {panel === 'invite' && <GroupInvitationDialog view={view} />}
      <GroupBotSheet view={view} />
      <GroupPhoneBot view={view} />
    </main>
  )
}
