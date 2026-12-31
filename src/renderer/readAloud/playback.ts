import { createLevelMeter, type AudioLevels } from '../speech/audioLevels'
import type { SpeechHighlightCue, SpeechHighlightSpan } from './speechText'

export type ReadAloudStatus = 'idle' | 'loading' | 'playing' | 'paused'
export type ReadAloudEvent = 'start' | 'ready' | 'pause' | 'resume' | 'stop' | 'end' | 'fail'

const TRANSITIONS: Record<ReadAloudStatus, Partial<Record<ReadAloudEvent, ReadAloudStatus>>> = {
  idle: { start: 'loading' },
  loading: { start: 'loading', ready: 'playing', pause: 'paused', stop: 'idle', end: 'idle', fail: 'idle' },
  playing: { start: 'loading', pause: 'paused', stop: 'idle', end: 'idle', fail: 'idle' },
  paused: { start: 'loading', resume: 'playing', stop: 'idle', end: 'idle', fail: 'idle' }
}

/** Pure playback state transition: invalid transitions are no-ops, so impossible states cannot occur. */
export function transitionReadAloud(status: ReadAloudStatus, event: ReadAloudEvent): ReadAloudStatus {
  return TRANSITIONS[status][event] ?? status
}

/** Pause state shared by the read aloud store and the active playback session. */
export class PauseGate {
  private readonly listeners = new Set<(paused: boolean) => void>()
  private value = false

  get paused(): boolean {
    return this.value
  }

  set(paused: boolean): void {
    if (this.value === paused) return
    this.value = paused
    for (const listener of [...this.listeners]) listener(paused)
  }

  subscribe(listener: (paused: boolean) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  whenPlaying(signal: AbortSignal): Promise<void> {
    if (!this.value || signal.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      const done = (): void => {
        unsubscribe()
        signal.removeEventListener('abort', done)
        resolve()
      }
      const unsubscribe = this.subscribe((paused) => {
        if (!paused) done()
      })
      signal.addEventListener('abort', done)
    })
  }
}

export interface SpeakOptions {
  signal: AbortSignal
  /** Audio starts coming out of the speakers: at the start, and after each `onIdle`. */
  onPlaying: () => void
  /** All the audio there is so far has been played; more may come. */
  onIdle?: () => void
  /** Voice name for the model; the model's default when undefined. */
  voice: string | undefined
  /** Read for each piece of audio, so a change in Settings applies from the next piece. */
  speed: () => number
  pause: PauseGate
  /** Receives the loudness of the audio as it plays, for the sound wave. */
  onLevels: (levels: AudioLevels) => void
  /** Receives the active sentence cue while audio plays, or null to clear the highlight. */
  onActiveCue?: (cue: SpeechHighlightCue | null) => void
  /**
   * How much of a sentence's weight came out of the speakers, told as each clip ends or is stopped. It follows the
   * audio's own clock, so it counts in a hidden window and at any speed; what was only sent to be spoken never counts.
   */
  onHeard?: (spanId: number, weight: number) => void
}

/** A sentence stopped this close to its end was heard whole, and one stopped this close to its start not at all. */
const HEARD_TOLERANCE_SECONDS = 0.25

/** Tells `onHeard` what a clip played of its sentences: the first `played` of its `duration` seconds. */
export function creditHeard(
  spans: readonly SpeechHighlightSpan[] | undefined,
  played: number,
  duration: number,
  onHeard: SpeakOptions['onHeard']
): void {
  if (!onHeard || !spans || !(played > 0)) return
  const total = spans.reduce((sum, span) => sum + Math.max(0, span.weight), 0)
  if (total <= 0) return
  // A clip whose length is unknown was begun, and no more is known.
  const length = Number.isFinite(duration) && duration > 0 ? duration : Infinity
  let start = 0
  for (const span of spans) {
    const weight = Math.max(0, span.weight)
    if (weight <= 0) continue
    if (length === Infinity) {
      if (played >= HEARD_TOLERANCE_SECONDS) onHeard(span.id, weight / 100)
      return
    }
    const seconds = (length * weight) / total
    const heard = Math.min(seconds, played - start)
    if (heard <= 0) return
    const tolerance = Math.min(HEARD_TOLERANCE_SECONDS, seconds / 2)
    if (seconds - heard <= tolerance) onHeard(span.id, weight)
    else if (heard >= tolerance) onHeard(span.id, (weight * heard) / seconds)
    start += seconds
  }
}

export interface StreamOutput {
  context: AudioContext
  node: AudioNode
  onStart: () => void
}

