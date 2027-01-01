import { createHash } from 'node:crypto'
import type { GroupMessageFile } from '../../../shared/groupFiles'
import type { ResponderChange, ResponderPlace } from '../../../shared/groupResponders'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { validMessageFiles } from '../validation'
import { ASKED, type Asked } from './botAsks'

/** What the responder asks of the Groups client with a bot's key, and takes back. Any other shape is refused. */

type Rule = (value: unknown) => boolean
type Fields = Record<string, Rule>

export const operation = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
export const refusal = (code: string) => new DomainRpcError(code, 'Group request could not be completed')

const shape = (value: unknown, required: Fields, optional: Fields = {}): boolean => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const given = value as Record<string, unknown>
  return (
    Object.keys(required).every((key) => Object.hasOwn(given, key)) &&
    Object.keys(given).every((key) => {
      const rule = Object.hasOwn(required, key) ? required[key] : Object.hasOwn(optional, key) ? optional[key] : undefined
      return !!rule && rule(given[key])
    })
  )
}

const id: Rule = (v) => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v)
const count: Rule = (v) => typeof v === 'string' && /^(0|[1-9]\d{0,18})$/.test(v) && BigInt(v) <= 0x7fffffffffffffffn
/** How far a bot has read, as the client gave it out: kept and given back as it is. A number is one too, as an earlier Mousse kept it. */
const readTo: Rule = (v) => typeof v === 'string' && /^[0-9a-f]{1,4096}$/.test(v)
const token: Rule = (v) => typeof v === 'string' && /^[A-Za-z0-9_:.-]{1,128}$/.test(v)
const owner: Rule = (v) => typeof v === 'string' && /^[a-z0-9]{1,64}$/.test(v)
const route: Rule = (v) => typeof v === 'string' && v.length >= 1 && v.length <= 200 && !/[\p{Cc}\p{Cs}]/u.test(v)
const name: Rule = (v) =>
  typeof v === 'string' &&
  !!v &&
  !/^\p{White_Space}|\p{White_Space}$/u.test(v) &&
  v.normalize() === v &&
  [...v].length <= 120 &&
  !/[\p{Cc}\p{Cs}]/u.test(v)
const instructions: Rule = (v) => typeof v === 'string' && v.length <= 2000 && !/\p{Cs}/u.test(v)
const people: Rule = (v) => Array.isArray(v) && v.length >= 1 && v.length <= 100 && v.every(id) && new Set(v).size === v.length

const place: Fields = { groupId: id, channelId: id, memberId: id }
const settings: Fields = { name, instructions, instanceId: route, model: route, allowed: people }
const everyone: Rule = (v) => v === true
const look: Rule = (v) => typeof v === 'string' && v.length <= 64 && /^v1(?:\|[a-z0-9_]{1,16}){5}$/.test(v)
/** Everyone, or the people on the list: never both, so the list can't look like a limit that is not there. */
const oneRule = (value: unknown) => {
  const { everyone, allowed, memberId } = value as ResponderChange
  return !everyone || (allowed.length === 1 && allowed[0] === memberId)
}
/** No bot follows itself up. */
const notItself = (value: unknown) => {
  const { botId, followUp } = value as ResponderChange
  return followUp === undefined || followUp !== botId
}
export const validPlace = (value: unknown): value is ResponderPlace => shape(value, place)
export const validPause = (value: unknown): value is ResponderPlace & { botId: string; account: string } =>
  shape(value, { ...place, botId: id, account: owner })
export const validChange = (value: unknown): value is ResponderChange =>
  shape(value, { ...place, ...settings, opId: token, expectedRevision: count, account: owner }, { botId: id, everyone, followUp: id, look }) && oneRule(value) && notItself(value)

/**
 * A save this bot came from or was changed by, and the digest of what it asked. Repeated, it changes nothing.
 * `edit`: it named the bot. `over`: a pause came before it was done, so it never will be.
 */
export type SavedAs = { opId: string; request: string; edit?: true; over?: true }
const savedAs: Rule = (v) =>
  shape(v, { opId: token, request: (r) => typeof r === 'string' && /^[0-9a-f]{64}$/.test(r) }, { edit: (e) => e === true, over: (o) => o === true })

