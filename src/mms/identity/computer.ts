import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign as cryptoSign, type KeyObject } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { atomicWriteJsonSync, fsyncDirectorySync } from '../data/AtomicFs'
import { ensurePrivateDirectory } from '../data/privateAcl'
import { netDirectory } from '../net/store/database'
import { idBody } from '../../shared/net/ids'
import type { ComputerId } from '../../shared/ref'

/**
 * This computer's own key and id (`docs/plans/computer-ids.md`, "Three things, each with one owner"). The Ed25519 key
 * pair lives in the profile beside the threads it names, not in the keyring: losing the keyring replaces the helper's
 * endpoint and keeps this id. The id is also recorded in the net database. A key file that is gone, can't be read as a
 * key, or holds another key than the recorded id is lost (`missing`, `lost`): loading never replaces it. The engine's
 * start replaces it (`recover`), together with the network endpoint, while the helper is stopped
 * (`NetEngineService.rotateIdentity`): the other devices meet an id and an endpoint they don't know, and pair again. A
 * file that only failed to open is read again, and never replaced. The key loads at profile startup, whether or not
 * networking is on: links and references need this id with networking off too.
 */

/**
 * The key's folder in the profile. Private to this account (`ensurePrivateDirectory`): on Windows the mode bits mean
 * nothing, and the folder's access list is what keeps the key file, and its temporary file, from other accounts.
 */
export const COMPUTER_IDENTITY_DIRECTORY = 'computer-identity'
export const COMPUTER_IDENTITY_FILE = join(COMPUTER_IDENTITY_DIRECTORY, 'key.json')
/**
 * A reset's new key, staged until its id is recorded (`ComputerIdentity.reset`). The next load finishes the reset when
 * the database records the staged key's id, and discards it otherwise.
 */
export const COMPUTER_IDENTITY_STAGED_FILE = join(COMPUTER_IDENTITY_DIRECTORY, 'key.next.json')
const FORMAT_VERSION = 1

/**
 * The encodings of the eight Ed25519 points of small order (libsodium's `has_small_order` blocklist): 0 and 1, the two
 * of order 8, p-1, and p and p+1 (non-canonical 0 and 1). Compared with the sign bit masked, so each point's other
 * sign counts too. Node's Ed25519 verify (OpenSSL, BoringSSL) does not refuse them: with such a key and a signature
 * whose R is one, a forged proof can pass without any private key.
 */
const SMALL_ORDER = [
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0100000000000000000000000000000000000000000000000000000000000000',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f'
].map((hex) => Buffer.from(hex, 'hex'))

/** Whether a 32-byte point encoding is one of the small-order points, in any of their encodings. */
export function hasSmallOrder(encoded: Uint8Array): boolean {
  if (encoded.byteLength !== 32) return true
  return SMALL_ORDER.some((point) => {
    for (let index = 0; index < 31; index++) if (encoded[index] !== point[index]) return false
    return (encoded[31]! & 0x7f) === point[31]
  })
}

/**
 * `cmp_` + the first 130 bits of SHA-256 of the raw 32-byte public key, in the base32 of other ids. A small-order key
 * gets no id: anyone could prove it.
 */
export function computerIdOf(publicKey: Uint8Array): ComputerId {
  if (publicKey.length !== 32) throw new Error('An Ed25519 public key has 32 bytes.')
  if (hasSmallOrder(publicKey)) throw new Error('A small-order Ed25519 key cannot name a computer.')
  const digest = createHash('sha256').update(publicKey).digest()
  // 17 bytes hold 136 bits; dropping the last 6 leaves the first 130.
  let value = 0n
  for (const byte of digest.subarray(0, 17)) value = (value << 8n) | BigInt(byte)
  return `cmp_${idBody(value >> 6n)}` as ComputerId
}

export type ComputerIdentityState =
  | { state: 'ready'; computer: ComputerId }
  /**
   * The key can't be used now and none was made. `recorded`: the id the net database holds, if any. `absent`: no file
   * while an id is recorded; `unreadable`: a file that opens but holds no valid key; `mismatch`: a valid key whose id is
   * not the recorded one; each of those is lost, and the engine's next start replaces it (`recover`). `failed`: the file
   * did not open (nothing is known about the key: it is never replaced on that).
   */
  | { state: 'missing'; recorded: ComputerId | null; reason: 'absent' | 'unreadable' | 'mismatch' | 'failed' }

