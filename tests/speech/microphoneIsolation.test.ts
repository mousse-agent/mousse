import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The microphone's Web Audio graph, with the browser's audio objects replaced by ones that record how they are
 * wired. The gate's own behavior is covered by `primarySpeaker.test.ts`.
 */

class FakeNode {
  readonly next: FakeNode[] = []
  constructor(readonly kind: string) {}
  connect<T extends FakeNode>(node: T): T {
    this.next.push(node)
    return node
  }
  disconnect(): void {}
}

class FakeWorkletNode extends FakeNode {
  readonly port: { onmessage: ((event: MessageEvent) => void) | null; postMessage: ReturnType<typeof vi.fn> } = { onmessage: null, postMessage: vi.fn() }
  constructor(_context: unknown, readonly processor: string) {
    super(`worklet:${processor}`)
  }
}

const audio = vi.hoisted(() => ({ failModules: [] as string[], contexts: [] as unknown[] }))

vi.mock('@sapphi-red/web-noise-suppressor', () => ({
  loadRnnoise: async () => new ArrayBuffer(8),
  RnnoiseWorkletNode: class extends FakeNode {
    constructor() {
      super('rnnoise')
    }
    destroy(): void {}
  }
}))
vi.mock('../../src/renderer/speech/audioLevels', () => ({
  createLevelMeter: () => ({ analyser: new FakeNode('meter'), levels: () => [] })
}))

class FakeContext {
  state = 'suspended'
  readonly destination = new FakeNode('speakers')
  readonly output = Object.assign(new FakeNode('recording'), { stream: { id: 'processed', getTracks: () => [] } })
  readonly source = new FakeNode('microphone')
  readonly audioWorklet = {
    addModule: vi.fn(async (url: string) => {
      if (audio.failModules.some((part) => url.includes(part))) throw new Error('worklet failed to load')
    })
  }
  constructor(readonly options?: { sampleRate?: number }) {
    audio.contexts.push(this)
  }
  createMediaStreamSource(): FakeNode {
    return this.source
  }
  createMediaStreamDestination(): FakeNode {
    return this.output
  }
  async resume(): Promise<void> {
    this.state = 'running'
  }
  async close(): Promise<void> {
    this.state = 'closed'
  }
}

const { openMicrophone, PRIMARY_SPEAKER_PROCESSOR, RNNOISE_DRAIN_MS, RECORDING_TAIL_MS, MAX_RECORDING_TAIL_MS, TAIL_SPEECH_LEVEL, waitForRecordingTail, finishMicrophone } = await import('../../src/renderer/dictation/microphone')

const rawTrack = { enabled: true, stop: vi.fn() }
const input = { id: 'raw', getTracks: () => [rawTrack] }

/** The chain of node kinds from the microphone to the recorded stream. */
function chain(context: FakeContext): string[] {
  const kinds: string[] = []
  let node: FakeNode | undefined = context.source
  while (node) {
    kinds.push(node.kind)
    node = node.next.find((next) => next.kind !== 'meter')
  }
  return kinds
}

