import { createHash, randomUUID, type Hash } from 'node:crypto'
import { closeSync, fstatSync, ftruncateSync, mkdirSync, openSync, rmSync, statfsSync } from 'node:fs'
import { open, readdir, rm, stat, type FileHandle } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { shownBytes, stageNoRoomText } from '../../../shared/net/errors'
import {
  BLOB_CHUNK_BYTES,
  NetError,
  type BlobId,
  type NodeId,
  type RpcArtifactRef
} from '../../../shared/net'
import {
  ROUTED_SEND_ACCEPTED_TTL_MS,
  ROUTED_STAGE_CALLER_BYTES,
  ROUTED_STAGE_DISK_RESERVE_BYTES,
  ROUTED_STAGE_ITEM_BYTES,
  ROUTED_STAGE_PART_BYTES,
  ROUTED_STAGE_TOTAL_BYTES,
  ROUTED_STAGE_TTL_MS,
  ROUTED_STAGE_WINDOW_PARTS,
  isStageId,
  type RoutedReply
} from '../../../shared/bridge/routed'
import { engineLimits } from '../../netEngine/limits'
import type { StagedWrite } from '../../netEngine/session/host'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { BlobStore, Clock, RpcContext, StreamStore } from '../../net/contracts'
import type { NetDatabase } from '../../net/store/database'

export interface RoutedStagingOptions {
  db: NetDatabase
  /** Where the uploaded bytes live: the Net blob store. */
  blobs: BlobStore
  /** The stream that carried an upload is emptied when its staged value is used or expires. */
  store: Pick<StreamStore, 'head' | 'truncate'>
  clock: Pick<Clock, 'now'>
  /** Reads the bytes of an upload that belongs to this request (the request-bound artifact). */
  readInput(ref: RpcArtifactRef, context: RpcContext): Uint8Array
  /**
   * Where values sent a part at a time (`routed.stage.part`) are written, one file each. Files and their progress are
   * kept across a restart, so the caller goes on from there; files nothing holds any more are removed in the
   * background after the start.
   */
  folder: string
  /** Bytes free on the disk `folder` is on; undefined when that can't be read. Default: the disk's own count. */
  freeBytes?: () => number | undefined
  limits?: {
    item?: number
    caller?: number
    total?: number
    ttlMs?: number
    sweepMs?: number
    tidyDelayMs?: number
    /** How long a send the owner accepted is still answered as accepted. Default `ROUTED_SEND_ACCEPTED_TTL_MS`. */
    acceptedTtlMs?: number
    /** How often a bulk write saves what it holds. Default the engine's `uploadSaveBytes`. */
    saveBytes?: number
    /** Free disk a send never takes. Default `ROUTED_STAGE_DISK_RESERVE_BYTES`. */
    diskReserve?: number
  }
}

/** One part of a value sent a part at a time, as `routed.stage.part` takes it after its checks. */
export interface StagePart {
  offset: number
  data: Buffer
  /** The first part from a caller from before `routed.stage.open`: the whole value's size and digest. */
  size?: number
  blob?: BlobId
  /** The id `routed.stage.open` (or that first part) was answered with. */
  stage?: string
}

/**
 * Where a value sent a part at a time stands. It is saved with the value, so a restart on either side finds it:
 *
 * - `receiving`: the first `received` bytes are held, in order (parts that came ahead of them are not part of the
 *   state; a restart drops them and the caller sends them again).
 * - `complete`: every byte is in and matches the digest the value was opened with. Only now may a call use it.
 * - `failed`: it ends here, for `reason`: `damaged` (the bytes did not match the digest) or `lost` (its file is gone).
 *   Its bytes are dropped; opening the same value again starts a new one.
 *
 * `partedTransition` is the only way from one to the next.
 */
export type PartedState =
  | { kind: 'receiving'; received: number }
  | { kind: 'complete' }
  | { kind: 'failed'; reason: 'damaged' | 'lost' }

/**
 * What can happen to a value sent a part at a time:
 *
 * - `held`: the bytes held in order grew to `received`; at the value's size, `matches` says whether they match its
 *   digest.
 * - `found`: its file as found the first time this run looks at it (`size` undefined: no file).
 */
export type PartedEvent =
  | { kind: 'held'; received: number; matches?: boolean }
  | { kind: 'found'; size: number | undefined }

/** The state a value of `size` bytes moves to from `state` on `event`. Nothing leaves `failed`. */
export function partedTransition(state: PartedState, event: PartedEvent, size: number): PartedState {
  if (state.kind === 'failed') return state
  if (event.kind === 'found') {
    if (event.size === undefined) return { kind: 'failed', reason: 'lost' }
    const held = state.kind === 'complete' ? size : state.received
    // A file shorter than what was held lost its end: it goes back to its last whole part.
    return event.size >= held ? state : { kind: 'receiving', received: event.size - (event.size % ROUTED_STAGE_PART_BYTES) }
  }
  if (state.kind === 'complete' || event.received <= state.received) return state
  if (event.received > size) throw new RangeError('More bytes held than the value has.')
  if (event.received < size) return { kind: 'receiving', received: event.received }
  return event.matches ? { kind: 'complete' } : { kind: 'failed', reason: 'damaged' }
}

/**
 * Where a send stands on the computer taking it (`routed.send.open`): a message and the large values it carries,
 * named by one id the caller keeps for every attempt of the same request. It is saved with the send:
 *
 * - `receiving`: some value of its manifest is not complete yet (each value's own `PartedState` says how far it is).
 * - `complete`: every value is in and matches its digest. Only now may the call that names them run.
 * - `accepted`: that call went through. The values are gone; the send is kept, so a retry of the same request is told
 *   so and sends no bytes, and the call itself is answered from the ledger with its first result.
 *
 * `sendTransition` is the only way from one to the next.
 */
export type ReceivedSendState = { kind: 'receiving' } | { kind: 'complete' } | { kind: 'accepted' }

/**
 * What can happen to a send: its values were looked at (`items`: whether every one is complete), or the call that names
 * them went through (`accepted`).
 */
export type ReceivedSendEvent = { kind: 'items'; complete: boolean } | { kind: 'accepted' }

/** The state a send moves to from `state` on `event`. Nothing leaves `accepted`; only a complete send is accepted. */
export function sendTransition(state: ReceivedSendState, event: ReceivedSendEvent): ReceivedSendState {
  if (state.kind === 'accepted') return state
  if (event.kind === 'accepted') {
    if (state.kind !== 'complete') throw new RangeError('A send is accepted only once every value of it is in.')
    return { kind: 'accepted' }
  }
  if (event.complete) return state.kind === 'complete' ? state : { kind: 'complete' }
  // A value it had lost its file (a restart cut it back): the send takes bytes again.
  return state.kind === 'receiving' ? state : { kind: 'receiving' }
}

/** One value of a send's manifest, in order: its size and digest. */
export interface SendItem {
  size: number
  blob: BlobId
}

/** A send as saved: who sent it, for which method, a digest of its manifest, its state and when it last moved. */
interface SendRow {
  caller: string
  send: string
  method: string
  manifest: string
  state: string
  touched_at: number
}

/**
 * The id of the `index`th value of a send: the same for every attempt of it, so the call that names its values carries
 * the same parameters each time and a retry is answered from the ledger with the first result.
 */
export function sendItemId(caller: string, send: string, index: number, item: SendItem): string {
  const key = [caller, send, index, item.size, item.blob].join('\n')
  return `stg_${createHash('sha256').update(key).digest('hex').slice(0, 32)}`
}

