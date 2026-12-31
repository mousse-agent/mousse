// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { phoneSpeechMethods } from '../../src/mms/bridge/remote/speech'
import type { RpcContext } from '../../src/mms/net/contracts'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { registerSpeechHostMethods } from '../../src/mms/speech/registerSpeechHostMethods'
import { validateSpeechRemoteParams } from '../../src/mms/speech/registerSpeechRemoteMethods'
import { SpeechRelay } from '../../src/mms/speech/SpeechRelay'
import type { SpeakOptions } from '../../src/renderer/readAloud/playback'
import { PauseGate } from '../../src/renderer/readAloud/playback'
import { useComputersStore } from '../../src/renderer/lib/computers'
import { fetchRemoteSpeechOptions, remoteSpeechCall, sendRecording, speakOnRemoteComputer, warmRemoteDictation } from '../../src/renderer/speech/remoteSpeechClient'
import { useSpeechCatalogue, useVoiceChoice, voicesThere, type Catalogue, type VoiceChoice } from '../../src/renderer/speechModels/speechCatalogue'
import { DEFAULT_SPEECH_PREFERENCES, parseSpeechPreferences, useSpeechPreferences, type RemoteSpeechModel, type SpeechPreferences } from '../../src/renderer/speech/speechPreferences'
import { runPhoneSpeechJob, type PhoneSpeechDeps } from '../../src/renderer/speechRelay/phoneSpeechJobs'
import { startPhoneSpeechHost, type SpeechHostRequest } from '../../src/renderer/speechRelay/startPhoneSpeechHost'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { DictationSelection } from '../../src/shared/dictation'
import { NET_LOCAL_CAPABILITY } from '../../src/shared/net/local'
import type { ReadAloudSelection } from '../../src/shared/readAloud'
import { speaks, tellVoiceAbility } from '../../src/shared/voiceModels'
import type { PhoneSpeechKind, SpeechJobInput, SpeechRemoteProgressEvent } from '../../src/shared/speechRelay'

const STUDIO = 'node_studio'
const KOKORO: ReadAloudSelection = { source: 'local', modelId: 'kokoro-82m', label: 'Kokoro 82M' }
const MOONSHINE: DictationSelection = { source: 'local', modelId: 'moonshine-base', label: 'Moonshine Base' }
const TTS1: RemoteSpeechModel = { model: { source: 'provider', providerId: 'openai', modelId: 'tts-1' }, label: 'TTS 1' }
const TINY: RemoteSpeechModel = { model: { source: 'local', modelId: 'moonshine-tiny' }, label: 'Moonshine Tiny' }

/** The fields each version before this one took; anything else it refused as a bad request. */
const OLD_FIELDS: Record<string, string[]> = {
  'speech.options': ['kind'],
  'speech.warm': ['kind'],
  'speech.speak': ['text', 'speed']
}

/**
 * Another computer, from its Net methods to its window's loop; only its models are fakes that say what ran. Its own
 * choices are Kokoro and Moonshine Base. `old` refuses what a computer from before this change refused.
 */
