import { expect, it, vi } from 'vitest'
import { runAbility, receiveAbility, type AbilityWork } from '../../../../src/mms/groups/abilities/actions'
import type { Confirmation } from '../../../../src/mms/groups/permissions/decision'
import { digest } from '../../../../src/mms/groups/abilities/inputs'
import { call, fixture, question } from './fixture'

const event = {
  ability: 'create_event' as const, resource: 'calendar',
  input: { start: 10, end: 20, title: 'Discuss', invitees: ['sam@example.org'] }
}

function setup() {
  const { work, snapshot, signal, busy } = fixture()
  const confirmed: Confirmation[] = []
  const pass = vi.fn<AbilityWork['pass']>(async () => {})
  const deliver = vi.fn<AbilityWork['deliver']>(async () => {})
  const create = vi.fn<AbilityWork['create']>(async () => ({ eventId: 'id', notes: 'SECRET' }))
  let pending: string | undefined
  let finished: string | undefined
  const deps: AbilityWork = {
    ...work, pass, deliver, create, confirmations: () => confirmed,
    async reserve(key) {
      if (pending && pending !== key.digest) return 'conflict'
      if (finished) return { eventId: finished }
      if (pending) return 'unknown'
      pending = key.digest
      return 'new'
    },
    async finish(_, id) { finished = id }
  }
  const run = (input = event.input) => runAbility(deps, 'req', signal, { ...event, input })
  const agree = (result: Awaited<ReturnType<typeof run>>) => {
    if (result.do !== 'ask') throw Error(JSON.stringify(result))
    confirmed.push({ ...result.confirmation, expires: 200 })
  }
  return { deps, signal, busy, confirmed, snapshot, create, pass, deliver, run, agree }
}

it('binds both confirmations to exact recipients and title, and returns only the event ID once per effect', async () => {
  const { run, snapshot, agree, create, deliver } = setup()
  snapshot.state.abilities[2].confirmWith = 'sam'
  snapshot.state.rights[2].alone = true
  const ask = await run()
  expect(ask).toMatchObject({ do: 'ask', approver: 'pat', input: expect.arrayContaining([
    { label: 'Invite', value: 'sam@example.org' }, { label: 'Title', value: 'Discuss' }
  ]) })
  agree(ask)
  const owner = await run()
  expect(owner).toMatchObject({ do: 'ask', approver: 'sam' })
  agree(owner)
  expect(await run({ ...event.input, invitees: ['kim@example.org'] })).toMatchObject({ do: 'ask' })
  expect(await run({ ...event.input, title: 'Altered' })).toMatchObject({ do: 'ask' })
  expect(create).not.toHaveBeenCalled()
  deliver.mockRejectedValueOnce(new Error('lost receipt'))
  expect(await run()).toEqual({ do: 'hold' })
  expect(await run()).toEqual({ do: 'done' })
  expect(create).toHaveBeenCalledTimes(1)
  expect(deliver.mock.calls[1][1]).toEqual({ eventId: 'id' })
})

it('retries only the receipt after a completed event loses its owner acknowledgement', async () => {
  const { run, create, agree, deliver, deps } = setup()
  agree(await run())
  deps.record = vi.fn().mockRejectedValueOnce(new Error('lost')).mockResolvedValue(undefined)
  expect(await run()).toEqual({ do: 'hold' })
  expect(deliver).not.toHaveBeenCalled()
  expect(await run()).toEqual({ do: 'done' })
  expect(create).toHaveBeenCalledOnce()
  expect(deps.record).toHaveBeenCalledTimes(2)
})

it('never repeats an uncertain action or acts after a right is lost during admission', async () => {
  const { run, create, agree, deliver, deps } = setup()
  agree(await run())
  create.mockRejectedValueOnce(new Error('lost result'))
  deps.record = () => { throw new Error('owner no longer available') }
  expect(await run()).toEqual({ do: 'unknown' })
  expect(await run()).toEqual({ do: 'unknown' })
  expect(create).toHaveBeenCalledTimes(1)
  expect(deliver).not.toHaveBeenCalled()

  const other = setup()
  other.agree(await other.run())
  other.deps.reserve = async () => {
    other.snapshot.state.rights[2].scope = []
    return 'new'
  }
  expect(await other.run()).toEqual({ do: 'hold' })
  expect(other.create).not.toHaveBeenCalled()
})

