/**
 * Owner check `phase1b.editor-app` (design §9.2): an editor connection over the engine with v1 networking off. The
 * caller opens it through the same local methods `mousse-cli net ssh-proxy` uses; it rides a `mousse.tunnel` stream
 * to the owner's own `EditorTunnels`, which hand it to the owner's SSH endpoint (here a stand-in that echoes and
 * records). For somebody below Full the open is refused `capability` and the endpoint serves nothing;
 * turning the switch off, a block, a removal and turning "Work on threads" off each close an open tunnel with their
 * reason and sweep what the endpoint started for that device.
 *
 * Its controls: `tunnel-ignores-editor` (the refusal skips the level) fails it with `tunnel_without_editor`;
 * `no-reconcile` (engine rights changes leave tunnels open) with `tunnel_outlived_right`.
 * `scripts/net-engine-check.mjs phase1b.editor-app` runs it and prints the marker.
 */
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { NodeId } from '../../../src/shared/net'
import type { EditorEndpointPort } from '../../../src/mms/net/editor/endpoint/port'
import { KEY_B } from '../../net/ssh/bed'
import { give, letGo, own, personHere } from '../../access/people'
import { eventually, Fabric, refused, step, type Computer } from './harness'

// Mousse's editor settings must not read the real ssh: the check that `~/.ssh/config` can still be read always passes.
vi.mock('../../../src/mms/net/editor/sshConfig', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/mms/net/editor/sshConfig')>()),
  systemSshVerifier: () => async () => ({ ok: true as const })
}))

/** The owner's SSH endpoint: it echoes, and records what it served, what ended and what each sweep allowed. */
function standInEndpoint() {
  const served: Array<{ node: NodeId; forced: boolean[] }> = []
  const killed: NodeId[] = []
  const swept: NodeId[][] = []
  const endpoint: EditorEndpointPort = {
    available: () => true,
    hostKeys: () => [KEY_B],
    serve(stream: Duplex, node: NodeId) {
      const entry = { node, forced: [] as boolean[] }
      served.push(entry)
      stream.on('error', () => {})
      stream.pipe(stream)
      return {
        end: (forced) => {
          entry.forced.push(forced)
          stream.destroy()
        },
        counts: () => ({ exec: 0, shell: 0, sftp: 0, forwards: 0 })
      }
    },
    killDevice: async (node) => void killed.push(node),
    sweep: async (allowed) => swept.push([...allowed]) * 0
  }
  return { endpoint, served, swept, killed }
}

