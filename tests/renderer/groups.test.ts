import { afterEach, expect, it, vi } from 'vitest'
import { atlas } from '../fixtures/groups/atlas'
import { useGroupsStore } from '../../src/renderer/stores/groupsStore'

const state = useGroupsStore.getState
afterEach(() => state().activate(null))

/** Atlas is gone for this member: the list leaves it out, and the server refuses it. A refusal can also pass, so what
 * was open stays chosen, with nothing of it shown (`refusedInPlace`). */
function removeAtlas(api: ReturnType<typeof atlas>) {
  api['groups.list'] = async () => ({ groups: [api.other] })
  api['groups.info'] = async () => {
    throw { code: 'access_denied' }
  }
}
function refusedInPlace(channelId = 'design') {
  expect(state().target).toEqual({ groupId: 'atlas', channelId })
  expect(state()).toMatchObject({ view: null, panel: null, channelError: { retryable: true } })
}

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
    // Still the open Group, without its details: nobody closed it.
    target: { groupId: 'atlas', channelId: 'design' },
    panel: null,
    view: null,
    busy: false
  })
  expect(state().groups.map((g) => g.groupId)).toEqual(['atlas', 'second'])
  api.online = () => true
  return api
}

it.each(['retained', 'revoked', 'removed'])(
  'revalidates a %s selection after an offline list failure',
  async (mode) => {
    const api = await disconnected()
    api.group.revision = '42'
    if (mode === 'revoked') api.group.channels = api.group.channels.filter((c) => c.isGeneral)
    if (mode === 'removed') removeAtlas(api)
    await state().refresh()
    if (mode === 'removed') refusedInPlace()
    else {
      expect(state().view?.channel).toMatchObject({
        groupId: 'atlas',
        channelId: mode === 'retained' ? 'design' : 'general',
        revision: '42'
      })
      expect(state().panel).toBeNull()
    }
  }
)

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

