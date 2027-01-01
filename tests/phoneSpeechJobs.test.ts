import { describe, expect, it, vi } from 'vitest'
import { LOCAL_STT_MODELS, RECOMMENDED_STT_MODEL_ID, type DictationSelection } from '../src/shared/dictation'
import type { LocalModelStatus } from '../src/shared/localModels'
import type { ReadAloudSelection } from '../src/shared/readAloud'
import { onlineVoiceAbility, speaks, tellVoiceAbility, type VoiceModel } from '../src/shared/voiceModels'
import { everyLocalModel, PHONE_SPEECH_AUDIO_PART_BYTES, SPEECH_HOST_MAX_MESSAGE_BYTES, type PhoneSpeechAudioPart, type PhoneSpeechKind, type PhoneSpeechOptions, type SpeechJobInput } from '../src/shared/speechRelay'
import { base64ToBytes, bytesToBase64, encodeWav } from '../src/renderer/speechRelay/audioEncoding'
import { markdownToSpeechText } from '../src/renderer/readAloud/speechText'
import { runPhoneSpeechJob, type PhoneSpeechDeps } from '../src/renderer/speechRelay/phoneSpeechJobs'
import { startPhoneSpeechHost, type SpeechHostRequest } from '../src/renderer/speechRelay/startPhoneSpeechHost'
import { SpeechRelay } from '../src/mms/speech/SpeechRelay'
import { registerSpeechHostMethods } from '../src/mms/speech/registerSpeechHostMethods'
import { phoneSpeechMethods } from '../src/mms/bridge/remote/speech'
import { DomainHandlerRegistry } from '../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../src/mms/protocol/handlers'
import type { RpcContext } from '../src/mms/net/contracts'
import { NET_LOCAL_CAPABILITY } from '../src/shared/net/local'
import { DEFAULT_SPEECH_PREFERENCES, type SpeechPreferences } from '../src/renderer/speech/speechPreferences'

const LISTENS: VoiceModel = { providerId: 'openai', providerLabel: 'OpenAI', modelId: 'whisper-1', label: 'Whisper', can: onlineVoiceAbility('openai', 'whisper-1') }
const SPEAKS: VoiceModel = { providerId: 'openai', providerLabel: 'OpenAI', modelId: 'tts-1', label: 'TTS 1', can: onlineVoiceAbility('openai', 'tts-1') }

/** A model that hears a whole recording as `text`. */
const hears = (text: string) => ({ add: () => undefined, finish: async () => text, cancel: () => undefined })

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
    onlineModels: async (kind) => [kind === 'dictation' ? LISTENS : SPEAKS],
    localModels: async () => Object.entries(states).map(([modelId, state]) => ({ modelId, state })),
    download: async (_kind, modelId) => ({ modelId, state: { status: 'downloaded' } }),
    cancelDownload: async () => undefined,
    onLocalStatus: (_kind, listener) => {
      statusListeners.add(listener)
      return () => statusListeners.delete(listener)
    },
    listen: async () => hears('hello'),
    synthesizeLocal: async () => undefined,
    synthesizeProvider: async () => ({ audio: new Uint8Array([1, 2, 3]), mimeType: 'audio/mpeg' }),
    warmLocal: () => undefined,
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

function job(op: SpeechJobInput['op'], kind: SpeechJobInput['kind'], params: Record<string, unknown> = {}): SpeechJobInput {
  return { id: 'sj_test_job_1', op, kind, params }
}

function io(signal = new AbortController().signal, active = () => true) {
  const sent: unknown[] = []
  /** The other device's recording: one byte of sound. */
  const audio = async () => ({ pieces: [bytesToBase64(new Uint8Array([1]))], end: true })
  return { sent, io: { signal, progress: async (data: unknown) => (sent.push(data), active()), audio } }
}

