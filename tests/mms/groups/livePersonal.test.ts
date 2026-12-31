import { expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../../src/shared/net'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { DomainRpcError } from '../../../src/mms/protocol/domainRegistry'
import { admissionOps, livePersonal, phoneOps, type PersonalOp } from '../../../src/mms/groups/runtime/livePersonal'
import { PhoneReviews } from '../../../src/mms/groups/runtime/phoneReviews'
import { personalManagement } from '../../../src/mms/groups/runtime/personalManagement'
import { groupPermissionSource } from '../../../src/mms/groups/runtime/source'

const groupId = 'a'.repeat(32), memberId = 'b'.repeat(32), botId = 'c'.repeat(32)
const nativeSnapshot = 'd'.repeat(64)
const target = { memberId }
const input = { groupId, channelId: 'e'.repeat(32), mousseBotId: 'pip', about: 'Hello',
  opId: 'first', skills: ['plan'], abilities: [] }
/** What a phone sends of it: it names the Group by `target`. */
const { groupId: _own, ...chosen } = input

async function fixture(rights: Record<string, unknown> = {}) {
  const { runner, ...publicRights } = rights
  const reviews = new PhoneReviews()
  const node = newId('node') as NodeId
  const period = new AbortController()
  const peer = {
    caller: { node, user: 'owner', starter: node, fullControl: true }, agent: false, phone: 'Phone',
    lifetime: period.signal, evidence: () => ({ device: 'phone', computer: 'desktop', pairing: 'pair', period: '1'.repeat(32) })
  }
  const identity = { profileId: '2'.repeat(32), ownerId: '3'.repeat(64), epoch: '4'.repeat(64), groupId,
    actor: { memberId, stay: memberId } }
  const skill = { id: 'plan', name: 'Plan', version: '1', text: 'Local skill' }
  const roster = { groupId, owner: memberId, groupOwner: botId, roles: [], rolesVersion: 4, current: true,
    members: [{ memberId, stay: memberId }, { memberId: botId, stay: botId }], joined: [], snapshotId: nativeSnapshot }
  const directory = async () => ({ groupId, version: 4, roles: [], canEdit: false })
  let committed = false
  const send = vi.fn(async (op: PersonalOp, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    switch (op) {
      case 'groups.owner.session': return structuredClone(identity)
      case 'groups.personal.list': return roster
      case 'groups.personal.status': return committed ? { state: 'committed', botId } : { state: 'absent' }
      case 'groups.personal.add': return { botId }
      case 'groups.rights.read': return { groupId, botId, personal: true, canEdit: true,
        groupOwner: 'f'.repeat(32), set: true, version: 2, about: 'Hello', agreements: [],
        skills: [{ id: 'plan', on: true }], abilities: [{ abilityId: 'answer', kind: 'answer', version: 1, to: [] }],
        ...publicRights, ...(params.includeRunner && runner ? { runner } : {}) }
      case 'groups.personal.phone.pending': return { pending: [] }
      case 'groups.personal.phone.reserve': return { state: 'confirm_on_computer', expires: Date.now() + 600000 }
      case 'groups.personal.phone.confirm': return { state: 'added', botId }
      case 'groups.personal.phone.end': return { state: 'refused', reason: params.reason }
      default: throw Error(op)
    }
  })
  const admitted = vi.fn(async () => {}), seek = vi.fn(), session = { current: true }
  const { phone, port } = await livePersonal({
    profileId: 'p', groupId, methods: [...admissionOps, ...phoneOps, 'groups.rights.read', 'groups.rights.save'],
    lifetime: new AbortController().signal, send, current: () => session.current
  }, { admitted, seek, chat: { list: () => ({ bots: [{ id: 'pip', name: 'Pip', look: { colour: 'teal', accessory: 'glasses' } }] }) },
    choices: async () => ({ skills: [skill], calendars: [], enabled: ['answer'] }) })
  const local = personalManagement('p', groupId, port, {})
  async function queue() {
    const choices = await phone(reviews, peer, 'groups.phone.personal.list', target, directory)
    if (!('snapshotId' in choices)) throw Error('missing list')
    const result = await phone(reviews, peer, 'groups.phone.personal.add',
      { ...target, ...chosen, snapshotId: choices.snapshotId }, directory)
    expect(result).toEqual({ state: 'confirm_on_computer' })
    const { requests } = await reviews.handlers['groups.phone.review.list']({})
    const { reviewId, digest } = requests[0]!
    return () => reviews.handlers['groups.phone.review.confirm']({ groupId, reviewId, digest })
  }
  return { send, queue, skill, identity, period, local, reviews, admitted, seek, session, port, commit: () => { committed = true } }
}

it.each(['current', 'missing', 'other operation', 'other owner'])('recovers a lost add only with a matching owner projection (%s)', async when => {
  const admission = { owner: when === 'other owner' ? botId : memberId, name: 'Pip', about: input.about,
    skills: [{ id: 'plan', text: 'Local skill' }], grants: [] }
  const runner = { channelId: input.channelId, mousseBotId: 'pip',
    opId: when === 'other operation' ? 'other' : input.opId, admission }
  const { local, admitted, send, commit } = await fixture({ rolesVersion: 4,
    ...(when !== 'missing' ? { runner } : {}) })
  const { snapshotId } = await local['groups.personal.list']!({ groupId })
  commit()
  expect(await local['groups.personal.add']!({ ...input, snapshotId })).toEqual({ botId })
  expect(admitted).toHaveBeenCalledTimes(when === 'current' ? 1 : 0)
  expect(send.mock.calls.some(([op]) => op === 'groups.personal.add')).toBe(false)
  expect(send.mock.calls.filter(([, params]) => params.includeRunner).map(([op, params]) => [op, params])).toEqual([
    ['groups.rights.read', { groupId, botId, includeRunner: true }]
  ])
})

it('keeps a committed desktop or phone admission when the responder has no model', async () => {
  for (const phone of [false, true]) {
    const { local, queue, admitted } = await fixture()
    admitted.mockRejectedValueOnce(new Error('No model'))
    if (phone) {
      const confirm = await queue()
      expect(await confirm()).toEqual({ state: 'added', botId })
    } else {
      const { snapshotId } = await local['groups.personal.list']!({ groupId })
      expect(await local['groups.personal.add']!({ ...input, snapshotId })).toEqual({ botId })
    }
    expect(admitted).toHaveBeenCalledTimes(1)
  }
})

it('looks for a bot that a phone added when the add itself ended this session', async () => {
  const { queue, send, session, admitted, seek } = await fixture()
  const confirm = await queue()
  const plain = send.getMockImplementation()!
  // The Group tells of the new rights before it answers.
  send.mockImplementation(async (op, params) => {
    if (op === 'groups.personal.phone.confirm') session.current = false
    return plain(op, params)
  })
  await expect(confirm()).rejects.toMatchObject({ code: 'not_available' })
  expect(admitted).not.toHaveBeenCalled()
  expect(seek).toHaveBeenCalledTimes(1)
})

it('looks for none when the bot was started here', async () => {
  const { queue, admitted, seek } = await fixture()
  expect(await (await queue())()).toEqual({ state: 'added', botId })
  expect([admitted.mock.calls.length, seek.mock.calls.length]).toEqual([1, 0])
})

it('hides the committed result if the login changes while the responder starts', async () => {
  const { queue, identity, admitted } = await fixture()
  const confirm = await queue()
  admitted.mockImplementationOnce(async () => { identity.epoch = '9'.repeat(64) })
  expect(await confirm()).toEqual({ state: 'unknown' })
  expect(admitted).toHaveBeenCalledTimes(1)
})

it('labels verified selections locally and withholds skill text and other owners’ rights', async () => {
  const { local, port } = await fixture({ runner: { admission: { skills: [{ text: 'Sealed text' }] } } })
  const snapshot = await port.read({ groupId, botId }, new AbortController().signal)
  expect(snapshot.rights).not.toHaveProperty('runner')
  const result = await local['groups.rights.read']!({ groupId, botId })
  expect(result).not.toHaveProperty('runner')
  expect(result.skills).toEqual([{ id: 'plan', on: true, name: 'Plan' }])
  expect(result.version).toBe(2)
  const other = await fixture({ canEdit: false })
  await expect(other.local['groups.rights.read']!({ groupId, botId })).rejects.toMatchObject({ code: 'access_denied' })
})

it('pauses missing calendars and refuses a selection without its saved tool digest', async () => {
  const id = '1'.repeat(64)
  const ability = { abilityId: 'free_busy', kind: 'read', version: 1, to: [], scope: [{ id, on: true }] }
  const { local } = await fixture({ abilities: [ability] })
  await expect(local['groups.rights.read']!({ groupId, botId })).rejects.toMatchObject({ code: 'cannot_check' })
  const pinned = await fixture({ abilities: [{ ...ability, tools: [{ id, digest: '2'.repeat(64) }] }] })
  const result = await pinned.local['groups.rights.read']!({ groupId, botId })
  expect(result.abilities[0]).toMatchObject({ paused: 'changed', scope: [{ id, on: true }] })
})

it('accepts an empty tools list on an unscoped calendar ability while refusing other unscoped tools', async () => {
  const empty = await fixture({ abilities: [{ abilityId: 'free_busy', kind: 'read', version: 1, to: [], tools: [] }] })
  const result = await empty.local['groups.rights.read']!({ groupId, botId })
  expect(result.abilities[0]).toMatchObject({ abilityId: 'free_busy', kind: 'read', to: [] })
  expect(result.abilities[0]).not.toHaveProperty('tools')
  const answerTools = await fixture({ abilities: [{ abilityId: 'answer', kind: 'answer', version: 1, to: [], tools: [] }] })
  await expect(answerTools.local['groups.rights.read']!({ groupId, botId })).rejects.toMatchObject({ code: 'cannot_check' })
  const orphanPin = await fixture({ abilities: [{ abilityId: 'free_busy', kind: 'read', version: 1, to: [],
    tools: [{ id: '1'.repeat(64), digest: '2'.repeat(64) }] }] })
  await expect(orphanPin.local['groups.rights.read']!({ groupId, botId })).rejects.toMatchObject({ code: 'cannot_check' })
})

it('places the native roster and original review digest only on the desktop confirmation', async () => {
  const { send, queue } = await fixture()
  const confirm = await queue()
  const reservation = send.mock.calls.find(([op]) => op.endsWith('.reserve'))![1]
  expect(send.mock.calls.some(([op]) => op.endsWith('.confirm') || op.endsWith('.add'))).toBe(false)
  expect(await confirm()).toEqual({ state: 'added', botId })
  const confirmations = send.mock.calls.filter(([op]) => op.endsWith('.confirm'))
  expect(confirmations).toHaveLength(1)
  expect(confirmations[0]![1]).toMatchObject({ binding: reservation.binding, phoneIdentity: reservation.phoneIdentity,
    opId: input.opId, add: { digest: reservation.digest, snapshotId: nativeSnapshot, rolesVersion: 4,
      admission: { owner: memberId, skills: [{ id: 'plan', text: 'Local skill' }] } } })
})

it('uses a durable stale decision when the local skill changed', async () => {
  const { send, queue, skill } = await fixture()
  const confirm = await queue()
  skill.text = 'changed'
  expect(await confirm()).toEqual({ state: 'refused', code: 'stale_revision' })
  expect(send.mock.calls.some(([op]) => op.endsWith('.confirm'))).toBe(false)
})

it('never confirms after the phone loses Full access or the native login changes', async () => {
  for (const loss of ['peer', 'login']) {
    const { send, queue, period, identity } = await fixture()
    const confirm = await queue()
    if (loss === 'peer') {
      period.abort()
      await expect(confirm()).rejects.toMatchObject({ code: 'not_available' })
    } else {
      identity.epoch = '6'.repeat(64)
      expect(await confirm()).toEqual({ state: 'unknown' })
    }
    expect(send.mock.calls.some(([op]) => op.endsWith('.confirm'))).toBe(false)
  }
})

it('uses the local journal for a desktop add and checks the signed kind before delivery', async () => {
  const { send, local } = await fixture()
  const { snapshotId } = await local['groups.personal.list']!({ groupId })
  expect(await local['groups.personal.add']!({ ...input, snapshotId })).toEqual({ botId })
  expect(send.mock.calls.map(([op]) => op).filter(op => op !== 'groups.owner.session')).toEqual([
    'groups.personal.list', 'groups.personal.status', 'groups.personal.list', 'groups.personal.add', 'groups.rights.read'
  ])
})

it('starts the responder and forwards placement on add, and accepts off skills and calendar scopes', async () => {
  for (const reply of [
    { botId, placed: true },
    { botId, placed: false, placement: 'pending' },
    { botId, placed: false, placement: 'refused' }
  ]) {
    const { send, local, admitted } = await fixture()
    const base = send.getMockImplementation()!
    send.mockImplementation(async (op, params) => op === 'groups.personal.add' ? reply : base(op, params))
    const { snapshotId } = await local['groups.personal.list']!({ groupId })
    expect(await local['groups.personal.add']!({ ...input, snapshotId })).toEqual(reply)
    expect(admitted).toHaveBeenCalledTimes(1)
  }
  const calId = '1'.repeat(64)
  const off = await fixture({
    skills: [{ id: 'plan', on: false }],
    abilities: [
      { abilityId: 'answer', kind: 'answer', version: 1, to: [] },
      { abilityId: 'free_busy', kind: 'read', version: 1, to: [], scope: [{ id: calId, on: false }] }
    ]
  })
  const rights = await off.local['groups.rights.read']!({ groupId, botId })
  expect(rights.skills).toEqual([{ id: 'plan', on: false, name: 'Plan' }])
  expect(rights.abilities[1]).toMatchObject({ abilityId: 'free_busy', scope: [] })
})

it.each(['rights-revoked', 'other-owner', 'authorized-committed', 'persistent-denial'] as const)(
  'revalidates through real livePersonal and nativePersonal after a masked access_denied (%s)',
  async scenario => {
    const service = new GroupService('p', 'home', vi.fn())
    const watch = {}
    const methods = [...admissionOps, 'groups.rights.read', 'groups.rights.save'] as const
    const skill = { id: 'plan', name: 'Plan', version: '1', text: 'Local skill' }
    const roster = { groupId, owner: memberId, groupOwner: botId, roles: [], rolesVersion: 4, current: true,
      members: [{ memberId, stay: memberId }, { memberId: botId, stay: botId }], joined: [], snapshotId: nativeSnapshot }
    const runner = { channelId: input.channelId, mousseBotId: 'pip', opId: input.opId,
      admission: { owner: memberId, name: 'Pip', about: input.about, skills: [{ id: 'plan', text: 'Local skill' }], grants: [] } }
    const identity = (epoch = '4'.repeat(64)) => ({
      profileId: '2'.repeat(32), ownerId: '3'.repeat(64), epoch, groupId, actor: { memberId, stay: memberId }
    })
    const admitted = vi.fn(async () => {})
    const profile = {
      admitted,
      chat: { list: () => ({ bots: [{ id: 'pip', name: 'Pip', look: { colour: 'teal' as const, accessory: 'glasses' as const } }] }) },
      choices: async () => ({ skills: [skill], calendars: [], enabled: ['answer' as const] })
    }
    const readers = [new AbortController()]
    let s0Still = true
    let s1Still = true
    let committed = false
    let addCalls = 0
    let ownerCalls = 0
    const makeSession = (still: () => boolean, rights = true) => ({
      rights, roles: false, ownerTools: false, privateEnabled: true, privateVerified: true, draftWorker: false, calendarWorker: false,
      methods: ['groups.rights.read', 'groups.rights.save'] as ('groups.rights.read' | 'groups.rights.save' |
        'groups.rights.agree' | 'groups.receipts.list')[],
      personal: ['groups.personal.list', 'groups.personal.add'] as ('groups.personal.list' | 'groups.personal.add')[],
      personalOps: [...methods],
      watch, still, call: vi.fn()
    })
    const makeSend = (ownerIndex: number) => async (op: PersonalOp, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
      switch (op) {
        case 'groups.owner.session':
          return identity(ownerIndex === 2 && scenario === 'other-owner' ? '9'.repeat(64) : '4'.repeat(64))
        case 'groups.personal.list':
          return roster
        case 'groups.personal.add':
          addCalls++
          committed = true
          s0Still = false
          readers[0]!.abort()
          throw new DomainRpcError('cannot_check', 'admission ended session')
        case 'groups.personal.status':
          if (ownerIndex === 0) return { state: 'absent' }
          if (ownerIndex === 1) {
            s1Still = false
            throw new DomainRpcError('access_denied', 'revoked')
          }
          if (scenario === 'persistent-denial') throw new DomainRpcError('access_denied', 'revoked')
          return committed ? { state: 'committed', botId } : { state: 'absent' }
        case 'groups.rights.read':
          return { groupId, botId, personal: true, canEdit: true, groupOwner: 'f'.repeat(32), set: true, version: 2,
            about: input.about, agreements: [], rolesVersion: 4,
            skills: [{ id: 'plan', on: true }], abilities: [{ abilityId: 'answer', kind: 'answer', version: 1, to: [] }],
            ...(params.includeRunner ? { runner } : {}) }
        default: throw Error(op)
      }
    }
    const permissionSession = vi.spyOn(service, 'permissionSession')
      .mockResolvedValueOnce(makeSession(() => s0Still))
      .mockResolvedValueOnce(makeSession(() => s1Still))
      .mockResolvedValueOnce(makeSession(() => true, scenario !== 'rights-revoked'))
    vi.spyOn(service, 'watchReady').mockResolvedValue(true)
    const privateSession = vi.spyOn(service, 'privateSession')
      .mockResolvedValueOnce({ lifetime: readers[0]!.signal, call: vi.fn() })
      .mockRejectedValue(new DomainRpcError('cannot_check', 'must not re-fetch privateSession'))
    vi.spyOn(service, 'requestSession').mockResolvedValue(undefined)
    vi.spyOn(service, 'liveOwner').mockImplementation(async (_g, session, lifetime) => {
      const idx = ownerCalls++
      return livePersonal({ profileId: 'p', groupId, methods, lifetime, send: makeSend(idx), current: session.still }, profile)
    })
    const source = groupPermissionSource(async () => service)
    const handlers = await source.resolve('p', groupId)
    const { snapshotId } = await handlers['groups.personal.list']!({ groupId })
    const result = handlers['groups.personal.add']!({ ...input, snapshotId })
    if (scenario === 'authorized-committed') {
      await expect(result).resolves.toEqual({ botId })
      expect(admitted).toHaveBeenCalledTimes(1)
    } else if (scenario === 'persistent-denial') {
      await expect(result).rejects.toMatchObject({ code: 'access_denied' })
      expect(admitted).not.toHaveBeenCalled()
    } else {
      await expect(result).rejects.toMatchObject({ code: 'cannot_check' })
      expect(admitted).not.toHaveBeenCalled()
    }
    expect(permissionSession).toHaveBeenCalledTimes(3)
    expect(privateSession).toHaveBeenCalledTimes(1)
    expect(addCalls).toBe(1)
    await service.close()
  }
)

it.each(['succeeds', 'rights-revoked', 'watch-replaced', 'other-owner', 'roster-changed', 'second-withdrawn', 'retry-ended-committed'] as const)(
  'retries a proven pre-write withdrawn add at most once with the same opId (%s)',
  async scenario => {
    const service = new GroupService('p', 'home', vi.fn())
    const watch = {}
    const methods = [...admissionOps, 'groups.rights.read', 'groups.rights.save'] as const
    const skill = { id: 'plan', name: 'Plan', version: '1', text: 'Local skill' }
    const baseRoster = () => ({ groupId, owner: memberId, groupOwner: botId, roles: [], rolesVersion: 4, current: true,
      members: [{ memberId, stay: memberId }, { memberId: botId, stay: botId }], joined: [], snapshotId: nativeSnapshot })
    const identity = (epoch = '4'.repeat(64)) => ({
      profileId: '2'.repeat(32), ownerId: '3'.repeat(64), epoch, groupId, actor: { memberId, stay: memberId }
    })
    const admitted = vi.fn(async () => {})
    const profile = {
      admitted,
      chat: { list: () => ({ bots: [{ id: 'pip', name: 'Pip', look: { colour: 'teal' as const, accessory: 'glasses' as const } }] }) },
      choices: async () => ({ skills: [skill], calendars: [], enabled: ['answer' as const] })
    }
    const readers = [new AbortController()]
    let s0Still = true
    let s1Still = true
    let committed = false
    const addOpIds: string[] = []
    let ownerCalls = 0
    let verifyAfterWithdrawn = false
    let sawFirstWithdrawn = false
    const makeSession = (still: () => boolean, opts: { watch?: object; rights?: boolean } = {}) => ({
      rights: opts.rights ?? true, roles: false, ownerTools: false, privateEnabled: true, privateVerified: true, draftWorker: false, calendarWorker: false,
      methods: ['groups.rights.read', 'groups.rights.save'] as ('groups.rights.read' | 'groups.rights.save' |
        'groups.rights.agree' | 'groups.receipts.list')[],
      personal: ['groups.personal.list', 'groups.personal.add'] as ('groups.personal.list' | 'groups.personal.add')[],
      personalOps: [...methods],
      watch: opts.watch ?? watch, still, call: vi.fn()
    })
    const makeSend = (ownerIndex: number) => async (op: PersonalOp, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
      switch (op) {
        case 'groups.owner.session':
          if (ownerIndex === 0 && sawFirstWithdrawn) verifyAfterWithdrawn = true
          return identity(ownerIndex === 1 && scenario === 'other-owner' ? '9'.repeat(64) : '4'.repeat(64))
        case 'groups.personal.list': {
          const r = baseRoster()
          if (ownerIndex === 1 && scenario === 'roster-changed') r.snapshotId = '9'.repeat(64)
          return r
        }
        case 'groups.personal.add':
          addOpIds.push(String(params.opId))
          if (ownerIndex === 0) {
            s0Still = false
            sawFirstWithdrawn = true
            readers[0]!.abort()
            throw new DomainRpcError('withdrawn', 'not written')
          }
          if (scenario === 'second-withdrawn') {
            s1Still = false
            throw new DomainRpcError('withdrawn', 'still not written')
          }
          committed = true
          if (scenario === 'retry-ended-committed') {
            s1Still = false
            throw new DomainRpcError('cannot_check', 'admission ended renewed session')
          }
          return { botId, placed: true }
        case 'groups.personal.status':
          return committed ? { state: 'committed', botId, placed: true } : { state: 'absent' }
        case 'groups.rights.read':
          return { groupId, botId, personal: true, canEdit: true, groupOwner: 'f'.repeat(32), set: true, version: 2,
            about: input.about, agreements: [], rolesVersion: 4,
            skills: [{ id: 'plan', on: true }], abilities: [{ abilityId: 'answer', kind: 'answer', version: 1, to: [] }],
            ...(params.includeRunner ? { runner: { channelId: input.channelId, mousseBotId: 'pip', opId: input.opId,
              admission: { owner: memberId, name: 'Pip', about: input.about, skills: [{ id: 'plan', text: 'Local skill' }], grants: [] } } } : {}) }
        default: throw Error(op)
      }
    }
    const permissionSession = vi.spyOn(service, 'permissionSession')
      .mockResolvedValueOnce(makeSession(() => s0Still))
      .mockResolvedValueOnce(makeSession(() => s1Still, {
        ...(scenario === 'watch-replaced' ? { watch: {} } : {}),
        ...(scenario === 'rights-revoked' ? { rights: false } : {})
      }))
      .mockResolvedValue(makeSession(() => true))
    vi.spyOn(service, 'watchReady').mockResolvedValue(true)
    vi.spyOn(service, 'privateSession')
      .mockResolvedValueOnce({ lifetime: readers[0]!.signal, call: vi.fn() })
      .mockRejectedValue(new DomainRpcError('cannot_check', 'must not re-fetch privateSession'))
    vi.spyOn(service, 'requestSession').mockResolvedValue(undefined)
    vi.spyOn(service, 'liveOwner').mockImplementation(async (_g, session, lifetime) => {
      const idx = ownerCalls++
      return livePersonal({ profileId: 'p', groupId, methods, lifetime, send: makeSend(idx), current: session.still }, profile)
    })
    const source = groupPermissionSource(async () => service)
    const handlers = await source.resolve('p', groupId)
    const { snapshotId } = await handlers['groups.personal.list']!({ groupId })
    const result = handlers['groups.personal.add']!({ ...input, snapshotId })
    if (scenario === 'succeeds' || scenario === 'retry-ended-committed') {
      await expect(result).resolves.toEqual({ botId, placed: true })
      expect(addOpIds).toEqual([input.opId, input.opId])
      expect(admitted).toHaveBeenCalledTimes(1)
    } else if (scenario === 'roster-changed') {
      await expect(result).rejects.toMatchObject({ code: 'stale_revision' })
      expect(addOpIds).toEqual([input.opId])
      expect(admitted).not.toHaveBeenCalled()
    } else if (scenario === 'second-withdrawn') {
      await expect(result).rejects.toMatchObject({ code: 'cannot_check' })
      expect(addOpIds).toEqual([input.opId, input.opId])
      expect(admitted).not.toHaveBeenCalled()
    } else {
      await expect(result).rejects.toMatchObject({ code: 'cannot_check' })
      expect(addOpIds).toEqual([input.opId])
      expect(admitted).not.toHaveBeenCalled()
    }
    expect(verifyAfterWithdrawn).toBe(false)
    if (scenario !== 'retry-ended-committed') expect(permissionSession).toHaveBeenCalledTimes(2)
    await service.close()
  }
)

it('does not leak withdrawn on add when renewal is unavailable', async () => {
  const { send, local } = await fixture()
  const base = send.getMockImplementation()!
  send.mockImplementation(async (op, params) => {
    if (op === 'groups.personal.add') throw new DomainRpcError('withdrawn', 'not written')
    return base(op, params)
  })
  const { snapshotId } = await local['groups.personal.list']!({ groupId })
  await expect(local['groups.personal.add']!({ ...input, snapshotId })).rejects.toMatchObject({ code: 'cannot_check' })
})
