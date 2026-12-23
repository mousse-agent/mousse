/**
 * Start Over keeps the owner's saved listener settings (`endpoint/routes.json`), matching key replacement, so a
 * profile with LAN on stays reachable on the local network after starting over. When `hello.routes_config` is absent
 * or does not confirm `lan: true`, `reach()` reports `lan: false` instead of claiming LAN is on while the helper
 * listens on loopback only.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Fabric } from './checks/harness'

let fabric: Fabric | undefined
afterEach(async () => {
  await fabric?.close()
  fabric = undefined
})

const engineDir = (profileDir: string) => join(profileDir, 'net-engine')
const routesPath = (profileDir: string) => join(engineDir(profileDir), 'endpoint', 'routes.json')

describe('Start Over and saved LAN routes', () => {
  it('preserves endpoint/routes.json across Start Over while keeping the backup', async () => {
    fabric = new Fabric()
    const computer = await fabric.computer('solo')
    const profileDir = computer.mms.netEngine.profileDir
    await computer.mms.net.request('net.init', { name: 'AEONIX', listen: true, port: 0 })

    const saved = { lan: true, tailnet: true, public: [], tunnels: [] }
    mkdirSync(join(engineDir(profileDir), 'endpoint'), { recursive: true })
    writeFileSync(routesPath(profileDir), JSON.stringify(saved))

    await computer.mms.net.request('net.startOver', {})

    const asides = readdirSync(profileDir).filter((entry) => entry.startsWith('net-engine.start-over-'))
    expect(asides).toHaveLength(1)
    expect(existsSync(join(profileDir, asides[0]!, 'endpoint', 'routes.json'))).toBe(true)
    expect(existsSync(routesPath(profileDir))).toBe(true)
    expect(JSON.parse(readFileSync(routesPath(profileDir), 'utf8'))).toEqual(saved)
  })

  it('reports lan false when hello.routes_config is absent or omits lan', async () => {
    fabric = new Fabric()
    const computer = await fabric.computer('solo')
    const helper = computer.mms.netEngine.currentHelper()
    expect(helper?.ready()).toBe(true)

    helper!.info.routes_config = undefined
    expect(computer.mms.netEngine.reach()?.lan).toBe(false)

    helper!.info.routes_config = {}
    expect(computer.mms.netEngine.reach()?.lan).toBe(false)

    helper!.info.routes_config = { lan: false, tailnet: false, public: [], tunnels: [] }
    expect(computer.mms.netEngine.reach()?.lan).toBe(false)

    helper!.info.routes_config = { lan: true, tailnet: false, public: [], tunnels: [] }
    expect(computer.mms.netEngine.reach()?.lan).toBe(true)
  })
})
