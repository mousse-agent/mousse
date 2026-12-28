import { expect, it } from 'vitest'
import {
  canAskGroupBot,
  canSeeActivity,
  draftNotice,
  canChangePolicy,
  decide,
  deriveItem,
  holdsRight,
  type PolicyState,
  type PolicyRequest,
  type Right,
  type Item,
  type Next,
  type Confirmation,
  type Step,
  type Approval
} from '../../../src/mms/groups/permissions/decision'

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

const question = request('Priya', 'Scout', 'chat')
const session: PolicyRequest = { ...question, session: 'draft' }
const once: Approval = {
  group: 'Office',
  request: 'slip',
  by: 'Sam',
  mode: 'once',
  bot: 'Scout',
  question: 'Thursday?',
  content: 'yes',
  place: 'chat',
  readers: ['Priya', 'Ana', 'Sam'],
  bots: ['Scout'],
  rightsVersion: 'v1',
  sourceVersion: 's1',
  issued: 90,
  expires: 110,
  active: true
}
const approvalNeeded = { do: 'ask', what: 'answer', approver: 'Sam' }
function approved(approval: Approval, s = state, q = session) {
  return decide(s, q, { do: 'send', content: 'yes', approval })
}

it('7. A signed Once survives departures only, never an addition or a changed commitment', () => {
  expect(approved(once).do).toBe('go')
  const larger = { ...once, readers: [...once.readers, 'Leo'] }
  expect(approved(larger).do).toBe('go')
  const added = {
    ...state,
    places: state.places.map((p) =>
      p.id === 'chat' ? { ...p, members: ['Priya', 'Kim'], version: 2 } : p
    )
  }
  expect(approved(once, added)).toEqual({ do: 'refuse', code: 'readers_changed' })
  const fresh = { ...session, audienceVersion: 2 }
  expect(approved(once, added, fresh)).toEqual(approvalNeeded)
  expect(approved({ ...once, readers: [...once.readers, 'Kim'] }, added, fresh).do).toBe('go')
  for (const change of [
    { by: 'Kim' },
    { group: 'Elsewhere' },
    { request: 'other' },
    { bot: 'Team' },
    { place: 'room' },
    { active: false },
    { bots: [] },
    { rightsVersion: 'old' },
    { sourceVersion: 'old' },
    { issued: 101 },
    { expires: 100 },
    { expires: 86400091 }
  ]) {
    expect(approved({ ...once, ...change })).toEqual(approvalNeeded)
  }
  expect(approved(once, { ...state, roles: [] })).toEqual(denied)
  expect(approved(once, state, { ...session, read: [item(prices)] })).toEqual({
    do: 'refuse',
    code: 'other_reader_not_allowed'
  })
})

it('8, 9. Today repeats only the first question and exact answer, to unchanged readers, until expiry', () => {
  const today: Approval = { ...once, mode: 'today' }
  const repeat = { ...session, slip: { ...session.slip, id: 'repeat' } }
  expect(approved(today, state, repeat)).toMatchObject({ do: 'go', quote: 'Thursday?' })
  expect(
    approved(today, state, { ...repeat, slip: { ...repeat.slip, question: 'Did you sign?' } })
  ).toEqual(approvalNeeded)
  expect(approved({ ...today, content: 'at the clinic' })).toEqual(approvalNeeded)
  expect(approved({ ...today, readers: [...today.readers, 'Leo'] })).toEqual(approvalNeeded)
  expect(approved(today, { ...state, now: 109 }).do).toBe('go')
  expect(approved(today, { ...state, now: 110 })).toEqual(approvalNeeded)
})

it('12. Draft failures reveal nothing until the owner closes the card or time runs out', () => {
  for (const result of ['away', 'rejected', 'not_found', 'failed', 'too_long'] as const) {
    expect(draftNotice(result, 99, 100)).toBe(
      result === 'rejected' ? 'no_answer' : 'waiting_for_owner'
    )
    expect(draftNotice(result, 100, 100)).toBe('no_answer')
  }
})

