import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { IpcMain, Session, Streams, WebContents, WebFrameMain } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { registerMeetingIpc } from '../../src/main/ipc/meetingIpc'
import { registerMicrophoneIpc } from '../../src/main/ipc/microphoneIpc'
import { MeetingStore } from '../../src/mms/meetings/MeetingStore'
import { MEETING_CHUNK_SECONDS } from '../../src/mms/meetings/types'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import { validateRequest } from '../../src/mms/protocol/validators'
import type { MousseAPI } from '../../src/preload'
import { PROVIDER_STT_MAX_BYTES } from '../../src/shared/dictation'
import { startMeetingRecorder, type MeetingRecorderSnapshot } from '../../src/renderer/meeting/meetingRecorder'
import { systemAudioAvailability } from '../../src/renderer/meeting/systemAudio'
import { ownedTemp } from '../support/tmp'

const electron = vi.hoisted(() => ({
  invoke: vi.fn(),
  expose: vi.fn()
}))
const speech = vi.hoisted(() => ({
  transcribe: vi.fn<(modelId: string, samples: Float32Array) => Promise<string>>(),
  provider: vi.fn<(provider: string, model: string, audio: Blob) => Promise<string>>(),
  capture: vi.fn(),
  open: vi.fn(),
  stop: vi.fn(),
  dispose: vi.fn()
}))

vi.mock('electron', () => ({
  ipcRenderer: { invoke: electron.invoke, on: vi.fn() },
  contextBridge: { exposeInMainWorld: electron.expose },
  webFrame: {},
  webUtils: {}
}))
vi.mock('../../src/renderer/dictation/microphone', () => ({ openMicrophone: speech.open }))
vi.mock('../../src/renderer/dictation/pcmCapture', () => ({ capturePcm: speech.capture }))
vi.mock('../../src/renderer/dictation/localEngine', () => ({
  createLocalEngine: () => ({
    disposeLocalEngine: speech.dispose,
    warmLocalEngine: vi.fn(),
    holdForRecording: vi.fn(),
    transcribeLocalSamples: speech.transcribe
  })
}))
vi.mock('../../src/renderer/dictation/providerEngine', () => ({ transcribeWithProvider: speech.provider }))

const profileId = 'meetings-profile'
const choice = { source: 'local', modelId: 'parakeet-unified-en-0.6b' } as const
const rate = 16_000
const fixture = readFileSync(new URL('../voiceTurnDetector/speech.s16le', import.meta.url))
const clip = new Float32Array(fixture.length / 2 + 3200)
for (let i = 0; i < fixture.length / 2; i++) clip[i] = fixture.readInt16LE(i * 2) / 32768
const bytes = (samples: Float32Array): Buffer => Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)
const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

let temp: ReturnType<typeof ownedTemp>
let home: string
let store: MeetingStore
let lifetime: AbortController
let pill: WebContents
let api: MousseAPI
let receive: ((samples: Float32Array) => void) | undefined
let receiveComputer: ((samples: Float32Array) => void) | undefined
let pendingCapture: Float32Array | undefined
let displayRequest: (frame: WebFrameMain | null, audio?: boolean, video?: boolean) => Streams | null
let isPillPage: boolean
let computerTrack: EventTarget & { kind: string; readyState: string; stop: ReturnType<typeof vi.fn> }
let mediaDevices: { enumerateDevices: ReturnType<typeof vi.fn>; getDisplayMedia: ReturnType<typeof vi.fn> }

const testSender = (): WebContents =>
  Object.assign(new EventEmitter(), { isDestroyed: () => false, mainFrame: {} }) as unknown as WebContents

async function daemon<T>(method: string, params?: unknown): Promise<T> {
  const request = validateRequest({ kind: 'req', id: 'request', method, params })
  if (!request.ok) throw new Error(request.message)
  const mms = { meetings: store, profileId, settings: { get: () => ({ pill: { enabled: true } }) } } as HandlerContext['mms']
  return await dispatchMethod({
    mms, ownerToken: 'owner', globalSequence: () => 0,
    connection: { id: 'pill', clientType: 'gui', capabilities: new Set(), lifetime: lifetime.signal }
  }, request.req.method, request.req.params) as T
}

