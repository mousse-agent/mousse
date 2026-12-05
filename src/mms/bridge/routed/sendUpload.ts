import { createHash } from 'node:crypto'
import { open, type FileHandle } from 'node:fs/promises'
import { NetError, newId, type BlobId } from '../../../shared/net'
import { ROUTED_STAGE_ITEM_BYTES, isStageId, type RoutedReply } from '../../../shared/bridge/routed'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { StagedBytes } from '../../netEngine/session/client'
import { isLinkLoss, refusalError } from './computerErrors'

/**
 * Where a message with large values stands on the sending computer, from its first byte to the other computer's receipt
 * (`routed.send.open`, the bulk lane, then the call that names the values). Nothing is saved here: what survives a
 * restart is the other computer's saved state of the send, which opening it again reads back.
 *
 * - `reserving`: asking the other computer where the send stands (it holds room for it the first time). `damaged`
 *   counts the values that arrived damaged so far.
 * - `sending`: it holds `held[i]` bytes of value `i`, in order; bytes go from there on the bulk lane.
 * - `complete`: it holds every value: the call that names them goes.
 * - `accepted`: that call was answered (`reply`, a refusal included): the message went, or was refused as a whole.
 * - `failed`: it ends with `error`, the message not sent.
 *
 * `sendTransition` is the only way from one to the next.
 */
export type SendState =
  | { kind: 'reserving'; damaged: number }
  | { kind: 'sending'; held: readonly number[]; damaged: number }
  | { kind: 'complete' }
  | { kind: 'accepted'; reply: RoutedReply }
  | { kind: 'failed'; error: unknown }

/**
 * What can happen to a send: the other computer said where it stands (`reserved`: `accepted` once the call that names
 * the values went through), holds more of a value (`held`), lost track of the bytes in flight (`lost`: the link went,
 * or a write was refused for its offset or because the value is no longer held), found a value damaged (`damaged`),
 * refused or could not be reached (`refused`: a refusal, the stall, a cancel), or answered the call that names the
 * values (`answered`).
 */
export type SendEvent =
  | { kind: 'reserved'; state: 'receiving' | 'complete' | 'accepted'; held: readonly number[] }
  | { kind: 'held'; item: number; received: number }
  | { kind: 'lost' }
  | { kind: 'damaged' }
  | { kind: 'refused'; error: unknown }
  | { kind: 'answered'; reply: RoutedReply }

/** A value may arrive damaged once and be sent again; a second time ends the send. */
const DAMAGED_MAX = 1

const damagedError = (): DomainRpcError =>
  new DomainRpcError('stage_corrupt', 'An attachment arrived damaged twice. Send the message again.')

/** The state a send of values of `sizes` bytes moves to from `state` on `event`. Nothing leaves `accepted` or `failed`. */
export function sendTransition(state: SendState, event: SendEvent, sizes: readonly number[]): SendState {
  if (state.kind === 'accepted' || state.kind === 'failed') return state
  if (event.kind === 'refused') return { kind: 'failed', error: event.error }
  if (state.kind === 'complete') return event.kind === 'answered' ? { kind: 'accepted', reply: event.reply } : state
  if (state.kind === 'reserving') {
    if (event.kind !== 'reserved') return state
    if (event.held.length !== sizes.length || event.held.some((held, index) => held < 0 || held > sizes[index]!))
      return { kind: 'failed', error: new DomainRpcError('bad_reply', 'The other computer sent an unreadable reply.') }
    if (event.state === 'accepted' || event.held.every((held, index) => held === sizes[index])) return { kind: 'complete' }
    return { kind: 'sending', held: event.held, damaged: state.damaged }
  }
  // `sending`
  if (event.kind === 'held') {
    const before = state.held[event.item]
    if (before === undefined || event.received <= before || event.received > sizes[event.item]!) return state
    const held = state.held.map((value, index) => (index === event.item ? event.received : value))
    return held.every((value, index) => value === sizes[index]) ? { kind: 'complete' } : { ...state, held }
  }
  if (event.kind === 'lost') return { kind: 'reserving', damaged: state.damaged }
  if (event.kind === 'damaged')
    return state.damaged < DAMAGED_MAX ? { kind: 'reserving', damaged: state.damaged + 1 } : { kind: 'failed', error: damagedError() }
  return state
}

