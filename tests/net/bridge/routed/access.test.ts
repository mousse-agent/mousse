import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NetService } from '../../../../src/mms/net/NetService'
import { forbiddenReason, newId, type NodeId } from '../../../../src/shared/net'
import { routedVersions } from '../../../../src/shared/bridge/routed'
import { letThem, mine } from '../../../access/people'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function directory(prefix: string): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}
function service(profileDir = directory('net-routed-')): NetService {
  const net = new NetService({ profileDir })
  cleanups.push(() => net.shutdown())
  return net
}
const inviteText = async (a: NetService, params: Record<string, unknown> = {}) =>
  ((await a.request('bridge.invite', params)) as { invite: string }).invite

/** An authority that listens, and a way to bring other devices into its set. */
async function authority() {
  const a = service()
  await a.request('net.init', { name: 'owner', listen: true, port: 0 })
  await a.request('net.protect', { passphrase: 'test-authority-protection' })
  const self = a.runtime().identity.self()!
  const join = async (invite: string, name: string) => {
    const device = service()
    const joined = (await device.request('bridge.join', { invite, name })) as { node: NodeId }
    await vi.waitFor(
      () => expect(a.status().peers).toContainEqual({ node: joined.node, state: 'open' }),
      { timeout: 10_000 }
    )
    await vi.waitFor(
      () => expect(device.status().peers).toContainEqual({ node: self.node, state: 'open' }),
      { timeout: 10_000 }
    )
    // One of the owner's own.
    mine(a.runtime().people, joined.node)
    return { net: device, node: joined.node }
  }
  return { a, self, join }
}

/** Names the gate knows, of rows only the Bridge serves: here a stand-in does. */
const READ = 'routed.threads.list'
const TERMINAL = 'routed.pty.list'
const WRITE = 'routed.threads.rename'
const NUMBERED = 'routed.pty.write'

/** A routed row of every shape the checks tell apart, each answering with its own name. */
function registerRows(a: NetService) {
  const rpc = a.runtime().rpc
  for (const [name, method] of [
    ['read', READ],
    ['terminal', TERMINAL]
  ] as const)
    rpc.register({
      method,
      capability: 'read',
      requires: ['settings'],
      mutating: false,
      handle: async () => ({ row: name })
    })
  let writes = 0
  rpc.register({
    method: WRITE,
    capability: 'write',
    requires: ['settings'],
    mutating: true,
    handle: async () => ({ writes: ++writes })
  })
}

const call = (
  from: NetService,
  owner: NetService,
  method: string,
  idem?: string,
  id = newId('rpc')
) =>
  from
    .session(owner.runtime().identity.self()!.node)
    .rpc(method, {}, { id, ...(idem ? { idem } : {}), deadlineMs: 5000 })

/** The reason a refused call carries across the wire. */
async function refusedWith(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown as { code?: string; details?: unknown }
  )
  expect(error?.code).toBe('forbidden')
  return forbiddenReason(error?.details)
}