it('forgets a revoked selection, then shows nothing of a removed Group', async () => {
  const api = atlas()
  state().activate('p')
  await state().connect('p', api)
  await state().open('atlas', 'design')
  api.group.channels = api.group.channels.filter((c) => c.isGeneral)
  api.group.revision = '42'
  await state().refresh()
  expect(state().view?.channel.isGeneral).toBe(true)
  expect(state().view?.channel.botIds).toEqual(['build', 'notes'])
  removeAtlas(api)
  api['groups.list'] = async () => ({ groups: [] })
  await state().refresh()
  refusedInPlace('general')
  state().leave()
  await state().refresh()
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
    if (mode === 'removed Group') removeAtlas(api)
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
    if (mode === 'revoked channel') {
      expect(state().view?.channel).toMatchObject({ groupId: 'atlas', channelId: 'general' })
      expect(state().error).toBeNull()
    } else if (mode === 'removed Group') refusedInPlace()
    else {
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
    if (mode === 'removed Group') removeAtlas(api)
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
      refusedInPlace()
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

it('hides denied edit details but keeps the directory when revalidation is offline', async () => {
  const api = atlas()
  state().activate('edit-offline')
  await state().connect('edit-offline', api)
  await state().open('atlas', 'design', 'channel')
  api['groups.channels.posting'] = async () => {
    throw { code: 'access_denied' }
  }
  vi.spyOn(api, 'groups.list').mockRejectedValueOnce({ code: 'unavailable' })
  await state().save(state().view!, { kind: 'posting', adminsOnly: true })
  expect(state()).toMatchObject({ view: null, panel: null })
  expect(state().groups.map((g) => g.groupId)).toEqual(['atlas', 'second'])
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

it('keeps the last good Groups list during an in-flight refresh and after a failed refresh, while clearing on access_denied or an authoritative empty list', async () => {
  const api = atlas()
  state().activate('keep-list')
  await state().connect('keep-list', api)
  expect(state().groups.map((g) => g.groupId)).toEqual(['atlas', 'second'])

  const held = Promise.withResolvers<{ groups: typeof api.group[] }>()
  vi.spyOn(api, 'groups.list').mockImplementationOnce(() => held.promise)
  const pending = state().refresh()
  expect(state().groups.map((g) => g.groupId)).toEqual(['atlas', 'second'])
  held.reject(Object.assign(new Error('offline'), { code: 'unavailable' }))
  await pending
  expect(state().groups.map((g) => g.groupId)).toEqual(['atlas', 'second'])
  expect(state().error).toBeTruthy()

  // An authoritative empty list still removes every Group.
  vi.spyOn(api, 'groups.list').mockResolvedValueOnce({ groups: [] })
  await state().refresh()
  expect(state().groups).toEqual([])

  // Restore, then verify access_denied clears the list.
  vi.spyOn(api, 'groups.list').mockResolvedValueOnce({ groups: [api.group, api.other] })
  await state().refresh()
  expect(state().groups).toHaveLength(2)
  vi.spyOn(api, 'groups.list').mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'access_denied' }))
  await state().refresh()
  expect(state().groups).toEqual([])
})

it.each([
  ['unavailable', 'by itself', "Could not reach this Group's server right now."],
  ['busy', 'by itself', 'Groups are busy right now.'],
  ['rate_limited', 'by itself', 'The Group server is busy right now.'],
  ['storage_unavailable', 'by itself', 'Local Group storage is unavailable right now.'],
  ['trust_failed', 'at a word', "Could not verify this Group's server. Check that your computer's clock is accurate."],
  ['pass_required', 'at a word', 'Could not confirm access to this Group right now.'],
  ['access_denied', 'at a word', 'Could not confirm access to this Group right now.'],
  ['unsupported', 'never', 'Could not open this channel.'],
  ['update_required', 'never', 'This Group needs a newer version of Mousse.']
] as const)(
  'keeps a Group listed when opening a channel fails with %s, and opens it %s, explaining why',
  async (code, opens, expectedMessage) => {
    vi.useFakeTimers()
    try {
      const api = atlas()
      state().activate('channel-fail-' + code)
      await state().connect('channel-fail-' + code, api)
      // Refused by the Group itself, not only by the channel: that one falls back to general.
      const spy = vi.spyOn(api, 'groups.info').mockRejectedValueOnce(Object.assign(new Error(code), { code }))

      await state().open('atlas', 'design')
      expect(state().groups.map((g) => g.groupId)).toEqual(['atlas', 'second'])
      expect(state().target).toEqual({ groupId: 'atlas', channelId: 'design' })
      expect(state().view).toBeNull()
      expect(state().error).toBe(expectedMessage)
      expect(state().error).not.toBe('Could not open this channel. Refresh Groups.')

      const { channelRetrying } = state()
      await vi.advanceTimersByTimeAsync(24 * 3_600_000)
      if (opens !== 'by itself') {
        expect(spy).toHaveBeenCalledTimes(1)
        expect(state().resumeOwed('back')).toBe(opens === 'at a word')
        await vi.advanceTimersByTimeAsync(0)
      }
      if (opens !== 'never') {
        expect(spy).toHaveBeenCalledTimes(2)
        expect(state().view?.channel.channelId).toBe('design')
        expect(state().error).toBeNull()
      } else {
        expect(spy).toHaveBeenCalledTimes(1)
        expect(state().view).toBeNull()
      }
      expect(channelRetrying).toBe(opens === 'by itself')
    } finally {
      state().activate(null)
      vi.useRealTimers()
    }
  }
)

it('does a failed open again when its server allows, not while hidden, keeps the last good view, and dedupes in-flight opens', async () => {
  vi.useFakeTimers()
  const docTarget = new EventTarget()
  let isHidden = false
  const fakeDoc = Object.defineProperty(docTarget, 'hidden', {
    get: () => isHidden,
    configurable: true
  })
  const hadDocument = 'document' in globalThis
  const prevDocument = (globalThis as { document?: unknown }).document
  Object.defineProperty(globalThis, 'document', { value: fakeDoc, configurable: true })
  try {
    const api = atlas()
    state().activate('retry-guards')
    await state().connect('retry-guards', api)
    // First load succeeds so we have a last-good view.
    await state().open('atlas', 'design')
    const goodView = state().view
    expect(goodView?.channel.channelId).toBe('design')

    // Single-flight open: two concurrent opens for the same channel issue only one detail read.
    const held = Promise.withResolvers<Awaited<ReturnType<typeof api['groups.channels.info']>>>()
    const origDetail = api['groups.channels.info']
    const detailSpy = vi.spyOn(api, 'groups.channels.info').mockImplementationOnce(() => held.promise)
    const firstOpen = state().open('atlas', 'design')
    const secondOpen = state().open('atlas', 'design')
    expect(detailSpy).toHaveBeenCalledTimes(1)
    held.reject(Object.assign(new Error('rate_limited'), { code: 'rate_limited', retryAfterMs: 5000 }))
    await Promise.all([firstOpen, secondOpen])

    // The last good view stays on screen. The server said 5 seconds: no word is a reason to ask before that.
    expect(state().view).toEqual(goodView)
    expect(state().channelError).toMatchObject({ message: 'The Group server is busy right now.', retryAfterMs: 5000 })
    const { channelRetrying } = state()
    detailSpy.mockImplementationOnce(origDetail)
    expect(state().resumeOwed('back')).toBe(false)
    await state().reread('told')
    await vi.advanceTimersByTimeAsync(4_999)
    expect(detailSpy).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_300)
    expect(detailSpy).toHaveBeenCalledTimes(2)
    expect([channelRetrying, state().channelRetrying]).toEqual([true, false])
    expect(state().channelError).toBeNull()
    expect(state().view?.channel.channelId).toBe('design')

    // While hidden nothing is asked, at a word or by time; coming back is a word.
    detailSpy.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'busy' }))
    await state().open('atlas', 'design')
    isHidden = true
    fakeDoc.dispatchEvent(new Event('visibilitychange'))
    expect(state().resumeOwed('list')).toBe(false)
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(detailSpy).toHaveBeenCalledTimes(3)

    detailSpy.mockImplementationOnce(origDetail)
    isHidden = false
    fakeDoc.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(detailSpy).toHaveBeenCalledTimes(4)
    expect(state().channelError).toBeNull()
  } finally {
    if (hadDocument) Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true })
    else delete (globalThis as { document?: unknown }).document
    state().activate(null)
    vi.useRealTimers()
  }
})