describe('phase1b.editor-app', () => {
  const fabric = new Fabric()
  const far = standInEndpoint()
  let owner: Computer
  beforeAll(async () => {
    // The person's home is a throwaway folder: the editor settings write its `~/.ssh` only.
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'editor-app-home-')))
    vi.stubEnv('USERPROFILE', home)
    vi.stubEnv('HOME', home)
    owner = await fabric.computer('owner', (mms) => {
      mms.netEngine.editorTest = { endpoint: far.endpoint }
    })
    // The older networking's part ends programs, whichever way a device is paired.
    const { tunnels } = owner.mms.net as unknown as { tunnels: { options: { endpoint: EditorEndpointPort } } }
    vi.spyOn(tunnels.options.endpoint, 'killDevice').mockImplementation(far.endpoint.killDevice)
  }, 120_000)
  afterAll(async () => {
    await fabric.close()
    vi.unstubAllEnvs()
  }, 120_000)

  /** A caller paired with the owner and connected, its person there with the level given. */
  async function caller(name: string, level: 'read' | 'full') {
    const computer = await fabric.computer(name)
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, computer)
    await fabric.connect(computer, ownerOnCaller)
    give(owner, callerOnOwner, level)
    await letGo(owner, callerOnOwner)
    // The caller's editor settings, with an alias for the owner: the host keys are pinned under it.
    const prepared = await computer.dispatch('net.editor.ssh.prepare', {}, true)
    expect(prepared).toMatchObject({ ok: true })
    return { computer, onOwner: callerOnOwner, ownerOn: ownerOnCaller }
  }
  /** A tunnel opened from `computer` to the owner, through its Net service as ssh-proxy's local methods do. */
  const open = (computer: Computer, node: NodeId) => computer.mms.net.openEditorTunnel(node)

  it('carries an editor connection with v1 off, to the owner\'s own endpoint, through the local methods', async () => {
    const one = await caller('one', 'full')
    expect(one.computer.mms.net.v1On()).toBe(false)
    await step('tunnel_failed', async () => {
      const opened = await one.computer.dispatch('net.editor.tunnel.open', { node: one.ownerOn }, true)
      expect(opened).toMatchObject({ ok: true })
      await one.computer.dispatch('net.editor.tunnel.write', { tunnel: opened.handle, data: Buffer.from('hello').toString('base64') }, true)
      let echoed = ''
      await eventually(async () => {
        const read = await one.computer.dispatch('net.editor.tunnel.read', { tunnel: opened.handle, waitMs: 0 }, true)
        if (read.data) echoed += Buffer.from(read.data, 'base64').toString()
        expect(echoed).toBe('hello')
      })
      expect(far.served.at(-1)?.node).toBe(one.onOwner)
      await one.computer.dispatch('net.editor.tunnel.close', { tunnel: opened.handle }, true)
    })
    // The host keys came over the engine and were pinned under the owner's alias by the first open.
    const tunnel = await open(one.computer, one.ownerOn)
    expect(tunnel.tunnel.hostKeys).toEqual([KEY_B])
    expect(tunnel.info.hostKey).toBe('present')
    tunnel.tunnel.close()
  }, 120_000)

  it('refuses an open at Read-only, and the endpoint serves nothing', async () => {
    const two = await caller('two', 'read')
    const before = far.served.length
    const error = await refused('tunnel_without_editor', () => open(two.computer, two.ownerOn))
    expect(error).toMatchObject({ reason: 'capability' })
    expect(far.served.length).toBe(before)
  }, 120_000)

  it('holds the routed editor rows to the same refusal', async () => {
    const four = await caller('four', 'read')
    const row = owner.mms.netEngine.peerRows().find((entry) => entry.localId === four.onOwner)!
    const who = {
      source: 'engine' as const,
      node: four.onOwner,
      user: owner.mms.net.runtime().identity.self()!.user,
      grant: row.grant,
      endpoint: row.endpoint
    }
    const call = (method: string) => () =>
      owner.mms.netEngine.authorizeEngine(method, who)
    await step('tunnel_without_editor', () => expect(call('routed.editor.folder')).toThrow(expect.objectContaining({ code: 'forbidden' })))
    own(owner, four.onOwner)
    await letGo(owner, four.onOwner)
    expect(call('routed.editor.folder')).not.toThrow()
    // A grant that is not the pairing's live one is refused before any of this.
    expect(() => owner.mms.netEngine.authorizeEngine('routed.editor.folder', { ...who, grant: 'stale' })).toThrow()
  }, 120_000)

  it.each([
    ['Read-only', 'access_lost', (node: NodeId) => give(owner, node, 'read')],
    ['Off', 'blocked', (node: NodeId) => give(owner, node, 'off')],
    ['a removal', undefined, (node: NodeId) => owner.dispatch('netEngine.remove', { node }, true)]
  ] as const)('%s closes an open tunnel and sweeps what the endpoint started for it', async (_what, reason, change) => {
    const three = await caller(`three-${reason ?? 'removed'}`, 'full')
    const { tunnel } = await open(three.computer, three.ownerOn)
    const served = far.served.at(-1)!
    expect(served.node).toBe(three.onOwner)
    const sweeps = far.swept.length
    await change(three.onOwner)
    await step('tunnel_outlived_right', async () => {
      const why = await Promise.race([tunnel.closed, new Promise((resolve) => setTimeout(() => resolve('open'), 10_000))])
      // A removal closes the pairing's connections as its row goes: the caller hears either first.
      expect(reason ? [reason, 'offline'] : ['offline', 'blocked']).toContain(why)
      await eventually(() => expect(served.forced.length).toBeGreaterThan(0))
      await eventually(() => {
        const after = far.swept.slice(sweeps)
        expect(after.length).toBeGreaterThan(0)
        expect(after.at(-1)).not.toContain(three.onOwner)
      })
    })
  }, 120_000)

  it('given to somebody else with Full, closes that device’s tunnel, which the page counts first; a rename closes none, and nobody else’s closes', async () => {
    const [given, other] = [await caller('given', 'full'), await caller('other', 'full')]
    const place = (whose: unknown) => owner.dispatch('people.place', { device: given.onOwner, whose }, true)
    const ends = (whose: unknown) => owner.dispatch('people.ends', { change: { device: given.onOwner, whose } }, true)
    const theirs = await open(given.computer, given.ownerOn)
    const kept = await open(other.computer, other.ownerOn)
    const before = far.killed.length
    let keptEnded = false
    void kept.tunnel.closed.then(() => (keptEnded = true))
    const servedTheirs = far.served.at(-2)!

    const { id } = personHere(owner, given.onOwner)
    await owner.dispatch('people.change', { person: id, name: 'Kim L' }, true)
    await place(id)
    expect(servedTheirs.forced).toEqual([])
    // For each next person: the owner, then a guest.
    let mine = theirs
    for (const whose of ['me', { name: 'Sam', level: 'full' }]) {
      expect(await ends(whose)).toMatchObject({ editors: 1, terminals: 0 })
      const killed = far.killed.length
      await place(whose)
      expect(await mine.tunnel.closed).toBe('access_lost')
      expect(far.killed.slice(killed)).toContain(given.onOwner)
      expect(await ends('me')).not.toHaveProperty('editors')
      // The next person's own, and what it does not end: another connection of the same person.
      await letGo(owner, given.onOwner)
      mine = await open(given.computer, given.ownerOn)
    }
    expect(far.killed.slice(before)).not.toContain(other.onOwner)
    expect(keptEnded).toBe(false)
    kept.tunnel.close()
    mine.tunnel.close()
  }, 120_000)

  it('saying for the first time whose a device is closes nothing', async () => {
    const one = await caller('unplaced', 'full')
    const people = owner.mms.net.runtime().people
    const { db } = people as unknown as { db: { database: { exec(sql: string): void } } }
    // As a device paired before there were people.
    people.forget([one.onOwner])
    db.database.exec(`INSERT INTO net_person(id,name,level) VALUES('${one.onOwner}','','full'); INSERT INTO net_node_person(node,person) VALUES('${one.onOwner}','${one.onOwner}')`)
    people.reread()
    await letGo(owner, one.onOwner)
    const { tunnel } = await open(one.computer, one.ownerOn)
    const served = far.served.at(-1)!
    await owner.dispatch('people.place', { device: one.onOwner, whose: { name: 'Asha', level: 'full' } }, true)
    expect([served.node, served.forced]).toEqual([one.onOwner, []])
    tunnel.close()
  }, 120_000)
})
