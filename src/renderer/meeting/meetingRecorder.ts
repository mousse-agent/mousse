import { MEETING_CHUNK_SECONDS, MEETING_SAMPLE_RATE, type MeetingAudioChunk, type MeetingRecord, type MeetingSource } from '../../mms/meetings/types'
import { findLocalSttModel, PROVIDER_STT_MAX_BYTES, type DictationSelection } from '../../shared/dictation'
import type { MicrophoneKind } from '../../shared/microphone'
import { DEFAULT_PILL_SETTINGS } from '../../shared/pill'
import { isSilent, MIN_SEGMENT_SECONDS } from '../dictation/audio'
import { LIVE_CHUNKS, LiveChunker } from '../dictation/liveChunker'
import { createLocalEngine } from '../dictation/localEngine'
import { openMicrophone } from '../dictation/microphone'
import { capturePcm, type PcmCapture } from '../dictation/pcmCapture'
import { listen } from '../dictation/listen'
import { encodeWav } from '../speechRelay/audioEncoding'
import { openSystemAudio, systemAudioAvailability } from './systemAudio'

const MIN_SAMPLES = MIN_SEGMENT_SECONDS * MEETING_SAMPLE_RATE
const MAX_PROVIDER_SECONDS = (PROVIDER_STT_MAX_BYTES - 44) / (2 * MEETING_SAMPLE_RATE)
// Capture cannot wait for the disk from an AudioWorklet callback. Bound outstanding IPC writes too.
const MAX_PENDING_WRITES = 4
const TRANSCRIPTION_DEADLINE_MS = 60_000
const COMPUTER_AUDIO_ENDED = 'The computer audio stream ended. Check the audio output before recording again.'

export interface MeetingRecorderSnapshot {
  record: MeetingRecord
  progress: { completed: number; total: number }
  error?: string
  computerAudioUnavailableReason?: string
}

export interface MeetingRecorderOptions {
  profileId: string
  selection: DictationSelection
  reduceNoise?: boolean
  /** Pass the sources confirmed on the start card, initialized from the meeting settings. */
  sources?: readonly (MeetingSource | 'computer')[]
  onChange?: (snapshot: MeetingRecorderSnapshot) => void
}

export interface MeetingRecorder {
  readonly snapshot: MeetingRecorderSnapshot
  pause(): Promise<void>
  resume(): Promise<void>
  stop(): Promise<MeetingRecord>
  cancel(): Promise<void>
}

export class MeetingMicrophoneBusyError extends Error {
  constructor(readonly holder: MicrophoneKind) {
    super(`The microphone is already in use by ${holder}.`)
  }
}

interface RecorderSource {
  kind: MeetingSource
  label: MeetingAudioChunk['source']
  open(onEnded: () => void): Promise<{ stream: MediaStream; stop(): void }>
}

interface SourceCapture {
  source: RecorderSource
  cursor: number
  chunker: LiveChunker
  input?: PcmCapture
}

/** Call after Start, with the speech model shown on the start card. */
export async function startMeetingRecorder(options: MeetingRecorderOptions): Promise<MeetingRecorder> {
  const selection = options.selection
  const local = selection.source === 'local' ? findLocalSttModel(selection.modelId) : undefined
  if (selection.source === 'local' && (!local || local.sampleRate !== MEETING_SAMPLE_RATE))
    throw new Error('Choose a supported speech model to record this meeting.')
  const maxSeconds = Math.min(MEETING_CHUNK_SECONDS, local?.maxSegmentSeconds ?? MAX_PROVIDER_SECONDS)
  const selected = options.sources ?? DEFAULT_PILL_SETTINGS.meeting.sources
  const computer = selected.includes('computer') || selected.includes('computerAudio')
  const availability = computer ? await systemAudioAvailability() : undefined
  if (availability && !availability.available) throw new Error(availability.reason)
  const sources: RecorderSource[] = []
  if (selected.includes('microphone')) {
    sources.push({
      kind: 'microphone',
      label: 'You',
      open: () => openMicrophone({ reduceNoise: options.reduceNoise ?? false, browserProcessing: true })
    })
  }
  if (computer) {
    sources.push({ kind: 'computerAudio', label: 'Others', open: openSystemAudio })
  }
  if (!sources.length) throw new Error('Choose an audio source to record this meeting.')
  const claim = await window.mousse.speech.claimMicrophone('meeting')
  if ('holder' in claim) throw new MeetingMicrophoneBusyError(claim.holder)

  let record: MeetingRecord
  try {
    record = await window.mousse.meetings.start(options.profileId, claim.token, sources.map(source => source.kind))
  } catch (error) {
    await window.mousse.speech.releaseMicrophone(claim.token).catch(() => undefined)
    throw error
  }
  const recorder = new ActiveMeetingRecorder(options, record, claim.token, sources, maxSeconds)
  await recorder.start()
  return recorder
}