it.each([
  ['busy', ['answer'], 2],
  ['access_denied', ['answer'], 1],
  // The one that says less comes last.
  ['access_denied', ['list', 'answer'], 2]
] as const)('keeps a word that came while the details were read: after %s and %j they were asked for %i times', async (code, words, times) => {
  vi.useFakeTimers()
  try {
    const api = atlas()
    state().activate('heard')
    await state().connect('heard', api)
    const slow = Promise.withResolvers<never>()
    const spy = vi.spyOn(api, 'groups.info').mockReturnValueOnce(slow.promise)
    void state().open('atlas', 'design')
    for (const word of words) expect(state().resumeOwed(word)).toBe(false)
    slow.reject(Object.assign(new Error(code), { code }))
    await vi.advanceTimersByTimeAsync(0)
    expect(spy).toHaveBeenCalledTimes(times)
    expect(state().view?.channel.channelId).toBe(times === 2 ? 'design' : undefined)
  } finally {
    state().activate(null)
    vi.useRealTimers()
  }
})

it('says that access is lost only when it was refused again after a word, not after a try by itself', async () => {
  vi.useFakeTimers()
  try {
    const api = atlas()
    state().activate('refused-later')
    await state().connect('refused-later', api)
    const fails = (code: string) => Object.assign(new Error(code), { code })
    const info = vi.spyOn(api, 'groups.info').mockRejectedValueOnce(fails('busy')).mockRejectedValue(fails('access_denied'))
    await state().open('atlas', 'design')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(info).toHaveBeenCalledTimes(2)
    const once = state().error
    expect(state().resumeOwed('list')).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(info).toHaveBeenCalledTimes(3)
    expect(once).toContain('Could not confirm access')
    expect(state().error).toContain('does not have access')
  } finally {
    state().activate(null)
    vi.useRealTimers()
  }
})

