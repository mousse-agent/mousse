import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Hash, Lock, UserPlus, Users, X } from '../../lib/icons'
import {
  canApprove,
  canCreate,
  offers,
  type EditMethod,
  canManageGroup,
  useGroupsStore,
  type GroupView
} from '../../stores/groupsStore'
import { SettingsGroup, SettingsRow, Switch } from '../settings/SettingsRow'
import type { Responder } from '../../../shared/groupResponders'
import { ChannelEditor, ManageGroup, RosterAvatar } from './GroupEditors'
import { GroupDevices } from './GroupDevices'
import { GroupTransfer } from './GroupTransfer'
import { GroupInvitationDialog } from './GroupInvitationDialog'
import { ChannelErrorBar, GroupChannelPreview, GroupConversation, type UnderMessage } from './GroupConversation'
import { GroupPendingBots } from './GroupPendingBots'
import { GroupBotNotes } from './GroupBotNotes'
import { GroupBots, GroupResponderDialog } from './GroupResponders'
import { canAddBot, useGroupResponders } from './useGroupResponders'
import '../../styles/groups.css'

function totals(people: number, bots: number) {
  return (
    people +
    ' ' +
    (people === 1 ? 'person' : 'people') +
    ' · ' +
    bots +
    ' ' +
    (bots === 1 ? 'bot' : 'bots')
  )
}

function formatRetention(days: number) {
  if (days === 0) return 'Forever'
  return days === 1 ? '1 day' : days + ' days'
}

/** Owners and admins approve or deny people who asked to join. Only when the client offers it. */
function JoinRequests({ view }: { view: GroupView }) {
  const { group } = view
  const { approvals, online, requests, loadRequests, decide, focused } = useGroupsStore()
  const allowed = approvals && canApprove(group)
  const section = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (allowed) void loadRequests(group.groupId)
  }, [allowed, group.groupId, group.revision, loadRequests])
  const state = requests.get(group.groupId)
  // After a decided row goes, keep keyboard focus nearby: the row now in its place, the last row, or the panel title.
  useEffect(() => {
    if (state?.refocus === undefined || state.deciding) return
    const rows = section.current?.querySelectorAll<HTMLElement>('[data-request-deny]') ?? []
    const first = [...rows]
    const target =
      first[Math.min(state.refocus, first.length - 1)] ??
      document.querySelector<HTMLElement>('.group-details h2')
    target?.focus()
    focused(group.groupId)
  }, [state?.refocus, state?.deciding, group.groupId, focused])
  if (!allowed || !state || (!state.items.length && !state.error)) return null
  return (
    <div ref={section}>
      <SettingsGroup title={'Join requests · ' + state.items.length}>
        {state.items.map((r) => {
          const busy = !!state.deciding || !online
          return (
            <SettingsRow
              key={r.requestId}
              leading={<RosterAvatar name={r.displayName} />}
              title={r.displayName}
              description={
                <span className="group-request-code">
                  {'Code ' + r.comparison.match(/.{1,4}/g)!.join(' ')}
                </span>
              }
              control={
                <span className="group-request-actions">
                  <button
                    className="settings-icon-btn"
                    data-request-deny=""
                    disabled={busy}
                    title="Deny"
                    aria-label={'Deny ' + r.displayName}
                    onClick={() => void decide(view, r.requestId, false)}
                  >
                    <X size={14} />
                  </button>
                  <button
                    className="settings-icon-btn group-request-approve"
                    disabled={busy}
                    title="Approve"
                    aria-label={'Approve ' + r.displayName}
                    onClick={() => void decide(view, r.requestId, true)}
                  >
                    <Check size={14} />
                  </button>
                </span>
              }
            />
          )
        })}
        {state.error && <p role="alert">{state.error}</p>}
      </SettingsGroup>
    </div>
  )
}