/** Samples quieter than this count as silence padding from local TTS models. */
const SILENCE_THRESHOLD = 0.005
const LEAD_SECONDS = 0.04
/** Kept after the last sound so a word's decay and the breath after it are not clipped. */
const TRAIL_SECONDS = 0.14
/** A cut tail fades out over this long, so it ends without a click. */
const FADE_OUT_SECONDS = 0.012
/** Small lead so Web Audio starts cleanly without clipping the first sample. */
const SCHEDULE_LEAD_SECONDS = 0.01

/**
 * Trims leading/trailing model silence padding while keeping short onset/decay cushions. A tail
 * that was cut fades out, in a copy, so the caller's samples are never changed.
 */
export function trimSilence(samples: Float32Array, sampleRate: number): Float32Array {
  let first = 0
  while (first < samples.length && Math.abs(samples[first]) < SILENCE_THRESHOLD) first += 1
  if (first === samples.length) return samples.subarray(0, 0)
  let last = samples.length - 1
  while (last > first && Math.abs(samples[last]) < SILENCE_THRESHOLD) last -= 1
  const start = Math.max(0, first - Math.round(LEAD_SECONDS * sampleRate))
  const end = Math.min(samples.length, last + 1 + Math.round(TRAIL_SECONDS * sampleRate))
  if (end === samples.length) return samples.subarray(start, end)
  const trimmed = samples.slice(start, end)
  const fade = Math.min(trimmed.length, Math.round(FADE_OUT_SECONDS * sampleRate))
  for (let i = 1; i <= fade; i += 1) {
    trimmed[trimmed.length - i] *= 0.5 - 0.5 * Math.cos((Math.PI * (i - 1)) / fade)
  }
  return trimmed
}

function sameCue(a: SpeechHighlightCue | null, b: SpeechHighlightCue | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.id === b.id && a.text === b.text && a.targetKey === b.targetKey
}

function spanToCue(span: SpeechHighlightSpan): SpeechHighlightCue | null {
  if (span.text === null) return null
  return {
    id: span.id,
    text: span.text,
    ...(span.targetKey ? { targetKey: span.targetKey } : {})
  }
}

/**
 * Tracks an `<audio>` element's progress against weighted sentence spans. Suspends its animation
 * frame loop immediately while paused so the highlight freezes in place without burning frames.
 */
export function trackAudioElementCues(
  audio: HTMLAudioElement,
  spans: readonly SpeechHighlightSpan[] | undefined,
  onActiveCue?: (cue: SpeechHighlightCue | null) => void,
  clearOnEnd = true
): () => void {
  if (!onActiveCue || !spans || spans.length === 0) return () => undefined
  const totalWeight = spans.reduce((sum, span) => sum + Math.max(0, span.weight), 0)
  if (totalWeight <= 0) return () => undefined
  const thresholds: Array<{ end: number; cue: SpeechHighlightCue | null }> = []
  let cumulative = 0
  for (const span of spans) {
    cumulative += Math.max(0, span.weight)
    thresholds.push({ end: cumulative / totalWeight, cue: spanToCue(span) })
  }

  let stopped = false
  let frame = 0
  let lastCue: SpeechHighlightCue | null = null

  const emit = (next: SpeechHighlightCue | null): void => {
    if (sameCue(lastCue, next)) return
    lastCue = next
    onActiveCue(next)
  }

  const stopRaf = (): void => {
    if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
    frame = 0
  }

  const cueForProgress = (ratio: number): SpeechHighlightCue | null => {
    const clamped = Math.min(1, Math.max(0, ratio))
    for (const entry of thresholds) {
      if (clamped < entry.end) return entry.cue
    }
    return thresholds.at(-1)?.cue ?? null
  }

  const update = (): void => {
    if (stopped || audio.ended) return
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) {
      emit(cueForProgress(0))
      return
    }
    emit(cueForProgress(audio.currentTime / audio.duration))
  }

  const tick = (): void => {
    frame = 0
    if (stopped || audio.paused || audio.ended) return
    update()
    if (!stopped && !audio.paused && !audio.ended && typeof requestAnimationFrame === 'function') {
      frame = requestAnimationFrame(tick)
    }
  }

  const startRaf = (): void => {
    if (stopped || frame || audio.paused || audio.ended || typeof requestAnimationFrame !== 'function') return
    frame = requestAnimationFrame(tick)
  }

  const onPlay = (): void => {
    update()
    startRaf()
  }
  const onTimeUpdate = (): void => {
    update()
  }
  const onPause = (): void => {
    stopRaf()
  }
  const onEnded = (): void => {
    stopRaf()
    if (clearOnEnd) emit(null)
  }

  audio.addEventListener('play', onPlay)
  audio.addEventListener('timeupdate', onTimeUpdate)
  audio.addEventListener('pause', onPause)
  audio.addEventListener('ended', onEnded)
  if (!audio.paused && !audio.ended) onPlay()

  return () => {
    if (stopped) return
    stopped = true
    stopRaf()
    audio.removeEventListener('play', onPlay)
    audio.removeEventListener('timeupdate', onTimeUpdate)
    audio.removeEventListener('pause', onPause)
    audio.removeEventListener('ended', onEnded)
    if (clearOnEnd) emit(null)
  }
}

