import { withoutChatOnly } from '../../shared/chatOnly'
import {
  LOCAL_STT_MODELS,
  RECOMMENDED_STT_MODEL_ID,
  findLocalSttModel,
  type DictationSelection,
  type LocalSttModelId
} from '../../shared/dictation'
import type { DictationVocabularyTerm } from '../../shared/dictationVocabulary'
import { localModelBytes, type LocalModelManifest, type LocalModelState, type LocalModelStatus } from '../../shared/localModels'
import {
  LOCAL_TTS_MODELS,
  findLocalTtsModel,
  type LocalTtsModelId,
  type ProviderSpeechRequest,
  type ProviderSpeechResult,
  type ReadAloudSelection
} from '../../shared/readAloud'
import {
  everyLocalModel,
  PHONE_SPEECH_AUDIO_PART_BYTES,
  PHONE_SPEECH_METHODS,
  PHONE_SPEECH_PCM,
  SPEECH_HOST_MAX_MESSAGE_BYTES,
  SPEECH_SPEEDS,
  type LearnedWriting,
  type NamedSpeechModel,
  type PhoneSpeechAudioPart,
  type PhoneSpeechChoice,
  type PhoneSpeechErrorCode,
  type PhoneSpeechKind,
  type PhoneSpeechLocalModel,
  type PhoneSpeechMethod,
  type PhoneSpeechOptions,
  type PhoneSpeechProviderModel,
  type PhoneSpeechRefusal,
  type PhoneSpeechSelection,
  type PhoneSpeechWords,
  type SpeechAudioAnswer,
  type SpeechJobInput
} from '../../shared/speechRelay'
import { listsItsVoiceModels, voiceOf } from '../../shared/voiceModels'
import type { LiveWords } from '../dictation/liveWords'
import { markdownToSpeechText, speechCapabilitiesFor, splitSpeechChunks } from '../readAloud/speechText'
import { forOlderComputer, notReadyText, RemoteSpeechError } from '../speech/olderComputer'
import { DICTATION_LANGUAGES, supportsDictationLanguage, type RemoteSpeechModel, type SpeechPreferences } from '../speech/speechPreferences'
import { goneText, speechNode, speechRoute } from '../speech/speechRoute'
import { languageCount, languagePacks, packFor } from '../speechModels/languagePacks'
import { voiceAbility } from '../speechModels/voiceAbility'
import { ipcErrorMessage } from '../utils/voiceErrors'
import { base64ToBytes, bytesToBase64, encodeWav } from './audioEncoding'

/**
 * What a phone speech job needs from this window: the profile's model choices and speech
 * preferences, the local model files and the engines. The window passes the real ones; tests pass
 * fakes.
 */
export interface PhoneSpeechDeps {
  /** The profile this window shows now; the selection setters save under it. */
  profileId(): string
  dictationSelection(): DictationSelection | null
  setDictationSelection(selection: DictationSelection): void
  /** Whether a dictation model was ever chosen here (`dictationWasChosen`). */
  dictationWasChosen?(): boolean
  readAloudSelection(): ReadAloudSelection | null
  setReadAloudSelection(selection: ReadAloudSelection): void
  preferences(): SpeechPreferences
  /** The voice read aloud uses with `selection` under `preferences`. */
  voiceFor(preferences: SpeechPreferences, selection: ReadAloudSelection): string | undefined
  /** The online models offered here for `kind`. */
  onlineModels(kind: PhoneSpeechKind): Promise<readonly PhoneSpeechProviderModel[]>
  localModels(kind: PhoneSpeechKind): Promise<LocalModelStatus[]>
  download(kind: PhoneSpeechKind, modelId: string): Promise<LocalModelStatus>
  cancelDownload(kind: PhoneSpeechKind, modelId: string): Promise<unknown>
  deleteModel?(kind: PhoneSpeechKind, modelId: string): Promise<LocalModelStatus>
  setSpeed?(speed: number): void
  setVoice?(selection: ReadAloudSelection, voice: string): void
  setReduceNoise?(reduceNoise: boolean): void
  setDictationLanguage?(language: string): void
  /** Whether voice chat here makes the quiet waiting sound (`pill.voice.processingCues`, else its default), read now. */
  processingCues?(): Promise<boolean>
  onLocalStatus(kind: PhoneSpeechKind, listener: (status: LocalModelStatus) => void): () => void
  /** Turns a recording into cleaned-up text with the model in `selection` while it arrives. */
  listen(selection: DictationSelection, mimeType: string, onWords: (words: LiveWords | null) => void): Promise<ListeningDictation>
  /** Writes the names voice chat knows here in a text and in the words so far, with the `learned` ones given; `used` gets those written. */
  voiceNames?: {
    learned(): readonly DictationVocabularyTerm[]
    text(text: string, learned: readonly DictationVocabularyTerm[], used?: Set<DictationVocabularyTerm>): string
    words(words: LiveWords, learned: readonly DictationVocabularyTerm[], used?: Set<DictationVocabularyTerm>): LiveWords
  }
  /** Hands over each clip and waits for `onClip` before going on, so a slow phone holds synthesis back. */
  synthesizeLocal(
    modelId: LocalTtsModelId,
    text: string,
    options: {
      signal: AbortSignal
      voice: string | undefined
      speed: number
      listContinues: boolean
      onClip: (samples: Float32Array, sampleRate: number) => void | Promise<void>
    }
  ): Promise<void>
  synthesizeProvider(request: ProviderSpeechRequest): Promise<ProviderSpeechResult>
  /**
   * Starts loading a downloaded local model in the background and returns at once; the engine keeps it
   * loaded while idle for its usual few minutes. A failure is left for the next real request to report.
   */
  warmLocal(kind: PhoneSpeechKind, modelId: string, voice: string | undefined): void
  /** Saves which model this computer asks `node` for (`SpeechPreferences.remoteModels`). */
  setRemoteModel?(node: string, kind: PhoneSpeechKind, model: RemoteSpeechModel): void
  /** Reaches the computer chosen under "Run on"; without it every job runs in this window. */
  route?: PhoneSpeechRoute
}