/**
 * A reset whose new id is recorded (its commit) but whose key did not move into place: the next load, or a retry,
 * finishes it. Until then this computer has no usable key.
 */
export class ComputerResetUnfinished extends Error {
  readonly committed = true
  constructor(readonly computer: ComputerId, options: { cause: unknown }) {
    super('The new computer key could not be moved into place.', options)
    this.name = 'ComputerResetUnfinished'
  }
}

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

/**
 * A key file read. `unreadable`: it opened, but holds no valid key (lost). `failed`: it did not open (permissions, a
 * busy or slow disk): nothing is known about the key, so it is never replaced on that.
 */
type Loaded =
  | { kind: 'ok'; publicKey: Buffer; privateKey: KeyObject }
  | { kind: 'absent' }
  | { kind: 'unreadable' }
  | { kind: 'failed' }

/** How often a key file that fails to read is read again, and how long apart, before the load gives its answer. */
const READ_ATTEMPTS = 3
const READ_PAUSE_MS = 50

/** Blocks this thread for `ms` (the load is synchronous, and runs once per profile start). */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export class ComputerIdentity {
  private readonly directory: string
  private readonly file: string
  private readonly staged: string
  private readonly record: ComputerRecord
  private readonly resetListeners = new Set<(computer: ComputerId) => void>()
  private current?: ComputerIdentityState
  /** The key behind a ready state. The private half never leaves this object: `sign` uses it. */
  private key?: { publicKey: Buffer; privateKey: KeyObject }

  private readonly readFile: (file: string) => string

  constructor(options: {
    profileDir: string
    record?: ComputerRecord
    /** Reads a key file (tests stand in a disk that fails for a moment). */
    readFile?: (file: string) => string
  }) {
    this.directory = join(options.profileDir, COMPUTER_IDENTITY_DIRECTORY)
    this.file = join(options.profileDir, COMPUTER_IDENTITY_FILE)
    this.staged = join(options.profileDir, COMPUTER_IDENTITY_STAGED_FILE)
    this.record = options.record ?? netComputerRecord(options.profileDir)
    this.readFile = options.readFile ?? ((file) => readFileSync(file, 'utf8'))
  }

  /**
   * Records a ready id in the `net.db` the network storage has just opened, when that database has none. Called each
   * time it opens, and read from the database every time: a profile that never turned networking on had no `net.db` at
   * startup, and keychain recovery may have set the startup's `net/` aside for a new one.
   */
  syncRecord(): void {
    const state = this.load()
    if (state.state === 'ready' && this.record.read() === null) this.record.write(state.computer)
  }

  /**
   * Loads the key, or makes one when neither a key file nor a recorded id exists. It never replaces a key: a lost one
   * (gone while an id is recorded, not a key, or another key than the recorded one) is `missing`, and only the
   * engine's start replaces it (`recover`). A file that fails to open, or reads as no key, is read again first.
   */
  load(): ComputerIdentityState {
    if (this.current) return this.current
    const recorded = this.record.read()
    this.settleStaged(recorded)
    let loaded = this.readSteady(this.file, !!recorded)
    if (loaded.kind === 'absent') {
      if (recorded) return (this.current = { state: 'missing', recorded, reason: 'absent' })
      const made = this.make()
      if (made) return made
      // Another start made the key first: its key is this computer's.
      loaded = this.readSteady(this.file)
      if (loaded.kind === 'absent') loaded = { kind: 'failed' }
    }
    if (loaded.kind === 'failed') return (this.current = { state: 'missing', recorded, reason: 'failed' })
    if (loaded.kind === 'unreadable') return (this.current = { state: 'missing', recorded, reason: 'unreadable' })
    const computer = computerIdOf(loaded.publicKey)
    if (recorded && recorded !== computer) return (this.current = { state: 'missing', recorded, reason: 'mismatch' })
    // A net database set aside (Start over, a lost keyring) comes back without the record: write it again.
    if (!recorded) this.record.write(computer)
    this.key = { publicKey: loaded.publicKey, privateKey: loaded.privateKey }
    return (this.current = { state: 'ready', computer })
  }

  /** The id when the key is usable; null in the `missing` state. */
  id(): ComputerId | null {
    const state = this.load()
    return state.state === 'ready' ? state.computer : null
  }

  /** The raw 32-byte public key behind the id, for a peer to check that it hashes to it; null in the `missing` state. */
  publicKey(): Buffer | null {
    return this.load().state === 'ready' && this.key ? Buffer.from(this.key.publicKey) : null
  }

  /** An Ed25519 signature of `data` with this computer's key. Throws in the `missing` state: there is no key to sign with. */
  sign(data: Uint8Array): Buffer {
    if (this.load().state !== 'ready' || !this.key) throw new Error('This computer has no usable identity key.')
    return cryptoSign(null, data, this.key.privateKey)
  }

  /**
   * The computer reset (`net.computer.reset`): a new key in place of whatever is there, with its id recorded. Crash-safe across the key
   * file and the database: the new key is staged first, its id recorded, and only then moved into place; a stop at any
   * step leaves either the old key with the old id, or a staged key whose recorded id the next load finishes with.
   * A record that fails leaves the old key and id as they were. Listeners hear the new id (live sessions start again).
   */
  reset(why: 'lost' | 'replaced' = 'replaced'): ComputerIdentityState & { state: 'ready' } {
    // A reset cut short after its record committed is finished, not replaced: retrying never makes a third key.
    const pending = this.read(this.staged)
    let raw: Buffer, privateKey: KeyObject
    if (pending.kind === 'ok' && this.record.read() === computerIdOf(pending.publicKey)) {
      raw = pending.publicKey
      privateKey = pending.privateKey
    } else {
      const made = generateKeyPairSync('ed25519')
      raw = rawPublicKey(made.publicKey)
      privateKey = made.privateKey
      ensurePrivateDirectory(this.directory)
      atomicWriteJsonSync(this.staged, storedOf(raw, privateKey), { mode: 0o600 })
      try {
        this.record.write(computerIdOf(raw))
      } catch (error) {
        // The old key and id stay this computer's.
        rmSync(this.staged, { force: true })
        throw error
      }
    }
    const computer = computerIdOf(raw)
    try {
      this.place(why)
    } catch (error) {
      // The new id is committed: the next load (or a retry) finishes the move; until then this computer has no key.
      this.current = undefined
      this.key = undefined
      throw new ComputerResetUnfinished(computer, { cause: error })
    }
    this.key = { publicKey: raw, privateKey }
    const ready = { state: 'ready' as const, computer }
    this.current = ready
    for (const listener of [...this.resetListeners]) {
      try {
        listener(computer)
      } catch {
        /* Independent listeners. */
      }
    }
    return ready
  }

  /**
   * Whether the key is lost (`missing`, but for a file that only failed to open), read afresh: the engine's start asks
   * before it launches the helper, so a key that came back since (a backup restored) is found and kept.
   */
  lost(): boolean {
    if (this.current?.state === 'missing') this.current = undefined
    const state = this.load()
    return state.state === 'missing' && state.reason !== 'failed'
  }

  /**
   * Replaces a lost key: a new key and id, recorded (`reset`). Called only by the engine's one path that changes the id
   * and the endpoint together, while the helper is stopped (`NetEngineService.rotateIdentity`). Read again first: a
   * valid key with the recorded id that came back meanwhile is kept, and nothing changes. A file still there is moved
   * aside (`key.lost-<time>.json`), never written over.
   */
  recover(): ComputerIdentityState & { state: 'ready' } {
    this.current = undefined
    const recorded = this.record.read()
    const loaded = this.readSteady(this.file, true)
    if (loaded.kind === 'ok' && (!recorded || computerIdOf(loaded.publicKey) === recorded)) {
      const state = this.load()
      if (state.state === 'ready') return state
    }
    if (loaded.kind === 'failed') throw new Error('The identity key file did not open: it is kept as it is.')
    return this.reset('lost')
  }

  /**
   * A key file read again, up to `READ_ATTEMPTS` times in all, while it fails to open or reads as no key (or, with
   * `absentToo`, is not there: a file moved away for a moment, as a backup restore does): a file being written by
   * another start, or a disk busy for a moment, is not taken for a lost key.
   */
  private readSteady(file: string, absentToo = false): Loaded {
    let loaded = this.read(file)
    const again = (kind: Loaded['kind']) => kind === 'unreadable' || kind === 'failed' || (absentToo && kind === 'absent')
    for (let attempt = 1; attempt < READ_ATTEMPTS && again(loaded.kind); attempt++) {
      pause(READ_PAUSE_MS)
      loaded = this.read(file)
    }
    return loaded
  }

  /** Hears each reset's new id; answers the way to stop hearing. */
  onReset(listener: (computer: ComputerId) => void): () => void {
    this.resetListeners.add(listener)
    return () => this.resetListeners.delete(listener)
  }

  /**
   * A reset a stop cut short: its staged key takes the place of the old one when the database records the staged key's
   * id (the record was the reset's commit), and is discarded otherwise (the reset never happened).
   */
  private settleStaged(recorded: ComputerId | null): void {
    const staged = this.read(this.staged)
    // Absent, or it did not open now: left for a later load.
    if (staged.kind === 'absent' || staged.kind === 'failed') return
    if (staged.kind === 'ok' && recorded === computerIdOf(staged.publicKey)) this.place('replaced')
    else rmSync(this.staged, { force: true })
  }

  /**
   * Moves the staged key into place without ever writing over a key file: one there (the key replaced, a lost file, or
   * one put back meanwhile) goes aside as `key.<why>-<time>.json` first, kept, and the staged key is linked in only
   * where no file is (twice at most, for a file that appears between the two steps).
   */
  private place(why: 'lost' | 'replaced'): void {
    for (let attempt = 0; ; attempt++) {
      if (existsSync(this.file)) renameSync(this.file, join(this.directory, `key.${why}-${Date.now()}-${attempt}.json`))
      try {
        linkSync(this.staged, this.file)
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 1) throw error
      }
    }
    unlinkSync(this.staged)
    fsyncDirectorySync(this.directory)
  }

  /**
   * Writes the first key and records its id. The file is created only where none exists; null when one appeared since
   * it was read: a key is never written over another.
   */
  private make(): (ComputerIdentityState & { state: 'ready' }) | null {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const raw = rawPublicKey(publicKey)
    // The file first: a stop before the record leaves a key the next load records, never a record with no key.
    ensurePrivateDirectory(this.directory)
    if (!createExclusive(this.file, `${JSON.stringify(storedOf(raw, privateKey), null, 2)}\n`)) return null
    const computer = computerIdOf(raw)
    this.record.write(computer)
    this.key = { publicKey: raw, privateKey }
    const ready = { state: 'ready' as const, computer }
    this.current = ready
    return ready
  }

  private read(file: string): Loaded {
    let text: string
    try {
      text = this.readFile(file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' }
      return { kind: 'failed' }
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

/**
 * Creates `file` with `text` only if it does not exist, complete or not at all: a temporary file is written and synced,
 * then hard-linked to the name, which fails when the name is taken. False when it was.
 */
function createExclusive(file: string, text: string): boolean {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, text)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    try {
      linkSync(temporary, file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw error
    }
    fsyncDirectorySync(join(file, '..'))
    return true
  } finally {
    try {
      unlinkSync(temporary)
    } catch {
      // Left behind only if removing it failed; it is never read.
    }
  }
}

function storedOf(raw: Buffer, privateKey: KeyObject): StoredIdentity {
  return {
    v: FORMAT_VERSION,
    publicKey: raw.toString('base64url'),
    privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url')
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
  const withDatabase = <T>(work: (db: DatabaseSync) => T): T | undefined => {
    // The network storage's own check: a `net/` that links elsewhere (another profile's) is refused, never written.
    const directory = netDirectory(profileDir, false)
    if (!directory) return undefined
    const path = join(directory, 'net.db')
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
