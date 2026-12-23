/**
 * What crosses for a live view (`docs/plans/live-views.md`): the state of one subject once, then only what changed. The
 * same rules run in the phone app, which keeps a copy of this file. It holds no state and touches no service.
 */
import { NetError } from '../net/errors'

/** The subjects a device may follow. The bot kinds ride on the bot label, every other on the thread one. */
export const LIVE_KINDS = ['lists', 'thread', 'terminal', 'bots', 'bot'] as const
export type LiveKind = (typeof LIVE_KINDS)[number]
export const isBotLiveKind = (kind: LiveKind): boolean => kind === 'bots' || kind === 'bot'

/** What a view is about. `botId` with `ptyId` is a terminal of a bot, `threadId` with `ptyId` one of a thread. */
export interface LiveSubject {
  kind: LiveKind
  threadId?: string
  ptyId?: string
  botId?: string
}

/** Up to where a reader has everything: `run` names the history, `seq` the last change of it in a batch applied whole. */
export interface LivePosition {
  run: string
  seq: number
}

export interface LiveChange {
  type: string
  data: unknown
}

/** One unit: applied whole or not at all, and complete up to `at`. */
export type LiveBatch =
  | { at: LivePosition; full: unknown }
  | { at: LivePosition; changes: LiveChange[] }

/** Bytes of JSON in one message; a message holds at most 64 KiB with its header. */
export const LIVE_PART_BYTES = 48 * 1024
/** Bytes of JSON one batch may take: the whole state of the largest thread shown. */
export const LIVE_BATCH_BYTES = 32 * 1024 * 1024

const ID = /^[^\u0000-\u001f]{1,512}$/
const isId = (value: unknown): value is string => typeof value === 'string' && ID.test(value)

export function readPosition(value: unknown): LivePosition | undefined {
  const at = value as Partial<LivePosition> | null | undefined
  return at && typeof at === 'object' && isId(at.run) && Number.isSafeInteger(at.seq) && at.seq! >= 0
    ? { run: at.run, seq: at.seq! }
    : undefined
}

/** The subject a `view` message names, or `bad_request`: each kind takes its own ids and no other. */
export function readSubject(header: Record<string, unknown>): LiveSubject {
  const kind = header.kind as LiveKind
  if (!LIVE_KINDS.includes(kind)) throw new NetError('bad_request')
  const ids = (['threadId', 'ptyId', 'botId'] as const).filter((key) => header[key] !== undefined)
  if (!ids.every((key) => isId(header[key]))) throw new NetError('bad_request')
  const wanted: Record<LiveKind, readonly string[]> = {
    lists: [''],
    thread: ['threadId'],
    terminal: ['threadId,ptyId', 'ptyId,botId'],
    bots: [''],
    bot: ['botId']
  }
  if (!wanted[kind].includes(ids.join(','))) throw new NetError('bad_request')
  return Object.assign({ kind }, ...ids.map((key) => ({ [key]: header[key] })))
}

/** One name for one subject, for maps. */
export const subjectKey = (subject: LiveSubject): string =>
  [subject.kind, subject.threadId ?? '', subject.botId ?? '', subject.ptyId ?? ''].join('\n')

/** The JSON of a batch or notice, in the pieces its messages carry. At least one, so an empty batch still says `seq`. */
export function liveParts(json: string): Uint8Array[] {
  const bytes = new TextEncoder().encode(json)
  if (bytes.byteLength > LIVE_BATCH_BYTES) throw new NetError('too_large')
  const parts: Uint8Array[] = []
  for (let at = 0; at < bytes.byteLength || !parts.length; at += LIVE_PART_BYTES)
    parts.push(bytes.subarray(at, at + LIVE_PART_BYTES))
  return parts
}

/** Puts the parts of one batch or notice together again. */
export class LiveParts {
  private parts: Uint8Array[] = []
  private bytes = 0

  /** The value once its last part is in. Throws `bad_request` for JSON it cannot read, `too_large` past the bound. */
  add(part: Uint8Array | undefined, more: boolean): { value: unknown } | undefined {
    if (part) {
      this.bytes += part.byteLength
      if (this.bytes > LIVE_BATCH_BYTES) throw new NetError('too_large')
      this.parts.push(part)
    }
    if (more) return undefined
    const whole = new Uint8Array(this.bytes)
    let at = 0
    for (const piece of this.parts) {
      whole.set(piece, at)
      at += piece.byteLength
    }
    this.clear()
    try {
      return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(whole)) }
    } catch {
      throw new NetError('bad_request', 'Unreadable live view message.')
    }
  }

  clear(): void {
    this.parts = []
    this.bytes = 0
  }
}

/** A message of an open view, once whole. */
export type LiveMessage = { batch: LiveBatch } | { notice: LiveChange }

/** Reads the messages of one open view. */
export class LiveMessages {
  private readonly batch = new LiveParts()
  private readonly notice = new LiveParts()

  read(header: Record<string, unknown>, parts: readonly Uint8Array[]): LiveMessage | undefined {
    if (header.t === 'notice') {
      const whole = this.notice.add(parts[0], header.more === true)
      if (!whole) return undefined
      if (!isId(header.type)) throw new NetError('bad_request')
      return { notice: { type: header.type, data: whole.value } }
    }
    if (header.t !== 'batch') throw new NetError('bad_request')
    const at = readPosition(header)
    if (!at) throw new NetError('bad_request')
    const whole = this.batch.add(parts[0], header.more === true)
    if (!whole) return undefined
    if (header.full === true) return { batch: { at, full: whole.value } }
    const changes = whole.value
    if (
      !Array.isArray(changes) ||
      !changes.every((change) => change && typeof change === 'object' && isId((change as LiveChange).type))
    )
      throw new NetError('bad_request')
    return { batch: { at, changes: changes as LiveChange[] } }
  }
}

/**
 * Whether a batch is applied to what `held` says the reader has. A batch no newer than that is left out: after a move to
 * another path the new stream may start behind the old one, and what it sends next holds everything after its own start.
 */
export function takesBatch(held: LivePosition | undefined, batch: LiveBatch): boolean {
  if ('full' in batch) return !held || held.run !== batch.at.run || batch.at.seq >= held.seq
  return !!held && held.run === batch.at.run && batch.at.seq >= held.seq
}
