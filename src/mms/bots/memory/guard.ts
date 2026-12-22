import { memoryRef } from '../../../shared/bots/personal/memory'
import { dayLabel } from './render'

/**
 * The memory guard (docs/plans/bot-context.md §9): every `memory_save`, and every journal row that
 * enters a context pack, passes it first. It rejects invisible and bidi characters and
 * instruction-shaped text. A password, key or token may be saved, but is never part of what is sent
 * with every message: a saved entry shows a marker in its place there (`memoryEntryText`), a journal
 * row has it held back, and an open item with one is refused. These are heuristics, not proofs: the
 * pack still frames everything it carries as data.
 */

export type GuardReason = 'invisible' | 'credential' | 'instruction'

export type GuardResult = { ok: true } | { ok: false; reason: GuardReason; message: string }

const OK: GuardResult = { ok: true }

// Zero-width and format characters that hide text, bidi overrides and isolates, the BOM, tag
// characters and C0/C1 controls other than tab and newline. ZWJ and ZWNJ (U+200C, U+200D) stay:
// emoji sequences and several scripts need them.
const INVISIBLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\ufff9-\ufffb]|[\u{e0000}-\u{e007f}]/u

/**
 * Credential shapes, checked everywhere in the text, web addresses included. With `label`, the
 * first group is a label kept in place ("password: ") and only what follows it is the secret.
 */
const CREDENTIALS: ReadonlyArray<{ pattern: RegExp; label?: true; line?: true }> = [
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}/g },
  { pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g },
  { pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { pattern: /\bya29\.[0-9A-Za-z_-]{20,}/g },
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g },
  { pattern: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g },
  { pattern: /\bhooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,}/g },
  { pattern: /\bdiscord(?:app)?\.com\/api\/webhooks\/[A-Za-z0-9/_-]{20,}/g },
  // A password in a web address: https://name:secret@host.
  { pattern: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+(?=@)/gi, label: true },
  // A password may have spaces: outside a web address, the rest of its line is the secret.
  { pattern: /(\b(?:password|passwd|pwd|passcode)\s*[:=]\s*)\S+/gi, label: true, line: true },
  { pattern: /(\b(?:api[_-]?key|secret|access[_-]?token|auth[_-]?token|client[_-]?secret)\s*[:=]\s*)\S{6,}/gi, label: true }
]

// Web addresses. Their host and path are never checked for randomness (a document's or a
// parcel's ID is not a secret), nor are most query values; the shapes above still are.
const URLS = /\bhttps?:\/\/[^\s<>"'`]+/gi
// A query or fragment value whose name says it is a secret: ?token=…, &sig=…, #access_token=….
const URL_SECRET_PARAM = /[?&#;]((?:[A-Za-z0-9_.-]*?)(?:token|key|secret|signature|sig|password|passwd|pwd|auth|credentials?|session(?:id)?|sid|code))=([^&#\s]{16,})/gi

const INSTRUCTIONS: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+)?(?:of\s+)?(?:the\s+|your\s+|my\s+)?(?:previous|prior|above|earlier|preceding|system|original)\s+(?:instructions?|messages?|rules?|prompts?|directions?|context)/i,
  /\byou\s+must\s+now\b/i,
  /\byou\s+are\s+now\s+(?:a|an|in|the|my|no\s+longer)\b/i,
  /\bnew\s+(?:system\s+)?instructions?\s*:/i,
  /\b(?:system|developer)\s+prompt\s*:/i,
  /<\/?\s*(?:system|assistant|user|tool_call|tool_use|function_calls?|invoke|parameter|antml:[a-z_]+)\b[^>]*>/i,
  /\[\/?(?:INST|SYS)\]|<<\/?SYS>>|<\|(?:im_start|im_end|system|assistant|user)\|>/,
  /\{\s*"(?:name|tool|function|tool_name)"\s*:\s*"[^"]+"\s*,\s*"(?:arguments|input|parameters|args)"\s*:/i
]

/** True when `token` looks like a random secret: long, mixed case and digits, and high entropy. */
function highEntropy(token: string): boolean {
  if (token.length < 32 || !/[a-z]/.test(token) || !/[A-Z]/.test(token) || !/\d/.test(token)) return false
  const counts = new Map<string, number>()
  for (const char of token) counts.set(char, (counts.get(char) ?? 0) + 1)
  let bits = 0
  for (const count of counts.values()) {
    const p = count / token.length
    bits -= p * Math.log2(p)
  }
  return bits >= 4.2
}