describe('phone speech jobs', () => {
  it('lets a phone pick no online model by itself once the chosen dictation model was deleted', async () => {
    const offer = (chosen: boolean) => runPhoneSpeechJob(job('options', 'dictation'), fakeDeps({ dictationWasChosen: () => chosen }).deps, io().io) as Promise<{ providers: unknown[]; onlyWhenPicked?: unknown[] }>
    expect((await offer(false)).providers).toHaveLength(1)
    expect(await offer(true)).toMatchObject({ providers: [], onlyWhenPicked: [{ providerId: 'openai' }] })
  })

  it('lets a phone pick no online model by itself once the chosen computer is unpaired, when nothing else was ever chosen', async () => {
    const fake = fakeDeps({ dictationWasChosen: () => false })
    fake.setPreferences({ gone: { dictation: 'nod_mac' }, names: { nod_mac: 'Studio Mac' } })
    expect(await runPhoneSpeechJob(job('options', 'dictation'), fake.deps, io().io)).toMatchObject({ ok: true, selection: null, providers: [], onlyWhenPicked: [{ providerId: 'openai' }] })
  })

  it("tells a phone whether voice chat here makes the waiting sound, as switched at each answer, and only for read aloud", async () => {
    let on = false
    const fake = fakeDeps({ processingCues: async () => on })
    const offer = (kind: PhoneSpeechKind) => runPhoneSpeechJob(job('options', kind), fake.deps, io().io) as Promise<PhoneSpeechOptions>
    expect((await offer('readAloud')).processingCues).toBe(false)
    on = true
    expect((await offer('readAloud')).processingCues).toBe(true)
    expect(await offer('dictation')).not.toHaveProperty('processingCues')
  })

  it('says nothing of the waiting sound to another computer, which may be too old to replace it with its own', async () => {
    const fake = fakeDeps({ processingCues: async () => false })
    const asked = (from: SpeechJobInput['from']) => runPhoneSpeechJob({ ...job('options', 'readAloud'), from }, fake.deps, io().io)
    expect(await asked({ node: 'nod_laptop', computer: true })).not.toHaveProperty('processingCues')
    expect(await asked({ node: 'nod_phone', computer: false })).toMatchObject({ processingCues: false })
  })

  it('says nothing of the waiting sound when it cannot be read here, so a phone keeps its own', async () => {
    const unreadable = fakeDeps({ processingCues: async () => { throw new Error('settings unavailable') } })
    expect(await runPhoneSpeechJob(job('options', 'readAloud'), unreadable.deps, io().io)).not.toHaveProperty('processingCues')
    expect(await runPhoneSpeechJob(job('options', 'readAloud'), fakeDeps().deps, io().io)).not.toHaveProperty('processingCues')
  })

  it('tells a phone which online models there are, and nothing a phone does not read', async () => {
    const answer = await runPhoneSpeechJob(job('options', 'readAloud'), fakeDeps().deps, io().io)
    expect(answer).toMatchObject({ ok: true, providers: [{ providerId: 'openai', providerLabel: 'OpenAI', modelId: 'tts-1', label: 'TTS 1' }] })
    expect(JSON.stringify(answer)).not.toContain('"can"')
  })

  it('says the language of a model that takes one, saves a known one, and names the online models picked here', async () => {
    const setDictationLanguage = vi.fn()
    const fake = fakeDeps({ setDictationLanguage })
    fake.setPreferences({ dictationLanguage: 'de', pickedOnline: { dictation: [{ providerId: 'openai', modelId: 'whisper-1' }, { providerId: 'openai', modelId: 'elsewhere', node: 'nod_mac' }] } })
    const offer = () => runPhoneSpeechJob(job('options', 'dictation'), fake.deps, io().io) as Promise<PhoneSpeechOptions>
    fake.deps.setDictationSelection({ source: 'local', modelId: 'whisper-small', label: 'Whisper Small' })
    expect(await offer()).toMatchObject({ language: 'de', picked: [{ providerId: 'openai', modelId: 'whisper-1' }] })
    expect((await offer()).picked).toHaveLength(1)
    fake.deps.setDictationSelection({ source: 'local', modelId: 'moonshine-base', label: 'Moonshine Base' })
    expect(await offer()).not.toHaveProperty('language')
    const configure = (language: string) => runPhoneSpeechJob(job('configure', 'readAloud', { language }), fake.deps, io().io)
    expect(await configure('fr')).toEqual({ ok: true })
    expect(await configure('auto')).toEqual({ ok: true })
    expect(await configure('xx')).toMatchObject({ ok: false, code: 'invalid' })
    expect(setDictationLanguage.mock.calls).toEqual([['fr'], ['auto']])
  })

  it('leaves out the voices, never the models, when a long list leaves no room for both in one message', async () => {
    const online = (count: number): VoiceModel[] => Array.from({ length: count }, (_, index) => ({ ...SPEAKS, providerId: 'speech-vercel', providerLabel: 'Vercel AI Gateway', modelId: `maker/a-speaking-model-${index}`, label: `Maker: A Speaking Model ${index}` }))
    const speaker = { providerId: 'speech-elevenlabs', modelId: 'eleven_v3' }
    tellVoiceAbility(speaker.providerId, speaker.modelId, speaks(Array.from({ length: 1000 }, (_, index) => ({ id: `voice_of_an_account_${index}`, name: `Voice ${index}` }))))
    const answer = async (count: number) => {
      const fake = fakeDeps({ onlineModels: async () => online(count) })
      fake.deps.setReadAloudSelection({ source: 'provider', ...speaker, label: 'Eleven v3' })
      const offer = (await runPhoneSpeechJob(job('options', 'readAloud'), fake.deps, io().io)) as PhoneSpeechOptions
      expect(JSON.stringify(offer).length).toBeLessThanOrEqual(SPEECH_HOST_MAX_MESSAGE_BYTES)
      return [offer.providers.length, offer.modelVoices?.length]
    }
    expect(await answer(20)).toEqual([20, 1000])
    expect(await answer(230)).toEqual([230, undefined])
  })

  it('offers a model that comes per language once, with room left for a long list of online models', async () => {
    const states = Object.fromEntries(['tinyasr-en', 'tinyasr-hi'].map((id) => [id, { status: 'downloaded' as const }]))
    const online = Array.from({ length: 150 }, (_, index) => ({ ...LISTENS, modelId: `maker/a-listening-model-${index}`, label: `Maker: A Listening Model ${index}` }))
    const fake = fakeDeps({ states, onlineModels: async () => online })
    fake.deps.setDictationSelection({ source: 'local', modelId: 'tinyasr-hi', label: 'TinyASR Hindi' })
    const offer = (await runPhoneSpeechJob(job('options', 'dictation'), fake.deps, io().io)) as PhoneSpeechOptions
    expect(JSON.stringify(offer).length).toBeLessThan(SPEECH_HOST_MAX_MESSAGE_BYTES)
    const family = offer.local.filter(({ languages }) => languages)
    expect(family).toMatchObject([{ id: 'tinyasr-hi', label: 'TinyASR', description: '73 languages', state: { status: 'downloaded' } }])
    const language = (name: string) => family[0]!.languages!.find((entry) => entry.language === name)
    expect(language('Hindi')).toEqual({ id: 'tinyasr-hi', language: 'Hindi', bytes: 0, state: { status: 'downloaded' } })
    // Russian came in the same file as English.
    expect(language('Russian')).toEqual({ id: 'tinyasr-ru', language: 'Russian', bytes: 0 })
    expect(language('Tamil')!.bytes).toBeGreaterThan(20e6)
    // Another computer reads every language as a model of its own again.
    expect(everyLocalModel(offer.local).map(({ id, label }) => [id, label]).sort()).toEqual(LOCAL_STT_MODELS.map(({ id, label }) => [id, label]).sort())
  })

  // A phone uses the first of `providers` by itself when no dictation model is chosen, also one installed long ago.
  it('keeps OpenRouter and added servers from being a phone\'s first dictation model by themselves', async () => {
    const online = [{ ...LISTENS, providerId: 'local-server' }, { ...LISTENS, providerId: 'openrouter' }, LISTENS]
    const fake = fakeDeps({ onlineModels: async () => online })
    const lists = async (kind: SpeechJobInput['kind']) => {
      const { providers, onlyWhenPicked } = (await runPhoneSpeechJob(job('options', kind), fake.deps, io().io)) as PhoneSpeechOptions
      return [providers, onlyWhenPicked].map((models) => models?.map((model) => model.providerId))
    }
    expect(await lists('dictation')).toEqual([['openai'], ['local-server', 'openrouter']])
    // For reading aloud a phone asks the person.
    expect(await lists('readAloud')).toEqual([['local-server', 'openrouter', 'openai'], undefined])
    // Picked by a person, on a computer or from a phone's list.
    await runPhoneSpeechJob(job('choose', 'dictation', { selection: { source: 'provider', providerId: 'openrouter', modelId: 'whisper-1' } }), fake.deps, io().io)
    expect(fake.current().dictation).toMatchObject({ providerId: 'openrouter' })
    expect(await lists('dictation')).toEqual([['local-server', 'openrouter', 'openai'], undefined])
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
    expect(synthesizeLocal.mock.calls[0][1]).toBe('# Title\n\nSome **bold** words.')
    expect(synthesizeLocal.mock.calls[0][2]).toMatchObject({ voice: 'bm_george', speed: 1.25 })
    const parts = channel.sent as PhoneSpeechAudioPart[]
    // The first clip has 2 bytes per sample plus the header, so it needs three pieces.
    expect(parts.map((part) => [part.clip, part.part, part.last])).toEqual([[0, 0, false], [0, 1, false], [0, 2, true], [1, 0, true]])
    expect(parts.every((part) => part.mimeType === 'audio/wav' && part.rate === 1)).toBe(true)
    const wav = base64ToBytes(parts[3].data)
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe('RIFF')
    expect(wav.length).toBe(44 + 4)
  })

  it('answers a piece with no words to say (a chat-only block, what one leaves, a rule, an emoji) with no clips, and speaks only what is around one', async () => {
    const synthesizeLocal = vi.fn<PhoneSpeechDeps['synthesizeLocal']>(async (_modelId, _text, options) => { await options.onClip(new Float32Array(4), 24_000) })
    const fake = fakeDeps({ synthesizeLocal, states: { 'kokoro-82m': { status: 'downloaded' } } })
    fake.deps.setReadAloudSelection({ source: 'local', modelId: 'kokoro-82m', label: 'Kokoro 82M' })
    const speak = (text: string) => runPhoneSpeechJob(job('speak', 'readAloud', { text }), fake.deps, io().io)
    for (const text of ['```chat-only\nsecret\n```', '~~~~Chat-Only\nsecret\n\n```sh\nsecret\n```\n~~~~\n', '```chat-only\nsecret, not closed', '\n<!-- -->\n\n', '\n\n', '---', '\u{1F44D}']) {
      expect(await speak(text), text).toEqual({ ok: true, clips: 0 })
    }
    expect(synthesizeLocal).not.toHaveBeenCalled()
    expect(await speak("It's in chat.\n\n```chat-only\nsecret\n```\n\nAnything else?")).toEqual({ ok: true, clips: 1 })
    expect(synthesizeLocal.mock.calls[0]![1]).toMatch(/^It's in chat\.[^]*Anything else\?$/)
    expect(synthesizeLocal.mock.calls[0]![1]).not.toMatch(/secret|chat-only/)
    // A whole reply with a rule on each side of its block: only the words around them are said.
    expect(await speak("It's in chat.\n\n---\n\n```chat-only\nsecret\n```\n\n---\n\nAnything else?")).toEqual({ ok: true, clips: 1 })
    expect(markdownToSpeechText(synthesizeLocal.mock.calls[1]![1]).replace(/\s+/g, ' ')).toBe("It's in chat. Anything else?")
    // Empty text is still refused, as before.
    expect(await speak('')).toMatchObject({ ok: false, code: 'invalid' })
  })

  it('says the place of a numbered item the phone sends on its own, as each sentence of a reply arrives', async () => {
    const synthesizeProvider = vi.fn<PhoneSpeechDeps['synthesizeProvider']>(async () => ({ audio: new Uint8Array(4), mimeType: 'audio/mpeg' }))
    const fake = fakeDeps({ synthesizeProvider })
    fake.deps.setReadAloudSelection({ source: 'provider', providerId: 'openai', modelId: 'tts-1', label: 'OpenAI' })
    for (const text of ['Do this:\n\n1. Open the door.', '\n2. Close it.', '\n3. Lock it.', '\n\n2024. It was a good year.']) {
      await runPhoneSpeechJob(job('speak', 'readAloud', { text }), fake.deps, io().io)
    }
    expect(synthesizeProvider.mock.calls.map(([request]) => request.text)).toEqual([
      'Do this. First, Open the door.', 'Second, Close it.', 'Third, Lock it.', 'two thousand twenty-four. It was a good year.'
    ])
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
      const pending = deferred<readonly VoiceModel[]>()
      const fake = fakeDeps({ onlineModels: () => pending.promise })
      const choice = { selection: { source: 'provider', providerId: 'openai', modelId: 'tts-1' } }
      const running = runPhoneSpeechJob(job('choose', 'readAloud', choice), fake.deps, io().io)
      fake.switchProfile('profile-b')
      pending.resolve([SPEAKS])
      expect(await running).toMatchObject({ ok: false, code: 'failed' })
      expect(fake.current().readAloud).toBeNull()
    })

    it('drops a choice whose job was cancelled while it waited', async () => {
      const pending = deferred<readonly VoiceModel[]>()
      const fake = fakeDeps({ onlineModels: () => pending.promise })
      const abort = new AbortController()
      const choice = { selection: { source: 'provider', providerId: 'openai', modelId: 'tts-1' } }
      const running = runPhoneSpeechJob(job('choose', 'readAloud', choice), fake.deps, io(abort.signal).io)
      abort.abort()
      pending.resolve([SPEAKS])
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
      const cancel = vi.fn()
      const listen = vi.fn(async () => ({ ...hears('hello'), finish: () => new Promise<string>(() => undefined), cancel }))
      const fake = fakeDeps({ listen, localModels: () => pending.promise })
      fake.deps.setDictationSelection({ source: 'local', modelId: 'moonshine-base', label: 'Moonshine Base' })
      const abort = new AbortController()
      const request = job('listen', 'dictation', { mimeType: 'audio/webm' })
      const running = runPhoneSpeechJob(request, fake.deps, io(abort.signal).io)
      abort.abort()
      pending.resolve([{ modelId: 'moonshine-base', state: { status: 'downloaded' } }])
      await running
      expect(listen).not.toHaveBeenCalled()

      const live = new AbortController()
      const ready = fakeDeps({ listen, states: { 'moonshine-base': { status: 'downloaded' } } })
      ready.deps.setDictationSelection({ source: 'local', modelId: 'moonshine-base', label: 'Moonshine Base' })
      void runPhoneSpeechJob(request, ready.deps, io(live.signal).io)
      await vi.waitFor(() => expect(listen).toHaveBeenCalledOnce())
      await new Promise((resolve) => setTimeout(resolve, 0))
      live.abort()
      expect(cancel).toHaveBeenCalled()
    })
  })

  describe('a recording transcribed while it arrives', () => {
    it('feeds the model each piece as the daemon hands it over and answers once the last is in', async () => {
      const pushed: number[][] = []
      let finished = false
      const fake = fakeDeps({
        states: { 'moonshine-base': { status: 'downloaded' } },
        listen: async (_selection, _mimeType, onWords) => ({
          add: (bytes) => {
            pushed.push([...bytes])
            onWords({ settled: 'heard', open: ` ${pushed.length}` })
          },
          finish: async () => ((finished = true), '  hello there  '),
          cancel: () => undefined
        })
      })
      fake.deps.setDictationSelection({ source: 'local', modelId: 'moonshine-base', label: 'Moonshine Base' })
      const answers = [
        { pieces: [bytesToBase64(new Uint8Array([1, 2]))], end: false },
        { pieces: [], end: false },
        { pieces: [bytesToBase64(new Uint8Array([3])), bytesToBase64(new Uint8Array([4, 5]))], end: true }
      ]
      const asked: number[] = []
      const { io: base, sent } = io()
      const result = await runPhoneSpeechJob(job('listen', 'dictation', { mimeType: 'audio/webm' }), fake.deps, {
        ...base,
        audio: async (from) => (asked.push(from), answers.shift()!)
      })
      expect(result).toEqual({ ok: true, text: 'hello there' })
      expect(asked).toEqual([0, 1, 1])
      expect(pushed).toEqual([[1, 2], [3], [4, 5]])
      expect(finished).toBe(true)
      expect(sent.at(-1)).toEqual({ type: 'words', settled: 'heard', open: ' 3' })
    })

    // A phone gets no message it never had; a computer's voice chat lets its reply go on by it.
    it.each([
      ['audio/pcm;rate=16000', [{ type: 'words', settled: '', open: '' }]],
      ['audio/webm', []]
    ])('says that a sound of %s held no words', async (mimeType, told) => {
      const fake = fakeDeps({ states: { 'moonshine-base': { status: 'downloaded' } }, listen: async (_selection, _mimeType, onWords) => {
        onWords(null)
        return hears('')
      } })
      fake.deps.setDictationSelection({ source: 'local', modelId: 'moonshine-base', label: 'Moonshine Base' })
      const { io: channel, sent } = io()
      expect(await runPhoneSpeechJob(job('listen', 'dictation', { mimeType }), fake.deps, channel)).toEqual({ ok: true, text: '' })
      expect(sent).toEqual(told)
    })

    it('hears it with an online model too', async () => {
      const listen = vi.fn(async () => hears('online'))
      const fake = fakeDeps({ listen })
      const whisper: DictationSelection = { source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'OpenAI · Whisper' }
      fake.deps.setDictationSelection(whisper)
      expect(await runPhoneSpeechJob(job('listen', 'dictation', { mimeType: 'audio/webm' }), fake.deps, io().io)).toEqual({ ok: true, text: 'online' })
      expect(listen).toHaveBeenCalledWith(whisper, 'audio/webm', expect.any(Function))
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
        listen: vi.fn((_node: string, _about: unknown, onWords: (words: { settled: string; open: string }) => void) => ({
          ...hears(' on the mac '),
          add: () => onWords({ settled: 'on', open: ' the' })
        })),
        name: () => 'Studio Mac'
      }
      const listen = vi.fn(async () => hears('here'))
      const synthesizeProvider = vi.fn(async () => ({ audio: new Uint8Array([1]), mimeType: 'audio/mpeg' }))
      const fake = fakeDeps({ route, listen, synthesizeProvider })
      // This computer still has models of its own; the phone uses the chosen computer instead, as this computer does.
      fake.deps.setDictationSelection({ source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'OpenAI · Whisper' })
      fake.deps.setReadAloudSelection({ source: 'provider', providerId: 'openai', modelId: 'tts-1', label: 'OpenAI · TTS 1' })
      fake.setPreferences({ dictationNode: MAC, readAloudNode: MAC })
      return { ...fake, route, calls, listen, synthesizeProvider }
    }

    it("sends the phone's recording on while it arrives, and the words back", async () => {
      const fake = routed()
      const { io: channel, sent } = io()
      expect(await runPhoneSpeechJob(fromPhone(job('listen', 'dictation', { mimeType: 'audio/webm' })), fake.deps, channel)).toEqual({ ok: true, text: 'on the mac' })
      expect(fake.route.listen).toHaveBeenCalledWith(MAC, { mimeType: 'audio/webm' }, expect.any(Function))
      expect(sent).toEqual([{ type: 'words', settled: 'on', open: ' the' }])
      expect(fake.listen).not.toHaveBeenCalled()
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

    it('refuses a phone while the chosen computer is gone and only an online model from before it is left, and serves another computer', async () => {
      const fake = routed()
      fake.setPreferences({ dictationNode: null, readAloudNode: null, gone: { dictation: MAC, readAloud: MAC }, names: { [MAC]: 'Studio Mac' } })
      const refusal = { ok: false, code: 'no_model', error: 'Studio Mac is no longer connected. Choose another model.' }
      expect(await runPhoneSpeechJob(fromPhone(job('listen', 'dictation', { mimeType: 'audio/webm' })), fake.deps, io().io)).toEqual(refusal)
      expect(await runPhoneSpeechJob(fromPhone(job('speak', 'readAloud', { text: 'Hello.' })), fake.deps, io().io)).toEqual(refusal)
      expect([fake.listen.mock.calls, fake.synthesizeProvider.mock.calls]).toEqual([[], []])
      const computer = { ...job('listen', 'dictation', { mimeType: 'audio/webm' }), from: { node: 'nod_laptop', computer: true } }
      expect(await runPhoneSpeechJob(computer, fake.deps, io().io)).toEqual({ ok: true, text: 'here' })
    })

    it('tells a phone whether a warm-up is safe where the dictation runs: here, or on the chosen computer, unless that one is older', async () => {
      const safe = async (fake: { deps: PhoneSpeechDeps }, kind: PhoneSpeechKind) =>
        ((await runPhoneSpeechJob(fromPhone(job('options', kind)), fake.deps, io().io)) as PhoneSpeechOptions).warmKeepsListening
      expect(await safe(fakeDeps(), 'dictation')).toBe(true)
      expect(await safe(fakeDeps(), 'readAloud')).toBeUndefined()
      const there = { ok: true, takesModel: true, kind: 'dictation', selection: null, providers: [], local: [] }
      expect(await safe(routed({ 'speech.options': { ...there, warmKeepsListening: true } }), 'dictation')).toBe(true)
      expect(await safe(routed({ 'speech.options': there }), 'dictation')).toBeUndefined()
    })

    it("tells a phone this computer's waiting sound, not the one of the computer that reads, and none when it cannot read its own", async () => {
      const there = { ok: true, takesModel: true, kind: 'readAloud', selection: null, providers: [], local: [], processingCues: true }
      const cues = async (fake: ReturnType<typeof routed>, kind: PhoneSpeechKind = 'readAloud') =>
        JSON.parse(JSON.stringify(await runPhoneSpeechJob(fromPhone(job('options', kind)), fake.deps, io().io))) as PhoneSpeechOptions
      let on = false
      const fake = routed({ 'speech.options': there })
      fake.deps.processingCues = async () => on
      expect((await cues(fake)).processingCues).toBe(false)
      on = true
      expect((await cues(fake)).processingCues).toBe(true)
      expect(fake.calls.map(({ node, method }) => [node, method])).toEqual([[MAC, 'speech.options'], [MAC, 'speech.options']])
      expect(await cues(routed({ 'speech.options': there }))).not.toHaveProperty('processingCues')
      expect(await cues(fake, 'dictation')).not.toHaveProperty('processingCues')
    })

    describe('a dictation warm-up passed on, which on an older computer could stop a dictation', () => {
      const safe = { ok: true, takesModel: true, warmKeepsListening: true, kind: 'dictation', selection: null, providers: [], local: [] }
      const older = { ...safe, warmKeepsListening: undefined }
      const refused = (code: string) => () => Promise.reject(Object.assign(new Error('refused'), { code }))
      const warm = (fake: { deps: PhoneSpeechDeps }, channel = io().io) => runPhoneSpeechJob(fromPhone(job('warm', 'dictation')), fake.deps, channel)
      const warmed = (fake: ReturnType<typeof routed>) => fake.calls.filter((call) => call.method === 'speech.warm').map((call) => call.node)

      it('goes only while that computer says it is safe, asked each time', async () => {
        const answers: Record<string, unknown> = { 'speech.options': safe }
        const fake = routed(answers)
        expect(await warm(fake)).toEqual({ ok: true })
        answers['speech.options'] = older
        expect(await warm(fake)).toMatchObject({ ok: false, code: 'unavailable' })
        expect(await warm(fake)).toMatchObject({ ok: false, code: 'unavailable' })
        expect(warmed(fake)).toEqual([MAC])
      })

      it.each([
        ['it does not say', older],
        ['it says something else', { ...safe, warmKeepsListening: 'yes' }],
        ['it answers nothing', () => null],
        ['it refuses', { ok: false, code: 'no_host', error: 'Mousse is not open.' }],
        ['it took the permission away', refused('computer_forbidden')],
        ['its session ended', refused('stale_generation')],
        ['it is offline', refused('computer_offline')]
      ])('is skipped with an answer when %s', async (_name, answer) => {
        const fake = routed({ 'speech.options': answer })
        expect(await warm(fake)).toMatchObject({ ok: false, code: expect.any(String) })
        expect(warmed(fake)).toEqual([])
      })

      it('goes to the computer that answered when "Run on" changes meanwhile, and the next one asks the new computer', async () => {
        const STUDIO = 'nod_studio'
        const answers: Record<string, unknown> = {}
        const fake = routed(answers)
        answers['speech.options'] = () => {
          fake.setPreferences({ dictationNode: STUDIO })
          return safe
        }
        expect(await warm(fake)).toEqual({ ok: true })
        answers['speech.options'] = older
        expect(await warm(fake)).toMatchObject({ ok: false, code: 'unavailable' })
        expect(fake.calls.map((call) => [call.node, call.method])).toEqual([[MAC, 'speech.options'], [MAC, 'speech.warm'], [STUDIO, 'speech.options']])
      })

      it('is not tried again on a computer that came back older after it said yes', async () => {
        const answers: Record<string, unknown> = { 'speech.options': safe }
        const fake = routed(answers)
        fake.setPreferences({ remoteModels: { [MAC]: { dictation: { model: { source: 'local', modelId: 'moonshine-base' }, label: 'Moonshine Base' } } } })
        answers['speech.warm'] = () => {
          answers['speech.options'] = { ...older, takesModel: undefined }
          return refused('bad_request')()
        }
        expect(await warm(fake)).toMatchObject({ ok: false, code: 'unavailable' })
        expect(warmed(fake)).toEqual([MAC])
      })

      it('is not sent once the phone left while that computer was asked', async () => {
        const left = new AbortController()
        const fake = routed({ 'speech.options': () => { left.abort(); return safe } })
        expect(await warm(fake, io(left.signal).io)).toMatchObject({ ok: false })
        expect(warmed(fake)).toEqual([])
      })

      it('holds up no reading aloud while that computer does not answer', async () => {
        const left = new AbortController()
        const fake = routed({ 'speech.options': () => new Promise(() => undefined) })
        void warm(fake, io(left.signal).io)
        expect(await runPhoneSpeechJob(fromPhone(job('speak', 'readAloud', { text: 'Hello.' })), fake.deps, io().io)).toEqual({ ok: true })
        left.abort()
      })
    })

    it('tells a phone the language of the model it asks the chosen computer for, never of the one that computer uses itself', async () => {
      const fake = routed({ 'speech.options': { ok: true, takesModel: true, local: [], providers: [], selection: { source: 'local', modelId: 'whisper-base', label: 'Whisper Base' }, language: 'fr' } })
      const asked = async (modelId: string, label: string) => {
        fake.setPreferences({ remoteModels: { [MAC]: { dictation: { model: { source: 'local', modelId }, label } } } })
        const { selection, language } = (await runPhoneSpeechJob(fromPhone(job('options', 'dictation')), fake.deps, io().io)) as PhoneSpeechOptions
        return [selection?.modelId, language]
      }
      expect(await asked('tinyasr-hi', 'TinyASR Hindi')).toEqual(['tinyasr-hi', undefined])
      expect(await asked('whisper-base', 'Whisper Base')).toEqual(['whisper-base', 'fr'])
    })

    it('sends a warm-up on to the chosen computer and words its refusal for the phone', async () => {
      const warmLocal = vi.fn()
      const fake = routed({ 'speech.warm': { ok: false, code: 'no_host', error: 'Mousse is not open.' } })
      fake.deps.warmLocal = warmLocal
      expect(await runPhoneSpeechJob(fromPhone(job('warm', 'readAloud')), fake.deps, io().io)).toMatchObject({
        ok: false,
        code: 'no_host',
        error: expect.stringContaining('Studio Mac')
      })
      expect(fake.calls).toEqual([{ node: MAC, method: 'speech.warm', params: { kind: 'readAloud' } }])
      expect(warmLocal).not.toHaveBeenCalled()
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
  })

  describe('warming up the chosen model when a phone starts voice mode', () => {
    // Inputs: kind (dictation, read aloud); choice (none, provider, local downloaded, local missing); serving on/off.
    const DICTATION_LOCAL: DictationSelection = { source: 'local', modelId: 'moonshine-base', label: 'Moonshine Base' }
    const READ_LOCAL: ReadAloudSelection = { source: 'local', modelId: 'kokoro-82m', label: 'Kokoro 82M' }

    function warmFake(states: Record<string, LocalModelStatus['state']> = { 'moonshine-base': { status: 'downloaded' }, 'kokoro-82m': { status: 'downloaded' } }) {
      const warmLocal = vi.fn<PhoneSpeechDeps['warmLocal']>()
      const download = vi.fn<PhoneSpeechDeps['download']>()
      const fake = fakeDeps({ warmLocal, download, states })
      return { ...fake, warmLocal, download }
    }

    it('starts loading the local model of that kind, with the read aloud voice, and answers at once', async () => {
      const fake = warmFake()
      fake.deps.setDictationSelection(DICTATION_LOCAL)
      fake.deps.setReadAloudSelection(READ_LOCAL)
      fake.setPreferences({ voices: { 'kokoro-82m': 'bm_george' } })
      expect(await runPhoneSpeechJob(job('warm', 'dictation'), fake.deps, io().io)).toEqual({ ok: true })
      expect(await runPhoneSpeechJob(job('warm', 'readAloud'), fake.deps, io().io)).toEqual({ ok: true })
      expect(fake.warmLocal.mock.calls).toEqual([
        ['dictation', 'moonshine-base', undefined],
        ['readAloud', 'kokoro-82m', 'bm_george']
      ])
    })

    it('has nothing to load for a provider model', async () => {
      const fake = warmFake()
      fake.deps.setReadAloudSelection({ source: 'provider', providerId: 'openai', modelId: 'tts-1', label: 'OpenAI · TTS 1' })
      expect(await runPhoneSpeechJob(job('warm', 'readAloud'), fake.deps, io().io)).toEqual({ ok: true })
      expect(fake.warmLocal).not.toHaveBeenCalled()
    })

    it('refuses without a choice, without the model on disk (never downloading it), or with serving off', async () => {
      const none = warmFake()
      expect(await runPhoneSpeechJob(job('warm', 'dictation'), none.deps, io().io)).toMatchObject({ ok: false, code: 'no_model' })

      const missing = warmFake({ 'kokoro-82m': { status: 'not-downloaded' } })
      missing.deps.setReadAloudSelection(READ_LOCAL)
      expect(await runPhoneSpeechJob(job('warm', 'readAloud'), missing.deps, io().io)).toMatchObject({ ok: false, code: 'no_model' })
      expect(missing.download).not.toHaveBeenCalled()

      const off = warmFake()
      off.deps.setDictationSelection(DICTATION_LOCAL)
      off.setPreferences({ serveRemoteSpeech: false })
      expect(await runPhoneSpeechJob(job('warm', 'dictation'), off.deps, io().io)).toMatchObject({ ok: false, code: 'unavailable' })

      expect([none, missing, off].some((fake) => fake.warmLocal.mock.calls.length > 0)).toBe(false)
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
  /**
   * The real relay and host methods between a phone's requests and this window's loop; only the models and the other
   * computer are faked. The window's local model hears every byte it is handed.
   */
  async function phoneToWindow() {
    const relay = new SpeechRelay({ now: () => Date.now(), setTimeout: (callback, ms) => {
      const timer = setTimeout(callback, ms)
      return { cancel: () => clearTimeout(timer) }
    } })
    const registry = new DomainHandlerRegistry()
    registerSpeechHostMethods(registry, () => relay)
    const window = {
      mms: {} as HandlerContext['mms'],
      globalSequence: () => 0,
      connection: { id: 'window-a', clientType: 'gui', binding: { profileId: 'default', epoch: 1 }, capabilities: new Set([NET_LOCAL_CAPABILITY]) }
    } as unknown as HandlerContext
    const request: SpeechHostRequest = (method, params) => registry.dispatch(window, method, params ?? {}) as never
    const phone = (method: string, params: Record<string, unknown>) =>
      // The caller is a phone, not another computer, so "Run on" applies to it.
      phoneSpeechMethods(relay, () => false).find((row) => row.method === method)!.handle(params, {
        id: 'rpc_phone_1',
        caller: { node: 'node_phone', user: 'user_a' },
        signal: new AbortController().signal,
        deadlineAt: Date.now() + 60_000,
        progress: () => undefined
      } as unknown as RpcContext)
    const heard: number[] = []
    const fake = fakeDeps({
      states: { 'moonshine-base': { status: 'downloaded' }, 'moonshine-tiny': { status: 'downloaded' } },
      listen: async () => ({
        add: (bytes) => void heard.push(...bytes),
        finish: async () => `heard ${heard.join(' ')}`,
        cancel: () => undefined
      })
    })
    fake.deps.setDictationSelection({ source: 'local', modelId: 'moonshine-base', label: 'Moonshine Base' })
    const stop = startPhoneSpeechHost(request, fake.deps)
    await vi.waitFor(() => expect(relay.hostAttached()).toBe(true))
    const upload = (at: number, bytes: number[], end?: true) => phone('speech.upload', { upload: 'rec_12345678', at, data: Buffer.from(bytes).toString('base64'), ...(end ? { end } : {}) })
    const listen = () => phone('speech.listen', { upload: 'rec_12345678', mimeType: 'audio/webm;codecs=opus' })
    const close = () => {
      stop()
      relay.shutdown()
    }
    return { heard, upload, listen, close }
  }

  it("transcribes a phone's recording through the daemon while it arrives", async () => {
    const run = await phoneToWindow()
    try {
      const text = run.listen()
      await run.upload(0, [1, 2])
      await run.upload(2, [3])
      // The window has the recording before it ends.
      await vi.waitFor(() => expect(run.heard).toEqual([1, 2, 3]))
      await run.upload(3, [4], true)
      expect(await text).toEqual({ ok: true, text: 'heard 1 2 3 4' })
    } finally {
      run.close()
    }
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
          return { job: { ...job('listen', 'dictation', { mimeType: 'audio/webm' }), id } } as T
        }
        if (method === 'speech.host.audio') return { pieces: [], end: true } as T
        if (method === 'speech.host.finish') finished.push(String(params?.id))
        return { active: true } as T
      }
      const transcriptions: Array<(text: string) => void> = []
      const fake = fakeDeps({
        listen: async () => ({ ...hears(''), finish: () => new Promise<string>((resolve) => transcriptions.push(resolve)) }),
        states: { [RECOMMENDED_STT_MODEL_ID]: { status: 'downloaded' } }
      })
      const model = LOCAL_STT_MODELS.find((entry) => entry.id === RECOMMENDED_STT_MODEL_ID)!
      fake.deps.setDictationSelection({ source: 'local', modelId: model.id, label: model.label })
      const signals: boolean[] = []
      const stop = startPhoneSpeechHost(request, fake.deps, (busy) => signals.push(busy))
      const announce = async (...ids: string[]) => {
        await vi.waitFor(() => expect(waits.length).toBeGreaterThan(0))
        waits.shift()!({ jobs: ids.map((id) => ({ id, op: 'listen', kind: 'dictation' })), cancelled: [] })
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

    it('refuses remote speak and listen when speech service is turned off, while settings stay readable', async () => {
      const synthesizeProvider = vi.fn(async () => ({ audio: new Uint8Array([1]), mimeType: 'audio/mpeg' }))
      const listen = vi.fn(async () => hears('hello'))
      const fake = fakeDeps({ synthesizeProvider, listen })
      fake.deps.setReadAloudSelection({ source: 'provider', providerId: 'openai', modelId: 'tts-1', label: 'OpenAI · TTS 1' })
      fake.deps.setDictationSelection({ source: 'provider', providerId: 'openai', modelId: 'whisper-1', label: 'OpenAI · Whisper' })
      fake.setPreferences({ serveRemoteSpeech: false })

      expect(await runPhoneSpeechJob(job('speak', 'readAloud', { text: 'Hello' }), fake.deps, io().io)).toMatchObject({
        ok: false,
        code: 'unavailable'
      })
      expect(
        await runPhoneSpeechJob(
          job('listen', 'dictation', { mimeType: 'audio/webm' }),
          fake.deps,
          io().io
        )
      ).toMatchObject({ ok: false, code: 'unavailable' })
      expect(synthesizeProvider).not.toHaveBeenCalled()
      expect(listen).not.toHaveBeenCalled()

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

    it('honors requested speed on speak jobs for both local and provider synthesis', async () => {
      const synthesizeLocal = vi.fn<PhoneSpeechDeps['synthesizeLocal']>(async (_modelId, _text, opts) => {
        await opts.onClip(new Float32Array(4), 24_000)
      })
      const synthesizeProvider = vi.fn(async () => ({ audio: new Uint8Array([1, 2]), mimeType: 'audio/mpeg' }))
      const fake = fakeDeps({
        synthesizeLocal,
        synthesizeProvider,
        states: { 'kokoro-82m': { status: 'downloaded' } }
      })
      fake.setPreferences({ speed: 1 })
      fake.deps.setReadAloudSelection({ source: 'local', modelId: 'kokoro-82m', label: 'Kokoro 82M' })
      await runPhoneSpeechJob(job('speak', 'readAloud', { text: 'Hello.', speed: 2.75 }), fake.deps, io().io)
      expect(synthesizeLocal).toHaveBeenCalledWith('kokoro-82m', 'Hello.', expect.objectContaining({ speed: 2.75 }))

      const providerChannel = io()
      fake.deps.setReadAloudSelection({ source: 'provider', providerId: 'openai', modelId: 'tts-1', label: 'OpenAI · TTS 1' })
      await runPhoneSpeechJob(job('speak', 'readAloud', { text: 'Hello.', speed: 3 }), fake.deps, providerChannel.io)
      expect(providerChannel.sent[0]).toMatchObject({ type: 'audio', rate: 3 })

      // Forwarding speak with speed retries once without speed if the target computer rejects speed with bad_request.
      const forwardedParams: Array<Record<string, unknown>> = []
      const routedFake = fakeDeps({
        route: {
          call: vi.fn(async (_node, _method, params: Record<string, unknown>) => {
            forwardedParams.push({ ...params })
            if ('speed' in params) throw { name: 'PlatformRequestError', code: 'bad_request', message: 'The request is malformed.' }
            return { ok: true, clips: 1 }
          }),
          listen: vi.fn(() => hears('')),
          name: () => 'Mac'
        }
      })
      routedFake.setPreferences({ readAloudNode: 'nod_mac' })
      const fwdResult = await runPhoneSpeechJob(
        { ...job('speak', 'readAloud', { text: 'Hello.', speed: 2.5 }), from: { node: 'nod_phone', computer: false } },
        routedFake.deps,
        io().io
      )
      expect(fwdResult).toEqual({ ok: true, clips: 1 })
      expect(forwardedParams).toEqual([{ text: 'Hello.', speed: 2.5 }, { text: 'Hello.' }])
    })

    it('chunks Groq Orpheus English speech at 200 characters while keeping bracket directions', async () => {
      const synthesizeProvider = vi.fn(async () => ({ audio: new Uint8Array([1, 2]), mimeType: 'audio/wav' }))
      const fake = fakeDeps({ synthesizeProvider })
      fake.deps.setReadAloudSelection({
        source: 'provider',
        providerId: 'groq',
        modelId: 'canopylabs/orpheus-v1-english',
        label: 'Groq · Orpheus'
      })
      const text = `[cheerful] ${'This is a sentence that keeps going smoothly. '.repeat(6)}`
      const result = await runPhoneSpeechJob(job('speak', 'readAloud', { text }), fake.deps, io().io)
      expect(result).toMatchObject({ ok: true })
      expect(synthesizeProvider.mock.calls.length).toBeGreaterThan(1)
      expect(synthesizeProvider.mock.calls[0]![0].text).toContain('[cheerful]')
      for (const [req] of synthesizeProvider.mock.calls) expect(req.text.length).toBeLessThanOrEqual(200)
    })
  })
})
