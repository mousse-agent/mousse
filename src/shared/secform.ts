/**
 * `/secform`: the person opens a secure form for secrets from the composer (asks i121 and i125). This file only reads
 * what they typed after the command, in the composer, so no model is asked to build the form:
 *
 * - `/secform` gives one blank field, `/secform 3` three blank fields.
 * - `/secform for email, password and openrouterkey` gives three named fields: Email (plain text, EMAIL),
 *   Password (masked, PASSWORD) and Openrouter API key (masked, OPENROUTER_API_KEY).
 *
 * A field is masked unless its name is one of a few plain words (email, username, host, url...). The name is what the
 * agent or bot is told; it never sees a value.
 */

import { isKeyName, keyNameOf } from './automationKeys'

export const SECFORM_COMMAND = 'secform'

/** The most fields one form opens with. */
export const SECFORM_MAX_FIELDS = 20

export interface SecformField {
  /** What the form shows above the field; empty for a blank field the person names in the form. */
  label: string
  /** The secret's name in the store; empty for a blank field. */
  name: string
  /** Shown as dots, with show/hide. False only for plain words such as email or username. */
  masked: boolean
}

export interface SecformSpec {
  fields: SecformField[]
}

/** Words whose value is shown as typed, compared without spaces, dashes or underscores. */
const PLAIN_WORDS = new Set([
  'email',
  'emailaddress',
  'mail',
  'username',
  'user',
  'userid',
  'login',
  'account',
  'accountid',
  'clientid',
  'projectid',
  'orgid',
  'host',
  'hostname',
  'server',
  'url',
  'endpoint',
  'domain',
  'port',
  'region'
])

/** Kinds of key that are not a service's API key ("ssh key" stays SSH_KEY). */
const NOT_API_KEYS = new Set(['ssh', 'private', 'public', 'gpg', 'pgp', 'license', 'licence', 'deploy', 'signing', 'encryption', 'master', 'access', 'secret'])

const COMMAND = /^\/secform(?:\s+([\s\S]*))?$/i
const SEPARATORS = /\s*(?:,|;|&|\+|\band\b)\s*/i

/**
 * What the composer opens for a `/secform` message, or null when the text is not that command. Parsed here, never by
 * a model.
 */
export function parseSecform(text: string): SecformSpec | null {
  const match = COMMAND.exec(text.trim())
  if (!match) return null
  const rest = (match[1] ?? '').trim().replace(/[.!?]+$/, '').trim()
  if (rest === '') return { fields: blankFields(1) }
  if (/^\d+$/.test(rest)) return { fields: blankFields(Math.max(1, Number(rest))) }

  const counted = /^(\d+)\s+(?:fields?\s+)?([\s\S]+)$/i.exec(rest)
  const count = counted ? Number(counted[1]) : 0
  const list = (counted ? counted[2] : rest).replace(/^(?:for|with)\s+/i, '')
  const fields: SecformField[] = []
  const used = new Set<string>()
  for (const part of list.split(SEPARATORS)) {
    const label = part.trim()
    if (!label || fields.length >= SECFORM_MAX_FIELDS) continue
    const field = secformField(label)
    field.name = uniqueName(field.name, used)
    fields.push(field)
  }
  if (fields.length === 0) return { fields: blankFields(count || 1) }
  return { fields: [...fields, ...blankFields(Math.min(count, SECFORM_MAX_FIELDS) - fields.length)] }
}

/** One named field from what the person typed: its label, its secret name and whether it is masked. */
export function secformField(typed: string): SecformField {
  const words = typed
    .replace(/[^A-Za-z0-9 _.-]+/g, ' ')
    .trim()
    .split(/[\s_.-]+/)
    .filter(Boolean)
  const compact = words.join('').toLowerCase()
  const masked = !PLAIN_WORDS.has(compact)
  if (isKeyName(typed.trim())) return { label: typed.trim(), name: typed.trim(), masked }

  const service = apiKeyService(words)
  if (service) {
    return { label: `${capitalise(service.join(' '))} API key`, name: `${service.join('_').toUpperCase()}_API_KEY`, masked }
  }
  const label = capitalise(words.join(' ') || typed.trim())
  return { label, name: keyNameOf(words.join(' ')) ?? 'SECRET', masked }
}