/** Speech calls to another computer (`renderer/speech/remoteSpeechClient`). */
export interface PhoneSpeechRoute {
  /** One speech call on `node`; resolves with its answer, a refusal included, and throws when it could not be made. */
  call(
    node: string,
    method: PhoneSpeechMethod,
    params: Record<string, unknown>,
    options: { signal: AbortSignal; onProgress?: (data: unknown) => void }
  ): Promise<unknown>
  /** Sends a recording to `node` while it arrives here; a refusal there rejects `finish` with an error with its `code`. */
  listen(node: string, about: { mimeType: string; model?: PhoneSpeechChoice }, onWords: (words: LiveWords) => void): ListeningDictation
  /** What `node` is called, for messages. */
  name(node: string): string
}

/** A recording being transcribed while it arrives: `add` takes its bytes in order, `finish` gives the text once all are in. */
export interface ListeningDictation {
  add(bytes: Uint8Array): void
  finish(): Promise<string>
  cancel(): void
}

export interface PhoneSpeechIo {
  signal: AbortSignal
  /** Sends progress to the phone; resolves false once the phone stopped listening. */
  progress(data: unknown): Promise<boolean>
  /** A `listen` job's recording from piece `from` on (`speech.host.audio`). */
  audio?(from: number): Promise<SpeechAudioAnswer>
}

/** Download progress is sent at most this often, plus every state change. */
const DOWNLOAD_PROGRESS_MS = 250

const refuse = (code: PhoneSpeechErrorCode, error: string): PhoneSpeechRefusal => ({ ok: false, code, error })
const cancelled = (): PhoneSpeechRefusal => refuse('failed', 'The request was cancelled.')

/**
 * Sends progress one message at a time without holding the job up: while a send is out, newer
 * messages replace each other and only the latest goes next. For messages that each say where
 * things stand, like the text so far or a download state. `as` shapes one as it goes, not while it waits.
 */
function latestOnly(io: PhoneSpeechIo, as: (data: unknown) => unknown = (data) => data): (data: unknown) => void {
  let sending = false
  let next: { data: unknown } | null = null
  const pump = async (): Promise<void> => {
    sending = true
    try {
      while (next) {
        const { data } = next
        next = null
        if (io.signal.aborted || !(await io.progress(as(data)))) return
      }
    } finally {
      sending = false
      next = null
    }
  }
  return (data) => {
    next = { data }
    if (!sending) void pump()
  }
}

function localManifests(kind: PhoneSpeechKind): readonly LocalModelManifest[] {
  return kind === 'dictation' ? LOCAL_STT_MODELS : LOCAL_TTS_MODELS
}

function selectionOf(kind: PhoneSpeechKind, deps: PhoneSpeechDeps): DictationSelection | ReadAloudSelection | null {
  return kind === 'dictation' ? deps.dictationSelection() : deps.readAloudSelection()
}

async function localStates(kind: PhoneSpeechKind, deps: PhoneSpeechDeps): Promise<Map<string, LocalModelState>> {
  const statuses = await deps.localModels(kind).catch(() => [] as LocalModelStatus[])
  return new Map(statuses.map((status) => [status.modelId, status.state]))
}

function publicSelection(selection: DictationSelection | ReadAloudSelection | null): PhoneSpeechSelection | null {
  if (!selection) return null
  return selection.source === 'provider'
    ? { source: 'provider', providerId: selection.providerId, modelId: selection.modelId, label: selection.label }
    : { source: 'local', modelId: selection.modelId, label: selection.label }
}

/** Read aloud only: this computer's waiting sound switch for a phone's voice chat; undefined when it cannot be read. */
async function waitingSound(kind: PhoneSpeechKind, deps: PhoneSpeechDeps): Promise<boolean | undefined> {
  if (kind !== 'readAloud' || !deps.processingCues) return undefined
  const on = await deps.processingCues().catch(() => undefined)
  return typeof on === 'boolean' ? on : undefined
}

/** This computer's downloadable models; one that comes per language is listed once, as its languages take little room. */
function localOffer(kind: PhoneSpeechKind, states: ReadonlyMap<string, LocalModelState>, used: string | undefined): PhoneSpeechLocalModel[] {
  const manifests = localManifests(kind)
  const stateOf = (id: string): LocalModelState => states.get(id) ?? { status: 'not-downloaded' }
  const firsts = manifests.filter(({ pack }, index) => !pack || manifests.findIndex((other) => other.pack?.of === pack.of) === index)
  return firsts.map((first) => {
    const packs = first.pack && languagePacks(manifests, first.pack.of, stateOf)
    const shown = packs && packFor(packs, used)
    const model = manifests.find(({ id }) => id === shown?.id) ?? first
    return {
      id: model.id,
      label: model.pack?.name ?? model.label,
      description: packs ? `${languageCount(packs)} languages` : model.description,
      parameters: model.parameters,
      license: model.license,
      homepage: model.homepage,
      bytes: localModelBytes(model),
      state: stateOf(model.id),
      // Lets a phone pick a first model by the same rule as this computer (dictation/firstModel.ts).
      ...(kind === 'dictation' && model.id === RECOMMENDED_STT_MODEL_ID ? { recommended: true as const } : {}),
      ...(packs ? { languages: packs.map(({ id, language, bytes, state }) => ({ id, language, bytes, ...(state.status === 'not-downloaded' ? {} : { state }) })) } : {})
    }
  })
}

