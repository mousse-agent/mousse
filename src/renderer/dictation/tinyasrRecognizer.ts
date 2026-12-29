/**
 * TinyASR (Telegram) through its C API compiled to WebAssembly (`tinyasr/tinyasr.wasm`, built by
 * `scripts/build-tinyasr-wasm.mjs`). Each piece of dictation is transcribed with the library's
 * full-context file pass, which adds punctuation and capitals. The library recognizes exactly one
 * language per pass and never guesses it, so a language the pack lacks falls back to its first.
 */

/** The exports of `tinyasr.wasm` that dictation uses; pointers are offsets into `memory`. */
export interface TinyAsrExports {
  memory: WebAssembly.Memory
  tinyasr_version: () => number
  tinyasr_alloc: (bytes: number) => number
  tinyasr_dealloc: (pointer: number, bytes: number) => void
  tinyasr_load: (asr: number, asrLength: number, vad: number, vadLength: number, error: number, errorLength: number) => number
  tinyasr_free: (models: number) => void
  tinyasr_lang_count: (models: number) => number
  tinyasr_lang: (models: number, index: number) => number
  tinyasr_file_new: (models: number, language: number, beam: number, error: number, errorLength: number) => number
  tinyasr_file_push: (file: number, pcm: number, samples: number) => void
  tinyasr_file_finish: (file: number) => void
  tinyasr_file_next: (file: number) => number
  tinyasr_file_free: (file: number) => void
}

/** The library version (its API and model files) this code was written against. */
export const TINYASR_VERSION = 10

const ERROR_BYTES = 512
/** Samples pushed per call; the file pass keeps a bounded window whatever the piece's length. */
const PUSH_SAMPLES = 16_000 * 10

/** The imports `tinyasr.wasm` needs: a monotonic clock in seconds. */
export function tinyAsrImports(): WebAssembly.Imports {
  return { env: { now: () => performance.now() / 1000 } }
}

export interface TinyAsrRecognizer {
  /** Language codes of the loaded pack, in its order; the first is the fallback. */
  languages: readonly string[]
  /** Transcribes 16 kHz mono audio in `language` (or the pack's first language). */
  transcribe: (samples: Float32Array, language?: string | null) => string
  /** Frees the loaded model. */
  dispose: () => void
}

interface Word {
  text: string
  join?: boolean
}

/** Joins the words of a pass: a space before each, unless it is written joined (Chinese characters). */
export function joinTinyAsrWords(words: readonly Word[]): string {
  let text = ''
  for (const word of words) {
    if (word.text === '\n' || word.text === '\n\n') text += word.text
    else text += text === '' || word.join || text.endsWith('\n') ? word.text : ` ${word.text}`
  }
  return text.trim()
}

/** The pack's code for `language` (any case, a regional code uses its base), or its first language. */
export function chooseTinyAsrLanguage(languages: readonly string[], language: string | null | undefined): string {
  const wanted = language?.trim().toLowerCase()
  if (wanted) {
    const exact = languages.find((code) => code.toLowerCase() === wanted)
    if (exact) return exact
    const base = wanted.split(/[-_]/)[0]
    const match = languages.find((code) => code.toLowerCase().split(/[-_]/)[0] === base)
    if (match) return match
  }
  return languages[0]
}

/** Loads a recognizer pack (`.tzf`, uncompressed) and the Silero VAD (`.onnx`) into an instance of `tinyasr.wasm`. */
export function loadTinyAsr(wasm: TinyAsrExports, asr: Uint8Array, vad: Uint8Array): TinyAsrRecognizer {
  const version = wasm.tinyasr_version()
  if (version !== TINYASR_VERSION) throw new Error(`TinyASR library version ${version} is not supported (expected ${TINYASR_VERSION})`)

  const bytes = (): Uint8Array => new Uint8Array(wasm.memory.buffer)
  const copyIn = (data: Uint8Array): number => {
    const pointer = wasm.tinyasr_alloc(data.length)
    if (!pointer) throw new Error('TinyASR ran out of memory')
    bytes().set(data, pointer)
    return pointer
  }
  const readString = (pointer: number): string => {
    if (!pointer) return ''
    const memory = bytes()
    let end = pointer
    while (memory[end] !== 0) end++
    return new TextDecoder().decode(memory.subarray(pointer, end))
  }
  const cString = (value: string): { pointer: number; length: number } => {
    const encoded = new TextEncoder().encode(`${value}\0`)
    return { pointer: copyIn(encoded), length: encoded.length }
  }
  /** Runs `create` with an error buffer; throws its message when it returns 0. */
  const withError = (what: string, create: (error: number) => number): number => {
    const error = wasm.tinyasr_alloc(ERROR_BYTES)
    try {
      bytes()[error] = 0
      const handle = create(error)
      if (!handle) throw new Error(`${what}: ${readString(error) || 'unknown error'}`)
      return handle
    } finally {
      wasm.tinyasr_dealloc(error, ERROR_BYTES)
    }
  }

  const asrPointer = copyIn(asr)
  let vadPointer = 0
  let models = 0
  try {
    vadPointer = copyIn(vad)
    // The library copies both files, so the buffers are freed right after.
    models = withError('Could not load the TinyASR model', (error) => wasm.tinyasr_load(asrPointer, asr.length, vadPointer, vad.length, error, ERROR_BYTES))
  } finally {
    wasm.tinyasr_dealloc(asrPointer, asr.length)
    if (vadPointer) wasm.tinyasr_dealloc(vadPointer, vad.length)
  }

  const languages = Array.from({ length: wasm.tinyasr_lang_count(models) }, (_, index) => readString(wasm.tinyasr_lang(models, index)))
  if (languages.length === 0) {
    wasm.tinyasr_free(models)
    throw new Error('The TinyASR model names no languages')
  }

  const transcribe = (samples: Float32Array, language?: string | null): string => {
    if (!models) throw new Error('The TinyASR model was unloaded')
    const code = cString(chooseTinyAsrLanguage(languages, language))
    let file = 0
    try {
      file = withError('Could not start TinyASR', (error) => wasm.tinyasr_file_new(models, code.pointer, 0, error, ERROR_BYTES))
    } finally {
      wasm.tinyasr_dealloc(code.pointer, code.length)
    }
    const words: Word[] = []
    const drain = (): void => {
      for (let result = wasm.tinyasr_file_next(file); result; result = wasm.tinyasr_file_next(file)) {
        words.push(...(JSON.parse(readString(result)) as Word[]))
      }
    }
    const chunkBytes = Math.min(samples.length, PUSH_SAMPLES) * 4
    const pcm = chunkBytes ? wasm.tinyasr_alloc(chunkBytes) : 0
    try {
      for (let start = 0; start < samples.length; start += PUSH_SAMPLES) {
        const chunk = samples.subarray(start, start + PUSH_SAMPLES)
        // The memory may have grown during the last call, so the view is taken again each time.
        new Float32Array(wasm.memory.buffer, pcm, chunk.length).set(chunk)
        wasm.tinyasr_file_push(file, pcm, chunk.length)
        drain()
      }
      wasm.tinyasr_file_finish(file)
      drain()
    } finally {
      if (pcm) wasm.tinyasr_dealloc(pcm, chunkBytes)
      wasm.tinyasr_file_free(file)
    }
    return joinTinyAsrWords(words)
  }

  return {
    languages,
    transcribe,
    dispose: () => {
      wasm.tinyasr_free(models)
      models = 0
    }
  }
}
