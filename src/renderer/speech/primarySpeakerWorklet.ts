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
/** A sample is over once it was quiet this long, so its last words are never heard as a message. */
const SAMPLE_OVER_SECONDS = 0.6

class PrimarySpeakerProcessor extends AudioWorkletProcessor {
  private gate = new PrimarySpeakerGate(sampleRate)
  /** Learns the voice of a sample the person speaks on purpose. It takes the gate's place once it knows that voice. */
  private sample: PrimarySpeakerGate | null = null
  /** A sample was given up: this is told once the person has stopped talking. */
  private givenUp = false
  private unheard = new Float32Array(128)
  private mono = new Float32Array(128)
  private enrolled = false
  /** Samples still to process before everything held at the latest drain request has come out. */
  private drainLeft = 0

  constructor() {
    super()
    this.port.onmessage = (event: MessageEvent) => {
      if (event.data === 'drain') this.drainLeft = this.gate.delaySamples
      else if (event.data === 'learn') this.sample = new PrimarySpeakerGate(sampleRate)
      else if (event.data === 'forget' && this.sample) {
        this.sample = null
        this.givenUp = true
      }
    }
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
    if (this.sample) {
      // The wave shows the sample's voice, which the gate may be turning down.
      if (this.unheard.length !== output.length) this.unheard = new Float32Array(output.length)
      this.gate.process(this.mono, this.unheard)
      this.sample.process(this.mono, output)
    } else this.gate.process(this.mono, output)
    if ((this.givenUp || this.sample?.status.enrolled) && (this.sample ?? this.gate).quietSeconds >= SAMPLE_OVER_SECONDS) {
      const learned = this.sample !== null
      if (this.sample) this.gate = this.sample
      this.sample = null
      this.givenUp = false
      this.port.postMessage({ type: 'sampled', learned })
    }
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