it('refuses steering by someone without the right even with the original confirmation', async () => {
  const { snapshot, run, agree, create } = setup()
  agree(await run())
  snapshot.state.places[0].members = ['pat', 'kim']
  snapshot.request.steps = [{ kind: 'steer', previous: 'req', id: 'next', by: 'kim' }]
  expect(await run()).toMatchObject({ do: 'refuse', code: 'steered_without_right' })
  expect(create).not.toHaveBeenCalled()
})

it('passes only exact arguments, checks the chain again on the receiver and carries the source back', async () => {
  const { deps, signal, snapshot, agree, confirmed, pass, deliver, busy } = setup()
  const { state, request } = snapshot
  state.bots = [...state.bots, { id: 'target', owner: 'kim', operators: ['kim'], paused: false }]
  state.abilities = [...state.abilities, { ...state.abilities[1], bot: 'target' }]
  const right = { ...state.rights[1], id: 'target-grant', bot: 'target' }
  state.rights = [...state.rights, right]
  const send = () => runAbility(deps, 'req', signal, call, 'target')
  expect(await send()).toMatchObject({ do: 'refuse' })
  right.to = [...right.to, { person: 'sam', stay: 'sam' }]
  const ask = await send()
  expect(ask).toMatchObject({ do: 'ask', confirmation: { receivers: expect.arrayContaining(['kim', 'ana']) } })
  agree(ask)
  const stale = { ...confirmed[0], receivers: ['previous-operator'] }
  confirmed.unshift(stale)
  expect(await send()).toEqual({ do: 'done' })
  expect(pass).toHaveBeenCalledTimes(1)
  expect(pass.mock.calls[0][3]).toEqual([confirmed[1]])
  expect(JSON.stringify(pass.mock.calls)).not.toContain(question)
  snapshot.localBot = 'target'
  const step = { kind: 'pass' as const, previous: 'req', id: 'next', to: 'target', ability: call.ability,
    resource: call.resource, input: digest(call) }
  request.steps = [step]
  const receive = () => runAbility(deps, 'req', signal, call)
  expect(await receive()).toMatchObject({ do: 'refuse' })
  request.steps = [{ ...step, confirmed }]
  expect(await runAbility(deps, 'req', signal, { ...call, input: { start: 2, end: 10 } })).toMatchObject({ do: 'refuse' })
  expect(busy).not.toHaveBeenCalled()
  expect(await receive()).toEqual({ do: 'done' })
  const [, data, item] = deliver.mock.calls[0]
  expect(JSON.stringify(data)).not.toContain('SECRET')
  expect(item.from).toEqual([{ right: 'target-grant', ability: 'free_busy', resource: 'calendar' }])
  expect(item.readers).toEqual(expect.arrayContaining(['kim', 'sam', 'ana', 'pat']))
  const steps = request.steps
  snapshot.localBot = 'bot'
  request.steps = []
  const open = vi.fn(async () => data)
  const response = { verified: () => ({ steps, call, item, content: digest(data) }), open }
  const receiveBack = () => receiveAbility(deps, 'req', signal, response)
  right.scope = []
  expect(await receiveBack()).toMatchObject({ do: 'refuse' })
  expect(open).not.toHaveBeenCalled()
  right.scope = ['calendar']
  open.mockImplementationOnce(async () => {
    state.rightsVersion = 'changed'
    return data
  })
  expect(await receiveBack()).toEqual({ do: 'hold' })
  expect(deliver).toHaveBeenCalledTimes(1)
  state.rightsVersion = 'r1'
  expect(await receiveBack()).toEqual({ do: 'done' })
  expect(deliver.mock.calls[1][2]).toEqual(item)
  expect(deps.record).toHaveBeenLastCalledWith({
    group: 'g', requestId: 'req', asker: 'pat', step: 'next', botIds: ['bot', 'target'],
    audienceVersion: 1, rightsVersion: 'r1', sourceVersion: 's1', ability: 'free_busy', result: 'read'
  })
})