beforeEach(async () => {
  vi.clearAllMocks()
  temp = ownedTemp('mousse-meeting-recorder-')
  home = temp.path
  store = new MeetingStore(home)
  // Run the real seal and note-linking code. meetingNotes.test.ts exercises the bot callback.
  const finishWithNotes = store.finishWithNotes.bind(store)
  vi.spyOn(store, 'finishWithNotes').mockImplementation(id => finishWithNotes(id, async () => 'notes-thread'))
  lifetime = new AbortController()
  pill = testSender()
  receive = undefined
  receiveComputer = undefined
  isPillPage = true
  pendingCapture = undefined

  const handlers = new Map<string, Parameters<IpcMain['handle']>[1]>()
  const register: IpcMain['handle'] = (channel, handler) => { handlers.set(channel, handler) }
  const setDisplayMediaRequestHandler: Session['setDisplayMediaRequestHandler'] = handler => {
    displayRequest = (frame, audioRequested = true, videoRequested = false) => {
      const callback = vi.fn<(streams: Streams | null) => void>()
      handler!({ frame, audioRequested, videoRequested, securityOrigin: 'file://', userGesture: true }, callback)
      expect(callback).toHaveBeenCalledOnce()
      return callback.mock.calls[0][0]
    }
  }
  const { owns } = registerMicrophoneIpc(register)
  registerMeetingIpc(register, { request: daemon, runWithSender: (_sender, callback) => callback() },
    (sender, token) => sender === pill && owns(sender, 'meeting', token), {
      session: { setDisplayMediaRequestHandler },
      isPillFrame: frame => frame === pill.mainFrame && isPillPage,
      platform: 'win32'
    })
  electron.invoke.mockImplementation(async (channel, ...args) => {
    return handlers.get(channel)!({ sender: pill, senderFrame: pill.mainFrame } as Electron.IpcMainInvokeEvent, ...args)
  })
  vi.resetModules()
  await import('../../src/preload/index')
  api = electron.expose.mock.calls.find(([name]) => name === 'mousse')![1] as MousseAPI
  vi.stubGlobal('window', Object.assign(new EventTarget(), { mousse: api }))
  computerTrack = Object.assign(new EventTarget(), { kind: 'audio', readyState: 'live', stop: vi.fn() })
  const computerStream = { getTracks: () => [computerTrack] }
  mediaDevices = {
    enumerateDevices: vi.fn().mockResolvedValue([{ kind: 'audiooutput' }]),
    getDisplayMedia: vi.fn(async (options: DisplayMediaStreamOptions) => {
      if (!displayRequest(pill.mainFrame, Boolean(options.audio), Boolean(options.video))) throw new Error('Denied')
      return computerStream
    })
  }
  vi.stubGlobal('navigator', { mediaDevices })
  speech.open.mockResolvedValue({ stream: {}, stop: speech.stop })
  speech.capture.mockImplementation(async (stream, sampleRate, callback) => {
    expect(sampleRate).toBe(rate)
    if (stream === computerStream) {
      receiveComputer = callback
      return { flush: async () => {}, close: () => { receiveComputer = undefined } }
    }
    receive = callback
    return {
      flush: async () => {
        if (pendingCapture) callback(pendingCapture)
        pendingCapture = undefined
      },
      close: () => { receive = undefined; pendingCapture = undefined }
    }
  })
  speech.transcribe.mockResolvedValue('spoken words')
  speech.provider.mockResolvedValue('spoken words')
})

afterEach(async () => {
  vi.useRealTimers()
  lifetime.abort()
  vi.unstubAllGlobals()
  await temp.close()
})

it.each([
  { selection: 'computer audio only', sources: ['computerAudio'] },
  { selection: 'both sources', sources: ['microphone', 'computerAudio'] }
] as const)('refuses Start if output disappears after confirming $selection', async ({ sources }) => {
  expect(await systemAudioAvailability()).toMatchObject({ available: true })
  mediaDevices.enumerateDevices.mockResolvedValue([{ kind: 'audioinput' }])
  const availability = await systemAudioAvailability()
  expect(availability).toMatchObject({ available: false, reason: expect.stringContaining('output') })
  const error = await startMeetingRecorder({ profileId, selection: choice, sources }).then(async recorder => {
    await recorder.cancel()
    return undefined
  }, error => error)
  expect(error).toMatchObject({ message: availability.reason })
  expect(speech.open).not.toHaveBeenCalled()
  expect(mediaDevices.getDisplayMedia).not.toHaveBeenCalled()
  expect(await api.meetings.list(profileId)).toEqual([])
})