/**
 * One value of a send: its size and digest, known before the send opens, and its bytes, read when they go. A value
 * kept in memory, or a file of up to 25 MiB, is read whole then, one value at a time (`read`). A value with `range`
 * (a file on disk, `valueOfFile`) is read only a bounded range at a time, from where the other computer holds it,
 * however large it is. Either throws what the person sees when the bytes are no longer those (a file changed or gone).
 */
export interface SendValue {
  size: number
  blob: BlobId
  read(): Promise<Uint8Array>
  /** The bytes from `start` up to `end`, at most `SEND_READ_BYTES`. */
  range?(start: number, end: number): Promise<Uint8Array>
}

/** How much of a value with `range` is read at once, and so in memory for it at most. */
export const SEND_READ_BYTES = 1024 * 1024

/** A value already in memory (a thread call's large value, as its JSON). */
export function valueOfBytes(bytes: Uint8Array): SendValue {
  return { size: bytes.length, blob: `blb_${createHash('sha256').update(bytes).digest('hex')}` as BlobId, read: async () => bytes }
}

/** Which file a handle has open, and which version of it: any write, rename over it or replacement changes one of these. */
async function versionOf(handle: FileHandle): Promise<string> {
  const found = await handle.stat({ bigint: true })
  return [found.dev, found.ino, found.size, found.mtimeNs, found.ctimeNs].join(':')
}

/**
 * The file at `path` as a value of a send, read only a bounded range at a time: its digest is worked out now
 * (`SEND_READ_BYTES` a read), and each range is read again when it goes. Each range comes only from the same file, at
 * the same version as when the digest was worked out (its device, inode, size, write and change times, checked before
 * and after the range is read), so no byte of another file or of another version of it ever goes: a file that is gone,
 * replaced or written since is refused with `changed()` instead.
 */
export async function valueOfFile(path: string, changed: () => Error): Promise<SendValue> {
  const handle = await open(path, 'r').catch(() => {
    throw changed()
  })
  let size: number
  let version: string
  const hash = createHash('sha256')
  try {
    version = await versionOf(handle)
    size = (await handle.stat()).size
    const chunk = Buffer.allocUnsafe(Math.min(SEND_READ_BYTES, Math.max(size, 1)))
    for (let at = 0; at < size; ) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - at), at)
      if (!bytesRead) throw changed()
      hash.update(chunk.subarray(0, bytesRead))
      at += bytesRead
    }
    // Written while its digest was worked out: the digest may be of no version of it.
    if ((await versionOf(handle)) !== version) throw changed()
  } finally {
    await handle.close()
  }
  const range = async (start: number, end: number): Promise<Uint8Array> => {
    if (start < 0 || end > size || end < start || end - start > SEND_READ_BYTES) throw new RangeError('A read outside the value.')
    let file: FileHandle | undefined
    try {
      file = await open(path, 'r')
      if ((await versionOf(file)) !== version) throw changed()
      const bytes = Buffer.allocUnsafe(end - start)
      for (let at = 0; at < bytes.length; ) {
        const { bytesRead } = await file.read(bytes, at, bytes.length - at, start + at)
        if (!bytesRead) throw changed()
        at += bytesRead
      }
      // Written while this range was read: these bytes may be of no version the digest names.
      if ((await versionOf(file)) !== version) throw changed()
      return bytes
    } catch (error) {
      throw error instanceof RangeError ? error : changed()
    } finally {
      await file?.close().catch(() => undefined)
    }
  }
  return {
    size,
    blob: `blb_${hash.digest('hex')}` as BlobId,
    range,
    // Whole only where a caller asks for it; a send reads `range`.
    read: async () => {
      const parts: Uint8Array[] = []
      for (let at = 0; at < size; at += SEND_READ_BYTES) parts.push(await range(at, Math.min(size, at + SEND_READ_BYTES)))
      return Buffer.concat(parts)
    }
  }
}

/**
 * A range of a value could not be read (a file changed or gone): what the bulk lane ends with when the stream it sends
 * on is still the one in use, carrying the read's own error (`cause`), which the send ends with.
 */
class StagedReadError extends NetError {
  constructor(cause: unknown) {
    super('internal', 'A value could not be read.', { cause })
  }
}

