import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  KokoroFrontEnd,
  MAX_TOKENS,
  MIN_STYLE_ROW,
  STYLE_LENGTH,
  kokoroPhonemes
} from '../src/main/readAloud/kokoroText'
import { misakiLexiconDir, readMisakiLexicon } from '../src/main/readAloud/misakiEn'
import { KOKORO_82M } from '../src/shared/readAloud'

// The model's own tokenizer file (onnx-community/Kokoro-82M-v1.0-ONNX at the pinned revision).
const tokenizerJson = readFileSync(join(__dirname, 'fixtures', 'kokoro', 'tokenizer.json'))
const vocab: Record<string, number> = JSON.parse(tokenizerJson.toString('utf8')).model.vocab
// kokoro-js ships the same voice files as the model.
const voicesDir = join(dirname(createRequire(import.meta.url).resolve('kokoro-js')), '..', 'voices')
const root = join(__dirname, '..')
const lexiconDir = join(root, 'resources', 'misaki')

const readFile = async (path: string): Promise<Uint8Array> =>
  path === 'tokenizer.json'
    ? tokenizerJson
    : readFileSync(join(voicesDir, path.replace(/^voices\//, '')))
const readLexicon = (british: boolean) => readMisakiLexicon(lexiconDir, british)

/**
 * Recorded from Misaki 0.9.4 as Kokoro's pipeline runs it (`en.G2P(trf=False, british=...,
 * fallback=EspeakFallback(british=...), unk='')`, spaCy 3.8.21 with en_core_web_sm 3.8.0,
 * espeak-ng from espeakng-loader 0.2.4): American, then British. Each row is one of its rules.
 */
const MISAKI: Array<[rule: string, text: string, american: string, british: string]> = [
  [
    'punctuation stays; function words are unstressed',
    'Sure, here is the plan.',
    'ʃˈʊɹ, hˈɪɹ ɪz ðə plˈæn.',
    'ʃˈʊə, hˈɪə ɪz ðə plˈan.'
  ],
  [
    '"the" before a vowel, "a", -ed and -ing',
    'When you stop a read, the engine that was still voicing the old text is shut down and replaced right away.',
    'wˌɛn ju stˈɑp ɐ ɹˈid, ði ˈɛnʤən ðæt wʌz stˈɪl vˈYsɪŋ ði ˈOld tˈɛkst ɪz ʃˈʌt dˌWn ænd ɹəplˈAst ɹˈIt əwˈA.',
    'wˌɛn juː stˈɒp ɐ ɹˈiːd, ði ˈɛnʤɪn ðat wɒz stˈɪl vˈYsɪŋ ði ˈQld tˈɛkst ɪz ʃˈʌt dˌWn and ɹɪplˈAst ɹˈIt əwˈA.'
  ],
  [
    'quotes, parentheses, a dash and an ellipsis are kept',
    '"Quoted" text (with parentheses), an em dash — and an ellipsis… Yeah!',
    '“kwˈOTᵻd” tˈɛkst (wɪð pəɹˈɛnθəsiz), ɐn ˈɛm dˈæʃ — ænd ɐn əlˈɪpsɪs… jˈɛə!',
    '“kwˈQtɪd” tˈɛkst (wɪð pəɹˈɛnθɪsiːz), ɐn ˈɛm dˈaʃ — and ɐn ɪlˈɪpsɪs… jˈɛː!'
  ],
  [
    'a past participle, an acronym spelled out, a compound',
    'I have read the API docs; it is a well-known issue at NASA.',
    'ˌI hæv ɹˈɛd ði ˌApˌiˈI dˈɑks; ɪt ɪz ɐ wˌɛlnˈOn ˈɪʃu æt nˈæsə.',
    'ˌI hav ɹˈɛd ði ˌApˌiːˈI dˈɒks; ɪt ɪz ɐ wˌɛlnˈQn ˈɪʃjuː at nˈasə.'
  ],
  [
    '"in" as a particle, camel case',
    'Sign in to GitHub, then log in again.',
    'sˈIn ˈɪn tə ɡˌɪthˈʌb, ðˈɛn lˈɔɡ ˈɪn əɡˈɛn.',
    'sˈIn ˈɪn tə ɡˌɪthˈʌb, ðˈɛn lˈɒɡ ˈɪn əɡˈɛn.'
  ],
  [
    'contractions; a stressed form ends a phrase',
    "It's what I'd do, but they won't.",
    'ˌɪts wˌʌt ˌId dˈu, bˌʌt ðA wˈOnt.',
    'ˌɪts wˌɒt ˌId dˈuː, bˌʌt ðA wˈQnt.'
  ],
  [
    '"to" before a vowel',
    'To install it, open the app: it takes a minute.',
    'tʊ ɪnstˈɔl ɪt, ˈOpᵊn ði ˈæp: ɪt tˈAks ɐ mˈɪnət.',
    'tʊ ɪnstˈɔːl ɪt, ˈQpᵊn ði ˈap: ɪt tˈAks ɐ mˈɪnɪt.'
  ],
  [
    'a determiner "that"',
    "I couldn't find that file; did you mean the one in the docs folder?",
    'ˌI kˌʊdᵊnt fˈInd ðˈæt fˈIl; dˈɪd ju mˈin ðə wˈʌn ɪn ðə dˈɑks fˈOldəɹ?',
    'ˌI kˌʊdᵊnt fˈInd ðˈat fˈIl; dˈɪd juː mˈiːn ðə wˈʌn ɪn ðə dˈɒks fˈQldə?'
  ],
  [
    'a verb that opens a sentence',
    'Close the window, then use the old one.',
    'klˈOz ðə wˈɪndO, ðˈɛn jˈuz ði ˈOld wˈʌn.',
    'klˈQz ðə wˈɪndQ, ðˈɛn jˈuːz ði ˈQld wˈʌn.'
  ],
  [
    'capitals for emphasis, an acronym, OK',
    'This is NOT what the IT team wanted, OK?',
    'ðˌɪs ɪz nˈɑt wˌʌt ði ˌItˈi tˈim wˈɑntᵻd, ˌOkˈA?',
    'ðˌɪs ɪz nˈɒt wˌɒt ði ˌItˈiː tˈiːm wˈɒntɪd, ˌQkˈA?'
  ],
  [
    'verbs after "to" and a subject',
    "We'd need to record a new sample before we present the results.",
    'wˌid nˈid tə ɹəkˈɔɹd ɐ nˈu sˈæmpᵊl bəfˈɔɹ wi pɹizˈɛnt ðə ɹəzˈʌlts.',
    'wˌiːd nˈiːd tə ɹɪkˈɔːd ɐ njˈuː sˈɑːmpᵊl bɪfˈɔː wiː pɹɪzˈɛnt ðə ɹɪzˈʌlts.'
  ],
  [
    'a pronoun "that"',
    "Hmm, that's odd. Let me look that up.",
    'hmm, ðˈæts ˈɑd. lˈɛt mˌi lˈʊk ðˈæt ˌʌp.',
    'hmm, ðˈats ˈɒd. lˈɛt mˌiː lˈʊk ðˈat ˌʌp.'
  ],
  [
    'two sentences in one segment',
    'The tests passed on the second try, so I merged the fix.',
    'ðə tˈɛsts pˈæst ˌɔn ðə sˈɛkənd tɹˈI, sˌO ˌI mˈɜɹʤd ðə fˈɪks.',
    'ðə tˈɛsts pˈɑːst ˌɒn ðə sˈɛkᵊnd tɹˈI, sˌQ ˌI mˈɜːʤd ðə fˈɪks.'
  ],
  [
    'words the lexicon lacks are read by espeak-ng',
    'Kokoro reads Mousse messages aloud.',
    'kəkˈɔɹO ɹˈidz mˈus mˈɛsɪʤᵻz əlˈWd.',
    'kəkˈɔːɹQ ɹˈiːdz mˈuːs mˈɛsɪʤɪz əlˈWd.'
  ],
  [
    'curly apostrophes, a number and a symbol',
    'She’s typing in the chat… and it’s 50% done.',
    'ʃˌiz tˈIpɪŋ ɪn ðə ʧˈæt… ænd ɪts fˈɪfti pəɹsˈɛnt dˈʌn.',
    'ʃˌiːz tˈIpɪŋ ɪn ðə ʧˈat… and ɪts fˈɪfti pəsˈɛnt dˈʌn.'
  ],
  [
    'the s of a number is part of the word',
    'In the 80s and 2020s, wait 5s.',
    'ɪn ði ˈATiz ænd twˈɛnti twˈɛntiz, wˈAt fˈIvz.',
    'ɪn ði ˈAtiz and twˈɛnti twˈɛntiz, wˈAt fˈIvz.'
  ],
  [
    'symbols are read',
    'C# and F# == cool; 2*3=6, MP3s.',
    'sˈi hˈæʃ ænd ˈɛf hˈæʃ ˈikwᵊlzˌikwᵊlz kˈul; tˈu ˈæstəɹɹˌɪsk θɹˈi ˈikwᵊlz sˈɪks, ˌɛmpˈi θɹˈiz.',
    'sˈiː hˈaʃ and ˈɛf hˈaʃ ˈiːkwᵊlzˌiːkwᵊlz kˈuːl; tˈuː ˈastəɹˌɪsk θɹˈiː ˈiːkwᵊlz sˈɪks, ˌɛmpˈiː θɹˈiːz.'
  ]
]

describe('Kokoro text front end', () => {
  it('reads English as Misaki, the front end Kokoro was trained on, does', async () => {
    const [american, british] = await Promise.all([readLexicon(false), readLexicon(true)])
    const actual = []
    for (const [rule, text] of MISAKI) {
      actual.push([
        rule,
        await kokoroPhonemes(text, 'a', american),
        await kokoroPhonemes(text, 'b', british)
      ])
    }
    expect(actual).toEqual(MISAKI.map(([rule, , us, gb]) => [rule, us, gb]))
  }, 30_000)

  it('gives the model its tokens for parentheses and quotes', async () => {
    const { inputIds } = await new KokoroFrontEnd(KOKORO_82M, readFile, readLexicon).prepare(
      'Use the new mode (it is faster), "now".',
      'af_heart'
    )
    for (const mark of ['(', ')', '“', '”']) expect(inputIds).toContain(vocab[mark])
  }, 30_000)

  it('voices a short segment with the style of a longer one, and cuts a long one to the limit', async () => {
    const frontEnd = new KokoroFrontEnd(KOKORO_82M, readFile, readLexicon)
    const voice = new Float32Array((await readFile('voices/af_heart.bin')).slice().buffer)
    const row = (index: number) =>
      Array.from(voice.subarray(index * STYLE_LENGTH, (index + 1) * STYLE_LENGTH))

    const short = await frontEnd.prepare('Sure.', 'af_heart')
    expect(short.inputIds.length - 2).toBeLessThan(MIN_STYLE_ROW)
    expect(Array.from(short.style)).toEqual(row(MIN_STYLE_ROW))

    const sentence =
      'When you stop a read, the engine that was still voicing the old text is shut down and replaced right away.'
    const medium = await frontEnd.prepare(`${sentence} ${sentence}`, 'af_heart')
    expect(medium.inputIds.length - 2).toBeGreaterThan(MIN_STYLE_ROW)
    expect(Array.from(medium.style)).toEqual(row(medium.inputIds.length - 2))

    const long = await frontEnd.prepare(
      Array.from(
        { length: 40 },
        (_, index) => `Sentence number ${index} keeps going for a while.`
      ).join(' '),
      'af_heart'
    )
    expect(long.inputIds).toHaveLength(MAX_TOKENS)
  }, 30_000)

  it('ships the lexicons where the packaged app reads them', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const entry = pkg.build.extraResources.find(
      (resource: { to: string }) => resource.to === 'misaki'
    )
    expect(entry).toBeDefined()
    for (const file of ['us_gold.json', 'gb_gold.json', 'LICENSE'])
      expect(existsSync(join(root, entry.from, file))).toBe(true)
    const resourcesPath = process.resourcesPath
    Object.defineProperty(process, 'resourcesPath', { configurable: true, value: '/app/resources' })
    try {
      expect(misakiLexiconDir({ isPackaged: true, getAppPath: () => '/app' })).toBe(
        join('/app/resources', entry.to)
      )
    } finally {
      Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resourcesPath })
    }
    expect(misakiLexiconDir({ isPackaged: false, getAppPath: () => root })).toBe(
      join(root, entry.from)
    )
  })
})
