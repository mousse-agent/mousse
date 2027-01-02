/**
 * The check-ins of a Group setup: the owner's card says all that will be posted, and exactly that is scheduled.
 * Inputs: plans with something missing, unknown, doubled or in a circle, a step repeated after a lost answer, a yes that
 * ended, and a refusal of the Group.
 */
import { describe, expect, it } from 'vitest'
import { createCheckinsSection } from '../../../src/mms/groups/checkins/section'
import type { SetupStepRun } from '../../../src/mms/groups/setup/section'
import { DomainRpcError } from '../../../src/mms/protocol/domainRegistry'

const when = { days: [1, 2, 3, 4, 5], time: '09:00', timeZone: 'UTC' }
const model = { instanceId: 'pi', model: 'chat' }
const plan = {
  group: { name: 'Company' },
  channels: [{ key: 'lead', name: 'lead' }, { key: 'design', name: 'design' }, { key: 'site', name: 'site' }],
  bots: [{ key: 'lead', mousseBotId: 'bot-1', channel: 'design', about: 'Leads design' }]
}
const checkin = { key: 'morning', bot: 'lead', text: ' What is blocked? ', when }
const rollup = { key: 'up', from: ['design', 'site'], to: 'lead', model, when: { ...when, time: '10:00' } }
const names = { channel: (key: string) => key, bot: () => 'Dora' }

function section(answer: (still?: () => boolean) => unknown = () => ({ id: 'x' })) {
  const saved: Record<string, unknown>[] = []
  const save = async (change: unknown, still?: () => boolean) => {
    saved.push(change as Record<string, unknown>)
    return (await answer(still)) as { id: string }
  }
  return { saved, ...createCheckinsSection({ schedules: { save, saveRollup: save, modelName: (route) => (route.model === 'chat' ? 'Chat model' : undefined) } }) }
}
const at = (opId: string): SetupStepRun => ({
  account: 'local', groupId: 'g', mousseBotId: 'lead', memberId: 'm', opId, signal: new AbortController().signal, still: () => true,
  channelId: (key) => 'id-' + key, botId: (key) => 'id-' + key
})

it('shows every repeated post as something the owner grants, with its channels, its words, its time and its model', () => {
  const { read, lines } = section()
  const shown = lines(read({ checkins: [checkin], rollups: [rollup] }, plan), names)
  expect(shown.every((line) => line.grants)).toBe(true)
  for (const part of ['Monday to Friday', '09:00', 'UTC', 'Dora', '#design', 'your message', '“What is blocked?”']) expect(shown[0]!.text).toContain(part)
  for (const part of ['10:00', '#design, #site', 'in #lead', 'Chat model']) expect(shown[1]!.text).toContain(part)
})

it('schedules exactly that, and a repeated step is the same request', async () => {
  const { read, steps, saved } = section()
  const [first, second] = steps(read({ checkins: [checkin], rollups: [rollup] }, plan), names)
  await first!.run(at('op1'))
  await first!.run(at('op1'))
  await second!.run(at('op2'))
  const place = { groupId: 'g', memberId: 'm', account: 'local' }
  expect(saved[0]).toEqual({ ...place, channelId: 'id-design', opId: 'op1', botId: 'id-lead', text: 'What is blocked?', when })
  expect(saved[1]).toEqual(saved[0])
  expect(saved[2]).toEqual({ ...place, channelId: 'id-lead', opId: 'op2', from: ['id-design', 'id-site'], ...model, when: rollup.when })
})

it.each([
  ['a right-to-left override', 'Ship it\u202Egnihton'],
  ['a word joiner', 'Post\u2060 this'],
  ['a soft hyphen', 'in\u00ADvisible'],
  ['a control character', 'line\u0007bell'],
  ['a private-use character', 'odd \uE000'],
  ['a mark no character has yet', 'odd \u0378']
])('refuses check-in words with %s, which the card could not show as they are', (_, text) => {
  expect(() => section().read({ checkins: [{ ...checkin, text }] }, plan)).toThrow(/must be plain text/)
})

