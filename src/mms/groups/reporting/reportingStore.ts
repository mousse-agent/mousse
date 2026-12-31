import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { REPORTING_POWERS, validSeats, type ReportingCopy, type ReportingLimits, type ReportingLines, type ReportingPower, type ReportingSeat } from '../../../shared/groupReporting'
import { atomicWriteFileSync } from '../../data/AtomicFs'
import { ensurePrivateDirectory } from '../../data/privateAcl'
import type { SecretCodec } from '../../providers/secretCodec'
import { refusal } from '../bots/responderWire'

type Whose = { v: 1; profile: string; account: string; groupId: string }
type What = 'lines' | 'copies' | 'server'
/** The latest change with the operation that made it, so that a repeat of it is known. */
export type KeptLines = ReportingLines & Whose & { opId: string; request: string }
/** What the owner's other computers said, by the computer's proven ID. */
export type KeptCopies = Whose & { copies: Record<string, ReportingCopy> }
/** What the Group's server last said it holds the owner's bots to (`ReportingOnServer`). */
export type KeptOnServer = Whose & {
  version: string
  limits: ReportingLimits
  /** The version of the lines kept here that the server confirmed. */
  done?: number
  /**
   * A change made here that the server did not confirm yet. `from`: the limits the owner had before them, the only ones it
   * may widen. `sent`: the request that may have arrived.
   */
  pending?: { from: ReportingLimits; sent?: { opId: string; expectedVersion: string; bots: { botId: string; mayAsk: string[] }[] } }
}

export const ID = /^[a-f0-9]{32}$/

export const cleanIds = (value: unknown): value is string[] => Array.isArray(value) && value.every((id) => typeof id === 'string' && ID.test(id))

/**
 * Seats as this file writes them, with nothing else in them. Builds from before gave each a kind, and some a power over
 * targets, which Mousse has none of: both are left out, which never gives a bot more.
 */
export function cleanSeats(value: unknown): ReportingSeat[] | undefined {
  if (!Array.isArray(value)) return undefined
  const seats: ReportingSeat[] = []
  for (const one of value as (Partial<ReportingSeat> & { kind?: unknown })[]) {
    if (!one || typeof one !== 'object') return undefined
    const { kind: _kind, ...rest } = one
    const { botId, channelId, reportsTo } = rest
    const powers: unknown = Array.isArray(rest.powers) ? rest.powers.filter((power: string) => power !== 'targets') : rest.powers
    if (typeof botId !== 'string' || !ID.test(botId) || typeof channelId !== 'string' || !ID.test(channelId)) return undefined
    if (reportsTo !== undefined && typeof reportsTo !== 'string') return undefined
    if (powers !== 'inherit' && !(Array.isArray(powers) && powers.every((power) => REPORTING_POWERS.includes(power)))) return undefined
    const seat: ReportingSeat = { botId, channelId, ...(reportsTo === undefined ? {} : { reportsTo }), powers: powers === 'inherit' ? powers : [...powers as ReportingPower[]] }
    if (!isDeepStrictEqual({ ...rest, powers }, seat)) return undefined
    seats.push(seat)
  }
  return validSeats(seats) ? seats : undefined
}

const cleanLimits = (value: unknown): value is ReportingLimits =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.entries(value).every(([botId, may]) => ID.test(botId) && cleanIds(may))

/** What another computer said, or undefined when it is anything else. */
export function cleanCopy(value: unknown): ReportingCopy | undefined {
  const { seats, held } = (value ?? {}) as Partial<ReportingCopy>
  const clean = cleanSeats(seats)
  return clean && cleanIds(held) ? { seats: clean, held: [...new Set(held)] } : undefined
}

const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

/**
 * One file for the lines, one for the copies and one for what the server said, for each account, in a folder for each Group. Only the OS vault opens or writes it, so nothing that can merely
 * write to the disk adds a line. One that does not open is never read as "no lines".
 */
export class ReportingStore {
  constructor(
    private readonly root: string,
    private readonly profile: string,
    private readonly codec: () => SecretCodec
  ) {}

  load(account: string, groupId: string): KeptLines | undefined {
    const kept = this.open(account, groupId, 'lines') as KeptLines | undefined
    if (!kept) return undefined
    const seats = cleanSeats(kept.seats)
    if (seats && Number.isSafeInteger(kept.version) && kept.version > 0 && cleanIds(kept.held ?? [])) return { ...kept, seats }
    throw refusal('storage_unavailable')
  }

  save(kept: KeptLines): void {
    this.seal(kept, 'lines')
  }

  loadCopies(account: string, groupId: string): KeptCopies | undefined {
    const kept = this.open(account, groupId, 'copies') as KeptCopies | undefined
    if (!kept) return undefined
    const copies = Object.entries(kept.copies ?? {}).map(([device, copy]) => [device, cleanCopy(copy)] as const)
    if (kept.copies && copies.every(([, copy]) => copy)) return { ...kept, copies: Object.fromEntries(copies) as KeptCopies['copies'] }
    throw refusal('storage_unavailable')
  }

  saveCopies(kept: KeptCopies): void {
    this.seal(kept, 'copies')
  }

  loadServer(account: string, groupId: string): KeptOnServer | undefined {
    const kept = this.open(account, groupId, 'server') as KeptOnServer | undefined
    if (!kept || (typeof kept.version === 'string' && cleanLimits(kept.limits) && (!kept.pending || cleanLimits(kept.pending.from)))) return kept
    throw refusal('storage_unavailable')
  }

  saveServer(kept: KeptOnServer): void {
    this.seal(kept, 'server')
  }

  /** Undefined only when there is no file. */
  private open(account: string, groupId: string, what: What): Whose | undefined {
    let sealed: Buffer
    try {
      sealed = fs.readFileSync(this.fileOf(account, groupId, what))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw refusal('storage_unavailable')
    }
    try {
      const kept = JSON.parse(this.vault().decrypt(sealed) ?? '') as Whose
      if (kept.v === 1 && kept.profile === this.profile && kept.account === account && kept.groupId === groupId) return kept
    } catch {
      // Answered below.
    }
    throw refusal('storage_unavailable')
  }

  private seal(kept: Whose, what: What): void {
    const sealed = this.vault().encrypt(JSON.stringify(kept))
    if (!sealed) throw refusal('unprotected')
    try {
      ensurePrivateDirectory(this.root)
      ensurePrivateDirectory(this.folderOf(kept.groupId))
      atomicWriteFileSync(this.fileOf(kept.account, kept.groupId, what), sealed, { mode: 0o600 })
    } catch {
      throw refusal('storage_unavailable')
    }
  }

  deleteGroup(groupId: string): void {
    try {
      fs.rmSync(this.folderOf(groupId), { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
    } catch (error) {
      console.warn('[groups] kept reporting lines could not be deleted', { code: (error as NodeJS.ErrnoException).code })
    }
  }

  private folderOf(groupId: string): string {
    return join(this.root, digest(this.profile, groupId).slice(0, 32))
  }

  private fileOf(account: string, groupId: string, what: What): string {
    return join(this.folderOf(groupId), `${digest(account, what).slice(0, 32)}.sealed`)
  }

  private vault(): SecretCodec {
    let codec: SecretCodec | undefined
    try {
      codec = this.codec()
    } catch {
      // Answered below, as without one.
    }
    if (!codec?.osProtected?.()) throw refusal('unprotected')
    return codec
  }
}