/** The digest of a value of no bytes: one is held as soon as its send opens, with nothing to write. */
const EMPTY_BLOB = `blb_${createHash('sha256').digest('hex')}`

/** A send naming a value of no bytes under another digest is refused: no bytes could ever match it. */
const emptyRefusal = (items: readonly SendItem[]): RoutedReply | undefined =>
  items.some((item) => item.size === 0 && item.blob !== EMPTY_BLOB)
    ? refusal('stage_corrupt', 'That value arrived damaged. Send it again.')
    : undefined

const manifestOf = (method: string, items: readonly SendItem[]): string =>
  createHash('sha256')
    .update(JSON.stringify({ method, items: items.map((item) => [item.size, item.blob]) }))
    .digest('hex')

/** A refusal of a bulk write: the reason crosses the wire, so the caller knows to ask again where the send stands. */
const writeRefused = (reason: 'stage_not_found' | 'stage_offset' | 'stage_corrupt' | 'stage_unavailable'): NetError =>
  new NetError('conflict', undefined, { details: { reason } })

/** What a running digest says once fed every byte of a value: its digest as the value names it. */
const digestOf = (hash: Hash): string => `blb_${hash.copy().digest('hex')}`

/** How often bytes coming in for a send keep it, and its other values, another `ROUTED_STAGE_TTL_MS`. */
const SEND_KEPT_EVERY_MS = 60_000

/** How much of a file one read takes, when a value is read back (its saved start after a restart, or for its call). */
const READ_CHUNK_BYTES = 1024 * 1024

/** Writes all of `data` at `position` through `handle`. */
async function writeAll(handle: FileHandle, data: Uint8Array, position: number): Promise<void> {
  for (let written = 0; written < data.byteLength; ) {
    const { bytesWritten } = await handle.write(data, written, data.byteLength - written, position + written)
    written += bytesWritten
  }
}

/** Takes the first `bytes` bytes off `chunks` (which hold at least that many), leaving the rest. */
function takeBytes(chunks: Buffer[], bytes: number): Buffer[] {
  const taken: Buffer[] = []
  for (let left = bytes; left > 0; ) {
    const first = chunks[0]!
    if (first.length <= left) {
      taken.push(chunks.shift()!)
      left -= first.length
    } else {
      taken.push(first.subarray(0, left))
      chunks[0] = first.subarray(left)
      left = 0
    }
  }
  return taken
}

/**
 * What this run keeps in memory for a value whose bytes are arriving, beside its saved state. Never saved: after a
 * restart it is built again from the file and the saved state.
 */
interface Live {
  /**
   * The running SHA-256 of the first `at` bytes, fed from memory as they are held in order, so the last byte is
   * checked without reading the file again. After a restart it is built once from the bytes the saved state holds.
   */
  hash?: { at: number; hash: Hash }
  /** The value's disk work (writes, its digest), one step after another and never on the service's own turn. */
  queue: Promise<void>
  /** Parts written ahead of the bytes held in order (the part path), kept until the gap before them fills. */
  ahead: Map<number, Buffer>
  /** Parts being written now (the part path), so one sent twice meanwhile is not written twice. */
  writing: Set<number>
}

/**
 * A value sent a part at a time: a file, its saved state, and `opens`, the sends it was opened for. Each send may have
 * one call use the value; it goes once the last has.
 */
interface Parted {
  id: string
  caller: string
  blob: string
  size: number
  state: PartedState
  opens: number
  touched_at: number
}

/** A value's row as saved: the state in its own columns. */
interface PartedRow {
  id: string
  caller: string
  blob: string
  size: number
  state: string
  received: number
  reason: string | null
  opens: number
  touched_at: number
}

function partedOf(row: PartedRow): Parted {
  const state: PartedState =
    row.state === 'complete'
      ? { kind: 'complete' }
      : row.state === 'failed'
        ? { kind: 'failed', reason: row.reason === 'damaged' ? 'damaged' : 'lost' }
        : { kind: 'receiving', received: row.received }
  return { id: row.id, caller: row.caller, blob: row.blob, size: row.size, state, opens: row.opens, touched_at: row.touched_at }
}

/** Bytes of the value held in order. */
const heldOf = (entry: Parted): number =>
  entry.state.kind === 'receiving' ? entry.state.received : entry.state.kind === 'complete' ? entry.size : 0

interface Row {
  id: string
  caller: string
  stream: string
  event: string
  blob: string
  bytes: number
  created_at: number
}

const refusal = (code: string, message: string, details?: Record<string, unknown>): RoutedReply => ({
  ok: false,
  error: { code, message, ...(details ? { details } : {}) }
})
const notHeld = (stage: string): DomainRpcError =>
  new DomainRpcError('stage_not_found', 'That staged value is no longer held. Send it again.', { stage })

/**
 * Large values a computer sends ahead of the call that uses them (a long message, images, a file's
 * content), so that no request has to carry them. The caller sends the value a part at a time
 * (`routed.stage.open`, then `routed.stage.part`, kept in a file), or uploads it whole as a request
 * artifact of `routed.stage` (kept in the blob store); the owner checks it against its limits and
 * answers an id that the call names in `stagedValues`.
 *
 * Limits: one value 25 MiB at most (a bot's file of a send larger: `openSend`'s `item`), 4 GiB per computer and 8 GiB
 * in all, and never so much that the disk would be left with less than 1 GiB free; kept for an hour after it was last
 * opened or added to. A value is used by one call per send. A whole upload stays in the
 * blob store until the stream that carried it is emptied (when the value is used or expires) and the
 * blob store collects it.
 */
export class RoutedStaging {
  /** Calls using each value right now. In memory only: a restart ends every call. */
  private readonly claimed = new Map<string, number>()
  /**
   * What this run holds in memory for each value whose bytes are arriving (`Live`): its running digest, its disk work
   * in order, and parts that came ahead of the bytes held in order. Not part of a value's state: after a restart the
   * file is cut back to what the state holds, the caller sends the parts that came ahead again, and the digest of the
   * bytes held is built once from the file.
   */
  private readonly live = new Map<string, Live>()
  /** How many times this run read a value's saved bytes back to build its digest (after a restart). */
  prefixReads = 0
  /** Values sent a part at a time whose file this run has looked at (`look`). */
  private readonly looked = new Set<string>()
  /** The bulk write of each value of a send under way, by generation: a newer one ends an older one (`beginWrite`). */
  private readonly writers = new Map<string, number>()
  constructor(private readonly options: RoutedStagingOptions) {
    options.db.database.exec(
      'CREATE TABLE IF NOT EXISTS routed_stage(id TEXT PRIMARY KEY,caller TEXT NOT NULL,stream TEXT NOT NULL,event TEXT NOT NULL,blob TEXT NOT NULL,bytes INTEGER NOT NULL,created_at INTEGER NOT NULL) STRICT'
    )
    options.db.database.exec(
      'CREATE INDEX IF NOT EXISTS routed_stage_caller ON routed_stage(caller,created_at)'
    )
    options.db.database.exec(
      // A value sent a part at a time and its state (`PartedState`): `state` is receiving, complete or failed; `received`
      // the bytes held in order; `reason` why it failed.
      "CREATE TABLE IF NOT EXISTS routed_stage_part(id TEXT PRIMARY KEY,caller TEXT NOT NULL,blob TEXT NOT NULL,size INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('receiving','complete','failed')),received INTEGER NOT NULL,reason TEXT,opens INTEGER NOT NULL,touched_at INTEGER NOT NULL) STRICT"
    )
    options.db.database.exec(
      'CREATE INDEX IF NOT EXISTS routed_stage_part_value ON routed_stage_part(caller,blob,size)'
    )
    options.db.database.exec(
      // A send and its state (`ReceivedSendState`); `manifest` is a digest of its method and values, so the same id with
      // other content is told apart.
      "CREATE TABLE IF NOT EXISTS routed_send(caller TEXT NOT NULL,send TEXT NOT NULL,method TEXT NOT NULL,manifest TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('receiving','complete','accepted')),touched_at INTEGER NOT NULL,PRIMARY KEY(caller,send)) STRICT"
    )
    options.db.database.exec(
      // The values of each send, in order: each one a value sent a part at a time (`routed_stage_part`).
      'CREATE TABLE IF NOT EXISTS routed_send_item(stage TEXT PRIMARY KEY,caller TEXT NOT NULL,send TEXT NOT NULL,idx INTEGER NOT NULL) STRICT'
    )
    options.db.database.exec('CREATE INDEX IF NOT EXISTS routed_send_item_send ON routed_send_item(caller,send,idx)')
  }

