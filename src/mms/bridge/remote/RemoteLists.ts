import { NetError } from '../../../shared/net'
import type { RpcContext, RpcMethod } from '../../net/contracts'

/** The phone's sidebar method: opens the calling device's own live lists stream. */
export const REMOTE_LIST_METHODS = {
  'bridge.lists.open': { capability: 'read', mutating: false }
} as const

export function remoteListsMethod(openLists: (context: RpcContext) => unknown): RpcMethod {
  return {
    method: 'bridge.lists.open',
    family: 'bridge',
    ...REMOTE_LIST_METHODS['bridge.lists.open'],
    validate: (value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length)
        throw new NetError('bad_request')
      return value
    },
    handle: async (_value, context) => openLists(context)
  }
}
