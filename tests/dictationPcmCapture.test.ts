import { afterEach, describe, expect, it, vi } from 'vitest'
import { capturePcm } from '../src/renderer/dictation/pcmCapture'

const contexts: FakeContext[] = []
const signals: Array<{ offset: number; to?: unknown; started: boolean }> = []

class FakeContext {
  state = 'suspended'
  currentTime = 0
  destination = { speakers: true }
  audioWorklet = { addModule: async () => undefined }
  constructor(readonly options: Record<string, unknown>) {
    contexts.push(this)
  }
  createMediaStreamSource = () => ({ connect: (node: unknown) => node, disconnect: () => undefined })
  resume = async () => { this.state = 'running' }
  close = async () => undefined
}

class FakeWorkletNode {
  port = { postMessage: () => undefined, onmessage: null }
  connect = (node: unknown) => node
  disconnect = () => undefined
}

class FakeSignal {
  readonly signal: (typeof signals)[number]
  constructor(_context: unknown, { offset }: { offset: number }) {
    this.signal = { offset, started: false }
    signals.push(this.signal)
  }
  connect(node: unknown) { this.signal.to = node }
  start() { this.signal.started = true }
}

async function captureOn(platform: string) {
  vi.stubGlobal('window', { mousse: { platform } })
  vi.stubGlobal('AudioContext', FakeContext)
  vi.stubGlobal('AudioWorkletNode', FakeWorkletNode)
  vi.stubGlobal('ConstantSourceNode', FakeSignal)
  const capture = await capturePcm({} as MediaStream, 16_000, () => undefined)
  capture.close()
  return contexts.at(-1)!
}

afterEach(() => {
  contexts.length = 0
  signals.length = 0
  vi.unstubAllGlobals()
})

describe('what drives a capture', () => {
  it.each(['win32', 'linux'])('needs no speakers on %s', async (platform) => {
    const context = await captureOn(platform)
    expect(context.options).toEqual({ sampleRate: 16_000, sinkId: { type: 'none' } })
    expect(signals).toEqual([])
  })

  // Without speakers, or after 30 s of silence on them, half of the sound was lost on Macs.
  it('stays on the speakers on a Mac, with a signal that nobody can hear but that is not silence', async () => {
    const context = await captureOn('darwin')
    expect(context.options).toEqual({ sampleRate: 16_000 })
    expect(signals).toEqual([{ offset: 1e-9, to: context.destination, started: true }])
    expect(Math.fround(signals[0]!.offset)).not.toBe(0)
  })
})
