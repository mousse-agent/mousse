import type { GroupCreateRequest, HostedGroupMethod } from '../../../shared/groups'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { SpacesTransportError, type HostedGroups } from './HostedGroups'

const FIXED = new Set(['invalid_request', 'unavailable', 'unsupported', 'access_denied', 'not_found', 'storage_unavailable', 'stale_generation'])
const failure = (error: unknown) => {
  const code = error instanceof SpacesTransportError && FIXED.has(error.code) ? error.code : 'unavailable'
  return new DomainRpcError(code, 'Group request could not be completed')
}

/** The hosted creation adapter's profile methods. Hosted Groups themselves are read and written through the chat Group client. */
export async function hostedCall(hosted: HostedGroups, method: HostedGroupMethod, params: unknown): Promise<unknown> {
  try {
    switch (method) {
      case 'groups.hosted.state':
        return await hosted.state((params as { usage?: boolean }).usage)
      case 'groups.hosted.prepare':
        return await hosted.prepare()
      case 'groups.hosted.create':
        return await hosted.create(params as GroupCreateRequest)
      case 'groups.hosted.status':
        return await hosted.status((params as { operationId: string }).operationId)
      case 'groups.hosted.cancel':
        return await hosted.cancel((params as { operationId: string }).operationId)
      case 'groups.hosted.sync':
        return await hosted.sync()
      case 'groups.hosted.clear':
        return await hosted.clear()
      default:
        throw new SpacesTransportError('unsupported')
    }
  } catch (error) {
    if (error instanceof DomainRpcError) throw error
    throw failure(error)
  }
}
