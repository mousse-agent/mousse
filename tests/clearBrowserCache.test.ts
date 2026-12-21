/**
 * "Clear browser cache" (Settings → Storage → Disk usage): every browser session Mousse keeps on disk loses its cache,
 * and keeps its sign-ins, cookies and site data.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { clearBrowserCache } from '../src/main/browser/clearBrowserCache'

let userData: string
beforeEach(() => { userData = mkdtempSync(join(tmpdir(), 'clear-browser-cache-')) })
afterEach(() => rmSync(userData, { recursive: true, force: true }))

it('clears only the cache of the profile\'s partitions, and nothing a sign-in or a site keeps', async () => {
  for (const name of ['browser-' + 'a'.repeat(64), 'mousse-browser', 'browser-' + 'b'.repeat(64)]) mkdirSync(join(userData, 'Partitions', name), { recursive: true })
  // Not a partition folder.
  writeFileSync(join(userData, 'Partitions', 'notes.txt'), 'x')
  const calls: string[] = []
  const result = await clearBrowserCache({
    userDataPath: userData,
    // Another profile's partition (b…) is on disk but not the profile's; one of the profile's is not on disk.
    partitions: ['persist:browser-' + 'a'.repeat(64), 'persist:mousse-browser', 'persist:browser-' + 'c'.repeat(64)],
    fromPartition: (partition) => ({
      clearCache: async () => { calls.push(`${partition} cache`) },
      clearCodeCaches: async () => { calls.push(`${partition} code`) },
      clearStorageData: async (options) => { calls.push(`${partition} storage ${JSON.stringify(options)}`) }
    })
  })
  expect(result).toEqual({ cleared: 2, failed: 0 })
  for (const partition of ['persist:browser-' + 'a'.repeat(64), 'persist:mousse-browser']) {
    expect(calls).toContain(`${partition} cache`)
    expect(calls).toContain(`${partition} code`)
    // Storage is cleared only for its caches: never cookies, local storage, IndexedDB or service workers.
    expect(calls).toContain(`${partition} storage {"storages":["cachestorage","shadercache"]}`)
  }
  expect(calls).toHaveLength(6)
})

it('goes on past a partition that fails, and does nothing without any', async () => {
  expect(await clearBrowserCache({ userDataPath: userData, partitions: ['persist:first'], fromPartition: () => { throw new Error('unreachable') } })).toEqual({ cleared: 0, failed: 0 })
  for (const name of ['first', 'second']) mkdirSync(join(userData, 'Partitions', name), { recursive: true })
  const result = await clearBrowserCache({
    userDataPath: userData,
    partitions: ['persist:first', 'persist:second'],
    fromPartition: (partition) => ({
      clearCache: async () => { if (partition === 'persist:first') throw new Error('busy') },
      clearCodeCaches: async () => undefined,
      clearStorageData: async () => undefined
    })
  })
  expect(result).toEqual({ cleared: 1, failed: 1 })
})
