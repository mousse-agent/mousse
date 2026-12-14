import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { idBody } from '../../shared/net/ids'
import type { ComputerId } from '../../shared/ref'

/**
 * This computer's own key and id (`docs/plans/computer-ids.md`, "Three things, each with one owner"). The Ed25519 key
 * pair lives in the profile beside the threads it names, not in the keyring: losing the keyring replaces the helper's
 * endpoint and keeps this id. The id is also recorded in the net database, so a key file that goes missing is reported
 * instead of being replaced by a new key without anyone noticing. The key loads at profile startup, whether or not
 * networking is on: links and references need this id with networking off too.
 */

export const COMPUTER_IDENTITY_FILE = 'computer-identity.json'
const FORMAT_VERSION = 1

/** `cmp_` + the first 130 bits of SHA-256 of the raw 32-byte public key, in the base32 of other ids. */
export function computerIdOf(publicKey: Uint8Array): ComputerId {
  if (publicKey.length !== 32) throw new Error('An Ed25519 public key has 32 bytes.')
  const digest = createHash('sha256').update(publicKey).digest()
  // 17 bytes hold 136 bits; dropping the last 6 leaves the first 130.
  let value = 0n
  for (const byte of digest.subarray(0, 17)) value = (value << 8n) | BigInt(byte)
  return `cmp_${idBody(value >> 6n)}` as ComputerId
}

export type ComputerIdentityState =
  | { state: 'ready'; computer: ComputerId }
  /**
   * The key can't be used and none was made. `recorded`: the id the net database holds, if any. `absent`: no file;
   * `unreadable`: a file that can't be read as a key; `mismatch`: a valid key whose id is not the recorded one.
   */
  | { state: 'missing'; recorded: ComputerId | null; reason: 'absent' | 'unreadable' | 'mismatch' }

/** Where the id is recorded the first time it is made. `write` returns false when there is nowhere to record it yet. */
export interface ComputerRecord {
  read(): ComputerId | null
  write(computer: ComputerId): boolean
}

interface StoredIdentity {
  v: typeof FORMAT_VERSION
  /** Raw 32-byte Ed25519 public key, base64url. */
  publicKey: string
  /** PKCS#8 DER private key, base64url. */
  privateKey: string
}

type Loaded = { kind: 'ok'; publicKey: Buffer; privateKey: KeyObject } | { kind: 'absent' } | { kind: 'unreadable' }

export class ComputerIdentity {
  private readonly file: string
  private current?: ComputerIdentityState

  private readonly record: ComputerRecord
  /** The current id is in the record (or nothing can be recorded until `net.db` exists). */
  private recorded = false

  constructor(options: { profileDir: string; record?: ComputerRecord }) {
    this.file = join(options.profileDir, COMPUTER_IDENTITY_FILE)
    this.record = options.record ?? netComputerRecord(options.profileDir)
  }

  /**
   * Records a ready id that is not recorded yet: called when the network storage opens, since a profile that never
   * turned networking on has no `net.db` to record it in at startup.
   */
  syncRecord(): void {
    const state = this.load()
    if (state.state !== 'ready' || this.recorded) return
    if (this.record.read() === null) this.recorded = this.record.write(state.computer)
    else this.recorded = true
  }

  /** Loads the key, or makes one when neither a key file nor a recorded id exists. Never replaces an existing key. */
  load(): ComputerIdentityState {
    if (this.current) return this.current
    const recorded = this.record.read()
    const loaded = this.read()
    if (loaded.kind === 'absent') {
      if (recorded) return (this.current = { state: 'missing', recorded, reason: 'absent' })
      return this.make()
    }
    if (loaded.kind === 'unreadable')
      return (this.current = { state: 'missing', recorded, reason: 'unreadable' })
    const computer = computerIdOf(loaded.publicKey)
    if (recorded && recorded !== computer)
      return (this.current = { state: 'missing', recorded, reason: 'mismatch' })
    // A net database set aside (Start over, a lost keyring) comes back without the record: write it again.
    this.recorded = recorded ? true : this.record.write(computer)
    return (this.current = { state: 'ready', computer })
  }

