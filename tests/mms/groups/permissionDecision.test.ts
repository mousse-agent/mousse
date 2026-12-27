import { expect, it } from 'vitest'
import { canAskGroupBot } from '../../../src/mms/groups/permissions/decision'

it('allows a direct mention only with a current channel membership and an answer right', () => {
  const input = {
    current: true,
    asker: { memberId: 'p', stay: 'p2' },
    members: ['p2'],
    roleIds: ['design'],
    to: [{ person: 'p', stay: 'p1' }, { role: 'design' }],
    botPresent: true,
    paused: false
  }
  expect(canAskGroupBot(input)).toBe(true)
  for (const change of [
    { current: false },
    { members: [] },
    { roleIds: [] },
    { botPresent: false },
    { paused: true }
  ]) {
    expect(canAskGroupBot({ ...input, ...change })).toBe(false)
  }
  expect(canAskGroupBot({ ...input, roleIds: [], to: [{ person: 'p', stay: 'p2' }] })).toBe(true)
  expect(
    canAskGroupBot({ ...input, to: ['everyone'], asker: { ...input.asker, guest: true } })
  ).toBe(false)
})

import {
  decide,
  deriveItem,
  holdsRight,
  type PolicyState,
  type PolicyRequest,
  type Right,
  type Item,
  type Next
} from '../../../src/mms/groups/permissions/decision'

// Section 13. Inputs vary independently: current authority, stay, role incarnation, office,
// bot route and operators, origin scope, place, trusted time and exact signed intent.
const people = ['Priya', 'Leo', 'Sam', 'Kim', 'Ana']
const finance = { role: 'Finance', stay: 'Priya', joinId: 'pf' }
const design = { role: 'Design', stay: 'Priya', joinId: 'pd' }
const everyone = ['everyone'] as const
function grant(bot: string, ability: string, to: Right['to'] = everyone): Right {
  return {
    id: bot + '/' + ability,
    bot,
    ability,
    version: 1,
    abilityVersion: 1,
    scope: ['A', 'B'],
    to
  }
}
const prices = grant('Team', 'prices', [{ role: 'Finance' }])
const plan = grant('Team', 'plan', [{ role: 'Design' }])
const free = {
  ...grant('Scout', 'free', [{ role: 'Design' }]),
  groupOwner: 'Ana',
  agreed: [design]
}
const draft = { ...free, id: 'notes', ability: 'notes' }
const deploy = { ...prices, id: 'deploy', ability: 'deploy', alone: true }
const state: PolicyState = {
  current: true,
  group: 'Office',
  groupOwner: 'Ana',
  now: 100,
  rightsVersion: 'v1',
  sourceVersion: 's1',
  members: people.map((stay) => ({ memberId: stay, stay })),
  roles: [
    finance,
    design,
    { role: 'Finance', stay: 'Leo', joinId: 'lf' },
    { role: 'Design', stay: 'Sam', joinId: 'sd' }
  ],
  places: [
    { id: 'lobby', kind: 'open', version: 1, members: people, bots: ['Team', 'Scout', 'LeoBot'] },
    { id: 'room', kind: 'channel', version: 1, members: ['Priya', 'Leo'], bots: ['Team'] },
    { id: 'side', kind: 'private', version: 1, members: ['Priya'], bots: ['Team'] },
    { id: 'chat', kind: 'private', version: 1, members: ['Priya'], bots: ['Scout'] },
    { id: 'talk', kind: 'private', version: 1, members: ['Priya'], bots: ['LeoBot'] }
  ],
  bots: [
    { id: 'Team', paused: false, operators: ['Ana'] },
    { id: 'Scout', owner: 'Sam', paused: false, operators: ['Sam'] },
    { id: 'LeoBot', owner: 'Leo', paused: false, operators: ['Leo'] }
  ],
  rights: [
    prices,
    plan,
    free,
    draft,
    deploy,
    ...['Team', 'Scout', 'LeoBot'].map((b) => grant(b, 'answer'))
  ],
  abilities: [
    { bot: 'Team', id: 'prices', version: 1, kind: 'read', passable: true },
    { bot: 'Team', id: 'plan', version: 1, kind: 'read' },
    { bot: 'Team', id: 'deploy', version: 1, kind: 'act', passable: true },
    { bot: 'Scout', id: 'free', version: 1, kind: 'read', passable: true },
    { bot: 'Scout', id: 'notes', version: 1, kind: 'private_answers' },
    ...['Team', 'Scout', 'LeoBot'].map((bot) => ({
      bot,
      id: 'answer',
      version: 1,
      kind: 'answer' as const
    }))
  ]
}
function request(asker = 'Priya', bot = 'Team', place = 'lobby', read: Item[] = []): PolicyRequest {
  return {
    verified: true,
    slip: { id: 'slip', group: 'Office', asker, bot, place, question: 'Thursday?' },
    steps: [],
    audienceVersion: 1,
    read,
    session: 'group'
  }
}
function replace(right: Right): PolicyState {
  return { ...state, rights: state.rights.map((r) => (r.id === right.id ? right : r)) }
}
function item(right: Right, resource = 'A'): Item {
  return {
    id: right.id,
    group: 'Office',
    readers: 'everyone',
    from: [{ right: right.id, ability: right.ability, resource }]
  }
}
const use = (ability: string): Next => ({ do: 'use', ability, input: 'dates', resource: 'A' })
const send: Next = { do: 'send', content: 'yes' }
const denied = { do: 'refuse', code: 'refused' }
const privateAnswer = {
  do: 'go',
  place: 'new private',
  readers: ['Priya', 'Ana'],
  botIds: ['Team']
}

