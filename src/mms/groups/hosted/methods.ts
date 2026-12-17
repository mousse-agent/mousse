import type { GroupCalls, GroupCreateRequest, GroupMethod, HostedGroupMethod } from '../../../shared/groups'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { SpacesTransportError, type HostedGroups } from './HostedGroups'

const FIXED = new Set(['invalid_request', 'unavailable', 'unsupported', 'access_denied', 'not_found', 'storage_unavailable'])
const failure = (error: unknown) => {
  const code = error instanceof SpacesTransportError && FIXED.has(error.code) ? error.code : 'unavailable'
  return new DomainRpcError(code, 'Group request could not be completed')
}

/** Whether a chat Group method names a Group hosted by Plus. */
export function ownsHosted(hosted: HostedGroups, method: GroupMethod | HostedGroupMethod, params: unknown): boolean {
  if (method === 'groups.list') return false
  const groupId = (params as { groupId?: unknown })?.groupId
  try {
    return typeof groupId === 'string' && hosted.owns(groupId)
  } catch {
    return false
  }
}

/** The first page of Groups: this profile's chat Groups and, while the helper serves Plus Spaces, its hosted ones. */
export async function hostedListMerge(
  hosted: HostedGroups,
  params: GroupCalls['groups.list'][0],
  chat: () => Promise<GroupCalls['groups.list'][1]>,
  chatInstalled: () => boolean = () => true
): Promise<GroupCalls['groups.list'][1]> {
  if (params.cursor !== undefined || !(await hosted.state()).available) return chat()
  let own: GroupCalls['groups.list'][1]['groups'] = []
  try {
    // Marked so a window offers a hosted Group only the hosted provider's edits (none yet).
    own = hosted.list().map((group) => ({ ...group, hosted: true as const }))
  } catch {
    // An unreadable journal hides nothing the chat client shows.
  }
  // No chat Group client in this app (the usual install): only hosted Groups exist, and nothing failed.
  if (!chatInstalled()) return { groups: own }
  let page: GroupCalls['groups.list'][1]
  try {
    page = await chat()
  } catch {
    // The hosted Groups (and Create a new Group) still show, marked so the window says the chat side did not
    // answer and offers Retry. Without Spaces the chat failure stands, as on master (the first line above).
    return { groups: own, chatUnavailable: true }
  }
  const seen = new Set(page.groups.map((group) => group.groupId))
  return { ...page, groups: [...page.groups, ...own.filter((group) => !seen.has(group.groupId))] }
}

export async function hostedCall(
  hosted: HostedGroups,
  method: GroupMethod | HostedGroupMethod,
  params: unknown
): Promise<unknown> {
  try {
    switch (method) {
      case 'groups.hosted.state':
        return await hosted.state()
      case 'groups.hosted.prepare':
        return await hosted.prepare()
      case 'groups.hosted.create':
        return await hosted.create(params as GroupCreateRequest)
      case 'groups.hosted.status':
        return await hosted.status((params as { operationId: string }).operationId)
      case 'groups.hosted.cancel':
        return hosted.cancel((params as { operationId: string }).operationId)
      case 'groups.info':
        return hosted.info((params as { groupId: string }).groupId)
      case 'groups.channels.info': {
        const { groupId, channelId } = params as { groupId: string; channelId: string }
        return hosted.channelInfo(groupId, channelId)
      }
      case 'groups.open': {
        const { groupId, channelId } = params as { groupId: string; channelId: string }
        return await hosted.open(groupId, channelId)
      }
      default:
        // Sending in a hosted Group is slice A2.
        throw new SpacesTransportError('unsupported')
    }
  } catch (error) {
    if (error instanceof DomainRpcError) throw error
    throw failure(error)
  }
}
