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
import { describeStatus } from '../../src/shared/harness/status'

const DEVICE = { kind: 'device' } as const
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
  it('reads as turned off, says Grok Build replaced it, and offers nothing to turn on, sign in to or pick', async () => {
    const { harness } = setup()
    const grok = (await harness.instances.snapshots(DEVICE)).find((snapshot) => snapshot.instanceId === 'grok:work')!
    expect(grok.enabled.effective).toBe(false)
    expect(grok.runs).toMatchObject({ state: 'no', failure: 'replaced' })
    expect(grok.models.entries).toEqual([])
    expect(grok.models.canAddCustom).toBe(false)
    expect(grok.nextStep).toBeUndefined()
    const status = describeStatus(grok)
    expect(status.nextStep).toBeNull()
    expect(status.detail).toContain('Grok Build')
    // Its name is the one the person gave it; a default "Grok" would read "Grok CLI".
    expect(grok.displayName).toBe('Grok work')
    // Grok Build itself is listed and on.
    const build = (await harness.instances.snapshots(DEVICE)).find((snapshot) => snapshot.instanceId === 'cursor')!
    expect(build.displayName).toMatch(/^Grok Build/)
    expect(build.enabled.effective).toBe(true)
  })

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

  it('refuses a chat on it with the way forward, before it reads as merely turned off', () => {
    const { harness } = setup()
    let error: unknown
    try {
      harness.resolveStored({ instanceId: 'grok:work', llmProvider: '', model: 'grok-code-fast' }, { purpose: 'turn' })
    } catch (caught) {
      error = caught
    }
    expect(error).toMatchObject({ code: 'provider_retired' })
    expect(String((error as Error).message)).toMatch(/Grok work no longer runs in Mousse: Grok Build replaced it\. Choose Grok Build or another model/)
    // Reading or stopping work already there is still allowed.
    expect(harness.resolveStored({ instanceId: 'grok:work', llmProvider: '', model: 'grok-code-fast' }, { purpose: 'turn', allowDisabled: true }).driver).toBe('grok')
  })

  it('cannot be added again', async () => {
    const { harness } = setup()
    await expect(harness.instances.add({ driver: 'grok', config: {} })).rejects.toThrow(/Add Grok Build instead/)
  })
})

describe('an existing Cursor entry', () => {
  it('keeps its id and settings, and its default name reads as Grok Build; a name the person typed stays', async () => {
    const profileHome = mkdtempSync(join(tmpdir(), 'mousse-grok-build-'))
    dirs.push(profileHome)
    const stored = {
      cursor: { driver: 'cursor', enabled: true, config: { displayName: 'Cursor', home: 'default' } },
      'cursor:two': { driver: 'cursor', enabled: true, config: { displayName: 'Cursor 2', home: 'default' } },
      'cursor:mine': { driver: 'cursor', enabled: false, config: { displayName: 'Cursor at work', home: 'default' } },
      // A Grok CLI entry under its old default name never reads like Grok Build beside it.
      'grok:old': { driver: 'grok', enabled: true, config: { displayName: 'Grok 2', home: 'private' } }
    }
    const instances = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: () => { throw new Error('nothing is rewritten') } } })
    const harness = testHarness({ drivers: [cursorDriver(), replacedGrokDriver()], instances, profileHome })
    harnesses.push(harness)
    const shown = (await harness.instances.snapshots(DEVICE)).map((snapshot) => [snapshot.instanceId, snapshot.driver, snapshot.displayName, snapshot.enabled.device])
    expect(shown).toEqual([
      ['cursor', 'cursor', 'Grok Build', true],
      ['cursor:two', 'cursor', 'Grok Build 2', true],
      ['cursor:mine', 'cursor', 'Cursor at work', false],
      ['grok:old', 'grok', 'Grok CLI 2', false]
    ])
  })
})