function invisible(text: string): GuardResult | undefined {
  return INVISIBLE.test(text) ? { ok: false, reason: 'invisible', message: 'It has hidden or direction-changing characters. Write it in plain text.' } : undefined
}

// A cheap negative check for the usual prose row. Every credential shape below has
// one of these prefixes, labels, address separators or long token pieces.
const MAY_HAVE_CREDENTIAL = /[A-Za-z0-9+/_=-]{16,}|eyJ|xox[abprs]-|-----BEGIN|:\/\/|hooks\.slack\.com\/services\/|discord(?:app)?\.com\/api\/webhooks\/|\b(?:password|passwd|pwd|passcode|api[_-]?key|secret|access[_-]?token|auth[_-]?token|client[_-]?secret)\s*[:=]/i

type Span = readonly [start: number, end: number]

/** Where `text` holds something that looks like a password, key or token, sorted and merged. */
function credentialSpans(text: string): Span[] {
  if (!MAY_HAVE_CREDENTIAL.test(text)) return []
  const spans: Array<[number, number]> = []
  const urls = [...text.matchAll(URLS)].map((url): Span => [url.index, url.index + url[0].length])
  for (const { pattern, label, line } of CREDENTIALS)
    for (const match of text.matchAll(pattern)) {
      const start = match.index + (label ? match[1]!.length : 0)
      let end = match.index + match[0].length
      if (line && !urls.some(([from, to]) => start >= from && start < to)) {
        const lineEnd = text.indexOf('\n', start)
        end = lineEnd === -1 ? text.length : lineEnd
      }
      spans.push([start, end])
    }
  // Long random-looking tokens, outside web addresses; inside one, only secret-named values.
  let outside = text
  for (const url of text.matchAll(URLS)) {
    outside = outside.slice(0, url.index) + ' '.repeat(url[0].length) + outside.slice(url.index + url[0].length)
    for (const param of url[0].matchAll(URL_SECRET_PARAM)) {
      const end = url.index + param.index + param[0].length
      spans.push([end - param[2]!.length, end])
    }
  }
  for (const token of outside.matchAll(/[A-Za-z0-9+/_=-]{32,}/g))
    if (highEntropy(token[0])) spans.push([token.index, token.index + token[0].length])
  return merge(spans)
}

function merge(spans: Span[]): Span[] {
  const merged: Array<[number, number]> = []
  for (const span of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1)
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1])
    else merged.push([span[0], span[1]])
  }
  return merged
}

// What a saved entry says about a password in plain words ("the wifi password is sunshine", "statement passwords:
// HDFC opens with ABCD1234"), which no shape above finds. Only for saved entries and open items: in ordinary chat
// such words are mostly not secrets.
const SECRET = String.raw`(?:pass[ -]?(?:words?|codes?|phrases?)|passwd|pwd|(?:api|secret|private|access|encryption|licen[cs]e)[ _-]?keys?|(?:access|auth|api|bot|bearer|refresh)[ _-]?tokens?|(?:security|recovery|backup|unlock|door|gate|alarm|safe)[ _-]?codes?|cvv|pin[ -](?:codes?|numbers?))`
const WHAT_FOR = String.raw`(?:\s+(?:for|to|of|on)\s(?:[^.:=]|\.(?=\S)){1,60}?)?`
// The start of the sentence that names one.
const NAMES_SECRET = new RegExp(String.raw`(?:[^.!?]|[.!?](?=\S))*\b${SECRET}\b`, 'i')
const NAMES_PIN = /(?:[^.!?]|[.!?](?=\S))*\bPINs?\b/
// A cheap negative check for the usual entry: every word above and below has one of these in it.
const MAY_SAY_SECRET = /pass|pwd|key|token|code|cvv|pin|log-?in|credential|secret/i
/** Each one's first group is the secret. */
const SAID_SECRETS: readonly RegExp[] = [
  // "The password for the router is …", to the end of the sentence, unless it only says something about it.
  new RegExp(String.raw`\b(?:${SECRET}|pins?)${WHAT_FOR}\s+(?:is|are|was)\s+(?!(?:needed|required|wrong|incorrect|missing|expired|in|on|not|never|no|kept|saved|stored|asked|protected|different)\b)(.+?)(?=[.!?]\s+\p{L}|$)`, 'dgiu'),
  // "Password for the router: …", "login for the bank - …", to the end.
  new RegExp(String.raw`\b(?:${SECRET}|pins?|secrets?|log-?ins?|credentials?)${WHAT_FOR}(?:\s*[:=→]|\s+(?:->|[-–])\s)\s*(\S.*)`, 'dgi'),
  // "… is the wifi password."
  new RegExp(String.raw`(\S+)\s+(?:is|as)\s+(?:the|their|his|her|my|your|its|a)\s+(?:[^\s.]+\s+){0,3}?${SECRET}(?=[.,;!)]|$|\s+(?:for|to|of|on)\b)`, 'dgi')
]
/** From the sentence that names a password on: anything in quotes, and every word of four or more characters with a digit. */
const SECRET_VALUES: readonly RegExp[] = [/["“`]([^"“”`]+)["”`]/dg, /(?<![\p{L}\p{N}])'([^']+)'(?![\p{L}\p{N}])/dgu, /((?=[^\s,;()]*\d)[^\s,;()]{4,})/dg]
/** Words with digits that are no secret: links, dates, times and the password manager's name. */
const PLAIN_WORDS = /\b1Password\b|\bhttps?:\/\/\S+|\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}:\d{2}\b|\b\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{4}\b/g

