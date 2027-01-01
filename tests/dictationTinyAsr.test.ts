import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { LOCAL_STT_MODELS } from '../src/shared/dictation'
import {
  joinTinyAsrWords,
  loadTinyAsr,
  tinyAsrImports,
  type TinyAsrExports
} from '../src/renderer/dictation/tinyasrRecognizer'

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
    expect(() => loadTinyAsr(tracked, garbage, garbage, 'en')).toThrow(/^Could not load the TinyASR model: \S/)
    // Both model buffers and the error buffer.
    expect(freed.sort((a, b) => a - b)).toEqual([512, 4096, 4096])
  })

  it.each([1, 2, 3])('says it ran out of memory when allocation %i fails, and frees the ones before', async (failing) => {
    const exports = await instantiate()
    const live = new Set<number>()
    let asked = 0
    const scarce = {
      ...exports,
      tinyasr_alloc: (bytes: number) => {
        if (++asked === failing) return 0
        const pointer = exports.tinyasr_alloc(bytes)
        live.add(pointer)
        return pointer
      },
      tinyasr_dealloc: (pointer: number, bytes: number) => (live.delete(pointer), exports.tinyasr_dealloc(pointer, bytes))
    }
    expect(() => loadTinyAsr(scarce, new Uint8Array(4096), new Uint8Array(4096), 'en')).toThrow('TinyASR ran out of memory')
    expect([asked, live.size]).toEqual([failing, 0])
  })

  it('refuses a library of another version', async () => {
    const exports = await instantiate()
    expect(() => loadTinyAsr({ ...exports, tinyasr_version: () => 11 }, new Uint8Array(1), new Uint8Array(1), 'en')).toThrow('version 11 is not supported')
  })
})

describe('the languages of TinyASR', () => {
  it('each have an id of their own that is a plain folder name', () => {
    const ids = LOCAL_STT_MODELS.filter(({ runtime }) => runtime === 'tinyasr').map(({ id }) => id)
    expect(ids.length).toBeGreaterThan(70)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.filter((id) => !/^[a-z0-9-]+$/.test(id))).toEqual([])
  })
})
