import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  chooseTinyAsrLanguage,
  joinTinyAsrWords,
  loadTinyAsr,
  tinyAsrImports,
  type TinyAsrExports
} from '../src/renderer/dictation/tinyasrRecognizer'

const PACK = ['en', 'es', 'it', 'pt']

describe('chooseTinyAsrLanguage', () => {
  it.each([
    ['es', 'es'],
    ['PT', 'pt'],
    ['pt-BR', 'pt'],
    ['de', 'en'],
    [null, 'en'],
    [undefined, 'en'],
    ['', 'en']
  ])('%s -> %s', (language, expected) => {
    expect(chooseTinyAsrLanguage(PACK, language)).toBe(expected)
  })

  it('prefers an exact script code over the first variant of its language', () => {
    expect(chooseTinyAsrLanguage(['uz-Latn', 'uz-Cyrl'], 'uz-cyrl')).toBe('uz-Cyrl')
    expect(chooseTinyAsrLanguage(['uz-Latn', 'uz-Cyrl'], 'uz')).toBe('uz-Latn')
  })
})

describe('joinTinyAsrWords', () => {
  it('spaces words, joins the ones written joined, and keeps paragraph breaks', () => {
    expect(joinTinyAsrWords([{ text: 'Hello,' }, { text: 'world.' }, { text: '\n\n' }, { text: '你' }, { text: '好', join: true }])).toBe('Hello, world.\n\n你好')
  })
})

describe('loadTinyAsr with the bundled library', () => {
  const wasm = readFileSync(new URL('../src/renderer/dictation/tinyasr/tinyasr.wasm', import.meta.url))

  async function instantiate(): Promise<TinyAsrExports> {
    const { instance } = await WebAssembly.instantiate(wasm, tinyAsrImports())
    return instance.exports as unknown as TinyAsrExports
  }

  it('rejects damaged model files with the reason and frees what it copied', async () => {
    const exports = await instantiate()
    const freed: number[] = []
    const dealloc = exports.tinyasr_dealloc
    const tracked = { ...exports, tinyasr_dealloc: (pointer: number, bytes: number) => (freed.push(bytes), dealloc(pointer, bytes)) }
    const garbage = new Uint8Array(4096).fill(7)
    expect(() => loadTinyAsr(tracked, garbage, garbage)).toThrow(/^Could not load the TinyASR model: \S/)
    // Both model buffers and the error buffer.
    expect(freed.sort((a, b) => a - b)).toEqual([512, 4096, 4096])
  })

  it('refuses a library of another version', async () => {
    const exports = await instantiate()
    expect(() => loadTinyAsr({ ...exports, tinyasr_version: () => 11 }, new Uint8Array(1), new Uint8Array(1))).toThrow('version 11 is not supported')
  })
})

describe('the Language setting with TinyASR', () => {
  const tinyAsr = { source: 'local', modelId: 'tinyasr-en-es-it-pt' }

  it.each([
    ['auto', 'en'],
    ['es', 'es'],
    ['de', 'en']
  ])('offers only the pack languages and shows what %s transcribes in: %s', async (saved, shown) => {
    const { dictationLanguageChoice } = await import('../src/renderer/speech/speechPreferences')
    expect(dictationLanguageChoice(tinyAsr, saved)).toEqual({ codes: ['en', 'es', 'it', 'pt'], value: shown })
  })

  it('leaves other models with Auto-detect and every language', async () => {
    const { dictationLanguageChoice } = await import('../src/renderer/speech/speechPreferences')
    expect(dictationLanguageChoice({ source: 'local', modelId: 'whisper-base' }, 'de')).toEqual({ codes: null, value: 'de' })
  })
})
