import { expect, it } from 'vitest'
import { remoteListsMethod } from '../../../../src/mms/bridge/remote/RemoteLists'
import type { RpcContext } from '../../../../src/mms/net/contracts'

it('opens the phone sidebar lists, and takes no parameters', async () => {
  const method = remoteListsMethod(() => ({ descriptor: 'd' }))
  expect(method).toMatchObject({ method: 'bridge.lists.open', capability: 'read', mutating: false, family: 'bridge' })
  expect(() => method.validate!({ extra: 1 })).toThrow(expect.objectContaining({ code: 'bad_request' }))
  expect(await method.handle(method.validate!({}), {} as RpcContext)).toEqual({ descriptor: 'd' })
})
