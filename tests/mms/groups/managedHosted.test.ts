import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { decodeCbor, encodeCbor, type CborMap, type CborValue } from '../../../src/mms/groups/hosted/cbor'
import { HostedGroups, SpacesTransportError, type SpacesRoute } from '../../../src/mms/groups/hosted/HostedGroups'
import { childOrigin, ManagedHosted } from '../../../src/mms/groups/hosted/ManagedHosted'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'

const OP = '1'.repeat(32)
const SPACE = '2'.repeat(32)
const DEVICE = '04' + '3'.repeat(128)
const SERVER = '04' + '5'.repeat(128)
const PASS = 'ab'.repeat(40)
const GROUP = '8'.repeat(32)
const CHANNEL = '6'.repeat(32)
const CAPS = ['groups.list', 'groups.info', 'groups.channels.info', 'groups.open', 'groups.send', 'groups.create', 'groups.create.status', 'groups.pass.supply']

type Req = { id: number; op: string; input: Record<string, unknown> }
type Frame = Record<string, unknown>

/** A child that answers each request from a script: events first, then the reply. */
class Child extends EventEmitter {
  requests: Req[] = []
  constructor(private readonly answer: (req: Req) => { events?: Frame[]; result?: unknown; error?: string }) {
    super()
  }
  stdin = new Writable({
    write: (bytes: Buffer, _encoding, done) => {
      const req = JSON.parse(bytes.subarray(5).toString()) as Req
      this.requests.push(req)
      done()
      queueMicrotask(() => {
        if (req.op === 'hello') return this.out({ re: req.id, result: { version: req.input.version, capabilities: CAPS } })
        const { events = [], result, error } = this.answer(req)
        for (const event of events) this.out(event)
        this.out(error ? { re: req.id, error } : { re: req.id, result })
      })
    }
  })
  stdout = new PassThrough()
  kill = vi.fn(() => this.emit('close'))
  private out(value: unknown) {
    this.stdout.emit('data', Buffer.from(jsonFrame(value)))
  }
  ops = () => this.requests.map((r) => r.op)
}

