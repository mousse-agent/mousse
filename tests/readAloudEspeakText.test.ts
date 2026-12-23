import { phonemize } from 'phonemizer'
import { describe, expect, it } from 'vitest'
import { espeakSafeText } from '../src/shared/espeakText'

describe('espeakSafeText', () => {
  it('stops the bundled espeak-ng spelling out Unicode names and codes', async () => {
    const speak = async (text: string): Promise<string> => (await phonemize(text, 'en-us')).join(' ')
    // Without it, espeak spells Telugu out letter by letter.
    expect(await speak('తెలుగు')).toMatch(/lˌɛɾɚ/)
    for (const text of ['Read తెలుగు now', 'Read नमस्ते now', 'Read 你好 now', 'Read привет now', 'Read 😀 now']) {
      const phonemes = await speak(espeakSafeText(text))
      expect(phonemes).toBe(await speak('Read now'))
    }
    expect(await speak(espeakSafeText('café naïve'))).toBe(await speak('cafe naive'))
  })
})