/** One bot's settings and how far it has come, as kept on this computer. Its look is kept by the Group. */
export type Kept = Omit<ResponderChange, 'botId' | 'look'> & {
  v: 1
  profile: string
  /** Missing until the Group confirmed the new bot. */
  botId?: string
  /** Every save that made it, so none of them makes another, and the latest that changed it. */
  saves: SavedAs[]
  /** It never was on yet: a new save for a bot of its name here goes on with it. */
  unfinished?: true
  enabled: boolean
  /** Once enrolled, local settings can never authorize an answer again. */
  enrolled?: true
  personal?: import('../runtime/livePersonal').PersonalBinding
  /** The place of the last mention that is done with. Missing: mentions up to now are not answered. */
  cursor?: string
  /** The mention being answered. */
  pending?: Pending
}
type Pending = Pick<Mention, 'messageId' | 'memberId' | 'botId' | 'askerId' | 'parentId'> & {
  /** Its place: where the bot goes on once this is done. */
  cursor: string
  asks: number
  proof?: { grant: string; textDigest: string; filesDigest?: string }
  reply?: string
  /** By message of `reply`: which of the many bots it tags are asked, once that was chosen (`Asked`). */
  asked?: Record<string, Asked>
  /** Of the words it answers. Missing: kept by a Mousse from before a question could be edited. */
  version?: string
  /** The earlier messages the bot was given, each with the version of its words. */
  read?: Read[]
  /** It did something outside the Group for these words, so its answer to them is posted whatever they say by now. */
  acted?: true
  /** The first message of the answer, once it is posted. */
  first?: string
  /** A bot's words, whoever's name they came under. */
  delegated?: true
  /** Its first answer was refused for what it told of other channels: this question gets nothing of them. */
  apart?: true
  /** What it was given of other channels, each with the version of its words. */
  elsewhere?: ReadElsewhere[]
}
/** The bot that asked and the person it asked for: both, or neither for a person's own mention. */
const chain = (value: unknown) => {
  const { botId, askerId } = value as Pick<Mention, 'botId' | 'askerId'>
  return (botId === undefined) === (askerId === undefined)
}
const pending: Rule = (v) =>
  shape(v, { cursor: readTo, messageId: id, memberId: id, asks: (n) => Number.isSafeInteger(n) }, {
    version: token,
    parentId: id,
    first: id,
    acted: (a) => a === true,
    read: (r) => Array.isArray(r) && r.every((one) => Array.isArray(one) && one.length === 2 && id(one[0]) && token(one[1])),
    botId: id,
    askerId: id,
    delegated: (d) => d === true,
    apart: (a) => a === true,
    elsewhere: (r) => Array.isArray(r) && r.every((one) => Array.isArray(one) && one.length === 3 && id(one[0]) && id(one[1]) && token(one[2])),
    reply: (r) => typeof r === 'string',
    asked: (a) => !!a && typeof a === 'object' && !Array.isArray(a) && Object.entries(a).every(([n, which]) => /^[0-9]$/.test(n) && [...ASKED, 'old'].includes(which)), // 'old': only of an earlier Mousse, whose answer is taken over
    proof: (p) => shape(p, { grant: (g) => typeof g === 'string' && !!g, textDigest: (d) => typeof d === 'string' && /^[0-9a-f]{64}$/.test(d) }, { filesDigest: (d) => typeof d === 'string' && /^[0-9a-f]{64}$/.test(d) })
  }) && chain(v)
export const validKept = (value: unknown): value is Kept =>
  shape(
    value,
    { ...place, ...settings, ...unboundRoute(value), opId: token, expectedRevision: count, account: owner, v: (v) => v === 1, profile: (v) => typeof v === 'string', enabled: (v) => typeof v === 'boolean', saves: (v) => Array.isArray(v) && v.length >= 1 && v.every(savedAs) },
    { botId: id, everyone, followUp: id, personal: p => shape(p, {
      groupId: id, channelId: id, botId: id, memberId: id, mousseBotId: token, opId: token,
      epoch: token, owner: token, admission: a => !!a && typeof a === 'object'
    }), enrolled: (e) => e === true, unfinished: (v) => v === true, cursor: readTo, pending }
  ) && oneRule(value) && notItself(value)