async function options(job: SpeechJobInput, deps: PhoneSpeechDeps): Promise<PhoneSpeechOptions> {
  const { kind } = job
  // Only a phone hears it: a computer that predates it would pass it on as its own to the phone that asked it.
  const forPhone = !job.from?.computer
  const [online, states, processingCues] = await Promise.all([
    deps.onlineModels(kind).catch(() => []),
    localStates(kind, deps),
    forPhone ? waitingSound(kind, deps) : undefined
  ])
  const selection = selectionOf(kind, deps)
  const local = localOffer(kind, states, selection?.source === 'local' ? selection.modelId : undefined)
  const preferences = deps.preferences()
  const asked = kind === 'readAloud' && job.params.model ? await chosenModel('readAloud', job, deps) : selection
  const speaker = kind === 'readAloud' && asked && !('ok' in asked) ? (asked as ReadAloudSelection) : null
  const voice = speaker ? deps.voiceFor(preferences, speaker) : undefined
  const voices = speaker ? voiceAbility(speaker).speak?.voices ?? [] : []
  const voiceIds = voices.map((entry) => entry.id)
  const labels = speaker?.source === 'provider' && speaker.providerId === 'speech-elevenlabs' ? voices.map((entry) => entry.label) : undefined
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length
  const idBytes = bytes(voiceIds)
  const offered = online.map(({ providerId, providerLabel, modelId, label }) => ({ providerId, providerLabel, modelId, label }))
  // Only dictation has a first model a phone picks by itself; for reading aloud it asks the person.
  // After the chosen one was deleted, or the computer it is on was unpaired, it picks no online model by itself either (dictation/firstModel.ts).
  const apart = kind === 'dictation' && !selection ? offered.filter((model) => preferences.gone.dictation || deps.dictationWasChosen?.() || listsItsVoiceModels(model.providerId)) : []
  const picked = (preferences.pickedOnline[kind] ?? []).flatMap(({ node, providerId, modelId }) => (node ? [] : [{ providerId, modelId }]))
  const answer: PhoneSpeechOptions = {
    ok: true,
    takesModel: true,
    kind,
    selection: publicSelection(selection),
    ...(speechNode(kind, preferences, selection) ? { runsElsewhere: true as const } : {}),
    ...(voice ? { voice } : {}),
    ...(kind === 'readAloud'
      ? { speed: preferences.speed, voices: { ...preferences.voices }, ...(processingCues === undefined ? {} : { processingCues }) }
      : { reduceNoise: false, warmKeepsListening: true as const, takesVoice: true as const, ...(supportsDictationLanguage(selection) ? { language: preferences.dictationLanguage } : {}) }),
    ...(picked.length > 0 ? { picked } : {}),
    serveRemoteSpeech: preferences.serveRemoteSpeech,
    providers: offered.filter((model) => !apart.includes(model)),
    ...(apart.length > 0 ? { onlyWhenPicked: apart } : {}),
    local
  }
  // The voices go along as far as the models leave room for them in one message.
  const room = SPEECH_HOST_MAX_MESSAGE_BYTES - 1024 - bytes(answer)
  return {
    ...answer,
    ...(voiceIds.length && idBytes <= room ? { modelVoices: voiceIds } : {}),
    ...(labels?.length && idBytes + bytes(labels) <= room ? { modelVoiceLabels: labels } : {})
  }
}

/** Saves a choice the phone made, under the same rules as the desktop chooser. */
async function choose(
  kind: PhoneSpeechKind,
  choice: Record<string, unknown>,
  deps: PhoneSpeechDeps,
  io: PhoneSpeechIo,
  profileId: string
): Promise<unknown> {
  // The window can switch profile while a lookup is out, and the setters save under the profile it
  // shows by then. The choice belongs to the profile that took the job, so it is dropped otherwise.
  const switched = (): PhoneSpeechRefusal | null =>
    io.signal.aborted || deps.profileId() !== profileId
      ? refuse('failed', 'This window switched profiles before the choice was saved.')
      : null
  if (choice.source === 'provider') {
    const online = await deps.onlineModels(kind)
    const dropped = switched()
    if (dropped) return dropped
    const model = online.find((entry) => entry.providerId === choice.providerId && entry.modelId === choice.modelId)
    if (!model) return refuse('invalid', 'That model is no longer offered by the providers on this computer.')
    const selection = { source: 'provider' as const, providerId: model.providerId, modelId: model.modelId, label: `${model.providerLabel} · ${model.label}` }
    if (kind === 'dictation') deps.setDictationSelection(selection)
    else deps.setReadAloudSelection(selection)
    return { ok: true, selection: publicSelection(selection) }
  }
  const modelId = String(choice.modelId)
  const manifest = kind === 'dictation' ? findLocalSttModel(modelId) : findLocalTtsModel(modelId)
  if (!manifest) return refuse('invalid', 'This computer does not offer that model.')
  const states = await localStates(kind, deps)
  const dropped = switched()
  if (dropped) return dropped
  if (states.get(manifest.id)?.status !== 'downloaded')
    return refuse('unavailable', `${manifest.label} is not downloaded on this computer yet.`)
  if (kind === 'dictation') {
    const selection: DictationSelection = { source: 'local', modelId: manifest.id as LocalSttModelId, label: manifest.label }
    deps.setDictationSelection(selection)
    return { ok: true, selection: publicSelection(selection) }
  }
  const selection: ReadAloudSelection = { source: 'local', modelId: manifest.id as LocalTtsModelId, label: manifest.label }
  deps.setReadAloudSelection(selection)
  return { ok: true, selection: publicSelection(selection) }
}