beforeEach(() => {
  rawTrack.enabled = true
  audio.failModules = []
  audio.contexts = []
  vi.stubGlobal('AudioContext', FakeContext)
  vi.stubGlobal('AudioWorkletNode', FakeWorkletNode)
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn(async () => input) } })
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the microphone graph', () => {
  const gate = `worklet:${PRIMARY_SPEAKER_PROCESSOR}`
  // Each row: the options, then what the recording passes through on its way out.
  const rows: ReadonlyArray<[string, { reduceNoise: boolean; isolateVoice?: boolean }, string[] | 'raw']> = [
    ['voice isolation after noise reduction', { reduceNoise: true, isolateVoice: true }, ['microphone', 'rnnoise', gate, 'recording']],
    ['voice isolation alone', { reduceNoise: false, isolateVoice: true }, ['microphone', gate, 'recording']],
    ['noise reduction alone, as meeting recordings use it', { reduceNoise: true }, ['microphone', 'rnnoise', 'recording']],
    ['neither: the microphone\'s own stream', { reduceNoise: false, isolateVoice: false }, 'raw']
  ]
  it.each(rows)('records through %s', async (_name, options, expected) => {
    const microphone = await openMicrophone(options)
    if (expected === 'raw') {
      expect(microphone.stream).toBe(input)
      return
    }
    const context = audio.contexts.at(-1) as FakeContext
    expect(microphone.stream).toBe(context.output.stream)
    expect(chain(context)).toEqual(expected)
    // The wave shows what is recorded: the meter hangs off the last stage.
    const last = expected.at(-2)
    const stage = [context.source, ...context.source.next].flatMap(function walk(node: FakeNode): FakeNode[] {
      return [node, ...node.next.flatMap(walk)]
    }).find((node) => node.kind === last)
    expect(stage?.next.map((node) => node.kind)).toContain('meter')
  })

  it('turns off the device itself when muted, so the gate does not learn from what it hears meanwhile', async () => {
    const microphone = await openMicrophone({ reduceNoise: true, isolateVoice: true })
    microphone.setEnabled(false)
    expect(rawTrack.enabled).toBe(false)
    microphone.setEnabled(true)
    expect(rawTrack.enabled).toBe(true)
  })

  it('drains when the gate says it has let out what it held, or after a timeout', async () => {
    const microphone = await openMicrophone({ reduceNoise: false, isolateVoice: true })
    const context = audio.contexts.at(-1) as FakeContext
    const node = context.source.next[0] as FakeWorkletNode
    let drained = false
    const draining = microphone.drain().then(() => { drained = true })
    expect(node.port.postMessage).toHaveBeenCalledWith('drain')
    await Promise.resolve()
    expect(drained).toBe(false)
    node.port.onmessage?.({ data: { type: 'drained' } } as MessageEvent)
    await draining
    expect(drained).toBe(true)

    vi.useFakeTimers()
    try {
      let late = false
      const waiting = microphone.drain().then(() => { late = true })
      await vi.advanceTimersByTimeAsync(499)
      expect(late).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await waiting
      expect(late).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('records every voice when the isolation worklet cannot load, keeping noise reduction', async () => {
    audio.failModules = ['primarySpeakerWorklet']
    const microphone = await openMicrophone({ reduceNoise: true, isolateVoice: true })
    const context = audio.contexts.at(-1) as FakeContext
    expect(microphone.stream).toBe(context.output.stream)
    expect(chain(context)).toEqual(['microphone', 'rnnoise', 'recording'])
  })

  it('records the microphone\'s own stream when no stage can start', async () => {
    audio.failModules = ['primarySpeakerWorklet']
    const microphone = await openMicrophone({ reduceNoise: false, isolateVoice: true })
    expect(microphone.stream).toBe(input)
    expect((audio.contexts[0] as FakeContext).state).toBe('closed')
  })
})

describe('the microphone device', () => {
  const constraints = () => (navigator.mediaDevices.getUserMedia as ReturnType<typeof vi.fn>).mock.calls[0][0]

  it('asks for raw audio by default, as dictation records it', async () => {
    await openMicrophone({ reduceNoise: true, isolateVoice: false })
    expect(constraints()).toEqual({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } })
  })

  it('asks for the browser\'s echo cancellation, noise suppression and gain control when voice chat needs them', async () => {
    await openMicrophone({ reduceNoise: false, browserProcessing: true })
    expect(constraints()).toEqual({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } })
  })

  it('leaves gain control off when isolating the voice, so quieter bystanders are not boosted past the speaker gate', async () => {
    await openMicrophone({ reduceNoise: true, isolateVoice: true, browserProcessing: true })
    expect(constraints()).toEqual({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false, channelCount: 1 } })
  })
})

