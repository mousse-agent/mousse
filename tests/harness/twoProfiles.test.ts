import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MmsProfileServices } from '../../src/mms/MmsProfileServices'
import { resolveBoundServices } from '../../src/mms/profiles/admission'
import { PROFILES_V1_CAPABILITY } from '../../src/shared/profiles/types'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import { PROTOCOL_METHODS } from '../../src/mms/protocol/types'
import { piDriver } from '../../src/mms/harness/drivers/pi'
import { ProviderInstanceService, type StoredProviderInstances } from '../../src/mms/harness/instanceMap'
import { PiStubAdapter } from '../support/piStub'
import type { ProviderAdapter } from '../../src/mms/harness/adapter'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import { PiInstallationCredentials } from './fixtures/piInstallationCredentials'

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

const pi = new PiStubAdapter()
const claude: ProviderAdapter = { driver: 'claude', capabilities: pi.capabilities, startTurn: async () => { throw new Error('unused') }, interrupt: async () => 'not_active' }

/** A profile with its own home, instance map and gateway. */
function profile(): { services: MmsProfileServices; stored: () => Record<string, unknown> } {
  const home = mkdtempSync(join(tmpdir(), 'mousse-profile-'))
  homes.push(home)
  let stored: unknown
  let seedVersion: number | undefined
  const instances = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion }), write: (next) => { stored = next.instances; seedVersion = next.seedVersion } } })
  // Claude Code takes further entries (an API-key one among them), as the real driver does.
  const harness = testHarness({ adapters: [pi], drivers: [{ ...adapterDriver(claude), multiInstance: true, privateHome: true }], instances, profileHome: home })
  return { services: { harness, providerInstances: instances } as unknown as MmsProfileServices, stored: () => (stored ?? {}) as Record<string, unknown> }
}

const HARNESS_METHODS = PROTOCOL_METHODS.filter((method) => method === 'providers.snapshots' || method.startsWith('providers.instances.') || method === 'providers.getUsage' || method === 'providers.getSubscriptionUsage')

