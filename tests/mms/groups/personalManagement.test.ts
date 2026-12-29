import { expect, it, vi } from 'vitest'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { DomainRpcError } from '../../../src/mms/protocol/domainRegistry'
import { groupPermissionSource } from '../../../src/mms/groups/runtime/source'
import type { BotRights } from '../../../src/shared/groupPermissions'
import { personalManagement, personalMethods, type PersonalManagementPort, type PersonalRenewal } from '../../../src/mms/groups/runtime/personalManagement'

const groupId = 'a'.repeat(32)
const memberId = 'b'.repeat(32)
const botId = 'c'.repeat(32)
const target = { groupId, botId }
const binding = { groupId, memberId, profileId: 'p', stay: 'current' }
const owner = { ...binding, botId, current: true, kind: 'personal', ownerStay: binding.stay } as const
const group = { ...binding, botId, current: true, kind: 'group' } as const
const add = { snapshotId: 'a'.repeat(64), groupId, channelId: 'd'.repeat(32), opId: 'add', mousseBotId: 'mine', about: '', skills: [], abilities: [] }

function integration() {
  const service = new GroupService('p', 'home', vi.fn())
  const watch = new AbortController()
  const session = {
    rights: true, roles: false, ownerTools: false, privateEnabled: true,
    methods: ['groups.rights.read', 'groups.rights.save'] as ('groups.rights.read' | 'groups.rights.save' |
      'groups.rights.agree' | 'groups.receipts.list')[],
    personal: [...personalMethods], still: () => !watch.signal.aborted, call: vi.fn()
  }
  vi.spyOn(service, 'permissionSession').mockResolvedValue(session)
  vi.spyOn(service, 'privateSession').mockImplementation(async (_, signal) => ({
    lifetime: signal ? AbortSignal.any([signal, watch.signal]) : watch.signal, call: vi.fn()
  }))
  vi.spyOn(service, 'requestSession').mockResolvedValue(undefined)
  const source = groupPermissionSource(async () => service)
  return { service, session, watch, resolve: () => source.resolve('p', groupId) }
}

it('offers records per Group and requires an owner reader to decide agreements', async () => {
  const { service, session, resolve, watch } = integration()
  expect((await resolve())['groups.receipts.list']).toBeUndefined()
  session.methods.push('groups.rights.agree', 'groups.receipts.list')
  const before = await resolve()
  expect(before['groups.rights.agree']).toBeUndefined()
  session.call.mockResolvedValueOnce({ receipts: [] })
  expect(await before['groups.receipts.list']!(target)).toEqual({ receipts: [] })
  await service.bindPersonalOwner(fixture().port)
  expect((await resolve())['groups.rights.agree']).toBeTypeOf('function')
  watch.abort()
  expect((await resolve())['groups.receipts.list']).toBeUndefined()
})

it('binds bot admission to both Group offers and editing the admitted bot', async () => {
  const { service, session, resolve } = integration()
  const { port } = fixture()
  expect((await resolve())['groups.personal.add']).toBeUndefined()
  await service.bindPersonalOwner(port)
  expect((await resolve())['groups.personal.add']).toBeTypeOf('function')
  session.personal = ['groups.personal.list']
  expect((await resolve())['groups.personal.add']).toBeUndefined()
  session.personal = [...personalMethods]
  session.methods = ['groups.rights.read']
  const handlers = await resolve()
  expect(handlers['groups.personal.add']).toBeUndefined()
  expect(handlers['groups.rights.save']).toBeUndefined()
  await expect(handlers['groups.rights.read']!(target)).resolves.toMatchObject({ personal: true })
  await service.close()
})

it('invalidates captured handlers on owner replacement and watch loss', async () => {
  const { service, watch, resolve } = integration()
  const first = fixture()
  const second = fixture()
  const close = await service.bindPersonalOwner(first.port)
  const old = await resolve()
  await service.bindPersonalOwner(second.port)
  close?.()
  await expect(old['groups.personal.add']!(add)).rejects.toMatchObject({ code: 'cannot_check' })
  const live = await resolve()
  await expect(live['groups.personal.list']!({ groupId })).resolves.toHaveProperty('bots')
  watch.abort()
  await expect(live['groups.personal.add']!(add)).rejects.toMatchObject({ code: 'cannot_check' })
  expect(service.personalOwner(groupId)).toBeUndefined()
  expect([...first.writes, ...second.writes]).toEqual([])
  await service.close()
})

