/**
 * A new Group bot on another of the person's computers. Inputs: who asks and whether they still may, the Group on the
 * computer that runs it (its own ID, still joining, not there), what that computer offers, an answer that was lost, a
 * computer that is away, signs out or is paired again, and a repeat sent elsewhere.
 */
import { expect, it, vi } from 'vitest'
import type { ComputerGroupPeer } from '../../../src/mms/bridge/routed/computerGroups'
import { ComputerResponders, ServedResponders, type ComputerRespondersDeps } from '../../../src/mms/groups/bots/computerResponders'
import { DomainRpcError } from '../../../src/mms/protocol/domainRegistry'
import type { ResponderChange } from '../../../src/shared/groupResponders'

const id = (letter: string) => letter.repeat(32)
const no = (code: string) => new DomainRpcError(code, code)
const SPACE = id('5')
const place = { groupId: id('a'), channelId: id('b'), memberId: id('1') }
const wire = { spaceId: SPACE, channelId: place.channelId, memberId: place.memberId }
const bot = { name: 'River', instructions: 'Be brief', instanceId: 'claude', model: 'small', opId: id('c'), expectedRevision: '4' }
const change: ResponderChange = { ...place, ...bot, account: 'me', allowed: [place.memberId] }
const MADE = { botId: id('e') }
const providers = [{ id: 'claude' as never, instanceId: 'claude', label: 'Claude', models: [{ id: 'small', label: 'Small' }] }]
const [CHOICES, SAVE] = ['groups.computer.responders.choices', 'groups.computer.responders.save'] as const

function served() {
  const state = { may: true, account: 'me' as string | undefined, here: { groupId: id('d'), joining: false } as { groupId?: string; joining: boolean } }
  const responders = {
    available: () => true,
    choicesAt: vi.fn(async () => ({ providers })),
    save: vi.fn(async (_change: ResponderChange, _still?: () => boolean) => MADE)
  }
  const service = new ServedResponders({ responders, joined: () => state.here, account: () => state.account })
  const peer = {
    agent: false, caller: { node: 'n', starter: 'n' }, lifetime: new AbortController().signal,
    evidence: () => (state.may ? { device: 'd', pairing: 'p', computer: 'c' } : undefined)
  } as unknown as ComputerGroupPeer
  return { state, responders, service, peer }
}

it('makes the bot in its own Group, for its own account, with only the owner on the list', async () => {
  const { service, responders, peer } = served()
  expect(await service.request(SAVE, { ...wire, ...bot }, peer)).toEqual(MADE)
  const there = { ...place, groupId: id('d') }
  expect(responders.save).toHaveBeenCalledWith({ ...there, ...bot, account: 'me', allowed: [place.memberId] }, expect.any(Function))
  expect(await service.request(CHOICES, wire, peer)).toEqual({ providers })
  expect(responders.choicesAt).toHaveBeenCalledWith(there)
})

it.each<[string, Record<string, unknown>]>([
  ['an account', { account: 'other' }], ['people', { allowed: [id('9')] }], ['a groupId', { groupId: id('a') }],
  ['a bot that exists', { botId: id('e') }], ['everyone', { everyone: true }], ['a key', { apiKey: 'x' }]
])('takes no %s from the request', async (_, more) => {
  const { service, responders, peer } = served()
  await expect(service.request(SAVE, { ...wire, ...bot, ...more }, peer)).rejects.toMatchObject({ code: 'invalid_params' })
  expect(responders.save).not.toHaveBeenCalled()
})

it('refuses who may not ask, an agent, and a Group it is not in', async () => {
  const { service, responders, peer, state } = served()
  await expect(service.request(SAVE, { ...wire, ...bot }, { ...peer, agent: true })).rejects.toMatchObject({ code: 'not_available' })
  for (const joining of [true, false]) {
    state.here = { joining }
    await expect(service.request(SAVE, { ...wire, ...bot }, peer)).rejects.toMatchObject({ code: 'not_in_group', details: { joining } })
  }
  state.may = false
  await expect(service.request(SAVE, { ...wire, ...bot }, peer)).rejects.toMatchObject({ code: 'not_available' })
  Object.assign(state, { may: true, account: undefined })
  await expect(service.request(CHOICES, wire, peer)).rejects.toMatchObject({ code: 'not_available' })
  expect(responders.save).not.toHaveBeenCalled()
})

it('tells a save on its way when access ends or somebody else signs in', async () => {
  for (const end of [{ may: false }, { account: 'other' }]) {
    const { service, responders, peer, state } = served()
    responders.save.mockImplementationOnce(async (_change, still) => {
      expect(still!()).toBe(true)
      Object.assign(state, end)
      expect(still!()).toBe(false)
      throw no('unavailable')
    })
    await expect(service.request(SAVE, { ...wire, ...bot }, peer)).rejects.toMatchObject({ code: 'unavailable' })
  }
})

type Call = ComputerRespondersDeps['call']
function asking(call: Call) {
  const state = { account: 'me', pairing: 'p1', space: SPACE as string | undefined }
  const local = { choices: vi.fn(async () => ({ account: 'me', providers: [] })), list: vi.fn(), save: vi.fn(async () => MADE), pause: vi.fn() }
  const send = vi.fn(call)
  const service = new ComputerResponders({
    local, call: send, account: () => state.account, spaceOf: () => state.space,
    paired: (node) => (node === 'stranger' ? undefined : { device: node, pairing: state.pairing }),
    computers: () => [
      { node: 'studio', name: 'Studio', online: true, fullBotAccess: true },
      { node: 'attic', name: 'Attic', online: false },
      { node: 'office', name: 'Office', online: true, fullBotAccess: false },
      { node: 'stranger', name: 'Stranger', online: true, fullBotAccess: true }
    ]
  })
  return { state, local, send, service }
}
const ok = (result: unknown): Awaited<ReturnType<Call>> => ({ ok: true, result })
const refused = (code: string): Awaited<ReturnType<Call>> => ({ ok: false, error: { code, message: code } })