  private get item(): number {
    return this.options.limits?.item ?? ROUTED_STAGE_ITEM_BYTES
  }
  private get perCaller(): number {
    return this.options.limits?.caller ?? ROUTED_STAGE_CALLER_BYTES
  }
  private get inTotal(): number {
    return this.options.limits?.total ?? ROUTED_STAGE_TOTAL_BYTES
  }
  private get ttl(): number {
    return this.options.limits?.ttlMs ?? ROUTED_STAGE_TTL_MS
  }
  private get acceptedTtl(): number {
    return this.options.limits?.acceptedTtlMs ?? ROUTED_SEND_ACCEPTED_TTL_MS
  }
  private get saveBytes(): number {
    return this.options.limits?.saveBytes ?? engineLimits().uploadSaveBytes
  }

  /**
   * Starts or resumes a send (`routed.send.open`): a message's large values, in order, under one id the caller keeps for
   * every attempt of the same request. A new send is checked against the limits with its whole size before any byte is
   * taken, and each value is held as a value sent a part at a time; the same send opened again is answered with how much
   * of each value is in, so a send cut short by a lost link or a restart on either side goes on from there. A value that
   * failed (damaged, or its file gone) starts again. A send already accepted is answered so, with nothing held. The same
   * id with other content is refused. A refusal is a result. `item`: the largest value it takes, when larger than a
   * thread call's (a bot's file).
   */
  openSend(request: { send: string; method: string; items: readonly SendItem[]; item?: number }, caller: NodeId): RoutedReply {
    this.sweep()
    const now = this.options.clock.now()
    const { send, method, items } = request
    const manifest = manifestOf(method, items)
    const ids = items.map((item, index) => sendItemId(caller, send, index, item))
    let row = this.getSend(caller, send)
    if (row && row.manifest !== manifest)
      return refusal('send_changed', 'That message was already started with other content. Send it again as a new message.')
    if (row?.state === 'accepted') return this.sendReply(row, ids, items)
    const empty = emptyRefusal(items)
    if (empty) return empty
    // What is held of each value now: a value that failed goes, and one that is gone is held again from its start.
    const held: Array<Parted | undefined> = ids.map((id) => {
      const entry = this.getParted(id)
      if (!entry || entry.caller !== caller) return undefined
      const looked = this.look(entry)
      if (looked.state.kind !== 'failed') return looked
      this.removeParted([looked])
      return undefined
    })
    const missing = items.filter((_, index) => !held[index])
    // Each value is held to the limit of one; together they are held to what this computer and all may hold.
    const refused = missing.length
      ? this.admit(missing.reduce((sum, item) => sum + item.size, 0), caller, Math.max(...missing.map((item) => item.size)), request.item)
      : undefined
    if (refused) return refused
    if (!row) {
      const created: SendRow = { caller, send, method, manifest, state: 'receiving', touched_at: now }
      this.options.db.transaction(() => {
        this.options.db.charge(1)
        this.options.db.database
          .prepare('INSERT INTO routed_send VALUES(?,?,?,?,?,?)')
          .run(created.caller, created.send, created.method, created.manifest, created.state, created.touched_at)
        ids.forEach((id, index) =>
          this.options.db.database.prepare('INSERT OR REPLACE INTO routed_send_item VALUES(?,?,?,?)').run(id, caller, send, index)
        )
      })
      row = created
    }
    for (const [index, item] of items.entries()) {
      if (held[index]) continue
      const entry = this.createParted(item, caller, now, ids[index])
      if (!entry) return this.unavailable()
      held[index] = entry
    }
    // Opening it again keeps it, and each of its values, for another hour.
    this.touch(ids, now)
    row.touched_at = now
    this.moveSend(row, { kind: 'items', complete: held.every((entry) => entry?.state.kind === 'complete') })
    return this.sendReply(row, ids, items)
  }

  /**
   * What `openSend` would refuse (the same id with other content, or values over a limit), with nothing held or changed,
   * for a caller that must give every refusal before it takes the call (`bots.send.open`). Undefined: it would be taken.
   */
  openRefusal(request: { send: string; method: string; items: readonly SendItem[]; item?: number }, caller: NodeId): RoutedReply | undefined {
    this.sweep()
    const { send, method, items } = request
    const row = this.getSend(caller, send)
    if (row && row.manifest !== manifestOf(method, items))
      return refusal('send_changed', 'That message was already started with other content. Send it again as a new message.')
    if (row?.state === 'accepted') return undefined
    const empty = emptyRefusal(items)
    if (empty) return empty
    // A value that failed, or is gone, is held again from its start.
    const missing = items.filter((item, index) => {
      const entry = this.getParted(sendItemId(caller, send, index, item))
      return !entry || entry.caller !== caller || this.look(entry).state.kind === 'failed'
    })
    return missing.length ? this.admit(missing.reduce((sum, item) => sum + item.size, 0), caller, Math.max(...missing.map((item) => item.size)), request.item) : undefined
  }

  /** The method a value's send was opened for; undefined for a value of no send. */
  sendMethodOf(stage: string): string | undefined {
    const of = isStageId(stage) ? this.sendOf(stage) : undefined
    return of ? this.getSend(of.caller, of.send)?.method : undefined
  }

  /**
   * Refuses what `claimFiles` would refuse, without claiming anything, so the refusal can be given before the call is
   * taken (a message to a bot's check for a new call).
   */
  checkFiles(caller: NodeId, ids: readonly string[], method: string, alongside: readonly string[] = []): void {
    this.sendFiles(caller, ids, method, alongside)
  }

  /**
   * The files of a whole send's values, for a call that hands them on by their paths instead of reading them (a message
   * to a bot, whose files are copied into the bot's files folder): every id names a value of a send of `caller` opened
   * for `method`, the send names no other, and each value is complete and not in use. Each is claimed as `resolve`
   * claims it, so the call gives the claims back with `release` when it is refused and uses the values up with
   * `consume` once it has gone through. Nothing is read: each byte was checked against its digest as it arrived, and the
   * file is only looked at to be there at its size. `alongside`: the other values of the same send the call names, read
   * whole (`resolve` with these ids as its own `alongside`), so together they name the send whole.
   */
  async claimFiles(caller: NodeId, ids: readonly string[], method: string, alongside: readonly string[] = []): Promise<Map<string, string>> {
    const rows = this.sendFiles(caller, ids, method, alongside)
    for (const row of rows) this.claimed.set(row.id, (this.claimed.get(row.id) ?? 0) + 1)
    try {
      const paths = new Map<string, string>()
      for (const row of rows) {
        const found = await stat(this.pathOf(row.id)).catch(() => undefined)
        if (found?.size !== row.size) throw notHeld(row.id)
        paths.set(row.id, this.pathOf(row.id))
      }
      return paths
    } catch (error) {
      this.release(ids)
      throw error
    }
  }