function fixture() {
  const lifetime = new AbortController()
  const catalogue = {
    current: true, rolesVersion: 1, groupId, owner: binding.stay, groupOwner: binding.stay,
    members: [{ memberId, stay: binding.stay }], roles: [], joined: [], calendars: [], enabled: [],
    skills: [{ id: 's', name: 'Help', text: 'private skill' }]
  }
  const rights: BotRights = {
    ...target, groupOwner: memberId, personal: true, set: true, canEdit: true,
    about: '', version: 1, agreements: [], skills: [], abilities: []
  }
  const writes: string[] = []
  const port: PersonalManagementPort = {
    ...binding, lifetime: lifetime.signal, methods: [...personalMethods, 'groups.rights.read', 'groups.rights.save'],
    chat: { list: () => ({ bots: [{ id: 'mine', name: 'Scout', description: 'hidden', look: { colour: 'teal', accessory: 'glasses' } }] }) },
    stream: {
      list: async () => catalogue,
      async admit(key, build) {
        build(catalogue)
        writes.push(key.opId)
        return { botId }
      }
    },
    classify: async () => owner,
    read: async () => ({ ...binding, current: true, rolesVersion: 1, botOwnerId: memberId, calendars: [], rights }),
    async save(edit) {
      writes.push(edit.opId)
      rights.abilities[0].scope = []
      return { version: ++rights.version }
    }
  }
  let ordinary = 0
  const handlers = personalManagement('p', groupId, port, {
    'groups.rights.read': async () => { ordinary++; return { ...rights, personal: false } },
    'groups.rights.save': async () => { ordinary++; return { ...rights, personal: false } }
  })
  return { port, lifetime, rights, catalogue, writes, handlers, ordinary: () => ordinary,
    read: () => handlers['groups.rights.read']!(target) }
}

it('routes only a positively classified Group bot to ordinary rights and recovers after a missing proof', async () => {
  const f = fixture()
  for (const proof of [undefined, { ...owner, profileId: 'other' }, { ...owner, groupId: botId },
    { ...owner, memberId: botId }, { ...owner, botId: groupId }, { ...owner, stay: 'past' }, { ...owner, ownerStay: 'past' }]) {
    f.port.classify = async () => proof
    await expect(f.read()).rejects.toMatchObject({ name: 'DomainRpcError' })
  }
  expect(f.ordinary()).toBe(0)
  f.port.classify = async () => group
  await expect(f.read()).resolves.toMatchObject({ personal: false })
  f.port.classify = async () => owner
  await expect(f.read()).resolves.toMatchObject({ personal: true })
  expect(f.ordinary()).toBe(1)
})

it('lets a Group bot\'s own save finish after it ended the session it was sent under, and no other', async () => {
  const change = { ...target, expectedVersion: 1, rolesVersion: 1, opId: 'give', about: '', skills: [],
    abilities: [{ abilityId: 'answer', version: 1, to: [{ kind: 'everyone' as const }] }] }
  const saving = (answer: (f: ReturnType<typeof fixture>, caller?: AbortSignal) => Partial<BotRights>) => {
    const f = fixture()
    f.port.classify = async () => group
    const sent: unknown[] = []
    const handlers = personalManagement('p', groupId, f.port, {
      'groups.rights.save': async (input, caller) => {
        sent.push(input)
        return { ...f.rights, personal: false, version: 2, ...answer(f, caller) }
      }
    })
    return { f, sent, save: (caller?: AbortSignal) => handlers['groups.rights.save']!(change, caller) }
  }
  // Its own event comes before its answer. The Group's handler went on under a new session.
  const own = saving(f => (f.lifetime.abort(), {}))
  await expect(own.save()).resolves.toMatchObject({ personal: false, version: 2 })
  expect(own.sent).toEqual([change])
  // What the handler refuses is told as it is.
  const stale = saving(() => { throw new DomainRpcError('stale_revision', 'changed') })
  await expect(stale.save()).rejects.toMatchObject({ code: 'stale_revision' })
  for (const wrong of [{ personal: true }, { botId: groupId }, { groupId: botId }])
    await expect(saving(() => wrong).save()).rejects.toMatchObject({ code: 'cannot_check' })
  const left = new AbortController()
  await expect(saving(() => (left.abort(), {})).save(left.signal)).rejects.toMatchObject({ code: 'cannot_check' })
  // A session that ended before the bot was classified sends nothing.
  const ended = saving(() => ({}))
  ended.f.port.classify = async () => (ended.f.lifetime.abort(), group)
  await expect(ended.save()).rejects.toMatchObject({ code: 'cannot_check' })
  expect(ended.sent).toEqual([])
  expect(ended.f.writes).toEqual([])
  const changed = saving(() => ({}))
  let first = true
  changed.f.port.classify = async () => first ? (first = false, owner) : group
  await expect(changed.save()).rejects.toMatchObject({ code: 'cannot_check' })
  expect(changed.sent).toEqual([])
  expect(changed.f.writes).toEqual([])
  await expect(changed.save()).resolves.toMatchObject({ personal: false })
  expect(changed.sent).toEqual([change])
})

