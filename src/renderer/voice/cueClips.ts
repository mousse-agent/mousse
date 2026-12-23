import { synthesizeWithLocalModel } from '../readAloud/localEngine'
import { AudioQueuePlayer, type SpeakOptions } from '../readAloud/playback'
import { stretchSpeech } from '../readAloud/timeStretch'
import { speakOnRemoteComputer } from '../speech/remoteSpeechClient'
import type { ReadAloudRoute } from '../speech/speechRoute'
import { CUE_PHRASES } from './processingCues'

/**
 * Audio of the spoken updates voice chat makes while a reply is slow (`processingCues`), kept once voiced. A cue
 * voiced before plays at once from memory: it never waits for the voice engine, and never holds the engine while a
 * reply's first words wait for it. A phrase is voiced the first time it plays. With a voice on this computer, voice
 * chat also voices two short first cues while it is idle (`warmCues`); a provider voice is paid per request, so it
 * is never voiced ahead. Clips are kept for one voice at one speed: another model, voice or speed starts over.
 * Speech run on another computer is not kept.
 */

interface CueClip {
  samples: Float32Array
  sampleRate: number
}

type KeptRoute = Exclude<ReadAloudRoute, { source: 'remote' }>
type LocalRoute = Extract<ReadAloudRoute, { source: 'local' }>

/** Voiced ahead: the two shortest first cues, so voicing them ties up the voice engine as briefly as possible. */
export const WARM_CUE_PHRASES: readonly string[] = [...CUE_PHRASES.thinking].sort((a, b) => a.length - b.length).slice(0, 2)

let kept: { key: string; clips: Map<string, CueClip> } = { key: '', clips: new Map() }

function voiceKey(route: KeptRoute, voice: string | undefined, speed: number): string {
  const model = route.source === 'local' ? `local:${route.modelId}` : `provider:${route.providerId}:${route.modelId}`
  return `${model}:${voice ?? ''}:${speed}`
}

/** The clips kept for `key`, dropping those of any other voice or speed. */
function clipsFor(key: string): Map<string, CueClip> {
  if (kept.key !== key) kept = { key, clips: new Map() }
  return kept.clips
}

/** Keeps a clip voiced for `key`, unless the voice or speed changed while it was voiced. */
function keep(key: string, phrase: string, clip: CueClip): void {
  if (kept.key === key) kept.clips.set(phrase, clip)
}

/** Whether `phrase` is kept for the voice used last, so it can play at once. */
export function cueClipReady(phrase: string): boolean {
  return kept.clips.has(phrase)
}

function joined(parts: readonly Float32Array[]): Float32Array {
  if (parts.length === 1) return parts[0]!
  const out = new Float32Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

async function voiceCue(route: KeptRoute, phrase: string, voice: string | undefined, speed: number, signal: AbortSignal): Promise<CueClip | null> {
  if (route.source === 'local') {
    const parts: Float32Array[] = []
    let sampleRate = 0
    await synthesizeWithLocalModel(route.modelId, phrase, {
      signal,
      voice,
      speed,
      onClip: (samples, rate) => {
        parts.push(samples)
        sampleRate = rate
      }
    })
    return signal.aborted || parts.length === 0 ? null : { samples: joined(parts), sampleRate }
  }
  const result = await window.mousse.readAloud.synthesizeWithProvider({ providerId: route.providerId, modelId: route.modelId, text: phrase, voice })
  if (signal.aborted) return null
  // Decoding takes the bytes, so it gets a copy, and resamples to 24 kHz, as much as a speech voice needs.
  const decoded = await new OfflineAudioContext(1, 1, 24_000).decodeAudioData(result.audio.slice().buffer)
  // A provider voice has no speed of its own: the clip is kept already at the read-aloud speed, at the same pitch.
  return { samples: stretchSpeech(decoded.getChannelData(0), decoded.sampleRate, speed), sampleRate: decoded.sampleRate }
}

/** Plays one clip on the session's own Web Audio output, until it ends or the session stops. */
function playClip(clip: CueClip, options: SpeakOptions): Promise<void> {
  return new Promise((resolve) => {
    const player = new AudioQueuePlayer(options)
    const finish = (): void => {
      options.signal.removeEventListener('abort', finish)
      player.dispose()
      resolve()
    }
    options.signal.addEventListener('abort', finish, { once: true })
    player.enqueue(clip.samples, clip.sampleRate, 0, finish)
    if (options.signal.aborted || player.activeCount === 0) finish()
  })
}

/**
 * Speaks `phrase` in a read-aloud session (the `speak` of `startStreaming`), so a reply that starts cuts it off: from
 * memory when voiced before with this voice and speed, otherwise voiced now and kept.
 */
export async function playCue(route: ReadAloudRoute, phrase: string, options: SpeakOptions): Promise<void> {
  if (route.source === 'remote') return speakOnRemoteComputer(route.node, phrase, options)
  const speed = options.speed()
  const key = voiceKey(route, options.voice, speed)
  let clip = clipsFor(key).get(phrase)
  if (!clip) {
    clip = (await voiceCue(route, phrase, options.voice, speed, options.signal)) ?? undefined
    if (!clip) return
    keep(key, phrase, clip)
  }
  if (!options.signal.aborted) await playClip(clip, options)
}

/**
 * Voices `WARM_CUE_PHRASES` one at a time with a voice on this computer, while voice chat is idle, so the first cue
 * of a wait plays at once. Returns a stop function, which voice chat calls the moment a reply needs the voice.
 */
export function warmCues(route: LocalRoute, voice: string | undefined, speed: number): () => void {
  const controller = new AbortController()
  const { signal } = controller
  const key = voiceKey(route, voice, speed)
  void (async () => {
    for (const phrase of WARM_CUE_PHRASES) {
      if (signal.aborted) return
      if (clipsFor(key).has(phrase)) continue
      const clip = await voiceCue(route, phrase, voice, speed, signal).catch(() => null)
      if (clip) keep(key, phrase, clip)
    }
  })()
  return () => controller.abort()
}
