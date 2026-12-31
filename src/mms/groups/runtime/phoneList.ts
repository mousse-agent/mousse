import type { GroupRoles } from '../../../shared/groupPermissions'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { GroupPersonalBots, type PersonalCatalogue } from '../abilities/personal'
import type { phoneAuthority, phoneJournal } from './phoneAuthority'

function check(ok: unknown): asserts ok {
  if (!ok) throw new DomainRpcError('not_available', 'The current Group could not be verified.')
}

/** Project the same consent snapshot the local owner will review. Keep the
 * installation account label, skill contents, private join IDs and this
 * computer's own ID of the Group local. */
export async function phoneList(
  auth: ReturnType<typeof phoneAuthority>,
  journal: ReturnType<typeof phoneJournal>,
  catalogue: () => Promise<PersonalCatalogue>,
  directory: () => Promise<GroupRoles>
) {
  const [snapshot, directoryNow, pending] = await auth.run(() => Promise.all([catalogue(), directory(), journal.pending()]))
  auth.check()
  const { template: { groupId: _template, ...template }, roles: { groupId: _roles, ...roles }, ...choices } =
    phoneChoices(auth, snapshot, directoryNow)
  return { ...choices, memberId: auth.memberId, template, roles, pending }
}

export function phoneChoices(auth: ReturnType<typeof phoneAuthority>, snapshot: PersonalCatalogue, directoryNow: GroupRoles) {
  const { groupId, memberId, stay } = auth
  check(snapshot.current && snapshot.groupId === groupId && snapshot.owner === stay &&
    snapshot.members.some(m => m.memberId === memberId && m.stay === stay && !m.guest) &&
    snapshot.nativeSnapshotId && /^[a-f0-9]{64}$/.test(snapshot.nativeSnapshotId))
  const { version, roles, canEdit } = directoryNow
  check(directoryNow.groupId === groupId && version === snapshot.rolesVersion &&
    roles.length === snapshot.roles.length && new Set(roles.map(role => role.roleId)).size === roles.length)
  const members = new Map(snapshot.members.map(m => [m.stay, m.memberId]))
  check(members.size === snapshot.members.length)
  const projected = roles.map(({ roleId, name, memberIds }) => {
    const role = snapshot.roles.find(r => r.id === roleId)
    const ids = new Set(memberIds)
    check(role && ids.size === memberIds.length && role.joins.length === ids.size)
    const joins = new Set<string>()
    for (const join of role.joins) {
      const member = members.get(join.stay)
      check(join.role === roleId && member && ids.delete(member))
      check(typeof join.joinId === 'string' && /^[a-f0-9]{64}$/.test(join.joinId) && !joins.has(join.joinId))
      joins.add(join.joinId)
    }
    return { roleId, name, memberIds: [...memberIds] }
  })
  const choices = GroupPersonalBots.choices(snapshot, groupId)
  for (const ability of choices.template.abilities)
    for (const resource of ability.scope ?? []) if (resource.tool) delete resource.tool.account
  return { ...choices, roles: { groupId, version, canEdit, roles: projected } }
}
