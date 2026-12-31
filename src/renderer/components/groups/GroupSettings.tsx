import { useEffect, useRef, useState } from 'react'
import { Check, Trash2, X } from '../../lib/icons'
import {
  canApprove,
  canRemove,
  normalizeName,
  offers,
  removableBots,
  type EditMethod,
  type Removal,
  useGroupsStore,
  validName,
  type GroupView
} from '../../stores/groupsStore'
import { useOffered } from '../../stores/groupPermissions'
import { SettingsGroup, SettingsRow, Switch } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { GroupBotNotes } from './GroupBotNotes'
import { GroupDevices } from './GroupDevices'
import { SearchField } from './GroupEditors'
import { PersonFace, whoRow } from './GroupFace'
import { GroupHandoffs } from './GroupHandoffs'
import { GroupReporting } from './GroupReporting'
import { GroupCreatorPart } from './GroupCreatorPart'
import { GroupPendingBots } from './GroupPendingBots'
import { GroupBots, useBotSetup } from './GroupResponders'
import { GroupRoles } from './GroupRoles'
import { GroupTransfer } from './GroupTransfer'
import { onPanelEscape, usePanelFocus } from './groupPanel'
import { useGroupSection, type GroupSection } from './groupSection'
import { sameNames } from './sameNames'
import '../../styles/group-settings.css'

const CHANGED = 'Group changed. Review the latest details before editing again.'
/** More people than this can be searched. */
const SEARCH_FROM = 8

function formatRetention(days: number) {
  if (days === 0) return 'Forever'
  return days === 1 ? '1 day' : days + ' days'
}

