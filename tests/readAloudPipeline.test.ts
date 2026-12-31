import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KokoroTokenizer, kokoroPhonemes } from '../src/main/readAloud/kokoroText'
import { readMisakiLexicon } from '../src/main/readAloud/misakiEn'
import { phonemizeKeepingPunctuation } from '../src/renderer/readAloud/espeakPhonemes'
import { kittenTokens } from '../src/renderer/readAloud/kittenTts'
import { PHONON_TEXT } from '../src/renderer/readAloud/phononTts'
import { AudioQueuePlayer, keepSounding, PauseGate, trackAudioElementCues, transitionReadAloud, trimSilence, type ReadAloudEvent, type ReadAloudStatus } from '../src/renderer/readAloud/playback'
import { preparePocketText } from '../src/renderer/readAloud/pocketText'
import {
  createStreamSegmenter,
  markdownToSpeechChunks,
  markdownToSpeechSentences,
  markdownToSpeechText,
  speechCapabilitiesFor,
  splitSpeechChunks,
  unmentionedAttachmentReferences,
  type SpeechHighlightCue,
  type SpeechPiece,
  type SpeechPipelineOptions
} from '../src/renderer/readAloud/speechText'
import { supertonicText } from '../src/renderer/readAloud/supertonicTts'
import { earlyOpening, startStreamingSpeaker } from '../src/renderer/voice/streamingSpeaker'
import type { ReadAloudRoute } from '../src/renderer/speech/speechRoute'

vi.mock('../src/renderer/speech/audioLevels', () => ({
  createLevelMeter: () => ({ analyser: { connect: () => undefined }, levels: () => [] })
}))

const streamed = vi.hoisted(() => ({
  pieces: [] as SpeechPiece[],
  parsedChars: 0,
  route: { source: 'local', modelId: 'kokoro-82m' } as ReadAloudRoute
}))
// Only the local voice is stubbed: it records the pieces the streaming speaker hands it.
vi.mock('../src/renderer/readAloud/readAloudStore', () => ({
  useReadAloudStore: {
    getState: () => ({
      startStreaming: (_key: string, _thread: string | null, speak: (route: unknown, options: { signal: AbortSignal }) => Promise<void>) => {
        const controller = new AbortController()
        const route = streamed.route
        const done = speak(route, { signal: controller.signal })
        return { route, signal: controller.signal, abort: () => controller.abort(), setPaused: () => undefined, done }
      }
    })
  }
}))
vi.mock('../src/renderer/readAloud/localEngine', () => ({
  speakWithLocalStream: async (_model: string, pieces: AsyncIterable<SpeechPiece>) => {
    for await (const piece of pieces) streamed.pieces.push(piece)
  }
}))
vi.mock('../src/renderer/readAloud/providerEngine', () => ({
  speakWithProviderStream: async (_provider: string, _model: string, pieces: AsyncIterable<SpeechPiece>) => {
    for await (const piece of pieces) streamed.pieces.push(piece)
  }
}))
vi.mock('../src/renderer/speech/remoteSpeechClient', () => ({ speakPiecesOnRemoteComputer: async () => undefined }))
// Counts the characters of markdown parsed, the cost that grew with the square of a reply's length.
vi.mock('../src/renderer/readAloud/speechText', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/renderer/readAloud/speechText')>()
  return {
    ...actual,
    markdownToSpeechSentences: (markdown: string, options?: SpeechPipelineOptions) => {
      streamed.parsedChars += markdown.length
      return actual.markdownToSpeechSentences(markdown, options)
    }
  }
})

/** Lets the stubbed voice read what the speaker queued (one turn of the event loop, no timer). */
const drain = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** Streams `reply` in `tokens`-character deltas; returns the pieces and the delta (1-based) that produced the first one. */
async function streamReply(
  reply: string,
  tokens = 4,
  route: ReadAloudRoute = { source: 'local', modelId: 'kokoro-82m' }
): Promise<{ pieces: SpeechPiece[]; firstPieceAt: number; deltas: number }> {
  streamed.pieces = []
  streamed.parsedChars = 0
  streamed.route = route
  const speaker = startStreamingSpeaker('message-1', 'thread-1')!
  let firstPieceAt = 0
  let deltas = 0
  for (let at = 0; at < reply.length; at += tokens) {
    speaker.append(reply.slice(at, at + tokens))
    deltas += 1
    await drain()
    if (!firstPieceAt && streamed.pieces.length > 0) firstPieceAt = deltas
  }
  speaker.finish()
  await speaker.done
  return { pieces: streamed.pieces, firstPieceAt, deltas }
}

const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []

