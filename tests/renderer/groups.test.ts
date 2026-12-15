import { afterEach, expect, it, vi } from 'vitest'
import { atlas } from '../fixtures/groups/atlas'
import { useGroupsStore, validName } from '../../src/renderer/stores/groupsStore'

const state = useGroupsStore.getState
afterEach(() => state().activate(null))

it('keeps the last channel choice when an earlier read completes late, even with repeated names', async () => {
  const api = atlas()
  state().activate('p')
  await state().connect('p', api)
  const read = api['groups.info']
  let release!: () => void
  api['groups.info'] = async (input) => {
    const result = await read(input)
    await new Promise<void>((resolve) => {
      release = resolve
    })
    return result
  }
  const old = state().open('atlas', 'design')
  await Promise.resolve()
  api['groups.info'] = read
  await state().open('second', 'general')
  release()
  await old
  expect(state().view?.group.groupId).toBe('second')
  expect(state().view?.channel.memberIds).toEqual(['mina'])
})

async function disconnected() {
  const api = atlas()
  state().activate('reconnect')
  await state().connect('reconnect', api)
  await state().open('atlas', 'design', 'access')
  expect(state().view?.channel.name).toBe('design')
  api.online = () => false
  vi.spyOn(api, 'groups.list').mockRejectedValueOnce(new Error('offline'))
  await state().refresh()
  expect(state()).toMatchObject({
    online: false,
    groups: [],
    target: null,
    panel: null,
    view: null,
    busy: false
  })
  api.online = () => true
  return api
}

it.each(['retained', 'revoked', 'removed'])(
  'revalidates a %s selection after an offline list failure',
  async (mode) => {
    const api = await disconnected()
    api.group.revision = '42'
    if (mode === 'revoked') api.group.channels = api.group.channels.filter((c) => c.isGeneral)
    if (mode === 'removed') api['groups.list'] = async () => ({ groups: [api.other] })
    await state().refresh()
    if (mode === 'removed') {
      expect(state().view).toBeNull()
      expect(state().target).toBeNull()
    } else {
      expect(state().view?.channel).toMatchObject({
        groupId: 'atlas',
        channelId: mode === 'retained' ? 'design' : 'general',
        revision: '42'
      })
      expect(state().panel).toBeNull()
    }
  }
)

it.each([
  ['groups.channels.info', 'design', 'coded'],
  ['groups.info', 'general', 'coded'],
  ['groups.channels.info', 'design', 'plain'],
  ['groups.info', 'general', 'plain']
] as const)('retries %s for #%s after a %s offline error', async (method, expected, kind) => {
  const api = await disconnected()
  const channels = api.group.channels
  if (expected === 'general') api.group.channels = channels.filter((c) => c.isGeneral)
  const drop = async (): Promise<never> => {
    api.online = () => false
    if (kind === 'plain') throw new Error('Lost link during detail')
    throw { code: 'offline' }
  }
  vi.spyOn(api, method).mockImplementationOnce(drop)
  await state().refresh()
  expect(state()).toMatchObject({
    online: false,
    groups: [],
    view: null,
    target: null,
    panel: null,
    busy: false
  })
  await state().refresh()
  // Restoring the revoked choice must not win over the selected fallback.
  api.group.channels = channels
  api.group.revision = '43'
  api.online = () => true
  await state().refresh()
  expect(state().view?.channel).toMatchObject({ channelId: expected, revision: '43' })
})

it('does not retry a malformed detail response as a dropped connection', async () => {
  const api = await disconnected()
  const info = api['groups.info']
  api['groups.info'] = async (input) => {
    const group = await info(input)
    api.online = () => false
    return { ...group, groupId: 'wrong' }
  }
  await state().refresh()
  api['groups.info'] = info
  api.online = () => true
  await state().refresh()
  expect(state().target).toBeNull()
  expect(state().view).toBeNull()
})