type Posted = { route: SpacesRoute; body: CborMap }
function helper(
  options: {
    features?: string[]
    reserve?: () => never | void
    status?: () => 'missing' | 'proxy' | 'active' | void
    resolve?: (purpose: CborValue | undefined) => number
  } = {}
) {
  const posted: Posted[] = []
  const reply = (status: number, value: CborValue) => ({ status, body: encodeCbor(value) })
  return {
    posted,
    transport: {
      available: async () => true,
      linked: () => true,
      account: () => 'acct',
      features: () => options.features ?? ['plus-spaces-resolve', 'plus-spaces-issuers'],
      async post(route: SpacesRoute, body: Uint8Array) {
        posted.push({ route, body: decodeCbor(body) as CborMap })
        if (route === 'reserve') {
          options.reserve?.()
          return reply(200, new Map<number, CborValue>([[1, Buffer.from(SPACE, 'hex')], [2, 'reserved'], [3, 1], [4, 15000]]))
        }
        if (route === 'status') {
          const said = options.status?.()
          if (said === 'missing') return reply(404, new Map([[1, 'not_found']]))
          // A 404 from something in front of Plus, not Plus's own answer.
          if (said === 'proxy') return { status: 404, body: new TextEncoder().encode('<html>Not Found</html>') }
          const state = said === 'active' ? 'active' : 'reserved'
          return reply(200, new Map<number, CborValue>([[1, Buffer.from(SPACE, 'hex')], [2, state], [3, 1]]))
        }
        if (route === 'resolve') {
          const status = options.resolve?.(decodeCbor(body) instanceof Map ? (decodeCbor(body) as CborMap).get(4) : undefined) ?? 200
          if (status !== 200) return reply(status, new Map([[1, 'conflict']]))
          return reply(
            200,
            new Map<number, CborValue>([
              [1, 'wss://node.example:8443'],
              [2, Buffer.from(SERVER, 'hex')],
              [3, 1],
              [4, Buffer.from(PASS, 'hex')],
              [5, 1_900_000_000_000]
            ])
          )
        }
        return reply(404, new Map([[1, 'not_found']]))
      }
    }
  }
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function pinned(home: string, plusIssuers?: string[]) {
  mkdirSync(join(home, 'groups'), { recursive: true })
  const profile = { version: 1, profileId: '9'.repeat(32), ...(plusIssuers ? { plusIssuers } : {}) }
  writeFileSync(join(home, 'groups', 'profile.json'), JSON.stringify(profile))
}
function setup(answer: ConstructorParameters<typeof Child>[0], options?: Parameters<typeof helper>[0]) {
  const dir = mkdtempSync(join(tmpdir(), 'managed-'))
  dirs.push(dir)
  const child = new Child(answer)
  const plus = helper(options)
  const groups = new GroupService('p', dir, () => undefined, () => child, () => true, () => true)
  // A chat profile that pins Plus's issuer keys: hosted Groups are ready.
  pinned(dir, [SERVER])
  const managed = new ManagedHosted(join(dir, 'managed.json'), plus.transport, groups, dir)
  return { dir, child, plus, groups, managed }
}

/** A child that needs an initialize pass for the second create, and an open pass for its Group. */
function creationChild() {
  let initialized = false
  let open = false
  let seen = 0
  return (req: Req) => {
    if (req.op === 'groups.pass.supply') {
      if (req.input.purpose === 'initialize') initialized = true
      else open = true
      return { result: {} }
    }
    if (req.op === 'groups.create') {
      if (!initialized)
        return {
          events: [{ ev: 'pass.needed', purpose: 'initialize', creationOpId: OP }],
          result: { opId: OP, state: 'reserving', devicePublicKey: DEVICE },
          seen: seen++
        }
      return { result: { opId: OP, state: 'created', groupId: GROUP, spaceId: SPACE, memberId: '7'.repeat(32), channelId: CHANNEL } }
    }
    if (req.op === 'groups.open') {
      if (!open) return { events: [{ ev: 'pass.needed', purpose: 'open', groupId: GROUP, spaceId: SPACE }], error: 'pass_required' }
      return { result: { groupId: GROUP, channelId: CHANNEL, head: '0', messages: [] } }
    }
    return { error: 'unsupported' }
  }
}

describe('hosted Groups through the chat Group client (D3)', () => {
  it('maps the Plus wss origin to the https origin the child takes', () => {
    expect(childOrigin('wss://node.example:8443')).toBe('https://node.example:8443')
    expect(childOrigin('wss://node.example')).toBe('https://node.example')
    expect(childOrigin('https://node.example')).toBeUndefined()
    expect(childOrigin('wss://u@node.example/x')).toBeUndefined()
    // The child names hosted nodes; an IP literal is refused here too.
    expect(childOrigin('wss://192.0.2.1:8443')).toBeUndefined()
    expect(childOrigin('wss://[2001:db8::1]')).toBeUndefined()
  })

  it('creates: child create, reserve with its device key, initialize pass, child create', async () => {
    const { child, plus, managed } = setup(creationChild())
    const result = await managed.create({ target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as never)
    expect(result).toEqual({ state: 'created', groupId: GROUP, channelId: CHANNEL })
    // The real child: `reserving` with an initialize event, then `created` once the pass is supplied.
    expect(child.ops()).toEqual(['hello', 'groups.create', 'groups.pass.supply', 'groups.create'])
    const [reserve, resolve] = plus.posted.filter((p) => p.route !== 'status')
    expect(reserve.route).toBe('reserve')
    expect(Buffer.from(reserve.body.get(1) as Uint8Array).toString('hex')).toBe(OP)
    expect(Buffer.from(reserve.body.get(2) as Uint8Array).toString('hex')).toBe(DEVICE)
    expect(resolve.route).toBe('resolve')
    expect(Buffer.from(resolve.body.get(2) as Uint8Array).toString('hex')).toBe(SPACE)
    expect(Buffer.from(resolve.body.get(3) as Uint8Array).toString('hex')).toBe(DEVICE)
    expect(resolve.body.get(4)).toBe('initialize')
    expect(Buffer.from(resolve.body.get(5) as Uint8Array).toString('hex')).toBe(OP)
    const supply = child.requests.find((r) => r.op === 'groups.pass.supply')!
    expect(supply.input).toEqual({
      spaceId: SPACE,
      purpose: 'initialize',
      origin: 'https://node.example:8443',
      serverKey: SERVER,
      pass: PASS,
      expires: 1_900_000_000_000,
      creationOpId: OP
    })
    // Rule 3: nothing a window receives carries a key or a pass.
    expect(JSON.stringify(result)).not.toMatch(new RegExp(`${PASS}|${DEVICE}|${SERVER}`))
  })

  it('settles a lost reserve reply through Plus status, never a second reserve', async () => {
    let lost = true
    const { plus, managed } = setup(creationChild(), {
      reserve: () => {
        if (lost) {
          lost = false
          throw new SpacesTransportError('unavailable')
        }
      }
    })
    const result = await managed.create({ target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as never)
    expect(result).toEqual({ state: 'created', groupId: GROUP, channelId: CHANNEL })
    expect(plus.posted.map((p) => p.route)).toEqual(['reserve', 'status', 'resolve'])
  })

  it('a lost create reply is read back with groups.create.status', async () => {
    const { child, managed } = setup((req) =>
      req.op === 'groups.create.status'
        ? { result: { opId: OP, state: 'created', groupId: GROUP, spaceId: SPACE, memberId: '7'.repeat(32), channelId: CHANNEL } }
        : { error: 'unavailable' }
    )
    expect(await managed.create({ target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as never)).toEqual({ state: 'pending' })
    expect(await managed.status(OP)).toEqual({ state: 'created', groupId: GROUP, channelId: CHANNEL })
    expect(child.ops().filter((op) => op === 'groups.create')).toHaveLength(1)
  })

  it('supplies an open pass on pass_required and retries the request once', async () => {
    const { child, plus, groups, managed } = setup(creationChild())
    await managed.create({ target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as never)
    const page = await groups.call('groups.open', { groupId: GROUP, channelId: CHANNEL })
    expect(page).toMatchObject({ groupId: GROUP, head: '0' })
    expect(child.ops().slice(-3)).toEqual(['groups.open', 'groups.pass.supply', 'groups.open'])
    expect(plus.posted.at(-1)!.body.get(4)).toBe('open')
    expect(plus.posted.at(-1)!.body.has(5)).toBe(false)
    expect(JSON.stringify(page)).not.toMatch(new RegExp(`${PASS}|${SERVER}`))
  })

  it('renews early: an open event beside a result is supplied after it', async () => {
    let n = 0
    const { child, groups } = setup((req) => {
      if (req.op === 'groups.pass.supply') return { result: {} }
      return {
        events: n++ === 0 ? [{ ev: 'pass.needed', purpose: 'open', groupId: GROUP, spaceId: SPACE }] : [],
        result: { groups: [] }
      }
    })
    // Seed the journal so the broker knows the device for this Space.
    const dir = (groups as unknown as { home: string }).home
    const { atomicWriteFileSync } = await import('../../../src/mms/data/AtomicFs')
    atomicWriteFileSync(join(dir, 'managed.json'), JSON.stringify({ v: 1, creations: { [OP]: { name: 'A', displayName: 'M', devicePublicKey: DEVICE, spaceId: SPACE, state: 'created', groupId: GROUP, channelId: CHANNEL } } }))
    expect(await groups.call('groups.list', {})).toEqual({ groups: [] })
    await vi.waitFor(() => expect(child.ops()).toContain('groups.pass.supply'))
  })

  it('a pass_required with no pass to give fails with that code and no event details', async () => {
    const { groups } = setup(() => ({ events: [{ ev: 'pass.needed', purpose: 'open', groupId: GROUP, spaceId: SPACE }], error: 'pass_required' }))
    await expect(groups.call('groups.open', { groupId: GROUP, channelId: CHANNEL })).rejects.toMatchObject({ code: 'pass_required' })
  })

  it('an older helper without plus-spaces-issuers keeps the HTTPS hosted client', async () => {
    const { dir, child, plus, groups } = setup(creationChild(), { features: ['plus-spaces-resolve'] })
    const managed = new ManagedHosted(join(dir, 'managed.json'), plus.transport, groups)
    expect(await managed.on()).toBe(false)
    const vault = new Map<string, string>()
    const legacy = new HostedGroups('p', join(dir, 'hosted.json'), { get: (k) => vault.get(k), set: (k, v) => (v ? vault.set(k, v) : vault.delete(k)) }, plus.transport)
    legacy.useManaged(managed)
    await legacy.create({ target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as never)
    expect(plus.posted.map((p) => p.route)).toEqual(['group'])
    expect(child.ops()).not.toContain('groups.create')
  })

  it('with both features and the managed ops, a new hosted create goes to the child', async () => {
    const { dir, child, plus, managed } = setup(creationChild())
    expect(await managed.on()).toBe(true)
    const vault = new Map<string, string>()
    const legacy = new HostedGroups('p', join(dir, 'hosted.json'), { get: (k) => vault.get(k), set: (k, v) => (v ? vault.set(k, v) : vault.delete(k)) }, plus.transport)
    legacy.useManaged(managed)
    expect(await legacy.create({ target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as never)).toEqual({
      state: 'created',
      groupId: GROUP,
      channelId: CHANNEL
    })
    expect(plus.posted.map((p) => p.route)).not.toContain('group')
    expect(child.ops()).toContain('groups.create')
    expect(vault.size).toBe(0)
  })

  it('a passed-through helper hello keeps both Spaces features (real feature filter)', async () => {
    const { EngineHelper } = await import('../../../src/mms/netEngine/helper/connections')
    const { engineSpacesTransport } = await import('../../../src/mms/groups/hosted/engineTransport')
    const channel = { onEvent: () => undefined, onClose: () => undefined } as never
    const real = new EngineHelper(channel, { peers: {} as never, attach: async () => undefined, name: () => 'x' })
    real.info = { proto: [1, 2], features: ['account-access', 'plus-spaces-resolve', 'plus-spaces-issuers', 'unknown-x'] }
    const transport = engineSpacesTransport({ currentHelper: () => real as never, plus: { linked: () => true, view: () => ({}) } })
    expect(transport.features?.()).toEqual(expect.arrayContaining(['plus-spaces-resolve', 'plus-spaces-issuers']))
    expect(transport.features?.()).not.toContain('unknown-x')
  })

  it('recovers an initialize that may have committed: Plus refuses open while reserved, so initialize is supplied', async () => {
    const supplied: unknown[] = []
    const { dir, plus, groups } = setup((req) => {
      if (req.op === 'groups.pass.supply') {
        supplied.push(req.input.purpose)
        return { result: {} }
      }
      if (supplied.length)
        return { result: { opId: OP, state: 'created', groupId: GROUP, spaceId: SPACE, memberId: '7'.repeat(32), channelId: CHANNEL } }
      return { events: [{ ev: 'pass.needed', purpose: 'open', creationOpId: OP, spaceId: SPACE }], error: 'pass_required' }
    }, { resolve: (purpose) => (purpose === 'open' ? 409 : 200) })
    const { atomicWriteFileSync } = await import('../../../src/mms/data/AtomicFs')
    atomicWriteFileSync(join(dir, 'r.json'), JSON.stringify({ v: 1, creations: { [OP]: { name: 'Atlas', displayName: 'Mina', devicePublicKey: DEVICE, spaceId: SPACE, state: 'reserving' } } }))
    const managed = new ManagedHosted(join(dir, 'r.json'), plus.transport, groups)
    // The child's `open` event for the creation arrives on a status read after a restart.
    expect(await managed.status(OP)).toMatchObject({ state: 'created' })
    expect(supplied).toEqual(['initialize'])
    expect(plus.posted.filter((p) => p.route === 'resolve').map((p) => p.body.get(4))).toEqual(['open', 'initialize'])
  })

  it('a repeated create after a lost reserve and a lost status asks status before resending reserve', async () => {
    let reserveLost = true
    let statusLost = true
    const { plus, managed } = setup(creationChild(), {
      reserve: () => {
        if (reserveLost) {
          reserveLost = false
          throw new SpacesTransportError('unavailable')
        }
      },
      status: () => {
        if (statusLost) {
          statusLost = false
          throw new SpacesTransportError('unavailable')
        }
      }
    })
    const request = { target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as never
    expect(await managed.create(request)).toEqual({ state: 'pending' })
    expect(await managed.create(request)).toMatchObject({ state: 'created' })
    const routes = plus.posted.map((p) => p.route)
    expect(routes.slice(0, 3)).toEqual(['reserve', 'status', 'status'])
    expect(routes.filter((r) => r === 'reserve')).toHaveLength(1)
  })

  it('a resent reserve carries the same bytes, and only after status said Plus never saw it', async () => {
    let first = true
    let statusCalls = 0
    const { plus, managed } = setup(creationChild(), {
      reserve: () => {
        if (first) {
          first = false
          throw new SpacesTransportError('unavailable')
        }
      },
      status: () => {
        if (statusCalls++ === 0) throw new SpacesTransportError('unavailable')
        return 'missing'
      }
    })
    const request = { target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as never
    expect(await managed.create(request)).toEqual({ state: 'pending' })
    expect(await managed.create(request)).toMatchObject({ state: 'created' })
    expect(plus.posted.map((p) => p.route).slice(0, 4)).toEqual(['reserve', 'status', 'status', 'reserve'])
    const [a, b] = plus.posted.filter((p) => p.route === 'reserve').map((p) => Buffer.from(encodeCbor(p.body)).toString('hex'))
    expect(b).toBe(a)
  })

  it('keeps no pass, bearer or private key in the journal or the log', async () => {
    const warn = vi.spyOn(console, 'warn')
    const log = vi.spyOn(console, 'log')
    const { dir, managed, groups } = setup(creationChild())
    await managed.create({ target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as never)
    await groups.call('groups.open', { groupId: GROUP, channelId: CHANNEL })
    const journal = readFileSync(join(dir, 'managed.json'), 'utf8')
    expect(journal).not.toContain(PASS)
    expect(journal).not.toMatch(/bearer|token|private|secret|pass"/iu)
    for (const call of [...warn.mock.calls, ...log.mock.calls]) expect(String(call)).not.toContain(PASS)
    warn.mockRestore()
    log.mockRestore()
  })

  it('initialize committed but the child lost its receipt: Plus says active, so an open pass finishes the create', async () => {
    const purposes: unknown[] = []
    let opened = false
    const { dir, plus, groups } = setup(
      (req) => {
        if (req.op === 'groups.pass.supply') {
          purposes.push(req.input.purpose)
          if (req.input.purpose === 'open') opened = true
          return { result: {} }
        }
        // The pinned child: status and create answer `reserving` with no event until it can open the Space.
        if (!opened) return { result: { opId: OP, state: 'reserving', devicePublicKey: DEVICE } }
        return { result: { opId: OP, state: 'created', groupId: GROUP, spaceId: SPACE, memberId: '7'.repeat(32), channelId: CHANNEL } }
      },
      { status: () => 'active', resolve: (purpose) => (purpose === 'initialize' ? 409 : 200) }
    )
    const { atomicWriteFileSync } = await import('../../../src/mms/data/AtomicFs')
    atomicWriteFileSync(join(dir, 'a.json'), JSON.stringify({ v: 1, creations: { [OP]: { name: 'Atlas', displayName: 'Mina', devicePublicKey: DEVICE, spaceId: SPACE, reserveSent: true, state: 'reserving' } } }))
    const managed = new ManagedHosted(join(dir, 'a.json'), plus.transport, groups)
    expect(await managed.status(OP)).toEqual({ state: 'retry' })
    expect(await managed.create({ target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as never)).toEqual({
      state: 'created',
      groupId: GROUP,
      channelId: CHANNEL
    })
    expect(purposes).toEqual(['open'])
    expect(plus.posted.filter((p) => p.route === 'resolve').map((p) => p.body.get(4))).toEqual(['open'])
  })

  it('a 404 that is not Plus\'s own not_found leaves a lost reserve uncertain: no resend', async () => {
    let first = true
    const { plus, managed } = setup(creationChild(), {
      reserve: () => {
        if (first) {
          first = false
          throw new SpacesTransportError('unavailable')
        }
      },
      status: () => 'proxy'
    })
    const request = { target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as never
    expect(await managed.create(request)).toEqual({ state: 'pending' })
    expect(await managed.create(request)).toEqual({ state: 'pending' })
    expect(plus.posted.filter((p) => p.route === 'reserve')).toHaveLength(1)
  })

  it('a private profile with no Plus issuer pins keeps new hosted creates on HTTPS, before claiming the opId', async () => {
    const { dir, child, plus, managed } = setup(creationChild())
    pinned(dir) // a private-server profile: no plusIssuers
    expect(await managed.on()).toBe(false)
    const vault = new Map<string, string>()
    const legacy = new HostedGroups('p', join(dir, 'hosted.json'), { get: (k) => vault.get(k), set: (k, v) => (v ? vault.set(k, v) : vault.delete(k)) }, plus.transport)
    legacy.useManaged(managed)
    await legacy.create({ target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as never)
    expect(plus.posted.map((p) => p.route)).toEqual(['group'])
    expect(child.ops()).not.toContain('groups.create')
    expect(managed.owns(OP)).toBe(false)
  })

  it('an opId the child path already holds stays there even when the pins go away (Rule 4)', async () => {
    const { dir, plus, managed } = setup(creationChild())
    const request = { target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as never
    const vault = new Map<string, string>()
    const legacy = new HostedGroups('p', join(dir, 'hosted.json'), { get: (k) => vault.get(k), set: (k, v) => (v ? vault.set(k, v) : vault.delete(k)) }, plus.transport)
    legacy.useManaged(managed)
    expect(await legacy.create(request)).toMatchObject({ state: 'created' })
    pinned(dir)
    expect(await legacy.create(request)).toMatchObject({ state: 'created' })
    expect(plus.posted.map((p) => p.route)).not.toContain('group')
  })
})
