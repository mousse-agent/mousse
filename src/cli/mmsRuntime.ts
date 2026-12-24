/**
 * Finding the service of a home, waiting for it to be ready or gone, and asking it to stop. Where the service is comes
 * from its record (`mms.owner.json`, `MmsOwnerLease.ts`); nothing here writes or removes that.
 */

import { linkSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { createHash, randomBytes } from 'crypto'
import { atomicWriteJsonSync } from '../mms/data/AtomicFs'
import { canonicalizeHome, readyService, runningService, type MmsOwnerRecord } from '../mms/ownership/MmsOwnerLease'

/**
 * Carries the owner token a window client chose for a daemon it starts, so it can stop that daemon
 * before the daemon holds the home (`service run` reads and drops it).
 */
export const DAEMON_OWNER_TOKEN_ENV = 'MOUSSE_DAEMON_OWNER_TOKEN'

export const SERVICE_START_TIMEOUT_MS = 30_000
export const SERVICE_STOP_TIMEOUT_MS = 30_000
export const SERVICE_POLL_INTERVAL_MS = 100
/** How `service run` ends when another service holds the home, for whoever started it to say so. */
export const OWNER_BUSY_EXIT_CODE = 75
/** A stop request for a daemon that does not hold the home, this old, is left over: no daemon will read it. */
export const STALE_STOP_REQUEST_MS = 24 * 60 * 60_000

/**
 * The reason of a stop asked for because the service answers nothing (`GuiMmsController.endUnresponsiveService`). It
 * holds only while the service's main thread is stuck: a main thread that reads it runs, so it takes the request back
 * and goes on. The request's file is the whole truth: whoever would end the service looks first that it is still there.
 */
export const UNRESPONSIVE_STOP_REASON = 'unresponsive'

export interface MmsStopRequest {
  token: string
  requestedAt: string
  requesterPid?: number
  /**
   * Why the stop was asked for (`gui-quit`, `service-stop`, `update`, ...): the daemon shuts down with it as its reason,
   * so the next boot knows whether a person quit Mousse or it restarted (`daemonStopCauseOf`). Absent: `stop-request`.
   */
  reason?: string
}

/**
 * Each daemon's stop request has its own file, named after a digest of its owner token, so a stop
 * for one daemon never replaces or removes the stop for another.
 */
export function getMmsStopRequestPath(homeDir: string, token: string): string {
  const key = createHash('sha256').update(token).digest('hex').slice(0, 16)
  return join(canonicalizeHome(homeDir), `mms.stop.request.${key}.json`)
}

export function writeStopRequest(homeDir: string, token: string, reason?: string): MmsStopRequest {
  const request: MmsStopRequest = {
    token,
    requestedAt: new Date().toISOString(),
    requesterPid: process.pid,
    ...(reason ? { reason } : {})
  }
  // It names the token, a secret: only this user may read it.
  atomicWriteJsonSync(getMmsStopRequestPath(homeDir, token), request, { mode: 0o600 })
  return request
}

function parseStopRequestFile(path: string): MmsStopRequest | null {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Partial<MmsStopRequest>
    if (typeof raw.token !== 'string' || !raw.token) return null
    return {
      token: raw.token,
      requestedAt: typeof raw.requestedAt === 'string' ? raw.requestedAt : new Date().toISOString(),
      requesterPid: typeof raw.requesterPid === 'number' ? raw.requesterPid : undefined,
      ...(typeof raw.reason === 'string' && raw.reason ? { reason: raw.reason.slice(0, 256) } : {})
    }
  } catch {
    return null
  }
}

export function readStopRequest(homeDir: string, token: string): MmsStopRequest | null {
  const request = parseStopRequestFile(getMmsStopRequestPath(homeDir, token))
  return request?.token === token ? request : null
}

/** Whether the service with `token` was asked to stop for good: a stop it may take back does not count. */
export function askedToLeave(homeDir: string, token: string): boolean {
  const request = readStopRequest(homeDir, token)
  return request !== null && request.reason !== UNRESPONSIVE_STOP_REASON
}