it('withholds an owner response and blocks a save when the same member rejoins', async () => {
  for (const saving of [false, true]) {
    const f = fixture()
    const read = f.port.read
    f.port.read = async (...args) => {
      f.port.classify = async () => ({ ...owner, stay: 'rejoined' })
      return read(...args)
    }
    const result = saving ? f.handlers['groups.rights.save']!({
      ...target, opId: 'edit', rolesVersion: 1, expectedVersion: 1, about: '', abilities: [], skills: []
    }) : f.read()
    await expect(result).rejects.toMatchObject({ code: 'cannot_check' })
    expect(f.writes).toEqual([])
    expect(f.ordinary()).toBe(0)
  }
})

it('allows the owner to remove a saved calendar with discovery offline', async () => {
  const f = fixture()
  const id = 'd'.repeat(64)
  f.rights.abilities.push({ abilityId: 'free_busy', kind: 'read', version: 1, name: 'Busy', about: '',
    to: [], scope: [{ id, name: 'Work', on: true }] })
  await expect(f.read()).resolves.toMatchObject({ abilities: [{ scope: [{ id, on: true }] }] })
  await expect(f.handlers['groups.rights.save']!({
    ...target, opId: 'remove', rolesVersion: 1, expectedVersion: 1, about: '', skills: [],
    abilities: [{ abilityId: 'free_busy', version: 1, to: [], scope: [] }]
  })).resolves.toMatchObject({ version: 2, abilities: [{ scope: [] }] })
  expect(f.writes).toEqual(['remove'])
  expect(f.ordinary()).toBe(0)
})

it('lists only public choices and checks the owner stay again inside admission', async () => {
  const f = fixture()
  const list = await f.handlers['groups.personal.list']!({ groupId })
  expect(list.template.skills).toEqual([{ id: 's', name: 'Help', on: false }])
  expect(list.bots[0]).toMatchObject({ mousseBotId: 'mine', name: 'Scout', about: '' })
  expect(list.bots[0]).not.toHaveProperty('description')
  const request = { ...add, snapshotId: list.snapshotId }
  f.catalogue.owner = 'previous'
  await expect(f.handlers['groups.personal.add']!(request)).rejects.toMatchObject({ code: 'cannot_check' })
  expect(f.writes).toEqual([])
  f.catalogue.owner = binding.stay
  await expect(f.handlers['groups.personal.add']!(request)).resolves.toEqual({ botId })
  expect(f.writes).toEqual(['add'])
})

it('never falls back after a method is revoked or a profile closes during classification', async () => {
  const f = fixture()
  f.port.methods = []
  await expect(f.read()).rejects.toMatchObject({ code: 'not_available' })
  f.port.classify = async () => { f.lifetime.abort(); return group }
  await expect(f.read()).rejects.toMatchObject({ code: 'cannot_check' })
  expect(f.ordinary()).toBe(0)
})

function savingAcrossEvent() {
  const first = fixture()
  const fresh = fixture()
  const caller = new AbortController()
  const watch = {}
  const ownerKey = 'native-profile-and-login'
  const next = { watch, ownerKey, port: fresh.port, still: () => !fresh.lifetime.signal.aborted }
  const renewal: PersonalRenewal = {
    watch, ownerKey, still: () => !first.lifetime.signal.aborted, renew: async () => next
  }
  first.port.save = async edit => {
    first.writes.push(edit.opId)
    first.lifetime.abort()
    fresh.rights.about = edit.about
    return { version: ++fresh.rights.version }
  }
  const save = personalManagement('p', groupId, first.port, {}, renewal)['groups.rights.save']!
  const write = () => save({
    ...target, opId: 'change', rolesVersion: 1, expectedVersion: 1, about: 'Updated', skills: [], abilities: []
  }, caller.signal)
  return { first, fresh, caller, renewal, next, write }
}

it('confirms the exact edit on a fresh owner reader after the write invalidates its own epoch', async () => {
  const { first, fresh, write } = savingAcrossEvent()
  await expect(write()).resolves.toMatchObject({ version: 2, about: 'Updated', personal: true })
  expect(first.writes).toEqual(['change'])
  expect(fresh.writes).toEqual([])
})

it('reacquires only the reader if the revision event overtakes the first readback', async () => {
  const { first, fresh, next, renewal, write } = savingAcrossEvent()
  const transient = fixture()
  transient.port.read = async () => {
    transient.lifetime.abort()
    throw Error('reader expired')
  }
  let attempts = 0
  renewal.renew = async () => ++attempts === 1
    ? { ...next, port: transient.port, still: () => !transient.lifetime.signal.aborted }
    : next
  await expect(write()).resolves.toMatchObject({ about: 'Updated' })
  expect([...first.writes, ...transient.writes, ...fresh.writes]).toEqual(['change'])
})

