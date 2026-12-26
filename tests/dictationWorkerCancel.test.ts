import { afterEach, beforeEach, expect, it, vi } from 'vitest'

/** The four worker files as they are, with only their models and the speech check stood in for. */
const mocks = vi.hoisted(() => {
  const state = { load: async (): Promise<unknown> => ({}), check: async (): Promise<unknown> => ({ hasSpeech: true }), recognize: async (): Promise<string> => 'heard', recognized: 0 }
  const recognize = async (): Promise<string> => { state.recognized++; return state.recognize() }
  return { state, recognize }
})
vi.mock('onnxruntime-web', () => ({}))
vi.mock('@huggingface/transformers', () => ({ env: {}, pipeline: async () => { await mocks.state.load(); return async () => ({ text: await mocks.recognize() }) } }))
vi.mock('../src/renderer/speechModels/workerSupport', () => ({ setupLocalModelWorker: () => ({ handleMessage: () => false }) }))
vi.mock('../src/renderer/dictation/speechGate', async (original) => ({ ...(await original<object>()), createSileroSpeechGate: () => ({ analyze: () => mocks.state.check() }) }))
vi.mock('../src/renderer/dictation/nemoRecognizer', () => ({ loadNemoRecognizer: () => mocks.state.load(), recognizeNemo: mocks.recognize }))
vi.mock('../src/renderer/dictation/cohereRecognizer', () => ({ loadCohereRecognizer: () => mocks.state.load(), recognizeCohere: mocks.recognize }))
vi.mock('../src/renderer/dictation/whisperRecognizer', () => ({ loadWhisper: () => mocks.state.load(), transcribeWhisper: mocks.recognize }))

const WORKERS = [
  ['parakeet-unified-en-0.6b', () => import('../src/renderer/dictation/parakeetWorker')],
  ['cohere-transcribe-2-nano', () => import('../src/renderer/dictation/cohereWorker')],
  ['whisper-base', () => import('../src/renderer/dictation/whisperWorker')],
  ['moonshine-base', () => import('../src/renderer/dictation/moonshineWorker')]
] as const

const settle = async (): Promise<void> => { for (let index = 0; index < 10; index++) await new Promise((resolve) => setImmediate(resolve)) }
let send: (message: object) => void
let answers: Array<{ type: string; id: number }>

beforeEach(() => {
  vi.resetModules()
  answers = []
  Object.assign(mocks.state, { load: async () => ({}), check: async () => ({ hasSpeech: true }), recognize: async () => 'heard', recognized: 0 })
  vi.stubGlobal('self', {
    postMessage: (message: { type: string; id: number }) => { answers.push(message) },
    addEventListener: (_type: string, listener: (event: { data: object }) => void) => { send = (data) => listener({ data }) }
  })
})
afterEach(() => vi.unstubAllGlobals())

const speech = (id: number) => ({ type: 'transcribe', id, samples: new Float32Array(16_000), vocabulary: [] })

it.each(WORKERS.flatMap(([model, load]) => (['load', 'check'] as const).map((step) => [model, step, load] as const)))('%s hears nothing that was cancelled during its %s, nor what waited behind it, and then the next turn', async (modelId, step, load) => {
  let done: () => void = () => undefined
  mocks.state[step] = () => new Promise((resolve) => { done = () => resolve({ hasSpeech: true }) })
  await load()
  send({ type: 'init', modelId })
  send(speech(1))
  send(speech(2))
  await settle()
  send({ type: 'cancel', id: 1 })
  send({ type: 'cancel', id: 2 })
  mocks.state.check = async () => ({ hasSpeech: true })
  done()
  await vi.waitFor(() => expect(answers).toHaveLength(2))
  // Both are answered, so nobody waits, and neither reached the model.
  expect(answers.map(({ type, id }) => [type, id])).toEqual([['error', 1], ['error', 2]])
  expect(mocks.state.recognized).toBe(0)
  send(speech(3))
  await vi.waitFor(() => expect(answers).toHaveLength(3))
  expect(answers.at(-1)).toMatchObject({ type: 'result', id: 3, text: 'heard' })
  expect(mocks.state.recognized).toBe(1)
})

// A WebAssembly model blocks its worker while it runs, so a cancel sent meanwhile is still unread when the next piece is due.
it.each(WORKERS)('%s reads the cancel that came while it was busy before it begins the next piece', async (modelId, load) => {
  await load()
  send({ type: 'init', modelId })
  send(speech(1))
  await vi.waitFor(() => expect(answers).toHaveLength(1))
  mocks.state.recognize = async () => {
    mocks.state.recognize = async () => 'heard'
    // Waits as a message does: it comes once the worker lets go of its thread.
    setTimeout(() => send({ type: 'cancel', id: 3 }), 0)
    return 'heard'
  }
  send(speech(2))
  send(speech(3))
  send(speech(4))
  await vi.waitFor(() => expect(answers).toHaveLength(4))
  expect(answers.map(({ type, id }) => [type, id])).toEqual([['result', 1], ['result', 2], ['error', 3], ['result', 4]])
  expect(mocks.state.recognized).toBe(3)
})
