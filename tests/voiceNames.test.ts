import { expect, it, vi } from 'vitest'

vi.mock('../src/renderer/speech/speechPreferences', () => ({
  currentSpeechPreferences: () => ({ vocabulary: [{ term: 'Mousse', soundsLike: ['moose'] }, { term: 'Cloud', soundsLike: [] }] })
}))
const { voiceNames } = await import('../src/renderer/voice/voiceNames')

it("learned names come after the person's own and never take a spelling or a name from them", () => {
  const own = [{ term: 'Mousse', soundsLike: ['moose'] }, { term: 'Cloud', soundsLike: [] }]
  expect(voiceNames()).toEqual(own)
  expect(voiceNames([
    { term: 'Claude', soundsLike: ['cloud', 'clod'] },
    { term: 'Musa', soundsLike: ['Moose'] }
  ])).toEqual([...own, { term: 'Claude', soundsLike: ['clod'] }, { term: 'Musa', soundsLike: [] }])
})