class ActiveMeetingRecorder implements MeetingRecorder {
  private readonly bridge = window.mousse.meetings
  private readonly started = performance.now()
  private captures: SourceCapture[] = []
  private opening?: Promise<void>
  private cursor = 0
  private writes = Promise.resolve()
  private readonly pendingWrites = new Map<number, MeetingAudioChunk>()
  private readonly waiting: { start: number; index: number }[] = []
  private tail = 0
  private written = 0
  private processing?: Promise<void>
  private completed = 0
  private total = 0
  private controls = Promise.resolve()
  private stopping?: Promise<MeetingRecord>
  private finishing = false
  private failure?: Error
  private computerAudioUnavailableReason?: string
  private cleanup?: Promise<void>
  private microphoneRelease?: Promise<void>
  private readonly localEngine
  private cancelRecognition?: (error: Error) => void
  private readonly onPageHide = (): void => { void this.cancel() }

  constructor(
    private readonly options: MeetingRecorderOptions,
    private record: MeetingRecord,
    private readonly token: number,
    private readonly sources: RecorderSource[],
    private readonly maxSeconds: number
  ) {
    // Another speech session can claim the microphone while Stop is still draining.
    this.localEngine = options.selection.source === 'local' ? createLocalEngine() : undefined
  }

  get snapshot(): MeetingRecorderSnapshot {
    return {
      record: this.record,
      progress: { completed: this.completed, total: this.total },
      error: this.failure?.message,
      computerAudioUnavailableReason: this.computerAudioUnavailableReason
    }
  }

  async start(): Promise<void> {
    try {
      window.addEventListener('pagehide', this.onPageHide)
      if (this.options.selection.source === 'local') {
        this.localEngine?.warmLocalEngine(this.options.selection.modelId)
        // Until the engine is disposed with the meeting.
        this.localEngine?.holdForRecording(this.options.selection.modelId)
      }
      this.publish()
      await this.openCapture()
    } catch (error) {
      await this.interrupt(error)
      throw this.failure
    }
  }

  pause(): Promise<void> {
    return this.control(async () => {
      if (this.record.state !== 'recording') return
      await this.closeCapture()
      this.setRecord(await this.bridge.pause(this.options.profileId, this.record.id))
    })
  }

  resume(): Promise<void> {
    return this.control(async () => {
      if (this.record.state !== 'paused') return
      const hasMicrophone = this.record.sources.includes('microphone')
      const availability = this.record.sources.includes('computerAudio') ? await systemAudioAvailability() : undefined
      if (this.failure) throw this.failure
      const outputUnavailable = availability?.available === false
      if (outputUnavailable && !hasMicrophone) throw new Error(availability.reason)
      this.computerAudioUnavailableReason = outputUnavailable ? `Computer audio stopped. ${availability.reason}` : undefined
      this.setRecord(await this.bridge.resume(this.options.profileId, this.record.id, !outputUnavailable))
      this.cursor = Math.max(this.cursor, performance.now() - this.started)
      const sources = outputUnavailable ? this.sources.filter(source => source.kind === 'microphone') : this.sources
      await this.openCapture(sources, hasMicrophone)
    })
  }

  stop(): Promise<MeetingRecord> {
    this.stopping ??= this.control(async () => {
      await this.closeCapture()
      await this.releaseMicrophone()
      const { profileId } = this.options
      const { id } = this.record
      this.setRecord(await this.bridge.transcribe(profileId, id))
      await this.writes
      while (this.processing) await this.processing
      if (this.failure) throw this.failure
      this.finishing = true
      const finished = await this.bridge.finish(profileId, id)
      window.removeEventListener('pagehide', this.onPageHide)
      this.localEngine?.disposeLocalEngine()
      this.setRecord(finished)
      return this.record
    })
    return this.stopping
  }

  cancel(): Promise<void> {
    if (this.finishing) return this.stopping!.then(() => undefined, () => undefined)
    return this.interrupt(new Error('Meeting recording was cancelled.'))
  }

  private control<T>(action: () => Promise<T>): Promise<T> {
    const run = this.controls.then(async () => {
      if (this.failure) throw this.failure
      const result = await action()
      if (this.failure) throw this.failure
      return result
    }).catch(async error => {
      await this.interrupt(error)
      throw this.failure
    })
    this.controls = run.then(() => undefined, () => undefined)
    return run
  }

