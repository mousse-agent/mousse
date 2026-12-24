import type { LocalModelState } from './localModels'
import { PROVIDER_STT_MAX_BYTES } from './dictation'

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
 * The model a request names (`speech.speak`, `speech.warm`, and `speech.upload` with `speech.transcribe`), and for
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
  upload: 'speech.upload',
  transcribe: 'speech.transcribe',
  speak: 'speech.speak',
  warm: 'speech.warm'
} as const
export type PhoneSpeechMethod = (typeof PHONE_SPEECH_METHODS)[keyof typeof PHONE_SPEECH_METHODS]

/**
 * Work the daemon hands to a window. `listen` transcribes a recording while the phone sends it: it starts with the
 * recording's first piece, reads the pieces with `speech.host.audio` as they come, and answers with the text once the
 * phone asked for it (`speech.transcribe`) and the last piece is in.
 */
export type SpeechJobOp =
  | 'options'
  | 'choose'
  | 'download'
  | 'cancelDownload'
  | 'delete'
  | 'configure'
  | 'transcribe'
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
}

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

/** Base64 characters per uploaded piece of a recording; keeps each request inside one Net frame. */
export const PHONE_SPEECH_UPLOAD_CHUNK_CHARS = 48 * 1024
/** Largest recording, in bytes. Matches what a provider model accepts. */
export const PHONE_SPEECH_MAX_RECORDING_BYTES = PROVIDER_STT_MAX_BYTES
/** Recordings a phone may be uploading at once. */
export const PHONE_SPEECH_MAX_UPLOADS = 4
/** An upload nobody finished or transcribed is dropped after this long. */
export const PHONE_SPEECH_UPLOAD_TTL_MS = 10 * 60_000
/**
 * A window stops transcribing a recording while it arrives when no piece came for this long and the phone did not
 * ask for the text (a recording thrown away on the phone sends nothing more). A phone that still asks then gets the
 * whole recording transcribed.
 */
export const PHONE_SPEECH_STREAM_IDLE_MS = 60_000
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

/** Recording types the computer can decode (MediaRecorder output on Android and desktop browsers). */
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
}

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
  /** Read aloud only: the voice the computer reads with for the selected model. */
  voice?: string
  /** Read aloud only: saved playback speed on the computer. */
  speed?: number
  /** Read aloud only: saved voice overrides keyed by `readAloudVoiceKey`. */
  voices?: Record<string, string>
  /** Dictation only: whether microphone noise reduction is enabled on the computer. */
  reduceNoise?: boolean
  /** Whether the computer currently serves remote TTS/STT requests from other devices. */
  serveRemoteSpeech?: boolean
  /** The computer runs the model a request names (`NamedSpeechModel`); absent from one that always uses its own choice. */
  takesModel?: true
  /** Read aloud only: the ids of the voices of the model the request named, else of `selection`; absent when it has none. */
  modelVoices?: string[]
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

/** Progress of `speech.transcribe`: the text of the pieces transcribed so far. */
export interface PhoneSpeechPartial {
  type: 'partial'
  text: string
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

/** `speech.host.audio`: base64 pieces of a `listen` job's recording; `end` once the window has them all. */
export interface SpeechAudioAnswer {
  pieces: string[]
  end: boolean
}

/** A job as `speech.host.take` hands it over. */
export interface SpeechJobInput extends SpeechJobNotice {
  /**
   * `choose`: the choice; `download`: `{ modelId }`; `speak`: `{ text }`; `transcribe`: `{ mimeType }`. A request that
   * names its model (`NamedSpeechModel`) adds `model`, and `voice` to read aloud.
   */
  params: Record<string, unknown>
  /** The device that asked; absent from a daemon that predates it. */
  from?: SpeechJobCaller
  /** `transcribe` only: the recording. */
  audioBase64?: string
}
