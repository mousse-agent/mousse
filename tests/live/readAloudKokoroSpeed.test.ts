/**
 * Live check that read aloud keeps every word when it speeds up, on the downloaded Kokoro 82M and
 * Parakeet models. A reply is cut into segments as read aloud cuts it and voiced through
 * `NativeTtsSlot`, with Kokoro's ONNX graph run by onnxruntime-node where the native engine would
 * run the same graph. Parakeet then transcribes each clip, and the words of the text it did not
 * hear are counted. The control voices the same text with Kokoro's own speed control, which is
 * what read aloud did before, and loses words.
 *
 * Only with MOUSSE_LIVE_TTS=1 and both models downloaded under ~/.mousse/models (or the folders
 * named by MOUSSE_KOKORO_DIR and MOUSSE_PARAKEET_DIR, each the folder that holds the model files).
 */
import { existsSync, readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as ort from 'onnxruntime-node'
import { describe, expect, it, vi } from 'vitest'
import { KokoroFrontEnd } from '../../src/main/readAloud/kokoroText'
import { loadNemoRecognizer, recognizeNemo, type OrtRuntime } from '../../src/renderer/dictation/nemoRecognizer'
import type { LocalTtsWorkerEvent } from '../../src/renderer/readAloud/localTtsWorker'
import { trimSilence } from '../../src/renderer/readAloud/localPlayback'
import { spokenShortForms } from '../../src/renderer/readAloud/shortForms'
import { splitSpeechSegments } from '../../src/renderer/readAloud/speechText'
import { findLocalSttModel, type NemoTransducerSttModel } from '../../src/shared/dictation'
import { KOKORO_82M, type NativeSpeechResult } from '../../src/shared/readAloud'

const live = process.env.MOUSSE_LIVE_TTS === '1'

/** The one downloaded revision folder of a model. */
function modelDir(kind: 'tts' | 'stt', id: string): string | undefined {
  const root = join(homedir(), '.mousse', 'models', kind, id)
  if (!existsSync(root)) return undefined
  const revision = readdirSync(root).find((name) => !name.startsWith('.'))
  return revision ? join(root, revision) : undefined
}

const kokoroDir = process.env.MOUSSE_KOKORO_DIR || modelDir('tts', KOKORO_82M.id)
const parakeetDir = process.env.MOUSSE_PARAKEET_DIR || modelDir('stt', 'parakeet-unified-en-0.6b')

/** A reply full of short words ("and", "a", "the", "I") and segments that start with one. */
const REPLY = [
  'Sure, I looked into the failing build. The problem was in the cache layer and the retry logic, which both assumed the queue was never empty.',
  'When the producer ran faster than the consumer, items were dropped without a warning. I added a bounded buffer and a backpressure signal, so the producer now waits instead of losing data.',
  'I also wrote three tests: one for an empty queue, one for a full queue, and one for a slow consumer. A test failed and a fix landed. The build is green and the docs are done.',
  'And then we moved on. I checked it and it works. So the plan is simple and the risk is low.'
].join(' ')

const words = (text: string): string[] => text.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean)

/** Words of `said` that are not in `heard`, in order (a longest common subsequence). */
function unheard(said: string[], heard: string[]): string[] {
  const rest = Array.from({ length: said.length + 1 }, () => new Int32Array(heard.length + 1))
  for (let i = said.length - 1; i >= 0; i--) {
    for (let j = heard.length - 1; j >= 0; j--) {
      rest[i][j] = said[i] === heard[j] ? rest[i + 1][j + 1] + 1 : Math.max(rest[i + 1][j], rest[i][j + 1])
    }
  }
  const missing: string[] = []
  let i = 0
  let j = 0
  while (i < said.length) {
    if (j < heard.length && said[i] === heard[j]) {
      i++
      j++
    } else if (j < heard.length && rest[i][j + 1] >= rest[i + 1][j]) {
      j++
    } else {
      missing.push(said[i++])
    }
  }
  return missing
}

function resample(samples: Float32Array, from: number, to: number): Float32Array {
  const out = new Float32Array(Math.floor((samples.length * to) / from))
  for (let index = 0; index < out.length; index++) {
    const at = (index * from) / to
    const below = Math.floor(at)
    const fraction = at - below
    out[index] = (samples[below] ?? 0) * (1 - fraction) + (samples[below + 1] ?? 0) * fraction
  }
  return out
}