  private async openCapture(sources = this.sources, allowComputerFallback = false): Promise<void> {
    if (this.failure) throw this.failure
    this.captures = sources.map(source => ({
      source,
      cursor: this.cursor,
      chunker: new LiveChunker({ ...LIVE_CHUNKS, sampleRate: MEETING_SAMPLE_RATE, maxSeconds: this.maxSeconds })
    }))
    this.opening = Promise.all(this.captures.map(async capture => {
      try {
        await this.openSource(capture).finally(async () => {
          if (capture.source.kind !== 'computerAudio') return
          // Chromium can reject a display request before main receives it.
          try {
            await this.bridge.disarmComputerAudio(this.record.id)
          } catch (error) {
            void this.interrupt(error)
          }
        })
      } catch (error) {
        if (!this.failure && allowComputerFallback && capture.source.kind === 'computerAudio') {
          this.captures = this.captures.filter(input => input !== capture)
          this.computerAudioUnavailableReason = 'Computer audio stopped. Check the audio output before resuming again.'
          this.tryDrain()
          this.publish()
        } else {
          void this.interrupt(error)
        }
      }
    })).then(() => {
      if (this.failure) throw this.failure
    })
    try {
      await this.opening
    } finally {
      this.opening = undefined
    }
  }

  private async openSource(capture: SourceCapture): Promise<void> {
    let opened = false
    let ended = false
    const device = await capture.source.open(() => {
      ended = true
      if (opened) void this.interrupt(new Error(COMPUTER_AUDIO_ENDED))
    })
    if (this.failure) {
      device.stop()
      return
    }
    try {
      // Own the device before the worklet is ready so Cancel can stop its tracks immediately.
      capture.input = { flush: async () => {}, close: device.stop }
      let firstBatch = true
      const pcm = await capturePcm(device.stream, MEETING_SAMPLE_RATE, samples => {
        if (this.failure || ended || !samples.length) return
        try {
          if (firstBatch) {
            capture.cursor = Math.max(capture.cursor, performance.now() - this.started)
            firstBatch = false
          }
          for (const piece of capture.chunker.push(samples)) this.queue(capture, piece)
          this.tryDrain()
        } catch (error) {
          void this.interrupt(error)
        }
      })
      if (this.failure || ended) {
        pcm.close()
        if (ended) throw new Error(COMPUTER_AUDIO_ENDED)
        return
      }
      capture.input = { flush: pcm.flush, close: () => { try { pcm.close() } finally { device.stop() } } }
      opened = true
    } catch (error) {
      this.closeInput(capture)
      throw error
    }
  }

  private async closeCapture(): Promise<void> {
    const captures = this.captures
    try {
      await Promise.all(captures.map(capture => capture.input?.flush()))
    } finally {
      this.closeInputs()
    }
    if (this.failure) throw this.failure
    for (const capture of captures) this.queue(capture, capture.chunker.finish())
    this.captures = []
    this.tryDrain()
  }

  private closeInputs(): void {
    for (const capture of this.captures) this.closeInput(capture)
  }

  private closeInput(capture: SourceCapture): void {
    const input = capture.input
    capture.input = undefined
    input?.close()
  }

  private queue(capture: SourceCapture, samples: Float32Array): void {
    const start = capture.cursor
    capture.cursor += 1000 * samples.length / MEETING_SAMPLE_RATE
    this.cursor = Math.max(this.cursor, capture.cursor)
    if (!samples.length || isSilent(samples)) {
      samples.fill(0)
      return
    }
    const chunk = { start, end: capture.cursor, source: capture.source.label, samples }
    if (!this.processing && !this.waiting.length && this.canTranscribe(start)) {
      this.total++
      this.drain(chunk)
      return
    }
    if (this.pendingWrites.size >= MAX_PENDING_WRITES) {
      samples.fill(0)
      throw new Error('Meeting audio could not be saved fast enough.')
    }
    this.total++
    const index = this.tail++
    // Audio goes straight to disk even if another source still has an earlier piece open.
    let position = this.waiting.length
    while (position > 0 && this.waiting[position - 1].start > start) position--
    this.waiting.splice(position, 0, { start, index })
    this.pendingWrites.set(index, chunk)
    this.writes = this.writes.then(async () => {
      const waiting = this.pendingWrites.get(index)
      if (!waiting) return
      try {
        await this.bridge.appendAudio(this.options.profileId, this.record.id, index, waiting)
      } finally {
        waiting.samples.fill(0)
        this.pendingWrites.delete(index)
      }
      this.written++
      this.tryDrain()
    }).catch(error => { void this.interrupt(error) })
  }