  /** The complete values `ids` name, each of a send of `caller` for `method` that they name whole, and none in use. */
  private sendFiles(caller: NodeId, ids: readonly string[], method: string, alongside: readonly string[] = []): Parted[] {
    this.sweep()
    // A value of no send, or another computer's, is reported as missing, not as someone else's.
    for (const id of ids) if (!isStageId(id) || this.sendOf(id)?.caller !== caller) throw notHeld(id)
    this.assertWholeSends(caller, [...ids, ...alongside], method)
    const wanted = new Map<string, number>()
    return ids.map((id) => {
      const row = this.getParted(id)
      const parted = row && row.caller === caller ? this.look(row) : undefined
      if (parted?.state.kind !== 'complete') throw notHeld(id)
      if ((this.claimed.get(id) ?? 0) + (wanted.get(id) ?? 0) >= parted.opens)
        throw new DomainRpcError('stage_in_use', 'Another call is using that staged value. Send it again for this call.', { stage: id })
      wanted.set(id, (wanted.get(id) ?? 0) + 1)
      return parted
    })
  }

  /**
   * The bytes of one value of a send, written from `offset` through its end as the bulk lane brings them
   * (`stage.put`). `offset` must be what is held of it. The bytes are written in order, off the service's own turn, and
   * fed into the value's running digest as they are saved (every `saveBytes`, after they are on disk, and at the end), so
   * the last byte is checked against the digest without reading the file again. `events.held` hears each save;
   * `events.failed` hears why the write ended early (the value arrived damaged, the disk refused, a newer write took
   * over). A newer write to the same value ends this one. `allowed` is asked before each chunk, so a caller that lost
   * its access writes nothing more.
   */
  beginWrite(
    caller: NodeId,
    stage: string,
    offset: number,
    bytes: number,
    allowed: () => void = () => undefined,
    events: { held?(received: number): void; failed?(error: unknown): void } = {}
  ): StagedWrite {
    allowed()
    const row = isStageId(stage) ? this.getParted(stage) : undefined
    const entry = row && row.caller === caller && this.sendOf(stage) ? this.look(row) : undefined
    // A value that failed is opened again (`routed.send.open`) before it takes bytes.
    if (!entry || entry.state.kind === 'failed') throw writeRefused('stage_not_found')
    const end = offset + bytes
    const { size, blob } = entry
    if (offset !== heldOf(entry) || end !== size) throw writeRefused('stage_offset')
    const generation = (this.writers.get(stage) ?? 0) + 1
    this.writers.set(stage, generation)
    const live = this.liveOf(stage)
    let queued = offset
    let written = offset
    let saved = offset
    // Bytes on disk and not yet in the digest: they go in at the next save.
    const pending: Buffer[] = []
    let handle: FileHandle | undefined
    let ended = false
    let broken: unknown
    const closeHandle = async (): Promise<void> => {
      const open = handle
      handle = undefined
      await open?.close().catch(() => undefined)
    }
    const fail = (error: unknown): void => {
      if (broken !== undefined || ended) return
      broken = error
      events.failed?.(error)
    }
    // A newer write to the same value (the caller came back after a lost link) ends this one.
    const current = (): void => {
      if (this.writers.get(stage) !== generation) throw writeRefused('stage_offset')
    }
    const step = (work: () => Promise<void>): Promise<void> => {
      const done = live.queue.then(async () => {
        if (ended || broken !== undefined) return
        await work()
      })
      live.queue = done.catch(fail)
      return live.queue
    }
    const save = async (received: number): Promise<void> => {
      // What is saved is what this write saw last: another hand moving it means this write is no longer the one.
      const fresh = this.getParted(stage)
      if (!fresh || fresh.state.kind !== 'receiving' || heldOf(fresh) !== saved) throw writeRefused('stage_offset')
      const hash = await this.prefix(fresh)
      for (const chunk of takeBytes(pending, received - saved)) hash.update(chunk)
      live.hash = { at: received, hash }
      let matches: boolean | undefined
      if (received === size) {
        await closeHandle()
        matches = digestOf(hash) === blob
      }
      this.advance(fresh, { kind: 'held', received, ...(matches === undefined ? {} : { matches }) })
      saved = received
      if ((fresh.state as PartedState).kind === 'failed') throw writeRefused('stage_corrupt')
      events.held?.(received)
    }
    return {
      write: (data) => {
        if (broken !== undefined) throw broken
        current()
        allowed()
        if (queued + data.byteLength > end) throw new NetError('bad_request')
        queued += data.byteLength
        // A copy: the chunk waits in the queue, and the bytes it came in are not this write's to keep.
        const chunk = Buffer.from(data)
        void step(async () => {
          current()
          try {
            handle ??= await open(this.pathOf(stage), 'r+')
            await writeAll(handle, chunk, written)
          } catch {
            throw writeRefused('stage_unavailable')
          }
          written += chunk.length
          pending.push(chunk)
          // Saved in whole parts, so a file cut back after a restart lands where the state says.
          const received = written === size ? written : written - (written % ROUTED_STAGE_PART_BYTES)
          if (received > saved && (received === size || received - saved >= this.saveBytes)) await save(received)
        })
      },
      backlog: () => queued - written,
      // Its writes still queued, and the one under way, are done (or dropped, once it ended).
      drained: () => live.queue.then(() => undefined),
      commit: async () => {
        if (broken !== undefined) throw broken
        current()
        if (queued !== end) throw new NetError('bad_request')
        await step(async () => undefined)
        if (broken !== undefined) throw broken
        const fresh = this.getParted(stage)
        if (fresh?.state.kind !== 'complete') throw new NetError('bad_request')
        ended = true
        await closeHandle()
        if (this.writers.get(stage) === generation) this.writers.delete(stage)
        return size
      },
      abort: () => {
        if (ended) return
        ended = true
        // Its writes still queued are dropped; the file is closed once the one under way is done.
        live.queue = live.queue.then(closeHandle)
        if (this.writers.get(stage) === generation) this.writers.delete(stage)
      }
    }
  }

  /** Takes the upload `ref` names and keeps it for `caller`, or refuses it. A refusal is a result, not an unknown outcome. */
  stage(ref: RpcArtifactRef, caller: NodeId, context: RpcContext): RoutedReply {
    this.sweep()
    // Reading also proves the upload belongs to this request and is what its record says.
    const size = this.options.readInput(ref, context).length
    const refuse = (code: string, message: string): RoutedReply => {
      this.emptyStreams([{ stream: ref.stream }])
      return refusal(code, message)
    }
    if (size === 0) return refuse('stage_empty', 'There is nothing to stage.')
    const refused = this.admit(size, caller)
    if (refused) {
      this.emptyStreams([{ stream: ref.stream }])
      return refused
    }
    const id = `stg_${randomUUID().replaceAll('-', '')}`
    const now = this.options.clock.now()
    this.options.db.transaction(() => {
      this.options.db.charge(1)
      this.options.db.database
        .prepare('INSERT INTO routed_stage VALUES(?,?,?,?,?,?,?)')
        .run(id, caller, ref.stream, ref.event, ref.blob, size, now)
    })
    return { ok: true, result: { stage: id, bytes: size, expiresAt: now + this.ttl } }
  }

