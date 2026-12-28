import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { digest, exactCall, type CalendarCall } from '../../../src/mms/groups/abilities/inputs'
import {
  decide, type Confirmation, type PolicyRequest, type PolicyState, type Step
} from '../../../src/mms/groups/permissions/decision'

it('matches both native pass_input_is_the_desktop_digest_of_the_call vectors', () => {
  expect(digest({
    ability: 'create_event', resource: 'Work calendar',
    input: { start: 1767225600000, end: 1767229200000, title: 'Plan “Q1” – café',
      invitees: ['ana@example.test', 'kim@example.test'] }
  })).toBe('a0f160fa160bd4365b870d1dead25418a2e649cabb53b5a9e37c1c143d25534f')
  expect(digest({
    ability: 'free_busy', resource: 'Work calendar',
    input: { start: 1767225600000, end: 1767830400000 }
  })).toBe('a72ae1672133ead091c0ca006a078c7d37edb9cb4f20c4f4ddd94de40e22298b')
})

// mousse-spaces-client/src/groups/handoff.rs at e0e3082: call(), chain(),
// confirmation() and steps_json(). The first wire link is NOT the desktop predecessor.
const ana = '01'.repeat(16)
const slip = {
  id: '02'.repeat(16), group: '04'.repeat(16), asker: ana, place: '05'.repeat(16),
  bot: '06'.repeat(16), question: '08'.repeat(16)
}
const target = '07'.repeat(16)
const link = '02'.repeat(32)
const request: PolicyRequest = {
  verified: true, session: 'group', slip, audienceVersion: 4, steps: [],
  read: [{ id: slip.question, group: slip.group, place: slip.place, readers: [ana], from: [], wordsBy: ana }]
}

// The Rust tests compute pass_input at runtime. Pin the bytes independently
// of both exactCall and stableStringify, including the title and recipients.
const event: CalendarCall = {
  ability: 'create_event', resource: 'work',
  input: { start: 1, end: 2, title: 'Plan', invitees: ['a@x.test'] }
}
const eventHash = createHash('sha256').update(
  '{"ability":"create_event","input":{"end":2,"invitees":["a@x.test"],"start":1,"title":"Plan"},"resource":"work"}'
).digest('hex')

// wake.rs signed_dispatch_has_the_desktop_shape supplies the passable control.
const free: CalendarCall = { ability: 'free_busy', resource: 'cal', input: { start: 1, end: 2 } }
const freeHash = createHash('sha256').update(
  '{"ability":"free_busy","input":{"end":2,"start":1},"resource":"cal"}'
).digest('hex')
const state: PolicyState = {
  current: true, group: slip.group, groupOwner: ana, now: 98, rightsVersion: 'r', sourceVersion: 's',
  members: [{ memberId: ana, stay: ana }], roles: [],
  places: [{ id: slip.place, kind: 'open', members: [ana], bots: [slip.bot, target], version: 4 }],
  bots: [slip.bot, target].map(id => ({ id, owner: ana, operators: [ana], paused: false })),
  abilities: [
    { bot: slip.bot, id: 'answer', version: 1, kind: 'answer' },
    { bot: target, id: 'free_busy', version: 1, kind: 'read', passable: true },
    { bot: target, id: 'create_event', version: 1, kind: 'act', passable: false, confirmWith: ana, external: 'send' }
  ],
  rights: [
    { id: 'a', bot: slip.bot, ability: 'answer', version: 1, abilityVersion: 1, to: ['everyone'], scope: [] },
    { id: 'f', bot: target, ability: 'free_busy', version: 1, abilityVersion: 1, to: ['everyone'], scope: ['cal', 'home'] },
    { id: 'e', bot: target, ability: 'create_event', version: 1, abilityVersion: 1, to: ['everyone'], scope: ['work'] }
  ]
}

