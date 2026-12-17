import { describe, expect, it, vi } from 'vitest'
import { LOCAL_STT_MODELS, RECOMMENDED_STT_MODEL_ID, type DictationSelection } from '../src/shared/dictation'
import type { LocalModelStatus } from '../src/shared/localModels'
import type { ReadAloudSelection } from '../src/shared/readAloud'
import type { LlmProviderOption } from '../src/shared/settings'
import { PROVIDER_TTS_MAX_CHARS } from '../src/shared/readAloud'
import { PHONE_SPEECH_AUDIO_PART_BYTES, type PhoneSpeechAudioPart, type SpeechJobInput } from '../src/shared/speechRelay'
import { base64ToBytes, bytesToBase64, encodeWav } from '../src/renderer/speechRelay/audioEncoding'
import { runPhoneSpeechJob, type PhoneSpeechDeps } from '../src/renderer/speechRelay/phoneSpeechJobs'
import { startPhoneSpeechHost, type SpeechHostRequest } from '../src/renderer/speechRelay/startPhoneSpeechHost'
import { DEFAULT_SPEECH_PREFERENCES, type SpeechPreferences } from '../src/renderer/speech/speechPreferences'

const providers = [
  {
    id: 'openai',
    label: 'OpenAI',
    models: [
      { id: 'gpt-5', label: 'GPT-5' },
      { id: 'whisper-1', label: 'Whisper' },
      { id: 'tts-1', label: 'TTS 1' }
    ]
  }
] as unknown as LlmProviderOption[]

function fakeDeps(overrides: Partial<PhoneSpeechDeps> & { states?: Record<string, LocalModelStatus['state']> } = {}) {
  let dictation: DictationSelection | null = null
  let readAloud: ReadAloudSelection | null = null
  let preferences: SpeechPreferences = { ...DEFAULT_SPEECH_PREFERENCES }
  let profile = 'profile-a'
  const states = overrides.states ?? {}
  const statusListeners = new Set<(status: LocalModelStatus) => void>()
  const deps: PhoneSpeechDeps = {
    profileId: () => profile,
    dictationSelection: () => dictation,
    setDictationSelection: (selection) => void (dictation = selection),
    readAloudSelection: () => readAloud,
    setReadAloudSelection: (selection) => void (readAloud = selection),
    preferences: () => preferences,
    voiceFor: (prefs, selection) => prefs.voices[selection.modelId] ?? (selection.source === 'local' ? 'af_heart' : 'alloy'),
    providers: async () => providers,
    localModels: async () => Object.entries(states).map(([modelId, state]) => ({ modelId, state })),
    download: async (_kind, modelId) => ({ modelId, state: { status: 'downloaded' } }),
    cancelDownload: async () => undefined,
    onLocalStatus: (_kind, listener) => {
      statusListeners.add(listener)
      return () => statusListeners.delete(listener)
    },
    transcribe: async () => 'hello',
    synthesizeLocal: async () => undefined,
    synthesizeProvider: async () => ({ audio: new Uint8Array([1, 2, 3]), mimeType: 'audio/mpeg' }),
    ...overrides
  }
  return {
    deps,
    emitStatus: (status: LocalModelStatus) => statusListeners.forEach((listener) => listener(status)),
    listening: () => statusListeners.size > 0,
    switchProfile: (id: string) => void (profile = id),
    setPreferences: (value: Partial<SpeechPreferences>) => void (preferences = { ...preferences, ...value }),
    current: () => ({ dictation, readAloud })
  }
}

function job(op: SpeechJobInput['op'], kind: SpeechJobInput['kind'], params: Record<string, unknown> = {}, audioBase64?: string): SpeechJobInput {
  return { id: 'sj_test_job_1', op, kind, params, ...(audioBase64 ? { audioBase64 } : {}) }
}

function io(signal = new AbortController().signal, active = () => true) {
  const sent: unknown[] = []
  return { sent, io: { signal, progress: async (data: unknown) => (sent.push(data), active()) } }
}