it.each(['another profile', 'another channel', 'no channel'])('does not go on with a failed read once %s is open', async (what) => {
  vi.useFakeTimers()
  try {
    const api = atlas()
    state().activate('before')
    await state().connect('before', api)
    const info = vi.spyOn(api, 'groups.info').mockRejectedValue(Object.assign(new Error('busy'), { code: 'busy' }))
    await state().open('atlas', 'design')
    info.mockRestore()
    if (what === 'another profile') state().activate('after')
    else if (what === 'no channel') state().leave()
    else await state().open('second')
    const asked = [vi.spyOn(api, 'groups.info'), vi.spyOn(api, 'groups.list'), vi.spyOn(api, 'groups.channels.info')]
    const { target } = state()
    await vi.advanceTimersByTimeAsync(24 * 3_600_000)
    for (const spy of asked) expect(spy).not.toHaveBeenCalled()
    expect(state().target).toBe(target)
    expect(state().channelError).toBeNull()
  } finally {
    state().activate(null)
    vi.useRealTimers()
  }
})

const FAILED = 'Could not refresh Groups. Try again.'
const PARTIAL = 'Some Groups could not be loaded. Try again.'
it.each([
  ['no Group was open', FAILED],
  ['the open Group was left', FAILED],
  ['another Group was opened', FAILED],
  ['no Group was open', PARTIAL],
  ['a Group is open', PARTIAL]
])('reads a list that failed again by itself, with growing pauses, when %s (%s)', async (when, says) => {
  vi.useFakeTimers()
  try {
    const api = atlas()
    state().activate('list-again')
    await state().connect('list-again', api)
    if (when !== 'no Group was open') await state().open('atlas', 'design')
    const whole = api['groups.list']
    let works = false
    const list = vi.spyOn(api, 'groups.list').mockImplementation(async (input) => {
      if (works) return whole(input)
      if (says === FAILED) throw Object.assign(new Error('unavailable'), { code: 'unavailable' })
      return { groups: [api.other], chatUnavailable: true }
    })
    await state().refresh()
    if (when === 'the open Group was left') state().leave()
    if (when === 'another Group was opened') await state().open('second')
    const { target, view } = state()
    expect(state().listError).toBe(says)
    expect(list).toHaveBeenCalledTimes(1)

    // 1, 2, 4, 8, 16, 32 seconds and then every minute, each up to a quarter shorter.
    await vi.advanceTimersByTimeAsync(3_600_000)
    const asked = list.mock.calls.length
    expect(asked).toBeGreaterThan(50)
    expect(asked).toBeLessThan(90)
    expect(state()).toMatchObject({ listError: says, channelError: null })
    // What is open stays as it was: the list says nothing about it.
    expect([state().target, state().view]).toEqual([target, view])

    works = true
    await vi.advanceTimersByTimeAsync(60_000)
    expect(state()).toMatchObject({ listError: null, error: null })
    expect(state().groups.map((g) => g.groupId)).toEqual(['atlas', 'second'])
    expect([state().target, state().view]).toEqual([target, view])
    list.mockClear()
    await vi.advanceTimersByTimeAsync(24 * 3_600_000)
    expect(list).not.toHaveBeenCalled()
  } finally {
    state().activate(null)
    vi.useRealTimers()
  }
})