function confirmation({ ability, resource }: CalendarCall, input: string): Confirmation {
  return {
    by: ana, request: slip.id, step: slip.id, do: 'pass', bot: target, ability, resource, input,
    receivers: [ana], audienceVersion: 4, rightsVersion: 'r', sourceVersion: 's', expires: 99
  }
}
const yes = confirmation(free, freeHash)
const step = {
  id: link, previous: slip.id, kind: 'pass', to: target, ability: 'free_busy',
  resource: 'cal', input: freeHash, confirmed: [yes]
} satisfies Step
const received = { ...request, steps: [step] }
const use = { do: 'use', ability: 'free_busy', resource: 'cal', input: freeHash } as const

it('binds the whole Rust event call, but the native catalogue does not allow passing it', () => {
  expect(digest(exactCall(event))).toBe(eventHash)
  const confirmed = [confirmation(event, eventHash)]
  const pass = { ability: event.ability, resource: event.resource, input: eventHash, confirmed }
  expect(decide(state, request, { ...pass, do: 'pass', to: target }).do).toBe('refuse')
  expect(decide(state, { ...request, steps: [{ ...step, ...pass }] }, {
    do: 'act', ability: event.ability, resource: event.resource, input: eventHash
  }).do).toBe('refuse')
})

it('keeps the handoff confirmation separate from consent to act at the new link', () => {
  // Isolate the proof rules under an explicit test grant. The real catalogue
  // refusal above would otherwise mask every error in the event confirmation.
  const optedIn = {
    ...state,
    abilities: state.abilities.map(a => a.id === 'create_event' ? { ...a, passable: true } : a)
  }
  const proof = confirmation(event, eventHash)
  const call = { ability: event.ability, resource: event.resource, input: eventHash }
  const forwarded = { ...step, ...call, confirmed: [proof] }
  const job = { ...request, steps: [forwarded] }
  const act = { ...call, do: 'act' } as const
  expect(decide(optedIn, job, { ...act, confirmed: [proof] })).toEqual({
    do: 'ask', what: 'action', approver: ana
  })
  const consent: Confirmation = { ...proof, do: 'act', step: link, receivers: [] }
  expect(decide(optedIn, job, { ...act, confirmed: [consent] }).do).toBe('go')
  const stale = { ...forwarded, confirmed: [{ ...proof, step: link }] }
  expect(decide(optedIn, { ...request, steps: [stale] }, { ...act, confirmed: [consent] }).do).toBe('refuse')
})

it('projects the first pass against slip.id and keeps the resource name and exact call digest', () => {
  expect(digest(exactCall(free))).toBe(freeHash)
  expect(decide(state, received, use).do).toBe('go')
  const wireLink = '01'.repeat(32)
  expect(decide(state, { ...request, steps: [{ ...step, previous: wireLink }] }, use).do).toBe('refuse')
  // Both calendars are in scope. Only the signed one is usable for this step.
  expect(decide(state, received, { ...use, resource: 'home' }).do).toBe('refuse')
  expect(decide(state, received, { ...use, input: eventHash }).do).toBe('refuse')
})

it('asks only at the sender and refuses missing, stale or mismatched pass proofs at the receiver', () => {
  const pass = { ...use, do: 'pass', to: target } as const
  expect(decide(state, request, { ...pass, confirmed: [yes] }).do).toBe('go')
  for (const change of [
    { step: link }, { request: link }, { bot: slip.bot }, { resource: 'home' },
    { ability: 'create_event' }, { input: eventHash }, { receivers: [] },
    { audienceVersion: 3 }, { rightsVersion: 'old' }, { sourceVersion: 'old' }, { expires: 98 }, undefined
  ]) {
    const confirmed = change ? [{ ...yes, ...change }] : []
    expect(decide(state, request, { ...pass, confirmed })).toEqual({
      do: 'ask', approver: ana, what: 'passing on'
    })
    expect(decide(state, { ...request, steps: [{ ...step, confirmed }] }, use).do).toBe('refuse')
  }
  expect(decide({ ...state, current: false }, received, use).do).toBe('hold')
  expect(decide({ ...state, now: 99 }, received, use).do).toBe('refuse')
  expect(decide({ ...state, rights: state.rights.filter(r => r.ability !== 'free_busy') }, received, use).do).toBe('refuse')
  expect(decide(state, received, use).do).toBe('go')
})
