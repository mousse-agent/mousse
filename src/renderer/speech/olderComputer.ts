import type { PhoneSpeechErrorCode, PhoneSpeechOptions } from '../../shared/speechRelay'

/** Error raised when a remote computer refuses a speech operation (e.g. `no_host`, `no_model`, `unavailable`). */
export class RemoteSpeechError extends Error {
  constructor(
    readonly code: PhoneSpeechErrorCode,
    message: string,
    /** See `PhoneSpeechRefusal`. */
    readonly stopped = false
  ) {
    super(message)
    this.name = 'RemoteSpeechError'
  }
}

/**
 * What to send again when a computer refused `params` because it does not know their newest fields: the same request
 * without them. The model a request names came after its speed, so it goes first, and an old computer then uses its own
 * choice, as it always did. Null when the refusal is about something else.
 *
 * Only a computer whose options (`readOffer`) lack `takesModel` is old. One that has it refused for another reason, and
 * its own choice can be a service nobody picked for this text or recording, so that throws, as does not being told.
 */
export async function forOlderComputer(
  params: Record<string, unknown>,
  error: unknown,
  readOffer: () => Promise<Pick<PhoneSpeechOptions, 'takesModel'>>
): Promise<Record<string, unknown> | null> {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  // `invalid_params` is this computer's own service, when it still runs the version from before an update.
  const unknownField = code === 'bad_request' || code === 'invalid_params'
  if (unknownField && 'model' in params) {
    const { takesModel } = await readOffer().catch((reason: unknown) => {
      if (reason instanceof RemoteSpeechError) throw reason
      throw new RemoteSpeechError('unavailable', 'The computer that runs speech did not say whether it can use the model picked for it, so nothing was sent to another one. Try again.')
    })
    if (takesModel) {
      throw new RemoteSpeechError(
        'invalid',
        code === 'invalid_params'
          ? 'Part of Mousse on this computer is still the version from before an update. Restart Mousse to use the model picked for another computer.'
          : 'The computer that runs speech could not use the model picked for it. Restart Mousse there, or choose another model in Settings, Speech.'
      )
    }
    const { model: _model, voice: _voice, ...rest } = params
    return rest
  }
  if ((unknownField || code === 'invalid') && 'speed' in params) {
    const { speed: _speed, ...rest } = params
    return rest
  }
  return null
}

/** A refusal's words for a model that is not ready, with the name the person picked it by instead of its id. */
export function notReadyText(label: string): string {
  return `The computer that runs speech does not have ${label} ready. Choose another model in Settings, Speech.`
}
