/**
 * Raw audio from a media stream, as it is recorded, at the rate a local model takes. The browser
 * resamples the stream into an AudioContext running at that rate, and a small AudioWorklet copies
 * each block out. Dictation used to record a compressed file and decode it after the stop.
 */
export interface PcmCapture {
  /**
   * Resolves once every sample recorded so far, including what the stream still carried, has reached `onSamples`.
   * After a quiet tail the stream carries nothing worth `hopSeconds` of waiting: 0 leaves that out.
   */
  flush: (hopSeconds?: number) => Promise<void>
  /** Stops capturing; the stream itself stays open. */
  close: () => void
}

/** Samples per message from the worklet (64 ms at 16 kHz). */
const BATCH_SAMPLES = 1024
/** A suspended context never answers a flush; the stop does not wait longer than this. */
const FLUSH_TIMEOUT_MS = 500
/**
 * Audio crosses from the microphone's context into this one through a media stream, which buffers up to
 * about 48 ms in Chromium. A flush lets this much more of the audio clock pass, so what was heard before it was asked arrives too.
 */
export const STREAM_HOP_SECONDS = 0.064

const PROCESSOR_NAME = 'mousse-pcm-capture'

// Plain JavaScript: AudioWorklet modules are loaded from a URL, not bundled.
const PROCESSOR_SOURCE = `
class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.batch = new Float32Array(${BATCH_SAMPLES})
    this.filled = 0
    this.flushes = []
    this.port.onmessage = (event) => { if (event.data && event.data.type === 'flush') this.flushes.push(event.data.at) }
  }
  send() {
    if (this.filled === 0) return
    const out = this.batch.slice(0, this.filled)
    this.port.postMessage(out, [out.buffer])
    this.filled = 0
  }
  process(inputs) {
    const input = inputs[0]
    if (input && input.length > 0) {
      const frames = input[0].length
      for (let i = 0; i < frames; i++) {
        let sum = 0
        for (let c = 0; c < input.length; c++) sum += input[c][i]
        this.batch[this.filled++] = sum / input.length
        if (this.filled === this.batch.length) this.send()
      }
    }
    while (this.flushes.length > 0 && currentTime >= this.flushes[0]) {
      this.flushes.shift()
      this.send()
      this.port.postMessage('flushed')
    }
    return true
  }
}
registerProcessor('${PROCESSOR_NAME}', PcmCapture)
`

let processorUrl: string | null = null

/**
 * Keeps `context`, which plays nothing, on the clock of the speakers on a Mac. After 30 s of silence, or with no speakers
 * asked for, Chromium runs a context by a timer that skips what it is late for. On Macs that lost half of the sound; on
 * Windows and Linux none. The signal is far below what any speaker plays, but it is not silence.
 */
export function keepOnSpeakers(context: AudioContext): void {
  if (window.mousse.platform !== 'darwin') return
  const signal = new ConstantSourceNode(context, { offset: 1e-9 })
  signal.connect(context.destination)
  signal.start()
}

/** Starts copying `stream`'s audio, mixed to mono at `sampleRate`, to `onSamples`. */
export async function capturePcm(stream: MediaStream, sampleRate: number, onSamples: (samples: Float32Array) => void): Promise<PcmCapture> {
  // With no speakers to play on, it goes on when they fail or are unplugged. A Mac needs their clock (`keepOnSpeakers`).
  const context = new AudioContext(window.mousse.platform === 'darwin' ? { sampleRate } : ({ sampleRate, sinkId: { type: 'none' } } as AudioContextOptions))
  try {
    keepOnSpeakers(context)
    processorUrl ??= URL.createObjectURL(new Blob([PROCESSOR_SOURCE], { type: 'text/javascript' }))
    await context.audioWorklet.addModule(processorUrl)
    const source = context.createMediaStreamSource(stream)
    const node = new AudioWorkletNode(context, PROCESSOR_NAME, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] })
    const flushes: Array<() => void> = []
    node.port.onmessage = (event: MessageEvent<Float32Array | string>) => {
      if (event.data === 'flushed') flushes.shift()?.()
      else if (event.data instanceof Float32Array) onSamples(event.data)
    }
    // The node writes nothing, so the destination stays silent; it only keeps the node running.
    source.connect(node).connect(context.destination)
    await context.resume()
    if (context.state !== 'running') throw new Error(`The audio context is ${context.state}`)
    let closed = false
    return {
      flush: (hopSeconds = STREAM_HOP_SECONDS) =>
        closed
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, FLUSH_TIMEOUT_MS)
              flushes.push(() => {
                clearTimeout(timer)
                resolve()
              })
              node.port.postMessage({ type: 'flush', at: context.currentTime + hopSeconds })
            }),
      close: () => {
        if (closed) return
        closed = true
        source.disconnect()
        node.disconnect()
        node.port.onmessage = null
        void context.close().catch(() => undefined)
      }
    }
  } catch (error) {
    void context.close().catch(() => undefined)
    throw error
  }
}