async function download(kind: PhoneSpeechKind, modelId: string, deps: PhoneSpeechDeps, io: PhoneSpeechIo): Promise<unknown> {
  const manifest = localManifests(kind).find((model) => model.id === modelId)
  if (!manifest) return refuse('invalid', 'This computer does not offer that model.')
  const current = (await localStates(kind, deps)).get(modelId)
  if (io.signal.aborted) return cancelled()
  if (current?.status === 'downloaded') return { ok: true, state: current }
  const notify = latestOnly(io)
  let lastSent = 0
  let lastStatus = ''
  const unsubscribe = deps.onLocalStatus(kind, (status) => {
    if (status.modelId !== modelId) return
    const now = Date.now()
    if (status.state.status === lastStatus && now - lastSent < DOWNLOAD_PROGRESS_MS) return
    lastSent = now
    lastStatus = status.state.status
    notify({ type: 'status', state: status.state })
  })
  // A download already running here (started in Settings, or for another device) is joined, not owned: a request
  // that stops only stops following it. One this request started is cancelled with it.
  const startedHere = current?.status !== 'downloading'
  let stopFollowing: () => void = () => undefined
  const stopped = new Promise<null>((resolve) => (stopFollowing = () => resolve(null)))
  const onAbort = (): void => {
    if (startedHere) void deps.cancelDownload(kind, modelId).catch(() => undefined)
    else stopFollowing()
  }
  io.signal.addEventListener('abort', onAbort, { once: true })
  try {
    const running = deps.download(kind, modelId)
    running.catch(() => undefined)
    const status = await Promise.race([running, stopped])
    if (!status) return cancelled()
    if (status.state.status === 'error') return refuse('failed', status.state.message)
    if (status.state.status !== 'downloaded') return refuse('failed', 'The download stopped before it finished.')
    return { ok: true, state: status.state }
  } catch (error) {
    return refuse('failed', ipcErrorMessage(error) || 'The download failed.')
  } finally {
    unsubscribe()
    io.signal.removeEventListener('abort', onAbort)
  }
}

async function cancelDownload(kind: PhoneSpeechKind, modelId: string, deps: PhoneSpeechDeps): Promise<unknown> {
  const manifest = localManifests(kind).find((model) => model.id === modelId)
  if (!manifest) return refuse('invalid', 'This computer does not offer that model.')
  await deps.cancelDownload(kind, modelId)
  const state = (await localStates(kind, deps)).get(modelId) ?? { status: 'not-downloaded' as const }
  return { ok: true, state }
}

async function deleteModel(
  kind: PhoneSpeechKind,
  modelId: string,
  deps: PhoneSpeechDeps,
  io: PhoneSpeechIo,
  profileId: string
): Promise<unknown> {
  const manifest = localManifests(kind).find((model) => model.id === modelId)
  if (!manifest) return refuse('invalid', 'This computer does not offer that model.')
  if (!deps.deleteModel) return refuse('unavailable', 'Deleting models remotely is not supported on this computer.')
  if (io.signal.aborted || deps.profileId() !== profileId)
    return refuse('failed', 'This window switched profiles before the model was deleted.')
  try {
    const status = await deps.deleteModel(kind, modelId)
    return { ok: true, state: status.state, selection: publicSelection(selectionOf(kind, deps)) }
  } catch (error) {
    return refuse('failed', ipcErrorMessage(error) || 'Could not delete the model.')
  }
}

function configure(
  params: Record<string, unknown>,
  deps: PhoneSpeechDeps,
  io: PhoneSpeechIo,
  profileId: string
): unknown {
  if (io.signal.aborted || deps.profileId() !== profileId)
    return refuse('failed', 'This window switched profiles before the settings were saved.')
  if (params.speed !== undefined) {
    if (typeof params.speed !== 'number' || !(SPEECH_SPEEDS as readonly number[]).includes(params.speed))
      return refuse('invalid', 'Unsupported playback speed.')
    deps.setSpeed?.(params.speed)
  }
  if (params.voice !== undefined) {
    const entry = params.voice as { selection?: Record<string, unknown>; voice?: unknown }
    const voice = typeof entry.voice === 'string' ? entry.voice : ''
    const sel = entry.selection
    if (!sel || !voice) return refuse('invalid', 'A model and voice are required.')
    const modelId = String(sel.modelId ?? '')
    const has = (model: ReadAloudSelection): boolean => voiceAbility(model).speak?.voices.some((entry) => entry.id === voice) ?? false
    if (sel.source === 'local') {
      const model = findLocalTtsModel(modelId)
      const selection = model && { source: 'local' as const, modelId: model.id, label: model.label }
      if (!selection || !has(selection)) return refuse('invalid', 'This computer does not offer that voice for the selected model.')
      deps.setVoice?.(selection, voice)
    } else if (sel.source === 'provider') {
      const selection = { source: 'provider' as const, providerId: String(sel.providerId ?? ''), modelId, label: modelId }
      if (!has(selection)) return refuse('invalid', 'That voice is not offered for the selected provider model.')
      deps.setVoice?.(selection, voice)
    } else {
      return refuse('invalid', 'Unknown model source for voice.')
    }
  }
  if (params.reduceNoise !== undefined) {
    if (typeof params.reduceNoise !== 'boolean') return refuse('invalid', 'Invalid noise reduction value.')
    deps.setReduceNoise?.(params.reduceNoise)
  }
  if (params.language !== undefined) {
    if (params.language !== 'auto' && !DICTATION_LANGUAGES.includes(params.language as string)) return refuse('invalid', 'Unsupported language.')
    deps.setDictationLanguage?.(params.language as string)
  }
  return { ok: true }
}

