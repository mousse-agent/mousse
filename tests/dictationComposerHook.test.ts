// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({
  microphone: { stream: { id: 'mic' }, levels: {}, stop: vi.fn(), drain: vi.fn(async () => {}), setEnabled: vi.fn() },
  openMicrophone: vi.fn(),
  startLiveTranscription: vi.fn(),
  transcribeRecording: vi.fn(),
  /** This computer's clean-up of a finished live transcript; it passes text through as is. */
  postProcessDictation: vi.fn((text: string) => text),
  claimMicrophone: vi.fn(),
  releaseMicrophone: vi.fn(),
  warmLocalEngine: vi.fn(),
  finishMicrophone: vi.fn()
}))
// The tail after a stop is covered in `speech/microphoneIsolation.test.ts`; here a stop waits for the drain alone.
vi.mock('../src/renderer/dictation/microphone', () => ({ openMicrophone: mocks.openMicrophone, finishMicrophone: mocks.finishMicrophone }))
vi.mock('../src/renderer/dictation/liveTranscription', () => ({ startLiveTranscription: mocks.startLiveTranscription }))
vi.mock('../src/renderer/dictation/transcribe', () => ({
  transcribeRecording: mocks.transcribeRecording,
  postProcessDictation: mocks.postProcessDictation
}))
vi.mock('../src/renderer/dictation/localEngine', () => ({ warmLocalEngine: mocks.warmLocalEngine, disposeLocalEngine: vi.fn() }))
vi.mock('../src/renderer/speech/speechPreferences', () => ({ currentSpeechPreferences: () => ({ reduceNoise: true, isolateVoice: true, dictationReduceNoise: false, dictationIsolateVoice: true }) }))
vi.mock('../src/renderer/stores/appStore', () => ({ useAppStore: { getState: () => ({ profileId: 'profile' }) } }))

const { useDictation } = await import('../src/renderer/dictation/useDictation')
const { RECOMMENDED_STT_MODEL_ID } = await import('../src/shared/dictation')
const { useDictationStore } = await import('../src/renderer/dictation/dictationStore')

/** Stands in for the browser recorder used by provider models. */
class FakeRecorder {
  static all: FakeRecorder[] = []
  state = 'inactive'
  mimeType = 'audio/webm'
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  constructor(readonly stream: unknown) {
    FakeRecorder.all.push(this)
  }
  start(): void {
    this.state = 'recording'
  }
  stop(): void {
    this.state = 'inactive'
    this.ondataavailable?.({ data: new Blob([new Uint8Array([1])]) })
    this.onstop?.()
  }
}

type Dictation = ReturnType<typeof useDictation>
let dictation: Dictation
const transcripts: string[] = []
function Probe(): null {
  dictation = useDictation({ disabled: false, onTranscript: (text) => transcripts.push(text) })
  return null
}

let host: HTMLDivElement
let root: Root

beforeEach(async () => {
  FakeRecorder.all = []
  transcripts.length = 0
  mocks.microphone.stop.mockReset()
  mocks.openMicrophone.mockReset()
  mocks.microphone.drain.mockReset()
  mocks.microphone.drain.mockResolvedValue(undefined)
  mocks.openMicrophone.mockResolvedValue(mocks.microphone)
  mocks.finishMicrophone.mockReset().mockImplementation((microphone: { drain: () => Promise<void> }) => microphone.drain())
  mocks.startLiveTranscription.mockReset()
  mocks.transcribeRecording.mockReset()
  vi.stubGlobal('MediaRecorder', FakeRecorder)
  mocks.claimMicrophone.mockReset().mockResolvedValue({ token: 1 })
  mocks.releaseMicrophone.mockReset().mockResolvedValue(undefined)
  vi.stubGlobal('mousse', { speech: { claimMicrophone: mocks.claimMicrophone, releaseMicrophone: mocks.releaseMicrophone } })
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn() }, configurable: true })
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  host = document.createElement('div')
  root = createRoot(host)
  await act(async () => root.render(createElement(Probe)))
})

afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const select = (selection: Parameters<ReturnType<typeof useDictationStore.getState>['setSelection']>[0]) =>
  useDictationStore.setState({ selection, selectionProfileId: 'profile' })

