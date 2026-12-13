import { afterEach, describe, expect, it } from 'vitest'
import { executeBridgeHubLocal, validateBridgeHubLocal } from '../../../../src/mms/bridge/hub/local'
import { engineTwin } from '../../../../src/mms/bridge/hub/engine'
import { parseRemoteUsageLimits } from '../../../../src/renderer/lib/remoteUsageLimits'
import { cleanup, fixture } from '../hub/fixture'

afterEach(cleanup)

describe('bridge.hub.usageLimits', () => {
  it("takes only a target, and brings that computer's current limits as its usage.limits answers them", async () => {
    const f = await fixture(['read'])
    await f.connect()
    expect(() => validateBridgeHubLocal('bridge.hub.usageLimits', { target: f.targetNode })).not.toThrow()
    for (const bad of [{}, { target: f.targetNode, refresh: true }])
      expect(() => validateBridgeHubLocal('bridge.hub.usageLimits', bad)).toThrow()
    const reply = await executeBridgeHubLocal(f.hub(), 'bridge.hub.usageLimits', { target: f.targetNode })
    expect(reply).toMatchObject({ version: 1, providers: expect.any(Array) })
    expect(parseRemoteUsageLimits(reply, { id: f.targetNode, name: 'Desk' })).toMatchObject({ id: f.targetNode, name: 'Desk' })
  })

  it('goes to an engine-paired computer as its routed usage.limits read, with no params', () => {
    const twin = engineTwin('usage.limits')
    expect(twin.method).toBe('routed.usage.limits')
    expect(twin.params({})).toEqual({})
  })

  it('refuses a computer without the read capability', async () => {
    const chatOnly = await fixture(['chat'])
    await chatOnly.connect()
    await expect(executeBridgeHubLocal(chatOnly.hub(), 'bridge.hub.usageLimits', { target: chatOnly.targetNode })).rejects.toMatchObject({ code: 'forbidden' })
  })
})
