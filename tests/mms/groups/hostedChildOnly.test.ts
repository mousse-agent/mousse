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
  function dispatch(available: boolean, provisioned: boolean, { shipped = true, clientType = 'gui' } = {}) {
    const domains = new DomainHandlerRegistry()
    const start = vi.fn(() => undefined)
    const groups = new GroupService('one', '', vi.fn(), start, () => shipped, () => provisioned)
    const hosted = { state: async () => ({ available, linked: false, recoveryScope: 's', displayName: 'Ana' }) }
    registerGroupMethods(domains, async () => groups, async () => hosted as never)
    const asking = { connection: { ...local.connection, clientType } }
    return { list: () => domains.dispatch(asking as never, 'groups.list', {}), start }
  }

  it('lists no Groups yet, without starting the client, while the helper serves Plus Spaces and no chat profile exists', async () => {
    const { list, start } = dispatch(true, false)
    expect(await list()).toEqual({ groups: [] })
    expect(start).not.toHaveBeenCalled()
  })

  it('lets the window of a fresh install go on without Plus Spaces, and starts nothing for its list', async () => {
    const { list, start } = dispatch(false, false)
    expect(await list()).toEqual({ groups: [] })
    expect(start).not.toHaveBeenCalled()
  })

  it.each([
    ['another client asks', false, { clientType: 'cli' }],
    ['the app ships no Groups client', false, { shipped: false }],
    ['there is a profile whose client does not start', true, {}]
  ])('keeps the list failure without Plus Spaces when %s', async (_, provisioned, how) => {
    await expect(dispatch(false, provisioned, how).list()).rejects.toMatchObject({ code: 'unavailable' })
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
  ['the owner', () => 'a'.repeat(32), 'a'.repeat(32)],
  // An account's Groups are being cleared.
  ['that it cannot tell', () => undefined, null]
] as const)('tells a window whose Groups these are, also with the helper away: %s', async (_what, groupsOwner, told) => {
  const { managed } = setup('ready')
  const away = { available: async () => false, linked: () => false, account: () => undefined }
  expect((await new HostedGroups('p', away, () => 'Mina', { ...managed, cancel: vi.fn(), usage: vi.fn(), groupsOwner }).state()).groupsOwner).toBe(told)
})