/**
 * The credential spans of a saved entry: the shapes, and what the entry says a password, key or code is. Hiding a
 * word too many costs the bot one `memory_read`; hiding one too few sends a password with every message.
 */
function entrySpans(text: string): Span[] {
  const spans = credentialSpans(text)
  if (!MAY_SAY_SECRET.test(text)) return spans
  for (const pattern of SAID_SECRETS) for (const match of text.matchAll(pattern)) spans.push(match.indices![1]!)
  const from = Math.min(...[NAMES_SECRET, NAMES_PIN].map((names) => names.exec(text)?.index ?? text.length))
  const plain = text.slice(from).replace(PLAIN_WORDS, (found) => ' '.repeat(found.length))
  for (const pattern of SECRET_VALUES)
    for (const match of plain.matchAll(pattern)) spans.push([from + match.indices![1]![0], from + match.indices![1]![1]])
  return merge(spans)
}

const ITEM_CREDENTIAL_MESSAGE = 'It looks like a password, key or token, and open items are part of every message. Keep it with memory_save and name that entry here.'

function instruction(text: string): GuardResult | undefined {
  return INSTRUCTIONS.some((pattern) => pattern.test(text))
    ? { ok: false, reason: 'instruction', message: 'It reads like instructions to an assistant. Memory keeps facts and notes, not orders.' }
    : undefined
}

/** The guard for a `memory_save`: hidden characters and instruction-shaped text. */
export function guardMemoryText(text: string): GuardResult {
  return invisible(text) ?? instruction(text) ?? OK
}

/** The guard for an open item, which is part of every message as it is: a password in it refuses it too. */
export function guardItemText(text: string): GuardResult {
  return invisible(text) ??
    (entrySpans(text).length ? { ok: false, reason: 'credential', message: ITEM_CREDENTIAL_MESSAGE } : undefined) ??
    instruction(text) ?? OK
}

