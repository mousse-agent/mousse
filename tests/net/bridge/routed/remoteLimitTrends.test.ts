/**
 * The Usage page's Limit trends with another computer picked, over two real daemons linked by Bridge: a window of the
 * caller reads the trends the owner kept of its own limits (`routed.providers.limitTrends`), and an owner whose Mousse
 * has no such row is asked nothing and answered "Update Mousse".
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { limitReadings } from '../../../../src/mms/usageHistory/limitReadings'
import { cleanupAll, linked } from './routerFixture'

let t: Awaited<ReturnType<typeof linked>>
beforeAll(async () => {
  t = await linked()
}, 120_000)
afterAll(cleanupAll)
afterEach(() => {
  vi.restoreAllMocks()
})

describe("Limit trends of another computer", () => {
  it('says to update Mousse on a computer from before the routed read, and asks it nothing', async () => {
    const client = t.client()
    const realVersions = client.versions.bind(client)
    vi.spyOn(client, 'versions').mockImplementation(async (node, session) => {
      const { 'providers.limitTrends': _trends, ...older } = await realVersions(node, session)
      return older
    })
    const read = vi.spyOn(limitReadings(t.owner.getProfileHomeDir()), 'trends')
    const refusal = await t.refused(t.dispatch('providers.limitTrends', { range: '7d', node: t.node }))
    expect(refusal).toMatchObject({ code: 'computer_outdated', details: { method: 'providers.limitTrends' } })
    expect(read).not.toHaveBeenCalled()
  }, 60_000)
})