it.each(['watch', 'login', 'stay', 'profile', 'methods', 'classification', 'roles', 'receipt', 'caller'])(
  'keeps the edit unconfirmed when the renewed %s changes',
  async reason => {
    const { first, fresh, next, caller, write } = savingAcrossEvent()
    const read = fresh.port.read
    switch (reason) {
      case 'watch': next.watch = {}; break
      case 'login': next.ownerKey = 'different-login'; break
      case 'stay': fresh.port.stay = 'joined-again'; break
      case 'profile': fresh.port.profileId = 'other'; break
      case 'methods': fresh.port.methods = ['groups.rights.read']; break
      case 'classification': fresh.port.classify = async () => group; break
      case 'roles': fresh.port.read = async (...args) => ({ ...await read(...args), rolesVersion: 2 }); break
      case 'receipt': fresh.port.read = async (...args) => ({
        ...await read(...args), rights: { ...fresh.rights, version: 3 }
      }); break
      case 'caller': fresh.port.read = async (...args) => {
        caller.abort()
        return read(...args)
      }
    }
    await expect(write()).rejects.toMatchObject({ code: 'cannot_check' })
    expect(first.writes).toEqual(['change'])
    expect(fresh.writes).toEqual([])
  }
)

function addingAcrossEvent() {
  const first = fixture()
  const fresh = fixture()
  const caller = new AbortController()
  const watch = {}
  const ownerKey = 'native-profile-and-login'
  const next = { watch, ownerKey, port: fresh.port, still: () => !fresh.lifetime.signal.aborted }
  const renewal: PersonalRenewal = { watch, ownerKey, still: () => !first.lifetime.signal.aborted, renew: async () => next }
  const chat = { list: () => ({ bots: [{ id: 'mine', name: 'Scout', look: { colour: 'teal' as const, accessory: 'glasses' as const } }] }) }
  first.port.chat = fresh.port.chat = chat
  // The journal both sessions read: the operation, with what was chosen.
  const journal = new Map<string, string>()
  first.port.stream.admit = async (key, build) => {
    build(first.catalogue)
    first.writes.push(key.opId)
    journal.set(key.opId, key.digest)
    first.lifetime.abort()
    throw new DomainRpcError('cannot_check', 'the session ended')
  }
  fresh.port.stream.admit = async (key, build) => {
    if (journal.get(key.opId) === key.digest) return { botId, placed: true }
    build(fresh.catalogue)
    fresh.writes.push(key.opId)
    return { botId }
  }
  const handlers = personalManagement('p', groupId, first.port, {}, renewal)
  const write = async () => {
    const { snapshotId } = await handlers['groups.personal.list']!({ groupId })
    return handlers['groups.personal.add']!({ ...add, snapshotId }, caller.signal)
  }
  return { first, fresh, caller, renewal, next, journal, write }
}

it('confirms an added bot that ended its own session, and adds it once', async () => {
  const { first, fresh, write } = addingAcrossEvent()
  await expect(write()).resolves.toEqual({ botId, placed: true })
  expect(first.writes).toEqual(['add'])
  expect(fresh.writes).toEqual([])
})

it('looks an added bot up again when one more event ends that session too', async () => {
  const { first, fresh, next, renewal, write } = addingAcrossEvent()
  const transient = fixture()
  transient.port.stream.admit = async () => {
    transient.lifetime.abort()
    throw Error('reader expired')
  }
  let attempts = 0
  renewal.renew = async () => ++attempts === 1 ? { ...next, port: transient.port, still: () => !transient.lifetime.signal.aborted } : next
  await expect(write()).resolves.toMatchObject({ botId })
  expect([...first.writes, ...transient.writes, ...fresh.writes]).toEqual(['add'])
})

it('retries confirmation when the renewed reader lifetime aborts while the watch session stays live', async () => {
  const { first, fresh, next, renewal, write } = addingAcrossEvent()
  const transient = fixture()
  transient.port.stream.admit = async () => {
    transient.lifetime.abort()
    throw new DomainRpcError('cannot_check', 'reader invalidated')
  }
  let attempts = 0
  renewal.renew = async () => ++attempts === 1 ? { ...next, port: transient.port, still: () => true } : next
  await expect(write()).resolves.toEqual({ botId, placed: true })
  expect(attempts).toBe(2)
  expect([...first.writes, ...transient.writes, ...fresh.writes]).toEqual(['add'])
})

it('retries confirmation when the renewed reader lifetime is already aborted before lookup', async () => {
  const { first, fresh, next, renewal, write } = addingAcrossEvent()
  const transient = fixture()
  transient.lifetime.abort()
  let attempts = 0
  renewal.renew = async () => ++attempts === 1 ? { ...next, port: transient.port, still: () => true } : next
  await expect(write()).resolves.toEqual({ botId, placed: true })
  expect(attempts).toBe(2)
  expect([...first.writes, ...transient.writes, ...fresh.writes]).toEqual(['add'])
})

it.each(['access_denied', 'id_conflict'] as const)(
  'stops confirmation on %s even if the renewed reader lifetime aborts too',
  async code => {
    const { first, fresh, next, renewal, write } = addingAcrossEvent()
    const transient = fixture()
    transient.port.stream.admit = async () => {
      transient.lifetime.abort()
      throw new DomainRpcError(code, 'refused')
    }
    const renew = vi.spyOn(renewal, 'renew').mockResolvedValueOnce({ ...next, port: transient.port, still: () => true })
    await expect(write()).rejects.toMatchObject({ code })
    expect(renew).toHaveBeenCalledTimes(1)
    expect([...first.writes, ...transient.writes, ...fresh.writes]).toEqual(['add'])
  }
)

