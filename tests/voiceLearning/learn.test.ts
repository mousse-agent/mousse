/**
 * What Voice Learning keeps. A person's own correction: how they say it, and what is no correction though it holds a like
 * word. A model's claim: what it is about, whether the messages bear it out, and how often it was seen. Known already: a
 * removed correction, another word for the same spelling.
 */
import { describe, expect, it } from 'vitest'
import { correctionKey, correctionOf, learn, readAnswer, type LearnedProfile, type LearningExchange } from '../../src/mms/voiceLearning/learn'

const EMPTY: LearnedProfile = { terms: [], candidates: [], removed: [] }
let next = 0
const exchange = (...texts: string[]): LearningExchange => ({ messages: texts.map((text) => ({ id: `m${(next += 1)}`, text })) })
const claim = (of: LearningExchange, heard: string, meant: string) => ({ heard, meant, message: of.messages[0]!.id, evidence: of.messages[1]!.id })
const pointed = (of: LearningExchange, heard: string, meant: string, profile = EMPTY) => learn(profile, [], [claim(of, heard, meant)], [of])

describe("a person's own correction", () => {
  it.each([
    ['Open moose on my phone', 'I said Mousse', 'moose', 'Mousse'],
    ['Open moose on my phone', 'No, sorry, I meant Mousse.', 'moose', 'Mousse'],
    ['Open moose on my phone', 'Mousse, not moose!', 'moose', 'Mousse'],
    ['Open moose on my phone', 'Not moose, Mousse', 'moose', 'Mousse'],
    ['Open moose on my phone', 'not moose but Mousse', 'moose', 'Mousse'],
    ['Open moose on my phone', 'It’s Mousse, not moose', 'moose', 'Mousse'],
    ['Open moose on my phone', 'I said open Mousse on my phone', 'moose', 'Mousse'],
    ['Check the most site repo', 'I meant mousse-site', 'most site', 'mousse-site'],
    ['Ask clawed about it', 'I said Claude', 'clawed', 'Claude'],
    ['Call O’Conner', 'I said O’Connor', "o'conner", 'O’Connor'],
    ['Open note pad', 'I said Notepad++.', 'note pad', 'Notepad++'],
    ['Book a flight to Istanbul', 'I said İstanbul', 'istanbul', 'İstanbul']
  ])('"%s", then "%s": hears %s, writes %s', (said, message, heard, meant) => {
    expect(correctionOf(message, said)).toEqual({ heard, meant })
  })

  it.each([
    ['Read my mail', 'Call Mel'],
    ['Read my mail', 'I meant Mel'],
    ['Read my mail', 'I called Mel yesterday'],
    ['Read my mail', 'I never said Mel'],
    ['Read my mail', 'Did I say Mel?'],
    ['Call John', 'Call Joan'],
    ['Open moose', 'It is Mousse'],
    ['Open moose', 'I said Mousse can wait until next week'],
    ['Go to the top', 'I said stop'],
    ['Start the timer for fifteen minutes', 'I meant fifty'],
    ['Set it to sixty', 'I said sixteen'],
    ['Make it blue', 'I said red'],
    ['Open the app', 'I said Mousse'],
    ['Open moose', 'Thanks, that works'],
    ['Open moose', 'not that']
  ])('"%s", then "%s" is none', (said, message) => {
    expect(correctionOf(message, said)).toBeUndefined()
  })

  it('counts at once, unless it was removed, and gains to a word known already', () => {
    const correction = { heard: 'moose', meant: 'Mousse' }
    const once = learn(EMPTY, [correction], [], [])
    expect(once.terms).toEqual([{ term: 'Mousse', soundsLike: ['moose'] }])
    expect(learn(once, [{ heard: 'mouse', meant: 'mousse' }], [], []).terms).toEqual([{ term: 'Mousse', soundsLike: ['moose', 'mouse'] }])
    expect(learn({ ...EMPTY, removed: [correctionKey('Moose', 'mousse')] }, [correction], [], []).terms).toEqual([])
  })
})

describe("a model's claim", () => {
  it.each([
    ['a common word', 'Put it on my own', 'On mine', 'own', 'mine'],
    ['only common words', 'Use voice mode', 'Use choice mode', 'voice mode', 'choice mode'],
    ['a change of mind', 'Make the button blue', 'No, make it red', 'blue', 'red'],
    ['words the message does not hold', 'Open the app', 'Open Mousse', 'moose', 'Mousse'],
    ['a right word no message holds', 'Open moose', 'That is wrong', 'moose', 'Mousse'],
    ['part of a word', 'The mongoose ran', 'Open Mousse', 'goose', 'Mousse'],
    ['the same words', 'Open Mousse', 'Close mousse', 'Mousse', 'mousse']
  ])('about %s is dropped', (_what, said, other, heard, meant) => {
    expect(pointed(exchange(said, other), heard, meant)).toEqual(EMPTY)
  })

  it('counts one misheard message once, and is learned after three, across days', () => {
    const first = exchange('Open moose', 'Mousse is slow', 'Close Mousse', 'Mousse again')
    const claims = first.messages.slice(1).map((evidence) => ({ heard: 'moose', meant: 'Mousse', message: first.messages[0]!.id, evidence: evidence.id }))
    const one = learn(EMPTY, [], claims, [first])
    expect(one).toMatchObject({ terms: [], candidates: [{ seen: 1 }] })
    const two = pointed(exchange('Close moose', 'Mousse, please'), 'moose', 'Mousse', one)
    expect(two.terms).toEqual([])
    expect(pointed(exchange('Restart moose', 'Is Mousse up'), 'moose', 'Mousse', two)).toMatchObject({ terms: [{ term: 'Mousse', soundsLike: ['moose'] }], candidates: [] })
  })

  it('is written as the message that shows it writes it, not as the model does', () => {
    const three = ['Open moose', 'Close moose', 'Restart moose'].map((said) => exchange(said, 'Mousse is slow'))
    expect(learn(EMPTY, [], three.map((of) => claim(of, 'moose', 'MOUSSE!!!')), three).terms).toEqual([{ term: 'Mousse', soundsLike: ['moose'] }])
  })

  it('and a correction that send one spelling to two words teach neither, and the first one learned stays', () => {
    const correct = (meant: string) => ({ heard: 'clawed', meant })
    expect(learn(EMPTY, [correct('Claude'), correct('Clyde')], [], []).terms).toEqual([])
    expect(learn(learn(EMPTY, [correct('Claude')], [], []), [correct('Clyde')], [], []).terms).toEqual([{ term: 'Claude', soundsLike: ['clawed'] }])
  })

  it('is read from a code block, and an answer that is no list of corrections is refused', () => {
    expect(readAnswer('```json\n{"corrections":[{"heard":"a","meant":"b","message":"1","evidence":"2"},{"heard":1}]}\n```')).toHaveLength(1)
    for (const answer of ['', 'Nothing to correct.', '{"corrections":', '{"other":[]}']) expect(() => readAnswer(answer)).toThrow()
  })
})