it('15, 23. Only a direct private draft may use unlabelled owner memory, never a former Group note', () => {
  const start: Next = { do: 'draft', question: 'Thursday?' }
  expect(decide(state, question, start).do).toBe('go')
  expect(
    decide(
      state,
      { ...question, steps: [{ kind: 'steer', by: 'Sam', id: 's', previous: 'slip' }] },
      start
    )
  ).toEqual(denied)
  expect(decide(state, request('Kim', 'Scout'), start)).toEqual(denied)
  const legacy: Next = { do: 'memory', owner: 'Sam', source: 'personal' }
  expect(decide(state, question, legacy)).toEqual(denied)
  expect(decide(state, session, legacy)).toMatchObject({ do: 'go', readers: ['Sam'] })
  expect(decide(state, session, { ...legacy, source: 'former_group' })).toEqual(denied)
  expect(decide(state, session, { ...legacy, owner: 'Leo' })).toEqual(denied)
  expect(decide(state, session, use('free'))).toEqual(denied)
  expect(decide(state, session, send)).toEqual(approvalNeeded)
  expect(decide(state, { ...session, read: [{ ...item(prices), group: 'Other' }] }, send)).toEqual(
    denied
  )
  const solo = {
    ...state,
    groupOwner: 'Sam',
    rights: state.rights.map((r) => ({ ...r, groupOwner: 'Sam' })),
    places: state.places.map((p) => ({ ...p, members: ['Sam'] }))
  }
  expect(decide(solo, { ...request('Sam', 'Scout', 'chat'), session: 'draft' }, send).do).toBe('go')
  expect(decide(solo, { ...request('Sam', 'Scout', 'lobby'), session: 'draft' }, send)).toEqual(
    approvalNeeded
  )
})

it('17, 26. Policy changes need a real human gesture. Bot usage belongs to the relevant owner', () => {
  const gesture = {
    by: 'Sam',
    signedPress: true,
    via: 'app',
    what: 'approval',
    bot: 'Scout'
  } as const
  expect(canChangePolicy(state, gesture)).toBe(true)
  expect(canChangePolicy(state, { ...gesture, by: 'Ana' })).toBe(false)
  for (const via of ['bot', 'command', 'automation'] as const)
    expect(canChangePolicy(state, { ...gesture, via })).toBe(false)
  expect(canChangePolicy(state, { ...gesture, signedPress: false })).toBe(false)
  expect(canChangePolicy(state, { ...gesture, what: 'roles', by: 'Ana' })).toBe(true)
  expect(canChangePolicy(state, { ...gesture, what: 'roles' })).toBe(false)
  expect(canSeeActivity(state, 'Team', 'Ana')).toBe(true)
  expect(canSeeActivity(state, 'Team', 'Kim')).toBe(false)
  expect(canSeeActivity(state, 'Scout', 'Sam')).toBe(true)
  expect(canSeeActivity(state, 'Scout', 'Ana')).toBe(false)
})

const pass: Next = { do: 'pass', ability: 'free', to: 'Scout', resource: 'A', input: 'dates' }
const via = request('Priya', 'LeoBot')
const viaPrivate = request('Priya', 'LeoBot', 'talk')
const both = replace({ ...free, to: [{ role: 'Design' }, { person: 'Leo', stay: 'Leo' }] })
const confirm: Confirmation = {
  do: 'pass',
  request: 'slip',
  step: 'slip',
  by: 'Priya',
  bot: 'Scout',
  input: 'dates',
  ability: 'free',
  resource: 'A',
  receivers: ['Ana', 'Sam'],
  audienceVersion: 1,
  rightsVersion: 'v1',
  sourceVersion: 's1',
  expires: 101
}
const steer: Step = { kind: 'steer', by: 'Kim', id: 's', previous: 'slip' }
const hop: Step = {
  kind: 'pass',
  to: 'Scout',
  ability: 'free',
  input: 'dates',
  resource: 'A',
  previous: 'slip',
  id: 'hop'
}
const act: Next = { do: 'act', ability: 'deploy', resource: 'A', input: 'release' }
const yes: Confirmation = {
  ...confirm,
  do: 'act',
  by: 'Leo',
  ability: 'deploy',
  input: 'release',
  bot: 'Team',
  receivers: []
}
const ask = { do: 'ask', approver: 'Leo', what: 'action' }