/** An on/off setting, or its state in words where this connection can't change it. */
export function GroupSwitch({
  label,
  checked,
  change,
  offered,
  disabled
}: {
  label: string
  checked: boolean
  change: (next: boolean) => void
  offered: boolean
  disabled: boolean
}) {
  return (
    <SettingsRow
      title={label}
      control={
        offered ? <Switch label={label} checked={checked} onChange={change} disabled={disabled} /> : checked ? 'On' : 'Off'
      }
    />
  )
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
      document.querySelector<HTMLElement>('.group-settings h2')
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
              leading={<PersonFace person={{ name: r.displayName }} />}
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

/** The Group's name. Saved only with its button; a name changed elsewhere meanwhile is shown first. */
function GroupName({ view, disabled }: { view: GroupView; disabled: boolean }) {
  const { group } = view
  const save = useGroupsStore((s) => s.save)
  const [name, setName] = useState(group.name)
  const [changed, setChanged] = useState(false)
  const from = useRef(group.name)
  useEffect(() => {
    if (from.current === group.name) return
    setChanged(normalizeName(name) !== from.current && normalizeName(name) !== group.name)
    from.current = group.name
    setName(group.name)
  }, [group.name, name])
  const rename = normalizeName(name) !== group.name
  return (
    <SettingsRow
      title="Group name"
      control={
        <form
          className="group-setting-edit"
          onSubmit={(event) => {
            event.preventDefault()
            if (rename && !disabled && validName(name, false)) void save(view, { kind: 'rename', name })
          }}
        >
          <input
            aria-label="Group name"
            aria-invalid={!validName(name, false)}
            disabled={disabled}
            value={name}
            onChange={(e) => {
              setName(e.target.value)
              setChanged(false)
            }}
          />
          {rename && (
            <button className="settings-btn" disabled={disabled || !validName(name, false)}>
              Rename Group
            </button>
          )}
        </form>
      }
    >
      {changed && <p role="alert">{CHANGED}</p>}
    </SettingsRow>
  )
}

/** How long messages are kept. It changes every channel, so it is confirmed. */
function GroupRetention({ view, disabled }: { view: GroupView; disabled: boolean }) {
  const { group } = view
  const save = useGroupsStore((s) => s.save)
  const [days, setDays] = useState(String(group.retentionDays))
  const [confirm, setConfirm] = useState(false)
  const [changed, setChanged] = useState(false)
  const at = useRef(group)
  useEffect(() => {
    const before = at.current
    at.current = group
    if (before.revision === group.revision) return
    // Confirmed for the Group as it was: asked again for the Group as it is.
    if (before.retentionDays !== group.retentionDays) setDays(String(group.retentionDays))
    setChanged(confirm && days.trim() !== String(group.retentionDays))
    setConfirm(false)
  }, [group, confirm, days])
  const trimmed = days.trim()
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN
  const valid = Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 36500
  const policy = !valid || parsed !== group.retentionDays
  return (
    <SettingsRow
      title="Keep messages for (days)"
      description={'Now ' + (group.retentionDays ? formatRetention(group.retentionDays) : 'Forever') + '. 0 keeps messages forever.'}
      control={
        <form
          className="group-setting-edit"
          onSubmit={(event) => {
            event.preventDefault()
            if (!policy || !valid || disabled) return
            setChanged(false)
            if (!confirm) setConfirm(true)
            else void save(view, { kind: 'retention', retentionDays: parsed })
          }}
        >
          <input
            aria-label="Retention days"
            type="number"
            min="0"
            max="36500"
            disabled={disabled}
            value={days}
            onChange={(e) => {
              setDays(e.target.value)
              setConfirm(false)
              setChanged(false)
            }}
          />
          {policy && (
            <button className="settings-btn" disabled={disabled || !valid}>
              {confirm ? 'Confirm retention' : 'Change retention'}
            </button>
          )}
        </form>
      }
    >
      {confirm ? (
        <p role="alert">
          {parsed === 0
            ? `This changes every channel in ${group.name}. Messages will be kept forever.`
            : `This changes every channel in ${group.name}. Messages older than ${parsed} ${parsed === 1 ? 'day' : 'days'} may be deleted.`}
        </p>
      ) : (
        changed && <p role="alert">{CHANGED}</p>
      )}
    </SettingsRow>
  )
}

/** Asks before a person or a bot is taken out of the Group. What it says is of the Group as it was opened for. */
export function RemoveFromGroup({ view, removal, called, onClose }: {
  view: GroupView
  removal: Removal
  called: string
  onClose: (changed?: true) => void
}) {
  const { group } = view
  const { busy, online, save, error } = useGroupsStore()
  const revision = useRef(group.revision)
  const there =
    removal.kind === 'member.remove'
      ? group.members.some((m) => m.memberId === removal.memberId)
      : group.bots.some((b) => b.botId === removal.botId && !b.inactive)
  const stale = revision.current !== group.revision
  useEffect(() => {
    if (!there) onClose()
    else if (stale && !busy) onClose(true)
  }, [there, stale, busy, onClose])
  const affected =
    removal.kind === 'member.remove' ? group.bots.filter((b) => b.ownerMemberId === removal.memberId) : []
  return (
    <Modal
      open
      title="Remove from Group"
      className="group-dialog"
      closeDisabled={busy}
      onClose={() => {
        if (!busy) onClose()
      }}
      footer={
        <button
          className="settings-btn danger"
          disabled={busy || !online || stale}
          onClick={() => void save(view, removal)}
        >
          Remove from Group
        </button>
      }
    >
      <p>
        Remove {called} from {group.name} and all its channels?
      </p>
      {!!affected.length && <p>This also disables {affected.map((b) => b.name).join(', ')}.</p>}
      {error && <p role="alert">{error}</p>}
    </Modal>
  )
}

const SECTIONS: { id: GroupSection; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'people', label: 'People & requests' },
  { id: 'roles', label: 'Roles' },
  { id: 'bots', label: 'Bots' },
  { id: 'permissions', label: 'Permissions' },
  { id: 'advanced', label: 'Advanced' }
]

/**
 * Everything about a Group, in place of its messages. Each part only where this person and this connection may (Rule 7).
 * A part that is not shown stays as it is, so what is being changed there is not lost.
 */
