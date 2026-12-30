import { providerTtsMaxChars, type ProviderSpeechResult } from '../../shared/readAloud'
import { createLevelMeter } from '../speech/audioLevels'
import { creditHeard, keepSounding, playClipStream, trackAudioElementCues, type SpeakOptions } from './playback'
import { splitSpeechChunks, splitSpeechChunksWithSpans, type SpeechChunk, type SpeechHighlightSpan, type SpeechPiece } from './speechText'

type Synthesize = (text: string) => Promise<ProviderSpeechResult>

function playAudio(
  result: ProviderSpeechResult,
  { signal, speed, pause, onActiveCue, onHeard }: SpeakOptions,
  output: { context: AudioContext; node: AudioNode },
  onStart: () => void,
  spans?: readonly SpeechHighlightSpan[]
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve()
    const url = URL.createObjectURL(new Blob([result.audio as Uint8Array<ArrayBuffer>], { type: result.mimeType }))
    const audio = new Audio(url)
    audio.preservesPitch = true
    const rate = speed()
    audio.defaultPlaybackRate = rate
    audio.playbackRate = rate
    const source = output.context.createMediaElementSource(audio)
    source.connect(output.node)
    const stopCueTracking = trackAudioElementCues(audio, spans, onActiveCue)
    let unsubscribe = (): void => undefined
    const finish = (error?: Error, ended = false): void => {
      creditHeard(spans, ended ? 1 : audio.currentTime - (output.context.outputLatency || 0) * rate, ended ? 1 : audio.duration, onHeard)
      stopCueTracking()
      unsubscribe()
      signal.removeEventListener('abort', onAbort)
      audio.onended = null
      audio.onerror = null
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
      URL.revokeObjectURL(url)
      source.disconnect()
      if (error) reject(error)
      else resolve()
    }
    const onAbort = (): void => finish()
    const play = (): void => {
      audio.play().then(onStart, (error: unknown) => finish(error instanceof Error ? error : new Error(String(error))))
    }
    signal.addEventListener('abort', onAbort)
    audio.onended = () => finish(undefined, true)
    audio.onerror = () => finish(new Error('The audio returned by the provider could not be played'))
    unsubscribe = pause.subscribe((paused) => {
      if (paused) audio.pause()
      else play()
    })
    if (!pause.paused) play()
  })
}

function providerVoice(providerId: string, modelId: string, voice: string | undefined): Synthesize {
  return (text) => window.mousse.readAloud.synthesizeWithProvider({ providerId, modelId, text, voice })
}

type ProviderChunk = string | Pick<SpeechChunk, 'text' | 'spans'>

const chunkText = (chunk: ProviderChunk): string => (typeof chunk === 'string' ? chunk : chunk.text)
const chunkSpans = (chunk: ProviderChunk): readonly SpeechHighlightSpan[] | undefined => (typeof chunk === 'string' ? undefined : chunk.spans)

/** Plays provider chunks in order, prefetching the next chunk while the current one plays. */
export async function playChunks(chunks: readonly ProviderChunk[], synthesize: Synthesize, asked: SpeakOptions): Promise<void> {
  const speakers = new AbortController()
  const options = { ...asked, signal: AbortSignal.any([asked.signal, speakers.signal]) }
  const { signal, onPlaying } = options
  const request = (index: number): Promise<ProviderSpeechResult> | null => {
    if (index >= chunks.length) return null
    const pending = synthesize(chunkText(chunks[index]!))
    pending.catch(() => undefined)
    return pending
  }
  let started = false
  const context = new AudioContext()
  keepSounding(context, { onLost: (error) => speakers.abort(error) })
  const meter = createLevelMeter(context)
  meter.analyser.connect(context.destination)
  options.onLevels(meter.levels)
  try {
    let current = request(0)
    for (let index = 0; current; index += 1) {
      const result = await Promise.race([
        current,
        new Promise<null>((resolve) => signal.addEventListener('abort', () => resolve(null), { once: true }))
      ])
      if (!result || signal.aborted) return
      current = request(index + 1)
      await options.pause.whenPlaying(signal)
      await playAudio(result, options, { context, node: meter.analyser }, () => {
        if (started) return
        started = true
        onPlaying()
      }, chunkSpans(chunks[index]!))
      if (signal.aborted) return
    }
  } finally {
    void context.close().catch(() => undefined)
    if (!asked.signal.aborted) speakers.signal.throwIfAborted()
  }
}

function normalizeProviderChunks(input: string | readonly SpeechChunk[], maxChars: number): ProviderChunk[] {
  if (typeof input === 'string') return splitSpeechChunks(input, maxChars)
  return input.flatMap((chunk) =>
    chunk.text.length <= maxChars
      ? [{ text: chunk.text, ...(chunk.spans ? { spans: chunk.spans } : {}) }]
      : splitSpeechChunksWithSpans(chunk.text, maxChars, chunk.spans)
  )
}

export function speakWithProvider(providerId: string, modelId: string, input: string | readonly SpeechChunk[], options: SpeakOptions): Promise<void> {
  return playChunks(normalizeProviderChunks(input, providerTtsMaxChars(providerId, modelId)), providerVoice(providerId, modelId, options.voice), options)
}

export function speakWithProviderStream(
  providerId: string,
  modelId: string,
  pieces: AsyncIterable<SpeechPiece>,
  options: SpeakOptions
): Promise<void> {
  const synthesize = providerVoice(providerId, modelId, options.voice)
  const maxChars = providerTtsMaxChars(providerId, modelId)
  return playClipStream(options, async (queueClip, signal) => {
    for await (const { text, spans } of pieces) {
      for (const chunk of splitSpeechChunksWithSpans(text, maxChars, spans)) {
        if (signal.aborted) return
        const clip = await synthesize(chunk.text)
        await queueClip((output) => playAudio(clip, { ...options, signal }, output, output.onStart, chunk.spans))
      }
    }
  })
}
