import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openMicrophone, type Microphone } from '../../src/renderer/dictation/microphone'

// The microphone of a voice chat goes away under it: unplugged, its permission taken back, or the sound server restarted.
// The browser says so only with the track's `ended`; the audio graph and the stream voice chat reads stay as they are.
interface Track { enabled: boolean; readyState: 'live' | 'ended'; stop: () => void; lose: () => void; addEventListener: (type: string, listener: () => void) => void }
let tracks: Track[]
/** The tracks the audio graph reads from now. */
let read: Set<Track>
let answers: Array<Error | 'wait'>
let answer: () => void
let context: { state: string; onerror?: () => void; resume: ReturnType<typeof vi.fn> }
let microphone: Microphone
const onLost = vi.fn()

function newTrack(): Track {
  const listeners: Array<() => void> = []
  const track: Track = {
    enabled: true,
    readyState: 'live',
    stop: () => { track.readyState = 'ended' },
    lose: () => {
      track.readyState = 'ended'
      for (const listener of listeners) listener()
    },
    addEventListener: (type, listener) => { if (type === 'ended') listeners.push(listener) }
  }
  tracks.push(track)
  return track
}
const refused = (name: string): Error => Object.assign(new Error(name), { name })

beforeEach(async () => {
  vi.useFakeTimers()
  tracks = []
  read = new Set()
  answers = []
  onLost.mockReset()
  const node = () => ({ connect: (to: unknown) => to, disconnect: () => {}, port: { postMessage: () => {}, onmessage: null } })
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn(async () => {
    const next = answers.shift()
    if (next === 'wait') await new Promise<void>((resolve) => { answer = resolve })
    else if (next) throw next
    const track = newTrack()
    return { track, getTracks: () => [track], getAudioTracks: () => [track] }
  }) } })
  vi.stubGlobal('AudioWorkletNode', class { constructor() { return node() } })
  vi.stubGlobal('AudioContext', class {
    state = 'running'
    currentTime = 0
    sampleRate = 48_000
    audioWorklet = { addModule: async () => {} }
    resume = vi.fn(async () => { this.state = 'running' })
    close = async () => { this.state = 'closed' }
    constructor() { context = this }
    createAnalyser = () => ({ ...node(), frequencyBinCount: 4 })
    createMediaStreamDestination = () => ({ ...node(), stream: { getTracks: () => [] } })
    createMediaStreamSource = ({ track }: { track: Track }) => {
      read.add(track)
      return { ...node(), disconnect: () => { read.delete(track) } }
    }
  })
  microphone = await openMicrophone({ reduceNoise: false, isolateVoice: true, browserProcessing: true, onLost })
})
afterEach(() => {
  microphone.stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('is opened again, each time, into the stream that is already listened to', async () => {
  const { stream } = microphone
  for (let time = 1; time <= 3; time++) {
    tracks.at(-1)!.lose()
    await vi.advanceTimersByTimeAsync(0)
    expect(tracks).toHaveLength(time + 1)
    expect([...read]).toEqual([tracks.at(-1)])
  }
  expect(microphone.stream).toBe(stream)
  expect(onLost).not.toHaveBeenCalled()
})

it('waits for a device that takes a moment to come back', async () => {
  answers = [refused('NotFoundError'), refused('NotReadableError')]
  tracks[0]!.lose()
  await vi.advanceTimersByTimeAsync(5_000)
  expect([...read]).toEqual([tracks[1]])
  expect(onLost).not.toHaveBeenCalled()
})

it('stays muted when it was muted, before or while it is opened again', async () => {
  microphone.setEnabled(false)
  tracks[0]!.lose()
  await vi.advanceTimersByTimeAsync(0)
  expect(tracks[1]!.enabled).toBe(false)
  microphone.setEnabled(true)
  expect(tracks[1]!.enabled).toBe(true)

  answers = ['wait']
  tracks[1]!.lose()
  await vi.advanceTimersByTimeAsync(0)
  microphone.setEnabled(false)
  answer()
  await vi.advanceTimersByTimeAsync(0)
  expect(tracks[2]!.enabled).toBe(false)
})

it('is not asked for again once its permission was taken back, and says so', async () => {
  answers = [refused('NotAllowedError')]
  tracks[0]!.lose()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2)
  expect(onLost).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'NotAllowedError' }))
})

it('says so, once, when no device comes back', async () => {
  answers = Array.from({ length: 20 }, () => refused('NotFoundError'))
  tracks[0]!.lose()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(onLost).toHaveBeenCalledOnce()
})

it('never opens again after voice chat ended, also when it was on its way', async () => {
  answers = ['wait']
  tracks[0]!.lose()
  await vi.advanceTimersByTimeAsync(0)
  microphone.stop()
  answer()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(tracks.map(({ readyState }) => readyState)).toEqual(['ended', 'ended'])
  expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2)
  expect(onLost).not.toHaveBeenCalled()
})

it('goes on when only its audio graph lost its output', async () => {
  context.state = 'suspended'
  context.onerror?.()
  await vi.advanceTimersByTimeAsync(0)
  expect(context.state).toBe('running')
})