function InfoPanel({ view, whole }: { view: GroupView; whole: boolean }) {
  const { group, channel } = view
  const state = useGroupsStore()
  const { show, save, online, busy, invitations } = state
  const can = (method: EditMethod) => offers(state, method, group.groupId)
  // A chat Group client offers only what it advertised; the rest reads as text (Rule 7).
  const manage = canManageGroup(state, group)
  // Leaving and deleting are offered only where the client advertises them; deleting only to the owner.
  const canLeave = group.role !== 'owner' && can('groups.leave')
  const canDelete = can('groups.delete') && group.role === 'owner'
  const disabled = busy || !online
  const admin = group.role !== 'member'
  const members = group.members.filter((m) => whole || channel.memberIds.includes(m.memberId))
  const bots = group.bots.filter((b) => whole || channel.botIds.includes(b.botId))
  const Icon = whole || channel.isGeneral ? Hash : Lock
  const title = whole ? 'Group info' : 'Channel info'
  const responders = useGroupResponders(view)
  const [setup, setSetup] = useState<{ bot?: Responder } | null>(null)
  const endSetup = useCallback(() => setSetup(null), [])
  // For the channel shown, so another one never gets the bot that was meant for this one.
  useEffect(endSetup, [group.groupId, channel.channelId, endSetup])
  const addBot = responders.failed !== 'absent' && canAddBot(view) && (
    <button className="settings-btn" disabled={disabled || !responders.listed} onClick={() => setSetup({})}>
      {whole ? `Add bot to #${channel.name}` : 'Add bot'}
    </button>
  )
  const close = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const previous = document.activeElement
    close.current?.focus()
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [])
  function setting(
    label: string,
    checked: boolean,
    change: (next: boolean) => void,
    offered: boolean,
    allowed = admin
  ) {
    if (!offered) return <SettingsRow title={label} control={checked ? 'On' : 'Off'} />
    return (
      <SettingsRow
        title={label}
        control={
          <Switch
            label={label}
            checked={checked}
            onChange={change}
            disabled={disabled || !allowed}
          />
        }
      />
    )
  }
  return (
    <>
    <aside
      className="group-details"
      aria-label={title}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          show(null)
        }
      }}
    >
      <header>
        <h2 tabIndex={-1}>{title}</h2>
        <button
          ref={close}
          className="settings-icon-btn"
          aria-label={'Close ' + title}
          title="Close"
          onClick={() => show(null)}
        >
          <X size={16} />
        </button>
      </header>
      <div className="group-identity">
        <span className="group-symbol">
          <Icon size={24} />
        </span>
        <h3>{whole ? group.name : '#' + channel.name}</h3>
        <p>
          {whole
            ? group.channels.length + (group.channels.length === 1 ? ' channel' : ' channels')
            : group.name}{' '}
          · {totals(members.length, bots.length)}
        </p>
        {whole && (invitations?.allowed(view) || addBot || manage || canLeave || canDelete) && (
          <div className="group-info-actions">
            {invitations?.allowed(view) && (
              <button className="settings-btn" onClick={() => show('invite')}>
                Invite people
              </button>
            )}
            {addBot}
            {manage && (
              <button className="settings-btn" disabled={disabled} onClick={() => show('manage')}>
                {admin ? 'Manage Group' : 'Manage your bots'}
              </button>
            )}
            {canLeave && (
              <button
                className="settings-btn"
                disabled={disabled}
                onClick={() => state.startDeparture(view, 'leave')}
              >
                Leave Group
              </button>
            )}
            {canDelete && (
              <button
                className="settings-btn danger"
                disabled={disabled}
                onClick={() => state.startDeparture(view, 'delete')}
              >
                Delete Group
              </button>
            )}
          </div>
        )}
        {!whole && channel.isGeneral && <p>Everyone in this Group</p>}
        {!whole && (
          <div className="group-info-actions">
            {addBot}
            {can('groups.channels.update') && channel.canManage && !channel.isGeneral && (
              <button className="settings-btn" disabled={disabled} onClick={() => show('access')}>
                Manage access
              </button>
            )}
            {channel.isGeneral && (
              <button className="settings-btn" onClick={() => show('group')}>
                Group info
              </button>
            )}
          </div>
        )}
      </div>
      {whole ? (
        <SettingsGroup>
          {setting(
            'Members can add channels',
            group.membersCanAddChannels,
            (next) =>
              void save(view, {
                kind: 'permissions',
                membersCanAddChannels: next,
                membersCanInvite: group.membersCanInvite
              }),
            can('groups.permissions')
          )}
          {setting(
            'Members can invite people',
            group.membersCanInvite,
            (next) =>
              void save(view, {
                kind: 'permissions',
                membersCanAddChannels: group.membersCanAddChannels,
                membersCanInvite: next
              }),
            can('groups.permissions')
          )}
          <SettingsRow
            title="Message retention"
            control={<span className="group-retention-value">{formatRetention(group.retentionDays)}</span>}
          />
        </SettingsGroup>
      ) : (
        <SettingsGroup>
          {setting(
            'Mute notifications',
            channel.muted,
            (next) => void save(view, { kind: 'mute', muted: next }),
            can('groups.channels.mute'),
            true
          )}
          {setting(
            'Only admins can post',
            channel.adminsOnly,
            (next) => void save(view, { kind: 'posting', adminsOnly: next }),
            can('groups.channels.posting')
          )}
        </SettingsGroup>
      )}
      {whole && <JoinRequests view={view} />}
      {whole && <GroupTransfer view={view} />}
      {whole && <GroupDevices view={view} />}
      {whole && <GroupBotNotes groupId={group.groupId} />}
      {/* Before the people, who can be many: whether a bot just added is ready shows without scrolling. */}
      <GroupBots view={view} bots={bots} whole={whole} responders={responders} onEdit={(bot) => setSetup({ bot })} />
      <SettingsGroup title={'People · ' + members.length}>
        {members.map((m) => (
          <SettingsRow
            key={m.memberId}
            leading={<RosterAvatar name={m.name} />}
            title={m.name + (m.memberId === group.myMemberId ? ' (you)' : '')}
            control={m.role === 'member' ? null : m.role}
          />
        ))}
      </SettingsGroup>
      {whole && <GroupPendingBots view={view} />}
      <p>
        {whole
          ? 'Everyone in the Group joins #general.'
          : !channel.isGeneral
            ? 'Only these people and bots have access.'
            : null}
      </p>
    </aside>
    {setup && (
      <GroupResponderDialog view={view} bot={setup.bot} responders={responders} onClose={endSetup} />
    )}
    </>
  )
}

