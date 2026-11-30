/**
 * A computer whose network key is gone for good (its helper exits with `identity_lost`, 20) gets a new endpoint
 * once: the old endpoint folder is kept aside, the pairings made with the old key read "Pair again" and are neither
 * served nor dialled, Add over SSH makes a fresh grant, and the panel says so once, after the new endpoint said hello.
 * A replacement lost before its hello stops instead of replacing again; a key that can't be stored stops the restarts.
 * Nothing is retired or told while the endpoint in place is still the old one. The helpers are the fake ones and
 * their exit statuses are scripted here (hand-authored); the real helper's statuses are the helper's own tests.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { NetDatabase } from '../../src/mms/net/store/database'
import type { AppPipe } from '../../src/mms/netEngine/helper/appChannel'
import { HELPER_EXIT, HelperExited, type LaunchedHelper } from '../../src/mms/netEngine/helper/process'
import { HELPER_TEXT } from '../../src/mms/netEngine/helper/supervisor'
import { EnginePeerStore } from '../../src/mms/netEngine/store'
import type { NodeId } from '../../src/shared/net'
import { engineRow } from '../../src/renderer/components/netEngine/engineRows'
import type { FakeHelper } from './fakeHelper'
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

const engineFolder = (computer: Computer) => join(computer.mms.netEngine.profileDir, 'net-engine')
const endpointFolder = (computer: Computer) => join(engineFolder(computer), 'endpoint')

/** The identity record an endpoint folder holds, as `init` writes it. */
function writeIdentity(folder: string, key: string): void {
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'identity.json'), JSON.stringify({ public_key: key, storage: 'os-keystore' }))
}

/**
 * From now on `computer`'s helper loses its key `losses` times, then runs with the new identity `next`; each start
 * after a set-aside makes the new endpoint's identity record, as `init` does.
 */
function loseKey(fabric: Fabric, computer: Computer, losses: number, next: string): { launches(): number; fake(): FakeHelper | undefined } {
  let launches = 0
  let current: FakeHelper | undefined
  computer.mms.netEngine.launcher = async () => {
    launches += 1
    if (!existsSync(join(endpointFolder(computer), 'identity.json'))) writeIdentity(endpointFolder(computer), next)
    if (launches <= losses) return exitsWith(HELPER_EXIT.identityLost)
    const fake = fabric.network.helper(next)
    current = fake
    return {
      pipe: fake.pipe,
      exited: new Promise((resolve) => fake.pipe.onClose(() => resolve({ code: 0, signal: null, stderr: '' }))),
      kill: () => fake.kill()
    }
  }
  return { launches: () => launches, fake: () => current }
}

/** The endpoint folder as a real helper leaves it: its identity record and the owner's listener settings. */
function endpointWithSettings(computer: Computer, extra: Record<string, unknown> = {}): void {
  const endpoint = endpointFolder(computer)
  writeIdentity(endpoint, computer.endpoint)
  writeFileSync(join(endpoint, 'routes.json'), JSON.stringify({ lan: false }))
  for (const [name, value] of Object.entries(extra)) writeFileSync(join(endpoint, name), JSON.stringify(value))
}

const setAside = (computer: Computer) =>
  readdirSync(engineFolder(computer)).filter((name) => name.startsWith('endpoint.lost-'))

const recovery = (computer: Computer) =>
  JSON.parse(readFileSync(join(engineFolder(computer), 'recovery.json'), 'utf8')) as {
    state: string
    aside: string
    dismissed?: boolean
  }

/** Stops `computer`'s helper and waits until the next one said hello and its start's work is done. */
async function restart(computer: Computer, kill = () => computer.kill()): Promise<void> {
  const before = computer.mms.netEngine.currentHelper()
  kill()
  await eventually(() => {
    const now = computer.mms.netEngine.currentHelper()
    expect(now && now !== before && computer.mms.netEngine.status().helper.state === 'running').toBe(true)
  })
  await computer.mms.netEngine.currentHelper()!.request('grants.list')
}