/**
 * Single Web Audio lookahead queue shared by batch and streaming local playback. Every clip is
 * scheduled on the AudioContext clock back-to-back with its exact pause hint, so there are zero
 * event-loop gaps between chunks and abort stops every scheduled node at once.
 */
export class AudioQueuePlayer {
  private readonly context: AudioContext
  private readonly destination: AudioNode
  /** The clips scheduled and not over, with where each is on the context's clock. */
  private readonly sources = new Map<AudioBufferSourceNode, { startAt: number; duration: number; spans?: readonly SpeechHighlightSpan[] }>()
  private readonly timeline: Array<{ startAt: number; endAt: number; cue: SpeechHighlightCue | null }> = []
  private readonly unsubscribePause: () => void
  private nextStart = 0
  private started = false
  private closed = false
  private raf = 0
  private lastCue: SpeechHighlightCue | null = null

  constructor(private readonly options: SpeakOptions, onLost: (error: Error) => void) {
    this.context = new AudioContext()
    keepSounding(this.context, { paused: () => options.pause.paused, onLost })
    void (options.pause.paused ? this.context.suspend() : this.context.resume()).catch(() => undefined)
    const meter = createLevelMeter(this.context)
    meter.analyser.connect(this.context.destination)
    this.destination = meter.analyser
    options.onLevels(meter.levels)
    this.unsubscribePause = options.pause.subscribe((paused) => {
      if (this.closed) return
      void (paused ? this.context.suspend() : this.context.resume()).catch(() => undefined)
      if (paused) this.stopRaf()
      else this.syncTicker()
    })
  }

  get activeCount(): number {
    return this.sources.size
  }

  private emitCue(next: SpeechHighlightCue | null): void {
    if (!this.options.onActiveCue || sameCue(this.lastCue, next)) return
    this.lastCue = next
    this.options.onActiveCue(next)
  }

  private stopRaf(): void {
    if (this.raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.raf)
    this.raf = 0
  }

  private tick = (): void => {
    this.raf = 0
    if (this.closed || this.options.pause.paused || this.sources.size === 0 || !this.options.onActiveCue) return
    const now = this.context.currentTime
    while (this.timeline.length > 0 && this.timeline[0]!.endAt <= now) {
      this.timeline.shift()
    }
    const active = this.timeline.find((entry) => entry.startAt <= now && now < entry.endAt)
    this.emitCue(active?.cue ?? null)
    this.syncTicker()
  }

  private syncTicker(): void {
    if (
      this.closed ||
      this.raf ||
      this.options.pause.paused ||
      this.sources.size === 0 ||
      !this.options.onActiveCue ||
      typeof requestAnimationFrame !== 'function'
    ) {
      return
    }
    this.raf = requestAnimationFrame(this.tick)
  }

  enqueue(
    samples: Float32Array,
    sampleRate: number,
    pauseAfter: number,
    onDrain?: () => void,
    spans?: readonly SpeechHighlightSpan[]
  ): void {
    if (this.closed || this.options.signal.aborted || samples.length === 0) return
    const buffer = this.context.createBuffer(1, samples.length, sampleRate)
    buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0)
    const source = this.context.createBufferSource()
    source.buffer = buffer
    source.connect(this.destination)
    const startAt = Math.max(this.nextStart, this.context.currentTime + SCHEDULE_LEAD_SECONDS)
    this.nextStart = startAt + buffer.duration + Math.max(0, pauseAfter)
    if (this.options.onActiveCue && spans && spans.length > 0) {
      const totalWeight = spans.reduce((sum, span) => sum + Math.max(0, span.weight), 0)
      if (totalWeight > 0) {
        let cursor = startAt
        for (const span of spans) {
          const w = Math.max(0, span.weight)
          if (w <= 0) continue
          const endAt = cursor + (buffer.duration * w) / totalWeight
          this.timeline.push({ startAt: cursor, endAt, cue: spanToCue(span) })
          cursor = endAt
        }
      }
    }
    this.sources.set(source, { startAt, duration: buffer.duration, ...(spans ? { spans } : {}) })
    source.onended = () => {
      this.sources.delete(source)
      creditHeard(spans, buffer.duration, buffer.duration, this.options.onHeard)
      if (this.sources.size === 0) {
        this.stopRaf()
        this.timeline.length = 0
        this.emitCue(null)
        this.started = false
        this.options.onIdle?.()
      }
      onDrain?.()
    }
    source.start(startAt)
    this.syncTicker()
    if (!this.started) {
      this.started = true
      this.options.onPlaying()
    }
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    this.stopRaf()
    this.timeline.length = 0
    this.unsubscribePause()
    // What is still on its way to the speakers was not heard.
    const now = this.context.currentTime - (this.context.outputLatency || 0)
    for (const [source, { startAt, duration, spans }] of this.sources) {
      creditHeard(spans, Math.min(duration, now - startAt), duration, this.options.onHeard)
      source.onended = null
      try {
        source.stop()
      } catch {
        /* already stopped */
      }
      source.disconnect?.()
    }
    this.sources.clear()
    this.emitCue(null)
    void this.context.close().catch(() => undefined)
  }
}

