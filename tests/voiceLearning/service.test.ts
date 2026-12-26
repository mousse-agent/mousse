/**
 * When Voice Learning reads and sends, and what it keeps. Inputs: off, on without a model, on with one; a model that is
 * gone, fails, or answers nonsense; a change or a removal while the model is being asked; a stale change; a restart;
 * a file that cannot be read; a thread that cannot be read for a while; words that waited in the queue; more than one
 * day's words.
 */
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { oneDay, type Collected, type ConversationMessage } from '../../src/mms/voiceLearning/conversations'
import { VoiceLearningRefusal, VoiceLearningService, type VoiceLearningDeps } from '../../src/mms/voiceLearning/VoiceLearningService'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const MODEL = { providerId: 'p1', modelId: 'small', label: 'Small', providerLabel: 'One' }
const OTHER = { providerId: 'p2', modelId: 'big', label: 'Big', providerLabel: 'Two' }

let home: string
let now: number
let models: typeof MODEL[]
let said: ConversationMessage[]
let asked: Array<{ model: string; prompt: string }>
let ask: VoiceLearningDeps['ask']
let unread: boolean
let collected: ((after: string, behind: Readonly<Record<string, string>>) => Collected) | undefined

const at = (ms: number) => new Date(ms).toISOString()
const open = () => new VoiceLearningService({
  homeDir: home,
  now: () => now,
  models: () => models,
  collect: async (after, behind): Promise<Collected> => {
    if (collected) return collected(after, behind)
    const from = behind.t ?? after
    return unread ? { conversations: [], behind: { t: from } } : { conversations: [{ id: 't', after: from, messages: said }], behind: {} }
  },
  ask: (model, system, prompt, signal) => {
    asked.push({ model: model.modelId, prompt })
    return ask(model, system, prompt, signal)
  }
})
/** A minute later, the person says `text`, corrects it, and says something the model is asked about too. */
const say = (text: string, corrected: string) => {
  now += 60_000
  said.push({ at: at(now), from: 'person', text, spoken: true }, { at: at(now + 1_000), from: 'person', text: corrected, spoken: true }, { at: at(now + 2_000), from: 'person', text: 'Close it', spoken: true })
}
/** A model that finds nothing: "I said Mousse" is learned without it, once its request went through. */
const findsNothing: VoiceLearningDeps['ask'] = async () => '{"corrections":[]}'
const turnOn = (service: VoiceLearningService) => service.set({ revision: service.state().revision, enabled: true, model: { providerId: 'p1', modelId: 'small' } })
const MOUSSE = [{ term: 'Mousse', soundsLike: ['moose'] }]

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mousse-voice-learning-'))
  now = Date.parse('2026-12-26T10:00:00.000Z')
  models = [MODEL, OTHER]
  said = []
  asked = []
  ask = findsNothing
  unread = false
  collected = undefined
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe('Voice Learning', () => {
  it('sends nothing while off or without a model, and never what was said before both were chosen', async () => {
    const service = open()
    say('Open moose', 'I said Mousse')
    now += DAY
    await service.runDue()
    service.set({ revision: 0, enabled: true })
    now += DAY
    await service.runDue()
    turnOn(service)
    now += DAY
    await service.runDue()
    expect(asked).toEqual([])
    expect(service.state()).toMatchObject({ enabled: true, model: { modelId: 'small' } })
  })

  it('asks the chosen model once a day, uses what it learned only while on, and keeps it across a restart', async () => {
    const service = open()
    turnOn(service)
    say('Open moose', 'I said Mousse')
    now += HOUR
    await service.runDue()
    expect(asked).toEqual([])
    now += DAY
    await service.runDue()
    await service.runDue()
    expect(asked.map((each) => each.model)).toEqual(['small'])
    expect(service.activeTerms()).toEqual(MOUSSE)

    now += DAY
    await service.runDue()
    expect(asked).toHaveLength(1)

    const again = open()
    expect(again.activeTerms()).toEqual(MOUSSE)
    again.set({ revision: again.state().revision, enabled: false })
    expect(again.activeTerms()).toEqual([])
    expect(again.learned()).toEqual(MOUSSE)
  })

  it('never uses another model when the chosen one is gone, and learns from the same words once it is back', async () => {
    const service = open()
    turnOn(service)
    say('Open moose', 'I said Mousse')
    models = [OTHER]
    now += DAY
    await service.runDue()
    expect(asked).toEqual([])
    expect(service.state().model).toMatchObject({ modelId: 'small', label: 'Small' })
    models = [MODEL, OTHER]
    now += 7 * HOUR
    await service.runDue()
    expect(service.activeTerms()).toEqual(MOUSSE)
  })

  it('tries the same words again after a failed request, and only the next day after an answer that made no sense', async () => {
    const service = open()
    turnOn(service)
    say('Open moose', 'I said Mousse')
    ask = async () => { throw new Error('offline') }
    now += DAY
    await service.runDue()
    ask = async () => 'Sorry, no.'
    now += 7 * HOUR
    await service.runDue()
    ask = findsNothing
    now += 7 * HOUR
    await service.runDue()
    expect(asked).toHaveLength(2)
    now += DAY
    await service.runDue()
    expect(asked).toHaveLength(3)
    expect(service.activeTerms()).toEqual(MOUSSE)
  })

  it.each([
    ['it is turned off', (service: VoiceLearningService) => service.set({ revision: service.state().revision, enabled: false })],
    ['another model is chosen', (service: VoiceLearningService) => service.set({ revision: service.state().revision, model: { providerId: 'p2', modelId: 'big' } })],
    ['everything is forgotten', (service: VoiceLearningService) => service.reset()]
  ])('drops an answer that comes after %s', async (_what, change) => {
    const service = open()
    turnOn(service)
    say('Open moose', 'I said Mousse')
    let stopped = false
    ask = async (model, system, prompt, signal) => {
      change(service)
      stopped = signal.aborted
      return findsNothing(model, system, prompt, signal)
    }
    now += DAY
    await service.runDue()
    expect(stopped).toBe(true)
    expect(service.learned()).toEqual([])
  })

  it('keeps a removed correction out, also one removed while the model was being asked', async () => {
    const service = open()
    turnOn(service)
    say('Open moose', 'I said Mousse')
    ask = async (...args) => {
      service.remove('Mousse', 'moose')
      return findsNothing(...args)
    }
    now += DAY
    await service.runDue()
    expect(asked).toHaveLength(1)
    expect(service.learned()).toEqual([])
  })

  it('refuses a change made from an older view, with what holds now, and a model it does not offer', () => {
    const service = open()
    const seen = service.state().revision
    turnOn(service)
    service.set({ revision: service.state().revision, enabled: false })
    let refusal: unknown
    try { service.set({ revision: seen, enabled: true }) } catch (error) { refusal = error }
    expect(refusal).toBeInstanceOf(VoiceLearningRefusal)
    expect(refusal).toMatchObject({ code: 'conflict', state: { enabled: false } })
    expect(() => service.set({ revision: service.state().revision, model: { providerId: 'p1', modelId: 'unknown' } })).toThrow(expect.objectContaining({ code: 'invalid' }))
    expect(service.state().enabled).toBe(false)
  })

  it('is off when its file cannot be read, keeps that file, and refuses a change a phone sent before', () => {
    writeFileSync(join(home, 'voice-learning.json'), '{"version":1,"enabled":true')
    const service = open()
    expect(service.state()).toMatchObject({ enabled: false, model: null })
    expect(readdirSync(home)).toContain('voice-learning.json.unreadable')
    // Also after another restart, with nothing saved in between.
    for (const each of [service, open()]) expect(() => each.set({ revision: 0, enabled: true })).toThrow(expect.objectContaining({ code: 'conflict' }))
  })

  it('learns from a thread that could not be read for a while once it can', async () => {
    const service = open()
    turnOn(service)
    say('Open moose', 'I said Mousse')
    unread = true
    now += DAY
    await service.runDue()
    expect(asked).toEqual([])
    unread = false
    now += DAY
    await service.runDue()
    expect(service.activeTerms()).toEqual(MOUSSE)
    now += DAY
    await service.runDue()
    expect(asked).toHaveLength(1)
  })

  it('never reads a thread twice while another one that was behind fills the day', async () => {
    const service = open()
    turnOn(service)
    const on = now
    const said_ = (minute: number, text: string): ConversationMessage => ({ at: at(on + minute * 60_000), from: 'person', text, spoken: true })
    const threads: Record<string, ConversationMessage[]> = {
      long: Array.from({ length: 60 }, (_, index) => said_(1 + index, `long ${index} `.padEnd(1_500, 'x'))),
      short: [said_(70, 'short once'), said_(71, 'short twice'), said_(2_000, 'short later'), said_(2_001, 'short last')]
    }
    let missing = ['long']
    collected = (after, behind) => ({
      conversations: Object.keys(threads).filter((id) => !missing.includes(id)).map((id) => ({ id, after: behind[id] ?? after, messages: threads[id]! })),
      behind: Object.fromEntries(missing.map((id) => [id, behind[id] ?? after]))
    })
    now += DAY
    await service.runDue()
    missing = ['long', 'short']
    now += DAY
    await service.runDue()
    // From here both are read: `long` from the start, `short` from where the first day ended.
    missing = []
    for (let day = 0; day < 3; day += 1) {
      now += DAY
      await service.runDue()
    }
    const sent = asked.flatMap((each) => (JSON.parse(each.prompt).exchanges as Array<Array<{ text: string }>>).flat().map((message) => message.text.trim().split('x')[0]!.trim()))
    expect([...sent].sort()).toEqual([...new Set(sent)].sort())
    expect(sent).toHaveLength(64)
  })

  it('keeps a removal after everything is forgotten', async () => {
    const service = open()
    turnOn(service)
    service.remove('Mousse', 'moose')
    service.reset()
    say('Open moose', 'I said Mousse')
    now += DAY
    await service.runDue()
    expect(asked).toHaveLength(1)
    expect(service.learned()).toEqual([])
  })
})

