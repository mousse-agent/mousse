/**
 * One Mousse service runs per home folder, and the operating system enforces it: the service holds a lock on
 * `mms.lock` for as long as it lives, and the system lets go of it when the process ends, however it ends. A service
 * can lose the lock while it runs (see `OsLock`), and one from an older build never took it, so a home where somebody
 * still answers is taken too.
 *
 * `mms.owner.json` next to it only says where to find that service. The service that holds the lock is the only one to
 * write or remove it. Whoever looks for the service reads it and connects; it never removes it and never takes the lock.
 */

import { mkdirSync, readFileSync, unlinkSync } from 'fs'
import { join, resolve } from 'path'
import { randomBytes } from 'crypto'
import { createConnection } from 'net'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { logInfo } from '../log/diag'
import { resolveLocalEndpoint } from '../protocol/endpoint'
import { isProcessAlive } from '../queue/processLiveness'
import { endLeftBehind, systemdRunId } from './leftBehind'

export const MMS_OWNER_FILENAME = 'mms.owner.json'
export const MMS_LOCK_FILENAME = 'mms.lock'
export const MMS_OWNER_PROTOCOL_VERSION = 2

/**
 * How long a starting service waits for a home that is held while nobody answers on it: by a service that shuts down,
 * or by one that starts too and will answer soon. A service asked to stop ends within 8 seconds
 * (`DAEMON_EXIT_DEADLINE_MS`, and its watchdog's three more).
 */
export const OWNER_LOCK_WAIT_MS = 10_000
const OWNER_LOCK_RETRY_MS = 50

export type MmsOwnerKind = 'daemon' | 'gui' | 'cli' | 'test'

export interface MmsOwnerRecord {
  pid: number
  /** What a client shows to connect, and what a stop request names. */
  token: string
  home: string
  acquiredAt: string
  kind: MmsOwnerKind
  version?: string
  build?: string
  protocolVersion: number
  /** Where the service listens, and since when. Unset while it still starts. */
  endpoint?: string
  readyAt?: string
  /** The run of the systemd unit that is this service (`systemdRunId`). */
  systemdRun?: string
}

export interface MmsOwnerHandle {
  readonly home: string
  readonly owner: MmsOwnerRecord
  /** Writes where the service listens: from now on it can be found. */
  setEndpoint(endpoint: string): void
  /** Removes the record and lets the next service in. */
  release(): void
}

/** Another service holds the home. */
export class MmsOwnerBusyError extends Error {
  constructor(home: string) {
    super(formatOwnerBusyMessage(home))
    this.name = 'MmsOwnerBusyError'
  }
}

export function formatOwnerBusyMessage(home: string): string {
  const owner = readOwnerRecord(home)
  // Without a record `service stop` does not find it: its address is all there is to go by.
  if (!owner) return `Another Mousse service (at ${resolveLocalEndpoint(home).path}, without a record) already runs this home folder. End its process before starting another one.`
  return `Another Mousse service (pid ${owner.pid}${owner.version ? `, version ${owner.version}` : ''}) already runs this home folder. Stop it before starting another one.`
}

export function canonicalizeHome(homeDir: string): string {
  return resolve(homeDir)
}

export function getMmsOwnerPath(homeDir: string): string {
  return join(canonicalizeHome(homeDir), MMS_OWNER_FILENAME)
}

export function createOwnerToken(): string {
  // 256-bit token, matching the secret-entropy requirement in docs/archive/CLIENT_CONNECTION_SPEC.md.
  return randomBytes(32).toString('hex')
}

/**
 * Takes the home for this process, before anything in it is written: it is free once the lock is ours and nobody answers
 * on its endpoint. Throws `MmsOwnerBusyError` as soon as somebody answers there, and when the home is still held after
 * a short wait: whoever starts a service in place of another waits for that one to leave first.
 */
