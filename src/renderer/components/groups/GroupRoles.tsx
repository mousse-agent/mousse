import { useState } from 'react'
import { createPortal } from 'react-dom'
import type { GroupRole, GroupRoles as Roles } from '../../../shared/groupPermissions'
import { Pencil, RefreshCw, Trash2 } from '../../lib/icons'
import { changePermissions, permissionsChanged, showPermission, useGroupRead, type Changed } from '../../stores/groupPermissions'
import { normalizeName, useGroupsStore, validName, type GroupView } from '../../stores/groupsStore'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { Picker } from './GroupEditors'
import { CANT_CONFIRM, refusedWords } from './groupNotices'

type Editing = { role?: GroupRole; remove?: true }

/** The Group's roles: named sets of people that a bot's abilities can be given to, and that can be mentioned. */
export function GroupRoles({ view }: { view: GroupView }) {
  const { groupId, members } = view.group
  const online = useGroupsStore((s) => s.online)
  const { value, failed, reload } = useGroupRead('groups.roles.list', { groupId })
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
          value.canEdit && (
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
              value.canEdit && (
                <span className="group-responder-actions">
                  <button type="button" className="settings-icon-btn" title="Edit" aria-label={'Edit ' + role.name} disabled={!online} onClick={() => setEditing({ role })}>
                    <Pencil size={14} />
                  </button>
                  <button type="button" className="settings-icon-btn" title="Delete" aria-label={'Delete ' + role.name} disabled={!online} onClick={() => setEditing({ role, remove: true })}>
                    <Trash2 size={14} />
                  </button>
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
  // What is changed is the role as it was opened: another change meanwhile is refused, not overwritten.
  const [version, setVersion] = useState(roles.version)
  const [name, setName] = useState(role?.name ?? '')
  const [people, setPeople] = useState(role?.memberIds ?? [])
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const outdated = version !== roles.version
  const named = validName(name, false)
  const now = role && roles.roles.find((r) => r.roleId === role.roleId)
  async function submit() {
    setBusy(true)
    setProblem('')
    const about = role?.roleId ?? 'new'
    const answer: Changed<'groups.roles.save' | 'groups.roles.remove'> = remove
      ? await changePermissions('groups.roles.remove', about, { groupId, expectedVersion: version, roleId: role!.roleId })
      : await changePermissions('groups.roles.save', about, {
          groupId,
          expectedVersion: version,
          ...(role ? { roleId: role.roleId } : {}),
          name: normalizeName(name),
          memberIds: [...people].sort()
        })
    setBusy(false)
    if ('unknown' in answer) return setProblem(CANT_CONFIRM)
    if ('refused' in answer) {
      permissionsChanged({ groupId, what: 'roles' })
      return setProblem(refusedWords(answer.refused))
    }
    showPermission('groups.roles.list', { groupId }, answer.done)
    permissionsChanged({ groupId, what: 'rights' })
    onClose()
  }
  const seeNew = () => {
    setVersion(roles.version)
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
            {remove ? 'Delete role' : role ? 'Save' : 'Add role'}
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
            <input aria-label="Role name" placeholder="e.g. Design" value={name} disabled={busy} aria-invalid={!!name && !named} onChange={(e) => setName(e.target.value)} />
          </label>
          <Picker
            title="People"
            items={group.members.map((m) => ({ id: m.memberId, name: m.name, detail: m.role === 'member' ? undefined : m.role }))}
            chosen={people}
            onChange={setPeople}
            disabled={busy}
          />
        </>
      )}
      {(problem || outdated) && <p role="alert">{problem || (role && !now ? 'This role was deleted.' : 'Someone else changed the roles. Nothing was saved.')}</p>}
    </Modal>,
    document.body
  )
}
