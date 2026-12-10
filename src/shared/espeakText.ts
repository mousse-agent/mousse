/**
 * Text for the English-only espeak-ng voices (Kokoro, Kitten TTS). The bundled espeak-ng has only
 * English dictionaries; given another script, an emoji or an unusual symbol it reads out the
 * character's Unicode name or its hex code ("Telugu letter C 2 4"). This keeps Latin letters
 * (accents folded: `café` -> `cafe`), digits, spaces and the punctuation and symbols English text
 * uses, and drops the rest, tidying the spaces and punctuation left behind.
 * Multilingual voices (Supertonic, Pocket in other languages, provider voices) never use this.
 */

/** Characters kept besides Latin letters, digits and whitespace. */
const KEPT = /[\p{Script=Latin}0-9\s.,;:!?¡¿'"‘’“”«»()[\]{}\-–—…&%$£@#+=/*]/u
/** Punctuation that ends or splits a phrase, for tidying. */
const MARKS = '.,;:!?…'

export function espeakSafeText(text: string): string {
  let out = ''
  for (const character of text
    // Letterlike symbols such as ™ and ℃ would otherwise decompose into letters.
    .replace(/[\u2100-\u214F]/g, ' ')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/、/g, ', ')
    .replace(/。/g, '. ')) {
    out += KEPT.test(character) ? character : ' '
  }
  return out
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    // Brackets and quotes left with nothing inside. A straight quote pair counts only when it
    // stands alone, so `"foo" "bar"` keeps its quotes.
    .replace(/\( *\)|\[ *\]|\{ *\}|« *»|“ *”|‘ *’|(?<![^\s([{])(["']) *\1(?![^\s.,;:!?…)\]}])/g, '')
    .replace(/ +(?=[.,;:!?…)\]}»”])/g, '')
    .replace(/([([{«“]) +/g, '$1')
    .replace(new RegExp(`([${MARKS}])(?: ?[,;:])+`, 'g'), '$1')
    .replace(/^[ ,;:]+|(?<=\n)[ ,;:]+/g, '')
    // A sentence mark left alone ahead of text, as in `你好。Hello`.
    .replace(/^[.…]+ (?=\S)|(?<=\n)[.…]+ (?=\S)/g, '')
    .replace(/ {2,}/g, ' ')
    .trim()
}

/** Whether `text` has anything to say: a Latin letter or an ASCII digit. */
export function hasSpokenContent(text: string): boolean {
  // Only Latin letters and ASCII digits: espeak's English voice says nothing for other digits.
  return /[\p{Script=Latin}0-9]/u.test(text)
}