it('reacquires a reader interrupted during the feature check without repeating the admission', async () => {
  const { first, fresh, renewal, write } = addingAcrossEvent()
  const renew = vi.spyOn(renewal, 'renew').mockRejectedValueOnce(new DomainRpcError('unavailable', 'revision changed'))
  await expect(write()).resolves.toEqual({ botId, placed: true })
  expect(renew).toHaveBeenCalledTimes(2)
  expect([...first.writes, ...fresh.writes]).toEqual(['add'])
})

it('reacquires a reader interrupted with withdrawn during confirmation without repeating the admission', async () => {
  const { first, fresh, renewal, write } = addingAcrossEvent()
  const renew = vi.spyOn(renewal, 'renew').mockRejectedValueOnce(new DomainRpcError('withdrawn', 'permission epoch changed'))
  await expect(write()).resolves.toEqual({ botId, placed: true })
  expect(renew).toHaveBeenCalledTimes(2)
  expect([...first.writes, ...fresh.writes]).toEqual(['add'])
})

it.each([['unavailable', 4, 'cannot_check'], ['withdrawn', 4, 'cannot_check'], ['access_denied', 1, 'access_denied']] as const)(
  'bounds confirmation after %s while acquiring the reader',
  async (code, attempts, expected) => {
    const { first, fresh, renewal, write } = addingAcrossEvent()
    const renew = vi.spyOn(renewal, 'renew').mockRejectedValue(new DomainRpcError(code, 'no reader'))
    await expect(write()).rejects.toMatchObject({ code: expected })
    expect(renew).toHaveBeenCalledTimes(attempts)
    expect([...first.writes, ...fresh.writes]).toEqual(['add'])
  }
)

it.each(['journal', 'choices', 'watch', 'login', 'stay', 'methods', 'classification', 'caller', 'nothing'])(
  'leaves an added bot unconfirmed, and never adds it again, when the next session has another %s',
  async reason => {
    const { first, fresh, next, caller, renewal, journal, write } = addingAcrossEvent()
    const renew = renewal.renew
    switch (reason) {
      // The client does not know the operation as done, or knows it with other choices.
      case 'journal': renewal.renew = async signal => { journal.clear(); return renew(signal) }; break
      case 'choices': renewal.renew = async signal => { journal.set('add', 'f'.repeat(64)); return renew(signal) }; break
      case 'watch': next.watch = {}; break
      case 'login': next.ownerKey = 'different-login'; break
      case 'stay': fresh.port.stay = 'joined-again'; break
      case 'methods': fresh.port.methods = ['groups.rights.read']; break
      case 'classification': fresh.port.classify = async () => group; break
      case 'caller': renewal.renew = async signal => { caller.abort(); return renew(signal) }; break
      case 'nothing': renewal.renew = async () => undefined
    }
    await expect(write()).rejects.toMatchObject({ code: 'cannot_check' })
    expect(first.writes).toEqual(['add'])
    expect(fresh.writes).toEqual([])
  }
)

it('does not ask again about a bot that was refused while the session lasted', async () => {
  const { first, renewal, write } = addingAcrossEvent()
  first.port.stream.admit = async () => { throw new DomainRpcError('stale_revision', 'changed') }
  const renew = vi.spyOn(renewal, 'renew')
  await expect(write()).rejects.toMatchObject({ code: 'stale_revision' })
  expect(renew).not.toHaveBeenCalled()
})

it('never renews a write that lost its receipt, even if the visible settings match', async () => {
  const { first, fresh, renewal, write } = savingAcrossEvent()
  const commit = first.port.save
  first.port.save = async (...args) => {
    await commit(...args)
    throw Error('lost receipt')
  }
  const renew = vi.spyOn(renewal, 'renew')
  await expect(write()).rejects.toMatchObject({ code: 'cannot_check' })
  expect(renew).not.toHaveBeenCalled()
  expect([...first.writes, ...fresh.writes]).toEqual(['change'])
})