it('3, 4, 25. The asker, steering people and forwarding owners each need the right, at both ends', () => {
  for (const [s, q] of [
    [both, request('Kim', 'LeoBot')],
    [state, via],
    [both, { ...via, steps: [steer] }]
  ] as const) {
    expect(decide(s, q, pass).do).toBe('refuse')
    const last = { ...hop, previous: q.steps.at(-1)?.id ?? 'slip' }
    expect(decide(s, { ...q, steps: [...q.steps, last] }, use('free')).do).toBe('refuse')
  }
  expect(decide(both, via, pass)).toMatchObject({ do: 'go', readers: ['Sam', 'Ana'] })
  expect(decide(both, { ...via, steps: [hop] }, use('free')).do).toBe('go')
  expect(decide(both, via, { ...pass, ability: 'notes' })).toEqual(denied)
  expect(decide(both, { ...via, steps: [hop] }, { do: 'draft', question: 'Thursday?' })).toEqual(
    denied
  )
})

it('10, 11. An outside instruction needs confirmation. Steering without a right defeats even a signed yes', () => {
  const leo = request('Leo')
  const web: Item = { id: 'page', group: 'Office', readers: 'everyone', from: [] }
  const after = { ...leo, read: [web] }
  expect(decide(state, leo, act).do).toBe('go')
  expect(decide(state, { ...leo, read: [{ ...web, wordsBy: 'Leo' }] }, act).do).toBe('go')
  expect(decide(state, after, act)).toEqual(ask)
  expect(decide(state, after, { ...act, confirmed: [yes] }).do).toBe('go')
  expect(decide(state, after, { ...act, input: 'other', confirmed: [yes] })).toEqual(ask)
  expect(
    decide(state, { ...leo, steps: [steer] }, { ...act, confirmed: [{ ...yes, step: 's' }] })
  ).toEqual({ do: 'refuse', code: 'steered_without_right' })
  expect(decide(state, request('Kim'), { ...act, confirmed: [{ ...yes, by: 'Kim' }] })).toEqual(
    denied
  )
  expect(decide(state, leo, use('deploy'))).toEqual(denied)
  expect(decide(state, leo, { ...act, ability: 'prices' })).toEqual(denied)
  const needsOwner = {
    ...state,
    abilities: state.abilities.map((a) => (a.id === 'deploy' ? { ...a, confirmWith: 'Ana' } : a))
  }
  expect(decide(needsOwner, after, { ...act, confirmed: [yes] })).toEqual({
    do: 'ask',
    what: 'action',
    approver: 'Ana'
  })
  expect(decide(needsOwner, after, { ...act, confirmed: [yes, { ...yes, by: 'Ana' }] }).do).toBe(
    'go'
  )
})

it('10. Restricted work loses web access and an outside send requires exact confirmation', () => {
  const leo = request('Leo', 'Team', 'lobby', [item(prices)])
  const web = {
    ...state,
    abilities: state.abilities.map((a) =>
      a.id === 'prices' ? { ...a, external: 'web' as const } : a
    )
  }
  expect(decide(web, leo, use('prices'))).toEqual(denied)
  expect(decide(web, request('Leo'), use('prices')).do).toBe('go')
  const mail = {
    ...state,
    abilities: state.abilities.map((a) =>
      a.id === 'deploy' ? { ...a, external: 'send' as const } : a
    )
  }
  expect(decide(mail, request('Leo'), act)).toEqual(ask)
  expect(decide(mail, leo, { ...act, confirmed: [yes] }).do).toBe('go')
})

it('27. Check the exact handoff and its receivers again at the far end', () => {
  const askPass = { do: 'ask', approver: 'Priya', what: 'passing on' }
  expect(decide(both, viaPrivate, pass)).toEqual(askPass)
  expect(decide(both, viaPrivate, { ...pass, confirmed: [confirm] })).toMatchObject({
    do: 'go',
    readers: ['Sam', 'Ana']
  })
  for (const change of [
    { by: 'Leo' },
    { step: 'old' },
    { request: 'old' },
    { expires: 100 },
    { receivers: ['Sam'] },
    { input: 'other' },
    { bot: 'Team' },
    { resource: 'B' },
    { rightsVersion: 'old' },
    { audienceVersion: 0 },
    { sourceVersion: 'old' }
  ]) {
    const confirmed = [{ ...confirm, ...change }]
    expect(decide(both, viaPrivate, { ...pass, confirmed })).toEqual(askPass)
    expect(decide(both, { ...viaPrivate, steps: [{ ...hop, confirmed }] }, use('free'))).toEqual(
      denied
    )
  }
  const received = { ...viaPrivate, steps: [{ ...hop, confirmed: [confirm] }] }
  expect(decide(both, received, use('free')).do).toBe('go')
  expect(
    decide(both, received, { do: 'use', ability: 'free', resource: 'B', input: 'dates' })
  ).toEqual(denied)
  expect(decide(both, received, send)).toEqual(denied)
})

