import { expect, it } from 'vitest'
import { postProcessTranscript } from '../src/renderer/dictation/postProcess'

const vocabulary = [
  { term: 'Mousseroni', soundsLike: [] },
  { term: 'Tailscale', soundsLike: [] },
  { term: 'Supabase', soundsLike: [] },
  { term: 'OpenCode', soundsLike: [] },
  { term: 'Claude', soundsLike: [] },
  { term: 'Microsoft', soundsLike: [] },
  { term: 'Document', soundsLike: [] },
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
  ['Open Code has a local app.', 'OpenCode has a local app.'],
  ["Is Superbase's plan (Tailskill) fine?", "Is Supabase's plan (Tailscale) fine?"],
  // The word beside a name stays, also when the text is cleaned up twice.
  ['Why Superbase Is Fast', 'Why Supabase Is Fast']
])('a listed name is written for one that sounds the same: %s', (heard, written) => {
  expect(postProcessTranscript(heard, { vocabulary })).toBe(written)
  expect(postProcessTranscript(written, { vocabulary })).toBe(written)
})

it.each([
  ['ordinary words have no capital', 'Please open code review, on a super base with a tail scale.'],
  ['the first word of a sentence always has one', 'Superbase is a word here. Superbase too.'],
  ['a short name sounds like too many words', 'We moved it to Google Cloud.'],
  ['another last vowel is another person', 'I met Mariann and Marianno there.'],
  ['two listed names fit', 'I met Kathrine there.'],
  ['an address or a path is written on purpose', 'See Superbase.com, /Superbase, Superbase_old and Superbase+ops@example.org.'],
  ['the word beside a listed name sounds like its start or end', 'So My Microsoft account Is Supabase Is locked.'],
  ['a sentence ends between the words', 'It is Open. Code follows.'],
  ['German writes each noun with a capital', 'Wir haben eine Superbase und mehr.'],
  ['a short German sentence has one small word', 'Bitte das Dokument öffnen.']
])('nothing changes when %s', (_why, text) => {
  expect(postProcessTranscript(text, { vocabulary })).toBe(text)
})
