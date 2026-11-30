import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  BLOB_CHUNK_BYTES,
  NetError,
  type BlobId,
  type NodeId,
  type RpcArtifactRef
} from '../../../shared/net'
import {
  ROUTED_STAGE_CALLER_BYTES,
  ROUTED_STAGE_ITEM_BYTES,
  ROUTED_STAGE_PART_BYTES,
  ROUTED_STAGE_TOTAL_BYTES,
  ROUTED_STAGE_TTL_MS,
  ROUTED_STAGE_WINDOW_PARTS,
  isStageId,
  type RoutedReply
} from '../../../shared/bridge/routed'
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
  limits?: { item?: number; caller?: number; total?: number; ttlMs?: number; sweepMs?: number; tidyDelayMs?: number }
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

const refusal = (code: string, message: string): RoutedReply => ({ ok: false, error: { code, message } })
const notHeld = (stage: string): DomainRpcError =>
  new DomainRpcError('stage_not_found', 'That staged value is no longer held. Send it again.', { stage })

/**
 * Large values a computer sends ahead of the call that uses them (a long message, images, a file's
 * content), so that no request has to carry them. The caller sends the value a part at a time
 * (`routed.stage.open`, then `routed.stage.part`, kept in a file), or uploads it whole as a request
 * artifact of `routed.stage` (kept in the blob store); the owner checks it against its limits and
 * answers an id that the call names in `stagedValues`.
 *
 * Limits: one value 25 MiB at most, 64 MiB per computer and 256 MiB in all, kept for an hour after
 * it was last opened or added to. A value is used by one call per send. A whole upload stays in the
 * blob store until the stream that carried it is emptied (when the value is used or expires) and the
 * blob store collects it.
 */