const SERVICE_DISABLED_MESSAGE = 'Speech service is turned off on this computer. Turn it on under Settings, Speech.'

/** Fails when a local model in use is not on disk; the chooser can then offer another. */
async function localModelReady(kind: PhoneSpeechKind, selection: DictationSelection | ReadAloudSelection, deps: PhoneSpeechDeps): Promise<PhoneSpeechRefusal | null> {
  if (selection.source !== 'local') return null
  if ((await localStates(kind, deps)).get(selection.modelId)?.status === 'downloaded') return null
  return refuse('no_model', `${selection.label} is not downloaded on this computer. Choose a model or download it again.`)
}

type ChosenModel<K extends PhoneSpeechKind> = K extends 'dictation' ? DictationSelection : ReadAloudSelection

/**
 * The model a job runs with: the one it names (`NamedSpeechModel`), or this computer's own choice. A named model that
 * is not offered or not downloaded here is refused, never replaced: other words or another voice than asked for would
 * come back with no sign of it.
 */
async function chosenModel<K extends PhoneSpeechKind>(kind: K, job: SpeechJobInput, deps: PhoneSpeechDeps): Promise<ChosenModel<K> | PhoneSpeechRefusal> {
  const named = job.params.model as PhoneSpeechChoice | undefined
  if (!named) {
    const selection = selectionOf(kind, deps)
    if (!selection) return refuse('no_model', `No ${kind === 'dictation' ? 'dictation model' : 'read aloud voice'} is chosen on this computer yet.`)
    // A phone uses what this computer uses, which is nothing while the computer chosen here is gone. Another computer always gets this one's own model.
    const preferences = deps.preferences()
    if (job.from && !job.from.computer && !speechRoute(kind, preferences, selection)) return refuse('no_model', goneText(preferences.names[preferences.gone[kind]!]))
    return (await localModelReady(kind, selection, deps)) ?? (selection as ChosenModel<K>)
  }
  if (named.source === 'provider') {
    const model = (await deps.onlineModels(kind)).find((entry) => entry.providerId === named.providerId && entry.modelId === named.modelId)
    if (model) return { ...named, label: model.label } as ChosenModel<K>
  }
  const manifest = named.source === 'local' ? localManifests(kind).find((model) => model.id === named.modelId) : undefined
  if (manifest && (await localStates(kind, deps)).get(manifest.id)?.status === 'downloaded')
    return { source: 'local', modelId: manifest.id, label: manifest.label } as ChosenModel<K>
  return refuse('no_model', notReadyText(manifest?.label ?? named.modelId))
}

/**
 * What `write` makes with the learned names, and beside it, where they changed it, the names in it and the same without
 * them. Without them alone when both do not fit in one message.
 */
function withLearned<T extends object>(names: readonly DictationVocabularyTerm[], write: (learned: readonly DictationVocabularyTerm[], used?: Set<DictationVocabularyTerm>) => T): T & { learned?: LearnedWriting } {
  const used = new Set<DictationVocabularyTerm>()
  const written = write(names, used)
  const without = write([])
  if (JSON.stringify(written) === JSON.stringify(without)) return written
  const both = { ...written, learned: { names: [...used], without: without as Record<string, string> } }
  return new TextEncoder().encode(JSON.stringify(both)).length > SPEECH_HOST_MAX_MESSAGE_BYTES - 1024 ? without : both
}

/** Turns the other device's recording into text while it still sends it, here or on the computer chosen under "Run on". */
async function listen(
  io: PhoneSpeechIo,
  start: (onWords: (words: LiveWords | null) => void) => ListeningDictation | Promise<ListeningDictation>,
  mimeType: string,
  /** Writes voice chat's names, for a recording of voice chat; absent for dictation. */
  names?: PhoneSpeechDeps['voiceNames']
): Promise<unknown> {
  const notify = latestOnly(io, (words) => ({ type: 'words', ...(names ? withLearned(names.learned(), (learned, used) => names.words(words as LiveWords, learned, used)) : (words as LiveWords)) }) satisfies PhoneSpeechWords)
  // Another computer is also told that a sound held no words: a reply its voice chat paused for it plays on. A phone is not.
  const nothing = mimeType === PHONE_SPEECH_PCM ? { settled: '', open: '' } : null
  const listening = await start((words) => { if (words ?? nothing) notify(words ?? nothing) })
  const stop = (): void => listening.cancel()
  io.signal.addEventListener('abort', stop, { once: true })
  try {
    for (let next = 0, end = false; !end; ) {
      const answer = await io.audio!(next)
      if (io.signal.aborted) return cancelled()
      for (const piece of answer.pieces) listening.add(base64ToBytes(piece))
      next += answer.pieces.length
      end = answer.end
    }
    const heard = await listening.finish()
    if (io.signal.aborted) return cancelled()
    return { ok: true, ...(names ? withLearned(names.learned(), (learned, used) => ({ text: names.text(heard, learned, used).trim() })) : { text: heard.trim() }) }
  } catch (error) {
    stop()
    throw error
  } finally {
    io.signal.removeEventListener('abort', stop)
  }
}

async function listenHere(job: SpeechJobInput, deps: PhoneSpeechDeps, io: PhoneSpeechIo): Promise<unknown> {
  if (deps.preferences().serveRemoteSpeech === false) return refuse('unavailable', SERVICE_DISABLED_MESSAGE)
  const selection = await chosenModel('dictation', job, deps)
  if ('ok' in selection) return selection
  if (io.signal.aborted) return cancelled()
  try {
    return await listen(io, (onWords) => deps.listen(selection, String(job.params.mimeType), onWords), String(job.params.mimeType), job.params.voice === true ? deps.voiceNames : undefined)
  } catch (error) {
    return io.signal.aborted ? cancelled() : refuse('failed', ipcErrorMessage(error) || 'Dictation failed on the computer.')
  }
}