it('grants audio once to the active pill frame and revokes the grant when it navigates', async () => {
  const claim = await api.speech.claimMicrophone('meeting')
  if (!('token' in claim)) throw new Error('Could not claim the microphone')
  expect(displayRequest(pill.mainFrame)).toBeNull()
  const record = await api.meetings.start(profileId, claim.token, ['computerAudio'])
  expect(displayRequest(testSender().mainFrame)).toBeNull()
  expect(displayRequest(null)).toBeNull()
  expect(displayRequest(pill.mainFrame, true, true)).toBeNull()
  expect(displayRequest(pill.mainFrame, false, true)).toBeNull()
  isPillPage = false
  expect(displayRequest(pill.mainFrame)).toBeNull()
  isPillPage = true
  expect(displayRequest(pill.mainFrame)).toEqual({ audio: 'loopback' })
  expect(displayRequest(pill.mainFrame)).toBeNull()
  await api.meetings.resume(profileId, record.id)
  expect(displayRequest(pill.mainFrame)).toBeNull()
  await api.meetings.pause(profileId, record.id)
  await api.meetings.resume(profileId, record.id)
  pill.emit('did-navigate')
  expect(displayRequest(pill.mainFrame)).toBeNull()
})

it('reads both tracks in chronological order even when the later piece is ready first', async () => {
  vi.useFakeTimers({ toFake: ['performance'] })
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  speech.transcribe.mockImplementation(async (_model, samples) => {
    const text = String(Math.round((samples.find(sample => sample > 0) ?? 0) * 10))
    await held
    return text
  })
  const recorder = await startMeetingRecorder({ profileId, selection: choice, sources: ['microphone', 'computer'] })
  const { id } = recorder.snapshot.record
  const feed = (target: typeof receive, value: number, seconds: number): void => {
    target!(new Float32Array(seconds * rate).fill(value))
    target!(new Float32Array(rate / 2))
  }
  feed(receive, 0.1, 4)
  feed(receiveComputer, 0.2, 5)
  feed(receiveComputer, 0.4, 4)
  feed(receive, 0.3, 4)
  await tick()
  expect(speech.transcribe).toHaveBeenCalledOnce()
  expect(readdirSync(join(home, 'meeting-audio', id))).toHaveLength(3)
  release()
  await recorder.stop()
  const { segments } = await api.meetings.get(profileId, id)
  expect(segments.map(({ source, text }) => [source, text])).toEqual([
    ['You', '1'], ['Others', '2'], ['You', '3'], ['Others', '4']
  ])
  expect(segments[2].start).toBeLessThan(segments[3].start)
  expect(computerTrack.stop).toHaveBeenCalledOnce()
  expect(existsSync(join(home, 'meeting-audio', id))).toBe(false)
})

it('closes loopback at Pause, reopens it at Resume, and closes it at Cancel', async () => {
  const recorder = await startMeetingRecorder({ profileId, selection: choice, sources: ['computerAudio'] })
  expect(recorder.snapshot.record.sources).toEqual(['computerAudio'])
  expect(speech.open).not.toHaveBeenCalled()
  await recorder.pause()
  expect(computerTrack.stop).toHaveBeenCalledOnce()
  expect(receiveComputer).toBeUndefined()
  expect(displayRequest(pill.mainFrame)).toBeNull()
  await recorder.resume()
  expect(mediaDevices.getDisplayMedia).toHaveBeenCalledTimes(2)
  await recorder.cancel()
  expect(computerTrack.stop).toHaveBeenCalledTimes(2)
  expect(receiveComputer).toBeUndefined()
  expect(displayRequest(pill.mainFrame)).toBeNull()
})

it.each(['device', 'worklet'] as const)('timestamps the microphone after earlier computer audio when its %s is delayed', async delay => {
  vi.useFakeTimers({ toFake: ['performance'] })
  let releaseMic!: () => void
  const held = new Promise<void>(resolve => { releaseMic = resolve })
  const microphone = { stream: {}, stop: speech.stop }
  speech.open.mockImplementationOnce(async () => {
    if (delay === 'device') await held
    return microphone
  })
  const capture = speech.capture.getMockImplementation()!
  speech.capture.mockImplementation(async (...args) => {
    if (delay === 'worklet' && args[0] === microphone.stream) await held
    return capture(...args)
  })
  const starting = startMeetingRecorder({ profileId, selection: choice, sources: ['microphone', 'computerAudio'] })
  await tick()
  if (delay === 'worklet') expect(speech.capture).toHaveBeenCalledWith(microphone.stream, rate, expect.any(Function))
  for (let i = 0; i < 2; i++) {
    receiveComputer!(new Float32Array(4 * rate).fill(0.25))
    receiveComputer!(new Float32Array(rate / 2))
    vi.advanceTimersByTime(4500)
  }
  releaseMic()
  const recorder = await starting
  receive!(clip)
  const { id } = await recorder.stop()
  const { segments } = await api.meetings.get(profileId, id)
  expect(segments.map(s => s.source)).toEqual(['Others', 'Others', 'You'])
  expect(segments[2].start).toBe(9000)
})

