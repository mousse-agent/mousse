import { createHash, randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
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
   * Where values sent a part at a time (`routed.stage.part`) are written. Each run keeps its files in a folder of its
   * own there; what earlier runs left is removed in the background after the start.
   */
  folder: string
  limits?: { item?: number; caller?: number; total?: number; ttlMs?: number; sweepMs?: number; tidyDelayMs?: number }
}

/** One part of a value sent a part at a time, as `routed.stage.part` takes it after its checks. */
export interface StagePart {
  offset: number
  data: Buffer
  /** The first part: the whole value's size and digest. */
  size?: number
  blob?: BlobId
  /** Every later part: the id the first part was answered with. */
  stage?: string
}

/** A value sent a part at a time: kept in a file of this run, and in memory only (a restart forgets it). */
interface Parted {
  id: string
  caller: string
  blob: string
  size: number
  received: number
  path: string
  created_at: number
}

interface Row {
  id: string
  caller: string
  stream: string
  event: string
  blob: string
  bytes: number
  created_at: number
}

/**
 * Large values a computer sends ahead of the call that uses them (a long message, images, a file's
 * content), so that no request has to carry them. The caller sends the value a part at a time
 * (`routed.stage.part`, kept in a file of this run), or uploads it whole as a request artifact of
 * `routed.stage` (kept in the blob store); the owner checks it against its limits and answers an
 * id that the call names in `stagedValues`.
 *
 * Limits: one value 25 MiB at most, 64 MiB per computer and 256 MiB in all, kept for an hour. A
 * value is used by one call. The upload stays in the blob store until the stream that carried it
 * is emptied (when the value is used or expires) and the blob store collects it.
 */