  private canTranscribe(start: number): boolean {
    return this.captures.every(capture => capture.cursor >= start)
  }

  private nextWaiting(): number | undefined {
    const next = this.waiting[0]
    if (next && next.index < this.written && this.canTranscribe(next.start)) return next.index
    return undefined
  }

  private tryDrain(): void {
    if (!this.failure && !this.processing && this.nextWaiting() !== undefined) this.drain()
  }

  private drain(first?: MeetingAudioChunk): void {
    this.processing = this.transcribeBatch(first).catch(error => { void this.interrupt(error) }).finally(() => {
      this.processing = undefined
      this.tryDrain()
    })
  }

  private async transcribeBatch(first?: MeetingAudioChunk): Promise<void> {
    const { profileId } = this.options
    const { id } = this.record
    if (first) await this.transcribeChunk(first)
    // Clear the first chunk while this batch may spend the rest of the meeting draining from disk.
    first = undefined
    for (let index = this.nextWaiting(); !this.failure && index !== undefined; index = this.nextWaiting()) {
      this.waiting.shift()
      await this.transcribeChunk(await this.bridge.readAudio(profileId, id, index))
      if (this.failure) return
      await this.bridge.deleteAudio(profileId, id, index)
    }
  }

  private async transcribeChunk({ samples, start, end, source }: MeetingAudioChunk): Promise<void> {
    const { profileId, selection } = this.options
    let text: string
    try {
      if (this.failure) return
      text = (await this.recognize(selection, samples)).trim()
    } finally {
      samples.fill(0)
    }
    if (this.failure) return
    if (text) await this.bridge.append(profileId, this.record.id, { start, end, source, text })
    this.completed++
    if (this.record.state === 'transcribing') this.publish()
  }

  private async recognize(selection: DictationSelection, samples: Float32Array): Promise<string> {
    // Pad a short tail for the recognizer. The transcript times still describe the recorded samples.
    const audio = samples.length < MIN_SAMPLES ? new Float32Array(MIN_SAMPLES) : samples
    if (audio !== samples) audio.set(samples)
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_resolve, reject) => {
      this.cancelRecognition = reject
      timer = setTimeout(() => reject(new Error('Meeting transcription timed out.')), TRANSCRIPTION_DEADLINE_MS)
    })
    try {
      const work = selection.source === 'local'
        ? this.localEngine!.transcribeLocalSamples(selection.modelId, audio)
        : listen(selection, new Blob([encodeWav(audio, MEETING_SAMPLE_RATE)], { type: 'audio/wav' }))
      return await Promise.race([work, deadline])
    } finally {
      clearTimeout(timer)
      this.cancelRecognition = undefined
      if (audio !== samples) audio.fill(0)
    }
  }

  private interrupt(error: unknown): Promise<void> {
    if (this.cleanup) return this.cleanup
    this.failure = error instanceof Error ? error : new Error(String(error))
    window.removeEventListener('pagehide', this.onPageHide)
    this.closeInputs()
    this.captures = []
    this.waiting.length = 0
    for (const chunk of this.pendingWrites.values()) chunk.samples.fill(0)
    this.pendingWrites.clear()
    this.cancelRecognition?.(this.failure)
    this.localEngine?.disposeLocalEngine()
    // A cancelled device open can still return a stream. Close it before another session can claim.
    const released = this.opening
      ? this.opening.catch(() => undefined).then(() => this.releaseMicrophone())
      : this.releaseMicrophone()
    this.cleanup = this.bridge.interrupt(this.options.profileId, this.record.id)
      .then(record => { this.record = record }, () => { this.record = { ...this.record, state: 'interrupted' } })
      .finally(async () => {
        await released
        this.publish()
      })
    return this.cleanup
  }

  private releaseMicrophone(): Promise<void> {
    this.microphoneRelease ??= window.mousse.speech.releaseMicrophone(this.token).catch(error => {
      console.warn('Could not release the meeting microphone claim.', error)
    })
    return this.microphoneRelease
  }

  private setRecord(record: MeetingRecord): void {
    if (this.failure) throw this.failure
    this.record = record
    this.publish()
  }

  private publish(): void {
    try { this.options.onChange?.(this.snapshot) }
    catch (error) { console.error('Could not update the meeting recorder status.', error) }
  }
}