it('lists the other computers and why one can not run it, and none for a self-hosted Group', async () => {
  const { service, state } = asking(async () => ok({}))
  expect((await service.computers(place)).computers).toEqual([
    { node: 'studio', name: 'Studio' },
    { node: 'attic', name: 'Attic', offline: true, unavailable: 'Attic is offline.' },
    { node: 'office', name: 'Office', unavailable: 'Needs Full on Office.' },
    { node: 'stranger', name: 'Stranger', unavailable: 'Stranger is not signed in to your Mousse ID.' }
  ])
  state.space = undefined
  expect(await service.computers(place)).toEqual({ computers: [] })
  await expect(service.save({ ...change, node: 'studio' })).rejects.toMatchObject({ code: 'not_available' })
})

it('sends only what was typed and chosen, and never makes the bot here instead', async () => {
  const { service, send, local } = asking(async () => ok(MADE))
  expect(await service.save({ ...change, node: 'studio' })).toEqual(MADE)
  expect(send).toHaveBeenCalledWith('studio', SAVE, { ...wire, ...bot }, { deadlineMs: 60_000 })
  for (const code of ['peer_offline', 'computer_offline', 'computer_slow']) {
    send.mockRejectedValueOnce(no(code))
    await expect(service.save({ ...change, opId: id('7'), node: 'studio' })).rejects.toMatchObject({ code: 'peer_offline' })
  }
  await expect(service.save({ ...change, node: 'stranger' })).rejects.toMatchObject({ code: 'not_available' })
  expect(local.save).not.toHaveBeenCalled()
  expect(await service.save(change)).toEqual(MADE)
  expect(local.save).toHaveBeenCalledWith(change)
})

it('shows only the models of the computer asked, and drops an answer of an earlier account or pairing', async () => {
  const { service, send, state, local } = asking(async () => ok({ providers: [{ ...providers[0], key: 'secret' }], suggested: { instanceId: 'claude', model: 'small' } }))
  expect(await service.choices({ ...place, node: 'studio' })).toEqual({ node: 'studio', account: 'me', providers, suggested: { instanceId: 'claude', model: 'small' } })
  send.mockResolvedValueOnce(ok({ providers, suggested: { instanceId: 'claude', model: 'gone' } }))
  expect(await service.choices({ ...place, node: 'studio' })).not.toHaveProperty('suggested')
  for (const bad of [{}, { providers: [{ id: 'x' }] }, null]) {
    send.mockResolvedValueOnce(ok(bad))
    await expect(service.choices({ ...place, node: 'studio' })).rejects.toMatchObject({ code: 'not_available' })
  }
  for (const moved of [{ account: 'other' }, { pairing: 'p2' }]) {
    send.mockImplementationOnce(async () => (Object.assign(state, moved), ok({ providers })))
    await expect(service.choices({ ...place, node: 'studio' })).rejects.toMatchObject({ code: 'stale_revision' })
  }
  expect(local.choices).not.toHaveBeenCalled()
  await service.choices(place)
  expect(local.choices).toHaveBeenCalledTimes(1)
})

it('keeps a save whose answer was lost with its computer until that one says what became of it', async () => {
  const { service, send, state } = asking(async () => ok(MADE))
  const asked = { ...change, node: 'studio' }
  send.mockRejectedValueOnce(no('outcome_uncertain'))
  await expect(service.save(asked)).rejects.toMatchObject({ code: 'outcome_uncertain' })
  // Not here, and not on another one.
  for (const elsewhere of [change, { ...change, node: 'office' }])
    await expect(service.save(elsewhere)).rejects.toMatchObject({ code: 'id_conflict' })
  // That it can't be asked now is no answer.
  send.mockRejectedValueOnce(no('computer_offline'))
  await expect(service.save(asked)).rejects.toMatchObject({ code: 'outcome_uncertain' })
  send.mockResolvedValueOnce(refused('not_available'))
  await expect(service.save(asked)).rejects.toMatchObject({ code: 'outcome_uncertain' })
  state.space = undefined
  await expect(service.save(asked)).rejects.toMatchObject({ code: 'outcome_uncertain' })
  state.space = SPACE
  expect(await service.save(asked)).toEqual(MADE)
  expect(send.mock.calls.every(([node, , sent]) => node === 'studio' && JSON.stringify(sent) === JSON.stringify(send.mock.calls[0][2]))).toBe(true)
})

it.each(['unsupported', 'stale_revision', 'access_denied', 'not_in_group', 'not_available'])('lets another computer be picked after %s', async (code) => {
  const { service, send } = asking(async () => ok(MADE))
  send.mockResolvedValueOnce(refused(code))
  await expect(service.save({ ...change, node: 'studio' })).rejects.toMatchObject({ code })
  expect(await service.save({ ...change, node: 'office' })).toEqual(MADE)
})

it('sends no bot that exists, none for more people, and none for another account', async () => {
  const { service, send } = asking(async () => ok(MADE))
  for (const more of [{ botId: MADE.botId }, { followUp: MADE.botId }, { everyone: true as const }, { allowed: [place.memberId, id('2')] }])
    await expect(service.save({ ...change, ...more, node: 'studio' })).rejects.toMatchObject({ code: 'invalid_params' })
  await expect(service.save({ ...change, account: 'other', node: 'studio' })).rejects.toMatchObject({ code: 'stale_revision' })
  expect(send).not.toHaveBeenCalled()
})
