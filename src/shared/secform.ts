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
