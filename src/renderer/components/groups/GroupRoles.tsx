import { useState } from 'react'
import { createPortal } from 'react-dom'
import type { GroupRole, GroupRoles as Roles } from '../../../shared/groupPermissions'
import { Pencil, RefreshCw, Trash2 } from '../../lib/icons'
import { changePermissions, permissionsChanged, showPermission, useGroupRead, useOffered, type Changed } from '../../stores/groupPermissions'
import { normalizeName, useGroupsStore, validName, type GroupView } from '../../stores/groupsStore'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { Picker } from './GroupEditors'
import { CANT_CONFIRM, CHANGED_AT_ONCE, GROUP_CHANGED, refusedWords } from './groupNotices'

type Editing = { role?: GroupRole; remove?: true }
const alike = (a: GroupRole | undefined, b: GroupRole | undefined) => {
  const said = (r: GroupRole | undefined) => r && JSON.stringify([r.name, [...r.memberIds].sort()])
  return said(a) === said(b)
}

/** The Group's roles: named sets of people that a bot's abilities can be given to, and that can be mentioned. */
export function GroupRoles({ view }: { view: GroupView }) {
  const { groupId, members } = view.group
  const online = useGroupsStore((s) => s.online)
  const { value, failed, reload } = useGroupRead('groups.roles.list', { groupId })
  const offers = useOffered(groupId)
  const mayEdit = !!value?.canEdit && offers('groups.roles.save')
  const mayRemove = !!value?.canEdit && offers('groups.roles.remove')
  const [editing, setEditing] = useState<Editing>()
  const names = (role: GroupRole) => role.memberIds.map((id) => members.find((m) => m.memberId === id)?.name).filter(Boolean).join(', ')
  if (!value)
    return failed ? (
      <p role="alert" className="group-responders-failed">
        Can’t show the roles right now.
        <button type="button" className="settings-icon-btn" title="Try again" aria-label="Read the roles again" onClick={reload}>
          <RefreshCw size={14} />
        </button>
      </p>
    ) : null
  return (
    <>
      <SettingsGroup
        title={'Roles · ' + value.roles.length}
        description="Give a bot’s abilities to a role instead of to each person. The Group sees when a role changes."
        action={
          mayEdit && (
            <button type="button" className="settings-btn" disabled={!online} onClick={() => setEditing({})}>
              Add role
            </button>
          )
        }
      >
        {value.roles.map((role) => (
          <SettingsRow
            key={role.roleId}
            title={role.name}
            description={names(role) || 'Nobody yet'}
            control={
              (mayEdit || mayRemove) && (
                <span className="group-responder-actions">
                  {mayEdit && (
                    <button type="button" className="settings-icon-btn" title="Edit" aria-label={'Edit ' + role.name} disabled={!online} onClick={() => setEditing({ role })}>
                      <Pencil size={14} />
                    </button>
                  )}
                  {mayRemove && (
                    <button type="button" className="settings-icon-btn" title="Delete" aria-label={'Delete ' + role.name} disabled={!online} onClick={() => setEditing({ role, remove: true })}>
                      <Trash2 size={14} />
                    </button>
                  )}
                </span>
              )
            }
          />
        ))}
        {!value.roles.length && <p>No roles yet.</p>}
      </SettingsGroup>
      {editing && <RoleDialog key={editing.role?.roleId ?? ''} view={view} roles={value} {...editing} onClose={() => setEditing(undefined)} />}
    </>
  )
}

function RoleDialog({ view, roles, role, remove, onClose }: Editing & { view: GroupView; roles: Roles; onClose(): void }) {
  const { group } = view
  const { groupId } = group
  const online = useGroupsStore((s) => s.online)
  // What is changed is the role as it was opened. Another change of it meanwhile is shown, never overwritten. Any change
  // in the Group makes a newer version, also one that leaves this role as it was: that is no reason to begin again.
  const [from, setFrom] = useState(role)
  /** Sent, and never answered: it is finished first, exactly as it was sent. */
  const [sent, setSent] = useState<{ version: number; memberIds: string[] }>()
  const [name, setName] = useState(role?.name ?? '')
  const [people, setPeople] = useState(role?.memberIds ?? [])
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const now = role && roles.roles.find((r) => r.roleId === role.roleId)
  const outdated = !!role && sent === undefined && !alike(now, from)
  const named = validName(name, false)
  async function submit() {
    setBusy(true)
    setProblem('')
    const about = role?.roleId ?? 'new'
    // Somebody chosen here who left meanwhile is not on the list any more, and the service takes no role that names them.
    const change = sent ?? {
      version: roles.version,
      memberIds: people.filter((id) => now?.memberIds.includes(id) || group.members.some((m) => m.memberId === id)).sort()
    }
    const { version, memberIds } = change
    const answer: Changed<'groups.roles.save' | 'groups.roles.remove'> = remove
      ? await changePermissions('groups.roles.remove', about, { groupId, expectedVersion: version, roleId: role!.roleId })
      : await changePermissions('groups.roles.save', about, {
          groupId,
          expectedVersion: version,
          ...(role ? { roleId: role.roleId } : {}),
          name: normalizeName(name),
          memberIds
        })
    setBusy(false)
    if ('unknown' in answer) {
      setSent(change)
      return setProblem(CANT_CONFIRM)
    }
    if ('refused' in answer) {
      if (answer.refused === 'not_confirmed') return setProblem(sent === undefined ? refusedWords(answer.refused) : CANT_CONFIRM)
      setSent(undefined)
      permissionsChanged({ groupId, what: 'roles' })
      return setProblem(refusedWords(answer.refused))
    }
    showPermission('groups.roles.list', { groupId }, answer.done)
    permissionsChanged({ groupId, what: 'rights' })
    onClose()
  }
  const seeNew = () => {
    setFrom(now)
    setName(now?.name ?? '')
    setPeople(now?.memberIds ?? [])
    setProblem('')
  }
  return createPortal(
    <Modal
      open
      title={remove ? 'Delete ' + role!.name : role ? 'Edit ' + role.name : 'Add a role'}
      className="group-dialog settings-scope"
      closeDisabled={busy}
      onClose={() => {
        if (!busy) onClose()
      }}
      footer={
        <>
          {outdated && role && !now ? null : outdated && (
            <button type="button" className="settings-btn" onClick={seeNew}>
              See the new version
            </button>
          )}
          <button
            type="button"
            className={'settings-btn' + (remove ? ' danger' : ' ui-btn-primary')}
            disabled={busy || !online || outdated || (!remove && !named)}
            onClick={() => void submit()}
          >
            {sent !== undefined ? 'Try again' : remove ? 'Delete role' : role ? 'Save' : 'Add role'}
          </button>
        </>
      }
    >
      {remove ? (
        <p>What was given to {role!.name} ends for everyone who has it only through this role.</p>
      ) : (
        <>
          <label>
            Name
            <input aria-label="Role name" placeholder="e.g. Design" value={name} disabled={busy || sent !== undefined} aria-invalid={!!name && !named} onChange={(e) => setName(e.target.value)} />
          </label>
          <Picker
            group={group}
            title="People"
            items={group.members.map((m) => ({ id: m.memberId, name: m.name, detail: m.role === 'member' ? undefined : m.role }))}
            chosen={people}
            onChange={setPeople}
            disabled={busy || sent !== undefined}
          />
        </>
      )}
      {(problem || outdated) && <p role="alert">{role && !now && outdated ? 'This role was deleted.' : problem === CHANGED_AT_ONCE && !outdated ? GROUP_CHANGED : problem || CHANGED_AT_ONCE}</p>}
    </Modal>,
    document.body
  )
}
