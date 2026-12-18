import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { piDriver } from '../../src/mms/harness/drivers/pi'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { ProviderAuthService } from '../../src/mms/providers/ProviderAuthService'
import { testHarness } from '../../src/mms/run/testkit/harness'
import { ownedTemp } from '../support/tmp'

describe('unsupported Pi model APIs', () => {
  it.each(['openai-codex', 'cursor'])('leaves %s credentials intact and refuses to create or use a Pi instance', async (providerId) => {
    const home = ownedTemp('mousse-excluded-pi-')
    const path = join(home.path, 'auth.json')
    const auth = new ProviderAuthService(path)
    const instanceId = `pi:${providerId}`
    await auth.credentials.modify(providerId, async () => ({ type: 'api_key', key: 'saved-key' }))
    const before = readFileSync(path, 'utf8')
    const stored = { [instanceId]: { driver: 'pi', enabled: true } }
    const instances = new ProviderInstanceService({
      store: {
        read: () => ({ instances: stored, seedVersion: 1 }),
        write: () => { throw new Error('Unexpected write to the stored instances') }
      },
      providerAuth: auth
    })
    const harness = testHarness({ profileHome: home.path, drivers: [piDriver({ credentials: () => auth })], instances })
    try {
      expect(await harness.instances.snapshots({ kind: 'device' })).toEqual([])
      expect(() => harness.resolve({ instanceId, model: 'model' }, { kind: 'device' }, 'turn')).toThrow(expect.objectContaining({ code: 'instance_unknown' }))
      await expect(harness.instances.add({ driver: 'pi', config: { provider: providerId } })).rejects.toMatchObject({ code: 'unsupported' })
      await expect(auth.setApiKey(providerId, 'other-key')).rejects.toThrow(/Unknown model API provider/)
      expect(readFileSync(path, 'utf8')).toBe(before)
    } finally {
      harness.stop()
      auth.stop()
      await home.close()
    }
  })
})
