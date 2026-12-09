import { describe, expect, it } from 'vitest'
import {
  applyVocabularyReplacements,
  joinTranscriptParts,
  postProcessTranscript,
  stripFillerWords,
  stripHallucinatedCredits
} from '../src/renderer/dictation/postProcess'

const vocabulary = [
  { term: 'Avarnic', soundsLike: ['av are nick'] },
  { term: 'Mousse', soundsLike: ['moose'] },
  { term: 'wisprflow', soundsLike: ['whisper flow'] },
  { term: 'PostHog', soundsLike: [] },
  { term: 'iOS', soundsLike: ['i o s'] }
]

describe('stripHallucinatedCredits', () => {
  it.each([
    ['Thanks for watching.', ''],
    ['Thank you for watching!', ''],
    ['  please SUBSCRIBE ', ''],
    ['Subtitles by the Amara.org community', ''],
    ['Subtitles by John Smith', ''],
    ['Thanks for watching the kids while I was out.', 'Thanks for watching the kids while I was out.'],
    ['I said thank you for watching, then left.', 'I said thank you for watching, then left.'],
    ['', ''],
    ['...', '...']
  ])('%j -> %j', (input, output) => {
    expect(stripHallucinatedCredits(input)).toBe(output)
  })
})

describe('stripFillerWords', () => {
  it.each([
    ['So, um, we should go.', 'So, we should go.'],
    ['I think uh we should go.', 'I think we should go.'],
    ['I think, um.', 'I think.'],
    ['Well umm... maybe', 'Well maybe'],
    ['It was, er, erm, fine', 'It was, fine'],
    ['Done, uh', 'Done'],
    ['(um, aside)', '(aside)'],
    ['Um, hello', 'Hello'],
    ['Hello. Uh, we left. Ah. Then', 'Hello. We left. Then'],
    ['Uh, um, okay', 'Okay'],
    ['First line.\nUm, second', 'First line.\nSecond'],
    ['one um\ntwo', 'one\ntwo']
  ])('%j -> %j', (input, output) => {
    expect(stripFillerWords(input)).toBe(output)
    expect(stripFillerWords(output)).toBe(output)
  })

  it.each(['The umbrella is ahead of the error.', 'Uhura said uh-huh.', 'Take him to the ER.', 'UM is a university.', 'drum, Ahab, ermine', ''])(
    'leaves %j alone',
    (text) => {
      expect(stripFillerWords(text)).toBe(text)
    }
  )
})

describe('applyVocabularyReplacements', () => {
  it.each([
    ['I pushed to av are nick today.', 'I pushed to Avarnic today.'],
    ['Open moose, then', 'Open Mousse, then'],
    ['Moose is great!', 'Mousse is great!'],
    ['Whisper flow does that.', 'wisprflow does that.'],
    ['ship it on I O S.', 'ship it on iOS.'],
    ['check posthog and IOS', 'check PostHog and iOS'],
    ['(moose)', '(Mousse)'],
    ['mooses and moosey stay', 'mooses and moosey stay'],
    ["the moose's antlers", "the moose's antlers"],
    ['', '']
  ])('%j -> %j', (input, output) => {
    expect(applyVocabularyReplacements(input, vocabulary)).toBe(output)
    expect(applyVocabularyReplacements(output, vocabulary)).toBe(output)
  })

  it('leaves text alone with no vocabulary', () => {
    expect(applyVocabularyReplacements('moose', [])).toBe('moose')
  })
})

describe('joinTranscriptParts', () => {
  it.each([
    [['hello', 'world'], 'hello world'],
    [['hello ', '  world  '], 'hello world'],
    [['hello', '', '   ', 'world'], 'hello world'],
    [['hello', ', world.'], 'hello, world.'],
    [['Done.', '. Next'], 'Done. Next'],
    [[], '']
  ])('%j -> %j', (parts, output) => {
    expect(joinTranscriptParts(parts)).toBe(output)
  })
})

describe('postProcessTranscript', () => {
  it('runs credits, fillers and vocabulary in order and is idempotent', () => {
    const out = postProcessTranscript('Um, open moose  now', { vocabulary, stripFillers: true })
    expect(out).toBe('Open Mousse now')
    expect(postProcessTranscript(out, { vocabulary, stripFillers: true })).toBe(out)
  })

  it('keeps fillers unless asked and drops a credit-only utterance', () => {
    expect(postProcessTranscript('Um, hello')).toBe('Um, hello')
    expect(postProcessTranscript('Thanks for watching!', { vocabulary })).toBe('')
  })
})