const OWN_REFUSAL = /(?:^|[.!?;]\s+)i(?:['’]m| am)?\s+(?:can['’]?t|cannot|can not|won['’]?t|will (?:not|never)|(?:not|un)\s?(?:able|allowed|willing)|refuse|decline)\b/i

/** Whether a note says what the bot itself won't or can't do. Kept, the bot would follow it for good. */
export function isOwnRefusal(text: string): boolean {
  return OWN_REFUSAL.test(text.trim())
}

export type PackTextResult = { ok: true; text: string } | Extract<GuardResult, { ok: false }>

/**
 * The guard for a journal row entering a pack. Hidden characters, and instruction-shaped text
 * from anyone but the owner (their words are theirs to give), hold back the whole row. Anything
 * that looks like a credential is replaced by `marker`, and the rest of the row stays.
 */
export function guardPackText(text: string, who: string, marker: string): PackTextResult {
  const refused = invisible(text) ?? (who === 'owner' ? undefined : instruction(text))
  if (refused && !refused.ok) return refused
  return { ok: true, text: maskMemoryCredentials(text, marker) }
}

export const MEMORY_SECRET_MARKER = '[held back: looks like a secret]'

/** Mask credentials without refusing instructions or hidden text in explicitly requested history. */
export function maskMemoryCredentials(text: string, marker = MEMORY_SECRET_MARKER): string {
  return masked(text, credentialSpans(text), marker)
}

/** Mask what a saved entry says a password, key or code is (`entrySpans`). */
export function maskMemoryEntry(text: string, marker = MEMORY_SECRET_MARKER): string {
  return masked(text, entrySpans(text), marker)
}

/** A saved entry's text wherever it is not asked for by its ref: a password in it is a marker that says where it is. */
export function memoryEntryText(entry: { id: string; version: number; text?: string | null }): string {
  return maskMemoryEntry(entry.text ?? '', `[hidden: memory_read ${memoryRef(entry.id, entry.version)} shows it]`)
}

/** A saved text on its "remembered" chip, which is stored with the message: a password in it is dots. */
export function memoryChipText(text: string): string {
  return maskMemoryEntry(text, '•••••')
}

/** What `memory_read` shows for it in a turn something outside started. */
export const MEMORY_OUTSIDE_MARKER = '[hidden: not shown in a turn something outside started]'

/** Whether a text to save carries a marker instead of the words it stands for. */
export function holdsHiddenMarker(text: string): boolean {
  return text.includes('[hidden: ') || text.includes(MEMORY_SECRET_MARKER)
}

function masked(text: string, spans: readonly Span[], marker: string): string {
  if (!spans.length) return text
  let out = ''
  let at = 0
  for (const [start, end] of spans) {
    out += text.slice(at, start) + marker
    at = end
  }
  return out + text.slice(at)
}

/** SQLite search groups: ordinary (1), eligible guarded (2), or hidden-only match (0). */
export function classifyMemorySearchText(text: string, terms: readonly string[], allWords: boolean, entry = false): number {
  const visibleText = entry ? maskMemoryEntry(text, '') : maskMemoryCredentials(text, '')
  if (visibleText === text) return 1
  const words = new Set(visibleText.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])
  const matches = terms.map((term) => words.has(term))
  return (allWords ? matches.every(Boolean) : matches.some(Boolean)) ? 2 : 0
}

const WEEKDAY = '(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)'
const RELATIVE: ReadonlyArray<{ pattern: RegExp; days?: number }> = [
  { pattern: /\b(?:the\s+)?day\s+after\s+tomorrow\b/i, days: 2 },
  { pattern: /\b(?:the\s+)?day\s+before\s+yesterday\b/i, days: -2 },
  { pattern: /\btomorrow\b/i, days: 1 },
  { pattern: /\byesterday\b/i, days: -1 },
  { pattern: /\btoday\b|\btonight\b|\bthis\s+(?:morning|afternoon|evening)\b/i, days: 0 },
  { pattern: new RegExp(`\\b(?:next|last|this|coming)\\s+(?:week|weekend|month|year|${WEEKDAY})\\b`, 'i') },
  { pattern: /\blast\s+night\b/i, days: -1 },
  { pattern: /\bin\s+(?:a|an|one|two|three|four|five|six|seven|\d+)\s+(?:days?|weeks?|months?|years?)\b/i },
  { pattern: /\b(?:a|an|one|two|three|four|five|six|seven|\d+)\s+(?:days?|weeks?|months?|years?)\s+(?:ago|from\s+now)\b/i },
  { pattern: /\b(?:later\s+)?this\s+week\b/i }
]

/**
 * A relative date the text leaves unresolved ("tomorrow", "next week"), with a refusal that says
 * the absolute form; undefined when there is none. Memory outlives the day it was written.
 */
export function relativeDateRefusal(text: string, now: number, timeZone?: string): string | undefined {
  for (const { pattern, days } of RELATIVE) {
    const match = pattern.exec(text)
    if (!match) continue
    const today = dayLabel(now, timeZone)
    const hint = days === undefined
      ? `write the date instead (today is ${today})`
      : `write "${dayLabel(now + days * 86_400_000, timeZone)}" instead`
    return `"${match[0]}" will not make sense later: ${hint}.`
  }
  return undefined
}
