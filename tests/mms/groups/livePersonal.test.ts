import { expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../../src/shared/net'
import { admissionOps, livePersonal, phoneOps, type PersonalOp } from '../../../src/mms/groups/runtime/livePersonal'
import { PhoneReviews } from '../../../src/mms/groups/runtime/phoneReviews'
import { personalManagement } from '../../../src/mms/groups/runtime/personalManagement'

const groupId = 'a'.repeat(32), memberId = 'b'.repeat(32), botId = 'c'.repeat(32)
const nativeSnapshot = 'd'.repeat(64)
const target = { groupId, memberId }
const input = { groupId, channelId: 'e'.repeat(32), mousseBotId: 'pip', about: 'Hello',
  opId: 'first', skills: ['plan'], abilities: [] }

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
  const admitted = vi.fn(async () => {})
  const { phone, port } = await livePersonal({
    profileId: 'p', groupId, methods: [...admissionOps, ...phoneOps, 'groups.rights.read', 'groups.rights.save'],
    lifetime: new AbortController().signal, send, current: () => true
  }, { admitted, chat: { list: () => ({ bots: [{ id: 'pip', name: 'Pip', look: { colour: 'teal', accessory: 'glasses' } }] }) },
    choices: async () => ({ skills: [skill], calendars: [], enabled: ['answer'] }) })
  const local = personalManagement('p', groupId, port, {})
  async function queue() {
    const choices = await phone(reviews, peer, 'groups.phone.personal.list', target, directory)
    if (!('snapshotId' in choices)) throw Error('missing list')
    const result = await phone(reviews, peer, 'groups.phone.personal.add',
      { ...target, ...input, snapshotId: choices.snapshotId }, directory)
    expect(result).toEqual({ state: 'confirm_on_computer' })
    const { requests } = await reviews.handlers['groups.phone.review.list']({})
    const { reviewId, digest } = requests[0]!
    return () => reviews.handlers['groups.phone.review.confirm']({ groupId, reviewId, digest })
  }
  return { send, queue, skill, identity, period, local, reviews, admitted, port, commit: () => { committed = true } }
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