/** "openrouterkey", "openrouter key" and "openrouter api key" are OpenRouter's API key: the service's words. */
function apiKeyService(words: string[]): string[] | undefined {
  const lower = words.map((word) => word.toLowerCase())
  let service: string[]
  if (lower.length >= 3 && lower.at(-2) === 'api' && lower.at(-1) === 'key') service = words.slice(0, -2)
  else if (lower.length >= 2 && (lower.at(-1) === 'key' || lower.at(-1) === 'apikey')) service = words.slice(0, -1)
  else if (lower.length === 1 && /^[a-z0-9]+?(?:api)?key$/.test(lower[0]) && !/^(?:api)?key$/.test(lower[0])) {
    service = [words[0].replace(/(?:api)?key$/i, '')]
  } else return undefined
  if (service.length === 0) return undefined
  if (service.length === 1 && (service[0].toLowerCase() === 'api' || NOT_API_KEYS.has(service[0].toLowerCase()))) {
    return undefined
  }
  return service.every((word) => /^[A-Za-z0-9]+$/.test(word)) && /^[A-Za-z]/.test(service[0]) ? service : undefined
}

function blankFields(count: number): SecformField[] {
  const n = Math.max(0, Math.min(SECFORM_MAX_FIELDS, Number.isFinite(count) ? Math.floor(count) : 0))
  return Array.from({ length: n }, () => ({ label: '', name: '', masked: true }))
}

function uniqueName(name: string, used: Set<string>): string {
  let candidate = name
  for (let n = 2; used.has(candidate); n += 1) candidate = `${name}_${n}`
  used.add(candidate)
  return candidate
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

// ---------------------------------------------------------------------------
// The form's options and the shared secrets it leaves in the chat
// ---------------------------------------------------------------------------

/** How long the secrets of one form are kept. */
export type SecformExpiry = '1h' | '1d' | '7d' | 'never'

export const SECFORM_EXPIRIES: readonly SecformExpiry[] = ['1h', '1d', '7d', 'never']

export const DEFAULT_SECFORM_EXPIRY: SecformExpiry = '1d'

const EXPIRY_MS: Record<Exclude<SecformExpiry, 'never'>, number> = { '1h': 60 * 60 * 1000, '1d': 24 * 60 * 60 * 1000, '7d': 7 * 24 * 60 * 60 * 1000 }

export function secformExpiryLabel(expiry: SecformExpiry): string {
  return expiry === '1h' ? '1 hour' : expiry === '1d' ? '1 day' : expiry === '7d' ? '7 days' : 'Never'
}

/** When the secrets of a form given at `now` end; undefined for Never. */
export function secformExpiresAt(expiry: SecformExpiry, now: number): string | undefined {
  return expiry === 'never' ? undefined : new Date(now + EXPIRY_MS[expiry]).toISOString()
}

/** Who may use the secrets: the thread the form was opened in, or a bot of this computer (its chat and its work). */
export type SecformAudience = { kind: 'thread' } | { kind: 'bot'; botId: string }

/** One field as the form sends it, once, to the computer that keeps it. */
export interface SecformValue {
  name: string
  label?: string
  value: string
}

/** What "Save securely" sends. */
export interface SecformSubmission {
  threadId: string
  fields: SecformValue[]
  expiry: SecformExpiry
  singleUse: boolean
  audience: SecformAudience
}

/** Where shared secrets stand: kept and usable, past their time (or used up), or taken back. */
export type SecretShareState = 'saved' | 'expired' | 'revoked'

/** One form's secrets as the chat's chip shows them. Never holds a value. */
export interface SecretShareView {
  shareId: string
  threadId: string
  /** The names they are kept under, in the form's order. */
  names: string[]
  createdAt: string
  expiresAt?: string
  singleUse?: boolean
  /** The bot that may use them, when it is a bot rather than the thread. */
  botId?: string
  state: SecretShareState
}

/** The id of the line a bot's chat keeps for a form shared in it: this, then the form's id. The chat shows it as the chip. */
export const SECFORM_LINE_PREFIX = 'bm_secform_'

/** The protocol event that says a thread's shared secrets changed; it carries only the thread id. */
export const SECRET_SHARES_EVENT = 'secrets.shares.changed'

/** The chip's words: "Shared 2 secrets: GITHUB_TOKEN, DB_PASS". */
export function secretShareTitle(names: readonly string[]): string {
  return `Shared ${names.length} ${names.length === 1 ? 'secret' : 'secrets'}: ${names.join(', ')}`
}

/** What follows the chip's title: "expires in 1 day", "expired", "revoked". */
export function secretShareStatus(view: Pick<SecretShareView, 'state' | 'expiresAt' | 'singleUse'>, now: number): string {
  if (view.state !== 'saved') return view.state
  const time = view.expiresAt ? `expires in ${timeLeft(Date.parse(view.expiresAt) - now)}` : 'no expiry'
  return view.singleUse ? `${time} · single use` : time
}

/** "1 day", "3 hours", "40 minutes": rounded up, so it never reads as less time than is left. */
export function timeLeft(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000))
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
  const hours = Math.ceil(minutes / 60)
  if (hours < 24) return `${hours} ${hours === 1 ? 'hour' : 'hours'}`
  const days = Math.round(hours / 24)
  return `${days} ${days === 1 ? 'day' : 'days'}`
}
