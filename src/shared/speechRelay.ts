import type { DictationVocabularyTerm } from './dictationVocabulary'
import type { LocalModelState } from './localModels'

/** Supported read aloud playback speeds (25% steps up to 300%), shared by desktop settings and remote configuration. */
export const SPEECH_SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3] as const

/**
 * Remote speech: a paired phone or another of the user's computers manages speech models and
 * settings here, and dictates or listens to messages with this computer's speech models.
 * Requests reach the daemon over Net; the daemon hands each one to an open Mousse window, which
 * runs it with the same model, voice, speed and preferences the window uses itself.
 */

/** `dictation` is speech-to-text, `readAloud` is text-to-speech. */
export type PhoneSpeechKind = 'dictation' | 'readAloud'
export const PHONE_SPEECH_KINDS: readonly PhoneSpeechKind[] = ['dictation', 'readAloud']

/** A model choice as a remote device names it; the window adds the label it shows. */
export type PhoneSpeechChoice =
  | { source: 'provider'; providerId: string; modelId: string }
  | { source: 'local'; modelId: string }

/**
 * The model a request names (`speech.speak`, `speech.warm`, and `speech.listen`), and for
 * reading aloud one of its voices. It runs once with that model and changes no choice on the computer that runs it;
 * without a name the computer uses its own choice. A computer older than this refuses the extra fields as a bad
 * request, and the sender asks again without them only when its options lack `takesModel`.
 */
export interface NamedSpeechModel {
  model: PhoneSpeechChoice
  voice?: string
}

/** Methods a paired phone or another computer calls over Net. */
export const PHONE_SPEECH_METHODS = {
  options: 'speech.options',
  choose: 'speech.choose',
  download: 'speech.download',
  cancelDownload: 'speech.cancelDownload',
  deleteModel: 'speech.delete',
  configure: 'speech.configure',
  listen: 'speech.listen',
  upload: 'speech.upload',
  speak: 'speech.speak',
  warm: 'speech.warm'
} as const
export type PhoneSpeechMethod = (typeof PHONE_SPEECH_METHODS)[keyof typeof PHONE_SPEECH_METHODS]

/**
 * Work the daemon hands to a window. `listen` turns a recording into text while the other device sends it: the window
 * reads the pieces with `speech.host.audio` as they come, sends the words so far as progress, and answers with the
 * text once the last piece is in.
 */
export type SpeechJobOp =
  | 'options'
  | 'choose'
  | 'download'
  | 'cancelDownload'
  | 'delete'
  | 'configure'
  | 'listen'
  | 'speak'
  | 'warm'

/** Methods the window uses to serve remote speech requests (local GUI connection only). */
export const SPEECH_HOST_METHODS = [
  'speech.host.wait',
  'speech.host.take',
  'speech.host.audio',
  'speech.host.progress',
  'speech.host.finish'
] as const
export type SpeechHostMethod = (typeof SPEECH_HOST_METHODS)[number]

/** Methods a desktop window uses to call another computer's speech API (local GUI connection only). */
export const SPEECH_REMOTE_METHODS = ['speech.remote.call', 'speech.remote.cancel', 'speech.remote.where'] as const
export type SpeechRemoteMethod = (typeof SPEECH_REMOTE_METHODS)[number]

/** The most computers one `speech.remote.where` asks about. */
export const SPEECH_WHERE_MAX = 64

/** A computer chosen for speech, as a window saved it: its id then, and its stable id when that was known. */
export interface SavedSpeechComputer {
  node: string
  device?: string
}

/** `speech.remote.where`: where a saved computer is now. `now`: its id now, null when it is no longer paired, absent while not known. */
export interface SpeechComputerNow extends SavedSpeechComputer {
  now?: string | null
}

/** Connection event carrying live progress of a `speech.remote.call` back to the calling window. */
export const SPEECH_REMOTE_PROGRESS_EVENT = 'speech.remote.progress' as const

export interface SpeechRemoteProgressEvent {
  requestId: string
  node: string
  data: unknown
}

/**
 * Patch accepted by `speech.configure` to update speech settings on a remote computer. Whether that
 * computer serves speech, and its vocabulary (too large for one answer), change only on it.
 */
export interface SpeechConfigureParams {
  speed?: number
  voice?: { selection: PhoneSpeechChoice; voice: string }
  reduceNoise?: boolean
  /** The language dictation expects, or `auto`; only for a computer whose options have `language`. */
  language?: string
}

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

/** Base64 characters per uploaded piece of a recording; keeps each request inside one Net frame. */
export const PHONE_SPEECH_UPLOAD_CHUNK_CHARS = 48 * 1024
/** Recordings one device may be sending at once. */
export const PHONE_SPEECH_MAX_UPLOADS = 4
/** Sound the window has not read yet, past which the next piece waits: a recording has no limit, what is held here has. */
export const PHONE_SPEECH_MAX_UNREAD_BYTES = 2_000_000
/** How long a piece then waits for room before it is answered anyway; well under the deadline of its call. */
export const PHONE_SPEECH_UNREAD_WAIT_MS = 5_000
/**
 * A recording is let go when nothing of it came for this long: its device is gone for good, or it has the text by now.
 * Longer than a device keeps trying after its link broke, so a recording outlives a lost link.
 */
