/**
 * A service polls for its stop ten times a second. A stop request left in the home for a daemon that is gone
 * must not cost a read and parse on every poll, and must not stay in the home for good. Removing it never
 * removes a newer request another process wrote in its place.
 */
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const reads = vi.hoisted(() => ({ paths: [] as string[] }))
/** Runs once, just before the next rename or unlink: another process writing at that moment. */
const race = vi.hoisted(() => ({
  beforeTouch: null as null | ((path: string) => void),
  /** A file system without hard links; `onLink` runs as the link fails. */
  noLinks: false,
  onLink: null as null | (() => void)
}))
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  const touching = (path: unknown) => {
    const hook = race.beforeTouch
    race.beforeTouch = null
    hook?.(String(path))
  }
  return {
    ...actual,
    renameSync: ((from: string, to: string) => {
      touching(from)
      actual.renameSync(from, to)
    }) as typeof actual.renameSync,
    linkSync: ((existing: string, path: string) => {
      if (!race.noLinks) return actual.linkSync(existing, path)
      race.onLink?.()
      throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' })
    }) as typeof actual.linkSync,
    unlinkSync: ((path: string) => {
      touching(path)
      actual.unlinkSync(path)
    }) as typeof actual.unlinkSync,
    readFileSync: ((path: Parameters<typeof actual.readFileSync>[0], ...rest: unknown[]) => {
      reads.paths.push(String(path))
      return (actual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest)
    }) as typeof actual.readFileSync
  }
})

import {
  clearStopRequest,
  getLegacyStopRequestPath,
  getMmsStopRequestPath,
  readStopRequest,
  removeStaleStopRequests,
  STALE_STOP_REQUEST_MS,
  writeStopRequest
} from '../src/cli/mmsRuntime'

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mousse-stop-poll-'))
  reads.paths.length = 0
  race.beforeTouch = null
  race.noLinks = false
  race.onLink = null
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const sharedReads = () => reads.paths.filter((path) => path === getLegacyStopRequestPath(home)).length
const age = (path: string, ms: number) => {
  const at = new Date(Date.now() - ms)
  utimesSync(path, at, at)
}

describe('polling for a stop with a shared stop file left for another daemon', () => {
  it('reads the leftover once, not on every poll, and still sees a new stop written there', () => {
    writeStopRequest(home, 'token-gone', { shared: true })
    for (let tick = 0; tick < 50; tick += 1) expect(readStopRequest(home, 'token-live')).toBeNull()
    expect(sharedReads()).toBe(1)

    // An earlier version's client stops this daemon through the shared file only, replacing it as every write does.
    const staged = join(home, 'staged.tmp')
    writeFileSync(staged, JSON.stringify({ token: 'token-live', requestedAt: new Date().toISOString() }))
    renameSync(staged, getLegacyStopRequestPath(home))
    expect(readStopRequest(home, 'token-live')?.token).toBe('token-live')
  })

  it('a current client stop for this daemon is seen at once through its own file', () => {
    writeStopRequest(home, 'token-gone', { shared: true })
    expect(readStopRequest(home, 'token-live')).toBeNull()
    writeStopRequest(home, 'token-live', { shared: true })
    expect(readStopRequest(home, 'token-live')?.token).toBe('token-live')
  })
})

describe('removing stop requests nobody will read', () => {
  // Rows: whose stop, which file, how old; whether the daemon that now holds the home removes it at start.
  const rows: Array<{ name: string; token: string; shared: boolean; ageMs: number; removed: boolean }> = [
    { name: 'another daemon, own file, old', token: 'token-gone', shared: false, ageMs: STALE_STOP_REQUEST_MS + 1_000, removed: true },
    { name: 'another daemon, shared file, old', token: 'token-gone', shared: true, ageMs: STALE_STOP_REQUEST_MS + 1_000, removed: true },
    { name: 'another daemon, own file, new (may still be starting)', token: 'token-starting', shared: false, ageMs: 1_000, removed: false },
    { name: 'another daemon, shared file, new', token: 'token-starting', shared: true, ageMs: 1_000, removed: false },
    { name: 'this daemon, own file, old', token: 'token-own', shared: false, ageMs: STALE_STOP_REQUEST_MS + 1_000, removed: false },
    { name: 'this daemon, shared file, old', token: 'token-own', shared: true, ageMs: STALE_STOP_REQUEST_MS + 1_000, removed: false }
  ]
  it.each(rows)('$name', ({ token, shared, ageMs, removed }) => {
    const path = shared ? getLegacyStopRequestPath(home) : getMmsStopRequestPath(home, token)
    writeFileSync(path, JSON.stringify({ token, requestedAt: new Date().toISOString() }))
    age(path, ageMs)
    removeStaleStopRequests(home, 'token-own')
    expect(existsSync(path)).toBe(!removed)
  })

  it('leaves other files in the home alone', () => {
    const other = join(home, 'mms.runtime.json')
    writeFileSync(other, '{}')
    age(other, STALE_STOP_REQUEST_MS + 1_000)
    removeStaleStopRequests(home, 'token-own')
    expect(readdirSync(home)).toEqual(['mms.runtime.json'])
  })
})

describe('a request written in place of the one being removed', () => {
  /** Replaces the shared file the way every writer does, just before the cleanup moves or removes it. */
  const replaceSharedFirst = (token: string) => {
    race.beforeTouch = function replace(path) {
      // Another file first: wait for the shared one.
      if (path !== getLegacyStopRequestPath(home)) return void (race.beforeTouch = replace)
      const staged = join(home, 'staged.tmp')
      writeFileSync(staged, JSON.stringify({ token, requestedAt: new Date().toISOString() }))
      renameSync(staged, getLegacyStopRequestPath(home))
    }
  }

  it("is kept when a stopped daemon's stop is cleared", () => {
    writeStopRequest(home, 'token-stopped', { shared: true })
    replaceSharedFirst('token-next')
    clearStopRequest(home, 'token-stopped')
    expect(readStopRequest(home, 'token-next')?.token).toBe('token-next')
    expect(readdirSync(home)).toEqual(['mms.stop.request.json'])
  })

  it('is kept when old requests are removed', () => {
    writeStopRequest(home, 'token-gone', { shared: true })
    age(getLegacyStopRequestPath(home), STALE_STOP_REQUEST_MS + 1_000)
    rmSync(getMmsStopRequestPath(home, 'token-gone'))
    replaceSharedFirst('token-next')
    removeStaleStopRequests(home, 'token-own')
    expect(readStopRequest(home, 'token-next')?.token).toBe('token-next')
    expect(readdirSync(home)).toEqual(['mms.stop.request.json'])
  })

  it('is put back on a file system without hard links, and a newer one written meanwhile is not overwritten', () => {
    writeStopRequest(home, 'token-stopped', { shared: true })
    replaceSharedFirst('token-next')
    race.noLinks = true
    clearStopRequest(home, 'token-stopped')
    expect(readStopRequest(home, 'token-next')?.token).toBe('token-next')
    expect(readdirSync(home)).toEqual(['mms.stop.request.json'])

    writeStopRequest(home, 'token-stopped', { shared: true })
    replaceSharedFirst('token-next')
    race.onLink = () => writeFileSync(getLegacyStopRequestPath(home), JSON.stringify({ token: 'token-newest' }))
    clearStopRequest(home, 'token-stopped')
    expect(readStopRequest(home, 'token-newest')?.token).toBe('token-newest')
    expect(readdirSync(home)).toEqual(['mms.stop.request.json'])
  })
})