export class RoutedStaging {
  /** Calls using each value right now. In memory only: a restart ends every call. */
  private readonly claimed = new Map<string, number>()
  /**
   * Parts that came in ahead of the bytes held in order, by value and offset. Not part of a value's state: after a
   * restart the file is cut back to what the state holds and the caller sends them again.
   */
  private readonly ahead = new Map<string, Set<number>>()
  /** Values sent a part at a time whose file this run has looked at (`look`). */
  private readonly looked = new Set<string>()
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
        .prepare('SELECT * FROM routed_stage_part WHERE caller=? AND blob=? AND size=?')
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
   * or by a second send of the same value) is answered again, not written twice. Once the last byte is in, the bytes
   * are checked against the digest the value was opened with. The first part from a caller from before
   * `routed.stage.open` names the size and digest instead of an id, and starts a new value. A refusal is a result.
   */
  stagePart(part: StagePart, caller: NodeId): RoutedReply {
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
    const ahead = this.ahead.get(entry.id) ?? new Set<number>()
    if (offset < state.received || ahead.has(offset)) return this.progress(entry)
    try {
      const fd = openSync(this.pathOf(entry.id), 'r+')
      try {
        for (let written = 0; written < length; )
          written += writeSync(fd, part.data, written, length - written, offset + written)
      } finally {
        closeSync(fd)
      }
    } catch {
      return this.unavailable()
    }
    ahead.add(offset)
    let received = state.received
    while (ahead.delete(received)) received = Math.min(entry.size, received + ROUTED_STAGE_PART_BYTES)
    if (ahead.size) this.ahead.set(entry.id, ahead)
    else this.ahead.delete(entry.id)
    if (received === state.received) return this.progress(entry)
    // Saved only once the bytes are written, so a restart never finds more held than the file has.
    this.advance(entry, { kind: 'held', received, ...(received === entry.size ? { matches: this.matches(entry) } : {}) })
    return this.progress(entry)
  }

  /**
   * The bytes of each staged value `caller` names, by id, and a claim on each: a value is used by one
   * call per send, so a call that names it while the sends it was opened for are all in use is refused
   * (`stage_in_use`). Nothing is used up here. The call gives the claims back with `release` when it is
   * refused, and `consume` uses the values up once it has gone through.
   */
  resolve(caller: NodeId, ids: readonly string[]): Map<string, Buffer> {
    this.sweep()
    const rows: Array<{ id: string; read: () => Buffer }> = []
    const wanted = new Map<string, number>()
    for (const id of ids) {
      let held: { id: string; caller: string; uses: number; read: () => Buffer } | undefined
      if (isStageId(id)) {
        const row = this.getParted(id)
        const parted = row && row.caller === caller ? this.look(row) : undefined
        // Only a complete value can be used.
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
      return new Map(rows.map((row) => [row.id, row.read()]))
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

  /** The values a successful call used are done with: a value sent a part at a time goes with the last send it was opened for. */
  consume(ids: readonly string[]): void {
    const rows = ids.map((id) => this.get(id)).filter((row): row is Row => Boolean(row))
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
    return expired.length + parted.length
  }

  /** The caller is gone for good (blocked): what it staged goes. */
  dropCaller(caller: NodeId): void {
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

  /** Refuses a new value of `size` that would go over a limit. */
  private admit(size: number, caller: NodeId): RoutedReply | undefined {
    if (size > this.item) return refusal('stage_too_large', 'That value is larger than the 25 MiB a computer may stage.')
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
    return undefined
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
    if (next.kind !== 'receiving') this.ahead.delete(entry.id)
    if (next.kind === 'failed') {
      this.claimed.delete(entry.id)
      void rm(this.pathOf(entry.id), { force: true }).catch(() => undefined)
    }
    this.save(entry)
  }

  private pathOf(id: string): string {
    return join(this.options.folder, id)
  }

  /** A new value sent a part at a time: its record first, then its empty file. */
  private createParted(value: { size: number; blob: string }, caller: NodeId, now: number): Parted | undefined {
    const entry: Parted = {
      id: `stg_${randomUUID().replaceAll('-', '')}`,
      caller,
      blob: value.blob,
      size: value.size,
      state: { kind: 'receiving', received: 0 },
      opens: 1,
      touched_at: now
    }
    this.options.db.transaction(() => {
      this.options.db.charge(1)
      this.options.db.database
        .prepare('INSERT INTO routed_stage_part VALUES(?,?,?,?,?,?,?,?,?)')
        .run(entry.id, entry.caller, entry.blob, entry.size, 'receiving', 0, null, entry.opens, entry.touched_at)
    })
    try {
      mkdirSync(this.options.folder, { recursive: true, mode: 0o700 })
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
      const size = fstatSync(fd).size
      this.advance(entry, { kind: 'found', size })
      if (size > heldOf(entry)) ftruncateSync(fd, heldOf(entry))
    } catch {
      // Cutting the file back is best effort: bytes past what is held are never read, and the next part overwrites them.
    } finally {
      closeSync(fd)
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

  /** Whether the value's file holds exactly the bytes its digest names. */
  private matches(entry: Parted): boolean {
    try {
      const bytes = readFileSync(this.pathOf(entry.id))
      return bytes.length === entry.size && `blb_${createHash('sha256').update(bytes).digest('hex')}` === entry.blob
    } catch {
      return false
    }
  }

  /** The bytes of a complete value, checked again against its digest. */
  private readParted(row: Parted): Buffer {
    let bytes: Buffer
    try {
      bytes = readFileSync(this.pathOf(row.id))
    } catch {
      throw notHeld(row.id)
    }
    if (bytes.length !== row.size || `blb_${createHash('sha256').update(bytes).digest('hex')}` !== row.blob)
      throw new NetError('conflict')
    return bytes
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
      this.ahead.delete(row.id)
      this.looked.delete(row.id)
      // Removing the file is best effort; one left behind is tidied on a later start.
      void rm(this.pathOf(row.id), { force: true }).catch(() => undefined)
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