/** Places for what goes with the open channel's messages: under one of them, and beside the conversation. */
export type GroupWorkspacePlaces = { under?: UnderMessage; beside?: ReactNode }

export function GroupWorkspace(places: GroupWorkspacePlaces) {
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
      {...places}
    />
  )
}

function GroupWorkspaceContent({
  view,
  panel,
  show,
  error,
  channelError,
  channelRetrying,
  onRetry,
  online,
  chat,
  under,
  beside
}: GroupWorkspacePlaces & {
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
  const whole = panel === 'group' || panel === 'manage'
  const members = group.members.filter((m) => channel.memberIds.includes(m.memberId))
  const bots = group.bots.filter((b) => channel.botIds.includes(b.botId))
  const invitations = useGroupsStore((s) => s.invitations)
  const canManage = useGroupsStore((s) => canManageGroup(s, group))
  const canInviteHere = !!invitations?.allowed(view)
  return (
    <main className="chat-workspace group-workspace settings-scope" aria-label="Chats workspace">
      <section className="chat-conversation group-conversation">
        <header className="chat-conversation-header">
          <span className="group-symbol">
            <Icon size={16} />
          </span>
          <div>
            <h1>
              <button onClick={() => show('channel')}>#{channel.name}</button>
            </h1>
            <button onClick={() => show('group')}>{group.name}</button> ·{' '}
            {totals(members.length, bots.length)}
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
            <button
              className="settings-icon-btn"
              title="Channel info"
              aria-label="Channel info"
              onClick={() => show('channel')}
            >
              <Users size={16} />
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
          <GroupConversation key={chat.key(view)} chat={chat} view={view} under={under} />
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
      </section>
      {(whole || panel === 'channel' || panel === 'access') && (
        <InfoPanel view={view} whole={whole} />
      )}
      {beside}
      {panel === 'create' && canCreate(group) && <ChannelEditor view={view} creating />}
      {panel === 'access' && channel.canManage && !channel.isGeneral && (
        <ChannelEditor view={view} creating={false} />
      )}
      {panel === 'manage' && canManage && <ManageGroup view={view} />}
      {panel === 'invite' && <GroupInvitationDialog view={view} />}
    </main>
  )
}