describe('markdownToSpeechChunks (single pure pipeline)', () => {
  it('removes punctuation garbage, nested brackets, URLs, paths, IDs, flags, emojis, and code blocks', () => {
    const cases: Array<[string, RegExp[]]> = [
      ['Merged opencode-rune ([#70567](https://github.com/org/repo/pull/70567), "delete electron").', [/[()[\]{}«»]/, /https?:/]],
      ['Commit on **2026-11-12** (`97352a9c5`, `dbf2a25..e1205da`) in `/home/user/projects/mousse-browser-zero`.', [/[`()[\]{}]/, /97352a9c5/, /\/home\//, /20 26/]],
      ['[Attached files: image-1.webp (/tmp/mousse-attachments/821646cd-6828-4060-addc-d4e5f6a7b8c9-image-1.webp)]\n\nWhy?', [/Attached files/i, /\/tmp\//, /821646cd/]],
      ['All 100 frames at 1280×720 took 25 ms (95th pct 62 ms).', [/×/, /[()]/, /\b1280\b/]],
      ['⚠ Quota reached. Resets in 3h3m59s.', [/⚠/, /3h3m59s/]],
      ['Animation: 665–884 ms → ~300 ms in [PR #3378](https://github.com/mousse-agent/mousse/pull/3378).', [/[→–~[\]()]/, /https?:/]],
      ['```ts\nconst x = 1 + 2\n```\nDone.', [/const x/, /Code block omitted/i]],
      ['| Tool | Cost |\n|---|---|\n| CSS (old) | Low |\n| Web Animations | Very low |', [/\|/, /---/, /[()]/]],
      ['Measured on SC117 `UD-IQ4_XS` (`--vram-reserve-mib 1536`, `--kv k8v4`).', [/--vram/, /--kv/, /[`()]/]]
    ]

    for (const [markdown, forbidden] of cases) {
      const spoken = markdownToSpeechText(markdown)
      expect(spoken.length, `expected spoken text for: ${markdown}`).toBeGreaterThan(0)
      for (const pattern of forbidden) {
        expect(spoken, `pattern ${pattern} leaked into: ${spoken}`).not.toMatch(pattern)
      }
    }
  })

  it('produces natural phrasing for dates, durations, dimensions, PR numbers, ranges, slashes, and arrows', () => {
    expect(markdownToSpeechText('On 2026-11-12 it took 3h3m59s.')).toBe('On November twelfth, twenty twenty-six it took three hours, three minutes, and fifty-nine seconds.')
    expect(markdownToSpeechText('1280×720 at 25 ms.')).toBe('One thousand two hundred eighty by seven hundred twenty at twenty-five milliseconds.'.replace(/^O/, 'o'))
    expect(markdownToSpeechText('Fixed [PR #3378](https://example.com): 665–884 ms → ~300 ms.')).toBe(
      'Fixed PR number three thousand three hundred seventy-eight: six hundred sixty-five to eight hundred eighty-four milliseconds to about three hundred milliseconds.'
    )
    expect(markdownToSpeechText('tunnel / tailscale & LAN')).toBe('tunnel or tailscale and LAN.')
    expect(markdownToSpeechText('Short answer: don\'t build your own.')).toBe("Short answer: don't build your own.")
    expect(markdownToSpeechText('Continue in /home/animatrix/projects/agents/mousse-browser-zero.')).toBe('Continue in mousse browser zero.')
    expect(markdownToSpeechText('All tests passed on `8236d7119`.')).toBe('All tests passed.')
  })

  it('keeps the punctuation a voice pauses on, and reads a dash next to a number as a break or a range', () => {
    const rows: Array<[string, string]> = [
      ['Short answer: yes — it passed; ship it.', 'Short answer: yes — it passed; ship it.'],
      ['Kokoro sounds rushed – flat even.', 'Kokoro sounds rushed — flat even.'],
      ['Keep it short - really short.', 'Keep it short — really short.'],
      ['It is on step 1—do this first.', 'It is on step one — do this first.'],
      ['It takes 2—3 minutes.', 'It takes two to three minutes.'],
      ['Pages 2—3, then 7.', 'Pages two to three, then seven.'],
      ['Read pages 2—3.', 'Read pages two to three.'],
      ['Use 5 - 9 workers.', 'Use five to nine workers.'],
      ['Wait 0.5 - 1.5 seconds.', 'Wait zero point five — one point five seconds.'],
      ['From 10:30 - 11:00.', "From ten thirty to eleven o'clock."],
      ['Er sagte „ja“ dazu.', 'Er sagte "ja" dazu.'],
      ['A 27" monitor and a "big" desk.', 'A twenty-seven" monitor and a "big" desk.'],
      ['He said “ship it” and we did.', 'He said "ship it" and we did.'],
      ["It’s done.", "It's done."],
      ['Set it to `""` now.', 'Set it to now.'],
      ['Wait —, then go.', 'Wait — then go.'],
      ['Done — . Next.', 'Done. Next.'],
      ['Cached (about 2 seconds) and logged.', 'Cached, about two seconds, and logged.']
    ]
    for (const [markdown, spoken] of rows) expect(markdownToSpeechText(markdown), markdown).toBe(spoken)
  })

  it('says times, scores, units and dates as people do, and keeps the word after them apart', () => {
    const rows: Array<[string, string]> = [
      ['Between 9:30 and 10:15 tomorrow.', 'Between nine thirty and ten fifteen tomorrow.'],
      ['**9:30** gym', 'nine thirty gym.'],
      ['At 6:05 am, or 6:05am, or 6.05 am today.', 'At six oh five am, or six oh five am, or six oh five am today.'],
      ['Sleep 11:00-7:30.', "Sleep eleven o'clock to seven thirty."],
      ['Meet 9:30 pm – 10:30 pm.', 'Meet nine thirty pm to ten thirty pm.'],
      ['It was 7/10, open 24/7, on 28/12.', 'It was seven out of ten, open twenty-four seven, on twenty-eight twelve.'],
      ['Use 2/3 cup and 1/2 spoon.', 'Use two thirds cup and one half spoon.'],
      ['₹1,500/month for 3-4 min.', 'one thousand five hundred rupees per month for three to four minutes.'],
      ['30g protein, 1 L water, 10k steps.', 'thirty grams protein, one liter water, ten thousand steps.'],
      ['Hold 30 sec, 3 x 10 at 45 lbs, about 450 kcal.', 'Hold thirty seconds, three by ten at forty-five pounds, about four hundred fifty calories.'],
      ['A 4K screen on 5G.', 'A 4K screen on 5G.'],
      ['Due Dec 28.', 'Due December twenty-eighth.'],
      ['Use 9/8 of a cup, then 3/5 of the rest.', 'Use nine eighths of a cup, then three fifths of the rest.'],
      ['Hmm, the 9:30 one. Mm-hmm.', 'the nine thirty one.'],
      ['Use 10 mm of clearance, mmm, or 5mm.', 'Use ten millimeters of clearance, or five millimeters.']
    ]
    for (const [markdown, spoken] of rows) expect(markdownToSpeechText(markdown), markdown).toBe(spoken)
  })

  it('pauses like someone talking: comma < dash or colon < sentence, and paragraphs longest', () => {
    const pauses = markdownToSpeechChunks(
      'First we read the whole configuration file from disk, then we check every single key against the schema. A second sentence follows here.\n\nA new paragraph.',
      { fastStart: false, maxChars: 80 }
    ).map((c) => [c.text.at(-1), c.pauseAfter] as const)
    const pauseAfter = (mark: string): number => pauses.find(([last]) => last === mark)![1]
    expect(pauseAfter(',')).toBeGreaterThanOrEqual(0.18)
    expect(pauseAfter('.')).toBeGreaterThanOrEqual(0.45)
    expect(pauses.at(-1)![1]).toBeGreaterThanOrEqual(0.7)
    const dash = markdownToSpeechChunks('First we read the whole configuration file from disk — then we check every key against it.', { fastStart: false, maxChars: 70 })
    expect(dash[0]!.text.endsWith('—')).toBe(true)
    expect(dash[0]!.pauseAfter).toBeGreaterThan(pauseAfter(','))
    expect(dash[0]!.pauseAfter).toBeLessThan(pauseAfter('.'))
  })

  it('speaks a reference for code-only messages and returns no chunks for emoji-only messages', () => {
    expect(markdownToSpeechChunks('```js\nconsole.log(1)\n```').map((c) => c.text)).toEqual(["There's a code snippet in chat for your reference."])
    expect(markdownToSpeechChunks('🎉🚀')).toEqual([])
  })

  it('assigns shorter pauses to mid-sentence clauses than paragraphs and never splits inside number words', () => {
    const chunks = markdownToSpeechChunks('All 100 changing frames at 1280×720 showed the expected color.\n\nNext heading\n\nFinal line here.')
    expect(chunks.some((c) => /\b(one|two|seven)\s*$/.test(c.text))).toBe(false)
    expect(chunks[0]!.pauseAfter).toBeLessThan(chunks.at(-2)!.pauseAfter)
  })
})

/**
 * Every voice's text front end gets the kept punctuation as marks it knows. The sets were read
 * from each model's own files at the revisions pinned in src/shared/readAloud.ts: Pocket's English
 * `tokenizer.json`, Supertonic's `unicode_indexer.json`, and Phonon's `tokenizer.json`, whose
 * normalizer turns `; : ( ) …` into commas and full stops and an em dash into a plain space.
 */