  /**
   * Starts or resumes a value sent a part at a time (`routed.stage.open`). The same value (size and digest) this caller
   * already has here, receiving or complete, is opened once more and answered with how much of it is in, so a send cut
   * short by a restart on either side goes on from there. Otherwise a new value is checked against the same limits as a
   * whole one, counting its whole size. A refusal is a result.
   */
  openParts(value: { size: number; blob: BlobId }, caller: NodeId): RoutedReply {
    this.sweep()
    const now = this.options.clock.now()
    const rows = (
      this.options.db.database
        // A value of a send belongs to that send alone.
        .prepare('SELECT * FROM routed_stage_part WHERE caller=? AND blob=? AND size=? AND id NOT IN (SELECT stage FROM routed_send_item)')
        .all(caller, value.blob, value.size) as unknown as PartedRow[]
    ).map((row) => this.look(partedOf(row)))
    // One that failed is over: the same value opened again starts a new one.
    this.removeParted(rows.filter((row) => row.state.kind === 'failed'))
    const found = rows.filter((row) => row.state.kind !== 'failed').sort((a, b) => heldOf(b) - heldOf(a))[0]
    if (found) {
      found.opens += 1
      found.touched_at = now
      this.save(found)
      return this.progress(found)
    }
    const refused = this.admit(value.size, caller)
    if (refused) return refused
    const entry = this.createParted(value, caller, now)
    return entry ? this.progress(entry) : this.unavailable()
  }

  /**
   * One part of a value sent a part at a time, written at its offset. Parts may arrive out of order up to
   * `ROUTED_STAGE_WINDOW_PARTS` ahead of the bytes held in order; a part already held (sent again after a lost answer,
   * or by a second send of the same value) is answered again, not written twice. Writes go in order, off the service's
   * own turn, and each part is fed into the value's running digest once the bytes before it are held, so the last byte
   * is checked without reading the file again. The first part from a caller from before `routed.stage.open` names the
   * size and digest instead of an id, and starts a new value. A refusal is a result.
   */
  async stagePart(part: StagePart, caller: NodeId): Promise<RoutedReply> {
    this.sweep()
    let entry: Parted | undefined
    if (part.stage === undefined) {
      const size = part.size ?? 0
      if (part.offset !== 0 || size < 1 || !part.blob)
        return refusal('stage_bad_part', 'The first part of a value starts at its beginning.')
      const refused = this.admit(size, caller)
      if (refused) return refused
      entry = this.createParted({ size, blob: part.blob }, caller, this.options.clock.now())
      if (!entry) return this.unavailable()
    } else {
      const row = this.getParted(part.stage)
      // Another computer's value is reported as missing, not as someone else's.
      entry = row && row.caller === caller ? this.look(row) : undefined
      if (!entry) return refusal('stage_not_found', 'That staged value is no longer held. Send it again.')
    }
    const { state } = entry
    if (state.kind !== 'receiving') return this.progress(entry)
    const { offset } = part
    const length = part.data.length
    const end = offset + length
    if (
      offset % ROUTED_STAGE_PART_BYTES !== 0 ||
      length < 1 ||
      length > ROUTED_STAGE_PART_BYTES ||
      end > entry.size ||
      (length < ROUTED_STAGE_PART_BYTES && end !== entry.size) ||
      offset >= state.received + ROUTED_STAGE_WINDOW_PARTS * ROUTED_STAGE_PART_BYTES
    )
      return refusal('stage_bad_part', 'That part does not fit the value it names. Send the value again.')
    const id = entry.id
    const live = this.liveOf(id)
    if (offset < state.received || live.ahead.has(offset) || live.writing.has(offset)) return this.progress(entry)
    live.writing.add(offset)
    let reply: RoutedReply = this.unavailable()
    const done = live.queue.then(async () => {
      try {
        const handle = await open(this.pathOf(id), 'r+')
        try {
          await writeAll(handle, part.data, offset)
        } finally {
          await handle.close()
        }
      } catch {
        return
      } finally {
        live.writing.delete(offset)
      }
      const fresh = this.getParted(id)
      if (!fresh) {
        reply = refusal('stage_not_found', 'That staged value is no longer held. Send it again.')
        return
      }
      if (fresh.state.kind !== 'receiving' || offset < fresh.state.received) {
        reply = this.progress(fresh)
        return
      }
      live.ahead.set(offset, part.data)
      const fed: Buffer[] = []
      let received = fresh.state.received
      for (let next = live.ahead.get(received); next; next = live.ahead.get(received)) {
        live.ahead.delete(received)
        fed.push(next)
        received += next.length
      }
      if (fed.length) {
        const hash = await this.prefix(fresh)
        for (const chunk of fed) hash.update(chunk)
        live.hash = { at: received, hash }
        // Saved only once the bytes are written, so a restart never finds more held than the file has.
        this.advance(fresh, { kind: 'held', received, ...(received === fresh.size ? { matches: digestOf(hash) === fresh.blob } : {}) })
      }
      reply = this.progress(fresh)
    })
    const mine = done.catch(() => undefined)
    live.queue = mine
    await mine
    return reply
  }

  /**
   * The bytes of each staged value `caller` names, by id, and a claim on each: a value is used by one
   * call per send, so a call that names it while the sends it was opened for are all in use is refused
   * (`stage_in_use`). Nothing is used up here. The call gives the claims back with `release` when it is
   * refused, and `consume` uses the values up once it has gone through. A value is read whole, so one over
   * `ROUTED_STAGE_ITEM_BYTES` (a file of a send, which goes by its path: `claimFiles`) is refused unread. `alongside`: the
   * files of the same send the call names (`claimFiles`), so together they name the send whole.
   */
  async resolve(caller: NodeId, ids: readonly string[], method?: string, alongside: readonly string[] = []): Promise<Map<string, Buffer>> {
    this.sweep()
    this.assertWholeSends(caller, [...ids, ...alongside], method)
    const rows: Array<{ id: string; read: () => Buffer | Promise<Buffer> }> = []
    const wanted = new Map<string, number>()
    for (const id of ids) {
      let held: { id: string; caller: string; uses: number; read: () => Buffer | Promise<Buffer> } | undefined
      if (isStageId(id)) {
        const row = this.getParted(id)
        const parted = row && row.caller === caller ? this.look(row) : undefined
        // Only a complete value can be used, and only one small enough to read whole.
        if (parted?.state.kind === 'complete' && parted.size > ROUTED_STAGE_ITEM_BYTES)
          throw new DomainRpcError('stage_too_large', 'That value is too large to read whole. Send it as a file.', { stage: id })
        if (parted?.state.kind === 'complete')
          held = { id, caller: parted.caller, uses: parted.opens, read: () => this.readParted(parted) }
        else if (!row) {
          const whole = this.get(id)
          if (whole) held = { id, caller: whole.caller, uses: 1, read: () => this.read(whole) }
        }
      }
      // Another computer's value is reported as missing, not as someone else's.
      if (!held || held.caller !== caller) throw notHeld(id)
      const claims = (this.claimed.get(id) ?? 0) + (wanted.get(id) ?? 0)
      if (claims >= held.uses)
        throw new DomainRpcError(
          'stage_in_use',
          'Another call is using that staged value. Send it again for this call.',
          { stage: id }
        )
      wanted.set(id, (wanted.get(id) ?? 0) + 1)
      rows.push(held)
    }
    // Claimed together, before any bytes are read, so concurrent calls never hold one send's value in memory twice.
    for (const row of rows) this.claimed.set(row.id, (this.claimed.get(row.id) ?? 0) + 1)
    try {
      const read = new Map<string, Buffer>()
      for (const row of rows) read.set(row.id, await row.read())
      return read
    } catch (error) {
      this.release(ids)
      throw error
    }
  }

