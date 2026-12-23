import { expect, test } from 'vitest'
import { commonAccess, routePriority, verifiedRoutes } from '../../src/shared/netEngine/verifiedRoutes'

const proof = { computer: 'cmp_1', name: 'AEONIX', holder: 'direct', refused: 'account', at: 1 }
const rows = ['account', 'direct', 'other'].map(node => ({ node, name: 'AEONIX', deviceId: 'same-endpoint' }))

test('a working LAN route outranks a relay on the original pairing, and a failed LAN route cannot win', () => {
  const rank = (row: { node: string }) => routePriority(row.node === 'direct' ? 'relay' : 'lan')
  expect(verifiedRoutes(rows, [proof], () => true, rank).has('account')).toBe(true)
  expect(verifiedRoutes(rows, [proof], row => row.node === 'direct', rank).has('direct')).toBe(true)
})

test('only a verified collision groups two routes, with the live route as the list source', () => {
  for (const live of ['direct', 'account']) {
    const groups = verifiedRoutes(rows, [proof], row => row.node === live)
    expect([...groups.keys()]).toEqual([live, 'other'])
    expect(groups.get(live)?.map(row => row.node)).toEqual(['direct', 'account'])
  }
  expect(verifiedRoutes(rows.map(row => ({ ...row, deviceId: row.node })), [proof], () => true).size).toBe(3)
  expect(verifiedRoutes(rows, [], () => false).size).toBe(3)
  expect(verifiedRoutes(rows.slice(0, 1), [proof], () => false).has('account')).toBe(true)
  expect(verifiedRoutes(rows, [proof], () => false).has('direct')).toBe(true)
})

test('the common access summary intersects each field without changing either policy', () => {
  const direct = Object.freeze({ blocked: false, terminal: true, editor: false, work: true,
    maxPermissionMode: 'full', bots: 'full', agentReach: 'all' } as const)
  const account = Object.freeze({ blocked: false, terminal: false, editor: true, work: true,
    maxPermissionMode: 'auto', bots: 'use', agentReach: 'none' } as const)
  expect(commonAccess([direct, account])).toEqual({ ...direct, terminal: false, maxPermissionMode: 'auto', bots: 'use', agentReach: 'none' })
  expect(commonAccess([account, { ...direct, blocked: true }]).blocked).toBe(true)
})
