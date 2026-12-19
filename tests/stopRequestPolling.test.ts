import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const race = vi.hoisted(() => ({
  beforeRename: null as null | (() => void),
  noLinks: false,
  onLink: null as null | (() => void)
}))
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    renameSync: ((from: string, to: string) => {
      const hook = race.beforeRename
      race.beforeRename = null
      hook?.()
      actual.renameSync(from, to)
    }) as typeof actual.renameSync,
    linkSync: ((existing: string, path: string) => {
      if (!race.noLinks) return actual.linkSync(existing, path)
      race.onLink?.()
      throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' })
    }) as typeof actual.linkSync
  }
})

import {
  getMmsStopRequestPath,
  readStopRequest,
  removeStaleStopRequests,
  STALE_STOP_REQUEST_MS,
  writeStopRequest
} from '../src/cli/mmsRuntime'

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mousse-stop-poll-'))
  race.beforeRename = null
  race.noLinks = false
  race.onLink = null
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const age = (path: string, ms: number) => {
  const at = new Date(Date.now() - ms)
  utimesSync(path, at, at)
}

describe('removing stop requests nobody will read', () => {
  it.each([
    { token: 'token-gone', ageMs: STALE_STOP_REQUEST_MS + 1_000, removed: true },
    { token: 'token-starting', ageMs: 1_000, removed: false },
    { token: 'token-own', ageMs: STALE_STOP_REQUEST_MS + 1_000, removed: false }
  ])('sweeps only an old stop request for a different daemon ($token)', ({ token, ageMs, removed }) => {
    writeStopRequest(home, token)
    const path = getMmsStopRequestPath(home, token)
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

  it.each(['hard links', 'exclusive creates', 'newer request'] as const)('preserves a fresh stop request with %s', (restore) => {
    const token = 'token-gone'
    const path = getMmsStopRequestPath(home, token)
    writeStopRequest(home, token)
    age(path, STALE_STOP_REQUEST_MS + 1_000)

    const staged = join(home, 'staged.tmp')
    writeFileSync(staged, JSON.stringify({ token, requestedAt: 'fresh' }))
    race.beforeRename = () => renameSync(staged, path)
    race.noLinks = restore !== 'hard links'
    if (restore === 'newer request') {
      race.onLink = () => writeFileSync(path, JSON.stringify({ token, requestedAt: 'newer' }))
    }

    removeStaleStopRequests(home, 'token-own')

    expect(readStopRequest(home, token)?.requestedAt).toBe(restore === 'newer request' ? 'newer' : 'fresh')
  })
})
