import { describe, expect, it, vi } from 'vitest'
import type { GroupCreationAdapter } from '../../src/shared/groups'
import { offersServers, serverCreation } from '../../src/renderer/stores/serverGroupCreation'
import { GROUP_SERVER_METHODS } from '../../src/shared/groups'

const scope = { recoveryScope: 'scope', displayName: 'Mina' }
function setup(hosted?: Partial<GroupCreationAdapter>) {
  const call = vi.fn(async (method: string, input: Record<string, unknown>) => {
    switch (method) {
      case 'groups.protect':
        return { codeHandle: 'child-handle' }
      case 'groups.connect':
        return { candidateId: 'c1', host: 'spaces.example:8443', fingerprint: 'ab12', trust: 'verified', capabilities: ['create'] }
      case 'groups.confirm':
        return { state: 'ready', serverHandle: 's1' }
      case 'groups.create':
        return { state: 'created', groupId: 'g'.repeat(32), channelId: 'c'.repeat(32) }
      case 'groups.status':
        return { state: 'retry' }
    }
    throw new Error('unexpected ' + method + JSON.stringify(input))
  })
  const port = serverCreation(call as never, scope, hosted as GroupCreationAdapter | undefined)
  return { call, port }
}

describe('creating on your own server (D4)', () => {
  it('is offered only when the client lists every pairing and create operation', () => {
    expect(offersServers(GROUP_SERVER_METHODS)).toBe(true)
    expect(offersServers(GROUP_SERVER_METHODS.filter((m) => m !== 'groups.confirm'))).toBe(false)
  })

  it('hands the link and code to the client once, and only its handle to connect', async () => {
    const { call, port } = setup()
    const handle = port.protectInput('mousse:setup/abc 123456')
    await port['groups.connect']({ intent: 'create', locator: 'server_link', codeHandle: handle })
    expect(call.mock.calls).toEqual([
      ['groups.protect', { value: 'mousse:setup/abc 123456' }],
      ['groups.connect', { intent: 'create', locator: 'server_link', codeHandle: 'child-handle' }]
    ])
    // One use: the same handle no longer carries the code.
    await expect(port['groups.connect']({ intent: 'create', locator: 'server_link', codeHandle: handle })).rejects.toBeTruthy()
  })

  it('creates on the server without project or agent choices, and status only looks it up', async () => {
    const { call, port } = setup()
    const request = { opId: 'o1', target: { serverHandle: 's1' }, name: 'Atlas', displayName: 'Mina', agentIds: ['a'], projectId: 'p' }
    await port['groups.create'](request)
    expect(call).toHaveBeenLastCalledWith('groups.create', { opId: 'o1', target: { serverHandle: 's1' }, name: 'Atlas', displayName: 'Mina' })
    expect(await port['groups.status']({ operationId: 'o1' })).toEqual({ state: 'retry' })
    expect(call).toHaveBeenLastCalledWith('groups.status', { operationId: 'o1' })
    expect(call.mock.calls.filter(([m]) => m === 'groups.create')).toHaveLength(1)
  })

  it('keeps Mousse Plus creation and sign-in on the hosted adapter', async () => {
    const hosted = {
      recoveryScope: 'hosted-scope',
      displayName: 'Ana',
      protectInput: vi.fn(() => 'hosted-handle'),
      'groups.create': vi.fn(async () => ({ state: 'created' as const, groupId: 'h' })),
      'groups.confirm': vi.fn(async () => ({ state: 'ready' as const })),
      'groups.status': vi.fn(async () => ({ state: 'failed' as const, errorCode: 'not_found' }))
    }
    const { call, port } = setup(hosted)
    expect(port.recoveryScope).toBe('hosted-scope')
    await port['groups.create']({ opId: 'h1', target: 'hosted', name: 'Atlas', displayName: 'Ana' })
    expect(hosted['groups.create']).toHaveBeenCalled()
    const code = port.protectInput('123456')
    await port['groups.confirm']({ operationId: 'h1', decision: 'sign_in', codeHandle: code })
    expect(hosted.protectInput).toHaveBeenCalledWith('123456')
    expect(hosted['groups.confirm']).toHaveBeenCalledWith({ operationId: 'h1', decision: 'sign_in', codeHandle: 'hosted-handle' })
    // An operation the hosted adapter does not know (a private create from before a restart) is looked up on the client.
    expect(await port['groups.status']({ operationId: 'p9' })).toEqual({ state: 'retry' })
    expect(call).toHaveBeenLastCalledWith('groups.status', { operationId: 'p9' })
  })
})