  /** Gives back the claims of a call that did not use its values up. */
  release(ids: readonly string[]): void {
    for (const id of ids) {
      const left = (this.claimed.get(id) ?? 0) - 1
      if (left > 0) this.claimed.set(id, left)
      else this.claimed.delete(id)
    }
  }

  /**
   * A call that names a value of a send names every value of it, for the method it was opened for, and runs only once
   * the send is complete: a message is accepted with all its values or not at all.
   */
  private assertWholeSends(caller: NodeId, ids: readonly string[], method: string | undefined): void {
    const named = new Set(ids)
    const sends = new Set(ids.map((id) => this.sendOf(id)).filter((send): send is { caller: string; send: string } => send?.caller === caller).map((send) => send.send))
    for (const send of sends) {
      const row = this.getSend(caller, send)
      const items = this.itemsOf(caller, send)
      if (row) this.refreshSend(row)
      if (!row || row.state !== 'complete' || items.some((id) => !named.has(id)) || (method !== undefined && row.method !== method))
        throw new DomainRpcError('send_incomplete', 'Not every attachment of that message has arrived. Send it again.', { send })
    }
  }

  /** The values a successful call used are done with: a value sent a part at a time goes with the last send it was opened for. */
  consume(ids: readonly string[]): void {
    const rows = ids.map((id) => this.get(id)).filter((row): row is Row => Boolean(row))
    // A send whose values a call used is accepted: kept, without its values, so a retry is told so.
    const sends = new Map<string, SendRow>()
    for (const id of ids) {
      const of = this.sendOf(id)
      const row = of && this.getSend(of.caller as NodeId, of.send)
      if (row) sends.set(`${row.caller}\n${row.send}`, row)
    }
    for (const row of sends.values()) {
      // Complete: the call read every value of it (`assertWholeSends`).
      row.touched_at = this.options.clock.now()
      this.moveSend(row, { kind: 'accepted' })
      this.options.db.transaction(() => {
        this.options.db.charge(1)
        this.options.db.database.prepare('DELETE FROM routed_send_item WHERE caller=? AND send=?').run(row.caller, row.send)
      })
    }
    this.release(ids)
    this.remove(rows)
    for (const id of ids) {
      const parted = this.getParted(id)
      if (!parted) continue
      parted.opens -= 1
      if (parted.opens > 0) this.save(parted)
      else this.removeParted([parted])
    }
  }

  /**
   * Looks for expired values now and every `sweepMs` while the service runs, so none stays on disk
   * longer than its hour because nobody staged again. Returns what stops it.
   */
  start(): () => void {
    this.sweep()
    const timer = setInterval(() => {
      try {
        this.sweep()
      } catch {
        // The next interval tries again.
      }
    }, this.options.limits?.sweepMs ?? 60_000)
    timer.unref?.()
    // Files no value holds any more go in the background, after the start.
    const tidy = setTimeout(() => void this.tidy(), this.options.limits?.tidyDelayMs ?? 30_000)
    tidy.unref?.()
    return () => {
      clearInterval(timer)
      clearTimeout(tidy)
    }
  }

  /** Removes the files of values sent a part at a time that no record holds, and the per-run folders older versions left. */
  async tidy(): Promise<void> {
    const names = await readdir(this.options.folder).catch(() => [] as string[])
    await Promise.all(
      names
        // A value's record is written before its file, so a file without one is held by nobody.
        .filter((name) => name.startsWith('run-') || (isStageId(name) && !this.getParted(name)))
        .map((name) => rm(join(this.options.folder, name), { recursive: true, force: true }).catch(() => undefined))
    )
  }

  /** Drops values held longer than the hour. */
  sweep(): number {
    const cutoff = this.options.clock.now() - this.ttl
    const expired = this.options.db.database
      .prepare('SELECT * FROM routed_stage WHERE created_at<=?')
      .all(cutoff) as unknown as Row[]
    this.remove(expired)
    const parted = (
      this.options.db.database.prepare('SELECT * FROM routed_stage_part WHERE touched_at<=?').all(cutoff) as unknown as PartedRow[]
    ).map(partedOf)
    this.removeParted(parted)
    // A send nobody came back to goes with its values; one that was accepted is kept as long as the ledger keeps the
    // result a retry is answered with.
    const sends = this.options.db.database
      .prepare("SELECT * FROM routed_send WHERE (state<>'accepted' AND touched_at<=?) OR (state='accepted' AND touched_at<=?)")
      .all(cutoff, this.options.clock.now() - this.acceptedTtl) as unknown as SendRow[]
    this.removeSends(sends)
    return expired.length + parted.length + sends.length
  }

  /** Drops sends and the values they still hold. */
  private removeSends(rows: readonly SendRow[]): void {
    if (!rows.length) return
    const items = rows.flatMap((row) => this.itemsOf(row.caller as NodeId, row.send))
    this.options.db.transaction(() => {
      for (const row of rows) {
        this.options.db.charge(1)
        this.options.db.database.prepare('DELETE FROM routed_send WHERE caller=? AND send=?').run(row.caller, row.send)
        this.options.db.database.prepare('DELETE FROM routed_send_item WHERE caller=? AND send=?').run(row.caller, row.send)
      }
    })
    this.removeParted(items.map((id) => this.getParted(id)).filter((entry): entry is Parted => Boolean(entry)))
  }

  private getSend(caller: NodeId | string, send: string): SendRow | undefined {
    return this.options.db.database.prepare('SELECT * FROM routed_send WHERE caller=? AND send=?').get(caller, send) as SendRow | undefined
  }

  /** The send a value belongs to, if it is one of a send's. */
  private sendOf(stage: string): { caller: string; send: string } | undefined {
    return this.options.db.database.prepare('SELECT caller,send FROM routed_send_item WHERE stage=?').get(stage) as
      | { caller: string; send: string }
      | undefined
  }

  /** The values of a send, in order. */
  private itemsOf(caller: NodeId | string, send: string): string[] {
    return this.options.db.database
      .prepare('SELECT stage FROM routed_send_item WHERE caller=? AND send=? ORDER BY idx')
      .all(caller, send)
      .map((row) => String(row.stage))
  }

  /** Moves a send to its next state and saves it. */
  private moveSend(row: SendRow, event: ReceivedSendEvent): void {
    const next = sendTransition({ kind: row.state } as ReceivedSendState, event)
    row.state = next.kind
    this.options.db.transaction(() => {
      this.options.db.charge(1)
      this.options.db.database
        .prepare('UPDATE routed_send SET state=?,touched_at=? WHERE caller=? AND send=?')
        .run(row.state, row.touched_at, row.caller, row.send)
    })
  }

  /** Moves a send that is not accepted yet by what its values hold now. */
  private refreshSend(row: SendRow): void {
    if (row.state === 'accepted') return
    const items = this.itemsOf(row.caller, row.send)
    const complete = items.length > 0 && items.every((id) => {
      const entry = this.getParted(id)
      return entry !== undefined && this.look(entry).state.kind === 'complete'
    })
    if ((row.state === 'complete') !== complete) this.moveSend(row, { kind: 'items', complete })
  }

  /** What the caller is told of a send: its state, and the id and bytes held of each value, in order. */
  private sendReply(row: SendRow, ids: readonly string[], items: readonly SendItem[]): RoutedReply {
    return {
      ok: true,
      result: {
        send: row.send,
        state: row.state,
        items: ids.map((stage, index) => {
          if (row.state === 'accepted') return { stage, received: items[index]!.size }
          const entry = this.getParted(stage)
          return { stage, received: entry ? heldOf(entry) : 0 }
        })
      }
    }
  }

