import type { GroupPermissionCalls, GroupRoles } from '../../../shared/groupPermissions'
import { DomainRpcError, type BridgeCaller } from '../../protocol/domainRegistry'
import { GroupPersonalBots, type PersonalCatalogue } from '../abilities/personal'
import { validPhoneProposal } from '../validation'
import { phoneAuthority, phoneJournal, type PhoneEvidence } from './phoneAuthority'
import { phoneChoices, phoneList } from './phoneList'
import type { PhoneReviews } from './phoneReviews'

type Local = Parameters<PhoneReviews['offer']>[0]
type Request = Omit<GroupPermissionCalls['groups.personal.add'][0], 'groupId'> & { memberId: string }
type Connection = {
  caller: BridgeCaller
  agent: boolean
  evidence(): PhoneEvidence | undefined
  phone: string
  lifetime: AbortSignal
  call: Parameters<typeof phoneJournal>[1]
  catalogue(): Promise<PersonalCatalogue>
  directory(): Promise<GroupRoles>
  confirm: Local['confirm']
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new DomainRpcError('not_available', 'Phone request unavailable.')
}

/** The connection comes from the paired device and current Group watch. The phone
 * can only queue a choice. The window holds the separate confirmation handler. */
export async function phoneRequest(reviews: PhoneReviews, connection: Connection, method: string, raw: unknown) {
  const { caller, agent, lifetime, phone } = connection
  check(validPhoneProposal(method, raw) && !lifetime.aborted)
  const auth = phoneAuthority(caller, () => lifetime.aborted ? undefined : connection.evidence(), agent)
  const { memberId, ...named } = structuredClone(raw) as Request
  check(memberId === auth.memberId)
  // From here on, and in the journal, the Group has the ID that this computer knows it by.
  const request = { ...named, groupId: auth.groupId }
  const journal = phoneJournal(auth, (method, params) => connection.call(method, params))
  return auth.run(async () => {
    if (method === 'groups.phone.personal.status') return journal.status(request.opId)
    if (method === 'groups.phone.personal.list')
      return phoneList(auth, journal, () => connection.catalogue(), () => connection.directory())

    check(method === 'groups.phone.personal.add' && phone.trim())
    const { opId, ...input } = request
    const [snapshot, directory] = await Promise.all([
      connection.catalogue().then(value => structuredClone(value)), connection.directory()
    ])
    auth.check()
    phoneChoices(auth, snapshot, directory)
    const prepared = GroupPersonalBots.prepare(request, snapshot)
    const skills = input.skills.map(id => {
      const matches = snapshot.skills.filter(skill => skill.id === id)
      const skill = matches[0]
      check(matches.length === 1 && skill?.version)
      return { id, name: skill.name, version: skill.version, text: skill.text }
    })
    return reviews.offer({ auth, journal, lifetime, confirm: connection.confirm.bind(connection) },
      opId, { phone, botName: prepared.name, input, skills })
  })
}