it.each(['leave', 'profile', 'new session', 'adapter removed'])(
  'cancels reconnect restoration on %s',
  async (mode) => {
    const api = await disconnected()
    if (mode === 'leave') {
      const refreshing = state().refresh()
      state().leave()
      await refreshing
    } else if (mode === 'profile') {
      state().activate('other')
      await state().connect('other', api)
    } else {
      if (mode === 'adapter removed') await state().connect('reconnect', null)
      await state().connect('reconnect', atlas())
    }
    await state().refresh()
    expect(state().groups).toHaveLength(2)
    expect(state().target).toBeNull()
    expect(state().view).toBeNull()
  }
)

it('forgets a revoked selection, then closes a removed Group', async () => {
  const api = atlas()
  state().activate('p')
  await state().connect('p', api)
  await state().open('atlas', 'design')
  api.group.channels = api.group.channels.filter((c) => c.isGeneral)
  api.group.revision = '42'
  await state().refresh()
  expect(state().view?.channel.isGeneral).toBe(true)
  expect(state().view?.channel.botIds).toEqual(['build', 'notes'])
  api['groups.list'] = async () => ({ groups: [] })
  await state().refresh()
  expect(state().view).toBeNull()
  expect(state().groups).toEqual([])
})

it('invalidates a denied selection immediately and recovers only the authorized general channel', async () => {
  const api = atlas()
  state().activate('access')
  await state().connect('access', api)
  await state().open('atlas', 'design', 'access')
  const getChannel = api['groups.channels.info']
  api['groups.channels.info'] = async (input) => {
    if (input.channelId === 'design') {
      api.group.channels = api.group.channels.filter((c) => c.isGeneral)
      throw { code: 'access_denied' }
    }
    return getChannel(input)
  }
  const pending = state().refresh()
  expect(state().view).toBeNull()
  expect(state().panel).toBeNull()
  await pending
  expect(state().view?.channel.isGeneral).toBe(true)
  expect(state().groups[0].channels.map((c) => c.name)).toEqual(['general'])
})

it.each(['revoked channel', 'removed Group', 'cancelled view'])(
  'keeps a held refresh authoritative when the write is denied first (%s)',
  async (mode) => {
    const api = atlas()
    state().activate('early-denial')
    await state().connect('early-denial', api)
    await state().open('atlas', 'design', 'channel')
    let deny!: () => void
    api['groups.channels.posting'] = () =>
      new Promise((_, reject) => {
        deny = () => reject({ code: 'access_denied' })
      })
    const saving = state().save(state().view!, { kind: 'posting', adminsOnly: true })
    api.group.channels = api.group.channels.filter((c) => c.isGeneral)
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const list = api['groups.list']
    vi.spyOn(api, 'groups.list').mockImplementationOnce(async (input) => {
      await held
      return mode === 'removed Group' ? { groups: [api.other] } : list(input)
    })
    const refreshing = state().refresh()
    deny()
    await saving
    expect(state().view).toBeNull()
    expect(state().busy).toBe(false)
    if (mode === 'cancelled view') state().leave()
    release()
    await refreshing
    expect(state().groups.some((g) => g.groupId === 'atlas')).toBe(mode !== 'removed Group')
    if (mode === 'revoked channel') {
      expect(state().view?.channel).toMatchObject({ groupId: 'atlas', channelId: 'general' })
      expect(state().error).toBeNull()
    } else {
      expect(state().target).toBeNull()
      expect(state().view).toBeNull()
    }
    expect(state().busy).toBe(false)
  }
)

