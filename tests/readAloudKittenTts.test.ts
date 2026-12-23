import { describe, expect, it } from 'vitest'
import { kittenTokens } from '../src/renderer/readAloud/kittenTts'

describe('kittenTokens', () => {
  // Expected ids come from running upstream's TextCleaner and tokenizer on the same strings.
  it.each([
    ['həlˈoʊ, wˈɜːld!', [0, 50, 83, 54, 156, 57, 135, 16, 3, 16, 65, 156, 87, 158, 54, 46, 16, 5, 10, 0]],
    ['ɪts θɹˈiː pɔɪnt wˈʌn', [0, 102, 62, 61, 16, 119, 123, 156, 51, 158, 16, 58, 76, 102, 56, 62, 16, 65, 156, 138, 56, 10, 0]],
    ['sˈɛd (x) {y}', [0, 61, 156, 86, 46, 16, 16, 66, 16, 16, 16, 67, 16, 10, 0]],
    [
      'ðɪs ɪz ɐ tˈɛst: "ˈoʊkeɪ" — ɡʊd…',
      [0, 81, 102, 61, 16, 102, 68, 16, 70, 16, 62, 156, 86, 61, 62, 16, 2, 16, 15, 16, 156, 57, 135, 53, 47, 102, 16, 15, 16, 9, 16, 92, 135, 46, 16, 10, 10, 0]
    ]
  ])('maps %s to the ids upstream produces', (phonemes, ids) => {
    expect(kittenTokens(phonemes)).toEqual(ids)
  })
})