describe('phone speech jobs', () => {
  it('lists the same choices as the desktop chooser, with download states', async () => {
    const { deps } = fakeDeps({ states: { 'moonshine-base': { status: 'downloaded' } } })
    const answer = (await runPhoneSpeechJob(job('options', 'dictation'), deps, io().io)) as Record<string, any>
    expect(answer.ok).toBe(true)
    expect(answer.selection).toBeNull()
    expect(answer.providers).toEqual([{ providerId: 'openai', providerLabel: 'OpenAI', modelId: 'whisper-1', label: 'Whisper' }])
    const local = answer.local as Array<{ id: string; state: unknown }>
    expect(local.map((model) => model.id)).toEqual(LOCAL_STT_MODELS.map((model) => model.id))
    expect(local.find((model) => model.id === 'moonshine-base')).toMatchObject({ state: { status: 'downloaded' }, bytes: expect.any(Number), homepage: expect.stringMatching(/^https:/) })
    expect(local.find((model) => model.id === 'parakeet-tdt-110m')?.state).toEqual({ status: 'not-downloaded' })
  })

  it('names the model this computer downloads on first use, so a phone picks a first model by the same rule', async () => {
    const { deps } = fakeDeps()
    const dictation = (await runPhoneSpeechJob(job('options', 'dictation'), deps, io().io)) as Record<string, any>
    const recommended = (dictation.local as Array<{ id: string; recommended?: true }>).filter((model) => model.recommended)
    expect(recommended.map((model) => model.id)).toEqual([RECOMMENDED_STT_MODEL_ID])
    const readAloud = (await runPhoneSpeechJob(job('options', 'readAloud'), deps, io().io)) as Record<string, any>
    expect((readAloud.local as Array<{ recommended?: true }>).some((model) => model.recommended)).toBe(false)
  })

  it('saves a provider choice with the desktop label and refuses models the computer does not offer', async () => {
    const { deps, current } = fakeDeps()
    expect(await runPhoneSpeechJob(job('choose', 'readAloud', { selection: { source: 'provider', providerId: 'openai', modelId: 'tts-1' } }), deps, io().io)).toMatchObject({
      ok: true,
      selection: { source: 'provider', modelId: 'tts-1', label: 'OpenAI · TTS 1' }
    })
    expect(current().readAloud).toEqual({ source: 'provider', providerId: 'openai', modelId: 'tts-1', label: 'OpenAI · TTS 1' })
    expect(await runPhoneSpeechJob(job('choose', 'dictation', { selection: { source: 'provider', providerId: 'openai', modelId: 'gpt-5' } }), deps, io().io)).toMatchObject({
      ok: false,
      code: 'invalid'
    })
    expect(current().dictation).toBeNull()
  })

  it('only saves a local model once it is downloaded', async () => {
    const missing = fakeDeps()
    expect(await runPhoneSpeechJob(job('choose', 'readAloud', { selection: { source: 'local', modelId: 'kokoro-82m' } }), missing.deps, io().io)).toMatchObject({
      ok: false,
      code: 'unavailable'
    })
    const ready = fakeDeps({ states: { 'kokoro-82m': { status: 'downloaded' } } })
    await runPhoneSpeechJob(job('choose', 'readAloud', { selection: { source: 'local', modelId: 'kokoro-82m' } }), ready.deps, io().io)
    expect(ready.current().readAloud).toEqual({ source: 'local', modelId: 'kokoro-82m', label: 'Kokoro 82M' })
  })

  it('downloads on the computer, reports progress and cancels with the phone', async () => {
    let finish: (status: LocalModelStatus) => void = () => undefined
    const cancelDownload = vi.fn(async () => undefined)
    const fake = fakeDeps({ download: (_kind, modelId) => new Promise((resolve) => (finish = resolve)), cancelDownload })
    const abort = new AbortController()
    const channel = io(abort.signal)
    const running = runPhoneSpeechJob(job('download', 'readAloud', { modelId: 'kokoro-82m' }), fake.deps, channel.io)
    await new Promise((resolve) => setTimeout(resolve, 0))
    fake.emitStatus({ modelId: 'kokoro-82m', state: { status: 'downloading', receivedBytes: 10, totalBytes: 100 } })
    fake.emitStatus({ modelId: 'moonshine-base', state: { status: 'downloading', receivedBytes: 1, totalBytes: 2 } })
    abort.abort()
    expect(cancelDownload).toHaveBeenCalledWith('readAloud', 'kokoro-82m')
    finish({ modelId: 'kokoro-82m', state: { status: 'not-downloaded' } })
    expect(await running).toMatchObject({ ok: false, code: 'failed' })
    expect(channel.sent).toEqual([{ type: 'status', state: { status: 'downloading', receivedBytes: 10, totalBytes: 100 } }])
  })

  it('only stops following a download that was already running when the phone stops, leaving it to finish', async () => {
    const cancelDownload = vi.fn(async () => undefined)
    // Started in Settings (or for another device) before the phone asked: the phone's request joins it.
    const fake = fakeDeps({
      states: { 'kokoro-82m': { status: 'downloading', receivedBytes: 10, totalBytes: 100 } },
      download: () => new Promise(() => undefined),
      cancelDownload
    })
    const abort = new AbortController()
    const running = runPhoneSpeechJob(job('download', 'readAloud', { modelId: 'kokoro-82m' }), fake.deps, io(abort.signal).io)
    await new Promise((resolve) => setTimeout(resolve, 0))
    abort.abort()
    // The request ends at once, without waiting for the download, and the download goes on.
    expect(await running).toMatchObject({ ok: false, code: 'failed', error: 'The request was cancelled.' })
    expect(cancelDownload).not.toHaveBeenCalled()
    expect(fake.listening()).toBe(false)
  })

  it('asks for a model before transcribing, then uses the chosen one with the recording type', async () => {
    const transcribe = vi.fn(async (recording: Blob, _selection: DictationSelection, onPartial: (text: string) => void) => {
      onPartial('hello')
      expect(recording.type).toBe('audio/webm;codecs=opus')
      expect([...new Uint8Array(await recording.arrayBuffer())]).toEqual([1, 2, 3])
      return '  hello world '
    })
    const fake = fakeDeps({ transcribe, states: { 'moonshine-base': { status: 'downloaded' } } })
    const audio = bytesToBase64(new Uint8Array([1, 2, 3]))
    const request = job('transcribe', 'dictation', { mimeType: 'audio/webm;codecs=opus' }, audio)
    expect(await runPhoneSpeechJob(request, fake.deps, io().io)).toMatchObject({ ok: false, code: 'no_model' })
    fake.deps.setDictationSelection({ source: 'local', modelId: 'parakeet-tdt-110m', label: 'Parakeet TDT 110M' })
    expect(await runPhoneSpeechJob(request, fake.deps, io().io)).toMatchObject({ ok: false, code: 'no_model' })
    fake.deps.setDictationSelection({ source: 'local', modelId: 'moonshine-base', label: 'Moonshine Base' })
    const channel = io()
    expect(await runPhoneSpeechJob(request, fake.deps, channel.io)).toEqual({ ok: true, text: 'hello world' })
    expect(channel.sent).toEqual([{ type: 'partial', text: 'hello' }])
  })

  it('reads with the local model at the computer voice and speed, as WAV clips in pieces', async () => {
    const synthesizeLocal = vi.fn<PhoneSpeechDeps['synthesizeLocal']>(async (_modelId, _text, options) => {
      await options.onClip(new Float32Array(PHONE_SPEECH_AUDIO_PART_BYTES), 24_000)
      await options.onClip(new Float32Array([0.5, -0.5]), 24_000)
    })
    const fake = fakeDeps({ synthesizeLocal, states: { 'kokoro-82m': { status: 'downloaded' } } })
    fake.deps.setReadAloudSelection({ source: 'local', modelId: 'kokoro-82m', label: 'Kokoro 82M' })
    fake.setPreferences({ speed: 1.25, voices: { 'kokoro-82m': 'bm_george' } })
    const channel = io()
    expect(await runPhoneSpeechJob(job('speak', 'readAloud', { text: '# Title\n\nSome **bold** words.' }), fake.deps, channel.io)).toEqual({ ok: true, clips: 2 })
    expect(synthesizeLocal.mock.calls[0][0]).toBe('kokoro-82m')
    expect(synthesizeLocal.mock.calls[0][1]).toBe('Title.\n\nSome bold words.')
    expect(synthesizeLocal.mock.calls[0][2]).toMatchObject({ voice: 'bm_george', speed: 1.25 })
    const parts = channel.sent as PhoneSpeechAudioPart[]
    // The first clip has 2 bytes per sample plus the header, so it needs three pieces.
    expect(parts.map((part) => [part.clip, part.part, part.last])).toEqual([[0, 0, false], [0, 1, false], [0, 2, true], [1, 0, true]])
    expect(parts.every((part) => part.mimeType === 'audio/wav' && part.rate === 1)).toBe(true)
    const wav = base64ToBytes(parts[3].data)
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe('RIFF')
    expect(wav.length).toBe(44 + 4)
  })

  it('reads with a provider model, passing its audio through at the computer speed', async () => {
    const synthesizeProvider = vi.fn(async () => ({ audio: new Uint8Array([7, 7]), mimeType: 'audio/mpeg' }))
    const fake = fakeDeps({ synthesizeProvider })
    fake.deps.setReadAloudSelection({ source: 'provider', providerId: 'openai', modelId: 'tts-1', label: 'OpenAI · TTS 1' })
    fake.setPreferences({ speed: 1.5 })
    const channel = io()
    expect(await runPhoneSpeechJob(job('speak', 'readAloud', { text: 'Hello.' }), fake.deps, channel.io)).toEqual({ ok: true, clips: 1 })
    expect(synthesizeProvider).toHaveBeenCalledWith({ providerId: 'openai', modelId: 'tts-1', text: 'Hello.', voice: 'alloy' })
    expect(channel.sent).toEqual([{ type: 'audio', clip: 0, part: 0, last: true, mimeType: 'audio/mpeg', rate: 1.5, data: bytesToBase64(new Uint8Array([7, 7])) }])
  })

  it('writes short forms out before a provider model reads them', async () => {
    const synthesizeProvider = vi.fn(async () => ({ audio: new Uint8Array([7]), mimeType: 'audio/mpeg' }))
    const fake = fakeDeps({ synthesizeProvider })
    fake.deps.setReadAloudSelection({ source: 'provider', providerId: 'openai', modelId: 'tts-1', label: 'OpenAI · TTS 1' })
    await runPhoneSpeechJob(job('speak', 'readAloud', { text: 'IDK, the PR is fine.' }), fake.deps, io().io)
    expect(synthesizeProvider).toHaveBeenCalledWith(expect.objectContaining({ text: "I don't know, the P R is fine." }))
  })

  it('stops reading once the phone stops listening', async () => {
    let signal: AbortSignal | undefined
    const synthesizeLocal = vi.fn<PhoneSpeechDeps['synthesizeLocal']>(async (_modelId, _text, options) => {
      signal = options.signal
      options.onClip(new Float32Array(4), 24_000)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    const fake = fakeDeps({ synthesizeLocal, states: { 'kokoro-82m': { status: 'downloaded' } } })
    fake.deps.setReadAloudSelection({ source: 'local', modelId: 'kokoro-82m', label: 'Kokoro 82M' })
    await runPhoneSpeechJob(job('speak', 'readAloud', { text: 'Hello.' }), fake.deps, io(undefined, () => false).io)
    expect(signal?.aborted).toBe(true)
  })

  describe('when the phone cancels or the window changes profile', () => {
    const deferred = <T,>() => {
      let resolve: (value: T) => void = () => undefined
      const promise = new Promise<T>((done) => (resolve = done))
      return { promise, resolve }
    }

    it('drops a provider choice that finishes after the window switched profiles', async () => {
      const pending = deferred<readonly LlmProviderOption[]>()
      const fake = fakeDeps({ providers: () => pending.promise })
      const choice = { selection: { source: 'provider', providerId: 'openai', modelId: 'tts-1' } }
      const running = runPhoneSpeechJob(job('choose', 'readAloud', choice), fake.deps, io().io)
      fake.switchProfile('profile-b')
      pending.resolve(providers)
      expect(await running).toMatchObject({ ok: false, code: 'failed' })
      expect(fake.current().readAloud).toBeNull()
    })

    it('drops a local choice that finishes after the window switched profiles', async () => {
      const pending = deferred<LocalModelStatus[]>()
      const fake = fakeDeps({ localModels: () => pending.promise })
      const running = runPhoneSpeechJob(job('choose', 'dictation', { selection: { source: 'local', modelId: 'moonshine-base' } }), fake.deps, io().io)
      fake.switchProfile('profile-b')
      pending.resolve([{ modelId: 'moonshine-base', state: { status: 'downloaded' } }])
      expect(await running).toMatchObject({ ok: false, code: 'failed' })
      expect(fake.current().dictation).toBeNull()
    })

    it('drops a choice whose job was cancelled while it waited', async () => {
      const pending = deferred<readonly LlmProviderOption[]>()
      const fake = fakeDeps({ providers: () => pending.promise })
      const abort = new AbortController()
      const choice = { selection: { source: 'provider', providerId: 'openai', modelId: 'tts-1' } }
      const running = runPhoneSpeechJob(job('choose', 'readAloud', choice), fake.deps, io(abort.signal).io)
      abort.abort()
      pending.resolve(providers)
      await running
      expect(fake.current().readAloud).toBeNull()
    })

    it('starts nothing for a job that was cancelled before it began', async () => {
      const abort = new AbortController()
      abort.abort()
      const download = vi.fn(async () => ({ modelId: 'kokoro-82m', state: { status: 'downloaded' as const } }))
      const synthesizeProvider = vi.fn(async () => ({ audio: new Uint8Array([1]), mimeType: 'audio/mpeg' }))
      const fake = fakeDeps({ download, synthesizeProvider })
      fake.deps.setReadAloudSelection({ source: 'provider', providerId: 'openai', modelId: 'tts-1', label: 'OpenAI · TTS 1' })
      await runPhoneSpeechJob(job('download', 'readAloud', { modelId: 'kokoro-82m' }), fake.deps, io(abort.signal).io)
      await runPhoneSpeechJob(job('speak', 'readAloud', { text: 'Hello.' }), fake.deps, io(abort.signal).io)
      expect(download).not.toHaveBeenCalled()
      expect(synthesizeProvider).not.toHaveBeenCalled()
    })

    it('does not start a download the phone cancelled while the model status was looked up', async () => {
      const pending = deferred<LocalModelStatus[]>()
      const download = vi.fn(async () => ({ modelId: 'kokoro-82m', state: { status: 'downloaded' as const } }))
      const fake = fakeDeps({ download, localModels: () => pending.promise })
      const abort = new AbortController()
      const running = runPhoneSpeechJob(job('download', 'readAloud', { modelId: 'kokoro-82m' }), fake.deps, io(abort.signal).io)
      abort.abort()
      pending.resolve([])
      expect(await running).toMatchObject({ ok: false, code: 'failed' })
      expect(download).not.toHaveBeenCalled()
    })

    it('does not start reading when the phone cancelled while the voice was checked', async () => {
      const pending = deferred<LocalModelStatus[]>()
      const synthesizeLocal = vi.fn(async () => undefined)
      const fake = fakeDeps({ synthesizeLocal, localModels: () => pending.promise })
      fake.deps.setReadAloudSelection({ source: 'local', modelId: 'kokoro-82m', label: 'Kokoro 82M' })
      const abort = new AbortController()
      const running = runPhoneSpeechJob(job('speak', 'readAloud', { text: 'Hello.' }), fake.deps, io(abort.signal).io)
      abort.abort()
      pending.resolve([{ modelId: 'kokoro-82m', state: { status: 'downloaded' } }])
      await running
      expect(synthesizeLocal).not.toHaveBeenCalled()
    })

    it('hands the cancellation to dictation and does not start it when already cancelled', async () => {
      const pending = deferred<LocalModelStatus[]>()
      const transcribe = vi.fn(async () => 'hello')
      const fake = fakeDeps({ transcribe, localModels: () => pending.promise })
      fake.deps.setDictationSelection({ source: 'local', modelId: 'moonshine-base', label: 'Moonshine Base' })
      const abort = new AbortController()
      const request = job('transcribe', 'dictation', { mimeType: 'audio/webm' }, bytesToBase64(new Uint8Array([1])))
      const running = runPhoneSpeechJob(request, fake.deps, io(abort.signal).io)
      abort.abort()
      pending.resolve([{ modelId: 'moonshine-base', state: { status: 'downloaded' } }])
      await running
      expect(transcribe).not.toHaveBeenCalled()

      const live = new AbortController()
      const ready = fakeDeps({ transcribe, states: { 'moonshine-base': { status: 'downloaded' } } })
      ready.deps.setDictationSelection({ source: 'local', modelId: 'moonshine-base', label: 'Moonshine Base' })
      await runPhoneSpeechJob(request, ready.deps, io(live.signal).io)
      expect(transcribe).toHaveBeenCalledWith(expect.any(Blob), expect.anything(), expect.any(Function), live.signal)
    })
  })

  describe('pacing', () => {
    it('sends no clip until the phone link took the one before, and keeps synthesis behind it', async () => {
      const releases: Array<(active: boolean) => void> = []
      const sent: PhoneSpeechAudioPart[] = []
      const channel = {
        signal: new AbortController().signal,
        progress: (data: unknown) => new Promise<boolean>((resolve) => (sent.push(data as PhoneSpeechAudioPart), releases.push(resolve)))
      }
      let handedOver = 0
      const synthesizeLocal = vi.fn<PhoneSpeechDeps['synthesizeLocal']>(async (_modelId, _text, options) => {
        for (let clip = 0; clip < 3; clip += 1) {
          await options.onClip(new Float32Array(4), 24_000)
          handedOver += 1
        }
      })
      const fake = fakeDeps({ synthesizeLocal, states: { 'kokoro-82m': { status: 'downloaded' } } })
      fake.deps.setReadAloudSelection({ source: 'local', modelId: 'kokoro-82m', label: 'Kokoro 82M' })
      const running = runPhoneSpeechJob(job('speak', 'readAloud', { text: 'Hello.' }), fake.deps, channel)
      for (let clip = 0; clip < 3; clip += 1) {
        await vi.waitFor(() => expect(sent).toHaveLength(clip + 1))
        // The engine is still waiting on this clip, so it has not handed over the next.
        expect(handedOver).toBe(clip)
        releases[clip](true)
      }
      expect(await running).toEqual({ ok: true, clips: 3 })
      expect(sent.map((part) => part.clip)).toEqual([0, 1, 2])
    })

    it('requests the next provider chunk while one is sent, but no further', async () => {
      const releases: Array<(active: boolean) => void> = []
      const abort = new AbortController()
      const channel = { signal: abort.signal, progress: () => new Promise<boolean>((resolve) => releases.push(resolve)) }
      const synthesizeProvider = vi.fn(async () => ({ audio: new Uint8Array([1]), mimeType: 'audio/mpeg' }))
      const fake = fakeDeps({ synthesizeProvider })
      fake.deps.setReadAloudSelection({ source: 'provider', providerId: 'openai', modelId: 'tts-1', label: 'OpenAI · TTS 1' })
      const sentence = 'This sentence fills the chunk. '
      const text = sentence.repeat(Math.ceil((PROVIDER_TTS_MAX_CHARS * 4) / sentence.length))
      const running = runPhoneSpeechJob(job('speak', 'readAloud', { text }), fake.deps, channel)
      await vi.waitFor(() => expect(releases).toHaveLength(1))
      await new Promise((resolve) => setTimeout(resolve, 0))
      // The first chunk is being sent and the second is on its way, not the rest.
      expect(synthesizeProvider).toHaveBeenCalledTimes(2)
      releases[0](true)
      await vi.waitFor(() => expect(releases).toHaveLength(2))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(synthesizeProvider).toHaveBeenCalledTimes(3)
      abort.abort()
      releases[1](false)
      await running
      expect(synthesizeProvider).toHaveBeenCalledTimes(3)
    })

    it('reports download states and partial text one at a time, newest last', async () => {
      const releases: Array<(active: boolean) => void> = []
      const sent: unknown[] = []
      const channel = {
        signal: new AbortController().signal,
        progress: (data: unknown) => new Promise<boolean>((resolve) => (sent.push(data), releases.push(resolve)))
      }
      let finish: (status: LocalModelStatus) => void = () => undefined
      const fake = fakeDeps({ download: () => new Promise((resolve) => (finish = resolve)) })
      // Download states are throttled by the clock; step it so every one passes.
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        const running = runPhoneSpeechJob(job('download', 'readAloud', { modelId: 'kokoro-82m' }), fake.deps, channel)
        await vi.waitFor(() => expect(fake.listening()).toBe(true))
        for (const receivedBytes of [1, 2, 3]) {
          fake.emitStatus({ modelId: 'kokoro-82m', state: { status: 'downloading', receivedBytes, totalBytes: 10 } })
          vi.setSystemTime(Date.now() + 1_000)
        }
        expect(sent).toHaveLength(1)
        releases[0](true)
        await vi.waitFor(() => expect(sent).toHaveLength(2))
        expect(sent[1]).toMatchObject({ state: { receivedBytes: 3 } })
        releases[1](true)
        finish({ modelId: 'kokoro-82m', state: { status: 'downloaded' } })
        await running
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('a phone on a computer that runs speech on another one ("Run on")', () => {
    const MAC = 'nod_mac'
    const PHONE = { node: 'nod_phone', computer: false }
    const fromPhone = (input: SpeechJobInput): SpeechJobInput => ({ ...input, from: PHONE })

    function routed(answers: Partial<Record<string, unknown>> = {}) {
      const calls: Array<{ node: string; method: string; params: Record<string, unknown> }> = []
      const route = {
        call: vi.fn(async (node: string, method: string, params: Record<string, unknown>, options: { signal: AbortSignal; onProgress?: (data: unknown) => void }) => {
          calls.push({ node, method, params })
          const answer = answers[method]
          return typeof answer === 'function' ? await (answer as (options: unknown) => unknown)(options) : answer ?? { ok: true }
        }),
        transcribe: vi.fn(async (_node: string, _recording: Blob, options: { onPartial: (text: string) => void }) => {
          options.onPartial('on the')
          return ' on the mac '
        }),
        name: () => 'Studio Mac'
      }
      const transcribe = vi.fn(async () => 'here')
      const synthesizeProvider = vi.fn(async () => ({ audio: new Uint8Array([1]), mimeType: 'audio/mpeg' }))
      const fake = fakeDeps({ route, transcribe, synthesizeProvider })
      // This computer still has models of its own; the phone uses the chosen computer instead, as this computer does.
      fake.deps.setDictationSelection({ source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'OpenAI · Whisper' })
      fake.deps.setReadAloudSelection({ source: 'provider', providerId: 'openai', modelId: 'tts-1', label: 'OpenAI · TTS 1' })
      fake.setPreferences({ dictationNode: MAC, readAloudNode: MAC })
      return { ...fake, route, calls, transcribe, synthesizeProvider }
    }

    it("lists, chooses and downloads the chosen computer's models, not this one's", async () => {
      const remoteOptions = { ok: true, kind: 'dictation', selection: null, providers: [], local: [] }
      const fake = routed({
        'speech.options': remoteOptions,
        'speech.choose': { ok: true, selection: { source: 'local', modelId: 'moonshine-tiny', label: 'Moonshine Tiny' } },
        'speech.download': (options: { onProgress?: (data: unknown) => void }) => {
          options.onProgress?.({ type: 'status', state: { status: 'downloading', receivedBytes: 1, totalBytes: 2 } })
          return { ok: true, state: { status: 'downloaded' } }
        }
      })
      expect(await runPhoneSpeechJob(fromPhone(job('options', 'dictation')), fake.deps, io().io)).toEqual({ ...remoteOptions, serveRemoteSpeech: true })
      const choice = { source: 'local', modelId: 'moonshine-tiny' }
      expect(await runPhoneSpeechJob(fromPhone(job('choose', 'dictation', { selection: choice })), fake.deps, io().io)).toMatchObject({
        ok: true,
        selection: { modelId: 'moonshine-tiny' }
      })
      const { sent, io: progress } = io()
      expect(await runPhoneSpeechJob(fromPhone(job('download', 'dictation', { modelId: 'moonshine-tiny' })), fake.deps, progress)).toEqual({
        ok: true,
        state: { status: 'downloaded' }
      })
      await vi.waitFor(() => expect(sent).toEqual([{ type: 'status', state: { status: 'downloading', receivedBytes: 1, totalBytes: 2 } }]))
      expect(fake.calls).toEqual([
        { node: MAC, method: 'speech.options', params: { kind: 'dictation' } },
        { node: MAC, method: 'speech.choose', params: { kind: 'dictation', selection: choice } },
        { node: MAC, method: 'speech.download', params: { kind: 'dictation', modelId: 'moonshine-tiny' } }
      ])
      // The choice is saved there; this computer's own model stays as it was.
      expect(fake.current().dictation).toMatchObject({ modelId: 'whisper-1' })
    })

    it('transcribes and reads aloud on the chosen computer, passing its words and audio to the phone', async () => {
      const parts = [
        { type: 'audio', clip: 0, part: 0, last: false, mimeType: 'audio/wav', rate: 1, data: 'AAAA' },
        { type: 'audio', clip: 0, part: 1, last: true, mimeType: 'audio/wav', rate: 1, data: 'BBBB' }
      ]
      const fake = routed({
        'speech.speak': (options: { onProgress?: (data: unknown) => void }) => {
          for (const part of parts) options.onProgress?.(part)
          return { ok: true, clips: 1 }
        }
      })
      const heard = io()
      expect(
        await runPhoneSpeechJob(fromPhone(job('transcribe', 'dictation', { mimeType: 'audio/webm' }, bytesToBase64(new Uint8Array([1, 2, 3])))), fake.deps, heard.io)
      ).toEqual({ ok: true, text: 'on the mac' })
      expect(fake.route.transcribe).toHaveBeenCalledWith(MAC, expect.any(Blob), expect.anything())
      const recording = fake.route.transcribe.mock.calls[0][1] as Blob
      expect(recording.type).toBe('audio/webm')
      expect([...new Uint8Array(await recording.arrayBuffer())]).toEqual([1, 2, 3])
      await vi.waitFor(() => expect(heard.sent).toEqual([{ type: 'partial', text: 'on the' }]))

      const read = io()
      expect(await runPhoneSpeechJob(fromPhone(job('speak', 'readAloud', { text: 'Hello' })), fake.deps, read.io)).toEqual({ ok: true, clips: 1 })
      expect(read.sent).toEqual(parts)
      expect(fake.calls).toEqual([{ node: MAC, method: 'speech.speak', params: { text: 'Hello' } }])
      expect(fake.transcribe).not.toHaveBeenCalled()
      expect(fake.synthesizeProvider).not.toHaveBeenCalled()
    })

    it("stops the reading there once the phone stops listening", async () => {
      let signal: AbortSignal | undefined
      const fake = routed({
        'speech.speak': async (options: { signal: AbortSignal; onProgress?: (data: unknown) => void }) => {
          signal = options.signal
          options.onProgress?.({ type: 'audio', clip: 0, part: 0, last: true, mimeType: 'audio/wav', rate: 1, data: 'AAAA' })
          await new Promise<void>((resolve) => options.signal.addEventListener('abort', () => resolve(), { once: true }))
          throw new Error('cancelled')
        }
      })
      const { io: gone } = io(new AbortController().signal, () => false)
      expect(await runPhoneSpeechJob(fromPhone(job('speak', 'readAloud', { text: 'Hello' })), fake.deps, gone)).toMatchObject({ ok: false, code: 'failed' })
      expect(signal?.aborted).toBe(true)
    })

    it("says which computer runs speech when it is closed or can't be reached", async () => {
      const closed = routed({
        'speech.options': { ok: false, code: 'no_host', error: 'Mousse is not open on this computer. Open it there to use its speech models from your phone.' }
      })
      expect(await runPhoneSpeechJob(fromPhone(job('options', 'dictation')), closed.deps, io().io)).toEqual({
        ok: false,
        code: 'no_host',
        error: 'Mousse is not open on Studio Mac, which runs dictation for this computer. Open it there.'
      })
      // A missing model there opens the phone's chooser, which then lists that computer's models.
      const empty = routed({ 'speech.speak': { ok: false, code: 'no_model', error: 'No read aloud voice is chosen on this computer yet.' } })
      expect(await runPhoneSpeechJob(fromPhone(job('speak', 'readAloud', { text: 'Hi' })), empty.deps, io().io)).toMatchObject({ ok: false, code: 'no_model' })
      const refused = routed()
      refused.route.transcribe.mockRejectedValueOnce(Object.assign(new Error('No dictation model is chosen on this computer yet.'), { code: 'no_model' }))
      expect(
        await runPhoneSpeechJob(fromPhone(job('transcribe', 'dictation', { mimeType: 'audio/webm' }, bytesToBase64(new Uint8Array([1])))), refused.deps, io().io)
      ).toMatchObject({ ok: false, code: 'no_model' })
      const offline = routed()
      offline.route.call.mockRejectedValueOnce(new Error('Studio Mac is offline.'))
      expect(await runPhoneSpeechJob(fromPhone(job('options', 'readAloud')), offline.deps, io().io)).toEqual({
        ok: false,
        code: 'unavailable',
        error: 'Studio Mac is offline. It runs read aloud for this computer.'
      })
    })

    it('serves another computer, the chosen computer itself, and an older daemon with the models here, so nothing loops', async () => {
      const fake = routed()
      const otherComputer: SpeechJobInput = { ...job('speak', 'readAloud', { text: 'Hi' }), from: { node: 'nod_laptop', computer: true } }
      expect(await runPhoneSpeechJob(otherComputer, fake.deps, io().io)).toMatchObject({ ok: true, clips: 1 })
      const theChosenOne: SpeechJobInput = { ...job('speak', 'readAloud', { text: 'Hi' }), from: { node: MAC, computer: false } }
      expect(await runPhoneSpeechJob(theChosenOne, fake.deps, io().io)).toMatchObject({ ok: true, clips: 1 })
      expect(await runPhoneSpeechJob(job('speak', 'readAloud', { text: 'Hi' }), fake.deps, io().io)).toMatchObject({ ok: true, clips: 1 })
      expect(fake.synthesizeProvider).toHaveBeenCalledTimes(3)
      expect(fake.route.call).not.toHaveBeenCalled()
    })

    it('keeps a phone on this computer for a kind with no computer chosen, and for settings', async () => {
      const fake = routed()
      fake.setPreferences({ readAloudNode: null })
      expect(await runPhoneSpeechJob(fromPhone(job('speak', 'readAloud', { text: 'Hi' })), fake.deps, io().io)).toMatchObject({ ok: true, clips: 1 })
      expect(await runPhoneSpeechJob(fromPhone(job('configure', 'readAloud', { speed: 1.5 })), fake.deps, io().io)).toEqual({ ok: true })
      expect(fake.route.call).not.toHaveBeenCalled()
    })

    it('sends on when this computer does not serve its own speech, and the other computer\'s switch decides', async () => {
      const fake = routed({ 'speech.options': { ok: true, kind: 'readAloud', selection: null, serveRemoteSpeech: true, providers: [], local: [] } })
      fake.setPreferences({ serveRemoteSpeech: false })
      expect(await runPhoneSpeechJob(fromPhone(job('speak', 'readAloud', { text: 'Hi' })), fake.deps, io().io)).toMatchObject({ ok: true })
      expect(fake.calls.map((call) => call.method)).toEqual(['speech.speak'])
      fake.route.transcribe.mockResolvedValueOnce(' hello ')
      expect(
        await runPhoneSpeechJob(fromPhone(job('transcribe', 'dictation', { mimeType: 'audio/webm' }, bytesToBase64(new Uint8Array([1])))), fake.deps, io().io)
      ).toEqual({ ok: true, text: 'hello' })
      expect(fake.route.transcribe).toHaveBeenCalledWith(MAC, expect.any(Blob), expect.anything())
      expect(await runPhoneSpeechJob(fromPhone(job('options', 'readAloud')), fake.deps, io().io)).toMatchObject({ ok: true, serveRemoteSpeech: true })
      expect(fake.synthesizeProvider).not.toHaveBeenCalled()
      expect(fake.transcribe).not.toHaveBeenCalled()
      // The other computer's own switch counts.
      const off = routed({
        'speech.options': { ok: true, kind: 'readAloud', selection: null, serveRemoteSpeech: false, providers: [], local: [] },
        'speech.speak': { ok: false, code: 'unavailable', error: 'Speech service is turned off on this computer. Turn it on under Settings, Speech.' }
      })
      off.setPreferences({ serveRemoteSpeech: false })
      expect(await runPhoneSpeechJob(fromPhone(job('options', 'readAloud')), off.deps, io().io)).toMatchObject({ ok: true, serveRemoteSpeech: false })
      expect(await runPhoneSpeechJob(fromPhone(job('speak', 'readAloud', { text: 'Hi' })), off.deps, io().io)).toMatchObject({ ok: false, code: 'unavailable' })
      expect(off.synthesizeProvider).not.toHaveBeenCalled()
    })
  })

  it('writes 16-bit mono WAV and round-trips base64', () => {
    const wav = encodeWav(new Float32Array([1, -1, 0]), 16_000)
    const view = new DataView(wav.buffer)
    expect(view.getUint32(24, true)).toBe(16_000)
    expect(view.getInt16(44, true)).toBe(0x7fff)
    expect(view.getInt16(46, true)).toBe(-0x8000)
    expect([...base64ToBytes(bytesToBase64(wav))]).toEqual([...wav])
  })
})

describe('phone speech host loop', () => {
  it('claims announced jobs, runs them and sends the answer', async () => {
    const calls: Array<[string, unknown]> = []
    const waits: Array<(value: unknown) => void> = []
    const request: SpeechHostRequest = async <T,>(method: string, params?: Record<string, unknown>) => {
      calls.push([method, params])
      if (method === 'speech.host.wait') return new Promise<T>((resolve) => waits.push(resolve as (value: unknown) => void))
      if (method === 'speech.host.take') return { job: job('options', 'dictation') } as T
      return { active: true } as T
    }
    const { deps } = fakeDeps()
    const stop = startPhoneSpeechHost(request, deps)
    await vi.waitFor(() => expect(waits).toHaveLength(1))
    waits[0]({ jobs: [{ id: 'sj_test_job_1', op: 'options', kind: 'dictation' }], cancelled: [] })
    await vi.waitFor(() => expect(calls.some(([method]) => method === 'speech.host.finish')).toBe(true))
    const finish = calls.find(([method]) => method === 'speech.host.finish')![1] as { id: string; result: { ok: boolean } }
    expect(finish.id).toBe('sj_test_job_1')
    expect(finish.result.ok).toBe(true)
    stop()
  })
  describe('when the window stops or the phone cancels', () => {
    function hostRequest(overrides: { take?: () => Promise<unknown>; progress?: () => Promise<unknown> } = {}) {
      const calls: Array<[string, any]> = []
      const waits: Array<(value: unknown) => void> = []
      const request: SpeechHostRequest = async <T,>(method: string, params?: Record<string, unknown>) => {
        calls.push([method, params])
        if (method === 'speech.host.wait') return new Promise<T>((resolve) => waits.push(resolve as (value: unknown) => void))
        if (method === 'speech.host.take') return (overrides.take ? await overrides.take() : { job: job('download', 'readAloud', { modelId: 'kokoro-82m' }) }) as T
        if (method === 'speech.host.progress') return (overrides.progress ? await overrides.progress() : { active: true }) as T
        return { ok: true } as T
      }
      const finishes = () => calls.filter(([method]) => method === 'speech.host.finish').map(([, params]) => params)
      return { request, calls, waits, finishes }
    }
    const notice = { id: 'sj_test_job_1', op: 'download' as const, kind: 'readAloud' as const }

    it('tells the daemon the jobs it took will not be answered when it stops', async () => {
      const host = hostRequest()
      const fake = fakeDeps({ download: () => new Promise<LocalModelStatus>(() => undefined) })
      const stop = startPhoneSpeechHost(host.request, fake.deps)
      await vi.waitFor(() => expect(host.waits).toHaveLength(1))
      host.waits[0]({ jobs: [notice], cancelled: [] })
      await vi.waitFor(() => expect(host.calls.some(([method]) => method === 'speech.host.take')).toBe(true))
      await new Promise((resolve) => setTimeout(resolve, 0))
      stop()
      await vi.waitFor(() => expect(host.finishes()).toHaveLength(1))
      expect(host.finishes()[0]).toMatchObject({ id: 'sj_test_job_1', result: { ok: false, code: 'failed' } })
    })

    it('does the same for a job whose claim was still on its way when it stopped', async () => {
      let answerTake: (value: unknown) => void = () => undefined
      const host = hostRequest({ take: () => new Promise((resolve) => (answerTake = resolve)) })
      const download = vi.fn(async () => ({ modelId: 'kokoro-82m', state: { status: 'downloaded' as const } }))
      const stop = startPhoneSpeechHost(host.request, fakeDeps({ download }).deps)
      await vi.waitFor(() => expect(host.waits).toHaveLength(1))
      host.waits[0]({ jobs: [notice], cancelled: [] })
      await vi.waitFor(() => expect(host.calls.some(([method]) => method === 'speech.host.take')).toBe(true))
      stop()
      answerTake({ job: job('download', 'readAloud', { modelId: 'kokoro-82m' }) })
      await vi.waitFor(() => expect(host.finishes()).toHaveLength(1))
      expect(host.finishes()[0]).toMatchObject({ id: 'sj_test_job_1', result: { ok: false, code: 'failed' } })
      expect(download).not.toHaveBeenCalled()
    })

    it('does not run a job the phone cancelled while the claim was on its way', async () => {
      let answerTake: (value: unknown) => void = () => undefined
      const host = hostRequest({ take: () => new Promise((resolve) => (answerTake = resolve)) })
      const synthesizeProvider = vi.fn(async () => ({ audio: new Uint8Array([1]), mimeType: 'audio/mpeg' }))
      const fake = fakeDeps({ synthesizeProvider })
      fake.deps.setReadAloudSelection({ source: 'provider', providerId: 'openai', modelId: 'tts-1', label: 'OpenAI · TTS 1' })
      const stop = startPhoneSpeechHost(host.request, fake.deps)
      await vi.waitFor(() => expect(host.waits).toHaveLength(1))
      host.waits[0]({ jobs: [{ ...notice, op: 'speak' }], cancelled: [] })
      await vi.waitFor(() => expect(host.waits).toHaveLength(1))
      await vi.waitFor(() => expect(host.calls.some(([method]) => method === 'speech.host.take')).toBe(true))
      // The next wait delivers the cancellation while the claim is still pending.
      await vi.waitFor(() => expect(host.waits).toHaveLength(2))
      host.waits[1]({ jobs: [], cancelled: ['sj_test_job_1'] })
      await new Promise((resolve) => setTimeout(resolve, 0))
      answerTake({ job: job('speak', 'readAloud', { text: 'Hello.' }) })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(synthesizeProvider).not.toHaveBeenCalled()
      stop()
    })

    it('aborts the running job when the phone cancels it', async () => {
      const host = hostRequest()
      const cancelDownload = vi.fn(async () => undefined)
      const fake = fakeDeps({ download: () => new Promise<LocalModelStatus>(() => undefined), cancelDownload })
      const stop = startPhoneSpeechHost(host.request, fake.deps)
      await vi.waitFor(() => expect(host.waits).toHaveLength(1))
      host.waits[0]({ jobs: [notice], cancelled: [] })
      await vi.waitFor(() => expect(host.waits).toHaveLength(2))
      await new Promise((resolve) => setTimeout(resolve, 0))
      host.waits[1]({ jobs: [], cancelled: ['sj_test_job_1'] })
      await vi.waitFor(() => expect(cancelDownload).toHaveBeenCalledWith('readAloud', 'kokoro-82m'))
      stop()
    })
  })

  describe('keeping the window at normal priority while it works', () => {
    // A hidden window's renderer runs at background priority, where a speech model is several times slower: the host
    // says when it starts and stops working, so the window can stay at normal priority for exactly that long.
    function workingHost(take?: () => Promise<unknown>) {
      const waits: Array<(value: unknown) => void> = []
      const finished: string[] = []
      const request: SpeechHostRequest = async <T,>(method: string, params?: Record<string, unknown>) => {
        if (method === 'speech.host.wait') return new Promise<T>((resolve) => waits.push(resolve as (value: unknown) => void))
        if (method === 'speech.host.take' && take) return (await take()) as T
        if (method === 'speech.host.take') {
          const id = String(params?.id)
          return { job: { ...job('transcribe', 'dictation', { mimeType: 'audio/webm' }, bytesToBase64(new Uint8Array([1]))), id } } as T
        }
        if (method === 'speech.host.finish') finished.push(String(params?.id))
        return { active: true } as T
      }
      const transcriptions: Array<(text: string) => void> = []
      const fake = fakeDeps({
        transcribe: () => new Promise<string>((resolve) => transcriptions.push(resolve)),
        states: { [RECOMMENDED_STT_MODEL_ID]: { status: 'downloaded' } }
      })
      const model = LOCAL_STT_MODELS.find((entry) => entry.id === RECOMMENDED_STT_MODEL_ID)!
      fake.deps.setDictationSelection({ source: 'local', modelId: model.id, label: model.label })
      const signals: boolean[] = []
      const stop = startPhoneSpeechHost(request, fake.deps, (busy) => signals.push(busy))
      const announce = async (...ids: string[]) => {
        await vi.waitFor(() => expect(waits.length).toBeGreaterThan(0))
        waits.shift()!({ jobs: ids.map((id) => ({ id, op: 'transcribe', kind: 'dictation' })), cancelled: [] })
      }
      return { signals, transcriptions, finished, announce, stop }
    }

    it('works from the moment it takes a dictation until its answer is sent', async () => {
      const host = workingHost()
      expect(host.signals).toEqual([])
      await host.announce('sj_test_job_1')
      await vi.waitFor(() => expect(host.transcriptions).toHaveLength(1))
      // Transcribing: the window has said it works, and not yet that it stopped.
      expect(host.signals).toEqual([true])
      host.transcriptions[0]('hello')
      await vi.waitFor(() => expect(host.finished).toEqual(['sj_test_job_1']))
      await vi.waitFor(() => expect(host.signals).toEqual([true, false]))
      host.stop()
      expect(host.signals).toEqual([true, false])
    })

    it('stays working until the last of several jobs ends', async () => {
      const host = workingHost()
      await host.announce('sj_test_job_1', 'sj_test_job_2')
      await vi.waitFor(() => expect(host.transcriptions).toHaveLength(2))
      host.transcriptions[0]('one')
      await vi.waitFor(() => expect(host.finished).toEqual(['sj_test_job_1']))
      expect(host.signals).toEqual([true])
      host.transcriptions[1]('two')
      await vi.waitFor(() => expect(host.signals).toEqual([true, false]))
      host.stop()
    })

    // Every open window hears of a job; only the one whose claim wins works on it.
    for (const [name, take] of [
      ['another window claimed it', async () => ({ job: null })],
      ['the claim failed', async () => Promise.reject(new Error('The service went away'))]
    ] as const) {
      it(`does not say it works when ${name}`, async () => {
        let claims = 0
        const host = workingHost(() => (claims++, take()))
        await host.announce('sj_test_job_1')
        await vi.waitFor(() => expect(claims).toBe(1))
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(host.signals).toEqual([])
        host.stop()
        expect(host.signals).toEqual([])
      })
    }

    it('stops working once when the window stops in the middle of a job', async () => {
      const host = workingHost()
      await host.announce('sj_test_job_1')
      await vi.waitFor(() => expect(host.transcriptions).toHaveLength(1))
      host.stop()
      expect(host.signals).toEqual([true, false])
      // The job ending afterwards does not say so a second time.
      host.transcriptions[0]('late')
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(host.signals).toEqual([true, false])
    })
  })

  describe('remote speech settings management and service toggle', () => {
    it('includes speech preferences and service status in options', async () => {
      const fake = fakeDeps()
      fake.setPreferences({
        speed: 1.5,
        voices: { 'local:kokoro-82m': 'bm_george' },
        // Voice chat's filter stays on; dictation no longer uses noise reduction and always reports false.
        reduceNoise: true,
        vocabulary: [{ term: 'Mousse', soundsLike: ['moose'] }],
        serveRemoteSpeech: false
      })
      const tts = (await runPhoneSpeechJob(job('options', 'readAloud'), fake.deps, io().io)) as Record<string, unknown>
      expect(tts).toMatchObject({
        ok: true,
        speed: 1.5,
        voices: { 'local:kokoro-82m': 'bm_george' },
        serveRemoteSpeech: false
      })
      const stt = (await runPhoneSpeechJob(job('options', 'dictation'), fake.deps, io().io)) as Record<string, unknown>
      expect(stt).toMatchObject({ ok: true, reduceNoise: false, serveRemoteSpeech: false })
      // A vocabulary can hold 500 terms of 16 spellings: far over one answer's limit, so it stays home.
      expect(stt).not.toHaveProperty('vocabulary')
    })

    it('cancels and deletes local models remotely, updating selection when deleted', async () => {
      const cancelDownload = vi.fn(async () => undefined)
      const deleteModel = vi.fn(async (_kind, modelId: string): Promise<LocalModelStatus> => {
        fake.deps.setReadAloudSelection(null as unknown as ReadAloudSelection)
        return { modelId, state: { status: 'not-downloaded' } }
      })
      const fake = fakeDeps({
        states: { 'kokoro-82m': { status: 'downloaded' } },
        cancelDownload,
        deleteModel
      })
      fake.deps.setReadAloudSelection({ source: 'local', modelId: 'kokoro-82m', label: 'Kokoro 82M' })

      const cancelled = await runPhoneSpeechJob(
        job('cancelDownload', 'readAloud', { modelId: 'kokoro-82m' }),
        fake.deps,
        io().io
      )
      expect(cancelDownload).toHaveBeenCalledWith('readAloud', 'kokoro-82m')
      expect(cancelled).toMatchObject({ ok: true })

      const deleted = await runPhoneSpeechJob(
        job('delete', 'readAloud', { modelId: 'kokoro-82m' }),
        fake.deps,
        io().io
      )
      expect(deleteModel).toHaveBeenCalledWith('readAloud', 'kokoro-82m')
      expect(deleted).toEqual({ ok: true, state: { status: 'not-downloaded' }, selection: null })

      expect(
        await runPhoneSpeechJob(job('delete', 'readAloud', { modelId: 'unknown-model' }), fake.deps, io().io)
      ).toMatchObject({ ok: false, code: 'invalid' })
    })

    it('updates speed, voice and noise reduction via configure', async () => {
      const setSpeed = vi.fn((speed: number) => fake.setPreferences({ speed }))
      const setVoice = vi.fn((selection: ReadAloudSelection, voice: string) =>
        fake.setPreferences({ voices: { ...fake.deps.preferences().voices, [selection.modelId]: voice } })
      )
      const setReduceNoise = vi.fn()
      const fake = fakeDeps({ setSpeed, setVoice, setReduceNoise })

      const result = await runPhoneSpeechJob(
        job('configure', 'readAloud', {
          speed: 1.75,
          voice: { selection: { source: 'local', modelId: 'kokoro-82m' }, voice: 'bm_george' },
          reduceNoise: false
        }),
        fake.deps,
        io().io
      )
      // Only `ok`: echoing the preferences could exceed the answer limit after the change was saved.
      expect(result).toEqual({ ok: true })
      expect(setSpeed).toHaveBeenCalledWith(1.75)
      expect(setVoice).toHaveBeenCalledWith(expect.objectContaining({ source: 'local', modelId: 'kokoro-82m' }), 'bm_george')
      expect(setReduceNoise).toHaveBeenCalledWith(false)

      // Refuses unsupported voice for a model.
      expect(
        await runPhoneSpeechJob(
          job('configure', 'readAloud', {
            voice: { selection: { source: 'local', modelId: 'kokoro-82m' }, voice: 'nonexistent_voice' }
          }),
          fake.deps,
          io().io
        )
      ).toMatchObject({ ok: false, code: 'invalid' })
    })

    it('refuses remote speak and transcribe when speech service is turned off, while settings stay readable', async () => {
      const synthesizeProvider = vi.fn(async () => ({ audio: new Uint8Array([1]), mimeType: 'audio/mpeg' }))
      const transcribe = vi.fn(async () => 'hello')
      const fake = fakeDeps({ synthesizeProvider, transcribe })
      fake.deps.setReadAloudSelection({ source: 'provider', providerId: 'openai', modelId: 'tts-1', label: 'OpenAI · TTS 1' })
      fake.deps.setDictationSelection({ source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'OpenAI · Whisper' })
      fake.setPreferences({ serveRemoteSpeech: false })

      expect(await runPhoneSpeechJob(job('speak', 'readAloud', { text: 'Hello' }), fake.deps, io().io)).toMatchObject({
        ok: false,
        code: 'unavailable'
      })
      expect(
        await runPhoneSpeechJob(
          job('transcribe', 'dictation', { mimeType: 'audio/webm' }, bytesToBase64(new Uint8Array([1, 2, 3]))),
          fake.deps,
          io().io
        )
      ).toMatchObject({ ok: false, code: 'unavailable' })
      expect(synthesizeProvider).not.toHaveBeenCalled()
      expect(transcribe).not.toHaveBeenCalled()

      // Settings can still be read; turning the service back on happens only on this computer.
      expect(await runPhoneSpeechJob(job('options', 'readAloud'), fake.deps, io().io)).toMatchObject({
        ok: true,
        serveRemoteSpeech: false
      })
      fake.setPreferences({ serveRemoteSpeech: true })
      expect(await runPhoneSpeechJob(job('speak', 'readAloud', { text: 'Hello' }), fake.deps, io().io)).toMatchObject({
        ok: true,
        clips: 1
      })
    })
  })
})