function unboundRoute(value: unknown): Fields {
  const row = value as Partial<Kept> | null
  if (!row?.personal || row.instanceId !== '' || row.model !== '') return {}
  return { instanceId: v => v === '', model: v => v === '' }
}

const strict = <T>(value: unknown, valid: boolean): T => {
  if (!valid) throw refusal('unavailable')
  return value as T
}

export const registered = (value: unknown) => strict<{ revision: string; botId: string }>(value, shape(value, { revision: count, botId: id }))

/** The bots whose keys this computer holds in that Group. */
export function runHere(value: unknown, groupId: string): string[] {
  const bots: Rule = (v) => Array.isArray(v) && v.every((bot) => shape(bot, { botId: id, name: (n) => typeof n === 'string' }))
  const given = strict<{ bots: { botId: string }[] }>(value, shape(value, { groupId: (v) => v === groupId, bots }))
  return given.bots.map((bot) => bot.botId)
}

/** A message and which of its words were read. */
export type Read = [messageId: string, version: string]
/** The same of another channel than the bot's own. */
export type ReadElsewhere = [channelId: string, messageId: string, version: string]

/**
 * A message that names the bot, as it stands now. One written by another bot also has `botId`, that bot, and `askerId`,
 * the person whose message began it all. `memberId` is then the owner of the bot that wrote it, who asked nothing.
 */
export type Mention = {
  /** Its number among the bot's mentions. Only good for comparing: after the server was restored from a backup they begin again lower. */
  cursor: string
  /** What is given back once it is done, to go on after it. */
  place: string
  channelId: string
  messageId: string
  memberId: string
  sequence: string
  /** Which words these are, and for another bot's question those it all began with. Given back as it is. */
  version: string
  /** When it was written, and when the server took it. */
  created: number
  committed: number
  text: string
  botId?: string
  askerId?: string
  /** It was asked in the replies to that message. The answer goes there too. */
  parentId?: string
  people?: string[]
  /** This bot replied to it already. */
  answered?: true
  truncated?: true
  allowed?: boolean
  files?: GroupMessageFile[]
  fallback?: true
}
/** `place`: where the whole list is now. `reset`: the server was restored from a backup from before the place that was asked from. */
export type Mentions = { head: string; place: string; reset?: true; mentions: Mention[] }

/** A page of the bot's mentions: its own, each after the one before it. Other bots' only when they were asked for. */
export function mentionsPage(value: unknown, groupId: string, botId: string, bots = false): Mentions {
  let last: bigint | undefined
  const mention: Rule = (v) => {
    const fields = {
      cursor: count, place: readTo, channelId: id, messageId: id, memberId: id, sequence: count, version: token, created: Number.isSafeInteger, committed: Number.isSafeInteger,
      text: (t: unknown) => typeof t === 'string'
    }
    const other: Fields = bots ? { botId: (b) => id(b) && b !== botId, askerId: id } : {}
    if (!shape(v, fields, { parentId: id, people: (p) => Array.isArray(p) && p.every(id), answered: (a) => a === true, truncated: (t) => t === true, allowed: (a) => typeof a === 'boolean', files: validMessageFiles, fallback: (f) => f === true, ...other }) || !chain(v)) return false
    const cursor = BigInt((v as Mention).cursor)
    const later = last === undefined || cursor > last
    last = cursor
    return later
  }
  const given = { groupId: (g: unknown) => g === groupId, botId: (b: unknown) => b === botId, start: count, head: count, place: readTo, mentions: (m: unknown) => Array.isArray(m) && m.every(mention) }
  return strict(value, shape(value, given, { reset: (r) => r === true }))
}

export const posted = (value: unknown) => strict<{ messageId: string; sequence: string }>(value, shape(value, { messageId: id, sequence: count }))

/** The ID of a reply that was posted, also of one that is no longer kept there. An unknown status must not cause another send. */
export function settledReply(value: unknown): string | undefined {
  if (shape(value, { state: s => s === 'not_committed', messageId: id })) return undefined
  if (shape(value, { state: s => s === 'committed' || s === 'purged', messageId: id, sequence: count })) return (value as { messageId: string }).messageId
  throw refusal('cannot_check')
}