it.each(['fails preflight', 'fails before the display handler', 'fails after the display handler'] as const)(
  'resumes with the microphone when computer audio %s', async failure => {
    const onChange = vi.fn<(snapshot: MeetingRecorderSnapshot) => void>()
    const recorder = await startMeetingRecorder({ profileId, selection: choice, sources: ['microphone', 'computerAudio'], onChange })
    receiveComputer!(clip)
    await recorder.pause()
    if (failure === 'fails preflight') mediaDevices.enumerateDevices.mockResolvedValue([])
    else if (failure === 'fails before the display handler') {
      mediaDevices.getDisplayMedia.mockRejectedValueOnce(new Error('Output disconnected'))
    } else mediaDevices.getDisplayMedia.mockImplementationOnce(async () => {
      expect(displayRequest(pill.mainFrame)).toEqual({ audio: 'loopback' })
      throw new Error('Output disconnected')
    })
    await recorder.resume()
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      record: expect.objectContaining({ state: 'recording' }),
      computerAudioUnavailableReason: expect.stringMatching(/computer audio stopped/i),
      error: undefined
    }))
    expect(mediaDevices.getDisplayMedia).toHaveBeenCalledTimes(failure === 'fails preflight' ? 1 : 2)
    expect(displayRequest(pill.mainFrame)).toBeNull()
    expect(receiveComputer).toBeUndefined()
    receive!(clip)
    const { id } = await recorder.stop()
    expect((await api.meetings.get(profileId, id)).segments.map(s => s.source)).toEqual(['Others', 'You'])
  }
)

it('closes both tracks and interrupts the record when the pill page closes', async () => {
  const recorder = await startMeetingRecorder({ profileId, selection: choice, sources: ['microphone', 'computerAudio'] })
  const { id } = recorder.snapshot.record
  window.dispatchEvent(new Event('pagehide'))
  expect(computerTrack.stop).toHaveBeenCalledOnce()
  expect(speech.stop).toHaveBeenCalledOnce()
  expect(receiveComputer).toBeUndefined()
  await recorder.cancel()
  expect((await api.meetings.get(profileId, id)).state).toBe('interrupted')
})

it('stops both captures and explains when the output track ends', async () => {
  const recorder = await startMeetingRecorder({ profileId, selection: choice, sources: ['microphone', 'computerAudio'] })
  computerTrack.dispatchEvent(new Event('ended'))
  expect(speech.stop).toHaveBeenCalledOnce()
  expect(computerTrack.stop).toHaveBeenCalledOnce()
  await recorder.cancel()
  expect(recorder.snapshot).toMatchObject({
    record: { state: 'interrupted' },
    error: expect.stringContaining('computer audio stream ended')
  })
})

it('releases the microphone before a stalled transcription times out and keeps the saved text finishable', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  speech.transcribe.mockResolvedValueOnce('saved words').mockImplementation(() => new Promise(() => {}))
  const recorder = await startMeetingRecorder({ profileId, selection: choice })
  const { id } = recorder.snapshot.record
  for (let piece = 0; piece < 3; piece++) {
    receive!(new Float32Array(4 * rate).fill(0.25))
    receive!(new Float32Array(rate / 2))
    await tick()
  }
  const disk = join(home, 'meeting-audio', id)
  expect(existsSync(disk)).toBe(true)
  const stopped = recorder.stop().catch(error => error)
  await tick()
  expect(receive).toBeUndefined()
  expect(await api.speech.claimMicrophone('voice chat')).toHaveProperty('token')
  await vi.advanceTimersByTimeAsync(60_000)
  expect(await stopped).toMatchObject({ message: 'Meeting transcription timed out.' })
  expect(recorder.snapshot.record.state).toBe('interrupted')
  expect(speech.dispose).toHaveBeenCalledOnce()
  expect(existsSync(disk)).toBe(false)
  expect((await api.meetings.get(profileId, id)).segments.map(s => s.text)).toEqual(['saved words'])
  await expect(api.meetings.finish(profileId, id)).resolves.toMatchObject({ state: 'done' })
})

