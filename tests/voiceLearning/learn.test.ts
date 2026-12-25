/**
 * What Voice Learning keeps of a model's answer. Inputs: who shows the right word (the person after the spoken message,
 * the agent, nobody), what the claim is about (a name, a common word, a synonym, words not in the message, a typed
 * message), how often it was seen, and what is known already (a removed correction, another word for the same spelling).
 */
import { describe, expect, it } from 'vitest'
import { correctionKey, learn, readAnswer, type LearnedProfile, type LearningExchange } from '../../src/mms/voiceLearning/learn'

const EMPTY: LearnedProfile = { terms: [], candidates: [], removed: [] }

let next = 0
/** The person says `said`, then `answer` comes from `from`. */
function exchange(said: string, answer: string, from: 'person' | 'agent' = 'person', spoken = true): LearningExchange {
  const id = (next += 1)
  return { messages: [{ id: `${id}a`, from: 'person', text: said, spoken }, { id: `${id}b`, from, text: answer, spoken: false }] }
}
const claim = (in_: LearningExchange, heard: string, meant: string) => ({ heard, meant, message: in_.messages[0]!.id, evidence: in_.messages[1]!.id })
const taught = (in_: LearningExchange, heard: string, meant: string, profile = EMPTY) => learn(profile, [claim(in_, heard, meant)], [in_])

describe('what Voice Learning keeps', () => {
  it.each([
    ['moose', 'Mousse', 'Open moose on my phone', 'No, I said Mousse'],
    ['clawed', 'Claude', 'Ask clawed about it', 'I meant Claude'],
    ['most site', 'mousse-site', 'Check the most site repo', 'I meant mousse-site']
  ])('learns "%s" as "%s" at once when the person corrected it', (heard, meant, said, corrected) => {
    expect(taught(exchange(said, corrected), heard, meant).terms).toEqual([{ term: meant, soundsLike: [heard] }])
  })

  it.each([
    ['a common word', 'Put it on my own', 'On mine', 'own', 'mine'],
    ['only common words', 'Use voice mode', 'Use choice mode', 'voice mode', 'choice mode'],
    ['a change of mind', 'Make the button blue', 'No, make it red', 'blue', 'red'],
    ['a synonym', 'Delete the folder', 'Remove the directory', 'folder', 'directory'],
    ['words the message does not hold', 'Open the app', 'I said Mousse', 'moose', 'Mousse'],
    ['a right word no message holds', 'Open moose', 'That is wrong', 'moose', 'Mousse'],
    ['part of a word', 'The mongoose ran', 'I said Mousse', 'goose', 'Mousse'],
    ['the same words', 'Open Mousse', 'Yes, mousse', 'Mousse', 'mousse']
  ])('never learns %s', (_what, said, answer, heard, meant) => {
    expect(taught(exchange(said, answer), heard, meant)).toEqual(EMPTY)
  })

  it('never learns from a message that was typed or dictated', () => {
    expect(taught(exchange('Open moose', 'I said Mousse', 'person', false), 'moose', 'Mousse')).toEqual(EMPTY)
  })

  it('does not take another message that holds a word like it for a correction', () => {
    for (const about of ['Call Mel', 'I called Mel yesterday', 'I never said Mel', 'It is Mel', 'I said Mel can wait', 'Did I say Mel?'])
      expect(taught(exchange('Read my mail', about), 'mail', 'Mel').terms, about).toEqual([])
  })

  it('does not take the next thing the person wants for a correction', () => {
    const messages = [['person', 'Call John', true], ['agent', 'Done. John answered.', false], ['person', 'Call Joan', true]].map(([from, text, spoken], index) => ({ id: `j${index}`, from, text, spoken })) as LearningExchange['messages']
    expect(learn(EMPTY, [{ heard: 'John', meant: 'Joan', message: 'j0', evidence: 'j2' }], [{ messages }]).terms).toEqual([])
  })

  it.each(['I said Mousse', 'No, sorry, I meant Mousse.', 'Mousse, not moose!', 'Not moose, Mousse', 'It’s Mousse, not moose', "It's Mousse, not moose", 'I said open Mousse on my phone'])('takes "%s" for a correction', (correction) => {
    expect(taught(exchange('Open moose on my phone', correction), 'moose', 'Mousse').terms).toEqual([{ term: 'Mousse', soundsLike: ['moose'] }])
  })

  it('counts one spoken message once, however many messages around it show the word', () => {
    const messages = ['Open moose', 'Mousse is open', 'Mousse is ready', 'Mousse is done'].map((text, index) => ({ id: `o${index}`, from: index ? 'agent' as const : 'person' as const, text, spoken: index === 0 }))
    const claims = ['o1', 'o2', 'o3'].map((evidence) => ({ heard: 'moose', meant: 'Mousse', message: 'o0', evidence }))
    expect(learn(EMPTY, claims, [{ messages }])).toMatchObject({ terms: [], candidates: [{ seen: 1 }] })
  })

  it('waits for three spoken messages when only the conversation shows it, across runs', () => {
    const first = exchange('Open moose', 'Mousse is open', 'agent')
    const twice = learn(EMPTY, [claim(first, 'moose', 'Mousse'), claim(first, 'moose', 'Mousse')], [first])
    expect(twice).toMatchObject({ terms: [], candidates: [{ seen: 1 }] })
    const second = taught(exchange('Close moose', 'Closed Mousse', 'agent'), 'moose', 'Mousse', twice)
    expect(second.terms).toEqual([])
    const third = taught(exchange('Restart moose', 'Mousse restarted', 'agent'), 'moose', 'Mousse', second)
    expect(third).toMatchObject({ terms: [{ term: 'Mousse', soundsLike: ['moose'] }], candidates: [] })
  })

  it('never learns again what the person removed', () => {
    const removed = { ...EMPTY, removed: [correctionKey('moose', 'Mousse')] }
    expect(taught(exchange('Open moose', 'I said Mousse'), 'Moose', 'mousse', removed).terms).toEqual([])
  })

  it('teaches neither word when one spelling is claimed for two, and keeps the first one learned', () => {
    const a = exchange('Ask clawed', 'I meant Claude')
    const b = exchange('Ask clawed', 'I meant Clyde')
    expect(learn(EMPTY, [claim(a, 'clawed', 'Claude'), claim(b, 'clawed', 'Clyde')], [a, b]).terms).toEqual([])
    const known = taught(a, 'clawed', 'Claude')
    expect(taught(b, 'clawed', 'Clyde', known).terms).toEqual([{ term: 'Claude', soundsLike: ['clawed'] }])
  })

  it('reads an answer in a code block, and refuses one that is not corrections', () => {
    expect(readAnswer('```json\n{"corrections":[{"heard":"a","meant":"b","message":"1","evidence":"2"},{"heard":1}]}\n```')).toHaveLength(1)
    for (const answer of ['', 'Nothing to correct.', '{"corrections":', '{"other":[]}']) expect(() => readAnswer(answer)).toThrow()
  })
})