it.each(['late denial', 'late success', 'removed Group', 'same channel'])(
  'rechecks access when a write is denied during a detail read (%s)',
  async (mode) => {
    const api = atlas()
    state().activate('detail-denial')
    await state().connect('detail-denial', api)
    await state().open('atlas', 'design', 'channel')
    const write = Promise.withResolvers<never>()
    api['groups.channels.posting'] = () => write.promise
    const saving = state().save(state().view!, { kind: 'posting', adminsOnly: true })

    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const read = api['groups.channels.info']
    vi.spyOn(api, 'groups.channels.info').mockImplementationOnce(async (input) => {
      const snapshot = await read(input)
      started.resolve()
      await held.promise
      if (mode === 'late denial') throw { code: 'access_denied' }
      return snapshot
    })
    const refreshing = state().refresh()
    await started.promise
    api.group.revision = '45'
    if (mode === 'removed Group') api['groups.list'] = async () => ({ groups: [api.other] })
    else if (mode !== 'same channel')
      api.group.channels = api.group.channels.filter((c) => c.isGeneral)
    write.reject({ code: 'access_denied' })
    await saving
    const recovered = state().view
    held.resolve()
    await refreshing
    expect(state().view).toBe(recovered)
    expect(state()).toMatchObject({ busy: false, panel: null })
    if (mode === 'removed Group') {
      expect(state().target).toBeNull()
      expect(recovered).toBeNull()
    } else {
      expect(recovered?.channel).toMatchObject({
        groupId: 'atlas',
        channelId: mode === 'same channel' ? 'design' : 'general',
        revision: '45'
      })
    }
  }
)

it('revalidates a denied edit without a refresh and keeps a still-readable channel', async () => {
  const api = atlas()
  state().activate('denied-edit')
  await state().connect('denied-edit', api)
  await state().open('atlas', 'design', 'channel')
  api['groups.channels.posting'] = async () => {
    api.group.revision = '44'
    throw { code: 'forbidden' }
  }
  await state().save(state().view!, { kind: 'posting', adminsOnly: true })
  expect(state().view?.channel).toMatchObject({
    channelId: 'design',
    revision: '44',
    adminsOnly: false
  })
  expect(state()).toMatchObject({ busy: false, panel: null })
  expect(state().error).toBeTruthy()
})

it.each(['list', 'details'])(
  'ignores a denied write after %s has redirected to general',
  async (source) => {
    const api = atlas()
    state().activate('late-denial')
    await state().connect('late-denial', api)
    await state().open('atlas', 'design', 'channel')
    let deny!: () => void
    api['groups.channels.posting'] = () =>
      new Promise((_, reject) => {
        deny = () => reject({ code: 'access_denied' })
      })
    const saving = state().save(state().view!, { kind: 'posting', adminsOnly: true })
    expect(state().busy).toBe(true)
    const revoke = () => {
      api.group.channels = api.group.channels.filter((c) => c.isGeneral)
    }
    if (source === 'list') revoke()
    else {
      const info = api['groups.channels.info']
      api['groups.channels.info'] = async (input) => {
        if (input.channelId === 'design') revoke()
        return info(input)
      }
    }
    await state().refresh()
    expect(state().view?.channel.isGeneral).toBe(true)
    expect(state().busy).toBe(false)
    state().show('channel')
    deny()
    await saving
    expect(state().view?.channel.isGeneral).toBe(true)
    expect(state().panel).toBe('channel')
    expect(state().error).toBeNull()
    expect(state().busy).toBe(false)
  }
)

it.each(['same channel', 'fallback', 'removed Group'])(
  'handles a create reply after a notification with %s',
  async (mode) => {
    const api = atlas()
    state().activate('create')
    await state().connect('create', api)
    await state().open('atlas', 'design', 'create')
    let reply!: () => void
    const wait = new Promise<void>((resolve) => {
      reply = resolve
    })
    const create = api['groups.channels.create']
    api['groups.channels.create'] = async (input) => {
      const receipt = await create(input)
      await wait
      return receipt
    }
    const saving = state().save(state().view!, {
      kind: 'create',
      name: 'Launch',
      memberIds: ['mina'],
      botIds: []
    })
    if (mode === 'fallback')
      api.group.channels = api.group.channels.filter((c) => c.channelId !== 'design')
    if (mode === 'removed Group') api['groups.list'] = async () => ({ groups: [] })
    await state().refresh()
    expect(state().busy).toBe(mode === 'same channel')
    reply()
    await saving
    expect(state().view?.channel.name).toBe(
      mode === 'same channel' ? 'Launch' : mode === 'fallback' ? 'general' : undefined
    )
    expect(state().busy).toBe(false)
    expect(state().panel).toBeNull()
  }
)