// Reproduces the live-check sequence through groupPermissionSource: an add with privateAnswers
// commits and ends its session, then placement and private-readers events interrupt renewal.
function sourceAddingAcrossEvents() {
  const service = new GroupService('p', 'home', vi.fn())
  const watch = {}
  const ownerKey = 'same-login'
  const journal = new Map<string, string>()
  const admitted = vi.fn(async (_id: string) => {})
  const first = fixture()
  const fresh = fixture()
  const firstCatalogue = { ...first.catalogue, enabled: ['private_answers'] as const }
  const freshCatalogue = { ...fresh.catalogue, enabled: ['private_answers'] as const }
  first.port.stream.list = async () => firstCatalogue
  fresh.port.stream.list = async () => freshCatalogue
  let firstStill = true
  first.port.stream.admit = async (key, build) => {
    build(firstCatalogue)
    first.writes.push(key.opId)
    journal.set(key.opId, key.digest)
    firstStill = false
    first.lifetime.abort()
    throw new DomainRpcError('cannot_check', 'admission ended session')
  }
  fresh.port.stream.admit = async (key, build) => {
    if (journal.get(key.opId) === key.digest) {
      await admitted(botId)
      return { botId, placed: true }
    }
    build(freshCatalogue)
    fresh.writes.push(key.opId)
    return { botId }
  }
  const makeSession = (still: () => boolean, opts: { watch?: object; rights?: boolean; privateVerified?: boolean } = {}) => ({
    rights: opts.rights ?? true,
    roles: false,
    ownerTools: false,
    privateEnabled: opts.privateVerified ?? true,
    privateVerified: 'privateVerified' in opts ? opts.privateVerified : true,
    draftWorker: false,
    calendarWorker: false,
    methods: ['groups.rights.read', 'groups.rights.save'] as ('groups.rights.read' | 'groups.rights.save' |
      'groups.rights.agree' | 'groups.receipts.list')[],
    personal: [...personalMethods],
    personalOps: [...personalMethods, 'groups.owner.session', 'groups.personal.status', 'groups.rights.read', 'groups.rights.save'] as (
      'groups.owner.session' | 'groups.personal.list' | 'groups.personal.add' | 'groups.personal.status' |
      'groups.rights.read' | 'groups.rights.save'
    )[],
    watch: opts.watch ?? watch,
    still,
    call: vi.fn()
  })
  const makeOwner = (port: PersonalManagementPort) => ({
    port, ownerKey, epoch: 'e'.repeat(64), owner: 'o'.repeat(64), nativeProfile: 'n'.repeat(32),
    verify: vi.fn(async () => {}), phone: vi.fn(), runner: vi.fn()
  }) as unknown as NonNullable<Awaited<ReturnType<GroupService['liveOwner']>>>
  const permissionSession = vi.spyOn(service, 'permissionSession')
  const privateSession = vi.spyOn(service, 'privateSession')
  const liveOwner = vi.spyOn(service, 'liveOwner')
  const watchReady = vi.spyOn(service, 'watchReady').mockResolvedValue(true)
  vi.spyOn(service, 'requestSession').mockResolvedValue(undefined)
  const source = groupPermissionSource(async () => service)
  const runAdd = async (caller?: AbortSignal) => {
    const handlers = await source.resolve('p', groupId)
    const { snapshotId } = await handlers['groups.personal.list']!({ groupId })
    return handlers['groups.personal.add']!({
      ...add, snapshotId, privateAnswers: [{ kind: 'person', memberId }]
    }, caller)
  }
  return {
    service, watch, first, fresh, admitted, makeSession, makeOwner,
    permissionSession, privateSession, liveOwner, watchReady, runAdd,
    firstSession: () => makeSession(() => firstStill)
  }
}

it('recovers a committed personal add with private notes across withdrawn and mid-renewal events', async () => {
  const f = sourceAddingAcrossEvents()
  let staleStill = true
  f.permissionSession
    .mockResolvedValueOnce(f.firstSession())
    .mockRejectedValueOnce(new DomainRpcError('withdrawn', 'placement event'))
    .mockResolvedValueOnce(f.makeSession(() => staleStill))
    .mockResolvedValueOnce(f.makeSession(() => true))
  // Only the initial resolve() acquires privateSession; renew must not share or re-fetch it.
  f.privateSession
    .mockResolvedValueOnce({ lifetime: f.first.lifetime.signal, call: vi.fn() })
    .mockRejectedValue(new DomainRpcError('cannot_check', 'concurrent private.list invalidated reader'))
  f.liveOwner
    .mockResolvedValueOnce(f.makeOwner(f.first.port))
    .mockImplementationOnce(async () => {
      staleStill = false
      throw new DomainRpcError('cannot_check', 'private readers changed')
    })
    .mockResolvedValueOnce(f.makeOwner(f.fresh.port))
  await expect(f.runAdd()).resolves.toEqual({ botId, placed: true })
  expect(f.permissionSession).toHaveBeenCalledTimes(4)
  expect(f.privateSession).toHaveBeenCalledTimes(1)
  expect(f.first.writes).toEqual(['add'])
  expect(f.fresh.writes).toEqual([])
  expect(f.admitted).toHaveBeenCalledTimes(1)
  await f.service.close()
})