describe.runIf(live && kokoroDir && parakeetDir)('read aloud speed on the real Kokoro model', () => {
  it('hears as many words at 1.5x and 2x as at 1x, and the old way loses more', async () => {
    const kokoro = await ort.InferenceSession.create(join(kokoroDir!, 'onnx', 'model_quantized.onnx'))
    const frontEnd = new KokoroFrontEnd(KOKORO_82M, async (path) => new Uint8Array(await readFile(join(kokoroDir!, path))))
    const voice = async (text: string, speed: number): Promise<NativeSpeechResult> => {
      const { inputIds, style } = await frontEnd.prepare(text, KOKORO_82M.defaultVoice)
      const output = await kokoro.run({
        input_ids: new ort.Tensor('int64', BigInt64Array.from(inputIds, BigInt), [1, inputIds.length]),
        style: new ort.Tensor('float32', style, [1, style.length]),
        speed: new ort.Tensor('float32', Float32Array.of(speed), [1])
      })
      return { samples: output.waveform.data as Float32Array, sampleRate: 24_000 }
    }

    const parakeet = findLocalSttModel('parakeet-unified-en-0.6b') as NemoTransducerSttModel
    // onnxruntime-node runs on the CPU; the app's worker asks for WebAssembly.
    const cpu = { ...ort, InferenceSession: { create: (bytes: Uint8Array) => ort.InferenceSession.create(bytes) } } as unknown as OrtRuntime
    const recognizer = await loadNemoRecognizer(parakeet, cpu, async (path) => new Uint8Array(await readFile(join(parakeetDir!, path))))
    const hear = async (samples: Float32Array, sampleRate: number): Promise<string[]> => {
      // Half a second of silence on each side, so the recognizer does not miss a first or last word.
      const padded = new Float32Array(samples.length + sampleRate)
      padded.set(trimSilence(samples, sampleRate), sampleRate / 2)
      return words(await recognizeNemo(recognizer, resample(padded, sampleRate, parakeet.sampleRate)))
    }

    vi.stubGlobal('window', {
      mousse: {
        readAloud: {
          nativeOpen: async () => 1,
          nativeSpeak: (_slot: number, text: string, _voice: string, speed: number) => voice(text, speed),
          nativeCancel: async () => undefined,
          nativeClose: async () => undefined,
          onNativeSlotExit: () => () => undefined
        }
      }
    })
    const { NativeTtsSlot } = await import('../../src/renderer/readAloud/nativeSlot')
    const slot = new NativeTtsSlot(KOKORO_82M, () => {
      throw new Error('The test engine does not fall back')
    })
    let nextId = 0
    const throughSlot = (text: string, speed: number): Promise<NativeSpeechResult> =>
      new Promise((resolve, reject) => {
        const id = ++nextId
        const listener = (event: MessageEvent<LocalTtsWorkerEvent>): void => {
          const message = event.data
          if (message.type === 'file-request' || message.id !== id) return
          slot.removeEventListener('message', listener)
          if (message.type === 'error') reject(new Error(message.message))
          else resolve({ samples: message.samples, sampleRate: message.sampleRate })
        }
        slot.addEventListener('message', listener)
        slot.postMessage({ type: 'speak', id, text, voice: KOKORO_82M.defaultVoice, speed })
      })

    const segments = splitSpeechSegments(spokenShortForms(REPLY, { espeak: true }))
    const unheardWith = async (speak: (text: string) => Promise<NativeSpeechResult>): Promise<string[]> => {
      const missing: string[] = []
      for (const segment of segments) {
        const { samples, sampleRate } = await speak(segment.text)
        missing.push(...unheard(words(segment.text), await hear(samples, sampleRate)))
      }
      return missing
    }

    try {
      // At 1x a few words are misheard by the recognizer, not dropped by the voice.
      const atNormal = await unheardWith((text) => throughSlot(text, 1))
      for (const speed of [1.5, 2]) {
        const missing = await unheardWith((text) => throughSlot(text, speed))
        expect(missing.length, `unheard at ${speed}x: ${missing.join(', ')}; at 1x: ${atNormal.join(', ')}`).toBeLessThanOrEqual(atNormal.length + 2)
      }
      const oldWay = await unheardWith((text) => voice(text, 2))
      expect(oldWay.length, `unheard with Kokoro's own 2x: ${oldWay.join(', ')}`).toBeGreaterThanOrEqual(atNormal.length + 8)
    } finally {
      slot.terminate()
      vi.unstubAllGlobals()
    }
  }, 600_000)
})