it('29. A receiving operator cannot be confirmed past an origin or private channel boundary', () => {
  const q = { ...viaPrivate, read: [item(prices)] }
  const passPrices: Next = { ...pass, to: 'Team', ability: 'prices' }
  const confirmed = { ...confirm, bot: 'Team', ability: 'prices', receivers: ['Ana'] }
  expect(decide(state, q, { ...passPrices, confirmed: [confirmed] }).do).toBe('go')
  const changed = {
    ...state,
    bots: state.bots.map((b) => (b.id === 'Team' ? { ...b, operators: ['Kim'] } : b))
  }
  expect(
    decide(changed, q, { ...passPrices, confirmed: [{ ...confirmed, receivers: ['Kim', 'Ana'] }] })
      .do
  ).toBe('refuse')
  const room = request('Priya', 'Team', 'room', [
    { group: 'Office', place: 'room', id: 'm', from: [], readers: ['Ana', 'Priya', 'Leo'] }
  ])
  expect(decide(both, room, { ...pass, confirmed: [confirm] }).do).toBe('refuse')
  expect(
    decide(
      {
        ...both,
        bots: both.bots.map((b) => (b.id === 'Scout' ? { ...b, operators: undefined } : b))
      },
      via,
      pass
    )
  ).toEqual({ do: 'hold' })
})

it('Reject broken, repeated, unsigned or overlong chains. A legal second hop still works', () => {
  const extended = {
    ...both,
    bots: [...both.bots, { id: 'Fourth', paused: false, operators: ['Ana'] }],
    abilities: [
      ...both.abilities,
      { bot: 'Fourth', id: 'status', version: 1, kind: 'read' as const, passable: true },
      { bot: 'Team', id: 'status', version: 1, kind: 'read' as const, passable: true }
    ],
    rights: [...both.rights, grant('Team', 'status'), grant('Fourth', 'status')]
  }
  const status: Next = { ...pass, to: 'Team', ability: 'status' }
  const second: Step = { ...hop, to: 'Team', ability: 'status', previous: 'hop', id: 'two' }
  expect(decide(extended, { ...via, steps: [hop] }, status).do).toBe('go')
  expect(decide(extended, { ...via, steps: [hop, second] }, use('status')).do).toBe('go')
  expect(decide(extended, { ...via, steps: [hop] }, { ...status, to: 'Fourth' }).do).toBe('go')
  expect(decide(extended, { ...via, steps: [hop, second] }, { ...status, to: 'Fourth' })).toEqual(
    denied
  )
  for (const step of [
    { ...hop, previous: 'wrong' },
    { ...hop, id: 'slip' },
    { ...hop, to: 'LeoBot' }
  ]) {
    expect(decide(extended, { ...via, steps: [step] }, use('free'))).toEqual(denied)
  }
  expect(decide(extended, { ...via, verified: false }, pass)).toEqual(denied)
  expect(decide(extended, { ...via, verified: false }, { ...pass, to: 'LeoBot' })).toEqual(denied)
  expect(decide(extended, { ...via, steps: [hop] }, pass)).toEqual(denied)
})