const peersOf = (computer: Computer) =>
  (computer.mms.netEngine as unknown as { started: { peers: EnginePeerStore } }).started.peers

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
    // A removal of another pairing under way when the key went: it finishes here, asking the new helper nothing.
    const leaving = peersOf(mac).add({
      endpoint: hex('endpoint-leaving'),
      fingerprint: 'f',
      grant: '7',
      name: 'Leaving',
      state: 'removing',
      pairedAt: 1
    }).localId
    // The old endpoint had relays of its own and a Mousse Plus sign-in: they stay with it.
    endpointWithSettings(mac, {
      'relays.json': { version: 1, relays: [{ id: 'r' }] },
      'plus.json': { version: 1, origin: 'https://plus.example', endpoint_id: 'e' }
    })

    const next = hex('endpoint-mac-new-key')
    const lost = loseKey(fabric, mac, 1, next)
    mac.kill()
    await eventually(() => expect(mac.mms.netEngine.currentHelper()?.info.identity).toBe(next))
    await eventually(() => expect(recovery(mac).state).toBe('done'))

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
    // The removal under way finished here: the new helper was asked to remove nothing of the old key's.
    expect(peersOf(mac).get(leaving)).toMatchObject({ state: 'removed', grant: '', retired: { state: 'removing', grant: '7' } })
    const asked = (lost.fake()?.requests ?? []).map((request) => request.op)
    expect(asked).not.toContain('grant.remove')
    expect(asked).not.toContain('peer.forget')

    // The notice shows once the new endpoint is up, naming the relays and Plus that went, until Dismiss.
    expect(status.keyReplaced).toEqual({ at: expect.any(Number), relays: true, plus: true })
    const dismissed = await mac.dispatch('netEngine.keyNotice.dismiss', {}, true)
    expect(dismissed.keyReplaced).toBeUndefined()
    expect(recovery(mac)).toMatchObject({ state: 'done', dismissed: true })
    // Another start of the same new endpoint keeps it dismissed.
    await restart(mac, () => lost.fake()!.kill())
    expect(mac.mms.netEngine.status().keyReplaced).toBeUndefined()

    // Remove on the old pairing takes only its row, never the grant the same computer holds at the new endpoint.
    fabric.network.grant(next, owner.endpoint)
    const grantsBefore = fabric.network.grantsAt(next)
    expect(grantsBefore.map((grant) => grant.caller)).toContain(owner.endpoint)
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

    // The switch starts it again; a key that works now finishes the replacement, naming nothing else that went.
    loseKey(fabric, mac, 0, hex('endpoint-mac-again-new'))
    await mac.dispatch('netEngine.disable', {}, true)
    await mac.mms.netEngine.switchOn()
    await eventually(() => expect(mac.mms.netEngine.status().keyReplaced).toEqual({ at: expect.any(Number) }))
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

  it.each([
    ['one that cannot be read', 'unreadable', () => 'not json'],
    ['one whose set-aside never happened', 'no-aside', (computer: Computer) =>
      JSON.stringify({ state: 'replacing', aside: `${endpointFolder(computer)}.lost-1`, at: 1 })]
  ])('retires nothing and says nothing while the old key still serves, with a replacement record %s', async (_name, tag, record) => {
    const owner = await fabric.computer(`owner-${tag}`)
    const mac = await fabric.computer(`mac-${tag}`)
    const { ownerOnCaller } = await fabric.pair(owner, mac)
    endpointWithSettings(mac)
    writeFileSync(join(engineFolder(mac), 'recovery.json'), record(mac))
    await restart(mac)
    expect(mac.mms.netEngine.peerRows().find((row) => row.localId === ownerOnCaller)).toMatchObject({ state: 'connected' })
    expect(mac.mms.netEngine.status().keyReplaced).toBeUndefined()
    expect(readFileSync(join(engineFolder(mac), 'recovery.json'), 'utf8')).toBe(record(mac))
  }, 120_000)

  // A stand-in helper (a shell script) whose `init` records its arguments and fails: the replacement's first start
  // passes the endpoint set aside, so the new one keeps the owner's listener settings.
  describe.skipIf(process.platform === 'win32')('the replacement\'s first start', () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'key-init-')))
    const standIn = join(folder, 'mousse-helper')
    writeFileSync(standIn, `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(folder, 'args')}"\nexit 1\n`)
    chmodSync(standIn, 0o755)
    const named = process.env.MOUSSE_NET_HELPER
    afterEach(() => {
      if (named === undefined) delete process.env.MOUSSE_NET_HELPER
      else process.env.MOUSSE_NET_HELPER = named
    })
    afterAll(() => rmSync(folder, { recursive: true, force: true }))

    it.each([
      ['passes the endpoint set aside to init', true],
      ['passes none when nothing was set aside', false]
    ])('%s', async (_name, asideExists) => {
      const mac = await fabric.computer(`mac-init-${asideExists}`)
      const aside = `${endpointFolder(mac)}.lost-1`
      rmSync(endpointFolder(mac), { recursive: true, force: true })
      if (asideExists) writeIdentity(aside, mac.endpoint)
      writeFileSync(join(engineFolder(mac), 'recovery.json'), JSON.stringify({ state: 'replacing', aside, at: 1 }))
      process.env.MOUSSE_NET_HELPER = standIn
      await expect(mac.mms.netEngine.launchBuilt()).rejects.toBeInstanceOf(HelperExited)
      const args = readFileSync(join(folder, 'args'), 'utf8').trim().split('\n')
      expect(args).toContain('init')
      if (asideExists) expect(args.slice(-2)).toEqual(['--settings-from', aside])
      else expect(args).not.toContain('--settings-from')
    }, 60_000)

    it("starts nothing when the replacement's record can't be read, and says so", async () => {
      const mac = await fabric.computer('mac-init-unreadable')
      rmSync(endpointFolder(mac), { recursive: true, force: true })
      rmSync(join(folder, 'args'), { force: true })
      writeFileSync(join(engineFolder(mac), 'recovery.json'), 'not json')
      process.env.MOUSSE_NET_HELPER = standIn
      mac.mms.netEngine.launcher = () => mac.mms.netEngine.launchBuilt()
      mac.kill()
      await eventually(() =>
        expect(mac.mms.netEngine.status().helper).toEqual({ state: 'failed', text: HELPER_TEXT.recoveryUnreadable })
      )
      expect(existsSync(join(folder, 'args'))).toBe(false)
      expect(existsSync(endpointFolder(mac))).toBe(false)
      expect(readFileSync(join(engineFolder(mac), 'recovery.json'), 'utf8')).toBe('not json')
    }, 60_000)
  })
})

