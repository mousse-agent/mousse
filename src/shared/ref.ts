/**
 * Absolute references: `cmp_<26>:<local id>`, one of the owner's computers and an id there, meaning the same thing on every
 * device. Pure and browser-safe. See "The reference" in `docs/plans/computer-ids.md`. Strict: a bare id, a `nod_…:` id or a
 * computer part that is not a computer id is not a reference.
 */
import { ID_ALPHABET } from './net/ids'

declare const computerIdBrand: unique symbol
declare const refStringBrand: unique symbol

/** A computer's stable id: `cmp_` and 26 lowercase base32 characters. */
export type ComputerId = string & { readonly [computerIdBrand]: true }
/** A reference written as text: `<computer>:<id>`. */
export type RefString = string & { readonly [refStringBrand]: true }
/** One thing (thread, bot, project, job) on one computer. The kind comes from the field or link that holds it. */
export interface Ref {
  computer: ComputerId
  id: string
}

const COMPUTER_ID = new RegExp(`^cmp_[${ID_ALPHABET}]{26}$`)
/** What a local id may hold today: the character set of thread and bot links (UUIDs, `native-<scope>-<agentId>`, `bot_…`). */
const LOCAL_ID = /^[A-Za-z0-9_-]{1,200}$/
/** `cmp_` + 26, a colon, and the longest local id. */
const MAX_REF_LENGTH = 4 + 26 + 1 + 200

export function isComputerId(value: unknown): value is ComputerId {
  return typeof value === 'string' && COMPUTER_ID.test(value)
}

/** Whether `value` can be the local part of a reference. */
export function isLocalId(value: unknown): value is string {
  return typeof value === 'string' && LOCAL_ID.test(value)
}

/** The reference `value` writes, else undefined. Nothing is trimmed or case-folded. */
export function parseRef(value: unknown): Ref | undefined {
  if (typeof value !== 'string' || value.length > MAX_REF_LENGTH) return undefined
  const colon = value.indexOf(':')
  if (colon < 0) return undefined
  const computer = value.slice(0, colon)
  const id = value.slice(colon + 1)
  if (!isComputerId(computer) || !isLocalId(id)) return undefined
  return { computer, id }
}

/** `ref` as text. Throws on a ref no parser would read back. */
export function formatRef(ref: Ref): RefString {
  if (!isComputerId(ref.computer) || !isLocalId(ref.id)) throw new Error('Not a valid reference')
  return `${ref.computer}:${ref.id}` as RefString
}

export const THREAD_REF_LINK_PREFIX = 'mousse://thread/'
export const BOT_REF_LINK_PREFIX = 'mousse://bot/'

function parseLink(prefix: string, href: unknown): Ref | undefined {
  if (typeof href !== 'string' || href.slice(0, prefix.length).toLowerCase() !== prefix) return undefined
  return parseRef(href.slice(prefix.length).replace(/\/$/, ''))
}

/** `mousse://thread/<ref>`. */
export function threadRefLink(ref: Ref): string {
  return `${THREAD_REF_LINK_PREFIX}${formatRef(ref)}`
}

/** The thread a `mousse://thread/<ref>` link names (one trailing `/` allowed), else undefined. */
export function parseThreadRefLink(href: unknown): Ref | undefined {
  return parseLink(THREAD_REF_LINK_PREFIX, href)
}

/** `mousse://bot/<ref>`. */
export function botRefLink(ref: Ref): string {
  return `${BOT_REF_LINK_PREFIX}${formatRef(ref)}`
}

/** The bot a `mousse://bot/<ref>` link names (one trailing `/` allowed), else undefined. */
export function parseBotRefLink(href: unknown): Ref | undefined {
  return parseLink(BOT_REF_LINK_PREFIX, href)
}
