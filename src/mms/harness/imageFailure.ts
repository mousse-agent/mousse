import { redactSecrets } from '../../shared/errors'
import type { ImageFailureKind } from './driver'

/**
 * A failed picture request's kind, from the HTTP `status` it was answered with and that answer's words; `status` is
 * undefined when no answer came. Only a 4xx (or a 501) says the request was turned away before anything was made, so
 * only those, and an address Node never reached, are kinds another account may be asked after (`IMAGE_NOT_STARTED`).
 * What an answer says never makes it one: a 500 that quotes a quota or a refused connection may follow a made picture.
 */
export function failureKind(status: number | undefined, text: string): ImageFailureKind {
  if (status === undefined) return /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|(UND_ERR_)?CONNECT_TIMEOUT)\b/.test(text) ? 'unreachable' : 'no_answer'
  // A 200 whose body was cut off is a lost connection too.
  if (status === 408 || status === 504 || (status < 400 && /terminated|timed out|ECONNRESET|socket/i.test(text))) return 'no_answer'
  if (/safety|moderat|content.?(policy|filter)|usage polic|flagged|prohibited.?content/i.test(text)) return 'refused'
  if (status === 404 || status === 405 || status === 501) return 'unsupported'
  if (status < 400 || status >= 500) return 'failed'
  if (/unsupported|not supported|does(n't| not) (support|exist)|unknown (model|provider)|model.{0,60}not (found|available)/i.test(text)) return 'unsupported'
  if (status === 401 || status === 403) return 'signed_out'
  if (status === 402 || (status === 429 && /insufficient|quota|credit/i.test(text))) return 'no_credit'
  return status === 429 ? 'busy' : 'failed'
}

/** What a provider said, for the log or the bot, without the `key` its request was sent with, however short that is. */
export function withoutKey(text: string, key: string | undefined): string {
  return redactSecrets(key ? text.split(key).join('[redacted]') : text)
}
