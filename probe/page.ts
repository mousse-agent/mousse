import { capturePcm } from '../src/renderer/dictation/pcmCapture'
import { openMicrophone } from '../src/renderer/dictation/microphone'
import { startLiveTranscription } from '../src/renderer/dictation/liveTranscription'

const TONE = 440
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms))
const round = (value: number, digits = 3) => Number(value.toFixed(digits))

/** What arrived: how much for the time, and whether the steady tone in it ever jumps, which a lost or doubled block does. */
function meter(rate: number) {
  let first = 0, last = 0, firstLength = 0, count = 0, crossings = 0, previous = 0, lastCrossing = -1, jumps = 0, peak = 0
  const jumpAt: number[] = []
  return {
    take(samples: Float32Array) {
      last = performance.now()
      if (!first) { first = last; firstLength = samples.length }
      for (const sample of samples) {
        if (previous < 0 && sample >= 0) {
          const at = count - sample / (sample - previous)
          // The first half second is the start of the sound itself.
          if (lastCrossing >= 0 && count > rate / 2 && Math.abs(at - lastCrossing - rate / TONE) > 1) { { const now = round(count / rate, 2); if (now - (jumpAt.at(-1) ?? -1) > 0.1) { jumps++; jumpAt.push(now) } } }
          lastCrossing = at
          crossings++
        }
        previous = sample
        peak = Math.max(peak, Math.abs(sample))
        count++
      }
    },
    result: () => ({ rate, samples: count, seconds: round(count / rate), clock: round((last - first) / 1000 + firstLength / rate), ratio: round((count - firstLength) / rate / ((last - first) / 1000), 4), toneSeconds: round(crossings / TONE), jumps, jumpAt: jumpAt.slice(0, 8), peak: round(peak) })
  }
}

const devices = async () => (await navigator.mediaDevices.enumerateDevices()).map(({ kind, label, deviceId }) => `${kind}: ${label || deviceId || 'unnamed'}`)

/** The same capture with a context on the speakers, as it was before: what the one without them is compared to. */
const onSpeakers: typeof capturePcm = async (...args) => {
  const own = window.AudioContext
  window.AudioContext = class extends own { constructor({ sampleRate }: AudioContextOptions = {}) { super({ sampleRate }) } }
  // The context is made before the first wait.
  const capture = capturePcm(...args)
  window.AudioContext = own
  return capture
}

/** One stream into both kinds of context at both rates. */
async function compare(stream: MediaStream, seconds: number) {
  const kinds = [16_000, 24_000].flatMap((rate) => [['no speakers', capturePcm], ['speakers', onSpeakers]].map(([kind, start]) => ({ kind: kind as string, start: start as typeof capturePcm, meter: meter(rate), rate })))
  const outcomes = await Promise.all(kinds.map(async ({ kind, start, meter: each, rate }) => {
    const began = performance.now()
    try {
      const capture = await Promise.race([start(stream, rate, each.take), wait(5_000).then(() => { throw new Error('did not start in 5 s') })])
      const startMs = round(performance.now() - began, 0)
      await wait(seconds * 1000)
      const asked = performance.now()
      await capture.flush()
      const flushMs = round(performance.now() - asked, 0)
      capture.close()
      return { kind, startMs, flushMs, ...each.result() }
    } catch (error) {
      return { kind, rate, failed: String(error) }
    }
  }))
  const good = outcomes.filter(({ kind }) => kind === 'no speakers').every((each) => 'ratio' in each && Math.abs(each.ratio - 1) < 0.01 && each.peak > 0.1 && each.flushMs < 450)
  return { good, outcomes }
}

/** A capture with other settings for its context: without speakers or on them, and how big its buffer is. */
const capturing = (speakers: boolean, latencyHint?: number | 'playback'): typeof capturePcm => async (...args) => {
  const own = window.AudioContext
  window.AudioContext = class extends own { constructor({ sampleRate }: AudioContextOptions = {}) { super({ sampleRate, ...(latencyHint === undefined ? {} : { latencyHint }), ...(speakers ? {} : { sinkId: { type: 'none' } }) } as AudioContextOptions) } }
  const capture = capturePcm(...args)
  window.AudioContext = own
  return capture
}

/** One capture alone, as the app has it. The tone goes to the speakers too, far too soft to hear, so that its own clock is the sound card's. */
async function alone(start: typeof capturePcm, rate: number, seconds: number) {
  const source = new AudioContext({ sampleRate: 48_000 })
  const tone = new OscillatorNode(source, { frequency: TONE }), loud = new GainNode(source, { gain: 0.4 }), stream = source.createMediaStreamDestination()
  tone.connect(loud).connect(stream)
  tone.connect(new GainNode(source, { gain: 0.0001 })).connect(source.destination)
  tone.start()
  await source.resume()
  await wait(300)
  const each = meter(rate), all: Float32Array[] = []
  const capture = await start(stream.stream, rate, (samples) => { all.push(samples); each.take(samples) })
  await wait(Math.min(seconds, 29) * 1000)
  const early = each.result()
  await wait(Math.max(0, seconds - 29) * 1000)
  const late = each.result()
  // The sound ends now; silence at the end of what the flush brought says that all of it arrived.
  loud.gain.value = 0
  const asked = performance.now()
  await capture.flush()
  const flushMs = round(performance.now() - asked, 0)
  capture.close()
  void source.close()
  let quiet = 0
  tail: for (const samples of all.reverse()) for (let i = samples.length - 1; i >= 0; i--) { if (Math.abs(samples[i]!) > 0.01) break tail; quiet++ }
  return { rate, ratio: early.ratio, jumps: early.jumps, ...(seconds > 32 ? { after30: round((late.samples - early.samples) / rate / (late.clock - early.clock), 4), jumpsAfter30: late.jumps - early.jumps } : {}), flushMs, silenceAtEndMs: round(quiet / rate * 1000, 0) }
}