describe('what one day sends', () => {
  const T = Date.parse('2026-12-26T10:00:00.000Z')
  const message = (ms: number, text: string, more: Partial<ConversationMessage> = {}): ConversationMessage => ({ at: at(T + ms), from: 'person', text, spoken: true, ...more })
  const texts = (day: ReturnType<typeof oneDay>) => day.exchanges.map((exchange) => exchange.messages.map((each) => each.text))

  /** Everything that is in a conversation: only what was said in voice chat may be in what the model is sent. */
  const mixed = [
    message(1, 'Open moose SAID'), message(2, 'Opened REPLY', { from: 'agent', spoken: false }), message(3, 'I meant Mousse', { spoken: false }),
    message(4, 'dictated moose TYPED', { spoken: false }), message(5, 'Close it SAID'), message(6, 'Not said by a person', { from: 'agent' })
  ]

  it('is only what was said in voice chat, while a typed correction is learned here', () => {
    const day = oneDay([{ id: 't', after: at(T), messages: mixed }], at(T), at(T + 99))
    expect(day.exchanges).toEqual([{ messages: [{ id: '1', text: 'Open moose SAID' }, { id: '2', text: 'Close it SAID' }] }])
    expect(day.corrections).toEqual([{ heard: 'moose', meant: 'Mousse' }])
  })

  it('is not a correction that was said either, once it is understood here', () => {
    const messages = [message(1, 'Open moose'), message(2, 'I said Mousse'), message(3, 'Close it'), message(4, 'Call Clawed'), message(5, 'I said something else')]
    const day = oneDay([{ id: 't', after: at(T), messages }], at(T), at(T + 99))
    expect(texts(day)).toEqual([['Open moose', 'Close it', 'Call Clawed', 'I said something else']])
    expect(day.corrections).toEqual([{ heard: 'moose', meant: 'Mousse' }])
    expect(oneDay([{ id: 't', after: at(T), messages: messages.slice(0, 2) }], at(T), at(T + 99)).exchanges).toEqual([])
  })

  it('leaves out what was said before it was on, was read already or may still be corrected', () => {
    const messages = [message(1, 'off'), message(5, 'waited while off', { saidAt: at(T + 1) }), message(6, 'read'), message(8, 'new'), message(9, 'newer'), message(20, 'unsettled')]
    expect(texts(oneDay([{ id: 't', after: at(T + 6), messages }], at(T + 2), at(T + 10)))).toEqual([['new', 'newer']])
    expect(texts(oneDay([{ id: 't', after: at(T + 2), messages }], at(T + 2), at(T + 10)))).toEqual([['read', 'new', 'newer']])
  })

  it('leaves out one message with none said near it', () => {
    const reply = { from: 'agent', spoken: false } as const
    const messages = [message(1, 'alone'), ...[2, 3, 4, 5, 6].map((ms) => message(ms, 'r', reply)), message(7, 'a'), message(8, 'r', reply), message(9, 'b')]
    expect(texts(oneDay([{ id: 't', after: at(T), messages }], at(T), at(T + 99)))).toEqual([['a', 'b']])
  })

  it('finds a correction to what was read the day before, but none to what was said while off', () => {
    const messages = [message(1, 'Open moose'), message(5, 'I said Mousse', { spoken: false })]
    expect(oneDay([{ id: 't', after: at(T + 3), messages }], at(T), at(T + 99))).toMatchObject({ exchanges: [], corrections: [{ heard: 'moose', meant: 'Mousse' }] })
    expect(oneDay([{ id: 't', after: at(T + 3), messages }], at(T + 3), at(T + 99)).corrections).toEqual([])
  })

  it('never is more than a day holds, whatever redaction adds or how much came at one instant, nor names a thread', () => {
    const secrets = Array.from({ length: 60 }, (_, index) => message(index + 1, 'token=x '.repeat(180)))
    const together = Array.from({ length: 41 }, () => message(1, 'x'.repeat(1_500)))
    for (const messages of [secrets, together]) {
      const day = oneDay([{ id: 'real-thread-id', after: at(T), messages }], at(T), at(T + 1_000))
      expect(texts(day).flat().join('').length).toBeLessThanOrEqual(60_000)
      expect(texts(day).flat().join('').length).toBeGreaterThan(20_000)
      expect(JSON.stringify(day.exchanges)).not.toContain('real-thread-id')
    }
  })

  it('leaves what does not fit for the next day, over every conversation, and passes over none of it', () => {
    const long = (from: number) => Array.from({ length: 30 }, (_, index) => message(from + index * 2, `${from + index * 2}:`.padEnd(1_500, 'x')))
    const conversations = (after: number) => [{ id: 'a', after: at(T + after), messages: long(1) }, { id: 'b', after: at(T + after), messages: long(2) }]
    const first = oneDay(conversations(0), at(T), at(T + 1_000))
    const second = oneDay(conversations(Date.parse(first.through) - T), at(T), at(T + 1_000))
    const sent = (day: ReturnType<typeof oneDay>) => texts(day).flat().map((text) => Number(text.split(':')[0]))
    expect(sent(first)).toHaveLength(40)
    expect([...sent(first), ...sent(second)].sort((x, y) => x - y)).toEqual(Array.from({ length: 60 }, (_, index) => index + 1))
    expect(second.through).toBe(at(T + 1_000))
  })
})