/** Waits before each try to get the speakers back. Audio that sounded again since the last failure starts them over. */
const SPEAKERS_BACK_MS = [0, 500, 2_000]
/** Audio that has to play after a failure before the next one counts as a new one. */
const SOUNDED_AGAIN_SECONDS = 1
/** An output that is not open this long after a try has failed: a sound server that restarted may never answer. */
const SPEAKERS_OPEN_MS = 2_000

/**
 * Keeps `context` sounding when its output fails: a device or stream that goes away. Chromium then suspends the context
 * and tells only by an `error` event, so whatever plays would be silent and never end. Resumed, it opens the output again
 * and goes on where it stopped. `onLost` is told once when that keeps failing.
 */
export function keepSounding(context: AudioContext, { paused = () => false, onLost }: { paused?: () => boolean; onLost: (error: Error) => void }): void {
  let failures = 0
  let failedAt = -Infinity
  /** A try is on its way: one failure can come as more than one error. */
  let waiting = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const target = context as AudioContext & { onerror?: (() => void) | null }
  const check = (): void => {
    if (context.state === 'closed' || context.state === 'running') return
    // One paused meanwhile opens the output as it goes on.
    if (paused()) timer = setTimeout(check, SPEAKERS_OPEN_MS)
    else failed()
  }
  const failed = (): void => {
    if (waiting || context.state === 'closed') return
    clearTimeout(timer)
    if (context.currentTime - failedAt >= SOUNDED_AGAIN_SECONDS) failures = 0
    failedAt = context.currentTime
    const wait = SPEAKERS_BACK_MS[failures++]
    if (wait === undefined) {
      target.onerror = null
      onLost(new Error('The sound could not be played on this computer'))
      return
    }
    console.warn(`[read aloud] the audio output failed; trying again (${failures}/${SPEAKERS_BACK_MS.length})`)
    waiting = true
    timer = setTimeout(() => {
      waiting = false
      if (context.state === 'closed') return
      if (!paused()) void context.resume().catch(() => undefined)
      timer = setTimeout(check, SPEAKERS_OPEN_MS)
    }, wait)
  }
  target.onerror = failed
}

type QueueClip = (play: (output: StreamOutput) => Promise<void>) => Promise<void>

/** Shared clip output for provider audio elements; aborts cleanly and tears down the context. */
export async function playClipStream(
  options: SpeakOptions,
  produce: (queueClip: QueueClip, signal: AbortSignal) => Promise<void>
): Promise<void> {
  const { pause, onLevels, onPlaying } = options
  const controller = new AbortController()
  const signal = AbortSignal.any([options.signal, controller.signal])
  if (signal.aborted) return

  let output: StreamOutput | undefined
  let started = false
  let playing = Promise.resolve()
  let playbackFailed!: (error: unknown) => void
  const failed = new Promise<never>((_, reject) => { playbackFailed = reject })
  let onAbort!: () => void
  const aborted = new Promise<void>((resolve) => { onAbort = resolve })
  signal.addEventListener('abort', onAbort, { once: true })

  const queueClip: QueueClip = async (play) => {
    await playing
    await pause.whenPlaying(signal)
    if (signal.aborted) return
    if (!output) {
      const context = new AudioContext()
      keepSounding(context, { onLost: playbackFailed })
      void context.resume().catch(() => undefined)
      const meter = createLevelMeter(context)
      meter.analyser.connect(context.destination)
      output = {
        context,
        node: meter.analyser,
        onStart: () => {
          if (started || signal.aborted) return
          started = true
          onPlaying()
        }
      }
      onLevels(meter.levels)
    }
    if (signal.aborted) return
    playing = play(output)
    void playing.then(() => {
      started = false
      if (!signal.aborted) options.onIdle?.()
    }, playbackFailed)
  }
  try {
    await Promise.race([produce(queueClip, signal).then(() => playing), failed, aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
    controller.abort()
    if (output) void output.context.close().catch(() => undefined)
  }
}
