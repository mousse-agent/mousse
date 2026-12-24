/**
 * PR 5a-1: a model API is an entry like any other. It is added under a fixed id (`pi:<provider>`),
 * takes its key through `setSecret` or the environment's credentials, and once removed it stays
 * removed in that profile, even where a key for it is found again, until it is added again.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { piDriver } from '../../src/mms/harness/drivers/pi'
import type { HarnessGatewayEvent } from '../../src/mms/harness/gateway'
import { ProviderInstanceService, type StoredProviderInstances } from '../../src/mms/harness/instanceMap'
import { testHarness } from '../../src/mms/run/testkit/harness'
import { PiInstallationCredentials } from './fixtures/piInstallationCredentials'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
})

const device = { kind: 'device' } as const

/** One profile: its own instance map over its own credentials. */
function profile(credentials: PiInstallationCredentials) {
  const home = mkdtempSync(join(tmpdir(), 'mousse-pi-add-'))
  let state: StoredProviderInstances = { instances: {}, seedVersion: 1 }
  let writes = 0
  const instances = new ProviderInstanceService({
    store: { read: () => ({ ...state }), write: (next) => { state = { ...next }; writes += 1 } },
    providerAuth: credentials
  })
  const harness = testHarness({
    profileHome: home,
    instances,
    drivers: [piDriver({ credentials: () => credentials as never })]
  })
  const events: HarnessGatewayEvent[] = []
  harness.instances.subscribe((event) => events.push(event))
  cleanups.push(() => harness.stop(), () => rmSync(home, { recursive: true, force: true }))
  return { instances, harness, events, state: () => state, writes: () => writes }
}

const codeOf = async (run: () => Promise<unknown> | unknown): Promise<string | undefined> => {
  try {
    await run()
  } catch (error) {
    return (error as { code?: string }).code
  }
  return undefined
}

describe('adding a model API', () => {
  it('setSecret saves the key, checks the entry again and keeps the value out of every event', async () => {
    const credentials = new PiInstallationCredentials()
    const a = profile(credentials)
    await a.harness.instances.add({ driver: 'pi', config: { provider: 'openrouter' } })
    const snapshot = await a.harness.instances.setSecret('pi:openrouter', '  fixture-secret-value  ')
    expect(credentials.setApiKey).toHaveBeenCalledWith('openrouter', '  fixture-secret-value  ')
    expect(credentials.keys.get('openrouter')).toBe('fixture-secret-value')
    expect(snapshot.auth.state).toBe('signed_in')
    expect(a.harness.listedLlmProviders(device).map((option) => option.instanceId)).toEqual(['pi:openrouter'])
    expect(JSON.stringify(a.events)).not.toContain('fixture-secret-value')
    expect(await codeOf(() => a.harness.instances.setSecret('pi:not-added', 'x'))).toBe('instance_unknown')
  })
})

describe('a removed model API stays removed in its profile', () => {
  it('add → setSecret → remove → absent even where a saved key turns up → add again', async () => {
    const credentials = new PiInstallationCredentials()
    const a = profile(credentials)
    const other = new PiInstallationCredentials()
    const b = profile(other)
    await b.harness.instances.add({ driver: 'pi', config: { provider: 'openrouter' } })
    await b.harness.instances.setSecret('pi:openrouter', 'fixture-key-b')
    await a.harness.instances.add({ driver: 'pi', config: { provider: 'openrouter' } })
    await a.harness.instances.setSecret('pi:openrouter', 'fixture-key-a')
    const resolved = a.harness.resolveStored({ instanceId: 'pi:openrouter', model: 'openrouter-model' }, { purpose: 'turn' })

    await a.harness.instances.remove('pi:openrouter')
    // Remove deletes this profile's saved key and nothing of another's.
    expect(credentials.logout).toHaveBeenCalledWith('openrouter')
    expect(a.state().removed).toEqual(['pi:openrouter'])

    expect(Object.keys(b.instances.list())).toEqual(['pi:openrouter'])
    expect(other.keys.get('openrouter')).toBe('fixture-key-b')

    // A saved key without an Add (a removed provider's key given back by the update) brings nothing back.
    credentials.keys.set('openrouter', 'fixture-found-key')
    expect(Object.keys(a.instances.list())).toEqual([])
    expect(a.instances.get('pi:openrouter')).toBeUndefined()
    expect((await a.harness.instances.snapshots(device)).map((snapshot) => snapshot.instanceId)).toEqual([])
    expect((await a.harness.llmProviders(device)).map((option) => option.instanceId)).toEqual([])
    expect(a.harness.catalog.addOptions().find((option) => option.id === 'openrouter')).toMatchObject({ added: false, hasSavedKey: true })
    // A selection pinned to the removed entry runs nowhere: it resolves as an unknown instance (the
    // run engine's code), and a binding made before the removal is refused before any start.
    expect(await codeOf(() => a.harness.resolveStored({ instanceId: 'pi:openrouter', model: 'openrouter-model' }, { purpose: 'turn' }))).toBe('provider_instance_unknown')
    expect(await codeOf(() => a.harness.bind(resolved, { mode: 'default' }))).toBe('instance_unknown')
    expect(await codeOf(() => a.harness.instances.setEnabled('pi:openrouter', device, true))).toBe('instance_unknown')

    // Add brings it back in one step, with the key that is saved.
    const added = await a.harness.instances.addInstance({ driver: 'pi', config: { provider: 'openrouter' } })
    expect(added.existed).toBe(false)
    expect(a.state().removed).toEqual([])
    expect(Object.keys(a.instances.list())).toEqual(['pi:openrouter'])
    expect((await a.harness.llmProviders(device)).map((option) => option.instanceId)).toEqual(['pi:openrouter'])
  })
})

describe('review round 1', () => {
  it('a failed tombstone write leaves the provider and its key as they were', async () => {
    const credentials = new PiInstallationCredentials()
    credentials.keys.set('openrouter', 'fixture-key')
    let state: StoredProviderInstances = { instances: { 'pi:openrouter': { driver: 'pi', enabled: true } }, seedVersion: 1 }
    let failWrites = false
    const instances = new ProviderInstanceService({
      store: {
        read: () => ({ ...state }),
        write: (next) => {
          if (failWrites) throw new Error('fixture: mousse.conf is locked')
          state = { ...next }
        }
      },
      providerAuth: credentials
    })
    const harness = testHarness({ instances, drivers: [piDriver({ credentials: () => credentials as never })] })
    cleanups.push(() => harness.stop())
    expect(Object.keys(instances.list())).toEqual(['pi:openrouter'])
    failWrites = true
    await expect(harness.instances.remove('pi:openrouter')).rejects.toThrow(/could not save/)
    expect(credentials.logout).not.toHaveBeenCalled()
    expect(credentials.keys.get('openrouter')).toBe('fixture-key')
    expect(instances.isRemoved('pi:openrouter')).toBe(false)
    // Removing it again once the file can be written finishes the removal.
    failWrites = false
    await harness.instances.remove('pi:openrouter')
    expect(credentials.has('openrouter')).toBe(false)
    expect(state.removed).toEqual(['pi:openrouter'])
  })
})
