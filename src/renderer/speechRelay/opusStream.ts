import { WebmOpusReader } from './webmOpus'

/** Taps of the low-pass filter applied before dropping samples; about 70 dB against aliasing. */
const TAPS = 127

/**
 * Lowers the sample rate by a whole factor as audio arrives (48 kHz Opus to a model's 16 kHz): a windowed-sinc
 * low-pass just under the new Nyquist frequency, then every `factor`th sample. Pure, so it runs in tests; the
 * output is the same however the input is split.
 */
export class Downsampler {
  private readonly taps: Float32Array
  private history: Float32Array
  /** Index in history + input of the newest sample the next output is centred on. */
  private next: number

  constructor(private readonly factor: number) {
    if (!Number.isInteger(factor) || factor < 1) throw new Error('The sample rate cannot be lowered by that factor')
    this.taps = lowPass(factor)
    this.history = new Float32Array(TAPS - 1)
    this.next = TAPS - 1
  }

  push(input: Float32Array): Float32Array {
    if (this.factor === 1) return input.slice()
    const work = new Float32Array(this.history.length + input.length)
    work.set(this.history)
    work.set(input, this.history.length)
    const count = this.next < work.length ? Math.floor((work.length - 1 - this.next) / this.factor) + 1 : 0
    const out = new Float32Array(count)
    let at = this.next
    for (let index = 0; index < count; index += 1, at += this.factor) {
      let sum = 0
      for (let tap = 0; tap < TAPS; tap += 1) sum += this.taps[tap] * work[at - tap]
      out[index] = sum
    }
    const drop = work.length - (TAPS - 1)
    this.history = work.slice(drop)
    this.next = at - drop
    return out
  }
}

function lowPass(factor: number): Float32Array {
  const taps = new Float32Array(TAPS)
  // Cut off at 92% of the new Nyquist frequency, in cycles per input sample.
  const cutoff = (0.5 / factor) * 0.92
  const middle = (TAPS - 1) / 2
  let sum = 0
  for (let index = 0; index < TAPS; index += 1) {
    const x = index - middle
    const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x)
    const blackman = 0.42 - 0.5 * Math.cos((2 * Math.PI * index) / (TAPS - 1)) + 0.08 * Math.cos((4 * Math.PI * index) / (TAPS - 1))
    taps[index] = sinc * blackman
    sum += taps[index]
  }
  for (let index = 0; index < TAPS; index += 1) taps[index] /= sum
  return taps
}

export interface OpusStreamDecoder {
  /** The next bytes of the recording; decoded audio reaches `onSamples` as it is ready. */
  push(bytes: Uint8Array): void
  /**
   * The recording is complete: resolves once every byte is decoded and handed on; rejects when decoding failed or the
   * recording stopped inside an element (a damaged size), so the whole recording is transcribed instead.
   */
  flush(): Promise<void>
  close(): void
}

/**
 * Decodes a WebM/Opus recording while it arrives, with the browser's Opus decoder (WebCodecs), into mono audio at
 * `sampleRate`. Throws (from `push` or `flush`) for a recording it cannot read.
 */
export function createOpusStreamDecoder(sampleRate: number, onSamples: (samples: Float32Array) => void): OpusStreamDecoder {
  const reader = new WebmOpusReader()
  let decoder: AudioDecoder | null = null
  let downsampler: Downsampler | null = null
  let failure: Error | null = null
  let closed = false

  const output = (data: AudioData): void => {
    try {
      if (closed || failure) return
      if (!downsampler) {
        if (data.sampleRate % sampleRate !== 0) throw new Error(`Audio at ${data.sampleRate} Hz cannot be brought to ${sampleRate} Hz`)
        downsampler = new Downsampler(data.sampleRate / sampleRate)
      }
      const frames = data.numberOfFrames
      const mono = new Float32Array(frames)
      const plane = new Float32Array(frames)
      for (let channel = 0; channel < data.numberOfChannels; channel += 1) {
        data.copyTo(plane, { planeIndex: channel, format: 'f32-planar' })
        for (let index = 0; index < frames; index += 1) mono[index] += plane[index] / data.numberOfChannels
      }
      const samples = downsampler.push(mono)
      if (samples.length) onSamples(samples)
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error))
    } finally {
      data.close()
    }
  }

  const ensureDecoder = (): AudioDecoder | null => {
    if (decoder || !reader.track) return decoder
    const track = reader.track
    decoder = new AudioDecoder({
      output,
      error: (error) => {
        failure ??= error instanceof Error ? error : new Error(String(error))
      }
    })
    decoder.configure({
      codec: 'opus',
      sampleRate: 48_000,
      numberOfChannels: track.channels,
      ...(track.head ? { description: track.head } : {})
    })
    return decoder
  }

  return {
    push(bytes) {
      if (failure) throw failure
      if (closed) return
      const frames = reader.push(bytes)
      const target = ensureDecoder()
      if (!target) return
      for (const frame of frames) target.decode(new EncodedAudioChunk({ type: 'key', timestamp: frame.timestamp, data: frame.data }))
    },
    async flush() {
      if (failure) throw failure
      reader.end()
      if (decoder && decoder.state === 'configured') await decoder.flush()
      if (failure) throw failure
    },
    close() {
      closed = true
      if (decoder && decoder.state !== 'closed') decoder.close()
    }
  }
}
