/**
 * When Voice Learning reads and sends, and what it keeps. Inputs: off, on without a model, on with one; a model that is
 * gone, fails, or answers nonsense; a change or a removal while the model is being asked; a stale change; a restart;
 * a file that cannot be read; more than one day's words.
 */
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { oneDay, spokenExchanges, type CollectedExchange, type ConversationMessage } from '../../src/mms/voiceLearning/conversations'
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

const at = (ms: number) => new Date(ms).toISOString()
const open = () => new VoiceLearningService({
  homeDir: home,
  now: () => now,
  models: () => models,
  collect: async (after, through) => spokenExchanges(said, after, through, 't'),
  ask: (model, system, prompt, signal) => {
    asked.push({ model: model.modelId, prompt })
    return ask(model, system, prompt, signal)
  }
})
/** A minute later, the person says `text`, then corrects it. */
const say = (text: string, corrected: string) => {
  now += 60_000
  said.push({ at: at(now), from: 'person', text, spoken: true }, { at: at(now + 1_000), from: 'person', text: corrected, spoken: false })
}
/** The model finds "moose" for "Mousse" in the first exchange it is sent. */
const findsMousse: VoiceLearningDeps['ask'] = async (_model, _system, prompt) => {
  const [first] = JSON.parse(prompt).exchanges
  return JSON.stringify({ corrections: [{ heard: 'moose', meant: 'Mousse', message: first[0].id, evidence: first[1].id }] })
}
const turnOn = (service: VoiceLearningService) => service.set({ revision: service.state().revision, enabled: true, model: { providerId: 'p1', modelId: 'small' } })
const MOUSSE = [{ term: 'Mousse', soundsLike: ['moose'] }]

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mousse-voice-learning-'))
  now = Date.parse('2026-12-26T10:00:00.000Z')
  models = [MODEL, OTHER]
  said = []
  asked = []
  ask = findsMousse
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
    ask = findsMousse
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
      return findsMousse(model, system, prompt, signal)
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
      return findsMousse(...args)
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

  it('is off when its file cannot be read, and keeps that file', () => {
    writeFileSync(join(home, 'voice-learning.json'), '{"version":1,"enabled":true')
    expect(open().state()).toMatchObject({ enabled: false, model: null })
    expect(readdirSync(home)).toEqual(['voice-learning.json.unreadable'])
  })

  it('leaves what does not fit one day for the next, without passing over any of it', () => {
    const long = (ms: number): CollectedExchange => ({ at: at(now + ms), messages: [{ id: String(ms), from: 'person', text: 'x'.repeat(25_000), spoken: true }] })
    const all = [long(3), long(1), long(2)]
    const first = oneDay(all, at(now + 10))
    expect(first.exchanges.map((each) => each.at)).toEqual([at(now + 1), at(now + 2)])
    expect(first.through).toBe(at(now + 2))
    expect(oneDay(all.filter((each) => each.at > first.through), at(now + 10)).through).toBe(at(now + 10))
  })
})
