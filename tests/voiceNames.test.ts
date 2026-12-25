import { expect, it, vi } from 'vitest'

vi.mock('../src/renderer/speech/speechPreferences', () => ({
  currentSpeechPreferences: () => ({ vocabulary: [
    { term: 'Mousse', soundsLike: ['moose'] }, { term: 'Cloud', soundsLike: [] }, { term: 'Tailscale', soundsLike: [] }
  ] })
}))
vi.mock('../src/renderer/voice/learnedNames', () => ({ learnedNames: () => [] }))
const { writeVoiceNames, writeVoiceWords } = await import('../src/renderer/voice/voiceNames')

const learned = [
  { term: 'Supabase', soundsLike: ['Superbass'] },
  { term: 'Claude', soundsLike: ['cloud.', 'clod'] },
  { term: 'Musa', soundsLike: ['Moose!'] },
  { term: 'IT', soundsLike: ['eye tea'] }
]

it.each([
  ['the spelling it was learned from', 'Ask clod about Superbass and eye tea.', 'Ask Claude about Supabase and IT.'],
  ['none that only sounds the same, as a listed one does', 'Put Superbase behind Tailskill.', 'Put Superbase behind Tailscale.'],
  ['none that differs in capitals only', 'Is it supabase?', 'Is it supabase?'],
  ['no name or spelling of the own list', 'Move moose to Cloud.', 'Move Mousse to Cloud.']
])('a learned name replaces %s', (_which, heard, written) => {
  expect(writeVoiceNames(heard, learned)).toBe(written)
})

it('a name half settled in the words so far stays open until the rest is there', () => {
  expect(writeVoiceWords({ settled: 'Ask Tail', open: ' Skill now' })).toEqual({ settled: 'Ask Tail', open: 'scale now' })
  expect(writeVoiceWords({ settled: 'My moose', open: ' is on' })).toEqual({ settled: 'My Mousse', open: ' is on' })
  expect(writeVoiceWords({ settled: 'Ask Tail Skill', open: ' now' })).toEqual({ settled: 'Ask Tailscale', open: ' now' })
})

it('names only the learned ones that are in the words so far, not one a longer name took the place of', () => {
  const two = [{ term: 'Mousse', soundsLike: ['moose'] }, { term: 'MooseTrack', soundsLike: ['moose track'] }]
  const used = new Set<(typeof two)[number]>()
  expect(writeVoiceWords({ settled: 'Ask moose ', open: 'track' }, two, used)).toEqual({ settled: '', open: 'Ask MooseTrack' })
  expect([...used]).toEqual([two[1]])
})