describe('who may call a routed method', () => {
  it('is refused to a device without Works on threads, and says so', async () => {
    const { a, join } = await authority()
    registerRows(a)
    const computer = await join(await inviteText(a), 'laptop')
    const phone = await join(await inviteText(a, { caps: ['read', 'chat', 'write'] }), 'pocket')
    expect(await call(computer.net, a, READ)).toEqual({ row: 'read' })
    expect(await refusedWith(call(phone.net, a, READ))).toBe('capability')
    // Neither the phone's reads nor its writes get through, and no write ran.
    expect(await refusedWith(call(phone.net, a, WRITE, 'w-1'))).toBe('capability')
  }, 60_000)

  it('is refused to somebody who is Off, the result of an earlier call too, and answered once they have Full', async () => {
    const { a, join } = await authority()
    registerRows(a)
    const { people } = a.runtime()
    const laptop = await join(await inviteText(a), 'laptop')
    const written = newId('rpc')
    expect(await call(laptop.net, a, WRITE, 'w-1', written)).toEqual({ writes: 1 })
    letThem(people, laptop.node, 'off')
    expect(await refusedWith(call(laptop.net, a, READ))).toBe('off')
    expect(await refusedWith(laptop.net.session(a.runtime().identity.self()!.node).rpcResult(written, { deadlineMs: 5000 }))).toBe('off')
    letThem(people, laptop.node, 'read')
    expect(await call(laptop.net, a, READ)).toEqual({ row: 'read' })
    for (const [method, idem] of [[TERMINAL], [WRITE, 'w-2']] as const) expect(await refusedWith(call(laptop.net, a, method, idem)), method).toBe('read_only')
    letThem(people, laptop.node, 'full')
    expect(await call(laptop.net, a, TERMINAL)).toEqual({ row: 'terminal' })
  }, 60_000)

  it('advertises the version of every routed method in net.info', async () => {
    const { a, join } = await authority()
    const laptop = await join(await inviteText(a), 'laptop')
    const info = (await call(laptop.net, a, 'net.info')) as { routed?: Record<string, number> }
    expect(info.routed).toEqual(routedVersions())
    expect(Object.keys(info.routed!)).toContain('queue.reorder')
    expect(Object.keys(info.routed!)).not.toContain('threads.purge')
  }, 60_000)

  it('offers a released phone its thread Browser panel where it reads it: browser.view.get, hold and tab, and send at 2', async () => {
    const { a, join } = await authority()
    const phone = await join(await inviteText(a), 'phone')
    const info = (await call(phone.net, a, 'net.info')) as { routed?: Record<string, number> }
    const routed = info.routed!
    // mousse-client `src/connection/threadPanels.ts`: the panel shows only if every row of `PANEL_ROWS.browser` is listed;
    // control needs `BROWSER_CONTROL_ROWS`, tabs `BROWSER_TAB_ROW`, focus-checked typing `browser.view.send` at 2 or later.
    const PANEL_ROWS_BROWSER = ['browser.view.get']
    const BROWSER_CONTROL_ROWS = ['browser.view.hold', 'browser.view.send']
    expect(PANEL_ROWS_BROWSER.every((row) => row in routed)).toBe(true)
    expect(BROWSER_CONTROL_ROWS.every((row) => row in routed)).toBe(true)
    expect(routed).toMatchObject({ 'browser.view.get': 1, 'browser.view.hold': 1, 'browser.view.resume': 1, 'browser.view.tab': 1, 'browser.view.send': 2 })
    // What the native browser can't do is not offered, so the phone hides it: a page's files.
    expect(routed).not.toHaveProperty('browser.view.files')
  }, 60_000)

  it('runs a numbered change outside the ledger, behind the same checks, and refuses one that takes uploads or changes nothing', async () => {
    const { a, join } = await authority()
    const applied: number[] = []
    a.runtime().rpc.register({
      method: NUMBERED,
      capability: 'write',
      requires: ['settings'],
      mutating: true,
      sequenced: true,
      handle: async (params) => {
        applied.push((params as { seq: number }).seq)
        return { ok: true }
      }
    })
    const laptop = await join(await inviteText(a), 'laptop')
    const send = (seq: number, idem?: string) =>
      laptop.net
        .session(a.runtime().identity.self()!.node)
        .rpc(
          NUMBERED,
          { seq },
          { id: newId('rpc'), ...(idem ? { idem } : {}), deadlineMs: 5000 }
        )
    // The same checks as any routed method.
    const { people } = a.runtime()
    letThem(people, laptop.node, 'read')
    expect(await refusedWith(send(1))).toBe('read_only')
    letThem(people, laptop.node, 'full')
    const ledger = () =>
      Number(
        a.runtime().db.database.prepare('SELECT count(*) AS n FROM net_executions').get()!.n
      )
    const before = ledger()
    for (const seq of [1, 2, 3]) expect(await send(seq)).toEqual({ ok: true })
    expect(applied).toEqual([1, 2, 3])
    // Nothing is recorded: no execution, so a retry of a lost reply is the caller's to send again.
    expect(ledger()).toBe(before)
    // A key would suggest a ledger that is not there.
    await expect(send(4, 'a-key')).rejects.toMatchObject({ code: 'bad_request' })
    // Off refuses it like any other.
    letThem(people, laptop.node, 'off')
    expect(await refusedWith(send(5))).toBe('off')
    expect(applied).toEqual([1, 2, 3])

    // Only a change without uploads can be numbered instead of recorded.
    const rpc = a.runtime().rpc
    const base = { capability: 'write' as const, handle: async () => ({}) }
    for (const method of [
      { ...base, method: 'routed.test.numbered.read', mutating: false, sequenced: true },
      { ...base, method: 'routed.test.numbered.upload', mutating: true, uploadEnabled: true, sequenced: true }
    ])
      expect(() => rpc.register(method), method.method).toThrow(
        expect.objectContaining({ code: 'bad_request' })
      )
  }, 60_000)
})