export function clearStopRequest(homeDir: string, token: string): void {
  removeFile(getMmsStopRequestPath(homeDir, token))
}

/**
 * Removes stop requests left over in the home: those naming a daemon other than `ownToken` (the daemon that
 * now holds the home) that are older than `STALE_STOP_REQUEST_MS`. A newer one may be for a daemon still
 * starting, which reads its stop before it takes the home.
 */
export function removeStaleStopRequests(homeDir: string, ownToken: string, now = Date.now()): void {
  const home = canonicalizeHome(homeDir)
  let names: string[]
  try {
    names = readdirSync(home)
  } catch {
    return
  }
  const stale = (path: string): boolean => {
    const stat = statSync(path, { throwIfNoEntry: false })
    return Boolean(stat) && now - stat!.mtimeMs >= STALE_STOP_REQUEST_MS && parseStopRequestFile(path)?.token !== ownToken
  }
  for (const name of names) {
    if (!/^mms\.stop\.request\.[0-9a-f]{16}\.json$/.test(name)) continue
    const path = join(home, name)
    try {
      if (stale(path)) removeClaimed(path, stale)
    } catch {
      /* unreadable: left as it is */
    }
  }
}

/**
 * Removes `path` only when the file it removes still passes `remove`. A writer may replace the file between a check
 * and an unlink, so the file is first moved aside (a rename moves exactly one file), checked there, and put back
 * unless it passes. A request written meanwhile in its place is kept; it is newer than the one moved aside.
 */
function removeClaimed(path: string, remove: (claimed: string) => boolean): void {
  const claimed = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.claim`
  try {
    renameSync(path, claimed)
  } catch {
    return
  }
  let passes = false
  try {
    passes = remove(claimed)
  } catch {
    /* unreadable: put back */
  }
  if (!passes) {
    try {
      // Fails when a newer request has taken its place, which then stays.
      linkSync(claimed, path)
    } catch (error) {
      // No hard links on this file system: an exclusive create puts it back, and fails too when a newer request is there.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        try {
          writeFileSync(path, readFileSync(claimed), { flag: 'wx', mode: 0o600 })
        } catch {
          /* a newer request is there, or the home is unwritable */
        }
      }
    }
  }
  removeFile(claimed)
}

function removeFile(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    /* already gone, or held open on Windows: a later clear or sweep removes it */
  }
}

export function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface PollOptions {
  timeoutMs?: number
  intervalMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/** The service of the home once it takes connections; null when none does by `timeoutMs`, or once `isAborted` says so. */
export async function pollUntilServiceReady(
  homeDir: string,
  opts: PollOptions & { isAborted?: () => boolean } = {}
): Promise<MmsOwnerRecord | null> {
  const now = opts.now ?? Date.now
  const deadline = now() + (opts.timeoutMs ?? SERVICE_START_TIMEOUT_MS)
  while (now() < deadline) {
    if (opts.isAborted?.()) return null
    const service = await readyService(homeDir)
    if (service) return service
    await (opts.sleep ?? sleepAsync)(opts.intervalMs ?? SERVICE_POLL_INTERVAL_MS)
  }
  return null
}

/** Waits until the service with `token` has let go of the home. `replaced`: another one holds it now. */
export async function pollUntilServiceStopped(
  homeDir: string,
  token: string,
  opts: PollOptions = {}
): Promise<{ kind: 'stopped' } | { kind: 'replaced'; record: MmsOwnerRecord } | { kind: 'timeout' }> {
  const now = opts.now ?? Date.now
  const deadline = now() + (opts.timeoutMs ?? SERVICE_STOP_TIMEOUT_MS)
  while (now() < deadline) {
    const service = runningService(homeDir)
    if (!service) return { kind: 'stopped' }
    if (service.token !== token) return { kind: 'replaced', record: service }
    await (opts.sleep ?? sleepAsync)(opts.intervalMs ?? SERVICE_POLL_INTERVAL_MS)
  }
  return { kind: 'timeout' }
}