it('retries a same-watch session that ended right after permissionSession returned', async () => {
  const f = sourceAddingAcrossEvents()
  f.permissionSession
    .mockResolvedValueOnce(f.firstSession())
    .mockResolvedValueOnce(f.makeSession(() => false))
    .mockResolvedValueOnce(f.makeSession(() => true))
  f.privateSession
    .mockResolvedValueOnce({ lifetime: f.first.lifetime.signal, call: vi.fn() })
    .mockResolvedValueOnce({ lifetime: f.fresh.lifetime.signal, call: vi.fn() })
  f.liveOwner
    .mockResolvedValueOnce(f.makeOwner(f.first.port))
    .mockResolvedValueOnce(f.makeOwner(f.fresh.port))
  await expect(f.runAdd()).resolves.toEqual({ botId, placed: true })
  expect(f.permissionSession).toHaveBeenCalledTimes(3)
  expect(f.first.writes).toEqual(['add'])
  expect(f.fresh.writes).toEqual([])
  expect(f.admitted).toHaveBeenCalledTimes(1)
  await f.service.close()
})

it.each(['watch-replaced', 'rights-revoked', 'live-owner-error'] as const)(
  'stops confirmation immediately on %s through groupPermissionSource',
  async reason => {
    const f = sourceAddingAcrossEvents()
    f.privateSession
      .mockResolvedValueOnce({ lifetime: f.first.lifetime.signal, call: vi.fn() })
      .mockResolvedValueOnce({ lifetime: f.fresh.lifetime.signal, call: vi.fn() })
    if (reason === 'watch-replaced') {
      f.permissionSession
        .mockResolvedValueOnce(f.firstSession())
        .mockResolvedValueOnce(f.makeSession(() => true, { watch: {} }))
      f.liveOwner.mockResolvedValueOnce(f.makeOwner(f.first.port))
    } else if (reason === 'rights-revoked') {
      f.permissionSession
        .mockResolvedValueOnce(f.firstSession())
        .mockResolvedValueOnce(f.makeSession(() => true, { rights: false }))
      f.liveOwner.mockResolvedValueOnce(f.makeOwner(f.first.port))
    } else {
      f.permissionSession
        .mockResolvedValueOnce(f.firstSession())
        .mockResolvedValueOnce(f.makeSession(() => true))
      f.liveOwner
        .mockResolvedValueOnce(f.makeOwner(f.first.port))
        .mockRejectedValueOnce(new DomainRpcError('cannot_check', 'owner session failed'))
    }
    await expect(f.runAdd()).rejects.toMatchObject({ code: 'cannot_check' })
    expect(f.permissionSession).toHaveBeenCalledTimes(2)
    expect(f.first.writes).toEqual(['add'])
    expect(f.fresh.writes).toEqual([])
    expect(f.admitted).not.toHaveBeenCalled()
    await f.service.close()
  }
)

it.each([undefined, false] as const)(
  'stops confirmAdd and confirmSave renewal when privateVerified is %s without calling liveOwner or admitted',
  async privateVerified => {
    // confirmAdd
    const addFlow = sourceAddingAcrossEvents()
    addFlow.privateSession
      .mockResolvedValueOnce({ lifetime: addFlow.first.lifetime.signal, call: vi.fn() })
    addFlow.permissionSession
      .mockResolvedValueOnce(addFlow.firstSession())
      .mockResolvedValueOnce(addFlow.makeSession(() => true, { privateVerified }))
    addFlow.liveOwner.mockResolvedValueOnce(addFlow.makeOwner(addFlow.first.port))
    await expect(addFlow.runAdd()).rejects.toMatchObject({ code: 'cannot_check' })
    expect(addFlow.permissionSession).toHaveBeenCalledTimes(2)
    expect(addFlow.liveOwner).toHaveBeenCalledTimes(1)
    expect(addFlow.first.writes).toEqual(['add'])
    expect(addFlow.fresh.writes).toEqual([])
    expect(addFlow.admitted).not.toHaveBeenCalled()
    await addFlow.service.close()

    // confirmSave shares the same source.ts renewal gate.
    const saveFlow = sourceAddingAcrossEvents()
    saveFlow.first.rights.abilities.push({
      abilityId: 'answer', kind: 'answer', version: 1,
      name: 'Answer questions', about: 'Reply using the text and skills chosen here.', to: []
    })
    let s0Still = true
    saveFlow.first.port.save = async edit => {
      saveFlow.first.writes.push(edit.opId)
      s0Still = false
      saveFlow.first.lifetime.abort()
      return { version: ++saveFlow.first.rights.version }
    }
    saveFlow.privateSession
      .mockResolvedValueOnce({ lifetime: saveFlow.first.lifetime.signal, call: vi.fn() })
    saveFlow.permissionSession
      .mockResolvedValueOnce(saveFlow.makeSession(() => s0Still))
      .mockResolvedValueOnce(saveFlow.makeSession(() => true, { privateVerified }))
    saveFlow.liveOwner.mockResolvedValueOnce(saveFlow.makeOwner(saveFlow.first.port))
    const source = groupPermissionSource(async () => saveFlow.service)
    const handlers = await source.resolve('p', groupId)
    await expect(handlers['groups.rights.save']!({
      ...target, expectedVersion: 1, rolesVersion: 1, opId: 'save-private-check', about: '', skills: [],
      abilities: [{ abilityId: 'answer', version: 1, to: [{ kind: 'everyone' }] }]
    })).rejects.toMatchObject({ code: 'cannot_check' })
    expect(saveFlow.permissionSession).toHaveBeenCalledTimes(2)
    expect(saveFlow.liveOwner).toHaveBeenCalledTimes(1)
    expect(saveFlow.first.writes).toEqual(['save-private-check'])
    expect(saveFlow.admitted).not.toHaveBeenCalled()
    await saveFlow.service.close()
  }
)