  /** Keeps values for another hour from `now`. */
  private touch(ids: readonly string[], now: number): void {
    this.options.db.transaction(() => {
      for (const id of ids) {
        this.options.db.charge(1)
        this.options.db.database.prepare('UPDATE routed_stage_part SET touched_at=? WHERE id=?').run(now, id)
      }
    })
  }

  /** The caller is gone for good (blocked): what it staged goes. */
  dropCaller(caller: NodeId): void {
    this.removeSends(this.options.db.database.prepare('SELECT * FROM routed_send WHERE caller=?').all(caller) as unknown as SendRow[])
    this.removeParted(
      (this.options.db.database.prepare('SELECT * FROM routed_stage_part WHERE caller=?').all(caller) as unknown as PartedRow[]).map(
        partedOf
      )
    )
    this.remove(
      this.options.db.database
        .prepare('SELECT * FROM routed_stage WHERE caller=?')
        .all(caller) as unknown as Row[]
    )
  }

  /** Bytes held, for `caller` or in all. A value still arriving counts its whole size from when it was opened. */
  used(caller?: NodeId): number {
    return this.total('coalesce(sum(bytes),0)', 'coalesce(sum(size),0)', caller)
  }

  /** The computers that have a value staged. */
  callers(): NodeId[] {
    const of = (sql: string): string[] =>
      this.options.db.database
        .prepare(sql)
        .all()
        .map((row) => String(row.caller))
    return [
      ...new Set([
        ...of('SELECT DISTINCT caller FROM routed_stage'),
        ...of("SELECT DISTINCT caller FROM routed_stage_part WHERE state<>'failed'")
      ])
    ] as NodeId[]
  }

  count(caller?: NodeId): number {
    return this.total('count(*)', 'count(*)', caller)
  }

  /** Whole values and values sent a part at a time, leaving out those that failed (they hold no bytes). */
  private total(whole: string, parted: string, caller?: NodeId): number {
    const one = (table: string, expression: string, where: string): number => {
      const row = caller
        ? this.options.db.database.prepare(`SELECT ${expression} AS n FROM ${table} WHERE ${where} caller=?`).get(caller)
        : this.options.db.database.prepare(`SELECT ${expression} AS n FROM ${table}${where ? ` WHERE ${where} 1` : ''}`).get()
      return Number(row?.n ?? 0)
    }
    return one('routed_stage', whole, '') + one('routed_stage_part', parted, "state<>'failed' AND")
  }

  /** Refuses new values of `size` in all, the largest `largest`, that would go over a limit (one value's: `item`). */
  private admit(size: number, caller: NodeId, largest = size, item = this.item): RoutedReply | undefined {
    if (largest > item) return refusal('stage_too_large', `That is larger than the ${shownBytes(item)} this computer takes from another device.`, { limitBytes: item })
    // More than one device may hold at once even with nothing else held: waiting would never let it in.
    if (size > this.perCaller)
      return refusal('stage_too_large', `Together these are larger than the ${shownBytes(this.perCaller)} this computer takes from another device at once.`, { limitBytes: this.perCaller })
    if (this.used(caller) + size > this.perCaller)
      return refusal(
        'stage_full',
        'This computer has staged as much as it may hold at once. Try again when earlier calls have finished.'
      )
    if (this.used() + size > this.inTotal)
      return refusal(
        'stage_full',
        'The computer that runs the thread is holding as much staged data as it may. Try again shortly.'
      )
    // The disk must hold this value, and the rest of every value still arriving, with room to spare.
    const free = this.freeBytes()
    const reserve = this.options.limits?.diskReserve ?? ROUTED_STAGE_DISK_RESERVE_BYTES
    if (free !== undefined && free - this.arriving() - size < reserve)
      return refusal('stage_no_room', stageNoRoomText(free), { freeBytes: Math.max(0, Math.floor(free)) })
    return undefined
  }