const runs: Record<string, (seconds: number) => Promise<unknown>> = {
  async buffers(seconds) {
    const outcomes: Record<string, unknown> = {}
    for (const rate of [16_000, 24_000])
      for (const [name, start, long] of [['none', capturing(false), 1], ['none playback', capturing(false, 'playback'), 1], ['none 0.05', capturing(false, 0.05), 1], ['none 0.1', capturing(false, 0.1), 1], ['none 0.2', capturing(false, 0.2), 1], ['speakers', capturing(true), 4], ['speakers 0.1', capturing(true, 0.1), 4]] as const)
        if (rate === 16_000 || long === 1) outcomes[`${name} ${rate}`] = await alone(start, rate, seconds * long).catch((error) => String(error))
    return { good: true, outcomes }
  },
  async capture(seconds) {
    const microphone = await openMicrophone({ reduceNoise: false })
    const result = await compare(microphone.stream, seconds)
    microphone.stop()
    return result
  },
  /** The machine's own sound system, whatever it has: the tone comes from a context, so no microphone is needed. */
  async system(seconds) {
    const source = new AudioContext({ sampleRate: 48_000, sinkId: { type: 'none' } } as AudioContextOptions)
    const tone = new OscillatorNode(source, { frequency: TONE }), stream = source.createMediaStreamDestination()
    tone.connect(new GainNode(source, { gain: 0.4 })).connect(stream)
    tone.start()
    await source.resume()
    return compare(stream.stream, seconds)
  },
  /** With both of the app's own filters before it, as voice chat uses it: only the amount counts, a tone is noise to them. */
  async filtered(seconds) {
    const microphone = await openMicrophone({ reduceNoise: true, isolateVoice: true, browserProcessing: true })
    const each = meter(16_000)
    const capture = await capturePcm(microphone.stream, 16_000, each.take)
    await wait(seconds * 1000)
    await capture.flush()
    capture.close()
    microphone.stop()
    const { ratio, samples, clock } = each.result()
    return { good: Math.abs(ratio - 1) < 0.01, ratio, samples, clock }
  },
  /** Twelve seconds of sound, then a pause, again and again: pieces with an online model, as they would be sent. */
  async pieces(seconds) {
    const sent: Array<{ bytes: number; type: string; head: string; rate: number }> = []
    Object.assign(window, { mousse: { dictation: { transcribeWithProvider: async ({ audio, mimeType }: { audio: Uint8Array; mimeType: string }) => {
      sent.push({ bytes: audio.length, type: mimeType, head: String.fromCharCode(...audio.subarray(0, 4), ...audio.subarray(8, 12)), rate: new DataView(audio.buffer, audio.byteOffset).getUint32(24, true) })
      return { text: `piece${sent.length}` }
    } } } })
    const microphone = await openMicrophone({ reduceNoise: false })
    const shown: string[] = []
    const live = await startLiveTranscription({ source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Probe' }, microphone.stream, { knownSpeech: true, onWords: (words) => { if (words) shown.push(words.settled + words.open) } })
    const started = performance.now()
    await wait(seconds * 1000)
    const { captured, text } = live.finish()
    await captured
    const took = (performance.now() - started) / 1000
    microphone.stop()
    const said = await text
    const total = sent.reduce((sum, { bytes }) => sum + (bytes - 44) / 32_000, 0)
    const good = sent.length >= 3 && Math.abs(total - took) < 1 && sent.every(({ type, head, rate }) => type === 'audio/wav' && head === 'RIFFWAVE' && rate === 16_000) && said === sent.map((_, at) => `piece${at + 1}`).join(' ')
    return { good, clock: round(took, 1), secondsSent: round(total, 1), sent, shown, said }
  },
  /** The microphone of the machine itself, if it has one and lets the app hear it. */
  async real() {
    const list = await devices()
    try {
      const microphone = await openMicrophone({ reduceNoise: false })
      const each = meter(16_000)
      const capture = await capturePcm(microphone.stream, 16_000, each.take)
      await wait(5_000)
      await capture.flush()
      capture.close()
      const track = microphone.stream.getAudioTracks()[0]!
      const { label, muted } = track
      microphone.stop()
      return { good: true, devices: list, label, muted, ...each.result() }
    } catch (error) {
      return { good: true, devices: list, noMicrophone: String(error) }
    }
  }
}

Object.assign(window, { probe: async (name: string, seconds: number) => {
  const before = await devices()
  return { name, devices: before, ...(await runs[name]!(seconds)) as object }
} })
