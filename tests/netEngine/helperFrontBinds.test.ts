/**
 * The real helper as the service runs it (`serve --app --front`), with what the OS says it listens on: with no saved
 * Reach it listens on loopback only, and with LAN on it still opens no TCP listener or mDNS socket beyond loopback;
 * its hello hands the LAN address to the service instead. The one exception is Direct QUIC's UDP socket (one per
 * address family, on a port of its own, never mDNS's), which it opens unless the kill switch `MOUSSE_NET_QUIC=0` is
 * set; with it set, nothing beyond loopback at all. The service's own front is not started here. Runs the helper
 * `MOUSSE_NET_HELPER` names, else the one `scripts/build-net-helper.mjs` built; skipped without one.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { AppChannel } from '../../src/mms/netEngine/helper/appChannel'
import { EngineHelper } from '../../src/mms/netEngine/helper/connections'
import { readFront } from '../../src/mms/netEngine/helper/front'
import {
  findNetHelper,
  helperProfileId,
  initEndpoint,
  launchHelper
} from '../../src/mms/netEngine/helper/process'
import { offLoopbackBinds } from './checks/binds'

const binary = findNetHelper()
const PROFILE = helperProfileId('7a1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f')
delete process.env.MOUSSE_NET_ENGINE_HELPER_LISTEN_IP
const quicBefore = process.env.MOUSSE_NET_QUIC

/** Only Direct QUIC's UDP sockets: no TCP listener and no mDNS socket. */
function onlyQuic(binds: Array<{ proto: string; port: number }>): void {
  expect(binds.filter((bind) => bind.proto !== 'udp' || bind.port === 5353)).toEqual([])
}

describe.skipIf(!binary)('what the helper listens on', () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'helper-front-binds-')))
  afterAll(() => {
    if (quicBefore === undefined) delete process.env.MOUSSE_NET_QUIC
    else process.env.MOUSSE_NET_QUIC = quicBefore
    rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
  })

  async function run(state: string, routes?: Record<string, unknown>) {
    await initEndpoint(binary!, state, PROFILE, true)
    if (routes) writeFileSync(join(state, 'routes.json'), JSON.stringify(routes))
    const launched = launchHelper(binary!, state, true)
    const helper = new EngineHelper(new AppChannel(launched.pipe), {
      peers: { byIdentity: () => undefined },
      attach: async () => undefined,
      name: () => 'Check desk',
      profile: () => PROFILE
    })
    await helper.hello()
    const binds = offLoopbackBinds().filter((bind) => bind.pid === launched.pid)
    const front = readFront(helper.info.front)
    await helper.request('shutdown')
    await launched.exited
    return { binds, front, features: helper.info.features as unknown }
  }

  it('listens on loopback only, and hands the service nothing, with no saved Reach', async () => {
    delete process.env.MOUSSE_NET_QUIC
    const { binds, front, features } = await run(join(folder, 'default'))
    expect(features).toContain('front')
    expect(front?.addrs).toEqual([])
    expect(front?.mdns).toBeUndefined()
    onlyQuic(binds)
  }, 60_000)

  it('with LAN on, opens no LAN or mDNS socket itself and hands the LAN address to the service', async () => {
    delete process.env.MOUSSE_NET_QUIC
    const { binds, front } = await run(join(folder, 'lan'), { lan: true })
    expect(front?.addrs).toEqual(['0.0.0.0'])
    expect(front?.mdns?.name).toMatch(/^mousse-[a-z2-7]{12}$/)
    onlyQuic(binds)
  }, 60_000)

  it('opens Direct QUIC’s UDP socket unless the kill switch is set, and then nothing beyond loopback', async () => {
    delete process.env.MOUSSE_NET_QUIC
    const on = await run(join(folder, 'quic-on'), { lan: true })
    expect(on.binds.some((bind) => bind.proto === 'udp')).toBe(true)
    process.env.MOUSSE_NET_QUIC = '0'
    const off = await run(join(folder, 'quic-off'), { lan: true })
    expect(off.binds).toEqual([])
  }, 60_000)
})
