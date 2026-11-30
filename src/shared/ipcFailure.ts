import type { AppErrorShape } from './errors'

/**
 * A failed window call, as main answers it. Electron passes only the message of an error a handler throws, so a known
 * error (a refusal of the background service, a domain error, an `AppError`) is answered with this value instead, and
 * the preload throws it again with its code, message and details (`ipcResult`).
 */
export interface IpcFailure {
  readonly mousseIpcFailure: AppErrorShape
}

export function ipcFailure(error: AppErrorShape): IpcFailure {
  return { mousseIpcFailure: error }
}

function isIpcFailure(value: unknown): value is IpcFailure {
  if (!value || typeof value !== 'object' || !('mousseIpcFailure' in value)) return false
  const failure = (value as IpcFailure).mousseIpcFailure
  return !!failure && typeof failure === 'object' && typeof failure.code === 'string' && typeof failure.message === 'string'
}

/**
 * What a window call answered: its value, or the error it failed with, thrown as a plain `{ name, code, message,
 * details, errorInfo }` object. Plain data is what crosses into the window with its fields: an `Error` thrown across
 * the context bridge keeps only its message.
 */
export function ipcResult<T>(value: T | IpcFailure): T {
  if (!isIpcFailure(value)) return value as T
  const { code, message, details, errorInfo } = value.mousseIpcFailure
  throw { name: 'AppError', code, message, ...(details === undefined ? {} : { details }), ...(errorInfo ? { errorInfo } : {}) }
}