function studio({ old = false } = {}) {
  const relay = new SpeechRelay({ now: () => Date.now(), setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms)
    return { cancel: () => clearTimeout(timer) }
  } })
  const registry = new DomainHandlerRegistry()
  registerSpeechHostMethods(registry, () => relay)
  const host = {
    mms: {} as HandlerContext['mms'],
    globalSequence: () => 0,
    connection: { id: 'window-a', clientType: 'gui', binding: { profileId: 'default', epoch: 1 }, capabilities: new Set([NET_LOCAL_CAPABILITY]) }
  } as unknown as HandlerContext
  const request: SpeechHostRequest = (method, params) => registry.dispatch(host, method, params ?? {}) as never
  const ran: string[] = []
  const asked: Array<{ method: string; params: Record<string, unknown> }> = []
  const refusing: { with?: (method: string, params: Record<string, unknown>) => string | false | undefined } = {}
  const setDictationSelection = vi.fn()
  const setReadAloudSelection = vi.fn()
  const preferences: SpeechPreferences = { ...DEFAULT_SPEECH_PREFERENCES, voices: { 'provider:openai:tts-1': 'nova' } }
  const deps: PhoneSpeechDeps = {
    profileId: () => 'default',
    dictationSelection: () => MOONSHINE,
    setDictationSelection,
    readAloudSelection: () => KOKORO,
    setReadAloudSelection,
    preferences: () => preferences,
    voiceFor: (_preferences, selection) => (selection.source === 'local' ? 'af_heart' : 'nova'),
    onlineModels: async (kind) => (kind === 'readAloud' ? [{ providerId: 'openai', providerLabel: 'OpenAI', modelId: 'tts-1', label: 'TTS 1' }] : []),
    localModels: async () => ['kokoro-82m', 'moonshine-base', 'moonshine-tiny'].map((modelId) => ({ modelId, state: { status: 'downloaded' as const } })),
    download: vi.fn(),
    cancelDownload: vi.fn(),
    onLocalStatus: () => () => undefined,
    listen: async (selection) => ({
      add: () => undefined,
      finish: async () => (ran.push(`heard ${selection.modelId}`), `by ${selection.modelId}`),
      cancel: () => void ran.push(`stopped ${selection.modelId}`)
    }),
    synthesizeLocal: async (modelId, _text, options) => void ran.push(`${modelId} ${options.voice}`),
    synthesizeProvider: async ({ modelId, voice }) => (ran.push(`${modelId} ${voice}`), { audio: new Uint8Array([1]), mimeType: 'audio/mpeg' }),
    warmLocal: (_kind, modelId) => void ran.push(`warm ${modelId}`)
  }
  const stop = startPhoneSpeechHost(request, deps)
  /** One request from a device over Net, as this computer admits it. */
  const net = async (method: string, params: Record<string, unknown>, progress: (data: unknown) => void = () => undefined): Promise<unknown> => {
    asked.push({ method, params })
    const refused = refusing.with?.(method, params)
    if (refused) throw Object.assign(new Error('refused'), { code: refused })
    if (old && Object.keys(params).some((field) => !OLD_FIELDS[method]!.includes(field))) throw Object.assign(new Error('bad request'), { code: 'bad_request' })
    const row = phoneSpeechMethods(relay, () => true).find((entry) => entry.method === method)!
    const answer = await row.handle(row.validate(params), {
      id: 'rpc_1',
      caller: { node: 'node_laptop', user: 'user_a' },
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 60_000,
      progress: (data: unknown) => (progress(data), Promise.resolve(true))
    } as unknown as RpcContext)
    const { takesModel: _takesModel, modelVoices: _modelVoices, ...before } = answer as Record<string, unknown>
    return old ? before : answer
  }
  return { ran, asked, net, refusing, deps, choices: [setDictationSelection, setReadAloudSelection], ready: () => vi.waitFor(() => expect(relay.hostAttached()).toBe(true)), close: () => { stop(); relay.shutdown() } }
}

const speaking = (): SpeakOptions => ({ signal: new AbortController().signal, onPlaying: vi.fn(), voice: undefined, speed: () => 1.5, pause: new PauseGate(), onLevels: vi.fn() })
/** Dictates a short recording on the studio. */
const dictate = (): Promise<string> => {
  const recording = sendRecording(STUDIO, { mimeType: 'audio/webm' }, () => undefined)
  recording.add(new Uint8Array([1, 2, 3]))
  return recording.finish()
}
const ask = (kind: PhoneSpeechKind, model: RemoteSpeechModel | null) => useSpeechPreferences.getState().setRemoteModel(STUDIO, kind, model)