it('keeps check-in words on several lines and emoji made of joined characters', () => {
  const text = 'What is blocked?\nAnd who waits \u{1F469}\u200D\u{1F4BB}'
  expect(section().read({ checkins: [{ ...checkin, text }] }, plan).checkins[0]!.text).toBe(text)
})

it.each([['withdrawn', 'cannot_check'], ['unprotected', 'cannot_check'], ['offline', 'offline'], ['schedule_refused', 'schedule_refused']])(
  'a step that ends with %s ends the setup’s step with %s', async (code, told) => {
    const { read, steps } = section(() => { throw new DomainRpcError(code, code) })
    await expect(steps(read({ checkins: [checkin] }, plan), names)[0]!.run(at('op'))).rejects.toMatchObject({ code: told })
  })

it('hands on whether the owner’s yes still holds', async () => {
  let asked: boolean | undefined
  const { read, steps } = section((still) => { asked = still?.() })
  await steps(read({ rollups: [rollup] }, plan), names)[0]!.run({ ...at('op'), still: () => false })
  expect(asked).toBe(false)
})

describe('where summaries of other channels can not be posted', () => {
  const both = { checkins: [checkin], rollups: [rollup] }
  it('a new plan can have check-ins alone, and is not offered the rest', () => {
    const own = section().offering!({ reads: true, sums: false, work: false }, true)
    expect(JSON.stringify(own.schema)).not.toContain('rollups')
    expect(() => own.read(both, plan)).toThrow(/Leave out rollups/)
    expect(own.steps(own.read({ checkins: [checkin] }, plan), names).map(({ id }) => id)).toEqual(['checkin:morning'])
  })

  it('one from before says what is left out, and has no step for it', () => {
    const own = section().offering!({ reads: true, sums: false, work: false }, false)
    // Its heading is part of what was agreed to, also for a card of check-ins alone.
    expect(own.title).toBe(section().title)
    const part = own.read(both, plan)
    expect(own.steps(part, names).map(({ id }) => id)).toEqual(['checkin:morning'])
    const left = own.lines(part, names).at(-1)!
    expect(left.text).toMatch(/^Left out: no summary of #design, #site is posted in #lead/)
    expect(left.grants).toBeUndefined()
  })

  it('and nothing changes where they can', () => {
    const own = section()
    expect(own.offering!({ reads: false, sums: true, work: false }, true).steps(own.read(both, plan), names)).toHaveLength(2)
  })
})

describe('a plan that is refused, with what to fix', () => {
  it.each<[string, unknown, RegExp]>([
    ['nothing in it', {}, /at least one/],
    ['something unknown', { checkins: [{ ...checkin, everyone: true }] }, /can only have/],
    ['a bot that is not in the plan', { checkins: [{ ...checkin, bot: 'other' }] }, /"other"/],
    ['no words', { checkins: [{ ...checkin, text: ' ' }] }, /empty/],
    ['a time that is none', { checkins: [{ ...checkin, when: { ...when, time: '9' } }] }, /09:00/],
    ['a key used twice', { checkins: [checkin], rollups: [{ ...rollup, key: 'morning' }] }, /key morning/],
    ['a channel that is not in the plan', { rollups: [{ ...rollup, from: ['sales'] }] }, /"sales"/],
    ['no channel to sum up', { rollups: [{ ...rollup, from: [] }] }, /1 to 16/],
    ['a model that can’t be used', { rollups: [{ ...rollup, model: { ...model, model: 'gone' } }] }, /model/],
    ['a channel that sums up itself', { rollups: [{ ...rollup, from: ['lead'] }] }, /circle/],
    ['a circle', { rollups: [rollup, { ...rollup, key: 'down', from: ['lead'], to: 'site' }] }, /circle/]
  ])('%s', (_, part, words) => {
    expect(() => section().read(part, plan)).toThrow(words)
  })

  it('but departments may report up in steps', () => {
    const { read } = section()
    expect(read({ rollups: [{ ...rollup, from: ['site'], to: 'design' }, { ...rollup, key: 'top', from: ['design'] }] }, plan).rollups).toHaveLength(2)
  })
})
