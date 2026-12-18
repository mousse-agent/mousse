/**
 * Upgrading to Grok Build. Existing Cursor entries keep their ids and settings and read as Grok Build unless the person
 * named them. A saved Grok CLI entry after Grok Build replaced it: it reads as turned off and stays off, says where to go, runs
 * nothing, and keeps its record and its sign-in as they were stored (so an older build still runs it). A chat on it
 * is refused with the way forward, and nobody can add one.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { replacedGrokDriver } from '../../src/mms/harness/drivers/replacedGrok'
import { cursorDriver } from '../../src/mms/harness/drivers/cursor'
import { instanceStateDir } from '../../src/mms/harness/instances'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { testHarness } from '../../src/mms/run/testkit/harness'
import type { Harness } from '../../src/mms/harness/gateway'

const dirs: string[] = []
const harnesses: Harness[] = []
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.stop()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const profileHome = mkdtempSync(join(tmpdir(), 'mousse-replaced-grok-'))
  dirs.push(profileHome)
  const entry = { driver: 'grok', enabled: true, config: { displayName: 'Grok work', home: 'private' } }
  let stored: Record<string, unknown> = { 'grok:work': entry, cursor: { driver: 'cursor', enabled: true } }
  const writes: unknown[] = []
  const instances = new ProviderInstanceService({
    store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { writes.push(next.instances); stored = next.instances } }
  })
  // What the Grok CLI kept for this entry: its home's sign-in and Mousse's vault entry.
  const state = instanceStateDir(profileHome, 'grok:work')
  mkdirSync(join(state, 'home'), { recursive: true })
  const signIn = join(state, 'home', 'auth.json')
  const vault = join(state, 'secrets.json')
  writeFileSync(signIn, '{"token":"grok-account"}')
  writeFileSync(vault, '{"xai_api_key":"sealed"}')
  const harness = testHarness({ drivers: [replacedGrokDriver(), cursorDriver()], instances, profileHome })
  harnesses.push(harness)
  return { harness, entry, stored: () => stored, writes, signIn, vault }
}

describe('a saved Grok CLI entry', () => {
  it('cannot be turned on, and stays stored as it was, its sign-in included', async () => {
    const { harness, entry, stored, writes, signIn, vault } = setup()
    await expect(harness.instances.setEnabled('grok:work', true)).rejects.toThrow(/no longer runs in Mousse.*Grok Build/)
    await harness.instances.recheck('grok:work').catch(() => undefined)
    expect(stored()['grok:work']).toEqual(entry)
    expect(writes.some((next) => JSON.stringify((next as Record<string, unknown>)['grok:work']) !== JSON.stringify(entry))).toBe(false)
    expect(readFileSync(signIn, 'utf8')).toBe('{"token":"grok-account"}')
    expect(readFileSync(vault, 'utf8')).toBe('{"xai_api_key":"sealed"}')
  })

  it('a rename keeps its stored switch as it was, and a model refresh fetches and stamps nothing', async () => {
    const { harness, stored } = setup()
    await harness.instances.configure('grok:work', { displayName: 'Old Grok' })
    expect(stored()['grok:work']).toMatchObject({ driver: 'grok', enabled: true, config: { displayName: 'Old Grok' } })
    const refreshed = await harness.instances.refreshModels('grok:work')
    expect(refreshed.enabled.effective).toBe(false)
    expect(refreshed.models.refreshedAt).toBeUndefined()
    expect(refreshed.models.entries).toEqual([])
  })

  it('lists no models, and stays off for an older build once turned off on purpose', async () => {
    const { harness, stored } = setup()
    expect(harness.catalog.models('grok:work')).toEqual([])
    await harness.instances.setEnabled('grok:work', false)
    expect(stored()['grok:work']).toMatchObject({ driver: 'grok', enabled: false })
  })
})