it('29. Even an unrestricted target must not receive a fact its operator cannot read', () => {
  const operator = {
    ...state,
    bots: state.bots.map((b) => (b.id === 'Team' ? { ...b, operators: ['Kim'] } : b)),
    abilities: [
      ...state.abilities,
      { bot: 'Team', id: 'status', version: 1, kind: 'read' as const, passable: true }
    ],
    rights: [...state.rights, grant('Team', 'status')]
  }
  const confirmed = [{ ...confirm, bot: 'Team', ability: 'status', receivers: ['Ana', 'Kim'] }]
  const toTeam: Next = { ...pass, to: 'Team', ability: 'status', confirmed }
  expect(decide(operator, viaPrivate, toTeam).do).toBe('go')
  expect(decide(operator, { ...viaPrivate, read: [item(prices)] }, toTeam)).toEqual(denied)
})

it('27. Confirmed private input crosses the boundary without authorizing unrelated private messages', () => {
  const original: Item = {
    group: 'Office',
    place: 'talk',
    id: 'Thursday?',
    wordsBy: 'Priya',
    readers: ['Priya', 'Leo', 'Ana'],
    from: []
  }
  const q = { ...viaPrivate, read: [original] }
  const confirmed = [confirm]
  expect(decide(both, q, { ...pass, confirmed }).do).toBe('go')
  expect(decide(both, { ...q, steps: [{ ...hop, confirmed }] }, use('free')).do).toBe('go')
  expect(
    decide(both, { ...q, read: [{ ...original, id: 'earlier' }] }, { ...pass, confirmed })
  ).toEqual(denied)
})

it('A derived Group note cannot lose its conversation or launder it into a different channel', () => {
  const message: Item = {
    group: 'Office',
    place: 'room',
    id: 'm',
    readers: ['Leo', 'Priya', 'Ana'],
    from: []
  }
  const note = { group: 'Office', id: 'note', readers: 'everyone' as const }
  expect(deriveItem({ ...note, place: 'room' }, [message]).place).toBe('room')
  expect(() => deriveItem(note, [message])).toThrow()
  expect(() => deriveItem({ ...note, place: 'lobby' }, [message])).toThrow()
})

it('Incomplete or ambiguous authority never authorizes a read. A refreshed grant restores it', () => {
  for (const change of [{ rightsVersion: '' }, { sourceVersion: '' }, { groupOwner: '' }]) {
    const incomplete = { ...state, ...change }
    expect(decide(incomplete, request(), use('prices'))).toEqual({ do: 'hold' })
    expect(holdsRight(incomplete, prices, 'Priya')).toBe(false)
  }
  expect(decide({ ...state, rights: [...state.rights, prices] }, request(), use('prices'))).toEqual(
    denied
  )
  const upgraded = {
    ...state,
    abilities: state.abilities.map((a) => (a.id === 'prices' ? { ...a, version: 2 } : a))
  }
  expect(decide(upgraded, request(), use('prices'))).toEqual(denied)
  const restored = {
    ...upgraded,
    rights: replace({ ...prices, version: 2, abilityVersion: 2 }).rights
  }
  expect(decide(restored, request(), use('prices'))).toEqual(privateAnswer)
  expect(holdsRight(restored, prices, 'Priya')).toBe(false)
})

it('A private channel cannot show a confirmation to an outside resource owner', () => {
  const leo = request('Leo', 'Team', 'room')
  function actionFor(owner: string) {
    return decide(
      {
        ...state,
        abilities: state.abilities.map((a) =>
          a.id === 'deploy' ? { ...a, confirmWith: owner } : a
        )
      },
      leo,
      act
    )
  }
  expect(actionFor('Priya')).toEqual({ do: 'ask', what: 'action', approver: 'Priya' })
  expect(actionFor('Kim')).toEqual(denied)
})

it('An opted-in structured action still requires its own authorization after a signed handoff', () => {
  const toTeam: Next = { ...pass, ability: 'deploy', to: 'Team', input: 'release' }
  const step: Step = { ...hop, ability: 'deploy', to: 'Team', input: 'release' }
  const q = { ...via, steps: [step] }
  expect(decide(state, via, toTeam).do).toBe('go')
  expect(decide(state, q, act)).toEqual({ do: 'ask', what: 'action', approver: 'Priya' })
  const approvedAction: Next = { ...act, confirmed: [{ ...yes, by: 'Priya', step: 'hop' }] }
  expect(decide(state, q, approvedAction).do).toBe('go')
  expect(decide({ ...state, roles: [finance] }, q, approvedAction)).toEqual(denied)
})
