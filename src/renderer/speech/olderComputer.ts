/**
 * What to send again when a computer refused `params` because it does not know their newest fields: the same request
 * without them. The model a request names came after its speed, so it goes first, and an old computer then uses its own
 * choice, as it always did. Null when the refusal is about something else.
 */
export function forOlderComputer(params: Record<string, unknown>, error: unknown): Record<string, unknown> | null {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  // `invalid_params` is this computer's own service, when it still runs the version from before an update.
  const unknownField = code === 'bad_request' || code === 'invalid_params'
  if (unknownField && 'model' in params) {
    const { model: _model, voice: _voice, ...rest } = params
    return rest
  }
  if ((unknownField || code === 'invalid') && 'speed' in params) {
    const { speed: _speed, ...rest } = params
    return rest
  }
  return null
}