it('rejects a mixed-revision view and never applies a stale edit to a newly selected channel', async () => {
  const api = atlas()
  state().activate('newer')
  await state().connect('newer', api)
  await state().open('atlas', 'design')
  const old = state().view!
  api.group.revision = '9007199254740994'
  await state().open('atlas', 'general')
  expect(state().view?.channel.revision).toBe(api.group.revision)
  await state().save(old, { kind: 'posting', adminsOnly: true })
  expect(
    (await api['groups.channels.info']({ groupId: 'atlas', channelId: 'design' })).adminsOnly
  ).toBe(false)
  expect(state().view?.channel.isGeneral).toBe(true)
})

it.each([
  'duplicate member',
  'duplicate bot',
  'duplicate channel',
  'duplicate grant',
  'wrong role',
  'unknown bot owner',
  'renamed channel',
  'changed scope',
  'narrow general',
  'editable general',
  'wrong general name'
])('rejects an inconsistent projection: %s', async (problem) => {
  const api = atlas()
  state().activate('invalid')
  await state().connect('invalid', api)
  const g = api.group
  if (problem === 'duplicate member') g.members.push(g.members[1])
  if (problem === 'duplicate bot') g.bots.push(g.bots[0])
  if (problem === 'duplicate channel') g.channels.push(g.channels[0])
  if (problem === 'wrong role') g.members[0].role = 'member'
  if (problem === 'unknown bot owner') g.bots[0].ownerMemberId = 'unknown'
  const info = api['groups.channels.info']
  api['groups.channels.info'] = async (input) => {
    const c = await info(input)
    if (problem === 'duplicate grant') c.botIds.push('notes')
    if (problem === 'renamed channel') c.name = 'other'
    if (problem === 'changed scope') c.isGeneral = true
    if (problem === 'narrow general') c.memberIds.pop()
    if (problem === 'editable general') c.canManage = true
    if (problem === 'wrong general name') c.name = 'private'
    return c
  }
  await state().open('atlas', problem.includes('general') ? 'general' : 'design', 'access')
  expect(state().view).toBeNull()
  expect(state().panel).toBeNull()
})

it('rejects duplicate Groups across pages', async () => {
  const api = atlas()
  api['groups.list'] = async ({ cursor }) => ({
    groups: [api.group],
    next: cursor ? undefined : 'page2'
  })
  state().activate('pages')
  await state().connect('pages', api)
  expect(state().groups).toEqual([])
  expect(state().error).toBeTruthy()
})

it('rejects another member’s bot removal even when invoked outside the panel', async () => {
  const api = atlas()
  api.group.role = api.group.members[0].role = 'member'
  api.group.members[1].role = 'owner'
  const remove = vi.spyOn(api, 'groups.bots')
  state().activate('member')
  await state().connect('member', api)
  await state().open('atlas', 'general')
  const current = state().view!
  expect(current.group.role).toBe('member')
  await state().save(current, { kind: 'bot.remove', botId: 'build' })
  expect(remove).not.toHaveBeenCalled()
})

it('drops an old session even after switching back to the same profile', async () => {
  const api = atlas()
  state().activate('p')
  const old = state().connect('p', api)
  state().activate('other')
  state().activate('p')
  await old
  expect(state().groups).toEqual([])
  expect(state().connected).toBe(false)
})

it.each(['', '   ', 'gEneRal', 'x\nY', '\ud800', '😀'.repeat(121)])(
  'rejects an unavailable channel name %s',
  (name) => {
    expect(validName(name, true)).toBe(false)
  }
)
it('counts normalized scalar values', () => {
  expect(validName('e\u0301'.repeat(120), true)).toBe(true)
})