export function GroupSettings({ view }: { view: GroupView }) {
  const { group, channel } = view
  const state = useGroupsStore()
  const { show, save, online, busy, error, channelError, invitations, requests, transfer, devices } = state
  const section = useGroupSection((s) => s.section)
  const can = (method: EditMethod) => offers(state, method, group.groupId)
  const admin = group.role !== 'member'
  const disabled = busy || !online
  const canLeave = group.role !== 'owner' && can('groups.leave')
  const canDelete = group.role === 'owner' && can('groups.delete')
  const removable = new Set(can('groups.bots') ? removableBots(group).map((b) => b.botId) : [])
  const moderate = admin && can('groups.moderate')
  const waiting = canApprove(group) ? (requests.get(group.groupId)?.items.length ?? 0) : 0
  const roles = useOffered(group.groupId)('groups.roles.list')
  const setup = useBotSetup(view, `Add bot to #${channel.name}`)
  const [removal, setRemoval] = useState<{ change: Removal; called: string } | null>(null)
  const [changed, setChanged] = useState(false)
  const [query, setQuery] = useState('')
  const marks = sameNames(group.members.map((m) => ({ id: m.memberId, name: m.name })))
  const botMarks = sameNames(group.bots.map((b) => ({ id: b.botId, name: b.name })))
  const called = (name: string, mark?: string) => (mark ? `${name}, ID ${mark}` : name)
  const words = query.trim().toLowerCase()
  const members = group.members.filter((m) => m.name.toLowerCase().includes(words))
  const close = useRef<HTMLButtonElement>(null)
  usePanelFocus(close)
  const shown = SECTIONS.filter(
    ({ id }) => (id !== 'roles' || roles) && (id !== 'advanced' || canLeave || canDelete || !!devices || (!!transfer && group.role === 'owner'))
  )
  const at = shown.find((s) => s.id === section) ?? shown[0]
  const page = (id: GroupSection) => ({ className: 'group-settings-section', hidden: at.id !== id, 'data-section': id })
  const ask = (change: Removal, name: string) => {
    setChanged(false)
    useGroupsStore.setState({ error: null })
    setRemoval({ change, called: name })
  }
  return (
    <>
      <aside
        className="group-settings"
        aria-label="Group settings"
        onKeyDown={(event) => onPanelEscape(event, () => show(null))}
      >
        <nav aria-label="Group settings sections">
          <strong>{group.name}</strong>
          {shown.map(({ id, label }) => (
            <button
              key={id}
              aria-label={label}
              aria-description={id === 'people' && waiting > 0 ? waiting + (waiting === 1 ? ' join request' : ' join requests') : undefined}
              aria-current={at.id === id ? 'page' : undefined}
              onClick={() => useGroupSection.setState({ section: id })}
            >
              {label}
              {id === 'people' && waiting > 0 && (
                <small>{waiting}</small>
              )}
            </button>
          ))}
        </nav>
        <div className="group-settings-page">
          <header>
            <h2 tabIndex={-1}>{at.label}</h2>
            <button
              ref={close}
              className="settings-icon-btn"
              aria-label="Close Group settings"
              title="Close"
              onClick={() => show(null)}
            >
              <X size={16} />
            </button>
          </header>
          {!online && <p role="status">Offline. Reconnect to edit settings.</p>}
          {(channelError || error || changed) && !removal && (
            <p role="alert">{channelError?.message ?? error ?? CHANGED}</p>
          )}
          <div {...page('general')}>
            {group.role !== 'owner' && <GroupTransfer view={view} />}
            <SettingsGroup>
              {admin && can('groups.rename') ? (
                <GroupName key={group.groupId} view={view} disabled={disabled} />
              ) : (
                <SettingsRow title="Group name" control={<span className="group-setting-value">{group.name}</span>} />
              )}
              {admin && can('groups.policy.set') ? (
                <GroupRetention key={group.groupId} view={view} disabled={disabled} />
              ) : (
                <SettingsRow
                  title="Message retention"
                  control={<span className="group-setting-value">{formatRetention(group.retentionDays)}</span>}
                />
              )}
            </SettingsGroup>
          </div>
          <div {...page('people')}>
            <JoinRequests view={view} />
            <SettingsGroup
              title={'People · ' + group.members.length}
              description="Everyone in the Group joins #general."
              action={
                invitations?.allowed(view) && (
                  <button className="settings-btn" onClick={() => show('invite')}>
                    Invite people
                  </button>
                )
              }
            >
              {group.members.length > SEARCH_FROM && <SearchField title="People" query={query} onQuery={setQuery} />}
              {members.map((m) => {
                const mark = marks.get(m.memberId)
                return (
                  <SettingsRow
                    key={m.memberId}
                    {...whoRow(group, m, m.name + (m.memberId === group.myMemberId ? ' (you)' : ''))}
                    description={mark ? 'ID ' + mark : undefined}
                    control={
                      <span className="group-person-control">
                        {m.role !== 'member' && <span>{m.role}</span>}
                        {moderate && canRemove(group, m) && (
                          <button
                            className="settings-icon-btn"
                            title="Remove from Group"
                            aria-label={'Remove ' + called(m.name, mark)}
                            disabled={disabled}
                            onClick={() => ask({ kind: 'member.remove', memberId: m.memberId }, called(m.name, mark))}
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </span>
                    }
                  />
                )
              })}
              {!members.length && <p>No matches</p>}
            </SettingsGroup>
          </div>
          {roles && (
            <div {...page('roles')}>
              <GroupRoles view={view} />
            </div>
          )}
          <div {...page('bots')}>
            <GroupBots
              view={view}
              bots={group.bots}
              whole
              responders={setup.responders}
              onEdit={setup.edit}
              action={setup.add}
              canRemove={(b) => removable.has(b.botId)}
              removeDisabled={disabled}
              onRemove={(b) => ask({ kind: 'bot.remove', botId: b.botId }, called(b.name, botMarks.get(b.botId)))}
            />
            <GroupPendingBots view={view} />
            <GroupHandoffs groupId={group.groupId} bots={group.bots} />
            <GroupCreatorPart groupId={group.groupId} bots={group.bots} />
            <GroupReporting groupId={group.groupId} bots={group.bots} />
            <GroupBotNotes groupId={group.groupId} />
          </div>
          <div {...page('permissions')}>
            <SettingsGroup>
              <GroupSwitch
                label="Members can add channels"
                checked={group.membersCanAddChannels}
                change={(next) =>
                  void save(view, {
                    kind: 'permissions',
                    membersCanAddChannels: next,
                    membersCanInvite: group.membersCanInvite
                  })
                }
                offered={can('groups.permissions')}
                disabled={disabled || !admin}
              />
              <GroupSwitch
                label="Members can invite people"
                checked={group.membersCanInvite}
                change={(next) =>
                  void save(view, {
                    kind: 'permissions',
                    membersCanAddChannels: group.membersCanAddChannels,
                    membersCanInvite: next
                  })
                }
                offered={can('groups.permissions')}
                disabled={disabled || !admin}
              />
            </SettingsGroup>
          </div>
          <div {...page('advanced')}>
            {group.role === 'owner' && <GroupTransfer view={view} />}
            <GroupDevices view={view} />
            {(canLeave || canDelete) && (
              <SettingsGroup title={canLeave ? 'Leave' : 'Delete'} className="group-danger">
                {canLeave && (
                  <SettingsRow
                    title="Leave this Group"
                    description="You need a new invitation to join again."
                    control={
                      <button
                        className="settings-btn danger"
                        disabled={disabled}
                        onClick={() => state.startDeparture(view, 'leave')}
                      >
                        Leave Group
                      </button>
                    }
                  />
                )}
                {canDelete && (
                  <SettingsRow
                    title="Delete for everyone"
                    description="This removes the Group and all its messages. It can’t be undone."
                    control={
                      <button
                        className="settings-btn danger"
                        disabled={disabled}
                        onClick={() => state.startDeparture(view, 'delete')}
                      >
                        Delete Group
                      </button>
                    }
                  />
                )}
              </SettingsGroup>
            )}
          </div>
        </div>
      </aside>
      {removal && (
        <RemoveFromGroup
          view={view}
          removal={removal.change}
          called={removal.called}
          onClose={(was) => {
            setRemoval(null)
            setChanged(!!was)
          }}
        />
      )}
      {setup.dialog}
    </>
  )
}