describe('provider methods on two profiles', () => {
  it('admission binds every provider method to the connection\'s profile', async () => {
    const work = profile()
    const host = { activeProfileCount: () => 2, manager: { get: () => ({ id: 'work', status: 'active' }) }, getProfileServices: vi.fn(async () => work.services) }
    const installation = { getInstallationHost: () => host } as unknown as MmsProfileServices
    for (const method of HARNESS_METHODS) {
      const bound = await resolveBoundServices({ installation, method, binding: { profileId: 'work', epoch: 1 }, capabilities: new Set([PROFILES_V1_CAPABILITY]) })
      expect(bound.services, method).toBe(work.services)
    }
    await expect(resolveBoundServices({ installation, method: 'providers.instances.setEnabled', capabilities: new Set([PROFILES_V1_CAPABILITY]) }))
      .rejects.toMatchObject({ code: 'profile_binding_required' })
  })

  it('snapshots and mutations reach only the bound profile', async () => {
    const personal = profile()
    const work = profile()
    const context = (services: MmsProfileServices) => ({ mms: services, globalSequence: () => 0 }) as unknown as HandlerContext

    await dispatchMethod(context(work.services), 'providers.instances.setEnabled', { instanceId: 'claude', scope: { kind: 'device' }, enabled: false })
    await dispatchMethod(context(work.services), 'providers.instances.setModelPrefs', { instanceId: 'claude', patch: { hidden: ['opus'] } })

    expect(work.stored().claude).toMatchObject({ enabled: false })
    // Mutating work did not write into the untouched personal profile.
    expect(personal.stored()).toEqual({})
    const workSnapshots = await dispatchMethod(context(work.services), 'providers.snapshots', { scope: { kind: 'device' } }) as { snapshots: Array<{ instanceId: string; enabled: { device: boolean } }> }
    const personalSnapshots = await dispatchMethod(context(personal.services), 'providers.snapshots', { scope: { kind: 'device' } }) as { snapshots: Array<{ instanceId: string; enabled: { device: boolean } }> }
    expect(workSnapshots.snapshots.find((entry) => entry.instanceId === 'claude')?.enabled.device).toBe(false)
    expect(personalSnapshots.snapshots.find((entry) => entry.instanceId === 'claude')?.enabled.device).toBe(true)
    expect(work.services.harness!.catalog.models('claude', { kind: 'device' })).toEqual([])
    expect(() => work.services.harness!.resolve({ instanceId: 'claude', model: 'opus' }, { kind: 'device' }, 'composer')).toThrow()
    expect(personal.services.harness!.resolve({ instanceId: 'claude', model: 'opus' }, { kind: 'device' }, 'composer').driver).toBe('claude')
  })

  it('model APIs: add, setSecret, addOptions and remove-stays-removed act on the bound profile only', async () => {
    const piProfile = () => {
      const credentials = new PiInstallationCredentials()
      const home = mkdtempSync(join(tmpdir(), 'mousse-profile-pi-'))
      homes.push(home)
      let state: StoredProviderInstances = { instances: {}, seedVersion: 1 }
      const instances = new ProviderInstanceService({ store: { read: () => ({ ...state }), write: (next) => { state = { ...next } } }, providerAuth: credentials })
      const harness = testHarness({ drivers: [piDriver({ credentials: () => credentials as never })], instances, profileHome: home })
      return { services: { harness, providerInstances: instances } as unknown as MmsProfileServices, state: () => state, credentials }
    }
    const personal = piProfile()
    const work = piProfile()
    const context = (services: MmsProfileServices) => ({ mms: services, globalSequence: () => 0 }) as unknown as HandlerContext
    for (const method of ['providers.instances.setSecret', 'providers.catalog.addOptions'])
      expect((await resolveBoundServices({ installation: { getInstallationHost: () => ({ activeProfileCount: () => 2, manager: { get: () => ({ id: 'work', status: 'active' }) }, getProfileServices: async () => work.services }) } as never, method, binding: { profileId: 'work', epoch: 1 }, capabilities: new Set([PROFILES_V1_CAPABILITY]) })).services, method).toBe(work.services)

    const add = { driver: 'pi', config: { provider: 'openrouter' } }
    for (const profile of [personal, work]) {
      expect(await dispatchMethod(context(profile.services), 'providers.instances.add', add)).toMatchObject({ snapshot: { instanceId: 'pi:openrouter' } })
      expect(await dispatchMethod(context(profile.services), 'providers.instances.add', add)).toMatchObject({ existed: true })
    }
    await dispatchMethod(context(work.services), 'providers.instances.setSecret', { instanceId: 'pi:openrouter', value: 'fixture-key' })
    expect(work.credentials.keys.get('openrouter')).toBe('fixture-key')
    await dispatchMethod(context(personal.services), 'providers.instances.setSecret', { instanceId: 'pi:openrouter', value: 'fixture-key-2' })
    await dispatchMethod(context(work.services), 'providers.instances.remove', { instanceId: 'pi:openrouter' })
    // Work's key and entry are gone; personal keeps its own.
    expect([...work.credentials.keys, ...personal.credentials.keys]).toEqual([['openrouter', 'fixture-key-2']])
    expect(work.state().removed).toEqual(['pi:openrouter'])
    expect(personal.state().removed).toEqual([])
    const optionOf = async (profile: ReturnType<typeof piProfile>) =>
      ((await dispatchMethod(context(profile.services), 'providers.catalog.addOptions', {})) as { options: Array<{ id: string; added: boolean; hasSavedKey: boolean }> }).options.find((option) => option.id === 'openrouter')
    expect(await optionOf(work)).toMatchObject({ added: false, hasSavedKey: false })
    expect(await optionOf(personal)).toMatchObject({ added: true, hasSavedKey: true })
    const idsOf = async (profile: ReturnType<typeof piProfile>) =>
      ((await dispatchMethod(context(profile.services), 'providers.snapshots', { scope: { kind: 'device' } })) as { snapshots: Array<{ instanceId: string }> }).snapshots.map((snapshot) => snapshot.instanceId)
    expect(await idsOf(work)).toEqual([])
    expect(await idsOf(personal)).toEqual(['pi:openrouter'])
  })
})
