/**
 * A device connects directly with the role its grant really gets here (`grantRole`: Work on threads or View only,
 * never `owner`). The engine once let only `owner` go direct, so every device stayed on the relay for good.
 *
 * Every run compares those roles with `fixtures/direct-roles.json`, what the pinned engine was seen to do. A run with
 * a real helper writes it: devices pair, meet over a real `mousse-relay` and then move to a direct path. Run it again
 * whenever native/net-helper/ENGINE_COMMIT moves, with a debug helper built from a clean checkout of the new commit
 * and three enrollment links, one per computer:
 *   MOUSSE_NET_HELPER=<mousse-helper> MOUSSE_RELAY_TEST_LINKS="<link>,<link>,<link>" \
 *     npx vitest run tests/netEngine/checks/directRoles.test.ts
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const REAL = vi.hoisted(() => {
  if (!process.env.MOUSSE_NET_HELPER?.trim() || !process.env.MOUSSE_RELAY_TEST_LINKS?.trim()) return false
  // Read when the harness loads: a relay run, with Direct QUIC on (the harness turns it off otherwise).
  process.env.MOUSSE_NET_ENGINE_CHECK_ROUTE = 'relay'
  process.env.MOUSSE_NET_QUIC = '1'
  return true
})

import { grantRole } from '../../../src/mms/netEngine/roles'
import { accessPreset } from '../../../src/shared/net/accessPresets'
import { Fabric, eventually, rowFor, type Computer } from './harness'

const FIXTURE = join(import.meta.dirname, '..', 'fixtures', 'direct-roles.json')
const LEVELS = ['work', 'view'] as const
const roleAt = (level: (typeof LEVELS)[number]) => grantRole(accessPreset(level).fields)

describe.runIf(REAL)('a device that reaches this computer over a relay', () => {
  const fabric = new Fabric()
  let host: Computer
  const devices = new Map<string, Computer>()
  const direct: string[] = []

  beforeAll(async () => {
    host = await fabric.computer('direct-host')
    for (const level of LEVELS) {
      const device = await fabric.computer(`direct-${level}`)
      await fabric.pair(host, device, { access: accessPreset(level).fields })
      devices.set(level, device)
    }
    // The host dials each device afresh: a join may leave it without the relay key of its way back, which `settle` needs.
    await fabric.restartHelper(host)
    await fabric.settle()
  }, 240_000)
  afterAll(async () => {
    const commit = /^([0-9a-f]{40})\+/.exec(String(host?.engine.info.build))?.[1]
    if (commit && direct.length === LEVELS.length)
      writeFileSync(FIXTURE, `${JSON.stringify({ engineCommit: commit, direct }, null, 2)}\n`)
    await fabric.close()
  }, 60_000)

  it.each(LEVELS)('moves to a direct path with the role access %s gives it', async (level) => {
    const device = devices.get(level)!
    const { grants } = await host.engine.request('grants.list')
    const role = (grants as Array<Record<string, unknown>>).find((one) => one.identity === device.endpoint)?.role
    expect(role).toBe(roleAt(level))

    const node = rowFor(device, host)!.localId
    const route = () => device.mms.netEngine.status().devices.find((one) => one.node === node)?.route
    await eventually(() => expect(route()).toBe('relay'), 30_000)
    await device.dispatch('netEngine.address.add', { node, address: 'quic' }, true)
    await eventually(() => expect(route()).toBe('quic'), 60_000)
    direct.push(String(role))
  }, 120_000)
})

describe('the roles a grant gets here', () => {
  it('connect directly with the pinned engine', () => {
    const pin = join(import.meta.dirname, '..', '..', '..', 'native', 'net-helper', 'ENGINE_COMMIT')
    const seen = JSON.parse(readFileSync(FIXTURE, 'utf8')) as { engineCommit: string; direct: string[] }
    expect(seen.engineCommit, 'run this file with a helper of the pinned engine (see its first lines)').toBe(
      readFileSync(pin, 'utf8').trim()
    )
    for (const role of [grantRole(), ...LEVELS.map(roleAt)]) expect(seen.direct).toContain(role)
  })
})
