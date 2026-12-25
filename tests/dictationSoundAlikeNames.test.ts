import { expect, it } from 'vitest'
import { postProcessTranscript } from '../src/renderer/dictation/postProcess'

const vocabulary = [
  { term: 'Mousseroni', soundsLike: [] },
  { term: 'Tailscale', soundsLike: [] },
  { term: 'Supabase', soundsLike: [] },
  { term: 'OpenCode', soundsLike: [] },
  { term: 'Claude', soundsLike: [] },
  { term: 'Marianna', soundsLike: [] },
  { term: 'Katherine', soundsLike: [] },
  { term: 'Kathrynne', soundsLike: [] }
]

it.each([
  // What Cohere Transcribe 2 Nano and Parakeet Unified English wrote for these names.
  ['Ask Musaroni to review it.', 'Ask Mousseroni to review it.'],
  ['Ask Musar Roni to review it.', 'Ask Mousseroni to review it.'],
  ['Musaroni, can you review it?', 'Mousseroni, can you review it?'],
  ['Connect through Tailskill first.', 'Connect through Tailscale first.'],
  ['Connect through Tail Skill first.', 'Connect through Tailscale first.'],
  ['Our tables are in Superbase, not here.', 'Our tables are in Supabase, not here.'],
  ['Open Code has a local app.', 'OpenCode has a local app.']
])('a listed name is written for one that sounds the same: %s', (heard, written) => {
  expect(postProcessTranscript(heard, { vocabulary })).toBe(written)
})

it.each([
  ['ordinary words have no capital', 'Please open code review, on a super base with a tail scale.'],
  ['the first word of a sentence always has one', 'Superbase is a word here. Superbase too.'],
  ['a short name sounds like too many words', 'We moved it to Google Cloud.'],
  ['another last vowel is another person', 'I met Mariann and Marianno there.'],
  ['two listed names fit', 'I met Kathrine there.'],
  ['an address or a path is written on purpose', 'See Superbase.com, /Superbase and Superbase_old.'],
  ['a sentence ends between the words', 'It is Open. Code follows.'],
  ['German writes each noun with a capital', 'Wir haben eine Superbase und mehr.']
])('nothing changes when %s', (_why, text) => {
  expect(postProcessTranscript(text, { vocabulary })).toBe(text)
})
