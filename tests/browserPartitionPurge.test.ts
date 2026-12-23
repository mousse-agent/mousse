/**
 * The queue of native browser partition folders to remove at the next start: erases that run together each keep their
 * entry, and a partition opened again drops its own entry, so the next start never takes what it holds now.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { browserPartitionDirectory, drainBrowserPartitionPurges, eraseBrowserPartition, keepBrowserPartition } from '../src/main/browser/partitionPurge'

const partition = (n: number) => `persist:browser-${String(n).padStart(64, '0')}`

describe('the browser partition purge queue', () => {
  let userData: string
  beforeEach(() => { userData = mkdtempSync(join(tmpdir(), 'partition-purge-')) })
  afterEach(() => rmSync(userData, { recursive: true, force: true }))

  let cleared: string[] = []
  const deps = () => ({ userDataPath: userData, fromPartition: (name: string) => ({
    clearStorageData: async () => { cleared.push(`storage ${name}`) },
    clearCache: async () => { cleared.push(`cache ${name}`) },
    clearAuthCache: async () => { cleared.push(`auth ${name}`) },
    closeAllConnections: async () => { cleared.push(`connections ${name}`) }
  }) })
  const make = (name: string) => mkdirSync(browserPartitionDirectory(userData, name)!, { recursive: true })
  const queued = () => JSON.parse(readFileSync(join(userData, 'browser-partition-purges.json'), 'utf8')) as string[]

  it('closes open connections, then clears storage, cache and HTTP sign-ins, so nothing signed in still works', async () => {
    cleared = []
    const name = partition(9)
    make(name)
    expect(await eraseBrowserPartition(deps(), name)).toBe(true)
    // Connections close first, so no response still on its way sets a cookie again after the clear.
    expect(cleared).toEqual([`connections ${name}`, `storage ${name}`, `cache ${name}`, `auth ${name}`])
  })

  it('keeps every entry when erases run at once', async () => {
    const names = [1, 2, 3, 4, 5].map(partition)
    for (const name of names) make(name)
    await Promise.all(names.map((name) => eraseBrowserPartition(deps(), name)))
    expect(queued().sort()).toEqual([...names].sort())
  })

  it('drops the entry of a partition opened again, and only that one is kept at the next start', async () => {
    const [reused, gone] = [partition(1), partition(2)]
    make(reused)
    make(gone)
    await Promise.all([eraseBrowserPartition(deps(), reused), eraseBrowserPartition(deps(), gone)])
    expect(await keepBrowserPartition(userData, reused)).toBe(true)
    expect(queued()).toEqual([gone])
    expect(await drainBrowserPartitionPurges(userData)).toEqual([gone])
    expect(existsSync(browserPartitionDirectory(userData, reused)!)).toBe(true)
    expect(existsSync(browserPartitionDirectory(userData, gone)!)).toBe(false)
  })
})
