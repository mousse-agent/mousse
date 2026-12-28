import type { GroupService } from '../GroupService'
import type { OwnerSession } from './ownerSession'
import { bindDelegation, type DelegationScope } from './delegationBinding'

type Worker = Pick<GroupService, 'profileId' | 'delegationWakes' | 'calendarWork' |
  'permissionSession' | 'publicationSession'>
type Job = Pick<DelegationScope, 'source' | 'work' | 'personal' | 'harness' | 'current'> & {
  owner: OwnerSession
  identity: Parameters<GroupService['calendarWork']>[0]
  bindings: Parameters<GroupService['calendarWork']>[1]
  selection: Parameters<GroupService['calendarWork']>[2]
}

/** Only the authenticated owner projection can provide the signed request,
 * outstanding pass and approved pin. The wake itself is only a lookup key. */
export type CalendarJobs = (profileId: string, groupId: string, requestId: string,
  signal: AbortSignal) => Promise<Job | undefined>

export function bindCalendarWorker(groups: Worker, jobs: CalendarJobs) {
  return bindDelegation(groups.delegationWakes, groups.profileId, async (profileId, groupId, requestId, signal) => {
    const job = await jobs(profileId, groupId, requestId, signal)
    if (!job || signal.aborted) return
    const { owner, bindings, selection } = job
    const identity = structuredClone(job.identity)
    if (identity.profileId !== profileId || identity.groupId !== groupId ||
        !identity.owner || !identity.epoch || !identity.stay || !identity.memberId) return
    const live = AbortSignal.any([signal, owner.lifetime])
    const offer = await groups.permissionSession(groupId, live)
    if (!offer?.ownerTools || !offer.rights) return
    const current = (id: string) => id === identity.owner && !live.aborted && offer.still() &&
      owner.ownerId === id && owner.epoch === identity.epoch && owner.profileId === profileId &&
      owner.groupId === groupId && owner.actor?.memberId === identity.memberId &&
      owner.actor.stay === identity.stay && job.current(id) === true
    if (!current(identity.owner)) return
    const tools = groups.calendarWork(identity, bindings, selection)
    if (!tools || tools.lifetime.aborted) return
    const publication = await groups.publicationSession(groupId, owner, AbortSignal.any([live, tools.lifetime]))
    if (!publication || !current(identity.owner) || tools.lifetime.aborted) return
    return { ownerId: identity.owner, current, tools, publication,
      source: job.source, work: job.work, personal: job.personal, harness: job.harness }
  })
}