export class RoutedStaging {
  /** Values a call is using right now. In memory only: a restart ends every call. */
  private readonly claimed = new Set<string>()
  /** Values sent a part at a time, complete or still arriving, by id. */
  private readonly parted = new Map<string, Parted>()
  private readonly run = `run-${randomUUID()}`
  constructor(private readonly options: RoutedStagingOptions) {
    options.db.database.exec(
      'CREATE TABLE IF NOT EXISTS routed_stage(id TEXT PRIMARY KEY,caller TEXT NOT NULL,stream TEXT NOT NULL,event TEXT NOT NULL,blob TEXT NOT NULL,bytes INTEGER NOT NULL,created_at INTEGER NOT NULL) STRICT'
    )
    options.db.database.exec(
      'CREATE INDEX IF NOT EXISTS routed_stage_caller ON routed_stage(caller,created_at)'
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
      return { ok: false, error: { code, message } }
    }
    if (size === 0) return refuse('stage_empty', 'There is nothing to stage.')
    if (size > this.item)
      return refuse('stage_too_large', 'That value is larger than the 25 MiB a computer may stage.')
    const mine = this.used(caller)
    if (mine + size > this.perCaller)
      return refuse(
        'stage_full',
        'This computer has staged as much as it may hold at once. Try again when earlier calls have finished.'
      )
    if (this.used() + size > this.inTotal)
      return refuse(
        'stage_full',
        'The computer that runs the thread is holding as much staged data as it may. Try again shortly.'
      )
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
   * One part of a value sent a part at a time, written at exactly the bytes received so far. The first part is checked
   * against the same limits as a whole value, counting the whole declared size. Once the last part is in, the bytes
   * must match the digest the first part named, and the value can be named in `stagedValues` like any other. A part
   * that can't be taken drops what came before it; the caller sends the value again. A refusal is a result.
   */
  stagePart(part: StagePart, caller: NodeId): RoutedReply {
    this.sweep()
    const refuse = (code: string, message: string, entry?: Parted): RoutedReply => {
      if (entry) this.removeParted([entry])
      return { ok: false, error: { code, message } }
    }
    const unavailable = 'The computer that runs the thread could not keep that value. Try again shortly.'
    let entry: Parted
    if (part.stage === undefined) {
      const size = part.size ?? 0
      if (part.offset !== 0 || size < 1 || !part.blob) return refuse('stage_bad_part', 'The first part of a value starts at its beginning.')
      if (size > this.item) return refuse('stage_too_large', 'That value is larger than the 25 MiB a computer may stage.')
      if (this.used(caller) + size > this.perCaller)
        return refuse(
          'stage_full',
          'This computer has staged as much as it may hold at once. Try again when earlier calls have finished.'
        )
      if (this.used() + size > this.inTotal)
        return refuse('stage_full', 'The computer that runs the thread is holding as much staged data as it may. Try again shortly.')
      const id = `stg_${randomUUID().replaceAll('-', '')}`
      const folder = join(this.options.folder, this.run)
      entry = { id, caller, blob: part.blob, size, received: 0, path: join(folder, id), created_at: this.options.clock.now() }
      try {
        mkdirSync(folder, { recursive: true, mode: 0o700 })
        closeSync(openSync(entry.path, 'wx', 0o600))
      } catch {
        return refuse('stage_unavailable', unavailable)
      }
      this.parted.set(id, entry)
    } else {
      const found = this.parted.get(part.stage)
      // Another computer's value is reported as missing, not as someone else's.
      if (!found || found.caller !== caller || found.received === found.size)
        return refuse('stage_not_found', 'That staged value is no longer held. Send it again.')
      entry = found
    }
    const length = part.data.length
    if (part.offset !== entry.received || length < 1 || length > ROUTED_STAGE_PART_BYTES || entry.received + length > entry.size)
      return refuse('stage_bad_part', 'That part is not the next one. Send the value again.', entry)
    try {
      const fd = openSync(entry.path, 'r+')
      try {
        for (let written = 0; written < length; )
          written += writeSync(fd, part.data, written, length - written, part.offset + written)
      } finally {
        closeSync(fd)
      }
    } catch {
      return refuse('stage_unavailable', unavailable, entry)
    }
    entry.received += length
    if (entry.received < entry.size) return { ok: true, result: { stage: entry.id, received: entry.received } }
    try {
      this.readParted(entry)
    } catch {
      return refuse('stage_corrupt', 'That value arrived damaged. Send it again.', entry)
    }
    return {
      ok: true,
      result: { stage: entry.id, received: entry.received, bytes: entry.size, expiresAt: entry.created_at + this.ttl }
    }
  }

  /**
   * The bytes of each staged value `caller` names, by id, and a claim on each: a value is used by one
   * call, so a second call that names it while the first is under way is refused (`stage_in_use`).
   * Nothing is used up here. The call gives the claims back with `release` when it is refused, and
   * `consume` removes the values once it has gone through.
   */
  resolve(caller: NodeId, ids: readonly string[]): Map<string, Buffer> {
    this.sweep()
    const rows: Array<Row | Parted> = []
    for (const id of ids) {
      const parted = this.parted.get(id)
      // A value still arriving can't be used yet.
      const row = !isStageId(id) ? undefined : parted ? (parted.received === parted.size ? parted : undefined) : this.get(id)
      // Another computer's value is reported as missing, not as someone else's.
      if (!row || row.caller !== caller)
        throw new DomainRpcError(
          'stage_not_found',
          'That staged value is no longer held. Send it again.',
          { stage: id }
        )
      if (this.claimed.has(id))
        throw new DomainRpcError(
          'stage_in_use',
          'Another call is using that staged value. Send it again for this call.',
          { stage: id }
        )
      rows.push(row)
    }
    // Claimed together, before any bytes are read, so concurrent calls never hold the same value in memory.
    for (const row of rows) this.claimed.add(row.id)
    try {
      return new Map(rows.map((row) => [row.id, 'path' in row ? this.readParted(row) : this.read(row)]))
    } catch (error) {
      this.release(ids)
      throw error
    }
  }

  /** Gives back the claims of a call that did not use its values up. */
  release(ids: readonly string[]): void {
    for (const id of ids) this.claimed.delete(id)
  }

  /** The values a successful call used are done with. */
  consume(ids: readonly string[]): void {
    const rows = ids.map((id) => this.get(id)).filter((row): row is Row => Boolean(row))
    this.release(ids)
    this.remove(rows)
    this.removeParted(ids.map((id) => this.parted.get(id)).filter((row): row is Parted => Boolean(row)))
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
    // What earlier runs wrote a part at a time is held by nobody now; it goes in the background, after the start.
    const tidy = setTimeout(() => void this.tidy(), this.options.limits?.tidyDelayMs ?? 30_000)
    tidy.unref?.()
    return () => {
      clearInterval(timer)
      clearTimeout(tidy)
    }
  }

  /** Removes the folders earlier runs left for values sent a part at a time. */
  async tidy(): Promise<void> {
    const names = await readdir(this.options.folder).catch(() => [] as string[])
    await Promise.all(
      names
        .filter((name) => name.startsWith('run-') && name !== this.run)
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
    const parted = [...this.parted.values()].filter((row) => row.created_at <= cutoff)
    this.removeParted(parted)
    return expired.length + parted.length
  }

  /** The caller is gone for good (blocked): what it staged goes. */
  dropCaller(caller: NodeId): void {
    this.removeParted([...this.parted.values()].filter((row) => row.caller === caller))
    this.remove(
      this.options.db.database
        .prepare('SELECT * FROM routed_stage WHERE caller=?')
        .all(caller) as unknown as Row[]
    )
  }

  /** Bytes held, for `caller` or in all. */
  used(caller?: NodeId): number {
    const row = caller
      ? this.options.db.database
          .prepare('SELECT coalesce(sum(bytes),0) AS n FROM routed_stage WHERE caller=?')
          .get(caller)
      : this.options.db.database
          .prepare('SELECT coalesce(sum(bytes),0) AS n FROM routed_stage')
          .get()
    // A value still arriving counts its whole declared size from its first part.
    return Number(row?.n ?? 0) + this.partedOf(caller).reduce((sum, each) => sum + each.size, 0)
  }

  /** The computers that have a value staged. */
  callers(): NodeId[] {
    const rows = this.options.db.database
      .prepare('SELECT DISTINCT caller FROM routed_stage')
      .all()
      .map((row) => String(row.caller) as NodeId)
    return [...new Set([...rows, ...this.partedOf().map((each) => each.caller as NodeId)])]
  }

  count(caller?: NodeId): number {
    const row = caller
      ? this.options.db.database
          .prepare('SELECT count(*) AS n FROM routed_stage WHERE caller=?')
          .get(caller)
      : this.options.db.database.prepare('SELECT count(*) AS n FROM routed_stage').get()
    return Number(row?.n ?? 0) + this.partedOf(caller).length
  }

  private partedOf(caller?: NodeId): Parted[] {
    return [...this.parted.values()].filter((each) => !caller || each.caller === caller)
  }

  /** The bytes of a value sent a part at a time, checked against the digest its first part named. */
  private readParted(row: Parted): Buffer {
    let bytes: Buffer
    try {
      bytes = readFileSync(row.path)
    } catch {
      throw new DomainRpcError('stage_not_found', 'That staged value is no longer held. Send it again.', { stage: row.id })
    }
    if (bytes.length !== row.size || `blb_${createHash('sha256').update(bytes).digest('hex')}` !== row.blob)
      throw new NetError('conflict')
    return bytes
  }

  private removeParted(rows: readonly Parted[]): void {
    for (const row of rows) {
      this.claimed.delete(row.id)
      this.parted.delete(row.id)
      // Removing the file is best effort; what a run leaves behind is tidied on a later start.
      void rm(row.path, { force: true }).catch(() => undefined)
    }
  }

  private get(id: string): Row | undefined {
    return this.options.db.database.prepare('SELECT * FROM routed_stage WHERE id=?').get(id) as
      Row | undefined
  }

  private read(row: Row): Buffer {
    const blob = row.blob as BlobId
    const size = this.options.blobs.size(blob)
    if (size === undefined || size !== row.bytes)
      throw new DomainRpcError(
        'stage_not_found',
        'That staged value is no longer held. Send it again.',
        {
          stage: row.id
        }
      )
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
