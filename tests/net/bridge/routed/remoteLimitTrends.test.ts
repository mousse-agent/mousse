/**
 * The Usage page's Limit trends with another computer picked, over two real daemons linked by Bridge: a window of the
 * caller reads the trends the owner kept of its own limits (`routed.providers.limitTrends`), and an owner whose Mousse
 * has no such row is asked nothing and answered "Update Mousse".
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { limitReadings } from '../../../../src/mms/usageHistory/limitReadings'
import { keepReading } from '../../../../src/mms/protocol/usageReads'
import type { LimitTrend } from '../../../../src/shared/limitTrends'
import { cleanupAll, linked } from './routerFixture'

let t: Awaited<ReturnType<typeof linked>>
beforeAll(async () => {
  t = await linked()
}, 120_000)
afterAll(cleanupAll)
afterEach(() => {
  vi.restoreAllMocks()
})

const trendsOf = (reply: { trends: LimitTrend[] }) =>
  reply.trends.map((trend) => [trend.id, trend.windows.map((window) => [window.id, window.points.map(([, used]) => used)])])

describe("Limit trends of another computer", () => {
  it("draws the other computer's own readings, not this computer's", async () => {
    await limitReadings(t.owner.getProfileHomeDir()).record({
      id: 'claude', label: 'Claude', status: 'available',
      windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: 70 }, { id: 'seven_day', label: 'Weekly', remainingPercent: 40 }]
    })
    await limitReadings(t.caller.getProfileHomeDir()).record({
      id: 'codex', label: 'Codex', status: 'available', windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: 90 }]
    })

    const there = await t.dispatch('providers.limitTrends', { range: '24h', node: t.node })
    expect(trendsOf(there)).toEqual([['claude', [['five_hour', [30]], ['seven_day', [60]]]]])
    const here = await t.dispatch('providers.limitTrends', { range: '24h' })
    expect(trendsOf(here)).toEqual([['codex', [['five_hour', [10]]]]])
  }, 60_000)

  it("names the providers whose accounts it charts one by one, by its own sign-ins", async () => {
    keepReading(t.owner, {
      id: 'codex', label: 'Codex', status: 'available', windows: [],
      accounts: [{ id: 'work', label: 'work', windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: 55 }] }]
    })
    await vi.waitFor(async () => {
      const there = await t.dispatch('providers.limitTrends', { range: '24h', node: t.node })
      expect(there.trends.map((trend: LimitTrend) => trend.id)).toContain('codex#work')
      expect(there.accounts).toEqual(['codex'])
    })
    // This computer read no such sign-in: its own reply names none.
    expect((await t.dispatch('providers.limitTrends', { range: '24h' })).accounts).toEqual([])
  }, 60_000)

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
