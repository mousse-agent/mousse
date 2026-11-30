/**
 * A computer whose network key is gone for good (its helper exits with `identity_lost`, 20) gets a new endpoint
 * once: the old endpoint folder is kept aside, the pairings made with the old key read "Pair again" and are neither
 * served nor dialled, Add over SSH makes a fresh grant, and the panel says so once, after the new endpoint said hello.
 * A replacement lost before its hello stops instead of replacing again; a key that can't be stored stops the restarts.
 * The helpers are the fake ones and their exit statuses are scripted here (hand-authored); the real helper's statuses
 * are the helper's own tests.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { AppPipe } from '../../src/mms/netEngine/helper/appChannel'
import { HELPER_EXIT, HelperExited, type LaunchedHelper } from '../../src/mms/netEngine/helper/process'
import { HELPER_TEXT } from '../../src/mms/netEngine/helper/supervisor'
import { engineRow } from '../../src/renderer/components/netEngine/engineRows'
import { Fabric, eventually, type Computer } from './checks/harness'

const hex = (text: string) => Buffer.from(text).toString('hex')

/** A helper that exits at once with `code`, before any hello. */
function exitsWith(code: number): LaunchedHelper {
  const pipe: AppPipe = {
    write: () => true,
    onDrain: () => undefined,
    onData: () => undefined,
    onClose: (listener) => void setImmediate(listener),
    close: () => undefined
  }
  return {
    pipe,
    exited: Promise.resolve({ code, signal: null, stderr: 'error: the network key is gone\n' }),
    kill: () => undefined
  }
}

/** From now on `computer`'s helper loses its key `losses` times, then runs with the new identity `next`. */
function loseKey(fabric: Fabric, computer: Computer, losses: number, next: string): { launches(): number } {
  let launches = 0
  computer.mms.netEngine.launcher = async () => {
    launches += 1
    if (launches <= losses) return exitsWith(HELPER_EXIT.identityLost)
    const fake = fabric.network.helper(next)
    return {
      pipe: fake.pipe,
      exited: new Promise((resolve) => fake.pipe.onClose(() => resolve({ code: 0, signal: null, stderr: '' }))),
      kill: () => fake.kill()
    }
  }
  return { launches: () => launches }
}

const engineFolder = (computer: Computer) => join(computer.mms.netEngine.profileDir, 'net-engine')

/** The endpoint folder as a real helper leaves it, with the owner's listener settings. */
function endpointWithSettings(computer: Computer): void {
  const endpoint = join(engineFolder(computer), 'endpoint')
  mkdirSync(endpoint, { recursive: true })
  writeFileSync(join(endpoint, 'routes.json'), JSON.stringify({ lan: false }))
}

const setAside = (computer: Computer) =>
  readdirSync(engineFolder(computer)).filter((name) => name.startsWith('endpoint.lost-'))

const recovery = (computer: Computer) =>
  JSON.parse(readFileSync(join(engineFolder(computer), 'recovery.json'), 'utf8')) as {
    state: string
    aside: string
  }

