/**
 * The AudioWorklet that runs `PrimarySpeakerGate` on the microphone's audio thread. It is bundled on its own and
 * loaded by URL (`microphone.ts`); the audio thread offers no DOM, only the globals declared here.
 */
import { PrimarySpeakerGate } from './primarySpeaker'

declare const sampleRate: number
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void
declare class AudioWorkletProcessor {
  readonly port: MessagePort
}

/** Kept in step with `PRIMARY_SPEAKER_PROCESSOR` in `microphone.ts`. */
const PROCESSOR_NAME = 'mousse-primary-speaker'

class PrimarySpeakerProcessor extends AudioWorkletProcessor {
  private gate = new PrimarySpeakerGate(sampleRate)
  /**
   * Learns the voice of a sample the person speaks on purpose, and takes the gate's place once it knows that voice. The
   * gate hears nothing meanwhile, so a sample that is given up leaves it as it was.
   */
  private sample: PrimarySpeakerGate | null = null
  private mono = new Float32Array(128)
  private enrolled = false
  /** Samples still to process before everything held at the latest drain request has come out. */
  private drainLeft = 0

  constructor() {
    super()
    this.port.onmessage = (event: MessageEvent) => {
      if (event.data === 'drain') this.drainLeft = this.gate.delaySamples
      else if (event.data === 'learn') this.sample = new PrimarySpeakerGate(sampleRate)
      else if (event.data === 'forget' && this.sample) this.sampled(false)
    }
  }

  private sampled(learned: boolean): void {
    if (learned) this.gate = this.sample!
    this.sample = null
    this.port.postMessage({ type: 'sampled', learned })
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const output = outputs[0]?.[0]
    if (!output) return true
    if (this.mono.length !== output.length) this.mono = new Float32Array(output.length)
    const input = inputs[0] ?? []
    // A disconnected input still advances the gate, so its delay line stays in time with the stream.
    this.mono.fill(0)
    for (const channel of input) {
      for (let i = 0; i < this.mono.length; i++) this.mono[i] += (channel[i] ?? 0) / input.length
    }
    ;(this.sample ?? this.gate).process(this.mono, output)
    if (this.sample?.status.enrolled) this.sampled(true)
    for (let c = 1; c < outputs[0].length; c++) outputs[0][c].set(output)
    if (this.drainLeft > 0) {
      this.drainLeft -= output.length
      if (this.drainLeft <= 0) this.port.postMessage({ type: 'drained' })
    }
    if (!this.enrolled && this.gate.status.enrolled) {
      this.enrolled = true
      this.port.postMessage({ type: 'enrolled' })
    }
    return true
  }
}

registerProcessor(PROCESSOR_NAME, PrimarySpeakerProcessor)
