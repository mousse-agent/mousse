/**
 * Direct QUIC is on: the network helper (engine v1.4.2) runs it by default, so it starts with no `MOUSSE_NET_QUIC`
 * (wire minor 4, so older peers keep working). The hidden kill switch is `MOUSSE_NET_QUIC=0` in the app's environment: the helper then gets no
 * `MOUSSE_NET_QUIC_*` variable either, and opens no UDP socket. A punched path the helper reports
 * (`conn.up.route.kind` `quic`) reads as Direct QUIC on the device's row.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NetEngineService } from '../../src/mms/netEngine/NetEngineService'
import { deviceRoute, readRoute } from '../../src/mms/netEngine/helper/connections'
import { directQuicOff, helperEnv, initEndpoint, launchHelper } from '../../src/mms/netEngine/helper/process'
import { deviceRoutes, engineWay, engineWhere } from '../../src/renderer/components/netEngine/engineRows'
import type { NetEngineDevice } from '../../src/shared/netEngine/local'

const quic = (env: NodeJS.ProcessEnv) =>
  Object.keys(env)
    .filter((name) => name.startsWith('MOUSSE_NET_QUIC'))
    .sort()
    .map((name) => `${name}=${env[name]}`)

describe("the helper's environment", () => {
  it('leaves Direct QUIC on, the helper\'s default, keeping any QUIC tuning set for the app', () => {
    expect(quic(helperEnv({ PATH: '/bin' }))).toEqual([])
    expect(quic(helperEnv({ MOUSSE_NET_QUIC: '1', MOUSSE_NET_QUIC_LAN: '0' }))).toEqual(['MOUSSE_NET_QUIC_LAN=0'])
    // Anything but 0 is not the kill switch, and never reaches the helper.
    expect(quic(helperEnv({ MOUSSE_NET_QUIC: '' }))).toEqual([])
    expect(quic(helperEnv({ MOUSSE_NET_QUIC: 'yes' }))).toEqual([])
    expect(helperEnv({ PATH: '/bin' }).PATH).toBe('/bin')
  })

  it('the kill switch, MOUSSE_NET_QUIC=0, leaves it off with no other QUIC variable', () => {
    const env = { PATH: '/bin', MOUSSE_NET_QUIC: ' 0 ', MOUSSE_NET_QUIC_LAN: '1', MOUSSE_NET_QUIC_DEAD_PATH_MS: '3000', MOUSSE_NET_QUICK: 'kept' }
    expect(directQuicOff(env)).toBe(true)
    expect(quic(helperEnv(env))).toEqual(['MOUSSE_NET_QUIC=0', 'MOUSSE_NET_QUICK=kept'])
    expect(directQuicOff({})).toBe(false)
  })
})

// A stand-in helper: writes the QUIC variables it was started with to stderr and exits (init and serve alike).
describe.skipIf(process.platform === 'win32')('a started helper', () => {
  let folder: string
  let fake: string
  const saved = { ...process.env }

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'direct-quic-'))
    fake = join(folder, 'mousse-helper')
    writeFileSync(
      fake,
      `#!${process.execPath}\n` +
        `const quic = Object.keys(process.env).filter((n) => n.startsWith('MOUSSE_NET_QUIC')).sort().map((n) => n + '=' + process.env[n])\n` +
        `process.stderr.write('quic:' + quic.join(','))\n` +
        `process.exit(process.argv.includes('init') ? 0 : 3)\n`
    )
    chmodSync(fake, 0o755)
    process.env.MOUSSE_NET_HELPER = fake
    delete process.env.MOUSSE_NET_QUIC
  })

  afterEach(() => {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]
    Object.assign(process.env, saved)
    rmSync(folder, { recursive: true, force: true })
  })

  const said = async (launched: { exited: Promise<{ stderr: string }> }) => (await launched.exited).stderr.trim()
  const service = () =>
    new NetEngineService({ profileDir: folder, profileId: 'p1', net: { onSetAside: () => undefined } as never, bridge: () => undefined })

  it('the service starts the helper with Direct QUIC left on (no QUIC variable)', async () => {
    expect(await said(launchHelper(fake, join(folder, 'state'), true))).toBe('quic:')
    expect(await said(await service().launchBuilt())).toBe('quic:')
    await expect(initEndpoint(fake, join(folder, 'state'), 'p', true)).resolves.toBeUndefined()
  })

  it('with the kill switch set for the app, no helper it starts gets QUIC', async () => {
    Object.assign(process.env, { MOUSSE_NET_QUIC: '0', MOUSSE_NET_QUIC_LAN: '1' })
    expect(await said(launchHelper(fake, join(folder, 'state'), true))).toBe('quic:MOUSSE_NET_QUIC=0')
    expect(await said(await service().launchBuilt())).toBe('quic:MOUSSE_NET_QUIC=0')
  })
})

describe('a punched path on the device row', () => {
  const device: NetEngineDevice = { node: 'n1' as never, name: 'Phone', shortId: 'a1b2c3d4', state: 'connected', online: true }
  const on = (route: unknown): NetEngineDevice => {
    const read = readRoute(route)
    return { ...device, ...(read ? { route: deviceRoute(read) } : {}) }
  }

  it.each([
    ['the side that dialled, over the internet', { kind: 'quic', class: 'public' }, { kind: 'quic', class: 'public' }],
    ['the side that dialled, on the local network', { kind: 'quic', class: 'lan' }, { kind: 'quic', class: 'lan' }],
    ['the side that answered (no class)', { kind: 'quic' }, { kind: 'quic' }],
    ['a class QUIC never names', { kind: 'quic', class: 'relay' }, { kind: 'quic' }]
  ])('reads %s as Direct QUIC', (_name, wire, read) => {
    expect(readRoute(wire)).toEqual(read)
    const row = on(wire)
    expect(row.route).toBe('quic')
    expect(engineWhere(row)).toBe('over Direct QUIC')
    expect(engineWay(row)).toBe('Direct QUIC')
    const inUse = deviceRoutes(row).filter((route) => route.state === 'in use')
    expect(inUse).toEqual([{ key: 'in-use-quic', cls: 'quic', state: 'in use' }])
  })

  it('a relay and a direct route still read as before', () => {
    expect(on({ kind: 'relay', class: 'relay_bulk', destination: 'relay://r.example:8443' }).route).toBe('relay')
    expect(on({ kind: 'tcp', class: 'lan' }).route).toBe('lan')
    expect(on({ kind: 'ws', class: 'tunnel' }).route).toBe('tunnel')
  })
})