describe('a lost network key', () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 60_000)

  it('is replaced once: the old folder stays aside, old pairings read Pair again, and the panel says so once', async () => {
    const owner = await fabric.computer('owner')
    const mac = await fabric.computer('mac')
    const { ownerOnCaller } = await fabric.pair(owner, mac)
    const oldGrant = mac.mms.netEngine.peerRows().find((row) => row.localId === ownerOnCaller)!.grant
    expect(oldGrant).not.toBe('')
    // An Add over SSH request the owner's computer made of this one, answered with the old key's grant.
    // The daemon gives each profile's engine the SSH request journal after it is ready.
    mac.mms.sshRemote()!.attach(mac.mms.netEngine, mac.mms.netEngine.profileDir)
    const host = mac.mms.netEngine.sshHost!
    const requestId = 'a'.repeat(32)
    host.requests.add(
      { requestId, issuedAt: Math.floor(Date.now() / 1000), joiner: owner.endpoint, joinerName: 'owner computer', selector: 'p' },
      Date.now() / 1000
    )
    host.requests.update(requestId, { profile: host.selector(), state: 'done', grantId: oldGrant })
    endpointWithSettings(mac)

    const next = hex('endpoint-mac-new-key')
    loseKey(fabric, mac, 1, next)
    mac.kill()
    await eventually(() => expect(mac.mms.netEngine.currentHelper()?.info.identity).toBe(next))

    // The old endpoint folder is kept, settings and all, and the replacement is recorded as done.
    const aside = setAside(mac)
    expect(aside).toHaveLength(1)
    expect(existsSync(join(engineFolder(mac), aside[0]!, 'routes.json'))).toBe(true)
    expect(recovery(mac)).toMatchObject({ state: 'done', aside: join(engineFolder(mac), aside[0]!) })

    // The pairing made with the old key is kept, retired: no grant of the new key's can match it.
    const row = mac.mms.netEngine.peerRows().find((item) => item.localId === ownerOnCaller)!
    expect(row).toMatchObject({ state: 'key_replaced', grant: '' })
    expect(row.retired).toMatchObject({ reason: 'key_replaced', state: 'connected', grant: oldGrant })
    expect(mac.mms.netEngine.online(ownerOnCaller)).toBe(false)
    const status = mac.mms.netEngine.status()
    const device = status.devices.find((item) => item.node === ownerOnCaller)!
    expect(device.keyReplaced).toBe(true)
    expect(engineRow(device)).toMatchObject({ line: 'Pair again', actions: ['remove'] })
    // Add over SSH from that computer again finds no row and no request to reuse: a fresh grant follows.
    expect(mac.mms.netEngine.prepareEngine().rowFor(owner.endpoint)).toBeUndefined()
    expect(host.requests.get(requestId)?.state).toBe('removed')

    // The notice shows once the new endpoint is up, until Dismiss.
    expect(status.keyReplaced).toEqual({ at: expect.any(Number) })
    const dismissed = await mac.dispatch('netEngine.keyNotice.dismiss', {}, true)
    expect(dismissed.keyReplaced).toBeUndefined()
    expect(mac.mms.netEngine.status().keyReplaced).toBeUndefined()

    // Remove on the old pairing takes only its row.
    const grantsBefore = fabric.network.grantsAt(next)
    await mac.dispatch('netEngine.remove', { node: ownerOnCaller }, true)
    expect(mac.mms.netEngine.status().devices.some((item) => item.node === ownerOnCaller)).toBe(false)
    expect(fabric.network.grantsAt(next)).toEqual(grantsBefore)
  }, 120_000)

  it('stops, without a second replacement, when the new key is lost before it said hello', async () => {
    const mac = await fabric.computer('mac-again')
    endpointWithSettings(mac)
    const lost = loseKey(fabric, mac, 2, hex('endpoint-mac-again-new'))
    mac.kill()
    await eventually(() =>
      expect(mac.mms.netEngine.status().helper).toEqual({ state: 'failed', text: HELPER_TEXT.newKeyLost })
    )
    expect(lost.launches()).toBe(2)
    expect(setAside(mac)).toHaveLength(1)
    expect(recovery(mac).state).toBe('replacing')
    expect(mac.mms.netEngine.status().keyReplaced).toBeUndefined()

    // The switch starts it again; a key that works now finishes the replacement.
    loseKey(fabric, mac, 0, hex('endpoint-mac-again-new'))
    await mac.dispatch('netEngine.disable', {}, true)
    await mac.mms.netEngine.switchOn()
    await eventually(() => expect(mac.mms.netEngine.status().keyReplaced).toBeDefined())
    expect(recovery(mac).state).toBe('done')
    expect(setAside(mac)).toHaveLength(1)
  }, 120_000)

  it("stops the restarts and says so when the new key can't be stored", async () => {
    const mac = await fabric.computer('mac-store')
    let launches = 0
    mac.mms.netEngine.launcher = async () => {
      launches += 1
      throw new HelperExited("couldn't store the key", HELPER_EXIT.keystoreStoreFailed)
    }
    mac.kill()
    await eventually(() =>
      expect(mac.mms.netEngine.status().helper).toEqual({ state: 'failed', text: HELPER_TEXT.storeFailed })
    )
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(launches).toBe(1)
  }, 60_000)
})