it('drains ten minutes of audio in order while keeping only one piece in transcription', async () => {
  let allowTranscription!: () => void
  const held = new Promise<void>(resolve => { allowTranscription = resolve })
  const sentPcm = createHash('sha256')
  const receivedPcm = createHash('sha256')
  let transcripts = 0
  speech.transcribe.mockImplementation(async (_id, samples) => {
    speech.transcribe.mockClear()
    receivedPcm.update(bytes(samples))
    const number = ++transcripts
    await held
    return `Piece ${number}`
  })
  const changes: MeetingRecorderSnapshot[] = []
  const recorder = await startMeetingRecorder({ profileId, selection: choice, onChange: s => changes.push(s) })
  const { id } = recorder.snapshot.record
  const disk = join(home, 'meeting-audio', id)
  const sent = new Float32Array(1024)
  for (let offset = 0; offset < 600 * rate; offset += sent.length) {
    for (let i = 0; i < sent.length; i++) sent[i] = clip[(offset + i) % clip.length]
    sentPcm.update(bytes(sent))
    if (offset + sent.length === 600 * rate) {
      // A worklet can have part of a batch left when Stop is pressed.
      pendingCapture = sent.slice(-128)
      receive!(sent.subarray(0, sent.length - 128))
    } else {
      receive!(sent)
    }
    await tick()
    expect(electron.invoke.mock.calls.some(([name]) => name === 'meetings:readAudio')).toBe(false)
    electron.invoke.mockClear()
  }
  expect(transcripts).toBe(1)
  const spooled = readdirSync(disk).length
  expect(spooled).toBeGreaterThan(20)
  expect((await api.meetings.get(profileId, id)).segments).toEqual([])
  const stopped = recorder.stop()
  expect(recorder.stop()).toBe(stopped)
  await tick()
  expect(receive).toBeUndefined()
  expect((await api.meetings.get(profileId, id)).state).toBe('transcribing')
  expect(recorder.snapshot.progress).toMatchObject({ completed: 0, total: expect.any(Number) })
  expect(recorder.snapshot.progress.total).toBeGreaterThanOrEqual(spooled + 1)
  allowTranscription()
  await expect(stopped).resolves.toMatchObject({ state: 'done', notesThreadId: 'notes-thread' })

  const { segments } = await api.meetings.get(profileId, id)
  expect(receivedPcm.digest('hex')).toBe(sentPcm.digest('hex'))
  expect(segments).toHaveLength(transcripts)
  expect(segments.at(-1)!.end - segments[0].start).toBeCloseTo(600_000)
  for (const [i, segment] of segments.entries()) {
    expect(segment).toMatchObject({ source: 'You', text: `Piece ${i + 1}` })
    if (i > 0) expect(segment.start).toBe(segments[i - 1].end)
    expect(Math.round(segment.end - segment.start)).toBeLessThanOrEqual(MEETING_CHUNK_SECONDS * 1000)
  }
  expect(changes.filter(s => s.record.state === 'transcribing').map(s => s.progress.completed))
    .toEqual(Array.from({ length: transcripts + 1 }, (_, i) => i))
  expect(existsSync(disk)).toBe(false)
  expect(speech.stop).toHaveBeenCalledOnce()
  expect(speech.dispose).toHaveBeenCalledOnce()
})

it('discards captured PCM and aborts recognition when the recorder is cancelled', async () => {
  speech.transcribe.mockImplementation(() => new Promise(() => {}))
  const recorder = await startMeetingRecorder({ profileId, selection: choice })
  receive!(new Float32Array(4 * rate).fill(0.25))
  receive!(new Float32Array(rate / 2))
  const first = speech.transcribe.mock.calls[0][1]
  expect(first.some(value => value !== 0)).toBe(true)
  await recorder.cancel()
  expect(first.every(value => value === 0)).toBe(true)
  expect(receive).toBeUndefined()
  expect(recorder.snapshot.record.state).toBe('interrupted')
  expect(await api.speech.claimMicrophone('dictation')).toHaveProperty('token')
})