describe('the composer microphone', () => {
  /** A local recording stopped and held in its tail: the tail ends only when the test says. */
  async function stopIntoTail() {
    select({ source: 'local', modelId: 'parakeet-tdt-110m', label: 'Parakeet' })
    const live = { finish: vi.fn(), cancel: vi.fn() }
    mocks.startLiveTranscription.mockResolvedValue(live)
    const tail = Promise.withResolvers<void>()
    let stopped: () => boolean = () => false
    mocks.finishMicrophone.mockImplementation((_microphone: unknown, isStopped: () => boolean) => {
      stopped = isStopped
      return tail.promise
    })
    await act(async () => dictation.start())
    await act(async () => dictation.stop())
    expect(mocks.finishMicrophone).toHaveBeenCalledTimes(1)
    return { live, tail, stopped: () => stopped() }
  }

  it('Cancel during the tail after a stop drops the recording and releases the microphone at once', async () => {
    const { live, tail, stopped } = await stopIntoTail()
    expect(stopped()).toBe(false)
    await act(async () => dictation.cancel())
    expect(stopped()).toBe(true)
    expect(live.cancel).toHaveBeenCalledTimes(1)
    expect(mocks.microphone.stop).toHaveBeenCalled()
    expect(dictation.transcribing).toBe(false)
    await act(async () => tail.resolve())
    expect(live.finish).not.toHaveBeenCalled()
    expect(transcripts).toEqual([])
    expect(dictation.notice).toBeNull()
  })

  it('drops a recording in its tail when the composer goes away', async () => {
    const { live, tail, stopped } = await stopIntoTail()
    await act(async () => root.unmount())
    expect(stopped()).toBe(true)
    expect(live.cancel).toHaveBeenCalledTimes(1)
    expect(mocks.microphone.stop).toHaveBeenCalled()
    await act(async () => tail.resolve())
    expect(live.finish).not.toHaveBeenCalled()
    root = createRoot(host)
  })

  it('shows which microphone use prevents dictation from starting', async () => {
    select({ source: 'local', modelId: 'parakeet-tdt-110m', label: 'Parakeet' })
    mocks.claimMicrophone.mockResolvedValue({ holder: 'meeting' })
    await act(async () => dictation.start())
    expect(dictation.error?.message).toContain('meeting recording')
    expect(mocks.startLiveTranscription).not.toHaveBeenCalled()
    expect(mocks.releaseMicrophone).not.toHaveBeenCalled()
  })

  it('transcribes a local model recording while it runs, without the recorder', async () => {
    select({ source: 'local', modelId: 'parakeet-tdt-110m', label: 'Parakeet' })
    let captured!: () => void
    const finish = vi.fn(() => ({ captured: new Promise<void>((resolve) => (captured = resolve)), text: Promise.resolve(' Hello there. ') }))
    mocks.startLiveTranscription.mockResolvedValue({ finish, cancel: vi.fn() })
    mocks.postProcessDictation.mockClear()

    await act(async () => dictation.start())
    // Dictation's own filters, not voice chat's.
    expect(mocks.openMicrophone).toHaveBeenCalledWith({ reduceNoise: false, isolateVoice: true })
    expect(mocks.warmLocalEngine).toHaveBeenCalledWith('parakeet-tdt-110m')
    expect(mocks.startLiveTranscription).toHaveBeenCalledWith('parakeet-tdt-110m', mocks.microphone.stream)
    expect(dictation.isRecording).toBe(true)
    expect(FakeRecorder.all).toHaveLength(0)

    await act(async () => dictation.stop())
    expect(finish).toHaveBeenCalledTimes(1)
    expect(transcripts).toEqual(['Hello there.'])
    expect(mocks.postProcessDictation).toHaveBeenCalledExactlyOnceWith(' Hello there. ', expect.objectContaining({ modelId: 'parakeet-tdt-110m' }))
    // The microphone stays open until the audio up to the stop is in.
    expect(mocks.microphone.stop).not.toHaveBeenCalled()
    expect(mocks.releaseMicrophone).not.toHaveBeenCalled()
    await act(async () => captured())
    expect(mocks.microphone.stop).toHaveBeenCalledTimes(1)
    expect(mocks.releaseMicrophone).toHaveBeenCalledWith(1)
  })

  it('records and transcribes after the stop when live transcription cannot start', async () => {
    select({ source: 'local', modelId: 'parakeet-tdt-110m', label: 'Parakeet' })
    mocks.startLiveTranscription.mockRejectedValue(new Error('AudioWorklet is unavailable'))
    mocks.transcribeRecording.mockResolvedValue('From the file.')

    await act(async () => dictation.start())
    expect(FakeRecorder.all).toHaveLength(1)
    await act(async () => dictation.stop())
    await vi.waitFor(() => expect(transcripts).toEqual(['From the file.']))
  })

  it.each([
    ['a local model', 'local'],
    ['a provider model', 'provider']
  ] as const)('with %s, ends the recording only once the microphone has let out the end of the last word', async (_name, source) => {
    if (source === 'local') select({ source: 'local', modelId: 'parakeet-tdt-110m', label: 'Parakeet' })
    else select({ source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' })
    const finish = vi.fn(() => ({ captured: Promise.resolve(), text: Promise.resolve('All of it.') }))
    mocks.startLiveTranscription.mockResolvedValue({ finish, cancel: vi.fn() })
    mocks.transcribeRecording.mockResolvedValue('All of it.')
    const drained = Promise.withResolvers<void>()
    mocks.microphone.drain.mockReturnValueOnce(drained.promise)

    await act(async () => dictation.start())
    await act(async () => dictation.stop())
    if (source === 'local') expect(finish).not.toHaveBeenCalled()
    else expect(FakeRecorder.all[0]!.state).toBe('recording')
    await act(async () => drained.resolve())
    await vi.waitFor(() => expect(transcripts).toEqual(['All of it.']))
  })

  it('records provider models with the recorder', async () => {
    select({ source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' })
    mocks.transcribeRecording.mockResolvedValue('From the provider.')

    await act(async () => dictation.start())
    expect(mocks.startLiveTranscription).not.toHaveBeenCalled()
    await act(async () => dictation.stop())
    await vi.waitFor(() => expect(transcripts).toEqual(['From the provider.']))
  })

  it('drops a live recording when the composer goes away', async () => {
    select({ source: 'local', modelId: 'parakeet-tdt-110m', label: 'Parakeet' })
    const cancel = vi.fn()
    mocks.startLiveTranscription.mockResolvedValue({ finish: vi.fn(), cancel })
    await act(async () => dictation.start())
    await act(async () => root.unmount())
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(mocks.microphone.stop).toHaveBeenCalled()
    root = createRoot(host)
  })

  it.each([
    ['a local model, transcribing live', 'local'],
    ['a provider model, on the recorder', 'provider']
  ] as const)('Cancel throws away the recording of %s: no text, no notice, microphone closed', async (_name, source) => {
    const live = { finish: vi.fn(), cancel: vi.fn() }
    if (source === 'local') {
      select({ source: 'local', modelId: 'parakeet-tdt-110m', label: 'Parakeet' })
      mocks.startLiveTranscription.mockResolvedValue(live)
    } else {
      select({ source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'Whisper' })
    }
    mocks.transcribeRecording.mockResolvedValue('Should not appear.')

    await act(async () => dictation.start())
    expect(dictation.isRecording).toBe(true)
    await act(async () => dictation.cancel())

    expect(dictation.isRecording).toBe(false)
    expect(dictation.transcribing).toBe(false)
    expect(dictation.levels).toBeNull()
    expect(mocks.microphone.stop).toHaveBeenCalled()
    expect(live.finish).not.toHaveBeenCalled()
    expect(mocks.transcribeRecording).not.toHaveBeenCalled()
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(transcripts).toEqual([])
    expect(dictation.notice).toBeNull()
    if (source === 'local') expect(live.cancel).toHaveBeenCalledTimes(1)
    else expect(FakeRecorder.all[0]!.state).toBe('inactive')
  })
})

describe('the first microphone click, with no model chosen yet', () => {
  /** What the computer offers: provider speech models, and whether the recommended local model is downloaded. */
  function offer(options: { providerModel?: boolean; downloaded?: boolean; download?: Promise<{ modelId: string; state: { status: string } }> }) {
    const download = vi.fn(() => options.download ?? Promise.resolve({ modelId: RECOMMENDED_STT_MODEL_ID, state: { status: 'downloaded' } }))
    const cancelDownload = vi.fn(async () => undefined)
    const llmProviders = options.providerModel ? [{ id: 'openai', label: 'OpenAI', models: [{ id: 'whisper-1', label: 'whisper-1' }] }] : []
    vi.stubGlobal('mousse', {
      speech: { claimMicrophone: mocks.claimMicrophone, releaseMicrophone: mocks.releaseMicrophone },
      settings: { getOptions: async () => ({ llmProviders }) },
      dictation: {
        localModels: async () => [{ modelId: RECOMMENDED_STT_MODEL_ID, state: { status: options.downloaded ? 'downloaded' : 'not-downloaded' } }],
        downloadLocalModel: download,
        cancelLocalModelDownload: cancelDownload
      }
    })
    useDictationStore.setState({ selection: null, selectionProfileId: 'profile', pickerOpen: false, onConfirmed: null })
    return { download, cancelDownload }
  }
  const settle = () => act(async () => { for (let round = 0; round < 6; round += 1) await new Promise((resolve) => setTimeout(resolve, 0)) })

  it('records with a provider\'s speech model, without the model dialog', async () => {
    const { download } = offer({ providerModel: true })
    await act(async () => dictation.start())
    await settle()
    expect(useDictationStore.getState().selection).toMatchObject({ source: 'provider', providerId: 'openai', modelId: 'whisper-1' })
    expect(useDictationStore.getState().pickerOpen).toBe(false)
    expect(download).not.toHaveBeenCalled()
    expect(dictation.isRecording).toBe(true)
  })

  it('records with the recommended local model when it is on this computer', async () => {
    const { download } = offer({ downloaded: true })
    mocks.startLiveTranscription.mockResolvedValue({ finish: vi.fn(), cancel: vi.fn() })
    await act(async () => dictation.start())
    await settle()
    expect(useDictationStore.getState().selection).toMatchObject({ source: 'local', modelId: RECOMMENDED_STT_MODEL_ID })
    expect(download).not.toHaveBeenCalled()
    expect(mocks.startLiveTranscription).toHaveBeenCalledWith(RECOMMENDED_STT_MODEL_ID, mocks.microphone.stream)
  })

  it('downloads the recommended local model first, saying so, then records', async () => {
    let finish!: (status: { modelId: string; state: { status: string } }) => void
    const { download } = offer({ download: new Promise((resolve) => (finish = resolve)) })
    mocks.startLiveTranscription.mockResolvedValue({ finish: vi.fn(), cancel: vi.fn() })
    await act(async () => dictation.start())
    await settle()
    expect(download).toHaveBeenCalledWith(RECOMMENDED_STT_MODEL_ID)
    expect(dictation.downloading).toBeTruthy()
    expect(dictation.isRecording).toBe(false)
    await act(async () => finish({ modelId: RECOMMENDED_STT_MODEL_ID, state: { status: 'downloaded' } }))
    await settle()
    expect(dictation.downloading).toBeNull()
    expect(useDictationStore.getState().pickerOpen).toBe(false)
    expect(dictation.isRecording).toBe(true)
  })

  it('opens the model dialog only when nothing can be had: no provider model and the download failed', async () => {
    offer({ download: Promise.resolve({ modelId: RECOMMENDED_STT_MODEL_ID, state: { status: 'error' } }) })
    await act(async () => dictation.start())
    await settle()
    expect(useDictationStore.getState().selection).toBeNull()
    expect(useDictationStore.getState().pickerOpen).toBe(true)
    expect(dictation.isRecording).toBe(false)
  })

  it('Cancel download stops it: nothing records and no dialog opens', async () => {
    let finish!: (status: { modelId: string; state: { status: string } }) => void
    const { cancelDownload } = offer({ download: new Promise((resolve) => (finish = resolve)) })
    await act(async () => dictation.start())
    await settle()
    await act(async () => dictation.cancelDownload())
    expect(cancelDownload).toHaveBeenCalledWith(RECOMMENDED_STT_MODEL_ID)
    await act(async () => finish({ modelId: RECOMMENDED_STT_MODEL_ID, state: { status: 'not-downloaded' } }))
    await settle()
    expect(dictation.downloading).toBeNull()
    expect(useDictationStore.getState().pickerOpen).toBe(false)
    expect(dictation.isRecording).toBe(false)
  })
})
