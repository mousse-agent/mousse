/**
 * PR 5a-1 review round 1: a removed agent is used for nothing, and removing an entry and adding it
 * back keeps the new entry's state folder.
 * - A removed built-in Claude Code or Codex counts as signed out to its own service: no sign-in
 *   check, no usage query, no listing (`providers.getUsage`, the model pickers' listing).
 * - A removal still waiting for a check to end does not delete the folder of the entry added back
 *   under the same fixed id (an agent's own setup, a model API).
 * No CLI runs: the vendor services find a fake file and their checks and queries are fakes.
 */
import { existsSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthReading } from '../../src/mms/harness/driver'
import { piDriver } from '../../src/mms/harness/drivers/pi'
import { instanceStateDir } from '../../src/mms/harness/instances'
import { ProviderInstanceService, type StoredProviderInstances } from '../../src/mms/harness/instanceMap'
import { PiStubAdapter } from '../support/piStub'
import type { ProviderAdapter } from '../../src/mms/harness/adapter'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import { PiInstallationCredentials } from './fixtures/piInstallationCredentials'
import { removeHome, tempHome, type StartedProfile } from './vendorProfile'

const homes: string[] = []
const running: StartedProfile[] = []
const cleanups: Array<() => unknown> = []

beforeEach(() => {
  // No CLI on PATH or in a home: nothing the user installed is ever found or started.
  const empty = tempHome('mousse-empty-home-')
  homes.push(empty)
  vi.stubEnv('PATH', '')
  vi.stubEnv('Path', '')
  vi.stubEnv('HOME', empty)
  vi.stubEnv('USERPROFILE', empty)
})

afterEach(async () => {
  for (const profile of running.splice(0)) profile.stop()
  for (const clean of cleanups.splice(0).reverse()) await clean()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const home of homes.splice(0)) removeHome(home)
})

function home(): string {
  const dir = tempHome()
  homes.push(dir)
  return dir
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

describe('removing an entry and adding it back keeps the new entry\'s state folder', () => {
  const pi = new PiStubAdapter()
  const claude: ProviderAdapter = { driver: 'claude', capabilities: pi.capabilities, configured: () => true, startTurn: async () => { throw new Error('unused') }, interrupt: async () => 'not_active' }

  it('an agent\'s own-setup id, re-added while the removal waits for a check', async () => {
    const dir = home()
    const auth = vi.fn(async (): Promise<AuthReading> => ({ state: 'signed_in' }))
    let state: StoredProviderInstances = { instances: { claude: { driver: 'claude', enabled: true } }, seedVersion: 1 }
    const instances = new ProviderInstanceService({ store: { read: () => ({ ...state }), write: (next) => { state = { ...next } } } })
    const harness = testHarness({ profileHome: dir, instances, drivers: [adapterDriver(claude, { runtime: { auth } })] })
    cleanups.push(() => harness.stop())
    await harness.instances.snapshots({ kind: 'device' })

    // A check is running when the entry is removed: the removal waits for it to delete the folder.
    const slow = deferred<AuthReading>()
    auth.mockImplementationOnce(() => slow.promise)
    const recheck = harness.instances.recheck('claude').catch(() => undefined)
    await vi.waitFor(() => expect(auth).toHaveBeenCalledTimes(2))
    const removal = harness.instances.remove('claude')
    await vi.waitFor(() => expect(instances.isRemoved('claude')).toBe(true))

    // Added back under the same id before the check ends.
    expect((await harness.instances.add({ driver: 'claude' })).instanceId).toBe('claude')
    slow.resolve({ state: 'signed_in' })
    await removal
    await recheck
    expect(existsSync(instanceStateDir(dir, 'claude'))).toBe(true)
  })

  it('a model API\'s fixed id, re-added while the removal waits for a check', async () => {
    const dir = home()
    const credentials = new PiInstallationCredentials()
    let state: StoredProviderInstances = { instances: {}, seedVersion: 1 }
    const instances = new ProviderInstanceService({ store: { read: () => ({ ...state }), write: (next) => { state = { ...next } } }, providerAuth: credentials })
    const harness = testHarness({ profileHome: dir, instances, drivers: [piDriver({ credentials: () => credentials as never })] })
    cleanups.push(() => harness.stop())
    await harness.instances.add({ driver: 'pi', config: { provider: 'openrouter' } })
    await harness.instances.snapshots({ kind: 'device' })

    // The key's deletion is slow, so the removal is still running when the entry is added back:
    // the add waits for it, and the folder is the new entry's.
    const slow = deferred<void>()
    credentials.logout.mockImplementationOnce(async (providerId: string) => {
      await slow.promise
      credentials.keys.delete(providerId)
    })
    const removal = harness.instances.remove('pi:openrouter')
    await vi.waitFor(() => expect(instances.isRemoved('pi:openrouter')).toBe(true))
    const added = harness.instances.add({ driver: 'pi', config: { provider: 'openrouter' } })
    slow.resolve()
    await removal
    await added
    expect(existsSync(instanceStateDir(dir, 'pi:openrouter'))).toBe(true)
  })
})

describe('a key saved for an entry added back while its removal deletes the old key', () => {
  function piProfile() {
    const dir = home()
    const credentials = new PiInstallationCredentials()
    credentials.keys.set('openrouter', 'fixture-old-key')
    let state: StoredProviderInstances = { instances: { 'pi:openrouter': { driver: 'pi', enabled: true } }, seedVersion: 1 }
    const instances = new ProviderInstanceService({ store: { read: () => ({ ...state }), write: (next) => { state = { ...next } } }, providerAuth: credentials })
    const harness = testHarness({ profileHome: dir, instances, drivers: [piDriver({ credentials: () => credentials as never })] })
    cleanups.push(() => harness.stop())
    // The old key's deletion is slow: whatever is saved meanwhile must survive it.
    const slow = deferred<void>()
    credentials.logout.mockImplementationOnce(async (providerId: string) => {
      await slow.promise
      credentials.keys.delete(providerId)
    })
    return { dir, credentials, instances, harness, slow }
  }

  it('Add waits for the removal, so setSecret on the entry added back keeps its key', async () => {
    const { credentials, instances, harness, slow } = piProfile()
    expect(Object.keys(instances.list())).toEqual(['pi:openrouter'])
    const removal = harness.instances.remove('pi:openrouter')
    await vi.waitFor(() => expect(credentials.logout).toHaveBeenCalled())
    let addSettled = false
    const added = harness.instances.add({ driver: 'pi', config: { provider: 'openrouter' } }).then((snapshot) => {
      addSettled = true
      return snapshot
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(addSettled).toBe(false)
    slow.resolve()
    await removal
    await added
    await harness.instances.setSecret('pi:openrouter', 'fixture-new-key')
    expect(credentials.keys.get('openrouter')).toBe('fixture-new-key')
    expect(Object.keys(instances.list())).toEqual(['pi:openrouter'])
  })
})