describe('draining after noise reduction', () => {
  it('lets RNNoise\'s held frame reach the gate before asking the gate to let out what it holds', async () => {
    vi.useFakeTimers()
    try {
      const microphone = await openMicrophone({ reduceNoise: true, isolateVoice: true })
      const context = audio.contexts.at(-1) as FakeContext
      const gateNode = context.source.next[0].next[0] as FakeWorkletNode
      let drained = false
      const draining = microphone.drain().then(() => { drained = true })
      await vi.advanceTimersByTimeAsync(RNNOISE_DRAIN_MS - 1)
      expect(gateNode.port.postMessage).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(gateNode.port.postMessage).toHaveBeenCalledWith('drain')
      gateNode.port.onmessage?.({ data: { type: 'drained' } } as MessageEvent)
      await draining
      expect(drained).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for RNNoise\'s held frame even without the gate', async () => {
    vi.useFakeTimers()
    try {
      const microphone = await openMicrophone({ reduceNoise: true })
      let drained = false
      void microphone.drain().then(() => { drained = true })
      await vi.advanceTimersByTimeAsync(RNNOISE_DRAIN_MS - 1)
      expect(drained).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(drained).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the recording tail after a stop', () => {
  /** A clock that only moves when the tail sleeps, so no test waits in real time. */
  function clock() {
    const state = { now: 0 }
    return { state, now: () => state.now, sleep: async (ms: number) => { state.now += ms } }
  }

  it('keeps the base tail when the room is quiet at the stop', async () => {
    const { state, sleep, now } = clock()
    expect(await waitForRecordingTail(() => false, { sleep, now })).toBe(RECORDING_TAIL_MS)
    expect(state.now).toBe(200)
  })

  it('grows while the last word is still sounding, and ends when it stops', async () => {
    const { state, sleep, now } = clock()
    // Speech goes on until 330 ms after the stop.
    expect(await waitForRecordingTail(() => state.now < 330, { sleep, now })).toBe(350)
  })

  it('never grows past the longest tail, however long the speech goes on', async () => {
    const { sleep, now } = clock()
    expect(await waitForRecordingTail(() => true, { sleep, now })).toBe(MAX_RECORDING_TAIL_MS)
    expect(MAX_RECORDING_TAIL_MS).toBe(600)
  })

  it('keeps to the longest tail by the clock when timers fire late', async () => {
    const { state, now } = clock()
    // Every timer fires 30 ms late; counting the steps asked for would run to 830 ms.
    const sleep = async (ms: number) => { state.now += ms + 30 }
    const ran = await waitForRecordingTail(() => true, { sleep, now })
    expect(ran).toBeGreaterThanOrEqual(MAX_RECORDING_TAIL_MS)
    expect(ran).toBeLessThanOrEqual(MAX_RECORDING_TAIL_MS + 30)
  })

  it('ends at once on a cancel', async () => {
    const { state, sleep, now } = clock()
    expect(await waitForRecordingTail(() => true, { sleep, now, stopped: () => true })).toBe(0)
    let cancelled = false
    const tail = waitForRecordingTail(() => true, { now, sleep: async (ms) => { state.now += ms; cancelled = true }, stopped: () => cancelled })
    expect(await tail).toBe(RECORDING_TAIL_MS)
  })

  it('hears speech from the wave\'s levels, and drains the microphone after the tail', async () => {
    vi.useFakeTimers()
    try {
      const order: string[] = []
      let level = TAIL_SPEECH_LEVEL
      setTimeout(() => { level = 0.1 }, 260)
      const done = finishMicrophone({
        levels: () => { order.push('level'); return [0, level] },
        drain: async () => { order.push('drain') }
      })
      await vi.advanceTimersByTimeAsync(299)
      expect(order).not.toContain('drain')
      await vi.advanceTimersByTimeAsync(1)
      await done
      // Speech at 200 and 250 ms grew the tail twice; quiet at 300 ms ended it.
      expect(order).toEqual(['level', 'level', 'level', 'drain'])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the isolation worklet', () => {
  it('registers the processor the microphone asks for, and gates audio with it', async () => {
    type Processor = {
      process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean
      port: { postMessage: ReturnType<typeof vi.fn>; onmessage?: (event: { data: unknown }) => void }
    }
    let registered: { name: string; processor: new () => Processor } | undefined
    vi.stubGlobal('sampleRate', 48_000)
    vi.stubGlobal('AudioWorkletProcessor', class { readonly port: Processor['port'] = { postMessage: vi.fn() } })
    vi.stubGlobal('registerProcessor', (name: string, processor: NonNullable<typeof registered>['processor']) => { registered = { name, processor } })
    await import('../../src/renderer/speech/primarySpeakerWorklet')
    expect(registered?.name).toBe(PRIMARY_SPEAKER_PROCESSOR)

    const processor = new registered!.processor()
    const tone = new Float32Array(128).map((_, i) => Math.sin(i / 4) * 0.1)
    const output = new Float32Array(128)
    // Two input channels are mixed to one; the output is the input, delayed while nothing has been judged.
    let heard = 0
    for (let block = 0; block < 100; block++) {
      expect(processor.process([[tone, tone]], [[output]])).toBe(true)
      heard = Math.max(heard, ...output.map(Math.abs))
    }
    expect(heard).toBeCloseTo(0.1, 2)
    // A missing input keeps the audio thread running and comes out as silence once the delay has passed.
    for (let block = 0; block < 100; block++) processor.process([], [[output]])
    expect(Math.max(...output.map(Math.abs))).toBe(0)

    // A drain is answered once the 96 ms the gate holds (4608 samples at 48 kHz, 36 blocks) has come out.
    const drained = () => processor.port.postMessage.mock.calls.filter(([message]) => message?.type === 'drained').length
    processor.port.onmessage?.({ data: 'drain' })
    for (let block = 0; block < 35; block++) processor.process([], [[output]])
    expect(drained()).toBe(0)
    processor.process([], [[output]])
    expect(drained()).toBe(1)
  })
})