export const PHONE_SPEECH_IDLE_MS = 60_000
/** The same once the whole recording is in and the window works on it: a slow model may take minutes between two words. */
export const PHONE_SPEECH_WORK_MS = 10 * 60_000
/** Longest message read aloud for a phone, in UTF-8 bytes of markdown; one request fits one Net frame. */
export const PHONE_SPEECH_MAX_TEXT_BYTES = 40 * 1024
/** Requests the computer works on for phones at once, per profile. */
export const PHONE_SPEECH_MAX_JOBS = 8
/** Raw audio bytes per streamed piece; base64 keeps it well inside one Net frame. */
export const PHONE_SPEECH_AUDIO_PART_BYTES = 30 * 1024
/** Largest JSON progress or result a window sends for one job. */
export const SPEECH_HOST_MAX_MESSAGE_BYTES = 60 * 1024
/** How long a window's wait request stays open when no work arrives. */
export const SPEECH_HOST_WAIT_MS = 20_000
/** A window counts as serving phones while it waits or waited this recently. */
export const SPEECH_HOST_FRESH_MS = 5_000
/** A job no window picked up by then fails. */
export const SPEECH_JOB_TAKE_TIMEOUT_MS = 10_000

/** Sound straight from a computer's microphone: mono, 16 bits, little endian, 16,000 samples a second. */
export const PHONE_SPEECH_PCM = 'audio/pcm;rate=16000'
export const PHONE_SPEECH_PCM_RATE = 16_000

/** Recording types the computer can decode besides (MediaRecorder output on phones). */
export const PHONE_SPEECH_AUDIO_MIME = /^audio\/(webm|ogg|mp4|mpeg|wav|x-wav|aac)(;\s*codecs="?[a-z0-9.]+"?)?$/i

// ---------------------------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------------------------

/**
 * Expected refusals are answers, not errors, so their message reaches the phone:
 * - `no_host`: no Mousse window is open on the computer.
 * - `no_model`: no model is chosen for this feature yet; the phone offers the chooser.
 * - `unavailable`: the chosen model cannot run (not downloaded, provider signed out, ...).
 * - `invalid`: the request names something the computer does not offer.
 * - `busy`: too much speech work is already running.
 * - `failed`: the model ran and failed.
 */
export type PhoneSpeechErrorCode = 'no_host' | 'no_model' | 'unavailable' | 'invalid' | 'busy' | 'failed'

export interface PhoneSpeechRefusal {
  ok: false
  code: PhoneSpeechErrorCode
  error: string
}

export interface PhoneSpeechProviderModel {
  providerId: string
  providerLabel: string
  modelId: string
  label: string
}

export interface PhoneSpeechLocalModel {
  id: string
  label: string
  description: string
  parameters: string
  license: string
  homepage: string
  bytes: number
  state: LocalModelState
  /**
   * Dictation only: the local model a first recording uses when nothing is chosen yet and no provider offers a
   * speech-to-text model, downloaded first when it is not there (the desktop's first-use rule). Absent on others.
   */
  recommended?: true
  /**
   * For a model that comes as a download per language, which is listed once: its languages. `id`, `bytes` and `state` are
   * then those of the one a click is about: the one in use, else one that is there, else the one for that computer.
   */
  languages?: PhoneSpeechLanguage[]
}

/** One language of a local model, chosen, downloaded and deleted by its own id. */
export interface PhoneSpeechLanguage {
  id: string
  /** The language's own label is the model's and this one. */
  language: string
  /** What downloading it takes; 0 when a language that is there came in the same file. */
  bytes: number
  /** Absent while it is not downloaded. */
  state?: LocalModelState
}

/** `local` with each language as a model of its own, as every choice names it. */
export const everyLocalModel = (local: readonly PhoneSpeechLocalModel[]): PhoneSpeechLocalModel[] =>
  local.flatMap(({ languages, ...model }) =>
    languages ? languages.map(({ id, language, bytes, state }) => ({ ...model, id, label: `${model.label} ${language}`, bytes, state: state ?? { status: 'not-downloaded' } })) : [model])

export interface PhoneSpeechSelection {
  source: 'provider' | 'local'
  providerId?: string
  modelId: string
  label: string
}

