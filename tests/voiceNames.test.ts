import { expect, it, vi } from 'vitest'

vi.mock('../src/renderer/speech/speechPreferences', () => ({
  currentSpeechPreferences: () => ({ vocabulary: [{ term: 'Mousse', soundsLike: ['moose'] }, { term: 'Cloud', soundsLike: [] }, { term: 'Tailscale', soundsLike: [] }] })
}))
vi.mock('../src/renderer/voice/learnedNames', () => ({ learnedNames: () => [] }))
const { voiceNames, writeVoiceNames } = await import('../src/renderer/voice/voiceNames')

it("learned names come after the person's own and never take a spelling or a name from them", () => {
  const own = [{ term: 'Mousse', soundsLike: ['moose'] }, { term: 'Cloud', soundsLike: [] }, { term: 'Tailscale', soundsLike: [] }]
  expect(voiceNames()).toEqual(own)
  expect(voiceNames([
    { term: 'Claude', soundsLike: ['cloud', 'clod'] },
    { term: 'Musa', soundsLike: ['Moose'] }
  ])).toEqual([...own, { term: 'Claude', soundsLike: ['clod'] }, { term: 'Musa', soundsLike: [] }])
})

it('a learned name replaces only the spelling it was learned from, a listed one also names that sound the same', () => {
  const learned = [{ term: 'Supabase', soundsLike: ['Superbass'] }]
  expect(writeVoiceNames('Put Superbass and Superbase behind Tailskill.', learned)).toBe('Put Supabase and Superbase behind Tailscale.')
})