  /** Bytes free on the disk the values are kept on, from the nearest folder that is there; undefined when unreadable. */
  private freeBytes(): number | undefined {
    if (this.options.freeBytes) return this.options.freeBytes()
    for (let folder = this.options.folder; ; folder = dirname(folder)) {
      try {
        const disk = statfsSync(folder)
        return disk.bavail * disk.bsize
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(folder) === folder) return undefined
      }
    }
  }

  /** Bytes the values still arriving will take on disk: each one's size less what it holds now. */
  private arriving(): number {
    const row = this.options.db.database
      .prepare("SELECT coalesce(sum(size-received),0) AS bytes FROM routed_stage_part WHERE state='receiving'")
      .get() as { bytes: number | bigint }
    return Number(row.bytes)
  }

  private unavailable(): RoutedReply {
    return refusal('stage_unavailable', 'The computer that runs the thread could not keep that value. Try again shortly.')
  }

  /** What the caller is told of a value's state. */
  private progress(entry: Parted): RoutedReply {
    const { state } = entry
    if (state.kind === 'failed')
      return state.reason === 'damaged'
        ? refusal('stage_corrupt', 'That value arrived damaged. Send it again.')
        : refusal('stage_not_found', 'That staged value is no longer held. Send it again.')
    return {
      ok: true,
      result: {
        stage: entry.id,
        received: heldOf(entry),
        ...(state.kind === 'complete' ? { bytes: entry.size, expiresAt: entry.touched_at + this.ttl } : {})
      }
    }
  }

  /** Moves a value to its next state and saves it. A value that failed lets go of its bytes and claims. */
  private advance(entry: Parted, event: PartedEvent): void {
    const next = partedTransition(entry.state, event, entry.size)
    if (next === entry.state) return
    entry.state = next
    entry.touched_at = this.options.clock.now()
    // Its bytes are all in, or it failed: what this run held in memory for it goes (a failed one's digest is wrong).
    if (next.kind !== 'receiving') this.live.get(entry.id)?.ahead.clear()
    if (next.kind === 'failed') delete this.live.get(entry.id)?.hash
    if (next.kind === 'failed') {
      this.claimed.delete(entry.id)
      this.removeFile(entry.id)
    }
    this.save(entry)
    // The send a value belongs to moves with it, and bytes coming in keep it and all its values another hour (at most a
    // write a minute): an upload that takes longer than the hour is never swept while it moves.
    const of = this.sendOf(entry.id)
    const send = of && this.getSend(of.caller, of.send)
    if (!send) return
    if (send.state !== 'accepted' && entry.touched_at - send.touched_at >= SEND_KEPT_EVERY_MS) {
      send.touched_at = entry.touched_at
      this.touch(this.itemsOf(send.caller, send.send), send.touched_at)
      this.options.db.transaction(() => {
        this.options.db.charge(1)
        this.options.db.database.prepare('UPDATE routed_send SET touched_at=? WHERE caller=? AND send=?').run(send.touched_at, send.caller, send.send)
      })
    }
    this.refreshSend(send)
  }

  private pathOf(id: string): string {
    return join(this.options.folder, id)
  }

  /** A new value sent a part at a time: its record first, then its empty file. */
  private createParted(value: { size: number; blob: string }, caller: NodeId, now: number, id?: string): Parted | undefined {
    const entry: Parted = {
      id: id ?? `stg_${randomUUID().replaceAll('-', '')}`,
      caller,
      blob: value.blob,
      size: value.size,
      // A value of no bytes is complete once its digest is checked (`emptyRefusal`, before it is created).
      state: value.size === 0 && value.blob === EMPTY_BLOB ? { kind: 'complete' } : { kind: 'receiving', received: 0 },
      opens: 1,
      touched_at: now
    }
    this.options.db.transaction(() => {
      this.options.db.charge(1)
      this.options.db.database
        .prepare('INSERT INTO routed_stage_part VALUES(?,?,?,?,?,?,?,?,?)')
        .run(entry.id, entry.caller, entry.blob, entry.size, entry.state.kind, 0, null, entry.opens, entry.touched_at)
    })
    try {
      mkdirSync(this.options.folder, { recursive: true, mode: 0o700 })
      // A value of a send keeps its id: a file an earlier run left under it goes, and a new one is made. It is removed,
      // never cut back in place, as a file a message used may share its bytes with the copy that message kept (a link).
      if (id) rmSync(this.pathOf(entry.id), { force: true })
      closeSync(openSync(this.pathOf(entry.id), 'wx', 0o600))
    } catch {
      this.removeParted([entry])
      return undefined
    }
    this.looked.add(entry.id)
    return entry
  }

  private getParted(id: string): Parted | undefined {
    const row = this.options.db.database.prepare('SELECT * FROM routed_stage_part WHERE id=?').get(id) as PartedRow | undefined
    return row ? partedOf(row) : undefined
  }

  /**
   * The value with its file looked at, the first time this run does (`found`): bytes past what is held (parts that came
   * ahead, or a write a restart cut short) are cut off, and a file shorter than its state says moves the state back.
   */
  private look(entry: Parted): Parted {
    if (this.looked.has(entry.id) || entry.state.kind === 'failed') return entry
    this.looked.add(entry.id)
    let fd: number
    try {
      fd = openSync(this.pathOf(entry.id), 'r+')
    } catch {
      this.advance(entry, { kind: 'found', size: undefined })
      return entry
    }
    try {
      const stat = fstatSync(fd)
      if (stat.nlink > 1) {
        // A message already took this file as a link to it: its bytes are that message's now and never change here.
        // The staging name goes, and the value is not held, so the sender sends it again.
        closeSync(fd)
        fd = -1
        this.removeFile(entry.id)
        this.advance(entry, { kind: 'found', size: undefined })
        return entry
      }
      const size = stat.size
      this.advance(entry, { kind: 'found', size })
      if (size > heldOf(entry)) ftruncateSync(fd, heldOf(entry))
    } catch {
      // Cutting the file back is best effort: bytes past what is held are never read, and the next part overwrites them.
    } finally {
      if (fd >= 0) closeSync(fd)
    }
    return entry
  }

  private save(entry: Parted): void {
    const { state } = entry
    this.options.db.transaction(() => {
      this.options.db.charge(1)
      this.options.db.database
        .prepare('UPDATE routed_stage_part SET state=?,received=?,reason=?,opens=?,touched_at=? WHERE id=?')
        .run(state.kind, heldOf(entry), state.kind === 'failed' ? state.reason : null, entry.opens, entry.touched_at, entry.id)
    })
  }

  /** What this run holds in memory for a value whose bytes are arriving (`Live`), made the first time it is asked for. */
  private liveOf(id: string): Live {
    let live = this.live.get(id)
    if (!live) this.live.set(id, (live = { queue: Promise.resolve(), ahead: new Map(), writing: new Set() }))
    return live
  }

  /**
   * The running digest of the bytes `entry` holds in order. This run has it already unless the service restarted since
   * those bytes arrived: it is then built once from the file, a megabyte at a time, off the service's own turn.
   */
  private async prefix(entry: Parted): Promise<Hash> {
    const live = this.liveOf(entry.id)
    const held = heldOf(entry)
    if (live.hash?.at === held) return live.hash.hash
    const hash = createHash('sha256')
    if (held > 0) {
      this.prefixReads += 1
      const handle = await open(this.pathOf(entry.id), 'r')
      try {
        const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, held))
        for (let at = 0; at < held; ) {
          const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, held - at), at)
          if (!bytesRead) throw writeRefused('stage_unavailable')
          hash.update(chunk.subarray(0, bytesRead))
          at += bytesRead
        }
      } finally {
        await handle.close()
      }
    }
    live.hash = { at: held, hash }
    return hash
  }

  /**
   * The bytes of a complete value for the call that uses them, read a megabyte at a time off the service's own turn and
   * checked again against its digest as they come (the file may have been changed on disk since it was complete).
   */
  private async readParted(row: Parted): Promise<Buffer> {
    let handle: FileHandle
    try {
      handle = await open(this.pathOf(row.id), 'r')
    } catch {
      throw notHeld(row.id)
    }
    try {
      if ((await handle.stat()).size !== row.size) throw new NetError('conflict')
      const bytes = Buffer.allocUnsafe(row.size)
      const hash = createHash('sha256')
      for (let at = 0; at < row.size; ) {
        const { bytesRead } = await handle.read(bytes, at, Math.min(READ_CHUNK_BYTES, row.size - at), at)
        if (!bytesRead) throw new NetError('conflict')
        hash.update(bytes.subarray(at, at + bytesRead))
        at += bytesRead
      }
      if (`blb_${hash.digest('hex')}` !== row.blob) throw new NetError('conflict')
      return bytes
    } finally {
      await handle.close()
    }
  }

  private removeParted(rows: readonly Parted[]): void {
    if (!rows.length) return
    this.options.db.transaction(() => {
      for (const row of rows) {
        this.options.db.charge(1)
        this.options.db.database.prepare('DELETE FROM routed_stage_part WHERE id=?').run(row.id)
      }
    })
    for (const row of rows) {
      this.claimed.delete(row.id)
      this.live.delete(row.id)
      this.looked.delete(row.id)
      this.removeFile(row.id)
    }
  }

  /**
   * Removes a value's file now, not later: a value of a send keeps its id when it starts again, and its new file must not
   * be removed by an earlier removal still under way. Best effort; one left behind is tidied on a later start.
   */
  private removeFile(id: string): void {
    try {
      rmSync(this.pathOf(id), { force: true })
    } catch {
      // Tidied on a later start.
    }
  }

  private get(id: string): Row | undefined {
    return this.options.db.database.prepare('SELECT * FROM routed_stage WHERE id=?').get(id) as
      Row | undefined
  }

  private read(row: Row): Buffer {
    const blob = row.blob as BlobId
    const size = this.options.blobs.size(blob)
    if (size === undefined || size !== row.bytes) throw notHeld(row.id)
    const parts: Uint8Array[] = []
    for (let at = 0; at < size; at += BLOB_CHUNK_BYTES)
      parts.push(this.options.blobs.read(blob, at, Math.min(BLOB_CHUNK_BYTES, size - at)))
    const bytes = Buffer.concat(parts)
    if (`blb_${createHash('sha256').update(bytes).digest('hex')}` !== row.blob)
      throw new NetError('conflict')
    return bytes
  }

  private remove(rows: readonly Row[]): void {
    if (!rows.length) return
    for (const row of rows) this.claimed.delete(row.id)
    this.options.db.transaction(() => {
      for (const row of rows) {
        this.options.db.charge(1)
        this.options.db.database.prepare('DELETE FROM routed_stage WHERE id=?').run(row.id)
      }
    })
    this.emptyStreams(rows)
  }

  /** Empties the artifact streams that carried the uploads, so their blobs are no longer referenced. */
  private emptyStreams(rows: ReadonlyArray<{ stream: string }>): void {
    for (const stream of new Set(rows.map((row) => row.stream))) {
      try {
        const id = stream as Parameters<StreamStore['head']>[0]
        // Another staged value may still be on the same stream (a retry shares its request's stream).
        const shared = this.options.db.database
          .prepare('SELECT 1 FROM routed_stage WHERE stream=? LIMIT 1')
          .get(stream)
        if (shared) continue
        this.options.store.truncate(id, this.options.store.head(id).seq)
      } catch {
        // Freeing the bytes is best effort; the blob store collects what nothing references.
      }
    }
  }
}