describe('kept punctuation on every voice', () => {
  const replies = [
    'Short answer: yes — the build passed; ship it.',
    "It's on step 1—do this first, then pages 2—3.",
    'He said “ship it” — and we did.',
    "Here's the plan: first, the cache (it's faster); then the logs."
  ]
  const MARK = /[^\p{L}\p{N}\s'-]/gu
  const marks = (text: string): string[] => text.match(MARK) ?? []
  const spoken = replies.map((reply) => markdownToSpeechText(reply))

  it('says the same words with the same marks on Kokoro and Kitten, each mark a token of the model', async () => {
    const kokoro = KokoroTokenizer.fromJson(JSON.parse(readFileSync(join(__dirname, 'fixtures', 'kokoro', 'tokenizer.json'), 'utf8')))
    const lexicon = await readMisakiLexicon(join(__dirname, '..', 'resources', 'misaki'), false)
    const boundary = kokoro.encode('')[0]
    for (const text of spoken) {
      expect(marks(text).length, text).toBeGreaterThan(1)
      const kokoroPhones = await kokoroPhonemes(text, 'a', lexicon)
      const kokoroMarks = marks(kokoroPhones).filter((m) => m !== 'ː')
      expect(kokoroMarks.map((m) => (m === '“' || m === '”' ? '"' : m)), text).toEqual(marks(text))
      for (const mark of kokoroMarks) expect(kokoro.encode(mark)[1], mark).not.toBe(boundary)
      const kittenPhones = await phonemizeKeepingPunctuation(text)
      expect(marks(kittenPhones).filter((m) => m !== 'ː'), text).toEqual(marks(text))
      for (const mark of marks(text)) expect(kittenTokens(mark), mark).toHaveLength(4)
    }
  })

  it('hands Pocket, Phonon and Supertonic the same words with only marks their vocabularies have', () => {
    const POCKET_EN = new Set([...';:,.!?—"'])
    const PHONON = new Set([...',.!?";:'])
    const SUPERTONIC = new Set([...';:,.!?"()'])
    const pocketEnglish = { ...PHONON_TEXT, replaceCharacters: {} }
    for (const text of spoken) {
      const pocket = preparePocketText(text, pocketEnglish).text
      const phonon = preparePocketText(text, PHONON_TEXT).text
      const supertonic = supertonicText(text).replace(/^<na>|<\/na>$/g, '')
      for (const [name, prepared, known] of [['Pocket', pocket, POCKET_EN], ['Phonon', phonon, PHONON], ['Supertonic', supertonic, SUPERTONIC]] as const) {
        expect(words(prepared), `${name}: ${prepared}`).toEqual(words(text))
        expect(marks(prepared).filter((m) => !known.has(m)), `${name}: ${prepared}`).toEqual([])
      }
      // Phonon and Supertonic have no em dash: a comma keeps its pause.
      const commas = (t: string): number => marks(t).filter((m) => m === ',' || m === '—').length
      expect(commas(phonon), phonon).toBe(commas(text))
      expect(commas(supertonic), supertonic).toBe(commas(text))
    }
  })
})

describe('streaming speaker', () => {
  it('emits grouped spoken references for rich blocks and attachments, deduplicating only explicit mentions in human prose', () => {
    const bigTable = '| A | B | C |\n|---|---|---|\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |\n| 7 | 8 | 9 |\n| 10 | 11 | 12 |'
    const tinyTable = '| A | B |\n|---|---|\n| 1 | 2 |'
    const rows: Array<[string, string, SpeechPipelineOptions?]> = [
      ['```ts\nconst a = 1\n```\n\n```ts\nconst b = 2\n```', 'There are two code snippets in chat for your reference.'],
      ['```mermaid\ngraph TD\nA-->B\n```', "There's a diagram in chat for your reference."],
      [bigTable, "There's a table in chat for your reference."],
      [bigTable, "There's a table in the document for your reference.", { surface: 'document' }],
      [tinyTable, 'one, B two.'],
      ['```mousse-applet\n{"title":"Budget"}\n```', 'The Budget applet is in chat for your reference.', { attachments: { applets: ['Budget'] } }],
      ['', "There's a file attached in chat for your reference.", { attachments: { files: 1 } }],
      ['![chart](https://example.com/chart.png)', "There's an image in chat for your reference."],
      ['[www.example.com](http://www.example.com)', "There's a link in chat for your reference."],
      ['$$\\frac{a}{b} = c$$', "There's a formula in chat for your reference."],
      ['E = mc² and x > 0.', 'E mc² and x zero.'],
      // Generic prose and "Here's the command:" must not suppress the reference.
      ['The results are below average.\n\n' + bigTable, "The results are below average. There's a table in chat for your reference."],
      ["Here's the command:\n\n```sh\nls\n```", "Here's the command. There's a code snippet in chat for your reference."],
      // Explicit pointer + noun suppresses the reference.
      ['Check the table below.\n\n' + bigTable, 'Check the table below.'],
      // A synthetic image reference never suppresses a subsequent file reference.
      ['![a](https://x.test/a.png)\n![b](https://x.test/b.png)', "There are two images in chat for your reference. There's a file attached in chat for your reference.", { attachments: { files: 1 } }],
      // Titled applet mentioned with "applet" suppresses duplicate reference.
      ['The Budget applet is ready.\n\n```mousse-applet\n{"title":"Budget"}\n```', 'The Budget applet is ready.'],
      // R7: escaped display math emits formula ref; two inline display blocks do not drop prose between them.
      ['\\[x^2+y^2=z^2\\]', "There's a formula in chat for your reference."],
      ['$$x=1$$ does not imply $$y=2$$', 'does not imply.'],
      // R8: hard breaks inside pure image or bare-link paragraphs still classify as references.
      ['![a](https://x.test/a.png)  \n![b](https://x.test/b.png)', 'There are two images in chat for your reference.'],
      ['https://example.com  \nhttps://example.org', 'There are two links in chat for your reference.'],
      // R9: kind-aware global pointer and plural nouns (including singular "patch" and excluding "for your reference").
      ['See the code in chat.\n\n```sh\nls\n```', 'See the code in chat. There\'s a file attached in chat for your reference.', { attachments: { files: 1 } }],
      ['See the code in chat for your reference.\n\nhttps://example.com', "See the code in chat for your reference. There's a link in chat for your reference."],
      ['See the patch below.\n\n```diff\n-a\n+b\n```', 'See the patch below.'],
      ['Check the attached files.', 'Check the attached files.', { attachments: { files: 2 } }]
    ]
    for (const [markdown, expected, opts] of rows) {
      expect(markdownToSpeechText(markdown, opts), markdown).toBe(expected)
    }
    expect(unmentionedAttachmentReferences('', { applets: ['Timer', 'Notes'], files: 2 }, 'document'))
      .toBe('The Timer and Notes applets are in the document for your reference. There are two files attached in the document for your reference.')
  })

  it('has a voice that can act laugh, sigh and cheer where the reply has the emoji for it, and every other voice skip it', () => {
    const eleven = speechCapabilitiesFor({ source: 'provider', providerId: 'speech-elevenlabs', modelId: 'eleven_v4_turbo', label: 'v4 Turbo' })
    const orpheus = speechCapabilitiesFor({ source: 'provider', providerId: 'groq', modelId: 'canopylabs/orpheus-v1-english', label: 'Orpheus EN' })
    expect(speechCapabilitiesFor({ source: 'provider', providerId: 'speech-groq', modelId: 'canopylabs/orpheus-v1-english', label: 'Orpheus EN' })).toEqual(orpheus)
    const reply = 'You have three things today. 😂 The dentist is the easy one!🎉🎉 Your flight is late.\n\n😮‍💨 It leaves at 9:30 😢'
    const said = (capabilities: ReturnType<typeof speechCapabilitiesFor>) => markdownToSpeechText(reply, { capabilities })
    expect(said(eleven)).toBe('You have three things today. [laughs] The dentist is the easy one! [excited] Your flight is late. [sighs] It leaves at nine thirty [sad].')
    expect(said(orpheus)).toBe('You have three things today. [laugh] The dentist is the easy one! [excited] Your flight is late. [sigh] It leaves at nine thirty [sad].')
    const plain = 'You have three things today. The dentist is the easy one! Your flight is late. It leaves at nine thirty.'
    for (const target of [
      { source: 'provider', providerId: 'speech-elevenlabs', modelId: 'eleven_flash_v2_5', label: 'Flash' },
      { source: 'local', modelId: 'kokoro-82m', label: 'Kokoro' },
      { source: 'local', modelId: 'supertonic-3', label: 'Supertonic' }
    ] as const) expect(said(speechCapabilitiesFor(target)), target.label).toBe(plain)
    // Another computer's voice decides for itself, so it is sent the emoji.
    expect(said(speechCapabilitiesFor({ source: 'remote', node: 'nod_pc' }))).toContain('😂 The dentist')
    // Other emoji, and any emoji inside code, ask for nothing.
    expect(markdownToSpeechText('Done 👍, run `echo 😂` now.', { capabilities: eleven })).toBe('Done, run echo now.')
  })

  it('keeps stage directions out of v2 and literal examples out of the acting channel', () => {
    const say = (modelId: string, text: string) => markdownToSpeechText(text, {
      capabilities: speechCapabilitiesFor({ source: 'provider', providerId: 'speech-elevenlabs', modelId, label: 'Eleven' })
    })
    expect(say('eleven_multilingual_v2', '[laughs] Good one. [sighs] Back to work.')).toBe('Good one. Back to work.')
    expect(say('eleven_v3', '😂 Good one.')).toBe('[laughs] Good one.')
    expect(say('eleven_v3', 'No joke here.')).toBe('No joke here.')
    expect(say('eleven_multilingual_v2', 'Use `[laughs]` and [label] here.')).toMatch(/laughs.*label/)
    expect(say('eleven_multilingual_v2', '[laughs](https://example.org)')).toContain('laughs')
    const capabilities = speechCapabilitiesFor({ source: 'local', modelId: 'supertonic-3', label: 'Supertonic' })
    expect(markdownToSpeechText('<laugh> Good one. 🎉 Done.', { capabilities })).toBe('<laugh> Good one. Done.')
    expect(markdownToSpeechChunks('<laugh>', { capabilities })).toEqual([])
  })

  it('never sends a voice an act on its own, which it would refuse', () => {
    const capabilities = speechCapabilitiesFor({ source: 'provider', providerId: 'speech-elevenlabs', modelId: 'eleven_v4_turbo', label: 'v4 Turbo' })
    expect(markdownToSpeechChunks('😂', { capabilities })).toEqual([])
    expect(markdownToSpeechChunks('- 😂\n- Milk', { capabilities }).map((chunk) => chunk.text)).toEqual(['Milk.'])
    const [last, ...none] = markdownToSpeechSentences('The dentist is the easy one. 😂', { capabilities })
    expect(none).toEqual([])
    expect(last).toMatchObject({ text: 'The dentist is the easy one. [laughs]', displayText: 'The dentist is the easy one. 😂' })
    // While the reply arrives, what was already said never changes under it.
    const reply = 'The dentist is the easy one. 😂 Want me to move it? 😂'
    const texts = Array.from({ length: reply.length }, (_, end) => markdownToSpeechSentences(reply.slice(0, end + 1), { capabilities }).slice(0, -1).map((sentence) => sentence.text).join(' '))
    for (const [index, text] of texts.entries()) if (index > 0) expect(text.startsWith(texts[index - 1]!), text).toBe(true)
  })

  it('preserves engine-specific parentheses and directions only when the engine supports them', () => {
    const kokoro = speechCapabilitiesFor({ source: 'local', modelId: 'kokoro-82m', label: 'Kokoro' })
    expect(markdownToSpeechText('Cached (about 2 seconds) and empty ().', { capabilities: kokoro })).toBe('Cached (about two seconds) and empty.')
    expect(markdownToSpeechText('Hi <laugh> there [cheerful].', { capabilities: kokoro })).toBe('Hi there, cheerful.')

    // Supertonic 3 says most of its own tags out loud ("yawn", "throat clear"), so emoji never add one.
    const supertonic = speechCapabilitiesFor({ source: 'local', modelId: 'supertonic-3', label: 'Supertonic' })
    expect(markdownToSpeechText('Hi there <sigh> <yawn>.', { capabilities: supertonic })).toBe('Hi there.')

    const orpheusEn = speechCapabilitiesFor({ source: 'provider', providerId: 'groq', modelId: 'canopylabs/orpheus-v1-english', label: 'Orpheus EN' })
    expect(markdownToSpeechText('[CHEERFUL] [professionally] [authoritatively] [formally] [confidently] [casual] Hi, this is for you [FYI] and [laugh](https://example.com).', { capabilities: orpheusEn, english: true }))
      .toBe('[cheerful] [professionally] [authoritatively] [formally] [confidently] [casual] Hi, this is for you, for your information, and laugh.')

    const orpheusAr = speechCapabilitiesFor({ source: 'provider', providerId: 'groq', modelId: 'canopylabs/orpheus-arabic-saudi', label: 'Orpheus AR' })
    expect(markdownToSpeechText('[whisper] Hi <laugh>.', { capabilities: orpheusAr })).toBe('whisper, Hi.')

    const remote = speechCapabilitiesFor({ source: 'remote', node: 'nod_pc' })
    expect(markdownToSpeechText('Hi (quietly) [whisper].', { capabilities: remote })).toBe('Hi (quietly) [whisper].')
  })

  it('enforces maxChars as a hard ceiling in splitSpeechChunks for number phrases and oversized tokens', () => {
    const expanded = markdownToSpeechText('123456789 987654321 123456789')
    expect(expanded.length).toBeGreaterThan(200)
    const chunks = splitSpeechChunks(expanded, 200)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(200)

    const tokenChunks = splitSpeechChunks('x'.repeat(450), 200)
    expect(tokenChunks.map((c) => c.length)).toEqual([200, 200, 51])

    const surrogateChunks = splitSpeechChunks('a'.repeat(199) + '𠀀' + 'b'.repeat(20), 200)
    for (const chunk of surrogateChunks) {
      expect(chunk.length).toBeLessThanOrEqual(200)
      expect(chunk.isWellFormed()).toBe(true)
    }
  })

  it('does not append a period to mid-sentence Supertonic cuts', () => {
    expect(supertonicText('Wait for it', 'na', { startsMidSentence: false, endsMidSentence: true })).toBe('<na>Wait for it</na>')
    expect(supertonicText('Wait for it', 'na', { startsMidSentence: false, endsMidSentence: false })).toBe('<na>Wait for it.</na>')
  })

  it('starts on a clause break or long run-on without arbitrary 6-word chops, and keeps short first sentences whole', async () => {
    expect(earlyOpening('Sure so the main reason it failed ')).toBeNull()
    expect(earlyOpening('First of all, the cache was stale ')).toBe('First of all,')
    expect(earlyOpening('One two three four five six and seven eight nine ten eleven twelve thirteen fourteen ')).toBe('One two three four five six')

    const first = createStreamSegmenter()({ text: 'Here is a complete opening sentence with more than sixty characters in total.', continues: false })
    expect(first).toHaveLength(1)
    const clause = createStreamSegmenter()({ text: 'Even though the build ran smoothly across every single check last night,', continues: true })
    expect(clause).toHaveLength(1)

    const long = await streamReply('Sure so the main reason it failed is the cache. More words follow here.', 1)
    expect(long.pieces[0]).toMatchObject({ text: 'Sure so the main reason it failed is the cache.', pauseAfter: 0.5 })
    const short = await streamReply('Yes. It worked fine in the end, as we hoped.', 1)
    expect(short.pieces[0]!.text).toBe('Yes.')
    expect(short.firstPieceAt).toBe('Yes. I'.length)

    // R1: unclosed parenthesis on Kokoro is held back until closed (no `,` vs `(` prefix mismatch).
    const parenStream = await streamReply('I handled this (including the tests) and it worked. Here are the results.', 3)
    expect(parenStream.pieces.map((p) => p.text)).toEqual([
      'I handled this (including the tests) and it worked.',
      'Here are the results.'
    ])

    // R2: streaming image markdown in tiny deltas does not emit `!` or break prefix matching.
    const imageStream = await streamReply('![chart](https://example.com/chart.png)', 3)
    expect(imageStream.pieces.map((p) => p.text)).toEqual(["There's an image in chat for your reference."])

    // R3: GFM table without leading pipes is held back whole even on 2-char deltas.
    const noPipeTable = await streamReply('A | B\n---|---\na | b\nc | d\ne | f\ng | h', 2)
    expect(noPipeTable.pieces.map((p) => p.text)).toEqual(["There's a table in chat for your reference."])

    // R5: consecutive code fences separated by a blank line coalesce into one reference.
    const twoCodes = await streamReply('```ts\nconst a = 1\n```\n\n```ts\nconst b = 2\n```', 4)
    expect(twoCodes.pieces.map((p) => p.text)).toEqual(['There are two code snippets in chat for your reference.'])

    // R5 re-check: partial second URL after a buffered link does not break prefix matching for later prose.
    streamed.pieces = []
    const linkSpeaker = startStreamingSpeaker('message-links', 'thread-1')!
    linkSpeaker.append('https://example.com\n\nhtt')
    await drain()
    linkSpeaker.append('ps://example.org\n\nDone.')
    await drain()
    linkSpeaker.finish()
    await linkSpeaker.done
    expect(streamed.pieces.map((p) => p.text)).toEqual([
      'There are two links in chat for your reference.',
      'Done.'
    ])

    // Provider streaming skips mid-clause earlyOpening and gathers complete sentences.
    const provider = await streamReply(
      'First sentence here, with a pause. Second sentence continues the thought cleanly.',
      2,
      { source: 'provider', providerId: 'openai', modelId: 'gpt-4o-mini-tts', label: 'OpenAI' }
    )
    expect(provider.pieces).toMatchObject([{ text: 'First sentence here, with a pause. Second sentence continues the thought cleanly.', pauseAfter: 0.75 }])

    // Growing pipe tables are held back whole until finished, never leaking early rows.
    const tableStream = await streamReply(
      'Intro.\n\n| A | B |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n| 5 | 6 |\n| 7 | 8 |\n\nDone.',
      3
    )
    expect(tableStream.pieces.map((p) => p.text)).toEqual([
      'Intro.',
      "There's a table in chat for your reference.",
      'Done.'
    ])
  })

  // What a list can hold: tight and loose items, nested lists both ways, more items than fingers, code between and
  // inside items, numbers the reply gives by itself, items that already say their place, another script.
  const CODE = "There's a code snippet in chat for your reference."
  const LISTS: Array<[name: string, markdown: string, spoken: string]> = [
    ['numbered items', 'Do this:\n\n1. Open the door.\n2. Close it\n3. Lock it.\n\nThat is all.', 'Do this. First, Open the door. Second, Close it. Third, Lock it. That is all.'],
    ['a list right under its first line', 'Here are the steps:\n1. Open the front door, then wait.\n2. Close it.', 'Here are the steps. First, Open the front door, then wait. Second, Close it.'],
    ['blank lines between items', '1. Open the door.\n\n2. Close it.\n\n3. Lock it.', 'First, Open the door. Second, Close it. Third, Lock it.'],
    ['every item written as 1', '1. Open the door.\n\n1. Close it.\n\n1. Lock it.\n\nDone.', 'First, Open the door. Second, Close it. Third, Lock it. Done.'],
    ['numbers with a bracket', '1) Open the door.\n2) Close it.', 'First, Open the door. Second, Close it.'],
    ['bullets', 'You need:\n\n- Two eggs\n- Some milk\n* * *\n+ A pan', 'You need. Two eggs. Some milk. A pan.'],
    ['a list in a numbered item', '1. Set it up.\n   1. Open settings.\n   2. Pick a voice.\n      - Any will do.\n2. Start talking.', 'First, Set it up. Open settings. Pick a voice. Any will do. Second, Start talking.'],
    ['numbers in a bullet', '- In the morning:\n  1. Wake up.\n  2. Eat.\n- At night, sleep.', 'In the morning. First, Wake up. Second, Eat. At night, sleep.'],
    ['a long list', Array.from({ length: 23 }, (_, index) => `${index + 1}. Do it.`).join('\n'), 'First, Do it. Second, Do it. Third, Do it. Fourth, Do it. Fifth, Do it. Sixth, Do it. Seventh, Do it. Eighth, Do it. Ninth, Do it. Tenth, Do it. Eleventh, Do it. Twelfth, Do it. Thirteenth, Do it. Fourteenth, Do it. Fifteenth, Do it. Sixteenth, Do it. Seventeenth, Do it. Eighteenth, Do it. Nineteenth, Do it. Twentieth, Do it. Twenty-first, Do it. Twenty-second, Do it. Twenty-third, Do it.'],
    ['code between items', '1. Install it.\n\n```sh\n1. not said\n```\n\n2. Start it.', `First, Install it. ${CODE} Second, Start it.`],
    ['code in an item', '1. Install it:\n\n   ```sh\n   npm ci\n   ```\n\n2. Start it.', `First, Install it. ${CODE} Second, Start it.`],
    ['an item that is only code', '1. Install it.\n2. ```sh\n   npm start\n   ```\n3. Open it.', `First, Install it. ${CODE} Third, Open it.`],
    ['items that say their own place', '1. First, open the door.\n2. **Second**, close it.\n3. Finally, lock it.', 'First, open the door. Second, close it. Third, Finally, lock it.'],
    ['an answer that is a number', '42. Want another one?', 'forty-two. Want another one?'],
    ['a small number as the answer', '7. That is how many days there are.', 'seven. That is how many days there are.'],
    ['a number alone', '42.', 'forty-two.'],
    ['a year', 'When was it?\n\n2024. It was a good year.', 'When was it? two thousand twenty-four. It was a good year.'],
    ['numbers in a sentence', 'It took 3.5 hours, not 2. Version 1.5 is out.', 'It took three point five hours, not two. Version one point five is out.'],
    ['a list in another script', '1. Откройте дверь.\n2. Закройте её.', 'Откройте дверь. Закройте её.']
  ]
  it.each(LISTS)('reads a list the way it is said, whole or cut anywhere: %s', async (_name, markdown, spoken) => {
    expect(markdownToSpeechText(markdown)).toBe(spoken)
    for (const size of [1, 2, 3, 4, 5, 7, 11, markdown.length]) {
      const { pieces } = await streamReply(markdown, size)
      expect(pieces.map((piece) => piece.text).join(' '), `${size} at a time`).toBe(spoken)
    }
  })

  it('leaves a longer fence open until its own closing line, however the reply is cut', async () => {
    const reply = 'Before.\n\n````md\nInside one.\n\n```sh\nInside two.\n\nInside three.\n```\n\nInside four.\n````\n\nAfter.'
    for (let size = 1; size <= reply.length; size++) {
      const { pieces } = await streamReply(reply, size)
      expect(pieces.map((piece) => piece.text), `${size} at a time`).toEqual(['Before.', "There's a code snippet in chat for your reference.", 'After.'])
    }
  })

  it('speaks every word once, in order, with each piece carrying its pause', async () => {
    const replies = [
      'Sure. The cache was stale, so I cleared it. Then the build ran again. It passed on the first try. The tests took two minutes. Nothing else changed.\n\nWant the logs?',
      '## Setup\n\nRun this:\n\n```sh\nnpm ci\n\nnpm test\n```\n\n- First item here.\n- Second item here.\n\nDone — that is all.',
      '1. **Install**\n\n    Run the installer and wait for it.\n\n2. **Check**\n\n    Open the app.\n\nEr sagte ja" dazu. Sie sagte nein" dazu. Wait 0.5 - 1.5 seconds.'
    ]
    for (const reply of replies) {
      const { pieces } = await streamReply(reply)
      expect(words(pieces.map((p) => p.text).join(' ')), reply).toEqual(words(markdownToSpeechText(reply)))
      for (const piece of pieces.filter((p) => !p.continues)) expect(piece.pauseAfter, piece.text).toBeGreaterThan(0)
    }
    const { pieces } = await streamReply(replies[0]!)
    // The first sentence goes alone; later ones are gathered so the voice carries across them.
    expect(pieces.length).toBeLessThan(7)
    const endOfParagraph = pieces.find((p) => p.text.endsWith('Nothing else changed.'))!
    const midParagraph = pieces.find((p) => p.text === 'Sure.')!
    expect(endOfParagraph.pauseAfter).toBeGreaterThan(midParagraph.pauseAfter!)
  })

  it('parses each block, not the whole reply, as tokens arrive', async () => {
    const paragraph = 'The cache was stale, so I cleared it and ran the build again. It passed on the first try, and the tests took two minutes.'
    const reply = Array.from({ length: 40 }, () => paragraph).join('\n\n')
    const { deltas } = await streamReply(reply)
    expect(deltas).toBeGreaterThan(1000)
    // Re-parsing everything on every token costs about reply length × deltas / 2 (over 2.5 million here).
    expect(streamed.parsedChars).toBeLessThan(reply.length * 5)
  })
})

describe('transitionReadAloud (explicit playback state machine)', () => {
  it('allows only valid transitions and ignores impossible ones', () => {
    const cases: Array<[ReadAloudStatus, ReadAloudEvent, ReadAloudStatus]> = [
      ['idle', 'start', 'loading'],
      ['idle', 'ready', 'idle'],
      ['idle', 'pause', 'idle'],
      ['idle', 'resume', 'idle'],
      ['loading', 'ready', 'playing'],
      ['loading', 'pause', 'paused'],
      ['loading', 'stop', 'idle'],
      ['loading', 'fail', 'idle'],
      ['loading', 'resume', 'loading'],
      ['playing', 'pause', 'paused'],
      ['playing', 'end', 'idle'],
      ['playing', 'stop', 'idle'],
      ['playing', 'resume', 'playing'],
      ['paused', 'resume', 'playing'],
      ['paused', 'stop', 'idle'],
      ['paused', 'end', 'idle'],
      ['paused', 'pause', 'paused']
    ]
    for (const [from, event, expected] of cases) {
      expect(transitionReadAloud(from, event), `${from} + ${event}`).toBe(expected)
    }
  })
})

describe('AudioQueuePlayer & trimSilence', () => {
  it('schedules clips back-to-back with pauseAfter gaps and stops all sources on dispose', () => {
    const scheduled: Array<{ start: number; stop: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; end: () => void }> = []
    let closed = false
    vi.stubGlobal('AudioContext', class {
      currentTime = 0
      destination = {}
      resume = async () => undefined
      suspend = async () => undefined
      close = async () => { closed = true }
      createBuffer = (_c: number, length: number, rate: number) => ({ duration: length / rate, copyToChannel: () => undefined })
      createBufferSource = () => {
        const node = {
          buffer: null,
          onended: null,
          connect: () => undefined,
          disconnect: vi.fn(),
          stop: vi.fn(),
          start: (at: number) => scheduled.push({ start: at, stop: node.stop, disconnect: node.disconnect, end: () => (node.onended as (() => void) | null)?.() })
        }
        return node
      }
    })
    try {
      const controller = new AbortController()
      const onPlaying = vi.fn()
      const onIdle = vi.fn()
      const player = new AudioQueuePlayer({
        signal: controller.signal,
        onPlaying,
        onIdle,
        voice: undefined,
        speed: () => 1,
        pause: new PauseGate(),
        onLevels: () => undefined
      }, () => undefined)
      const clip = new Float32Array(24_000).fill(0.2) // 1.0s at 24kHz
      player.enqueue(clip, 24_000, 0.25)
      player.enqueue(clip, 24_000, 0)
      expect(onPlaying).toHaveBeenCalledTimes(1)
      expect(scheduled).toHaveLength(2)
      expect(scheduled[1]!.start - scheduled[0]!.start).toBeCloseTo(1.25, 3)

      // Idle only once both are over; more audio then plays anew.
      scheduled[0]!.end()
      expect(onIdle).not.toHaveBeenCalled()
      scheduled[1]!.end()
      expect(onIdle).toHaveBeenCalledTimes(1)
      player.enqueue(clip, 24_000, 0)
      expect(onPlaying).toHaveBeenCalledTimes(2)

      player.dispose()
      expect(closed).toBe(true)
      expect(player.activeCount).toBe(0)
      for (const s of scheduled.slice(2)) {
        expect(s.stop).toHaveBeenCalledTimes(1)
        expect(s.disconnect).toHaveBeenCalledTimes(1)
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('trims silence padding but keeps 40 ms before and 140 ms after, fading a cut tail without touching the input', () => {
    const samples = new Float32Array(24_000).fill(0.004)
    samples.fill(0.3, 12_000, 14_400) // 0.1s loud in the middle, faint noise around it
    const trimmed = trimSilence(samples, 24_000)
    expect(trimmed.length).toBe(2400 + 960 + 3360)
    expect(trimmed.at(-1)).toBe(0)
    expect(trimmed[960 + 2400]).toBeCloseTo(0.004)
    expect(samples.every((v, i) => v === (i >= 12_000 && i < 14_400 ? Math.fround(0.3) : Math.fround(0.004)))).toBe(true)
    // Sound that runs to the very end is not cut, so it does not fade either.
    const toEnd = new Float32Array(2400).fill(0.3)
    expect(trimSilence(toEnd, 24_000).at(-1)).toBeCloseTo(0.3)
  })
})

describe('an audio output that fails while a reply is read', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  /** As Chromium does it: a failed output suspends the context and says so in an `error` event alone. */
  function speakers({ comesBack = true } = {}) {
    const context = {
      state: 'running' as string,
      currentTime: 0,
      onerror: null as (() => void) | null,
      resumed: 0,
      resume: async () => {
        context.resumed++
        if (comesBack) context.state = 'running'
      },
      fail: () => {
        context.state = 'suspended'
        context.onerror?.()
      }
    }
    return context
  }
  const watch = (context: ReturnType<typeof speakers>, paused = () => false) => {
    const onLost = vi.fn()
    keepSounding(context as unknown as AudioContext, { paused, onLost })
    return onLost
  }

  it('sounds again each time, however often it fails, as long as it plays in between', () => {
    const context = speakers()
    const onLost = watch(context)
    for (let time = 1; time <= 6; time++) {
      context.currentTime = time * 2
      context.fail()
      vi.advanceTimersByTime(0)
      expect(context.state).toBe('running')
    }
    expect(onLost).not.toHaveBeenCalled()
  })

  it.each([
    ['fails again each time', 12],
    ['never answers, as after a restart of the sound server', 1]
  ])('gives up, once, when the output %s', (_what, errors) => {
    const context = speakers({ comesBack: false })
    const onLost = watch(context)
    for (let error = 0; error < errors; error++) {
      context.fail()
      vi.advanceTimersByTime(1_000)
    }
    vi.advanceTimersByTime(20_000)
    expect(context.resumed).toBe(3)
    expect(onLost).toHaveBeenCalledExactlyOnceWith(expect.any(Error))
  })

  it('says so when the output is still gone as a held reply goes on', () => {
    const context = speakers({ comesBack: false })
    let held = true
    const onLost = watch(context, () => held)
    context.fail()
    vi.advanceTimersByTime(60_000)
    expect(onLost).not.toHaveBeenCalled()
    held = false
    vi.advanceTimersByTime(20_000)
    expect(onLost).toHaveBeenCalledOnce()
  })

  it.each([
    ['held by the person speaking over it', (_context: ReturnType<typeof speakers>, hold: () => void) => hold()],
    ['over', (context: ReturnType<typeof speakers>, _hold: () => void) => { context.state = 'closed' }]
  ])('stays silent when the reply is %s before the output is back', (_what, meanwhile) => {
    const context = speakers()
    let held = false
    watch(context, () => held)
    context.fail()
    meanwhile(context, () => { held = true })
    vi.advanceTimersByTime(5_000)
    expect(context.resumed).toBe(0)
  })
})

describe('sentence highlight spans and playback clock', () => {
  it('assigns null text with real spoken weight to synthetic references, aligns quoted prose, formats tiny table display text, and keeps split sentence IDs steady', () => {
    // Mixed prose + synthetic code reference keeps both spans with real spoken weights.
    const mixed = markdownToSpeechChunks('Yes.\n\n```ts\nconst x = 1\n```', { fastStart: false })
    expect(mixed).toHaveLength(2)
    expect(mixed[0]!.spans).toEqual([{ id: 1, text: 'Yes.', weight: 4 }])
    expect(mixed[1]!.spans).toEqual([{ id: 2, text: null, weight: mixed[1]!.text.length }])

    // Quoted prose splits into 2 display sentences matching 2 spoken sentences 1:1.
    const quoted = markdownToSpeechSentences('He said “Yes.” Next sentence.')
    expect(quoted).toHaveLength(2)
    expect(quoted[0]!.displayText).toBe('He said "Yes."')
    expect(quoted[1]!.displayText).toBe('Next sentence.')

    // Tiny table row displayText joins raw cell values with spaces for DOM cell matching.
    const table = markdownToSpeechSentences('| Name | Value |\n|---|---|\n| Ada | 42 |')
    expect(table).toHaveLength(1)
    expect(table[0]!.displayText).toBe('Ada 42')

    // Single long sentence split across chunks shares one ID and full display text on every fragment.
    const longSentence = 'This single sentence is intentionally long enough to split across multiple playback chunks, and it should keep one steady sentence identifier.'
    const split = markdownToSpeechChunks(longSentence, { fastStart: false, maxChars: 60 })
    expect(split.length).toBeGreaterThan(1)
    const ids = new Set(split.flatMap((c) => c.spans?.map((s) => s.id) ?? []))
    expect([...ids]).toEqual([1])
    for (const chunk of split) {
      expect(chunk.spans?.[0]?.text).toBe(longSentence)
    }

    // createStreamSegmenter projects spans proportionally when splitting a long piece.
    const seg = createStreamSegmenter()
    const veryLong = `${'alpha '.repeat(25)}and ${'beta '.repeat(25)}done.`
    const segChunks = seg({
      text: veryLong,
      spans: [
        { id: 10, text: 'alpha part', weight: 150 },
        { id: 11, text: null, weight: veryLong.length - 150 }
      ]
    })
    expect(segChunks.length).toBeGreaterThan(1)
    expect(segChunks[0]!.spans?.some((s) => s.id === 10 && s.text === 'alpha part')).toBe(true)
    expect(segChunks.at(-1)!.spans?.some((s) => s.id === 11 && s.text === null)).toBe(true)
  })

  it('keeps streaming sentence IDs monotonic across earlyOpening, repeated sentences, tool breaks, and synthetic appends', async () => {
    streamed.pieces = []
    streamed.route = { source: 'local', modelId: 'kokoro-82m' }
    const speaker = startStreamingSpeaker('stream-ids', 'thread-1')!
    speaker.append('First of all, the ')
    await drain()
    speaker.append('cache was stale. Yes.')
    await drain()
    speaker.append('', 'tool')
    await drain()
    speaker.append('Yes.')
    await drain()
    speaker.append("There's a file attached in chat for your reference.", 'synthetic')
    speaker.finish()
    await speaker.done

    const allSpans = streamed.pieces.flatMap((piece) => piece.spans ?? [])
    expect(allSpans.length).toBeGreaterThanOrEqual(4)
    // Early opening clause and its completed sentence share the same ID (1).
    expect(allSpans[0]!.id).toBe(1)
    expect(allSpans[1]!.id).toBe(1)
    expect(allSpans[1]!.text).toBe('First of all, the cache was stale.')
    // Repeated "Yes." sentences after the tool boundary get distinct monotonic IDs.
    const yesSpans = allSpans.filter((s) => s.text === 'Yes.')
    expect(yesSpans).toHaveLength(2)
    expect(yesSpans[1]!.id).toBeGreaterThan(yesSpans[0]!.id)
    // Synthetic append carries text: null with actual spoken weight.
    const synthSpan = allSpans.at(-1)!
    expect(synthSpan.text).toBeNull()
    expect(synthSpan.weight).toBe("There's a file attached in chat for your reference.".length)
  })

  it('packs consecutive Markdown blocks into one provider chunk with ordered spans and strips tag placeholders from displayText', () => {
    const list = Array.from({ length: 30 }, (_, idx) => `- Item number ${idx + 1} is ready.`).join('\n')
    const packed = markdownToSpeechChunks(list, { maxChars: 4096, fastStart: false, packAcrossBlocks: true })
    expect(packed).toHaveLength(1)
    expect(packed[0]!.spans).toHaveLength(30)
    expect(packed[0]!.spans!.map((span) => span.id)).toEqual(Array.from({ length: 30 }, (_, idx) => idx + 1))

    const groq = speechCapabilitiesFor({ source: 'provider', providerId: 'groq', modelId: 'canopylabs/orpheus-v1-english', label: 'Orpheus EN' })
    const groqSentences = markdownToSpeechSentences('[cheerful] Welcome aboard.', { capabilities: groq })
    expect(groqSentences).toHaveLength(1)
    expect(groqSentences[0]!.displayText).toBe('[cheerful] Welcome aboard.')
    expect(groqSentences[0]!.displayText).not.toContain('ZZQTAG')

    const acted = markdownToSpeechSentences('We are 😂 ready.', { capabilities: groq })
    expect(acted).toHaveLength(1)
    expect(acted[0]).toMatchObject({ text: 'We are [laugh] ready.', displayText: 'We are 😂 ready.' })
  })

  it('advances AudioQueuePlayer cues across weighted prose and synthetic spans, suspends rAF on pause, and clears on dispose', () => {
    const rafCallbacks = new Map<number, FrameRequestCallback>()
    let rafSeq = 0
    const cancelRaf = vi.fn((id: number) => { rafCallbacks.delete(id) })
    const fakeContext = {
      currentTime: 0,
      destination: {},
      resume: async () => undefined,
      suspend: async () => undefined,
      close: async () => undefined,
      createBuffer: (_c: number, length: number, rate: number) => ({ duration: length / rate, copyToChannel: () => undefined }),
      createBufferSource: () => ({ buffer: null, onended: null, connect: () => undefined, disconnect: () => undefined, stop: () => undefined, start: () => undefined })
    }
    vi.stubGlobal('AudioContext', class { constructor() { return fakeContext } })
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = ++rafSeq
      rafCallbacks.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', cancelRaf)

    const flushFrame = (timeSec: number): void => {
      fakeContext.currentTime = timeSec
      const pending = [...rafCallbacks.values()]
      rafCallbacks.clear()
      for (const cb of pending) cb(timeSec * 1000)
    }

    try {
      const pause = new PauseGate()
      const cues: Array<SpeechHighlightCue | null> = []
      const player = new AudioQueuePlayer({
        signal: new AbortController().signal,
        onPlaying: () => undefined,
        voice: undefined,
        speed: () => 1,
        pause,
        onLevels: () => undefined,
        onActiveCue: (cue) => cues.push(cue)
      }, () => undefined)
      const clip = new Float32Array(24_000).fill(0.2) // 1.0s clip starting at 0.01s
      player.enqueue(clip, 24_000, 0, undefined, [
        { id: 1, text: 'Yes.', weight: 1 },
        { id: 2, text: null, weight: 3 }
      ])
      expect(rafCallbacks.size).toBe(1)

      flushFrame(0.05) // inside prose [0.01, 0.26)
      expect(cues.at(-1)).toEqual({ id: 1, text: 'Yes.' })

      // Pausing stops rAF immediately and keeps the cue frozen.
      pause.set(true)
      expect(cancelRaf).toHaveBeenCalledTimes(1)
      expect(rafCallbacks.size).toBe(0)
      expect(cues.at(-1)).toEqual({ id: 1, text: 'Yes.' })

      // Resuming restarts rAF and clears cue as soon as playback enters the synthetic span.
      pause.set(false)
      expect(rafCallbacks.size).toBe(1)
      flushFrame(0.35) // inside synthetic [0.26, 1.01)
      expect(cues.at(-1)).toBeNull()

      // Disposing while a non-null prose cue is active clears it and cancels rAF.
      fakeContext.currentTime = 0
      const proseCues: Array<SpeechHighlightCue | null> = []
      const prosePlayer = new AudioQueuePlayer({
        signal: new AbortController().signal,
        onPlaying: () => undefined,
        voice: undefined,
        speed: () => 1,
        pause: new PauseGate(),
        onLevels: () => undefined,
        onActiveCue: (cue) => proseCues.push(cue)
      }, () => undefined)
      prosePlayer.enqueue(clip, 24_000, 0, undefined, [{ id: 5, text: 'Still speaking.', weight: 1 }])
      flushFrame(0.1)
      expect(proseCues.at(-1)).toEqual({ id: 5, text: 'Still speaking.' })
      prosePlayer.dispose()
      expect(proseCues.at(-1)).toBeNull()

      player.dispose()
      expect(rafCallbacks.size).toBe(0)
      expect(cues.at(-1)).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('tracks HTMLAudioElement cues before and after duration loads, freezing on pause and clearing on ended', () => {
    const rafCallbacks = new Map<number, FrameRequestCallback>()
    let rafSeq = 0
    const cancelRaf = vi.fn((id: number) => { rafCallbacks.delete(id) })
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = ++rafSeq
      rafCallbacks.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', cancelRaf)

    const listeners = new Map<string, Set<() => void>>()
    const emit = (event: string): void => {
      for (const fn of listeners.get(event) ?? []) fn()
    }
    const audio = {
      paused: true,
      ended: false,
      duration: Number.NaN,
      currentTime: 0,
      addEventListener: (event: string, fn: () => void) => {
        const set = listeners.get(event) ?? new Set()
        set.add(fn)
        listeners.set(event, set)
      },
      removeEventListener: (event: string, fn: () => void) => {
        listeners.get(event)?.delete(fn)
      }
    } as unknown as HTMLAudioElement

    try {
      const cues: Array<SpeechHighlightCue | null> = []
      const stop = trackAudioElementCues(audio, [
        { id: 1, text: 'First.', weight: 1 },
        { id: 2, text: 'Second.', weight: 1 }
      ], (cue) => cues.push(cue))

      audio.paused = false
      emit('play')
      // Duration unknown -> span 0 shown right away.
      expect(cues.at(-1)).toEqual({ id: 1, text: 'First.' })
      expect(rafCallbacks.size).toBe(1)

      // Duration becomes known and playback enters second half.
      ;(audio as { duration: number; currentTime: number }).duration = 2
      ;(audio as { duration: number; currentTime: number }).currentTime = 1.2
      emit('timeupdate')
      expect(cues.at(-1)).toEqual({ id: 2, text: 'Second.' })

      // Pause cancels rAF and leaves cue frozen.
      ;(audio as { paused: boolean }).paused = true
      emit('pause')
      expect(rafCallbacks.size).toBe(0)
      expect(cancelRaf).toHaveBeenCalled()
      expect(cues.at(-1)).toEqual({ id: 2, text: 'Second.' })

      // Ended clears highlight.
      ;(audio as { ended: boolean }).ended = true
      emit('ended')
      expect(cues.at(-1)).toBeNull()
      stop()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