/** `speech.options`: what the chooser shows, and the model and settings in use (null before the first choice). */
export interface PhoneSpeechOptions {
  ok: true
  kind: PhoneSpeechKind
  selection: PhoneSpeechSelection | null
  /**
   * Another computer runs this for it: it does not use `selection` itself then, until a model is chosen on it. Which one
   * is not said: the name it has here can be a nickname, which never leaves this computer.
   */
  runsElsewhere?: true
  /** Read aloud only: the voice the computer reads with for the selected model. */
  voice?: string
  /** Read aloud only: saved playback speed on the computer. */
  speed?: number
  /** Read aloud only: saved voice overrides keyed by `readAloudVoiceKey`. */
  voices?: Record<string, string>
  /**
   * Read aloud only: whether voice chat on this computer makes the quiet waiting sound while a reply is awaited
   * (`pill.voice.processingCues`). A phone uses it until its person chooses otherwise by voice there; absent from an older computer.
   */
  processingCues?: boolean
  /** Dictation only: the language saved for the selected model (`auto` detects it); absent when that model takes none. */
  language?: string
  /** The online models last chosen on the computer, which its own menu keeps at hand. */
  picked?: { providerId: string; modelId: string }[]
  /** Dictation only: whether microphone noise reduction is enabled on the computer. */
  reduceNoise?: boolean
  /** Whether the computer currently serves remote TTS/STT requests from other devices. */
  serveRemoteSpeech?: boolean
  /** The computer runs the model a request names (`NamedSpeechModel`); absent from one that always uses its own choice. */
  takesModel?: true
  /**
   * Dictation only: `speech.listen` takes `voice: true` for a recording of voice chat, which is written with the names voice
   * chat knows here (`voiceNames.ts`). Dictation never sends it, and nothing sends it to a computer without this.
   */
  takesVoice?: true
  /**
   * Dictation only: `speech.warm` never stops a transcription that is running here with another model. A phone sends no
   * dictation warm-up to a computer without this.
   */
  warmKeepsListening?: true
  /** Read aloud only: the ids of the voices of the model the request named, else of `selection`; absent when it has none. */
  modelVoices?: string[]
  /** Display names in modelVoices order when a provider uses opaque ids. */
  modelVoiceLabels?: string[]
  /** The online models. A phone uses the first by itself for a first dictation, when none is chosen yet. */
  providers: PhoneSpeechProviderModel[]
  /**
   * While no dictation model is chosen: the online models a recording goes to only once a person picked one
   * (`dictation/firstModel.ts`). Kept out of `providers`, so that no phone uses one by itself.
   */
  onlyWhenPicked?: PhoneSpeechProviderModel[]
  local: PhoneSpeechLocalModel[]
}

/** Progress of `speech.download`. */
export interface PhoneSpeechDownloadProgress {
  type: 'status'
  state: LocalModelState
}

/**
 * Beside voice chat's words or text, from the window to its background service only: the learned names in them, and
 * the same without any. The service takes it off, and sends the second when one of the names was taken away meanwhile.
 */
export interface LearnedWriting {
  names: readonly DictationVocabularyTerm[]
  without: Record<string, string>
}

/**
 * Progress of `speech.listen`: all the words so far, `settled + open`, spaces included; `open` may still become other
 * words. Each one replaces the one before, so a lost or late one does no harm.
 */
export interface PhoneSpeechWords {
  type: 'words'
  settled: string
  open: string
}

/**
 * Answer of `speech.upload`: the bytes of the recording the computer holds, from its start. Less than was sent means it
 * lost some (its service restarted, say), and the sender goes on from there.
 */
export interface PhoneSpeechUploaded {
  ok: true
  bytes: number
}

/**
 * Progress of `speech.speak`: one piece of a clip of audio. Clips play in order; a clip's pieces
 * join into one file of `mimeType` (WAV for local models, the provider's format otherwise).
 * `rate` is the playback rate the phone applies with pitch kept (the computer's read aloud speed
 * for provider audio; local audio is already spoken at that speed).
 */
export interface PhoneSpeechAudioPart {
  type: 'audio'
  clip: number
  part: number
  last: boolean
  mimeType: string
  rate: number
  data: string
}

// ---------------------------------------------------------------------------------------------
// Window side
// ---------------------------------------------------------------------------------------------

/** A job as `speech.host.wait` announces it. */
export interface SpeechJobNotice {
  id: string
  op: SpeechJobOp
  kind: PhoneSpeechKind
}

/** Who sent a job: the device's node, and whether it is one of the user's computers rather than a phone. */
export interface SpeechJobCaller {
  node: string
  /** False only for a device this computer knows is a phone; true for another computer and for a device it cannot place. */
  computer: boolean
}

/** `speech.host.audio`: the next base64 pieces of a `listen` job's recording; `end` once the window has them all. */
export interface SpeechAudioAnswer {
  pieces: string[]
  end: boolean
}

/** A job as `speech.host.take` hands it over. */
export interface SpeechJobInput extends SpeechJobNotice {
  /**
   * `choose`: the choice; `download`: `{ modelId }`; `speak`: `{ text }`; `listen`: `{ mimeType }`. A request that
   * names its model (`NamedSpeechModel`) adds `model`, and `voice` to read aloud.
   */
  params: Record<string, unknown>
  /** The device that asked; absent from a daemon that predates it. */
  from?: SpeechJobCaller
}