describe("the old key's rows in net.db", () => {
  const cleanups: Array<() => void> = []
  afterAll(() => {
    for (const cleanup of cleanups.reverse()) cleanup()
  })
  function store(): EnginePeerStore {
    const dir = mkdtempSync(join(tmpdir(), 'engine-retire-'))
    const db = new NetDatabase({ profileDir: dir })
    cleanups.push(
      () => rmSync(dir, { recursive: true, force: true }),
      () => db.close()
    )
    return new EnginePeerStore(db)
  }
  const row = (peers: EnginePeerStore, grant: string, state: 'connected' | 'removing'): NodeId =>
    peers.add({ endpoint: hex(`endpoint-${grant}`), fingerprint: 'f', grant, name: grant, state, pairedAt: 1 }).localId

  it("take no grant number of the new key's: serving rows, removals under way, tombstones and Pair with IP answers", () => {
    const peers = store()
    const serving = row(peers, '0', 'connected')
    const gone = row(peers, '1', 'connected')
    peers.prune(gone)
    const leaving = row(peers, '2', 'removing')
    peers.addDirectChoice({ request: 'r', invitation: 'i', identity: hex('previous'), name: 'Previous device' })
    peers.setDirectChoiceGrant('r', '3')
    const reserved = peers.pendingAccess('i-old')

    peers.retireForNewKey(5)

    for (const grant of ['0', '1', '2', '3']) expect(peers.holdsGrant(grant)).toBe(false)
    expect(peers.directChoiceByGrant('3')).toBeUndefined()
    expect(peers.reserved('i-old')).toBeUndefined()
    expect(peers.get(reserved)).toBeUndefined()
    // What each held stays on the row, off the columns the new key's grants are matched on.
    expect(peers.get(serving)).toMatchObject({ state: 'key_replaced', retired: { state: 'connected', grant: '0' } })
    expect(peers.get(gone)).toMatchObject({ state: 'removed', retired: { state: 'removed', grant: '1' } })
    expect(peers.get(leaving)).toMatchObject({ state: 'removed', retired: { state: 'removing', grant: '2' } })
  })
})