/** Streams one clip of audio to the phone in pieces; false once the phone stopped listening. */
async function sendClip(io: PhoneSpeechIo, clip: number, bytes: Uint8Array, mimeType: string, rate: number): Promise<boolean> {
  const parts = Math.max(1, Math.ceil(bytes.length / PHONE_SPEECH_AUDIO_PART_BYTES))
  for (let part = 0; part < parts; part += 1) {
    if (io.signal.aborted) return false
    const data = bytesToBase64(bytes.subarray(part * PHONE_SPEECH_AUDIO_PART_BYTES, (part + 1) * PHONE_SPEECH_AUDIO_PART_BYTES))
    const message: PhoneSpeechAudioPart = { type: 'audio', clip, part, last: part === parts - 1, mimeType, rate, data }
    if (!(await io.progress(message))) return false
  }
  return true
}

/** The voice a job names, when the model has it. */
function askedVoice(job: SpeechJobInput, selection: ReadAloudSelection): string | undefined {
  const asked = typeof job.params.voice === 'string' ? job.params.voice : undefined
  const { speak } = voiceAbility(selection)
  return speak && asked !== undefined && voiceOf(speak, asked, selection.source === 'provider' ? selection.providerId : undefined) === asked ? asked : undefined
}

async function speak(job: SpeechJobInput, deps: PhoneSpeechDeps, io: PhoneSpeechIo): Promise<unknown> {
  if (deps.preferences().serveRemoteSpeech === false) return refuse('unavailable', SERVICE_DISABLED_MESSAGE)
  const selection = await chosenModel('readAloud', job, deps)
  if ('ok' in selection) return selection
  if (io.signal.aborted) return cancelled()
  const asked = String(job.params.text ?? '')
  const rawText = withoutChatOnly(asked)
  // The phone sends a reply sentence by sentence, so "2. Close it." comes without the item before it.
  const text = markdownToSpeechText(rawText, { capabilities: speechCapabilitiesFor(selection), listContinues: true })
  if (!text) {
    // A piece of a reply with no words to say (`chat-only` text, what is left where a block was, a rule, an emoji): a
    // refusal would end the voice of the phone's whole reply.
    return asked ? { ok: true, clips: 0 } : refuse('invalid', 'There is nothing to read aloud in this message.')
  }
  const preferences = deps.preferences()
  const requestedSpeed = typeof job.params.speed === 'number' && (SPEECH_SPEEDS as readonly number[]).includes(job.params.speed) ? job.params.speed : undefined
  const speed = requestedSpeed ?? preferences.speed
  const voice = askedVoice(job, selection) ?? deps.voiceFor(preferences, selection)
  const stop = new AbortController()
  const onAbort = (): void => stop.abort()
  io.signal.addEventListener('abort', onAbort, { once: true })
  let clips = 0
  // Each clip is sent before the next is handed over, so audio waits in memory for the phone no
  // more than one clip plus the few the engine voices ahead.
  const send = async (bytes: Uint8Array, mimeType: string, rate: number): Promise<void> => {
    const clip = clips++
    if (stop.signal.aborted) return
    if (!(await sendClip(io, clip, bytes, mimeType, rate))) stop.abort()
  }
  try {
    if (selection.source === 'local') {
      await deps.synthesizeLocal(selection.modelId, rawText, {
        signal: stop.signal,
        voice,
        speed,
        listContinues: true,
        onClip: (samples, sampleRate) => send(encodeWav(samples, sampleRate), 'audio/wav', 1)
      })
    } else {
      const chunks = splitSpeechChunks(text, voiceAbility(selection).speak?.maxChars ?? text.length)
      // The next chunk is requested while this one is sent; never more than one ahead.
      const request = (index: number): Promise<ProviderSpeechResult> | null => {
        if (index >= chunks.length || stop.signal.aborted) return null
        const pending = deps.synthesizeProvider({ providerId: selection.providerId, modelId: selection.modelId, text: chunks[index], voice })
        pending.catch(() => undefined)
        return pending
      }
      let current = request(0)
      for (let index = 0; current && !stop.signal.aborted; index += 1) {
        const result = await current
        current = request(index + 1)
        await send(result.audio, result.mimeType, speed)
      }
    }
    return { ok: true, clips }
  } catch (error) {
    stop.abort()
    return refuse('failed', ipcErrorMessage(error) || 'Read aloud failed on the computer.')
  } finally {
    io.signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Loads the local model the phone will use now, so the phone's first turn of voice mode does not wait for it.
 * Answers as soon as loading has started. A provider model has nothing to load; nothing is downloaded.
 */
async function warm(job: SpeechJobInput, deps: PhoneSpeechDeps): Promise<unknown> {
  if (deps.preferences().serveRemoteSpeech === false) return refuse('unavailable', SERVICE_DISABLED_MESSAGE)
  const { kind } = job
  const selection = await chosenModel(kind, job, deps)
  if ('ok' in selection) return selection
  if (selection.source !== 'local') return { ok: true }
  const speaker = kind === 'readAloud' ? (selection as ReadAloudSelection) : null
  const voice = speaker ? (askedVoice(job, speaker) ?? deps.voiceFor(deps.preferences(), speaker)) : undefined
  deps.warmLocal(kind, selection.modelId, voice)
  return { ok: true }
}

const REFUSAL_CODES: ReadonlySet<string> = new Set<PhoneSpeechErrorCode>(['no_host', 'no_model', 'unavailable', 'invalid', 'busy', 'failed'])

/**
 * The computer a phone's request goes to instead of this window: the one chosen under "Run on" for
 * its kind, so the phone uses what this computer uses. Only a phone's: another computer's request is
 * served here with this computer's own model (as before), so a request is sent on at most once and
 * two computers that run speech on each other never pass one back and forth. Changing settings stays
 * here.
 */
function forwardNode(job: SpeechJobInput, deps: PhoneSpeechDeps): string | null {
  if (!deps.route || job.op === 'configure' || !job.from || job.from.computer) return null
  const preferences = deps.preferences()
  const node = job.kind === 'dictation' ? preferences.dictationNode : preferences.readAloudNode
  return node && node !== job.from.node ? node : null
}

/** A refusal from the other computer, worded for a phone that asked this one. */
function forwardedRefusal(refusal: PhoneSpeechRefusal, name: string, kind: PhoneSpeechKind): PhoneSpeechRefusal {
  if (refusal.code !== 'no_host') return refusal
  const feature = kind === 'dictation' ? 'dictation' : 'read aloud'
  return refuse('no_host', `Mousse is not open on ${name}, which runs ${feature} for this computer. Open it there.`)
}

/** A refusal answer (`{ ok: false, code, error }`), or a thrown `RemoteSpeechError`, as a refusal; null for anything else. */
function refusalOf(value: unknown): PhoneSpeechRefusal | null {
  if (!value || typeof value !== 'object') return null
  const { ok, code, error } = value as Record<string, unknown>
  if (typeof code !== 'string' || !REFUSAL_CODES.has(code)) return null
  const message = value instanceof Error ? value.message : ok === false ? error : null
  if (typeof message !== 'string') return null
  return refuse(code as PhoneSpeechErrorCode, message || 'The computer could not do that.')
}

/**
 * The model to ask `node` for on a phone's behalf: the one the phone names, else the one this computer asks it for, so
 * the phone uses what this computer uses. Undefined for that computer's own choice.
 */
function namedFor(job: SpeechJobInput, mine: RemoteSpeechModel | undefined): NamedSpeechModel | undefined {
  const model = job.params.model as PhoneSpeechChoice | undefined
  const { voice } = model ? job.params : (mine ?? {})
  const asked = model ?? mine?.model
  return asked && { model: asked, ...(typeof voice === 'string' ? { voice } : {}) }
}

/** A phone's choice while this computer asks `node` for a model by name: that name changes, not the choice made there. */
function chooseThere(choice: PhoneSpeechChoice, offer: PhoneSpeechOptions): RemoteSpeechModel | null {
  if (choice.source === 'local') {
    const model = everyLocalModel(offer.local).find((entry) => entry.id === choice.modelId && entry.state.status === 'downloaded')
    return model ? { model: choice, label: model.label } : null
  }
  const model = [...offer.providers, ...(offer.onlyWhenPicked ?? [])].find((entry) => entry.providerId === choice.providerId && entry.modelId === choice.modelId)
  return model ? { model: choice, label: `${model.providerLabel} · ${model.label}` } : null
}

/** Runs a phone's job on the computer chosen under "Run on" and returns that computer's answer. */
async function forward(job: SpeechJobInput, node: string, deps: PhoneSpeechDeps, io: PhoneSpeechIo, profileId: string): Promise<unknown> {
  // This computer's "Serve speech" switch covers only its own models; the computer chosen under "Run on" decides for itself.
  const route = deps.route!
  const name = route.name(node)
  const stop = new AbortController()
  const onAbort = (): void => stop.abort()
  io.signal.addEventListener('abort', onAbort, { once: true })
  let answeredAny = false
  const readOffer = async (): Promise<Partial<PhoneSpeechOptions>> => {
    const offer = await route.call(node, PHONE_SPEECH_METHODS.options, { kind: job.kind }, { signal: stop.signal })
    const refusal = refusalOf(offer)
    if (refusal) throw new RemoteSpeechError(refusal.code, refusal.error)
    return offer as Partial<PhoneSpeechOptions>
  }
  /** Asks again without the newest fields when that computer is too old for them (`forOlderComputer`). */
  const call = async (method: PhoneSpeechMethod, params: Record<string, unknown>, onProgress?: (data: unknown) => void): Promise<unknown> => {
    try {
      return await route.call(node, method, params, { signal: stop.signal, ...(onProgress ? { onProgress } : {}) })
    } catch (error) {
      const fewer = answeredAny || stop.signal.aborted ? null : await forOlderComputer(params, error, readOffer)
      if (!fewer) throw error
      return call(method, fewer, onProgress)
    }
  }
  const kind = job.kind
  /** A refusal from there, with the name of the model this computer asks for when that one is not ready. */
  const worded = (refusal: PhoneSpeechRefusal): PhoneSpeechRefusal =>
    refusal.code === 'no_model' && mine && !job.params.model ? refuse('no_model', notReadyText(mine.label)) : forwardedRefusal(refusal, name, kind)
  const mine = deps.preferences().remoteModels?.[node]?.[kind]
  const named = namedFor(job, mine)
  const modelId = String(job.params.modelId ?? '')
  try {
    let answer: unknown
    switch (job.op) {
      case 'options':
        answer = await call(PHONE_SPEECH_METHODS.options, { kind, ...(named ? { model: named.model } : {}) })
        break
      case 'choose': {
        // Not told what that computer takes, this throws: a guess could change the choice made there.
        const offer = mine && deps.setRemoteModel ? await readOffer() : null
        if (!offer?.takesModel) {
          answer = await call(PHONE_SPEECH_METHODS.choose, { kind, selection: job.params.selection })
          break
        }
        const next = chooseThere(job.params.selection as PhoneSpeechChoice, offer as PhoneSpeechOptions)
        if (!next) return refuse('invalid', `That model is not ready on ${name}.`)
        if (io.signal.aborted || deps.profileId() !== profileId) return refuse('failed', 'This window switched profiles before the choice was saved.')
        deps.setRemoteModel!(node, kind, next)
        return { ok: true, selection: { ...next.model, label: next.label } }
      }
      case 'download':
        answer = await call(PHONE_SPEECH_METHODS.download, { kind, modelId }, latestOnly(io))
        break
      case 'cancelDownload':
        answer = await call(PHONE_SPEECH_METHODS.cancelDownload, { kind, modelId })
        break
      case 'delete':
        answer = await call(PHONE_SPEECH_METHODS.deleteModel, { kind, modelId })
        break
      case 'listen': {
        const about = { mimeType: String(job.params.mimeType), ...(named ? { model: named.model } : {}) }
        return await listen(io, (onWords) => route.listen(node, about, onWords), about.mimeType, job.params.voice === true ? deps.voiceNames : undefined)
      }
      case 'warm':
        if (kind === 'dictation') {
          // On an older computer it could stop a dictation that is running there with another model. One that is safe
          // takes a named model, so it is asked once, never again without the name as an older one is (`call`).
          if ((await readOffer())?.warmKeepsListening !== true) return refuse('unavailable', `${name} needs a Mousse update before its dictation model can be loaded ahead.`)
          if (stop.signal.aborted) return cancelled()
          answer = await route.call(node, PHONE_SPEECH_METHODS.warm, { kind, ...named }, { signal: stop.signal })
        } else answer = await call(PHONE_SPEECH_METHODS.warm, { kind, ...named })
        break
      case 'speak': {
        // Each piece of audio goes on to the phone in order; a phone that stopped listening stops the reading there.
        let sending: Promise<void> = Promise.resolve()
        const onAudio = (data: unknown): void => {
          answeredAny = true
          sending = sending.then(async () => {
            if (!stop.signal.aborted && !(await io.progress(data))) stop.abort()
          })
        }
        const text = String(job.params.text ?? '')
        const hasSpeed = typeof job.params.speed === 'number' && (SPEECH_SPEEDS as readonly number[]).includes(job.params.speed)
        answer = await call(PHONE_SPEECH_METHODS.speak, { text, ...(hasSpeed ? { speed: job.params.speed } : {}), ...named }, onAudio)
        await sending
        break
      }
      default:
        return refuse('invalid', 'Unknown speech request.')
    }
    if (stop.signal.aborted) return cancelled()
    const refusal = refusalOf(answer)
    if (refusal) return worded(refusal)
    // Only the other computer's switch counts; an older one that does not report it serves speech.
    if (job.op === 'options' && answer && typeof answer === 'object') {
      const { serveRemoteSpeech, takesModel, providers = [], onlyWhenPicked = [] } = answer as Partial<PhoneSpeechOptions>
      // What runs is what this computer asks for there, not that computer's own choice.
      const used = mine && takesModel ? { providers: [...providers, ...onlyWhenPicked], onlyWhenPicked: undefined, selection: { ...mine.model, label: mine.label }, ...(supportsDictationLanguage(mine.model) ? {} : { language: undefined }), ...(mine.voice && !job.params.model ? { voice: mine.voice } : {}) } : {}
      // Voice chat's names are written here, whichever computer listens; its waiting sound is this computer's, whichever reads.
      const processingCues = await waitingSound(kind, deps)
      return { ...answer, ...used, serveRemoteSpeech: serveRemoteSpeech !== false, takesVoice: kind === 'dictation' ? true : undefined, processingCues }
    }
    return answer
  } catch (error) {
    if (stop.signal.aborted) return cancelled()
    const refusal = refusalOf(error)
    if (refusal) return worded(refusal)
    const feature = kind === 'dictation' ? 'dictation' : 'read aloud'
    return refuse('unavailable', `${ipcErrorMessage(error) || `${name} did not answer.`} It runs ${feature} for this computer.`)
  } finally {
    io.signal.removeEventListener('abort', onAbort)
  }
}

/** Runs one phone speech job in this window and returns the answer for the phone. */
export async function runPhoneSpeechJob(job: SpeechJobInput, deps: PhoneSpeechDeps, io: PhoneSpeechIo): Promise<unknown> {
  if (io.signal.aborted) return cancelled()
  // A choice is saved for the profile the window shows when the job starts.
  const profileId = deps.profileId()
  try {
    const node = forwardNode(job, deps)
    if (node) return await forward(job, node, deps, io, profileId)
    switch (job.op) {
      case 'options':
        return await options(job, deps)
      case 'choose':
        return await choose(job.kind, (job.params.selection ?? {}) as Record<string, unknown>, deps, io, profileId)
      case 'download':
        return await download(job.kind, String(job.params.modelId ?? ''), deps, io)
      case 'cancelDownload':
        return await cancelDownload(job.kind, String(job.params.modelId ?? ''), deps)
      case 'delete':
        return await deleteModel(job.kind, String(job.params.modelId ?? ''), deps, io, profileId)
      case 'configure':
        return configure(job.params, deps, io, profileId)
      case 'listen':
        return await listenHere(job, deps, io)
      case 'speak':
        return await speak(job, deps, io)
      case 'warm':
        return await warm(job, deps)
    }
    return refuse('invalid', 'Unknown speech request.')
  } catch (error) {
    return refuse('failed', ipcErrorMessage(error) || 'Speech failed on the computer.')
  }
}