export async function acquireMmsOwnerLease(
  homeDir: string,
  opts: { kind: MmsOwnerKind; version?: string; build?: string; token?: string; waitMs?: number }
): Promise<MmsOwnerHandle> {
  const home = canonicalizeHome(homeDir)
  mkdirSync(home, { recursive: true })
  // Loaded here: the command line reads the record, and must not load SQLite for it.
  const { OsLock, LockUnavailableError } = await import('../platform/osLock')
  const lock = new OsLock(join(home, MMS_LOCK_FILENAME))
  const { path: endpoint } = resolveLocalEndpoint(home)
  const deadline = Date.now() + (opts.waitMs ?? OWNER_LOCK_WAIT_MS)
  for (let locked = false, tries = 0; ; tries++) {
    let unavailable: unknown
    try {
      locked ||= lock.tryLock()
    } catch (error) {
      if (!(error instanceof LockUnavailableError)) throw error
      unavailable = error
    }
    const answered = await answers(endpoint)
    if (locked && !answered) break
    if (answered || Date.now() >= deadline) {
      lock.release()
      throw (!answered && unavailable) || new MmsOwnerBusyError(home)
    }
    if (!tries) logInfo('startup', 'another service starts or shuts down on this home folder; waiting for it')
    await new Promise((resolve) => setTimeout(resolve, OWNER_LOCK_RETRY_MS))
  }

  // A service that stopped as it should took its record with it.
  const died = readOwnerRecord(home)?.systemdRun
  const ended = died ? await endLeftBehind(died) : 0
  if (ended) logInfo('startup', `ended ${ended} processes the last service left running`)

  const path = getMmsOwnerPath(home)
  let held = true
  let owner: MmsOwnerRecord = {
    pid: process.pid,
    token: opts.token ?? createOwnerToken(),
    home,
    acquiredAt: new Date().toISOString(),
    kind: opts.kind,
    version: opts.version,
    build: opts.build,
    protocolVersion: MMS_OWNER_PROTOCOL_VERSION,
    systemdRun: systemdRunId()
  }
  // The token is a secret: only this user may read the file.
  const write = (): void => atomicWriteJsonSync(path, owner, { mode: 0o600 })
  try {
    write()
  } catch (error) {
    lock.release()
    throw error
  }
  return {
    home,
    get owner() { return owner },
    setEndpoint: (endpoint) => {
      if (!held) throw new Error('This service no longer holds the home folder')
      owner = { ...owner, endpoint, readyAt: new Date().toISOString() }
      write()
    },
    release: () => {
      if (!held) return
      held = false
      // Not the record of a next service, should this one have lost the lock while it ran.
      if (readOwnerRecord(home)?.token === owner.token) try { unlinkSync(path) } catch { /* the next service writes its own over it */ }
      lock.release()
    }
  }
}

/** What the last service to hold the home wrote about itself. It may be gone: see `runningService`. */
export function readOwnerRecord(homeDir: string): MmsOwnerRecord | null {
  let raw: Partial<MmsOwnerRecord> | null
  try {
    raw = JSON.parse(readFileSync(getMmsOwnerPath(homeDir), 'utf-8')) as Partial<MmsOwnerRecord> | null
  } catch {
    return null
  }
  if (
    !raw ||
    !Number.isInteger(raw.pid) ||
    typeof raw.token !== 'string' ||
    !raw.token ||
    typeof raw.home !== 'string' ||
    typeof raw.acquiredAt !== 'string' ||
    typeof raw.protocolVersion !== 'number'
  ) {
    return null
  }
  return { ...(raw as MmsOwnerRecord), home: canonicalizeHome(raw.home) }
}

/**
 * The service that holds the home, ready or still starting, as far as its record and its process tell. A hint, for
 * showing it, asking it to stop and waiting for it to leave: only a connection tells whether it serves
 * (`readyService`), and only the lock keeps a second one out.
 */
export function runningService(homeDir: string): MmsOwnerRecord | null {
  const record = readOwnerRecord(homeDir)
  return record && isProcessAlive(record.pid) ? record : null
}

/** The service that holds the home, once it takes connections. */
export async function readyService(homeDir: string): Promise<MmsOwnerRecord | null> {
  const record = runningService(homeDir)
  return record?.endpoint && (await answers(record.endpoint)) ? record : null
}

/**
 * Whether somebody listens there: they take the connection, or are too busy to say so within a second. Any error means
 * nobody does, so that a socket file nobody can connect to never keeps a home from starting. Except a full queue
 * (`EAGAIN`), and on Windows all but a missing pipe: a pipe is there only while its process is.
 */
function answers(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(endpoint)
    const done = (value: boolean): void => { clearTimeout(timer); socket.destroy(); resolve(value) }
    const timer = setTimeout(() => done(true), 1_000)
    socket.once('connect', () => done(true))
    socket.once('error', (error: NodeJS.ErrnoException) => done(error.code === 'EAGAIN' || (process.platform === 'win32' && error.code !== 'ENOENT')))
  })
}