/** The bytes of `value` from `from` to its end, read a bounded range at a time as the bulk lane takes them. */
function rangedBytes(value: SendValue & { range: NonNullable<SendValue['range']> }, from: number): StagedBytes {
  return {
    byteLength: value.size - from,
    async *chunks() {
      for (let at = from; at < value.size; at += SEND_READ_BYTES)
        try {
          yield await value.range(at, Math.min(value.size, at + SEND_READ_BYTES))
        } catch (error) {
          throw new StagedReadError(error)
        }
    }
  }
}

/** What a send asks of the routed client: each call made the way every routed call is made. */
export interface SendDeps {
  /** `routed.send.open`, a change sent with a fresh request id each time (each answer is where the send stands now). */
  open(params: { send: string; method: string; items: Array<{ size: number; blob: BlobId }> }, signal: AbortSignal): Promise<RoutedReply>
  /**
   * The bytes of one value from `offset` to its end, on the bulk lane, in memory or read a range at a time; `onHeld`
   * hears what the other computer saved.
   */
  put(stage: string, offset: number, bytes: Uint8Array | StagedBytes, onHeld: (received: number) => void, signal: AbortSignal): Promise<number>
  /** After a lost link: waits for it to come back, or throws what the person sees (offline). */
  reconnected(signal: AbortSignal): Promise<void>
  /**
   * The call that names the values by the ids the other computer holds them under (`stages`, in order), sent once and
   * found again by its request id.
   */
  call(stages: readonly string[], signal: AbortSignal): Promise<RoutedReply>
  /** How long the send may go without the other computer holding more, before it ends with `stalled()`. */
  stallMs: number
  stalled(): Error
  /** Turns an error a write or a wait ended with into what the person sees. */
  explain(error: unknown): unknown
}

/** The send id of a call: the same for every attempt of the same request (`idem`), a fresh one for a call without. */
export function sendIdOf(method: string, idem: string | undefined): string {
  return `snd_${createHash('sha256').update(`${method}\n${idem ?? newId('rpc')}`).digest('hex').slice(0, 32)}`
}

/** What a write that ended says about the bytes in flight. */
function eventOfWriteError(error: unknown): SendEvent {
  if (error instanceof NetError && error.code === 'conflict') {
    const reason = (error.details as { reason?: unknown } | undefined)?.reason
    if (reason === 'stage_corrupt') return { kind: 'damaged' }
    if (reason === 'stage_offset' || reason === 'stage_not_found') return { kind: 'lost' }
  }
  if (isLinkLoss(error)) return { kind: 'lost' }
  return { kind: 'refused', error }
}

/**
 * Sends a message and its large values as one send, moving through `SendState`: opens it (the other computer holds
 * room for every value), sends each value's bytes on the bulk lane from what the other computer holds, and once it holds
 * them all makes the call that names them, which answers the receipt. A lost link waits for the link and asks where the
 * send stands again; a retry of the same request (`send`) finds the bytes already there, or that the message was
 * accepted. There is no fixed total time: the send ends only when the other computer has held no more for `stallMs`.
 */