it('closes capture on pause, resumes on a new device stream, and reports a held microphone', async () => {
  const claim = await api.speech.claimMicrophone('dictation')
  expect(claim).toHaveProperty('token')
  await expect(startMeetingRecorder({ profileId, selection: choice })).rejects.toMatchObject({ holder: 'dictation' })
  expect(speech.open).not.toHaveBeenCalled()
  await api.speech.releaseMicrophone('token' in claim ? claim.token : 0)
  const recorder = await startMeetingRecorder({ profileId, selection: choice })
  expect(await api.speech.claimMicrophone('voice chat')).toEqual({ holder: 'meeting' })
  receive!(clip)
  await recorder.pause()
  const id = recorder.snapshot.record.id
  expect(await api.meetings.get(profileId, id)).toMatchObject({
    state: 'paused',
    segments: [{ source: 'You', text: 'spoken words' }]
  })
  expect(receive).toBeUndefined()
  expect(speech.stop).toHaveBeenCalledOnce()
  await recorder.resume()
  expect((await api.meetings.get(profileId, id)).state).toBe('recording')
  receive!(clip)
  await recorder.stop()
  const { segments } = await api.meetings.get(profileId, id)
  expect(segments).toHaveLength(2)
  expect(segments[1].start).toBeGreaterThanOrEqual(segments[0].end)
  expect(speech.open).toHaveBeenCalledTimes(2)
  expect(await api.speech.claimMicrophone('dictation')).toHaveProperty('token')
})

it('holds the microphone through a cancelled resume until the pending stream closes', async () => {
  const recorder = await startMeetingRecorder({ profileId, selection: choice })
  await recorder.pause()
  const entered = Promise.withResolvers<void>()
  const opened = Promise.withResolvers<{ stream: object; stop: () => void }>()
  const stopResumedStream = vi.fn()
  speech.open.mockImplementationOnce(() => {
    entered.resolve()
    return opened.promise
  })

  const resumed = recorder.resume().catch(error => error)
  await entered.promise
  const cancelled = recorder.cancel()
  try {
    await tick()
    expect(await api.speech.claimMicrophone('dictation')).toEqual({ holder: 'meeting' })
    expect(stopResumedStream).not.toHaveBeenCalled()
  } finally {
    opened.resolve({ stream: {}, stop: stopResumedStream })
    await cancelled
  }
  expect(await resumed).toBeInstanceOf(Error)
  expect(stopResumedStream).toHaveBeenCalledOnce()
  expect(await api.speech.claimMicrophone('dictation')).toHaveProperty('token')
})

it('limits provider uploads to one short WAV at a time', async () => {
  const selection = { source: 'provider', providerId: 'provider', modelId: 'whisper-1' } as const
  const recorder = await startMeetingRecorder({ profileId, selection })
  const loud = new Float32Array(1024).fill(0.25)
  for (let i = 0; i < 70 * rate; i += loud.length) {
    receive!(loud)
    await tick()
  }
  await recorder.stop()
  expect(speech.provider.mock.calls.length).toBeGreaterThan(1)
  for (const [, , audio] of speech.provider.mock.calls) {
    expect(audio.type).toBe('audio/wav')
    expect(audio.size).toBeLessThanOrEqual(PROVIDER_STT_MAX_BYTES)
  }
  expect(speech.transcribe).not.toHaveBeenCalled()
})

it.each(['stop', 'pause'] as const)('transcribes the short tail after a forced cut on %s', async action => {
  const recorder = await startMeetingRecorder({ profileId, selection: choice })
  receive!(new Float32Array(MEETING_CHUNK_SECONDS * rate).fill(0.25))
  await recorder[action]()
  await tick()
  const { segments } = await api.meetings.get(profileId, recorder.snapshot.record.id)
  expect(segments).toHaveLength(2)
  expect(segments[1].start).toBe(segments[0].end)
  expect(segments[1].end - segments[1].start).toBeLessThan(100)
  expect(segments[1].end - segments[0].start).toBeCloseTo(MEETING_CHUNK_SECONDS * 1000)
  expect(speech.transcribe.mock.calls[1][1]).toHaveLength(rate / 10)
  if (action === 'pause') await recorder.cancel()
})

