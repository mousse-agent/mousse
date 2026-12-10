import { phonemize } from 'phonemizer'
import { describe, expect, it } from 'vitest'
import { espeakSafeText, hasSpokenContent } from '../src/shared/espeakText'

describe('espeakSafeText', () => {
  it('folds Latin accents and keeps English text, digits and punctuation', () => {
    expect(espeakSafeText('A café, naïve façade — 4.99 (ok)?')).toBe('A cafe, naive facade — 4.99 (ok)?')
    expect(espeakSafeText("It's \"fine\" & 50% off.")).toBe("It's \"fine\" & 50% off.")
  })

  it('drops other scripts, emoji and odd symbols, tidying what they leave', () => {
    expect(espeakSafeText('Say తెలుగు (తెలుగు) now.')).toBe('Say now.')
    expect(espeakSafeText('नमस्ते, world!')).toBe('world!')
    expect(espeakSafeText('你好。Hello、there')).toBe('Hello, there')
    expect(espeakSafeText('Привет Γειά مرحبا 안녕 สวัสดี ™ → 😀 ok')).toBe('ok')
    expect(espeakSafeText('(你好) and "😀" end')).toBe('and end')
    expect(espeakSafeText('Hello (తెలుగు)!')).toBe('Hello!')
    expect(espeakSafeText('"foo" "bar"')).toBe('"foo" "bar"')
    expect(espeakSafeText("'foo' 'bar'")).toBe("'foo' 'bar'")
  })

  it('leaves nothing to say for text without Latin letters or digits', () => {
    expect(hasSpokenContent(espeakSafeText('తెలుగు.'))).toBe(false)
    expect(hasSpokenContent(espeakSafeText('😀🎉'))).toBe(false)
    expect(espeakSafeText('౦౧౨౩ ٠١٢٣')).toBe('')
    expect(hasSpokenContent('౦౧౨౩')).toBe(false)
    expect(hasSpokenContent(espeakSafeText('Hi 你好'))).toBe(true)
  })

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
