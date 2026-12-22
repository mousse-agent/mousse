import type { ImageFailureKind } from './driver'

/**
 * A failed request's kind, from the status its text starts with ("402: …", "429 Too many requests") and a few words:
 * an address never reached, a model or address that makes no pictures (404, 405, 501, or a 400 or 403 that says so), a
 * refusal (a content check, 400 or 403 about safety or policy), a sign-in or key refused (401, 403), no credit (402),
 * busy or at a limit (429, 503), no answer (a timeout or a lost connection), else failed.
 */
export function failureKind(text: string): ImageFailureKind {
  const status = Number(/^\D{0,40}?\b([1-5]\d\d)\b/.exec(text)?.[1] ?? NaN)
  const policy = /safety|moderat|policy|content.?filter|flagged|not allowed|prohibited|refus/i.test(text)
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|CONNECT_TIMEOUT/.test(text)) return 'unreachable'
  if (status === 404 || status === 405 || status === 501) return 'unsupported'
  if ((status === 400 || status === 403) && /unsupported|not supported|does(n't| not) (support|exist)|unknown (model|provider)|model.{0,60}not (found|available)/i.test(text)) return 'unsupported'
  if ((status === 400 || status === 403) && policy) return 'refused'
  if (status === 401 || status === 403) return 'signed_out'
  if (status === 402 || /insufficient.{0,20}(credit|fund|balance)|quota/i.test(text)) return 'no_credit'
  if (status === 429 || status === 503 || status === 529) return 'busy'
  if (status === 408 || status === 504 || /timed? ?out|timeout|ECONN|connection|fetch failed|network|socket hang up|terminated/i.test(text)) return 'no_answer'
  if (policy) return 'refused'
  return 'failed'
}