it.each(['rights-revoked', 'other-owner'] as const)(
  'stops on %s even when that session already ended, and never confirms on a later valid one',
  async reason => {
    const f = sourceAddingAcrossEvents()
    let secondStill = reason !== 'rights-revoked'
    f.privateSession
      .mockResolvedValueOnce({ lifetime: f.first.lifetime.signal, call: vi.fn() })
      .mockRejectedValue(new DomainRpcError('cannot_check', 'must not re-fetch privateSession'))
    f.permissionSession
      .mockResolvedValueOnce(f.firstSession())
      // The revocation and the end of the session come in the same answer.
      .mockResolvedValueOnce(f.makeSession(() => secondStill, { rights: reason !== 'rights-revoked' }))
      .mockResolvedValue(f.makeSession(() => true))
    f.liveOwner
      .mockResolvedValueOnce(f.makeOwner(f.first.port))
      .mockImplementationOnce(async () => {
        secondStill = false
        return { ...f.makeOwner(f.fresh.port), ownerKey: 'another-login' } as never
      })
      .mockResolvedValue(f.makeOwner(f.fresh.port))
    await expect(f.runAdd()).rejects.toMatchObject({ code: 'cannot_check' })
    expect(f.permissionSession).toHaveBeenCalledTimes(2)
    expect(f.privateSession).toHaveBeenCalledTimes(1)
    expect(f.first.writes).toEqual(['add'])
    expect(f.fresh.writes).toEqual([])
    expect(f.admitted).not.toHaveBeenCalled()
    await f.service.close()
  }
)

it.each(['ready-late', 'replaced', 'aborted', 'deadline'] as const)(
  'waits for the original watch to become ready during confirmation (%s)',
  async scenario => {
    vi.useFakeTimers()
    try {
      const f = sourceAddingAcrossEvents()
      f.watchReady.mockRestore()
      const sessionObj = { close: async () => {} }
      let finishReady!: () => void
      const ready = new Promise<void>(resolve => { finishReady = resolve })
      const realWatch = {
        watchId: '1', revision: '7', windows: new Set(['win']),
        renewing: true, replacing: undefined as unknown, leaving: undefined as unknown, notLive: undefined as unknown,
        session: sessionObj, ready
      }
      const internals = f.service as unknown as {
        session: object
        watches: Map<string, typeof realWatch>
      }
      internals.session = sessionObj
      internals.watches.set(groupId, realWatch)
      f.permissionSession
        .mockResolvedValueOnce(f.makeSession(() => f.first.lifetime.signal.aborted === false, { watch: realWatch }))
        .mockResolvedValueOnce(f.makeSession(() => true, { watch: realWatch }))
      f.privateSession
        .mockResolvedValueOnce({ lifetime: f.first.lifetime.signal, call: vi.fn() })
        .mockResolvedValueOnce({ lifetime: f.fresh.lifetime.signal, call: vi.fn() })
      f.liveOwner
        .mockResolvedValueOnce(f.makeOwner(f.first.port))
        .mockResolvedValueOnce(f.makeOwner(f.fresh.port))
      const caller = new AbortController()
      const pending = f.runAdd(caller.signal)
      const outcome = scenario === 'ready-late'
        ? expect(pending).resolves.toEqual({ botId, placed: true })
        : expect(pending).rejects.toMatchObject({ code: 'cannot_check' })
      await vi.advanceTimersByTimeAsync(0)
      expect(f.permissionSession).toHaveBeenCalledTimes(1)
      if (scenario === 'ready-late') {
        await vi.advanceTimersByTimeAsync(1500)
        expect(f.permissionSession).toHaveBeenCalledTimes(1)
        realWatch.renewing = false
        finishReady()
      } else if (scenario === 'replaced') {
        internals.watches.set(groupId, { ...realWatch, watchId: '2', renewing: false })
        finishReady()
      } else if (scenario === 'aborted') {
        caller.abort()
      } else {
        await vi.advanceTimersByTimeAsync(10_000)
      }
      await outcome
      expect(f.permissionSession).toHaveBeenCalledTimes(scenario === 'ready-late' ? 2 : 1)
      expect(f.first.writes).toEqual(['add'])
      expect(f.fresh.writes).toEqual([])
      expect(f.admitted).toHaveBeenCalledTimes(scenario === 'ready-late' ? 1 : 0)
      await f.service.close()
    } finally {
      vi.useRealTimers()
    }
  }
)