  /** The id when the key is usable; null in the `missing` state. */
  id(): ComputerId | null {
    const state = this.load()
    return state.state === 'ready' ? state.computer : null
  }

  /** Makes a new key over whatever is there and records its id: "Start as a new computer". */
  reset(): ComputerIdentityState & { state: 'ready' } {
    return this.make()
  }

  private make(): ComputerIdentityState & { state: 'ready' } {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const raw = rawPublicKey(publicKey)
    const stored: StoredIdentity = {
      v: FORMAT_VERSION,
      publicKey: raw.toString('base64url'),
      privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url')
    }
    // The file first: a stop before the record leaves a key the next load records, never a record with no key.
    atomicWriteJsonSync(this.file, stored, { mode: 0o600 })
    const computer = computerIdOf(raw)
    this.recorded = this.record.write(computer)
    const ready = { state: 'ready' as const, computer }
    this.current = ready
    return ready
  }

  private read(): Loaded {
    let text: string
    try {
      text = readFileSync(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' }
      return { kind: 'unreadable' }
    }
    try {
      const stored = JSON.parse(text) as Partial<StoredIdentity>
      if (stored.v !== FORMAT_VERSION || typeof stored.publicKey !== 'string' || typeof stored.privateKey !== 'string')
        return { kind: 'unreadable' }
      const publicKey = Buffer.from(stored.publicKey, 'base64url')
      const privateKey = createPrivateKey({
        key: Buffer.from(stored.privateKey, 'base64url'),
        format: 'der',
        type: 'pkcs8'
      })
      if (privateKey.asymmetricKeyType !== 'ed25519') return { kind: 'unreadable' }
      // The stored public key must be the private key's own.
      if (publicKey.length !== 32 || !rawPublicKey(createPublicKey(privateKey)).equals(publicKey))
        return { kind: 'unreadable' }
      return { kind: 'ok', publicKey, privateKey }
    } catch {
      return { kind: 'unreadable' }
    }
  }
}

function rawPublicKey(key: KeyObject): Buffer {
  const jwk = key.export({ format: 'jwk' })
  return Buffer.from(String(jwk.x), 'base64url')
}

/**
 * The id's record in the profile's `net/net.db`: one row, written the first time the key is made. A short connection
 * of its own, so the key loads at profile startup with networking off. With no `net.db` yet there is nothing to read
 * and nowhere to write; `ComputerIdentity.syncRecord` writes it once the network storage exists.
 */
export function netComputerRecord(profileDir: string): ComputerRecord {
  const path = join(profileDir, 'net', 'net.db')
  const withDatabase = <T>(work: (db: DatabaseSync) => T): T | undefined => {
    if (!existsSync(path)) return undefined
    if (!lstatSync(path).isFile()) throw new Error('Net database is not a regular file.')
    const db = new DatabaseSync(path)
    try {
      db.exec('PRAGMA busy_timeout=5000')
      return work(db)
    } finally {
      db.close()
    }
  }
  return {
    read: () =>
      withDatabase((db) => {
        const table = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='net_computer_identity'")
          .get()
        const row = table ? db.prepare('SELECT computer FROM net_computer_identity WHERE singleton=1').get() : undefined
        // Even a value this build can't read means an id was recorded, so a key is never made over it.
        return row ? (String(row.computer) as ComputerId) : null
      }) ?? null,
    write: (computer) =>
      withDatabase((db) => {
        db.exec(
          'CREATE TABLE IF NOT EXISTS net_computer_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1),computer TEXT NOT NULL,recorded_at INTEGER NOT NULL) STRICT'
        )
        db.prepare(
          'INSERT INTO net_computer_identity VALUES(1,?,?) ON CONFLICT(singleton) DO UPDATE SET computer=excluded.computer,recorded_at=excluded.recorded_at'
        ).run(computer, Date.now())
        return true
      }) ?? false
  }
}