let there: ReturnType<typeof studio>
async function connect(options?: { old?: boolean }) {
  there = studio(options)
  await there.ready()
  const listeners = new Set<(event: SpeechRemoteProgressEvent) => void>()
  ;(window as unknown as { mousse: unknown }).mousse = {
    speech: { onRemoteProgress: (listener: (event: SpeechRemoteProgressEvent) => void) => (listeners.add(listener), () => listeners.delete(listener)) },
    platformRequest: {
      request: (method: string, call: { node: string; requestId: string; method: string; params: Record<string, unknown> }) =>
        method === 'speech.remote.call'
          ? there.net(call.method, call.params, (data) => listeners.forEach((listener) => listener({ requestId: call.requestId, node: call.node, data } as SpeechRemoteProgressEvent)))
          : Promise.resolve({ ok: true })
    }
  }
}

/** Speakers that play every clip at once. */
class SilentAudio {
  onended: (() => void) | null = null
  pause(): void {}
  load(): void {}
  removeAttribute(): void {}
  play(): Promise<void> {
    setTimeout(() => this.onended?.(), 0)
    return Promise.resolve()
  }
}

class SilentSpeakers {
  destination = {}
  createAnalyser = () => ({ frequencyBinCount: 4, connect: () => undefined, getByteTimeDomainData: () => undefined })
  createMediaElementSource = () => ({ connect: () => undefined })
  close = () => Promise.resolve()
}

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('Audio', SilentAudio)
  vi.stubGlobal('AudioContext', SilentSpeakers)
  URL.createObjectURL = () => 'blob:clip'
  URL.revokeObjectURL = () => undefined
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  useAppStore.setState({ profileId: 'default' })
  useSpeechPreferences.setState({ profileId: 'default', preferences: { ...DEFAULT_SPEECH_PREFERENCES } })
})
afterEach(() => {
  there?.close()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('a request that names the model another computer runs', () => {
  it('runs that model and voice there, and changes neither choice there', async () => {
    await connect()
    ask('dictation', TINY)
    ask('readAloud', { ...TTS1, voice: 'onyx' })
    expect(await dictate()).toBe('by moonshine-tiny')
    await speakOnRemoteComputer(STUDIO, 'Hello.', speaking(), { retryDelays: [] })
    expect(there.ran).toEqual(['heard moonshine-tiny', 'tts-1 onyx'])
    for (const choice of there.choices) expect(choice).not.toHaveBeenCalled()
  })

  it('names a remote clone and still plays it when the host loses catalog access', async () => {
    await connect()
    const model = { source: 'provider', providerId: 'speech-elevenlabs', modelId: 'eleven_multilingual_v2' } as const
    there.deps.onlineModels = async () => [{ ...model, providerLabel: 'ElevenLabs', label: 'Multilingual v2' }]
    tellVoiceAbility(model.providerId, model.modelId, speaks([{ id: 'clone', name: 'Studio voice' }]))
    const offer = await fetchRemoteSpeechOptions(STUDIO, 'readAloud', undefined, model)
    expect(voicesThere(model, offer.modelVoices, offer.modelVoiceLabels)).toEqual([{ id: 'clone', label: 'Studio voice' }])
    tellVoiceAbility(model.providerId, model.modelId, speaks(['george']))
    ask('readAloud', { model, label: 'Multilingual v2', voice: 'clone' })
    const sent: string[] = []
    there.deps.synthesizeProvider = async ({ text, voice }) => {
      sent.push(`${voice} ${text}`)
      return { audio: new Uint8Array([1]), mimeType: 'audio/mpeg' }
    }
    await speakOnRemoteComputer(STUDIO, '[laughs] Hello.', speaking(), { retryDelays: [] })
    expect(sent).toEqual(['clone Hello.'])
  })

  it('uses the voice kept there for a model named without one, or with one it lacks', async () => {
    await connect()
    ask('readAloud', TTS1)
    await speakOnRemoteComputer(STUDIO, 'Hello.', speaking(), { retryDelays: [] })
    ask('readAloud', { ...TTS1, voice: 'gone' })
    await speakOnRemoteComputer(STUDIO, 'Hello.', speaking(), { retryDelays: [] })
    expect(there.ran).toEqual(['tts-1 nova', 'tts-1 nova'])
  })

  it('names nothing until a model is picked, and again once it is taken back, so the choice there runs', async () => {
    await connect()
    const run = async () => {
      await dictate()
      await speakOnRemoteComputer(STUDIO, 'Hello.', speaking(), { retryDelays: [] })
    }
    await run()
    ask('dictation', TINY)
    ask('readAloud', TTS1)
    ask('dictation', null)
    ask('readAloud', null)
    await run()
    const own = ['heard moonshine-base', 'kokoro-82m af_heart']
    expect(there.ran).toEqual([...own, ...own])
    expect(there.asked.some(({ params }) => 'model' in params)).toBe(false)
  })

  it('says a named model is not ready there, and never answers with another one', async () => {
    await connect()
    ask('dictation', { model: { source: 'local', modelId: 'parakeet-tdt-110m' }, label: 'Parakeet' })
    ask('readAloud', { model: { source: 'provider', providerId: 'groq', modelId: 'playai-tts' }, label: 'PlayAI' })
    await expect(dictate()).rejects.toMatchObject({ code: 'no_model', message: expect.stringContaining('does not have Parakeet ready') })
    await expect(speakOnRemoteComputer(STUDIO, 'Hello.', speaking(), { retryDelays: [] })).rejects.toMatchObject({ code: 'no_model', message: expect.stringContaining('does not have PlayAI ready') })
    expect(there.ran).toEqual([])
  })

  it.each([
    ['this computer still runs its old service', 'invalid_params', /Restart Mousse to use/],
    ['the other computer refuses the request', 'bad_request', /could not use the model picked/]
  ])('never falls back to the choice there when %s', async (_case, code, words) => {
    await connect()
    ask('dictation', TINY)
    ask('readAloud', TTS1)
    there.refusing.with = (_method, params) => 'model' in params && code
    await expect(dictate()).rejects.toThrow(/Update and restart Mousse on both/)
    await expect(speakOnRemoteComputer(STUDIO, 'Hello.', speaking(), { retryDelays: [0] })).rejects.toThrow(words)
    expect(there.ran).toEqual([])
    expect(there.asked.filter(({ method, params }) => ['speech.listen', 'speech.speak'].includes(method) && !('model' in params))).toEqual([])
  })

  it('sends nothing without the model when that computer does not say whether it takes one', async () => {
    await connect()
    ask('readAloud', TTS1)
    there.refusing.with = (method, params) => (method === 'speech.options' ? 'net_down' : 'model' in params && 'bad_request')
    await expect(speakOnRemoteComputer(STUDIO, 'Hello.', speaking(), { retryDelays: [] })).rejects.toThrow(/nothing was sent to another one/)
    expect(there.ran).toEqual([])
    expect(there.asked.filter(({ method, params }) => method !== 'speech.options' && !('model' in params))).toEqual([])
  })
})

describe('a computer from before requests named a model', () => {
  it('still reads aloud, with its own choice, and keeps the speed asked for', async () => {
    await connect({ old: true })
    ask('readAloud', { ...TTS1, voice: 'onyx' })
    // Two parts: the second no longer asks for what the first was refused.
    await speakOnRemoteComputer(STUDIO, `${'First words. '.repeat(100)}\n\n${'Second words. '.repeat(100)}`, speaking(), { retryDelays: [] })
    expect(there.ran).toEqual(['kokoro-82m af_heart', 'kokoro-82m af_heart'])
    const spoken = there.asked.filter(({ method }) => method === 'speech.speak').map(({ params }) => Object.keys(params).sort().join())
    expect(spoken).toEqual(['model,speed,text,voice', 'speed,text', 'speed,text'])
    expect(await fetchRemoteSpeechOptions(STUDIO, 'readAloud', undefined, TTS1.model)).toMatchObject({ ok: true, selection: { modelId: 'kokoro-82m' } })
  })

  it('is served as before when it is the one that asks', async () => {
    await connect()
    // Exactly what the version before sent.
    expect(await remoteSpeechCall(STUDIO, 'speech.speak', { text: 'Hello.', speed: 1.5 })).toMatchObject({ ok: true })
    expect(await remoteSpeechCall(STUDIO, 'speech.warm', { kind: 'readAloud' })).toEqual({ ok: true })
    expect(there.ran).toEqual(['kokoro-82m af_heart', 'warm kokoro-82m'])
  })
})

describe('getting the dictation model of another computer ready', () => {
  it('goes only through a service that asks that computer first: it carries a field an older service refuses', async () => {
    const calls: Array<Record<string, unknown>> = []
    ;(window as unknown as { mousse: unknown }).mousse = { platformRequest: { request: async (_method: string, call: Record<string, unknown>) => (calls.push(call), { ok: true }) } }
    warmRemoteDictation(STUDIO)
    await remoteSpeechCall(STUDIO, 'speech.warm', { kind: 'readAloud' })
    await remoteSpeechCall(STUDIO, 'speech.options', { kind: 'dictation' })
    expect(calls.map((call) => [call.method, call.asksFirst])).toEqual([['speech.warm', true], ['speech.warm', undefined], ['speech.options', undefined]])
    // What the window sends is what this service takes; one from before knows no such field.
    expect(() => validateSpeechRemoteParams('speech.remote.call', calls[0])).not.toThrow()
    expect(() => validateSpeechRemoteParams('speech.remote.call', { ...calls[0], another: true })).toThrow()
  })

  it('is called off when another computer is chosen before it went out, and by nothing else', async () => {
    const calls: Array<{ method: string; requestId: string }> = []
    let answer: (value: unknown) => void = () => undefined
    ;(window as unknown as { mousse: unknown }).mousse = {
      platformRequest: {
        request: (method: string, { requestId }: { requestId: string }) => {
          calls.push({ method, requestId })
          return method === 'speech.remote.call' ? new Promise((resolve) => (answer = resolve)) : Promise.resolve({ ok: true })
        }
      }
    }
    const change = (patch: Partial<SpeechPreferences>) => useSpeechPreferences.setState(({ preferences }) => ({ preferences: { ...preferences, ...patch } }))
    change({ dictationNode: STUDIO })
    warmRemoteDictation(STUDIO)
    change({ speed: 2 })
    expect(calls.map(({ method }) => method)).toEqual(['speech.remote.call'])
    change({ dictationNode: 'node_mac' })
    expect(calls).toEqual([calls[0], { method: 'speech.remote.cancel', requestId: calls[0]!.requestId }])
    answer({ ok: false, code: 'failed', error: 'cancelled' })
  })
})

describe('what a computer says about its models', () => {
  it('says it runs named models, and names the voices of its choice or of the model asked about', async () => {
    await connect()
    const own = await fetchRemoteSpeechOptions(STUDIO, 'readAloud')
    expect(own).toMatchObject({ takesModel: true, selection: { modelId: 'kokoro-82m' }, voice: 'af_heart' })
    expect(own.modelVoices).toContain('bm_george')
    const named = await fetchRemoteSpeechOptions(STUDIO, 'readAloud', undefined, TTS1.model)
    expect(named).toMatchObject({ selection: { modelId: 'kokoro-82m' }, voice: 'nova', modelVoices: expect.arrayContaining(['onyx']) })
    // Asked about a model that is not ready, it names no voices: its own choice's would be taken for that model's.
    const missing = await fetchRemoteSpeechOptions(STUDIO, 'readAloud', undefined, { source: 'local', modelId: 'kitten-tts-nano' })
    expect(missing).toMatchObject({ takesModel: true, selection: { modelId: 'kokoro-82m' } })
    expect([missing.voice, missing.modelVoices]).toEqual([undefined, undefined])
  })

  it('names no voices for a model an older computer cannot run: the ones it names are its own choice\'s', async () => {
    await connect({ old: true })
    expect((await fetchRemoteSpeechOptions(STUDIO, 'readAloud')).voice).toBe('af_heart')
    const offer = await fetchRemoteSpeechOptions(STUDIO, 'readAloud', undefined, TTS1.model)
    expect(offer.selection).toMatchObject({ modelId: 'kokoro-82m' })
    expect([offer.voice, offer.modelVoices]).toEqual([undefined, undefined])
  })

  it('shows the voices that computer named, and none for a server only it can ask', () => {
    const server = { source: 'provider', providerId: 'local-studio', modelId: 'speaker' } as const
    // A server of this computer's own with the same name and model: its voices are not that computer's.
    tellVoiceAbility('local-studio', 'speaker', speaks(['Mine']))
    expect(voicesThere(server, undefined)).toEqual([])
    expect(voicesThere(server, ['English (US): Ava'])).toEqual([{ id: 'English (US): Ava', label: 'English (US): Ava' }])
    expect(voicesThere({ source: 'local', modelId: 'kokoro-82m' }, undefined).length).toBeGreaterThan(1)
  })

  it('offers a voice for the model asked for there, but none on a computer that would not use it', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    useComputersStore.setState({ devices: [{ node: STUDIO, name: 'Studio', kind: 'computer', state: 'open' }] as never })
    for (const old of [false, true]) {
      await connect({ old })
      Object.assign((window as unknown as { mousse: object }).mousse, { settings: { getOptions: async () => ({}) }, readAloud: { localModels: async () => [], onLocalModelStatus: () => () => undefined }, providers: { onSnapshots: () => () => undefined } })
      ask('readAloud', { ...TTS1, voice: 'onyx' })
      useSpeechPreferences.getState().setReadAloudNode(STUDIO)
      let shown: (VoiceChoice & Pick<Catalogue, 'current'>) | undefined
      const Page = () => ((shown = { ...useVoiceChoice(), current: useSpeechCatalogue('readAloud').current }), null)
      const root = createRoot(document.createElement('div'))
      await act(async () => root.render(createElement(Page)))
      await vi.waitFor(() => expect(shown?.current?.reason ?? shown?.current?.row).toEqual(old ? expect.stringContaining('Update Mousse there') : expect.anything()))
      expect([shown?.voice, (shown?.voices.length ?? 0) > 1]).toEqual(old ? ['onyx', false] : ['onyx', true])
      act(() => root.unmount())
      there.close()
    }
  })

  it('leaves out a list of voices too long for one answer', async () => {
    await connect()
    there.deps.onlineModels = async () => ['few', 'many'].map((modelId) => ({ providerId: 'local-studio', providerLabel: 'Studio', modelId, label: modelId }))
    tellVoiceAbility('local-studio', 'few', speaks(['Ava']))
    tellVoiceAbility('local-studio', 'many', speaks(Array.from({ length: 5_000 }, (_, n) => `A voice with a long name, number ${n}`)))
    const about = (modelId: string) => fetchRemoteSpeechOptions(STUDIO, 'readAloud', undefined, { source: 'provider', providerId: 'local-studio', modelId })
    expect((await about('few')).modelVoices).toEqual(['Ava'])
    const many = await about('many')
    expect(many).toMatchObject({ ok: true, takesModel: true })
    expect(many.modelVoices).toBeUndefined()
  })

  it('takes a voice with spaces, and refuses a voice without a model or a name with control characters', () => {
    const validate = (method: string, params: unknown) => phoneSpeechMethods(new SpeechRelay({ now: () => 0, setTimeout: () => ({ cancel: () => undefined }) })).find((row) => row.method === method)!.validate(params)
    expect(validate('speech.speak', { text: 'Hi', model: TTS1.model, voice: 'English (US): Ava' })).toBeTruthy()
    for (const wrong of [{ voice: 'nova' }, { model: TTS1.model, voice: 'a\nb' }, { model: { source: 'local' } }, { model: TTS1.model, voice: '' }])
      expect(() => validate('speech.speak', { text: 'Hi', ...wrong }), JSON.stringify(wrong)).toThrow()
    expect(() => validate('speech.upload', { upload: 'rec_12345678', at: 0, data: 'AAAA', voice: 'nova' })).toThrow()
  })
})

describe('a phone of a computer that asks another one for a model ("Run on")', () => {
  /** The laptop's window: it runs speech on the studio and asks it for `mine`. */
  function laptop(mine: Partial<Record<PhoneSpeechKind, RemoteSpeechModel>>) {
    const setRemoteModel = vi.fn()
    const deps: PhoneSpeechDeps = {
      ...there.deps,
      preferences: () => ({ ...DEFAULT_SPEECH_PREFERENCES, dictationNode: STUDIO, readAloudNode: STUDIO, remoteModels: { [STUDIO]: mine } }),
      setRemoteModel,
      route: {
        call: (_node, method, params) => there.net(method, params),
        listen: sendRecording,
        name: () => 'Studio'
      }
    }
    const phone = (op: SpeechJobInput['op'], kind: PhoneSpeechKind, params: Record<string, unknown> = {}) =>
      runPhoneSpeechJob({ id: 'sj_test_job_1', op, kind, params, from: { node: 'node_phone', computer: false } }, deps, {
        signal: new AbortController().signal,
        progress: async () => true,
        audio: async () => ({ pieces: ['AAAA'], end: true })
      })
    return { phone, setRemoteModel }
  }

  it('uses the same model there, shows it as the one in use, and a model the phone names wins', async () => {
    await connect()
    const { phone } = laptop({ readAloud: { ...TTS1, voice: 'onyx' }, dictation: TINY })
    await phone('speak', 'readAloud', { text: 'Hello.' })
    expect(await phone('listen', 'dictation', { mimeType: 'audio/webm' })).toEqual({ ok: true, text: 'by moonshine-tiny' })
    await phone('speak', 'readAloud', { text: 'Hello.', model: { source: 'local', modelId: 'kokoro-82m' }, voice: 'bm_george' })
    expect(there.ran).toEqual(['tts-1 onyx', 'heard moonshine-tiny', 'kokoro-82m bm_george'])
    expect(await phone('options', 'readAloud')).toMatchObject({ ok: true, selection: { ...TTS1.model, label: 'TTS 1' }, voice: 'onyx' })
  })

  it('changes only what this computer asks for when the phone picks a model that is ready there', async () => {
    await connect()
    const { phone, setRemoteModel } = laptop({ dictation: TINY })
    expect(await phone('choose', 'dictation', { selection: { source: 'local', modelId: 'moonshine-base' } })).toMatchObject({ ok: true, selection: { modelId: 'moonshine-base' } })
    expect(setRemoteModel).toHaveBeenCalledWith(STUDIO, 'dictation', { model: { source: 'local', modelId: 'moonshine-base' }, label: expect.any(String) })
    expect(await phone('choose', 'dictation', { selection: { source: 'local', modelId: 'parakeet-tdt-110m' } })).toMatchObject({ ok: false, code: 'invalid' })
    expect(setRemoteModel).toHaveBeenCalledTimes(1)
    for (const choice of there.choices) expect(choice).not.toHaveBeenCalled()
  })

  it('lists and picks the models used there only once a person picked one, but only while this computer asks for one', async () => {
    await connect()
    const online = [['openrouter', 'OpenRouter', 'scribe'], ['openai', 'OpenAI', 'whisper-1']].map(([providerId, providerLabel, modelId]) => ({ providerId: providerId!, providerLabel: providerLabel!, modelId: modelId!, label: modelId! }))
    there.deps.dictationSelection = () => null
    there.deps.onlineModels = async () => online
    expect(await laptop({}).phone('options', 'dictation')).toMatchObject({ providers: [online[1]], onlyWhenPicked: [online[0]] })
    const { phone, setRemoteModel } = laptop({ dictation: TINY })
    const listed = (await phone('options', 'dictation')) as { providers: unknown[]; onlyWhenPicked?: unknown }
    expect([listed.providers, listed.onlyWhenPicked]).toEqual([[online[1], online[0]], undefined])
    const scribe = { source: 'provider', providerId: 'openrouter', modelId: 'scribe' }
    expect(await phone('choose', 'dictation', { selection: scribe })).toMatchObject({ ok: true })
    expect(setRemoteModel).toHaveBeenCalledWith(STUDIO, 'dictation', { model: scribe, label: 'OpenRouter · scribe' })
  })

  it('picks nothing when that computer refuses to say what it has', async () => {
    await connect()
    const { phone, setRemoteModel } = laptop({ readAloud: TTS1 })
    const net = vi.spyOn(there, 'net').mockResolvedValue({ ok: false, code: 'no_host', error: 'No window' })
    expect(await phone('choose', 'readAloud', { selection: { source: 'local', modelId: 'kokoro-82m' } })).toMatchObject({ ok: false, code: 'no_host', error: expect.stringContaining('not open on Studio') })
    expect(net.mock.calls.map(([method]) => method)).toEqual(['speech.options'])
    expect(setRemoteModel).not.toHaveBeenCalled()
  })

  it('is told, and nothing else runs or changes there, when the picked model cannot be used', async () => {
    await connect()
    const { phone, setRemoteModel } = laptop({ readAloud: TTS1, dictation: { model: { source: 'provider', providerId: 'groq', modelId: 'whisper-9' }, label: 'Whisper 9' } })
    expect(await phone('listen', 'dictation', { mimeType: 'audio/webm' })).toMatchObject({ ok: false, code: 'no_model', error: expect.stringContaining('does not have Whisper 9 ready') })
    there.refusing.with = (_method, params) => 'model' in params && 'invalid_params'
    expect(await phone('speak', 'readAloud', { text: 'Hello.' })).toMatchObject({ ok: false, error: expect.stringContaining('Restart Mousse') })
    there.refusing.with = (method, params) => (method === 'speech.options' ? 'net_down' : 'model' in params && 'bad_request')
    expect(await phone('speak', 'readAloud', { text: 'Hello.' })).toMatchObject({ ok: false, error: expect.stringContaining('nothing was sent to another one') })
    expect(await phone('choose', 'readAloud', { selection: { source: 'local', modelId: 'kokoro-82m' } })).toMatchObject({ ok: false })
    expect(there.ran).toEqual([])
    expect(setRemoteModel).not.toHaveBeenCalled()
    for (const choice of there.choices) expect(choice).not.toHaveBeenCalled()
  })

  it('still works through an older computer', async () => {
    await connect({ old: true })
    const { phone } = laptop({ readAloud: TTS1 })
    expect(await phone('speak', 'readAloud', { text: 'Hello.', speed: 2 })).toMatchObject({ ok: true })
    expect(await phone('options', 'readAloud')).toMatchObject({ ok: true, selection: { modelId: 'kokoro-82m' } })
    expect(there.ran).toEqual(['kokoro-82m af_heart'])
  })
})

describe('the saved choice', () => {
  it('survives a restart, drops what it cannot read, and is empty for settings saved by an older version', () => {
    ask('readAloud', { ...TTS1, voice: 'onyx' })
    useSpeechPreferences.setState({ profileId: null })
    useSpeechPreferences.getState().syncProfile('default')
    expect(useSpeechPreferences.getState().preferences.remoteModels).toEqual({ [STUDIO]: { readAloud: { ...TTS1, voice: 'onyx' } } })
    expect(parseSpeechPreferences({ readAloudNode: STUDIO, speed: 1.5 })).toMatchObject({ readAloudNode: STUDIO, speed: 1.5, remoteModels: {} })
    expect(parseSpeechPreferences({ remoteModels: { a: null, b: { readAloud: { model: { source: 'provider', modelId: 'x' }, label: 'X' } }, c: { dictation: TINY } } }).remoteModels).toEqual({ c: { dictation: TINY } })
  })
})
