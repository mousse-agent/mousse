import { describe, expect, it, vi } from 'vitest'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { HostedGroups } from '../../../src/mms/groups/hosted/HostedGroups'
import { registerGroupMethods } from '../../../src/mms/groups/registerMethods'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { DomainHandlerRegistry } from '../../../src/mms/protocol/domainRegistry'

const request = { target: 'hosted', opId: '1'.repeat(32), name: 'Atlas', displayName: 'Mina' } as const
function setup(availability: 'ready' | 'hosted_unsupported' | 'hosted_not_ready', linked = true) {
  const transport = {
    available: vi.fn(async () => true),
    linked: () => linked,
    account: () => 'acct',
    post: vi.fn(async () => {
      throw new Error('no HTTPS create or status any more')
    })
  }
  const managed = {
    availability: vi.fn(async () => availability),
    owns: vi.fn((_opId: string) => false),
    create: vi.fn(async () => ({ state: 'created' as const, groupId: 'g'.repeat(32), channelId: 'c'.repeat(32) })),
    status: vi.fn(async () => ({ state: 'pending' as const }))
  }
  const hosted = new HostedGroups('p', transport, () => 'Mina', managed)
  return { hosted, transport, managed }
}

describe('hosted Groups go only through the chat Group client (D3d)', () => {
  it.each(['hosted_unsupported', 'hosted_not_ready'] as const)(
    'fails at once with %s when the child path is not available, and never posts to Plus',
    async (code) => {
      const { hosted, transport, managed } = setup(code)
      expect(await hosted.prepare()).toEqual({ state: 'failed', errorCode: code })
      expect(await hosted.create(request)).toEqual({ state: 'failed', errorCode: code })
      expect(managed.create).not.toHaveBeenCalled()
      expect(transport.post).not.toHaveBeenCalled()
    }
  )

  it('creates through the child when it is available', async () => {
    const { hosted, managed, transport } = setup('ready')
    expect(await hosted.prepare()).toEqual({ state: 'ready' })
    expect(await hosted.create(request)).toMatchObject({ state: 'created' })
    expect(managed.create).toHaveBeenCalledOnce()
    expect(transport.post).not.toHaveBeenCalled()
  })

  it('keeps an opId the child already holds on the child, whatever the availability now (Rule 4)', async () => {
    const { hosted, managed } = setup('hosted_not_ready')
    managed.owns.mockReturnValue(true)
    await hosted.create(request)
    expect(managed.create).toHaveBeenCalledOnce()
    expect(await hosted.status(request.opId)).toEqual({ state: 'pending' })
  })

  it('asks a signed-out profile to sign in, and answers status for an unknown opId without contacting Plus', async () => {
    const { hosted, transport } = setup('ready', false)
    expect(await hosted.prepare()).toEqual({ state: 'sign_in' })
    expect(await hosted.status('9'.repeat(32))).toEqual({ state: 'failed', errorCode: 'not_found' })
    expect(transport.post).not.toHaveBeenCalled()
  })
})

describe('a fresh profile can reach hosted creation', () => {
  const local = {
    connection: { id: 'w', clientType: 'gui', capabilities: new Set([CHAT_CAPABILITY]), binding: { profileId: 'one', epoch: 1 } }
  }
  function dispatch(available: boolean, provisioned: boolean) {
    const domains = new DomainHandlerRegistry()
    const start = vi.fn(() => undefined)
    const groups = new GroupService('one', '', vi.fn(), start, () => true, () => provisioned)
    const hosted = { state: async () => ({ available, linked: false, recoveryScope: 's', displayName: 'Ana' }) }
    registerGroupMethods(domains, async () => groups, async () => hosted as never)
    return { list: () => domains.dispatch(local as never, 'groups.list', {}), start }
  }

  it('lists no Groups yet, without starting the client, while the helper serves Plus Spaces and no chat profile exists', async () => {
    const { list, start } = dispatch(true, false)
    expect(await list()).toEqual({ groups: [] })
    expect(start).not.toHaveBeenCalled()
  })

  it('keeps the list failure without Plus Spaces', async () => {
    const { list } = dispatch(false, false)
    await expect(list()).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('triggers debounced hosted discovery on GUI first-page groups.list only', async () => {
    const domains = new DomainHandlerRegistry()
    const requestSync = vi.fn()
    const groups = new GroupService('one', '', vi.fn(), () => undefined, () => true, () => false)
    const hosted = {
      state: async () => ({ available: true, linked: true, recoveryScope: 's', displayName: 'Ana' }),
      requestSync
    }
    registerGroupMethods(domains, async () => groups, async () => hosted as never)
    await domains.dispatch(local as never, 'groups.list', {})
    await Promise.resolve()
    expect(requestSync).toHaveBeenCalledTimes(1)

    await domains.dispatch(local as never, 'groups.list', { cursor: '1'.repeat(32) }).catch(() => undefined)
    await domains.dispatch(
      { connection: { ...local.connection, clientType: 'cli' } } as never,
      'groups.list',
      {}
    )
    await Promise.resolve()
    expect(requestSync).toHaveBeenCalledTimes(1)
  })
})


it.each([
  ['named', { available: true, linked: true, account: 'acct', known: true }],
  ['signed_out', { available: true, linked: false, known: true }],
  // The helper just started and has not read its sign-in: not the same as signed out.
  ['unknown', { available: true, linked: false, known: false }],
  ['unknown', { available: true, linked: true, known: true }],
  ['unknown', { available: false, linked: false, known: true }]
] as const)('tells a window the account is %s for %o', async (identity, is) => {
  const state = await new HostedGroups('p', {
    available: async () => is.available,
    linked: () => is.linked,
    known: () => is.known,
    account: () => ('account' in is ? is.account : undefined)
  }).state()
  expect(state.identity).toBe(identity)
})