it('discards waiting audio on renderer crash and interrupts the record', async () => {
  const claim = await api.speech.claimMicrophone('meeting')
  if (!('token' in claim)) throw new Error('Expected the microphone')
  const record = await api.meetings.start(profileId, claim.token, ['microphone'])
  await api.meetings.appendAudio(profileId, record.id, 0, { start: 0, end: 1000, source: 'You', samples: clip })
  const disk = join(home, 'meeting-audio', record.id)
  expect(existsSync(disk)).toBe(true)
  pill.emit('render-process-gone')
  await tick()
  expect(existsSync(disk)).toBe(false)
  expect(await api.meetings.get(profileId, record.id)).toMatchObject({ state: 'interrupted' })
})

it('allows a new recording after interruption reports a backlog deletion error', async () => {
  const claim = await api.speech.claimMicrophone('meeting')
  if (!('token' in claim)) throw new Error('Expected the microphone')
  const { id } = await api.meetings.start(profileId, claim.token, ['microphone'])
  vi.spyOn(store.backlog, 'discard').mockImplementationOnce(() => { throw new Error('Backlog is busy') })
  await expect(api.meetings.interrupt(profileId, id)).rejects.toThrow('Backlog is busy')
  await expect(api.meetings.start(profileId, claim.token, ['microphone'])).resolves.toMatchObject({ state: 'recording' })
})

it('interrupts a recording when the daemon loses its owning connection', async () => {
  const claim = await api.speech.claimMicrophone('meeting')
  if (!('token' in claim)) throw new Error('Expected the microphone')
  const { id } = await api.meetings.start(profileId, claim.token, ['microphone'])
  const chunk = { start: 0, end: 1000, source: 'You', samples: clip } as const
  await api.meetings.appendAudio(profileId, id, 0, chunk)
  expect(await api.meetings.readAudio(profileId, id, 0)).toEqual(chunk)
  await api.meetings.transcribe(profileId, id)
  await expect(api.meetings.finish(profileId, id)).rejects.toMatchObject({ code: 'invalid_state' })
  lifetime.abort()
  expect(existsSync(join(home, 'meeting-audio', id))).toBe(false)
  expect(store.get(id).state).toBe('interrupted')
  await expect(api.meetings.readAudio(profileId, id, 0)).rejects.toMatchObject({ code: 'invalid_state' })
})

it('reports storage stalls and stops accepting audio when the write buffer fills', async () => {
  let allowWrite!: () => void
  const writeHeld = new Promise<void>(resolve => { allowWrite = resolve })
  const original = electron.invoke.getMockImplementation()!
  let writes = 0
  electron.invoke.mockImplementation(async (method, ...args) => {
    if (method === 'meetings:appendAudio') {
      writes++
      await writeHeld
    }
    return original(method, ...args)
  })
  let allowTranscription!: () => void
  const transcriptionHeld = new Promise<void>(resolve => { allowTranscription = resolve })
  speech.transcribe.mockImplementation(async () => {
    await transcriptionHeld
    return 'the transcript'
  })
  const recorder = await startMeetingRecorder({ profileId, selection: choice })
  try {
    const loud = new Float32Array(rate).fill(0.25)
    for (let second = 0; receive && second < 140; second++) {
      receive(loud)
      await tick()
    }
    expect(writes).toBe(1)
    expect(recorder.snapshot).toMatchObject({
      record: { state: 'interrupted' },
      error: 'Meeting audio could not be saved fast enough.'
    })
    await expect(recorder.stop()).rejects.toThrow('Meeting audio could not be saved fast enough.')
    expect(receive).toBeUndefined()
  } finally {
    allowTranscription()
    allowWrite()
    await tick()
  }
  expect(existsSync(join(home, 'meeting-audio', recorder.snapshot.record.id))).toBe(false)
})

it('wipes backlog on startup and retains previously saved transcript text', async () => {
  const claim = await api.speech.claimMicrophone('meeting')
  if (!('token' in claim)) throw new Error('Expected the microphone')
  const { id } = await api.meetings.start(profileId, claim.token, ['microphone'])
  const saved = { start: 0, end: 1000, source: 'You', text: 'Text already saved' } as const
  await api.meetings.append(profileId, id, saved)
  await api.meetings.appendAudio(profileId, id, 0, { start: 1000, end: 2000, source: 'You', samples: clip })
  const disk = join(home, 'meeting-audio', id)
  expect(existsSync(disk)).toBe(true)
  const restarted = new MeetingStore(home)
  restarted.recover()
  expect(restarted.get(id)).toMatchObject({ state: 'interrupted', segments: [saved] })
  expect(existsSync(disk)).toBe(false)
})
