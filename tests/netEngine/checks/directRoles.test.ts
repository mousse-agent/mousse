/**
 * A device connects directly with the role every grant gets here (`GRANT_ROLE`, never `owner`). The engine once let only `owner` go direct, so every device stayed on the relay for good.
 *
 * Every run compares that role with `fixtures/direct-roles.json`, what the pinned engine was seen to do. A run with
 * a real helper writes it: a device pairs, meets over a real `mousse-relay` of the person's own (no Mousse ID) and then
 * moves to a direct path with nothing added. Run it again
 * whenever native/net-helper/ENGINE_COMMIT moves, with a debug helper built from a clean checkout of the new commit
 * and two enrollment links, one per computer:
 *   MOUSSE_NET_HELPER=<mousse-helper> MOUSSE_RELAY_TEST_LINKS="<link>,<link>" \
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

import { GRANT_ROLE } from '../../../src/mms/netEngine/roles'
import { Fabric, eventually, rowFor, type Computer } from './harness'

const FIXTURE = join(import.meta.dirname, '..', 'fixtures', 'direct-roles.json')

describe.runIf(REAL)('a device that reaches this computer over a relay', () => {
  const fabric = new Fabric()
  let host: Computer
  let device: Computer
  let direct = false

  beforeAll(async () => {
    host = await fabric.computer('direct-host')
    device = await fabric.computer('direct-device')
    await fabric.pair(host, device)
    // The host dials the device afresh: a join may leave it without the relay key of its way back, which `settle` needs.
    await fabric.restartHelper(host)
    await fabric.settle()
  }, 240_000)
  afterAll(async () => {
    const commit = /^([0-9a-f]{40})\+/.exec(String(host?.engine.info.build))?.[1]
    if (commit && direct)
      writeFileSync(FIXTURE, `${JSON.stringify({ engineCommit: commit, direct: [GRANT_ROLE] }, null, 2)}\n`)
    await fabric.close()
  }, 60_000)

  it('moves to a direct path by itself', async () => {
    const { grants } = await host.engine.request('grants.list')
    const role = (grants as Array<Record<string, unknown>>).find((one) => one.identity === device.endpoint)?.role
    expect(role).toBe(GRANT_ROLE)

    const node = rowFor(device, host)!.localId
    const route = () => device.mms.netEngine.status().devices.find((one) => one.node === node)?.route
    await eventually(() => expect(route()).toBe('quic'), 60_000)
    direct = true
  }, 120_000)
})

describe('the role a grant gets here', () => {
  it('connects directly with the pinned engine', () => {
    const pin = join(import.meta.dirname, '..', '..', '..', 'native', 'net-helper', 'ENGINE_COMMIT')
    const seen = JSON.parse(readFileSync(FIXTURE, 'utf8')) as { engineCommit: string; direct: string[] }
    expect(seen.engineCommit, 'run this file with a helper of the pinned engine (see its first lines)').toBe(
      readFileSync(pin, 'utf8').trim()
    )
    expect(seen.direct).toContain(GRANT_ROLE)
  })
})