it.each([
  ['access_denied', 'list'],
  ['unavailable', 'answer']
] as const)('reads a list that failed with %s again at a word, and drops it with its profile', async (code, word) => {
  vi.useFakeTimers()
  try {
    const api = atlas()
    state().activate('list-word')
    await state().connect('list-word', api)
    const list = vi.spyOn(api, 'groups.list').mockRejectedValueOnce(Object.assign(new Error(code), { code }))
    await state().refresh()
    // A refusal does not end with time.
    if (code === 'access_denied') await vi.advanceTimersByTimeAsync(24 * 3_600_000)
    expect(list).toHaveBeenCalledTimes(1)
    expect(state().resumeOwed(word)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(list).toHaveBeenCalledTimes(2)
    expect(state().listError).toBeNull()

    list.mockRejectedValueOnce(Object.assign(new Error(code), { code }))
    await state().refresh()
    state().activate('list-other')
    list.mockClear()
    await vi.advanceTimersByTimeAsync(24 * 3_600_000)
    expect(list).not.toHaveBeenCalled()
  } finally {
    state().activate(null)
    vi.useRealTimers()
  }
})

it('keeps previously listed Groups when a partial refresh reports chatUnavailable or a save fails unexpectedly', async () => {
  const api = atlas()
  state().activate('partial-keep')
  await state().connect('partial-keep', api)
  await state().open('atlas', 'design')

  vi.spyOn(api, 'groups.list').mockResolvedValueOnce({ groups: [api.other], chatUnavailable: true })
  await state().refresh()
  expect(state().groups.map((g) => g.groupId)).toEqual(['atlas', 'second'])
  expect(state().error).toBe('Some Groups could not be loaded. Try again.')

  await state().open('atlas', 'design')
  vi.spyOn(api, 'groups.channels.posting').mockRejectedValueOnce(
    Object.assign(new Error('weird'), { code: 'unsupported' })
  )
  const held = Promise.withResolvers<{ groups: typeof api.group[] }>()
  vi.spyOn(api, 'groups.list').mockImplementationOnce(() => held.promise)
  const saving = state().save(state().view!, { kind: 'posting', adminsOnly: true })
  await Promise.resolve()
  expect(state().groups.map((g) => g.groupId)).toContain('atlas')
  held.resolve({ groups: [api.group, api.other] })
  await saving
})

it('shows and opens a newly created Group immediately via groups.info without blocking on groups.list', async () => {
  const api = atlas()
  state().activate('fast-receipt')
  await state().connect('fast-receipt', api)
  const newGroup = {
    ...api.group,
    groupId: 'created-1',
    name: 'NewGroup',
    revision: '1',
    channels: [{ channelId: 'gen-1', name: 'general', isGeneral: true, unread: 0, unreadReplies: 0 }]
  }
  const origInfo = api['groups.info']
  const origDetail = api['groups.channels.info']
  api['groups.info'] = async (input) => (input.groupId === 'created-1' ? newGroup : origInfo(input))
  api['groups.channels.info'] = async (input) =>
    input.groupId === 'created-1'
      ? {
          groupId: 'created-1',
          channelId: 'gen-1',
          name: 'general',
          isGeneral: true,
          unread: 0,
          revision: '1',
          memberIds: newGroup.members.map((m) => m.memberId),
          botIds: newGroup.bots.map((b) => b.botId),
          canManage: false,
          adminsOnly: false,
          muted: false
        }
      : origDetail(input)

  // Hold groups.list forever so openReceipt must not depend on it.
  const listSpy = vi
    .spyOn(api, 'groups.list')
    .mockImplementation(() => new Promise(() => undefined))
  const bgRefresh = state().refresh()
  const opened = await state().openReceipt('created-1', 'gen-1', () => true)
  expect(opened).toBe(true)
  expect(listSpy).toHaveBeenCalledTimes(1)
  expect(state().groups.map((g) => g.groupId)).toContain('created-1')
  expect(state().view?.group.name).toBe('NewGroup')
  expect(state().target).toEqual({ groupId: 'created-1', channelId: 'gen-1' })
  void bgRefresh
})

it('does not insert an unverified Group when openReceipt fails on groups.channels.info, and keeps refreshing true until it commits', async () => {
  const api = atlas()
  state().activate('receipt-fail')
  await state().connect('receipt-fail', api)
  const newGroup = {
    ...api.group,
    groupId: 'created-2',
    name: 'PendingGroup',
    revision: '1',
    channels: [{ channelId: 'gen-2', name: 'general', isGeneral: true, unread: 0, unreadReplies: 0 }]
  }
  const origInfo = api['groups.info']
  const origDetail = api['groups.channels.info']
  api['groups.info'] = async (input) => (input.groupId === 'created-2' ? newGroup : origInfo(input))
  const heldDetail = Promise.withResolvers<never>()
  api['groups.channels.info'] = async (input) =>
    input.groupId === 'created-2' ? heldDetail.promise : origDetail(input)

  const heldList = Promise.withResolvers<{ groups: typeof api.group[] }>()
  vi.spyOn(api, 'groups.list').mockImplementationOnce(() => heldList.promise)
  const bgRefresh = state().refresh()
  const opening = state().openReceipt('created-2', 'gen-2', () => true)
  await Promise.resolve()
  expect(state().refreshing).toBe(true)
  expect(state().groups.map((g) => g.groupId)).not.toContain('created-2')

  heldDetail.reject(Object.assign(new Error('boom'), { code: 'unavailable' }))
  await expect(opening).rejects.toMatchObject({ code: 'unavailable' })
  expect(state().groups.map((g) => g.groupId)).not.toContain('created-2')
  expect(state().refreshing).toBe(true)

  heldList.resolve({ groups: [api.group, api.other] })
  await bgRefresh
  expect(state().refreshing).toBe(false)
})

it('lists discovered-only hosted Groups, enrolls on open, and surfaces terminal access_denied without retry loop', async () => {
  const discoveredId = 'd'.repeat(32)
  const enrolledId = 'e'.repeat(32)
  const genId = 'f'.repeat(32)
  const memberId = 'b'.repeat(32)
  const discoveredRow = {
    groupId: discoveredId,
    spaceId: '2'.repeat(32),
    name: 'Remote Atlas',
    discovered: true as const,
    owned: false,
    epoch: 1,
    channels: []
  }
  const enrolledSummary = {
    groupId: enrolledId,
    name: 'Remote Atlas',
    revision: '1',
    myMemberId: memberId,
    role: 'member' as const,
    membersCanAddChannels: false,
    membersCanInvite: false,
    channels: [{ channelId: genId, name: 'general', isGeneral: true, unread: 0, unreadReplies: 0 }]
  }
  const api = atlas()
  let enrolled = false
  let denyOpen = false
  api['groups.list'] = async () => ({ groups: [enrolled ? enrolledSummary : (discoveredRow as never)] })
  api['groups.info'] = async (input) => {
    if (input.groupId === discoveredId && denyOpen) throw Object.assign(new Error('denied'), { code: 'access_denied' })
    if (input.groupId === discoveredId) enrolled = true
    return {
      ...enrolledSummary,
      retentionDays: 0,
      members: [{ memberId, name: 'Ana', role: 'member' }],
      bots: []
    }
  }
  api['groups.channels.info'] = async (input) => ({
    groupId: input.groupId,
    channelId: genId,
    name: 'general',
    isGeneral: true,
    unread: 0,
    revision: '1',
    memberIds: [memberId],
    botIds: [],
    canManage: false,
    adminsOnly: false,
    muted: false
  })

  // Terminal denial: no retry loop, actionable message.
  denyOpen = true
  state().activate('disc-deny')
  await state().connect('disc-deny', api)
  expect(state().groups.map((g) => g.groupId)).toEqual([discoveredId])
  await state().open(discoveredId)
  expect(state().view).toBeNull()
  expect(state().channelError?.retryable).toBe(false)
  expect(state().channelError?.message).toContain('Mousse ID')
  expect(state().channelRetrying).toBe(false)

  // Successful enroll-on-open transitions to the enrolled handle and opens #general.
  denyOpen = false
  state().activate('disc-ok')
  await state().connect('disc-ok', api)
  await state().open(discoveredId)
  expect(state().view?.group.groupId).toBe(enrolledId)
  expect(state().view?.channel.channelId).toBe(genId)
  expect(state().channelError).toBeNull()
})

it('keeps a Group it cannot reach in the list with its channels, says why, and opens it once it answers', async () => {
  const api = atlas()
  const list = api['groups.list'],
    info = api['groups.info']
  state().activate('unreachable')
  await state().connect('unreachable', api)
  await state().open('atlas', 'design')
  const row = { groupId: 'atlas', name: 'Atlas', unreachable: 'no_capacity', channels: [] } as never
  api['groups.list'] = async () => ({ groups: [row, ...(await list({})).groups.slice(1)] })
  api['groups.info'] = async (input) => {
    if (input.groupId === 'atlas') throw { code: 'pass_required' }
    return info(input)
  }
  await state().refresh()
  expect(state().listError).toBeNull()
  expect(state().groups.map((g) => [g.groupId, g.unreachable, g.channels.length])).toEqual([
    ['atlas', 'no_capacity', 2],
    ['second', undefined, 1]
  ])
  expect(state()).toMatchObject({ target: { channelId: 'design' }, view: null, channelError: { retryable: true } })
  expect(state().channelError?.message).toContain('not ready')
  await state().open('second')
  expect(state().view?.group.groupId).toBe('second')

  Object.assign(api, { 'groups.list': list, 'groups.info': info })
  await state().open('atlas', 'design')
  expect(state().view?.channel.name).toBe('design')
  expect(state().groups[0].unreachable).toBeUndefined()
})

it('says why a Group cannot be opened when it was never read here, and opens it once it answers', async () => {
  const api = atlas()
  const list = api['groups.list']
  const row = { groupId: 'atlas', name: 'Atlas', unreachable: 'not_plus', channels: [] } as never
  api['groups.list'] = async () => ({ groups: [row, ...(await list({})).groups.slice(1)] })
  state().activate('never-read')
  await state().connect('never-read', api)
  await state().open('atlas')
  expect(state().channelError?.message).toContain('Mousse Plus plan')
  expect(state().target?.groupId).toBe('atlas')
  api['groups.list'] = list
  await state().open('atlas')
  expect(state().view?.channel.isGeneral).toBe(true)
})

it('hides a refused channel before the Group answers, and keeps it hidden when the Group does not', async () => {
  const api = atlas()
  state().activate('p')
  await state().connect('p', api)
  await state().open('atlas', 'design')
  const group = Promise.withResolvers<never>()
  api['groups.info'] = () => group.promise
  api['groups.channels.info'] = async () => {
    throw { code: 'access_denied' }
  }
  const reading = state().reread()
  await vi.waitFor(() => expect(state().view).toBeNull())
  group.reject({ code: 'timeout' })
  await reading
  refusedInPlace()
})

it('is ready for the next edit once the newest read is done, also while an older one hangs', async () => {
  const api = atlas()
  state().activate('p')
  await state().connect('p', api)
  await state().open('atlas', 'design')
  const info = api['groups.info']
  api['groups.info'] = vi.fn(() => new Promise<never>(() => {}))
  const saving = state().save(state().view!, { kind: 'mute', muted: true })
  await vi.waitFor(() => expect(api['groups.info']).toHaveBeenCalled())
  api['groups.info'] = info
  await state().reread()
  await saving
  expect(state()).toMatchObject({ busy: false, view: { channel: { muted: true } } })
})

it('shows the newest details when an older read of a change answers last, and stays busy until then', async () => {
  const api = atlas()
  state().activate('p')
  await state().connect('p', api)
  await state().open('atlas', 'design')
  const shown = state().view!
  const info = api['groups.info']
  const older = Promise.withResolvers<void>()
  const newer = Promise.withResolvers<void>()
  api['groups.info'] = async (input) => {
    const before = await info(input)
    await older.promise
    return before
  }
  const saving = state().save(shown, { kind: 'rename', name: 'Atlas 2' })
  await vi.waitFor(() => expect(api.group.name).toBe('Atlas 2'))
  // What is shown stays, still with the details from before.
  await new Promise((resolve) => setTimeout(resolve))
  expect(state()).toMatchObject({ view: shown, busy: true })
  api['groups.info'] = async (input) => (await newer.promise, info(input))
  await api['groups.rename']({ groupId: 'atlas', opId: 'elsewhere', expectedRevision: api.group.revision, name: 'Atlas 3' })
  const again = state().reread()
  older.resolve()
  await new Promise((resolve) => setTimeout(resolve))
  // Another edit now would be made from outdated details.
  expect(state()).toMatchObject({ view: shown, busy: true })
  newer.resolve()
  await Promise.all([saving, again])
  expect(state().view!.group.name).toBe('Atlas 3')
  expect(state().busy).toBe(false)
})