it('1, 2, 13. Moves before reading even in a private channel. Absent and forbidden look alike', () => {
  for (const place of ['lobby', 'room']) {
    expect(decide(state, request('Priya', 'Team', place), use('prices'))).toEqual(privateAnswer)
    expect(
      decide(state, request('Priya', 'Team', place), {
        do: 'read',
        item: {
          id: 'm',
          group: 'Office',
          place,
          readers: place === 'lobby' ? 'everyone' : ['Priya', 'Leo', 'Ana'],
          from: []
        }
      })
    ).toMatchObject({ do: 'go', place })
  }
  for (const id of ['prices', 'missing'])
    expect(decide(state, request('Kim'), use(id))).toEqual(denied)
  expect(decide(state, request('Ana'), use('prices'))).toEqual(denied)
})

it('5. Combines reader intersections and every origin, including through summaries', () => {
  const mixed = deriveItem(
    { id: 'summary', group: 'Office', place: 'lobby', readers: 'everyone' },
    [
      { ...item(prices), readers: ['Priya', 'Leo', 'Ana'] },
      { ...item(plan), readers: ['Priya', 'Ana', 'Sam'] }
    ]
  )
  expect(mixed.readers).toEqual(['Priya', 'Ana'])
  expect(decide(state, request(), { do: 'read', item: mixed })).toEqual(privateAnswer)
  expect(
    decide(state, request('Leo'), { do: 'read', item: { ...mixed, readers: 'everyone' } })
  ).toEqual(denied)
  expect(
    decide(state, request('Sam'), { do: 'read', item: { ...mixed, readers: 'everyone' } })
  ).toEqual(denied)
  expect(() =>
    deriveItem({ id: 'copy', group: 'elsewhere', readers: 'everyone' }, [mixed])
  ).toThrow()
})

it('6, 21. A personal role grant needs agreement to this join, even on the same stay', () => {
  const join = { ...design, stay: 'Kim', joinId: 'kd' }
  const added = { ...state, roles: [...state.roles, join] }
  expect(holdsRight(added, free, 'Kim')).toBe(false)
  expect(
    holdsRight(
      { ...replace({ ...free, agreed: [join] }), roles: added.roles },
      { ...free, agreed: [join] },
      'Kim'
    )
  ).toBe(true)
  expect(holdsRight(added, plan, 'Kim')).toBe(true)
  const q = request('Priya', 'Scout')
  expect(decide(state, q, use('free')).do).toBe('go')
  for (const roles of [[], [{ ...design, joinId: 'new' }]])
    expect(decide({ ...state, roles }, q, use('free'))).toEqual(denied)
})

it('14, 19. New owners and added readers get no earlier private history', () => {
  const handover = { ...state, groupOwner: 'Kim' }
  const q = request('Priya', 'Scout')
  expect(decide(handover, q, use('free'))).toEqual(denied)
  expect(
    decide({ ...replace({ ...free, groupOwner: 'Kim' }), groupOwner: 'Kim' }, q, use('free')).do
  ).toBe('go')
  const old: Item = {
    id: 'old',
    group: 'Office',
    place: 'side',
    readers: ['Priya', 'Ana'],
    from: []
  }
  const here = request('Priya', 'Team', 'side')
  expect(decide(state, here, { do: 'read', item: old }).do).toBe('go')
  const added = {
    ...state,
    places: state.places.map((p) =>
      p.id === 'side' ? { ...p, members: ['Priya', 'Kim'], version: 2 } : p
    )
  }
  expect(decide(added, here, send)).toEqual({ do: 'refuse', code: 'readers_changed' })
  for (const s of [added, handover]) {
    const fresh = { ...here, audienceVersion: s === added ? 2 : 1 }
    expect(decide(s, fresh, { do: 'read', item: old })).toMatchObject({ do: 'refuse' })
    expect(
      decide(s, fresh, {
        do: 'read',
        item: { ...old, id: 'new', readers: ['Priya', 'Kim', 'Ana'] }
      }).do
    ).toBe('go')
  }
})

it('16, 18, 20, 28. Rechecks every old resource on read and send, holds stale state, recovers on refresh', () => {
  for (const resource of ['A', 'B']) {
    const old = item(prices, resource)
    for (const [q, n] of [
      [request(), { do: 'read', item: old }],
      [request('Priya', 'Team', 'lobby', [old]), send]
    ] as const) {
      expect(decide({ ...state, current: false }, q, n)).toEqual({ do: 'hold' })
      expect(decide(state, q, n)).toEqual(privateAnswer)
      expect(decide({ ...state, roles: [] }, q, n)).toEqual(denied)
      expect(decide(replace({ ...prices, abilityVersion: 2 }), q, n)).toEqual(denied)
      expect(decide(replace({ ...prices, scope: ['A'] }), q, n)).toEqual(
        resource === 'A' ? privateAnswer : denied
      )
    }
  }
})

it('22, 24. A bot must participate itself. A named right ends with that membership', () => {
  const side = request('Ana', 'Team', 'side')
  expect(decide(state, side, send).do).toBe('go')
  expect(decide(state, request('Ana', 'Scout', 'side'), send)).toEqual(denied)
  const named = replace({ ...free, to: [{ person: 'Priya', stay: 'Priya' }] })
  expect(decide(named, request('Priya', 'Scout'), use('free')).do).toBe('go')
  const rejoined = {
    ...named,
    members: named.members.map((m) => (m.stay === 'Priya' ? { ...m, stay: 'new' } : m))
  }
  expect(decide(rejoined, request('new', 'Scout'), use('free'))).toEqual(denied)
  expect(decide(rejoined, request('new', 'Scout'), send).do).toBe('go')
})