export async function sendWithValues(
  values: readonly SendValue[],
  request: { send: string; method: string },
  deps: SendDeps,
  outer: AbortSignal,
  limits: { item?: number } = {}
): Promise<RoutedReply> {
  // Larger values only where the caller says so (values read a range at a time, to a computer that takes them).
  const max = limits.item ?? ROUTED_STAGE_ITEM_BYTES
  for (const value of values)
    if (value.size > max || (value.size > ROUTED_STAGE_ITEM_BYTES && !value.range))
      throw new DomainRpcError('too_large', 'That is too large to send to another computer.', { bytes: value.size, max })
  const sizes = values.map((value) => value.size)
  const items = values.map(({ size, blob }) => ({ size, blob }))
  // The bytes of the value being sent, read once for all its writes (a lost link sends the rest of it again).
  let reading: { index: number; bytes: Promise<Uint8Array> } | undefined
  const bytesOf = (index: number): Promise<Uint8Array> => {
    if (reading?.index !== index) reading = { index, bytes: values[index]!.read() }
    return reading.bytes
  }
  const stall = new AbortController()
  const signal = AbortSignal.any([outer, stall.signal])
  let timer: ReturnType<typeof setTimeout> | undefined
  const moved = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => stall.abort(new DOMException('The send stopped moving.', 'TimeoutError')), deps.stallMs)
    timer.unref?.()
  }
  let state: SendState = { kind: 'reserving', damaged: 0 }
  let stages: string[] = []
  const heldIn = (at: SendState): number =>
    at.kind === 'sending' ? at.held.reduce((sum, value) => sum + value, 0) : at.kind === 'complete' || at.kind === 'accepted' ? Number.MAX_SAFE_INTEGER : -1
  let most = -1
  const step = (event: SendEvent): void => {
    state = sendTransition(state, event, sizes)
    // Progress is more held than ever before in this send, so a link that keeps dropping without getting further stalls.
    if (heldIn(state) > most) {
      most = heldIn(state)
      moved()
    }
  }
  // `step` moves the state from inside callbacks, so it is read afresh each time round.
  const latest = (): SendState => state
  const stopped = (error: unknown): SendEvent => ({
    kind: 'refused',
    error: stall.signal.aborted && !outer.aborted ? deps.stalled() : signal.aborted ? new DomainRpcError('cancelled', 'The request was cancelled.') : deps.explain(error)
  })
  try {
    moved()
    for (let now = latest(); now.kind !== 'accepted' && now.kind !== 'failed'; now = latest()) {
      if (now.kind === 'reserving') {
        try {
          const reply = await deps.open({ ...request, items }, signal)
          if (!reply.ok) throw refusalError(reply.error)
          const result = reply.result as { state?: unknown; items?: Array<{ stage?: unknown; received?: unknown }> } | undefined
          const answered = Array.isArray(result?.items) ? result.items : []
          if (
            (result?.state !== 'receiving' && result?.state !== 'complete' && result?.state !== 'accepted') ||
            answered.length !== items.length ||
            answered.some((item) => !isStageId(item.stage) || !Number.isSafeInteger(item.received))
          )
            throw new DomainRpcError('bad_reply', 'The other computer sent an unreadable reply.')
          stages = answered.map((item) => item.stage as string)
          step({ kind: 'reserved', state: result.state, held: answered.map((item) => item.received as number) })
        } catch (error) {
          step(signal.aborted ? stopped(error) : { kind: 'refused', error })
        }
        continue
      }
      if (now.kind === 'sending') {
        const index = now.held.findIndex((held, at) => held < sizes[at]!)
        const from = now.held[index]!
        const value = values[index]!
        let bytes: Uint8Array | StagedBytes
        try {
          bytes = value.range ? rangedBytes(value as Parameters<typeof rangedBytes>[0], from) : (await bytesOf(index)).subarray(from)
        } catch (error) {
          // The value is no longer what the send opened with: it ends, and the message does not go.
          step({ kind: 'refused', error })
          continue
        }
        try {
          const end = await deps.put(stages[index]!, from, bytes, (received) => step({ kind: 'held', item: index, received }), signal)
          step({ kind: 'held', item: index, received: end })
        } catch (error) {
          if (signal.aborted) {
            step(stopped(error))
            continue
          }
          // A range of the value could not be read: the value is no longer what the send opened with, as above.
          if (error instanceof StagedReadError) {
            step({ kind: 'refused', error: error.cause })
            continue
          }
          const event = eventOfWriteError(error)
          // The link went: the send waits for it before it asks where it stands.
          if (event.kind === 'lost' && isLinkLoss(error))
            try {
              await deps.reconnected(signal)
            } catch (lost) {
              step(signal.aborted ? stopped(lost) : { kind: 'refused', error: lost })
              continue
            }
          step(event.kind === 'refused' ? stopped(error) : event)
        }
        continue
      }
      // `complete`: the message goes. Its own deadline is the call's, from now; the stall no longer applies.
      clearTimeout(timer)
      try {
        step({ kind: 'answered', reply: await deps.call(stages, outer) })
      } catch (error) {
        step({ kind: 'refused', error })
      }
    }
  } finally {
    clearTimeout(timer)
  }
  const end = latest()
  if (end.kind === 'accepted') return end.reply
  throw (end as Extract<SendState, { kind: 'failed' }>).error
}
