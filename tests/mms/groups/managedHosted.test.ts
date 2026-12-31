import { createECDH, createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { decodeCbor, encodeCbor, type CborMap, type CborValue } from '../../../src/mms/groups/hosted/cbor'
import { HostedGroups, SpacesTransportError, type SpacesRoute } from '../../../src/mms/groups/hosted/HostedGroups'
import { hostedCall } from '../../../src/mms/groups/hosted/methods'
import { provisionEmptyProfile, provisionHostedProfile, publishExclusive } from '../../../src/mms/groups/pipe'
import { childOrigin, ManagedHosted, readIssuers, UNREAD_GROUP_NAME } from '../../../src/mms/groups/hosted/ManagedHosted'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { wireMessage, wirePage } from '../../fixtures/groups/messages'

const OP = '1'.repeat(32)
const SPACE = '2'.repeat(32)
const DEVICE = '04' + '3'.repeat(128)
const SERVER = '04' + '5'.repeat(128)
const PASS = 'ab'.repeat(40)
/** A real P-256 point, as Plus's issuer keys are. */
const ISSUER = createECDH('prime256v1').generateKeys('hex', 'uncompressed')
const GROUP = '8'.repeat(32)
const CHANNEL = '6'.repeat(32)
const CAPS = [
  'groups.list',
  'groups.info',
  'groups.channels.info',
  'groups.open',
  'groups.send',
  'groups.join',
  'groups.create',
  'groups.create.status',
  'groups.pass.supply',
  'groups.issuers.set',
  'groups.bots.remove',
  'groups.bots.pending'
]

type Req = { id: number; op: string; input: Record<string, unknown> }
type Frame = Record<string, unknown>

/** A child that answers each request from a script: events first, then the reply. */
class Child extends EventEmitter {
  requests: Req[] = []
  constructor(
    private readonly answer: (req: Req) => { events?: Frame[]; result?: unknown; error?: string },
    private readonly capabilities = CAPS,
    /** What an answer waits for, if anything: a promise that never settles is a request never answered. */
    private readonly before: (op: string) => Promise<unknown> | undefined = () => undefined
  ) {
    super()
  }
  stdin = new Writable({
    write: (bytes: Buffer, _encoding, done) => {
      const req = JSON.parse(bytes.subarray(5).toString()) as Req
      this.requests.push(req)
      done()
      queueMicrotask(async () => {
        const wait = this.before(req.op)
        if (wait) await wait
        if (req.op === 'hello') return this.out({ re: req.id, result: { version: req.input.version, capabilities: this.capabilities } })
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
function setup(answer: ConstructorParameters<typeof Child>[0], options?: Parameters<typeof helper>[0], caps = CAPS) {
  const dir = mkdtempSync(join(tmpdir(), 'managed-'))
  dirs.push(dir)
  const child = new Child(answer, caps)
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
      return { result: wirePage({ groupId: GROUP, channelId: CHANNEL }, []) }
    }
    return { error: 'unsupported' }
  }
}

describe('hosted Groups through the chat Group client (D3)', () => {
  it('reports account quota independently of the membership limit', async () => {
    const { managed, plus } = setup(creationChild())
    vi.spyOn(plus.transport, 'post').mockResolvedValueOnce({status:200, body:encodeCbor(new Map([[1,2],[2,60]]))})
    expect(await managed.usage()).toEqual({used:2,limit:60})
  })

  it('keeps the same reservation while staging and waits for confirmed cancellation', async () => {
    const { managed, plus } = setup(creationChild(), {resolve: () => 409})
    const request = {target:'hosted',opId:OP,name:'Atlas',displayName:'Mina'} as const
    vi.useFakeTimers()
    try {
      const started = managed.create(request)
      await vi.runAllTimersAsync()
      expect(await started).toEqual({state:'pending'})
    } finally { vi.useRealTimers() }
    const reply = (state:string) => ({status:200,body:encodeCbor(new Map<number,CborValue>([[1,Buffer.from(SPACE,'hex')],[2,state]]))})
    const post = vi.spyOn(plus.transport,'post').mockResolvedValueOnce(reply('cancelling')).mockResolvedValueOnce(reply('cancelled'))
    expect(await managed.cancel(OP)).toEqual({state:'cancelling'})
    expect(await managed.create(request)).toEqual({state:'failed',errorCode:'cancelled'})
    expect(post.mock.calls.map(([,body]) => (decodeCbor(body) as CborMap).get(2))).toEqual(['cancel','cancel'])
  })

  it('makes nothing when a cancel arrives before its create, also after a restart', async () => {
    const { managed, plus, groups, dir } = setup(creationChild())
    const hosted = (creator: ManagedHosted) => new HostedGroups('p', plus.transport, () => 'Mina', creator)
    expect(await hosted(managed).cancel(OP)).toEqual({state:'cancelled'})
    const reopened = hosted(new ManagedHosted(join(dir, 'managed.json'), plus.transport, groups, dir))
    expect(await reopened.create({target:'hosted',opId:OP,name:'Atlas',displayName:'Mina'})).toEqual({state:'failed',errorCode:'cancelled'})
    expect(await reopened.status(OP)).toEqual({state:'failed',errorCode:'cancelled'})
    expect(plus.posted.filter(({route}) => route === 'reserve')).toEqual([])
  })

  it('replays only cancellation after both reserve and cancel lose their replies', async () => {
    const { managed, plus, groups, dir } = setup(creationChild(), {
      reserve: () => { throw new Error('offline') }, status: () => 'proxy'
    })
    const request = {target:'hosted',opId:OP,name:'Atlas',displayName:'Mina'} as const
    expect(await managed.create(request)).toEqual({state:'pending'})
    expect(await managed.cancel(OP)).toEqual({state:'cancelling'})
    const reopened = new ManagedHosted(join(dir, 'managed.json'), plus.transport, groups, dir)
    const post = vi.spyOn(plus.transport, 'post').mockResolvedValueOnce({status:404,body:encodeCbor(new Map([[1,'not_found']]))})
    expect(await reopened.create(request)).toEqual({state:'failed',errorCode:'cancelled'})
    expect((decodeCbor(post.mock.calls[0][1]) as CborMap).get(2)).toBe('cancel')
  })

  // The client's list with one hosted Group it has no pass for, as mousse-spaces answers it.
  const listing = (req: Req) => {
    if (req.op === 'groups.pass.supply') return { result: {} }
    const { unreachable } = req.input as { unreachable?: { groupId: string; code: string } }
    if (!unreachable)
      return { events: [{ ev: 'pass.needed', purpose: 'open', groupId: GROUP, spaceId: SPACE, devicePublicKey: DEVICE }], error: 'pass_required' }
    const row = { groupId: GROUP, name: 'Atlas', unreachable: unreachable.code, channels: [] }
    return { result: { groups: unreachable.code === 'not_found' ? [] : [row], next: GROUP } }
  }
  it.each([
    [404, 'not_found', []],
    [503, 'no_capacity', ['no_capacity']],
    [503, 'issuer_not_ready', ['issuer_not_ready']],
    [409, 'conflict', ['conflict']],
    [402, 'not_plus', ['not_plus']],
    [500, 'internal', ['internal']],
    // Plus gives a pass and the node refuses it.
    [200, '', ['access_denied']]
  ])('goes on to the other Groups when Plus answers %s %s for one', async (status, code, listed) => {
    const { groups, plus, dir } = setup(listing)
    if (status !== 200) vi.spyOn(plus.transport, 'post').mockResolvedValue({ status, body: encodeCbor(new Map([[1, code]])) })
    const page = await groups.call('groups.list', {})
    expect(page.next).toBe(GROUP)
    expect(page.groups.map((g) => g.unreachable)).toEqual(listed)
    // What cannot be read does not show that this device joined it.
    expect(existsSync(join(dir, 'managed.json')) ? readFileSync(join(dir, 'managed.json'), 'utf8') : '').not.toContain('joined')
  })
  it.each([
    ['no answer', () => Promise.reject(new SpacesTransportError('unreachable')), 'pass_required'],
    ['a refused sign-in', async () => ({ status: 401, body: encodeCbor(new Map([[1, 'unauthorized']])) }), 'access_denied']
  ])('fails the list on %s, which concerns every Group', async (_what, post, code) => {
    const { groups, plus } = setup(listing)
    vi.spyOn(plus.transport, 'post').mockImplementation(post)
    await expect(groups.call('groups.list', {})).rejects.toMatchObject({ code })
  })

  it('goes on with a create once Plus says the Group is prepared, and asks nothing meanwhile', async () => {
    const child = creationChild()
    let ready = false
    let asked = 0
    const { managed } = setup(child, { resolve: () => (asked++, ready ? 200 : 409) })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      managed.heardFromPlus({ live: true, seq: 1 })
      await vi.advanceTimersByTimeAsync(10)
      const request = { target: 'hosted' as const, opId: OP, name: 'Atlas', displayName: 'Mina' }
      const making = managed.create(request)
      await vi.waitFor(() => expect(asked).toBe(1))
      await vi.advanceTimersByTimeAsync(5_000)
      expect(asked).toBe(1)
      // A word about something else: one more look, and it waits on.
      managed.heardFromPlus({ live: true, seq: 2 })
      await vi.waitFor(() => expect(asked).toBe(2))
      await vi.advanceTimersByTimeAsync(3_000)
      ready = true
      managed.heardFromPlus({ live: true, seq: 3 })
      expect((await making).state).toBe('created')
      expect(asked).toBe(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('answers pending when Plus does not say it in time or cannot say it, and has the windows go on at its next word', async () => {
    const child = creationChild()
    let asked = 0
    const { managed, groups } = setup(child, { resolve: () => (asked++, 409) })
    const relist = vi.spyOn(groups, 'relist')
    const request = { target: 'hosted' as const, opId: OP, name: 'Atlas', displayName: 'Mina' }
    // No stream: at once.
    expect((await managed.create(request)).state).toBe('pending')
    expect(asked).toBe(1)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      managed.heardFromPlus({ live: true, seq: 1 })
      await vi.advanceTimersByTimeAsync(10)
      const making = managed.create(request)
      await vi.waitFor(() => expect(asked).toBe(2))
      await vi.advanceTimersByTimeAsync(10_000)
      expect((await making).state).toBe('pending')
      await vi.advanceTimersByTimeAsync(24 * 3_600_000)
      expect(asked).toBe(2)
      // Lost and back with the same number: the answer that was missing may be there now.
      relist.mockClear()
      managed.heardFromPlus({ live: false })
      managed.heardFromPlus({ live: true, seq: 1 })
      await vi.waitFor(() => expect(relist).toHaveBeenCalledTimes(1))
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not look again after the time of a create is over, although Plus said something meanwhile', async () => {
    let asked = 0
    const { managed, plus } = setup(creationChild(), { resolve: () => (asked++, 409) })
    let release = () => undefined as void
    const held = new Promise<void>((resolve) => (release = resolve))
    const post = plus.transport.post
    plus.transport.post = async (route, body) => {
      const reply = await post(route, body)
      if (route === 'resolve') await held
      return reply
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      managed.heardFromPlus({ live: true, seq: 1 })
      await vi.advanceTimersByTimeAsync(10)
      const making = managed.create({ target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' })
      await vi.waitFor(() => expect(asked).toBe(1))
      managed.heardFromPlus({ live: true, seq: 2 })
      await vi.advanceTimersByTimeAsync(10_000)
      release()
      await vi.advanceTimersByTimeAsync(10)
      expect(asked).toBe(1)
      expect((await making).state).toBe('pending')
    } finally {
      managed.dispose()
      vi.useRealTimers()
    }
  })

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
    let first = true
    const { child, managed } = setup((req) =>
      req.op === 'groups.create' && first
        ? (first = false, { result: { opId: OP, state: 'reserving', devicePublicKey: DEVICE } })
        : req.op === 'groups.pass.supply' ? { result: { state: 'ready' } }
        : req.op === 'groups.create.status'
        ? { result: { opId: OP, state: 'created', groupId: GROUP, spaceId: SPACE, memberId: '7'.repeat(32), channelId: CHANNEL } }
        : { error: 'unavailable' }
    )
    expect(await managed.create({ target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as never)).toEqual({ state: 'pending' })
    expect(await managed.status(OP)).toEqual({ state: 'created', groupId: GROUP, channelId: CHANNEL })
    expect(child.ops().filter((op) => op === 'groups.create')).toHaveLength(2)
  })

  it.each(['trust_failed', 'access_denied'])('says %s instead of pending, and keeps the operation for another try', async (code) => {
    const answer = creationChild()
    let refused = true
    const { plus, managed } = setup((req) => (refused && req.op === 'groups.pass.supply' ? { error: code } : answer(req)))
    const request = { target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as never
    expect(await managed.create(request)).toEqual({ state: 'failed', errorCode: code })
    expect(await managed.status(OP)).toEqual({ state: 'retry' })
    refused = false
    expect(await managed.create(request)).toEqual({ state: 'created', groupId: GROUP, channelId: CHANNEL })
    expect(plus.posted.filter((p) => p.route === 'reserve')).toHaveLength(1)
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

  it('joins a hosted Group: a join pass bound to the child key and invitation, supplied under the join operation', async () => {
    const JOIN = 'e'.repeat(32)
    const INVITE = 'f'.repeat(32)
    const APPLICANT = '04' + '4'.repeat(128)
    let supplied = false
    const { child, plus, groups } = setup((req) => {
      if (req.op === 'groups.pass.supply') return (supplied = true), { result: {} }
      if (req.op !== 'groups.join') return { error: 'unsupported' }
      if (!supplied)
        return {
          events: [{ ev: 'pass.needed', purpose: 'join', joinOpId: JOIN, spaceId: SPACE, devicePublicKey: APPLICANT, inviteId: INVITE }],
          error: 'pass_required'
        }
      return { result: { operationId: JOIN, state: 'pending', comparison: 'ab12', expires: 42 } }
    })
    const result = await groups.call('groups.join', { operationId: JOIN, locator: 'mousse://join', displayName: 'Mina' })
    expect(result).toEqual({ operationId: JOIN, state: 'pending', comparison: 'ab12', expires: 42 })
    const resolve = plus.posted.find((p) => p.route === 'resolve')!.body
    expect(resolve.get(4)).toBe('join')
    expect(Buffer.from(resolve.get(3) as Uint8Array).toString('hex')).toBe(APPLICANT)
    expect(Buffer.from(resolve.get(7) as Uint8Array).toString('hex')).toBe(INVITE)
    expect(resolve.has(5)).toBe(false)
    const supply = child.requests.find((r) => r.op === 'groups.pass.supply')!.input
    expect(supply).toMatchObject({ spaceId: SPACE, purpose: 'join', joinOpId: JOIN, pass: PASS })
    expect(supply).not.toHaveProperty('creationOpId')
  })

  it('recovers an approved hosted join with an open pass when Plus answers conflict to the join pass', async () => {
    const JOIN = 'e'.repeat(32)
    const INVITE = 'f'.repeat(32)
    const APPLICANT = '04' + '4'.repeat(128)
    let supplied = false
    const { child, plus, groups } = setup(
      (req) => {
        if (req.op === 'groups.pass.supply') return (supplied = true), { result: {} }
        if (req.op !== 'groups.join') return { error: 'unsupported' }
        if (!supplied)
          return {
            events: [{ ev: 'pass.needed', purpose: 'join', joinOpId: JOIN, spaceId: SPACE, devicePublicKey: APPLICANT, inviteId: INVITE }],
            error: 'pass_required'
          }
        return { result: { operationId: JOIN, state: 'joined', groupId: GROUP, memberId: '7'.repeat(32), channelId: CHANNEL } }
      },
      { resolve: (purpose) => (purpose === 'join' ? 409 : 200) }
    )
    const result = await groups.call('groups.join', { operationId: JOIN, locator: 'mousse://join', displayName: 'Mina' })
    expect(result).toEqual({ operationId: JOIN, state: 'joined', groupId: GROUP, memberId: '7'.repeat(32), channelId: CHANNEL })
    const resolves = plus.posted.filter((p) => p.route === 'resolve')
    expect(resolves.map((p) => p.body.get(4))).toEqual(['join', 'open'])
    expect(resolves[1].body.has(7)).toBe(false)
    expect(Buffer.from(resolves[1].body.get(3) as Uint8Array).toString('hex')).toBe(APPLICANT)
    expect(child.requests.find((r) => r.op === 'groups.pass.supply')!.input).toMatchObject({
      spaceId: SPACE,
      purpose: 'open',
      joinOpId: JOIN,
      pass: PASS
    })
  })

  it('opens a joined Group with an open pass for the key the child names, with no creation in the journal', async () => {
    const MEMBER = '04' + '4'.repeat(128)
    let supplied = false
    const { child, plus, groups } = setup((req) => {
      if (req.op === 'groups.pass.supply') return (supplied = true), { result: {} }
      if (!supplied)
        return { events: [{ ev: 'pass.needed', purpose: 'open', groupId: GROUP, spaceId: SPACE, devicePublicKey: MEMBER }], error: 'pass_required' }
      return { result: wirePage({ groupId: GROUP, channelId: CHANNEL }, []) }
    })
    await expect(groups.call('groups.open', { groupId: GROUP, channelId: CHANNEL })).resolves.toMatchObject({ head: '0' })
    const resolve = plus.posted.find((p) => p.route === 'resolve')!.body
    expect(resolve.get(4)).toBe('open')
    expect(Buffer.from(resolve.get(3) as Uint8Array).toString('hex')).toBe(MEMBER)
    expect(resolve.has(7)).toBe(false)
    expect(child.requests.find((r) => r.op === 'groups.pass.supply')!.input).not.toHaveProperty('joinOpId')
  })

  it.each([
    ['a join without its invitation', { purpose: 'join', joinOpId: 'e'.repeat(32), spaceId: SPACE, devicePublicKey: DEVICE }],
    ['a join without its key', { purpose: 'join', joinOpId: 'e'.repeat(32), spaceId: SPACE, inviteId: 'f'.repeat(32) }],
    ['a join open without its key', { purpose: 'open', joinOpId: 'e'.repeat(32), spaceId: SPACE }],
    ['an open with an invitation', { purpose: 'open', spaceId: SPACE, devicePublicKey: DEVICE, inviteId: 'f'.repeat(32) }],
    ['a creation open with a member key', { purpose: 'open', creationOpId: OP, spaceId: SPACE, devicePublicKey: DEVICE }]
  ])('asks Plus for nothing on %s', async (_name, event) => {
    const { plus, groups } = setup(() => ({ events: [{ ev: 'pass.needed', ...event }], error: 'pass_required' }))
    await expect(groups.call('groups.open', { groupId: GROUP, channelId: CHANNEL })).rejects.toMatchObject({ code: 'pass_required' })
    expect(plus.posted.filter((p) => p.route === 'resolve')).toEqual([])
  })

  it('a pass_required with no pass to give fails with that code and no event details', async () => {
    const { groups } = setup(() => ({ events: [{ ev: 'pass.needed', purpose: 'open', groupId: GROUP, spaceId: SPACE }], error: 'pass_required' }))
    await expect(groups.call('groups.open', { groupId: GROUP, channelId: CHANNEL })).rejects.toMatchObject({ code: 'pass_required' })
  })

  it('with the managed ops, a new hosted create goes to the child', async () => {
    const { dir, child, plus, managed } = setup(creationChild())
    expect(await managed.on()).toBe(true)
    const legacy = new HostedGroups('p', plus.transport, () => 'Mina', managed)
    expect(await legacy.create({ target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as never)).toEqual({
      state: 'created',
      groupId: GROUP,
      channelId: CHANNEL
    })
    expect(child.ops()).toContain('groups.create')
  })

  it('writes a hosted-only chat profile once, with only the issuer keys', () => {
    const home = mkdtempSync(join(tmpdir(), 'home-'))
    dirs.push(home)
    expect(provisionHostedProfile(home, ['bad'])).toBe(false)
    expect(provisionHostedProfile(home, [SERVER])).toBe(true)
    const profile = JSON.parse(readFileSync(join(home, 'groups', 'profile.json'), 'utf8'))
    expect(Object.keys(profile).sort()).toEqual(['plusIssuers', 'profileId', 'version'])
    expect(profile).toMatchObject({ version: 1, plusIssuers: [SERVER] })
    expect(profile.profileId).toMatch(/^[0-9a-f]{32}$/u)
    expect(provisionHostedProfile(home, [DEVICE])).toBe(false)
  })

  it('refreshes the issuer keys once when the child refuses a pass as invalid', async () => {
    let pinned = false
    const { dir, child, plus, groups } = setup((req) => {
      if (req.op === 'groups.issuers.set') {
        pinned = true
        return { result: { generation: req.input.generation } }
      }
      if (req.op === 'groups.pass.supply') return pinned ? { result: {} } : { error: 'pass_invalid' }
      if (!pinned) return { events: [{ ev: 'pass.needed', purpose: 'open', groupId: GROUP, spaceId: SPACE }], error: 'pass_required' }
      return { result: wirePage({ groupId: GROUP, channelId: CHANNEL }, []) }
    })
    const { atomicWriteFileSync } = await import('../../../src/mms/data/AtomicFs')
    atomicWriteFileSync(join(dir, 'm2.json'), JSON.stringify({ v: 1, creations: { [OP]: { name: 'A', displayName: 'M', devicePublicKey: DEVICE, spaceId: SPACE, state: 'created', groupId: GROUP, channelId: CHANNEL } } }))
    new ManagedHosted(join(dir, 'm2.json'), plus.transport, groups, dir, async () => ({ generation: 4, issuers: [SERVER] }))
    await groups.call('groups.open', { groupId: GROUP, channelId: CHANNEL })
    expect(child.ops().slice(1)).toEqual(['groups.open', 'groups.pass.supply', 'groups.issuers.set', 'groups.pass.supply', 'groups.open'])
    expect(child.requests.find((r) => r.op === 'groups.issuers.set')!.input).toEqual({ issuers: [SERVER], generation: 4 })
    expect(JSON.parse(readFileSync(join(dir, 'm2.json'), 'utf8')).issuerGeneration).toBe(4)
  })

  it('reads the issuer keys from the helper route issuers', async () => {
    const posted: SpacesRoute[] = []
    const keyId = Buffer.alloc(8, 9)
    const transport = {
      ...helper().transport,
      async post(route: SpacesRoute) {
        posted.push(route)
        return {
          status: 200,
          body: encodeCbor(
            new Map<number, CborValue>([
              [1, 7],
              [2, [new Map<number, CborValue>([[1, keyId], [2, Buffer.from(ISSUER, 'hex')]])]],
              [3, 1_900_000_000_000]
            ])
          )
        }
      }
    }
    expect(await readIssuers(transport)).toEqual({ generation: 7, issuers: [ISSUER], expires: 1_900_000_000_000 })
    expect(posted).toEqual(['issuers'])
  })

  it('refuses a malformed issuers reply', async () => {
    const transport = {
      ...helper().transport,
      post: async () => ({ status: 200, body: encodeCbor(new Map<number, CborValue>([[1, 1], [2, [Buffer.alloc(65)]]])) })
    }
    await expect(readIssuers(transport)).rejects.toBeTruthy()
  })

  it('provisions a hosted-only profile atomically and pushes the keys under the Plus generation', async () => {
    const home = mkdtempSync(join(tmpdir(), 'home-'))
    dirs.push(home)
    const child = new Child((req) =>
      req.op === 'groups.issuers.set' ? { result: { generation: req.input.generation } } : { error: 'unsupported' }
    )
    const plus = helper()
    const groups = new GroupService('p', home, () => undefined, () => child, () => true, () => true, () => 2)
    const managed = new ManagedHosted(join(home, 'groups', 'managed.json'), plus.transport, groups, home, async () => ({
      generation: 3,
      issuers: [SERVER]
    }))
    expect(await managed.on()).toBe(true)
    const profile = JSON.parse(readFileSync(join(home, 'groups', 'profile.json'), 'utf8'))
    expect(profile).toMatchObject({ version: 1, plusIssuers: [SERVER] })
    expect(child.requests.find((r) => r.op === 'groups.issuers.set')!.input).toEqual({ issuers: [SERVER], generation: 3 })
    // The same generation is not pushed again.
    await managed.on()
    expect(child.ops().filter((op) => op === 'groups.issuers.set')).toHaveLength(1)
  })

  it('opens without a trusted server and later acknowledges Plus issuers without replacing the profile', async () => {
    const home = mkdtempSync(join(tmpdir(), 'empty-groups-'))
    dirs.push(home)
    expect(provisionEmptyProfile(home)).toBe(true)
    const path = join(home, 'groups', 'profile.json')
    const original = readFileSync(path, 'utf8')
    expect(JSON.parse(original)).toEqual({ version: 1, profileId: expect.stringMatching(/^[a-f0-9]{32}$/) })
    expect(provisionEmptyProfile(home)).toBe(false)
    const child = new Child(req => req.op === 'groups.issuers.set'
      ? { result: { generation: req.input.generation } } : { error: 'unsupported' })
    const groups = new GroupService('p', home, () => undefined, () => child, () => true)
    const managed = new ManagedHosted(join(home, 'groups', 'managed.json'), helper().transport, groups, home,
      async () => ({ generation: 3, issuers: [SERVER] }))
    expect(await managed.on()).toBe(true)
    expect(child.requests.find(row => row.op === 'groups.issuers.set')?.input).toEqual({ issuers: [SERVER], generation: 3 })
    expect(readFileSync(path, 'utf8')).toBe(original)
  })

  it('offers invitations on a loopback profile only once the client acknowledges the Plus keys', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mixed-'))
    dirs.push(home)
    mkdirSync(join(home, 'groups'))
    writeFileSync(join(home, 'groups', 'profile.json'), JSON.stringify({ version: 1, address: '127.0.0.1:8443' }))
    let generation = 1
    const child = new Child((req) => {
      if (req.op === 'groups.list') return { result: { groups: [] } }
      return { result: { generation } }
    }, [...CAPS, 'groups.invite'])
    const changed = vi.fn()
    const groups = new GroupService('p', home, changed, () => child)
    const path = join(home, 'groups', 'managed.json')
    const plus = helper().transport
    const managed = new ManagedHosted(path, plus, groups, home, async () => ({ generation: 2, issuers: [ISSUER] }))
    expect(await managed.on()).toBe(false)
    expect(await groups.capabilities()).not.toContain('groups.invite')
    expect(await groups.call('groups.list', {})).not.toHaveProperty('hostedInvites')
    generation = 2
    expect(await managed.on()).toBe(true)
    expect(await groups.capabilities()).toContain('groups.invite')
    expect(changed).toHaveBeenCalledWith('list')
    expect(await groups.call('groups.list', {})).toMatchObject({ hostedInvites: true })
    managed.dispose()
    await groups.close()

    for (const caps of [CAPS, [...CAPS, 'groups.invite']]) {
      const restarted = new GroupService('p', home, vi.fn(), () => new Child(() => ({ result: { groups: [] } }), caps))
      const offline = new ManagedHosted(path, plus, restarted, home)
      const offered = caps.includes('groups.invite')
      expect((await restarted.capabilities()).includes('groups.invite')).toBe(offered)
      expect(!!(await restarted.call('groups.list', {})).hostedInvites).toBe(offered)
      offline.dispose()
      await restarted.close()
    }
  })

  it('treats stale_generation as done and logs id_conflict without key bytes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let answer = 'stale_generation'
    const { dir, plus, groups } = setup((req) => (req.op === 'groups.issuers.set' ? { error: answer } : { error: 'unsupported' }))
    let generation = 2
    const managed = new ManagedHosted(join(dir, 'm.json'), plus.transport, groups, dir, async () => ({ generation: generation++, issuers: [SERVER] }))
    expect(await managed.on()).toBe(true)
    expect(warn).not.toHaveBeenCalled()
    answer = 'id_conflict'
    await managed.on()
    expect(warn).toHaveBeenCalledOnce()
    expect(String(warn.mock.calls[0])).not.toContain(SERVER.slice(2, 20))
    warn.mockRestore()
  })

  it('refreshes the keys before the Plus expiry passes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(1_000_000)
    const { dir, child, plus, groups } = setup((req) =>
      req.op === 'groups.issuers.set' ? { result: { generation: req.input.generation } } : { error: 'unsupported' }
    )
    let generation = 1
    const managed = new ManagedHosted(join(dir, 'm.json'), plus.transport, groups, dir, async () => ({
      generation: generation++,
      issuers: [SERVER],
      expires: Date.now() + 600_000
    }))
    await managed.on()
    expect(child.ops().filter((op) => op === 'groups.issuers.set')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(child.ops().filter((op) => op === 'groups.issuers.set')).toHaveLength(2)
    managed.dispose()
    vi.useRealTimers()
  })

  it('uses reservation status to choose the pass when recovering a lost initialize', async () => {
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
    atomicWriteFileSync(join(dir, 'r.json'), JSON.stringify({ v: 1, creations: { [OP]: { name: 'Atlas', displayName: 'Mina', devicePublicKey: DEVICE, spaceId: SPACE, state: 'reserved' } } }))
    const managed = new ManagedHosted(join(dir, 'r.json'), plus.transport, groups)
    // The child's `open` event for the creation arrives on a status read after a restart.
    expect(await managed.status(OP)).toMatchObject({ state: 'created' })
    expect(supplied).toEqual(['initialize'])
    expect(plus.posted.filter((p) => p.route === 'resolve').map((p) => p.body.get(4))).toEqual(['initialize'])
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
    atomicWriteFileSync(join(dir, 'a.json'), JSON.stringify({ v: 1, creations: { [OP]: { name: 'Atlas', displayName: 'Mina', devicePublicKey: DEVICE, spaceId: SPACE, state: 'reserved' } } }))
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

  it('a private profile with no Plus issuer pins fails a new hosted create as not ready, before claiming the opId', async () => {
    const { dir, child, plus, managed } = setup(creationChild())
    pinned(dir) // a private-server profile: no plusIssuers
    expect(await managed.on()).toBe(false)
    const legacy = new HostedGroups('p', plus.transport, () => 'Mina', managed)
    expect(await legacy.create({ target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as never)).toEqual({
      state: 'failed',
      errorCode: 'hosted_not_ready'
    })
    expect(plus.posted).toEqual([])
    expect(child.ops()).not.toContain('groups.create')
    expect(managed.owns(OP)).toBe(false)
  })

  it('an opId the child path already holds stays there even when the pins go away (Rule 4)', async () => {
    const { dir, plus, managed } = setup(creationChild())
    const request = { target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as never
    const legacy = new HostedGroups('p', plus.transport, () => 'Mina', managed)
    expect(await legacy.create(request)).toMatchObject({ state: 'created' })
    pinned(dir)
    expect(await legacy.create(request)).toMatchObject({ state: 'created' })
  })

  const issuersReply = (entries: CborValue[], generation: CborValue = 2) => ({
    ...helper().transport,
    post: async () => ({ status: 200, body: encodeCbor(new Map<number, CborValue>([[1, generation], [2, entries]])) })
  })
  const entry = (keyId: Uint8Array, key: string, extra?: [number, CborValue]) =>
    new Map<number, CborValue>([[1, keyId], [2, Buffer.from(key, 'hex')], ...(extra ? [extra] : [])])

  it('refuses issuer keys that are not P-256 points, odd key ids, extra keys or an unsafe generation', async () => {
    const id = Buffer.alloc(8, 1)
    await expect(readIssuers(issuersReply([entry(id, SERVER)]))).rejects.toBeTruthy() // 0x04 prefix, not on the curve
    await expect(readIssuers(issuersReply([entry(Buffer.alloc(7), ISSUER)]))).rejects.toBeTruthy()
    await expect(readIssuers(issuersReply([entry(id, ISSUER, [3, 'x'])]))).rejects.toBeTruthy()
    await expect(readIssuers(issuersReply([entry(id, ISSUER)], 2 ** 53))).rejects.toBeTruthy()
    await expect(readIssuers(issuersReply([entry(id, ISSUER)], 1.5))).rejects.toBeTruthy()
    const extra = {
      ...helper().transport,
      post: async () => ({ status: 200, body: encodeCbor(new Map<number, CborValue>([[1, 2], [2, [entry(id, ISSUER)]], [9, 1]])) })
    }
    await expect(readIssuers(extra)).rejects.toBeTruthy()
    expect(await readIssuers(issuersReply([entry(id, ISSUER)]))).toEqual({ generation: 2, issuers: [ISSUER] })
  })

  it('records a generation only when the child acknowledges exactly it', async () => {
    let ack: unknown = {}
    const { dir, plus, groups, child } = setup((req) =>
      req.op === 'groups.issuers.set' ? { result: ack } : { error: 'unsupported' }
    )
    const managed = new ManagedHosted(join(dir, 'k.json'), plus.transport, groups, dir, async () => ({ generation: 5, issuers: [ISSUER] }))
    await managed.on()
    const journal = () => {
      try {
        return JSON.parse(readFileSync(join(dir, 'k.json'), 'utf8')).issuerGeneration
      } catch {
        return undefined
      }
    }
    expect(journal()).toBeUndefined()
    ack = { generation: 4 }
    await managed.on()
    expect(journal()).toBeUndefined()
    ack = { generation: 5 }
    await managed.on()
    expect(journal()).toBe(5)
    expect(child.ops().filter((op) => op === 'groups.issuers.set')).toHaveLength(3)
    managed.dispose()
  })

  it('never replaces a profile that appears before the publish', () => {
    const home = mkdtempSync(join(tmpdir(), 'pub-'))
    dirs.push(home)
    const target = join(home, 'profile.json')
    require('node:fs').writeFileSync(target, 'private')
    expect(publishExclusive(target, 'hosted')).toBe(false)
    expect(readFileSync(target, 'utf8')).toBe('private')
    expect(require('node:fs').readdirSync(home)).toEqual(['profile.json'])
    expect(publishExclusive(join(home, 'other.json'), 'hosted')).toBe(true)
    expect(readFileSync(join(home, 'other.json'), 'utf8')).toBe('hosted')
  })

  it('a failed fetch of the keys is owed until Plus answers, never tried by time, and dispose stops it even mid-fetch', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(1_000_000)
    const { dir, plus, groups } = setup((req) =>
      req.op === 'groups.issuers.set' ? { result: { generation: req.input.generation } } : { error: 'unsupported' }
    )
    // What a list from Plus that worked does: `sync` is tested on its own.
    const heard = () => {
      const run = managed as unknown as { runSync: () => Promise<unknown> }
      run.runSync = async () => ({ synced: true, active: 0, pruned: 0 })
      return managed.sync()
    }
    let calls = 0
    let failing = false
    let hold: (() => void) | undefined
    const managed = new ManagedHosted(join(dir, 'b.json'), plus.transport, groups, dir, async () => {
      calls++
      if (hold) await new Promise<void>((resolve) => (hold = resolve))
      if (failing) throw new SpacesTransportError('unavailable')
      return { generation: calls, issuers: [ISSUER], expires: Date.now() + 120_000 }
    })
    await managed.on()
    failing = true
    await vi.advanceTimersByTimeAsync(60_000) // the refresh a minute before expiry fails
    expect(calls).toBe(2)
    await vi.advanceTimersByTimeAsync(24 * 3_600_000)
    expect(calls).toBe(2)
    // Plus is heard of, and still has no keys: owed once more.
    await heard()
    await vi.advanceTimersByTimeAsync(24 * 3_600_000)
    expect(calls).toBe(3)
    // A fetch in flight when dispose runs never re-arms.
    hold = () => undefined
    await heard()
    expect(calls).toBe(4)
    managed.dispose()
    failing = false
    hold?.()
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(calls).toBe(4)
    vi.useRealTimers()
  })

  it('a short write is completed byte by byte, and a write that stops is cleaned up, never a truncated profile', () => {
    const fs = require('node:fs') as typeof import('node:fs')
    const home = mkdtempSync(join(tmpdir(), 'short-'))
    dirs.push(home)
    const text = JSON.stringify({ version: 1, plusIssuers: [ISSUER] })
    // At most 7 bytes per call, as a kernel may do.
    const trickle = (fd: number, buffer: Uint8Array, offset: number, length: number) =>
      fs.writeSync(fd, buffer, offset, Math.min(length, 7))
    expect(publishExclusive(join(home, 'a.json'), text, trickle)).toBe(true)
    expect(readFileSync(join(home, 'a.json'), 'utf8')).toBe(text)
    // A write that makes no progress fails and leaves nothing behind.
    let calls = 0
    const stall = (fd: number, buffer: Uint8Array, offset: number, length: number) =>
      calls++ === 0 ? fs.writeSync(fd, buffer, offset, Math.min(length, 5)) : 0
    expect(() => publishExclusive(join(home, 'b.json'), text, stall)).toThrow()
    expect(fs.readdirSync(home).sort()).toEqual(['a.json'])
  })

  it('a private profile becomes ready for hosted creates only once the child acknowledges issuer keys', async () => {
    let fail = true
    const { dir, plus, groups } = setup((req) =>
      req.op === 'groups.issuers.set' ? (fail ? { error: 'unavailable' } : { result: { generation: req.input.generation } }) : { error: 'unsupported' }
    )
    pinned(dir) // private-server profile, no plusIssuers: never provisioned over
    const managed = new ManagedHosted(join(dir, 'r.json'), plus.transport, groups, dir, async () => ({ generation: 2, issuers: [ISSUER] }))
    expect(await managed.on()).toBe(false) // the push failed
    fail = false
    expect(await managed.on()).toBe(true)
    managed.dispose()
  })

  it('a failed issuer fetch leaves a private profile not ready', async () => {
    const { dir, plus, groups } = setup(() => ({ error: 'unsupported' }))
    pinned(dir)
    const managed = new ManagedHosted(join(dir, 'f.json'), plus.transport, groups, dir, async () => {
      throw new SpacesTransportError('unavailable')
    })
    expect(await managed.on()).toBe(false)
    managed.dispose()
  })

  it('a rotation Plus reported but the child has not acknowledged keeps new creates on HTTPS', async () => {
    let failSet = false
    const { dir, plus, groups } = setup((req) =>
      req.op === 'groups.issuers.set'
        ? failSet
          ? { error: 'unavailable' }
          : { result: { generation: req.input.generation } }
        : { error: 'unsupported' }
    )
    let generation = 4
    const managed = new ManagedHosted(join(dir, 'rot.json'), plus.transport, groups, dir, async () => ({ generation, issuers: [ISSUER] }))
    expect(await managed.on()).toBe(true) // generation 4 acknowledged
    generation = 5
    failSet = true
    expect(await managed.on()).toBe(false) // 5 reported, push failed: the profile's pins do not count
    failSet = false
    expect(await managed.on()).toBe(true)
    managed.dispose()
  })

  it('a reported but unacknowledged rotation stays not ready after a restart, even when the fetch then fails', async () => {
    let failSet = false
    const { dir, plus, groups } = setup((req) =>
      req.op === 'groups.issuers.set'
        ? failSet
          ? { error: 'unavailable' }
          : { result: { generation: req.input.generation } }
        : { error: 'unsupported' }
    )
    const journal = join(dir, 'restart.json')
    let generation = 4
    const first = new ManagedHosted(journal, plus.transport, groups, dir, async () => ({ generation, issuers: [ISSUER] }))
    expect(await first.on()).toBe(true) // 4 acknowledged
    generation = 5
    failSet = true
    expect(await first.on()).toBe(false) // 5 reported, push failed
    first.dispose()
    // A new broker after a restart; Plus cannot be reached.
    const second = new ManagedHosted(journal, plus.transport, groups, dir, async () => {
      throw new SpacesTransportError('unavailable')
    })
    expect(await second.on()).toBe(false)
    expect(JSON.parse(readFileSync(journal, 'utf8'))).toMatchObject({ issuerGeneration: 4, reportedGeneration: 5 })
    second.dispose()
  })

  // The pinned client can ask before a refusal, beside a successful reply or between requests.
  // Exercise the pipe through an existing bot read, independently of which operations a window may use.
  const botPublicKey = createECDH('prime256v1').generateKeys('hex', 'uncompressed')
  const fingerprint = (key: string) => createHash('sha256').update(Buffer.from(key, 'hex')).digest('hex')
  const botKeyHash = fingerprint(botPublicKey)
  const need = { ev: 'pass.needed', purpose: 'bot', groupId: GROUP, spaceId: SPACE, botKeyHash, botPublicKey }
  async function botSetup(answer: ConstructorParameters<typeof Child>[0], caps = CAPS) {
    const run = setup(answer, undefined, caps)
    const link = { gen: 1, account: createHash('sha256').update('acct').digest('hex').slice(0, 32) }
    Object.assign(run.plus.transport, { linkGeneration: () => link.gen, account: () => link.account })
    await run.managed.onLinkChanged(link.gen, true, 'acct')
    return { ...run, link }
  }

  // Hand-authored client frames. A cold approval is refused before it acts until both passes are supplied.
  const memberNeed = { ev: 'pass.needed', purpose: 'open', groupId: GROUP, spaceId: SPACE, devicePublicKey: DEVICE }
  const decide = 'groups.approvals.decide'
  const decision = { approvalId: OP, opId: 'a'.repeat(32), digest: 'b'.repeat(64), decision: 'once' }
  async function coldApproval(events: Frame[], fail?: (req: Req) => string | undefined) {
    const supplied = new Set<unknown>()
    const run = await botSetup((req) => {
      if (req.op === 'groups.pass.supply') {
        supplied.add(req.input.purpose)
        return { result: {}, error: fail?.(req) }
      }
      if (req.op !== decide) return { error: 'unsupported' }
      if (!supplied.has('open') || !supplied.has('bot')) return { events, error: 'pass_required' }
      return { result: { approvalId: OP, state: 'sent' }, error: fail?.(req) }
    }, [...CAPS, decide])
    const session = await run.groups.approvalSession()
    if (!session) throw Error('No approval session')
    return {
      ...run,
      approve: () => session.call(decide, decision, new AbortController().signal),
      attempts: () => run.child.requests.filter((req) => req.op === decide).map((req) => req.input),
      passes: () => run.child.requests.filter((req) => req.op === 'groups.pass.supply').map((req) => req.input.purpose)
    }
  }

  it('supplies both keys before the cold approval and never repeats a lost acknowledgement', async () => {
    for (const lost of [undefined, 'groups.pass.supply', decide]) {
      const run = await coldApproval([memberNeed, need], (req) => req.op === lost ? 'unavailable' : undefined)
      try {
        if (lost) await expect(run.approve()).rejects.toMatchObject({ code: lost === decide ? 'unavailable' : 'pass_required' })
        else await expect(run.approve()).resolves.toMatchObject({ approvalId: OP, state: 'sent' })
        const interrupted = lost === 'groups.pass.supply'
        expect(run.passes()).toEqual(interrupted ? ['open'] : ['open', 'bot'])
        expect(run.attempts()).toEqual(interrupted ? [decision] : [decision, decision])
      } finally {
        run.managed.dispose()
      }
    }
  })

  it('drops the queued member pass if the account changes after the bot pass', async () => {
    const run = await coldApproval([need, memberNeed])
    const post = run.plus.transport.post
    vi.spyOn(run.plus.transport, 'post').mockImplementation(async (route, body) => {
      const reply = await post(route, body)
      if (route === 'resolve' && (decodeCbor(body) as CborMap).get(4) === 'open') {
        let waiting = true
        run.groups.setGate(() => {
          if (!waiting) return
          waiting = false
          return Promise.resolve().then(() => { run.link.account = 'other' })
        })
      }
      return reply
    })
    try {
      await expect(run.approve()).rejects.toMatchObject({ code: 'stale_generation' })
      expect(run.passes()).toEqual(['bot'])
      expect(run.attempts()).toEqual([decision])
    } finally {
      run.managed.dispose()
    }
  })

  it('checks the whole batch before resolving a member key and recovers on a fresh owner session', async () => {
    const run = await coldApproval([memberNeed, need])
    const account = run.link.account
    try {
      run.link.account = 'other'
      await expect(run.approve()).rejects.toMatchObject({ code: 'stale_generation' })
      expect(run.plus.posted.filter(({ route }) => route === 'resolve')).toHaveLength(0)
      expect(run.passes()).toEqual([])
      run.link.account = account
      const fresh = await run.groups.approvalSession()
      if (!fresh) throw Error('No approval session')
      await expect(fresh.call(decide, decision, new AbortController().signal)).resolves.toMatchObject({ state: 'sent' })
      expect(run.passes()).toEqual(['open', 'bot'])
    } finally {
      run.managed.dispose()
    }
  })

  it('does not proceed with only a member pass after Plus revokes the bot', async () => {
    const run = await coldApproval([memberNeed, need])
    const post = run.plus.transport.post
    vi.spyOn(run.plus.transport, 'post').mockImplementation(async (route, body) =>
      route === 'resolve' && (decodeCbor(body) as CborMap).get(4) === 'bot'
        ? { status: 403, body: encodeCbor(new Map([[1, 'revoked']])) }
        : post(route, body))
    try {
      await expect(run.approve()).rejects.toMatchObject({ code: 'access_denied' })
      expect(run.passes()).toEqual(['open'])
      expect(run.attempts()).toEqual([decision])
    } finally {
      run.managed.dispose()
    }
  })

  it('refreshes cold approvals once on a bot supply without needing a Group watch', async () => {
    const change = { groupId: GROUP, reason: 'permissions', what: 'approvals' }
    const { groups, child, managed } = await botSetup(req => {
      if (req.op !== 'groups.pass.supply') return { error: 'unsupported' }
      return { events: [{ ev: 'groups.changed', ...change }], result: {} }
    }, [...CAPS, 'groups.approvals.list'])
    const notify = vi.fn()
    const unsubscribe = groups.subscribePrivate(notify)
    try {
      const previous = await groups.approvalSession()
      expect(previous?.lifetime.aborted).toBe(false)
      child.stdout.emit('data', Buffer.from(jsonFrame(need)))
      await vi.waitFor(() => expect(notify).toHaveBeenCalledExactlyOnceWith(change))
      expect(previous?.lifetime.aborted).toBe(true)
      expect((await groups.approvalSession())?.lifetime.aborted).toBe(false)
      expect(child.ops().filter(op => op === 'groups.pass.supply')).toHaveLength(1)
      expect(child.ops()).not.toContain('groups.watch')
    } finally {
      unsubscribe()
      managed.dispose()
    }
  })

  it('supplies a hosted bot pass, retries the read and renews the pass beside its result', async () => {
    const supplies: Frame[] = []
    const result = { groupId: GROUP, bots: [] }
    const { groups, plus, managed } = await botSetup((req) => {
      if (req.op === 'groups.pass.supply') {
        supplies.push(req.input)
        return { result: {} }
      }
      return supplies.length ? { events: [need], result } : { events: [need], error: 'pass_required' }
    })
    await expect(groups.call('groups.bots.pending', { groupId: GROUP })).resolves.toEqual(result)
    await vi.waitFor(() => expect(supplies).toHaveLength(2))
    const requests = plus.posted.filter((p) => p.route === 'resolve')
    expect(requests).toHaveLength(2)
    for (const { body } of requests) {
      expect([...body.keys()]).toEqual([1, 2, 3, 4])
      expect(Buffer.from(body.get(2) as Uint8Array).toString('hex')).toBe(SPACE)
      expect(Buffer.from(body.get(3) as Uint8Array).toString('hex')).toBe(botPublicKey)
      expect(body.get(4)).toBe('bot')
    }
    for (const supply of supplies) expect(supply).toEqual({
      purpose: 'bot', spaceId: SPACE, botKeyHash, origin: 'https://node.example:8443',
      serverKey: SERVER, pass: PASS, expires: 1_900_000_000_000
    })
    managed.dispose()
  })

  it.each([
    ['a different hash', { botKeyHash: '0'.repeat(64) }],
    ['a malformed key', { botPublicKey: DEVICE, botKeyHash: fingerprint(DEVICE) }],
    ['no Group', { groupId: undefined }],
    ['no Space', { spaceId: undefined }],
    ['a device key too', { devicePublicKey: DEVICE }],
    ['a creation', { creationOpId: OP }],
    ['an invitation', { inviteId: OP }],
    ['a join', { joinOpId: OP }],
    ['bot fields on an open', { purpose: 'open', devicePublicKey: DEVICE }],
    ['an unknown field', { generation: 1 }]
  ])('asks Plus for nothing on a bot event with %s', async (_, change) => {
    const { plus, groups, managed } = await botSetup(() => ({ events: [{ ...need, ...change }], error: 'pass_required' }))
    await expect(groups.call('groups.bots.pending', { groupId: GROUP })).rejects.toMatchObject({ code: 'pass_required' })
    expect(plus.posted).toHaveLength(0)
    managed.dispose()
  })

  it('discards both an in-flight and a queued idle bot renewal when the link generation changes', async () => {
    const { child, plus, managed, link } = await botSetup(() => ({ result: {} }))
    const post = plus.transport.post
    vi.spyOn(plus.transport, 'post').mockImplementationOnce(async (...args) => {
      const reply = await post(...args)
      link.gen++
      return reply
    })
    for (let i = 0; i < 2; i++) child.stdout.emit('data', Buffer.from(jsonFrame(need)))
    await new Promise((resolve) => setImmediate(resolve))
    expect(plus.posted.filter((p) => p.route === 'resolve')).toHaveLength(1)
    expect(child.ops()).not.toContain('groups.pass.supply')
    managed.dispose()
  })

  it('drops a bot renewal that waited for the child across a change of account', async () => {
    const { groups, child, plus, managed, link } = await botSetup(() => ({ result: {} }))
    let waiting = true
    groups.setGate(() => {
      if (!waiting) return
      waiting = false
      return Promise.resolve().then(() => { link.gen++ })
    })
    child.stdout.emit('data', Buffer.from(jsonFrame(need)))
    await new Promise((resolve) => setImmediate(resolve))
    expect(plus.posted.filter((p) => p.route === 'resolve')).toHaveLength(1)
    expect(child.ops()).not.toContain('groups.pass.supply')
    managed.dispose()
  })

  it('does not retry a refused bot read across a change of account during pass supply', async () => {
    const { groups, child, managed, link } = await botSetup((req) => {
      if (req.op === 'groups.pass.supply') {
        link.gen++
        return { result: {} }
      }
      return { events: [need], error: 'pass_required' }
    })
    await expect(groups.call('groups.bots.pending', { groupId: GROUP })).rejects.toMatchObject({ code: 'stale_generation' })
    expect(child.ops().filter((op) => op === 'groups.bots.pending')).toHaveLength(1)
    managed.dispose()
  })

  it('refuses a hosted bot pass when the linked account differs from the account holding the Groups', async () => {
    const { plus, groups, managed, link } = await botSetup(() => ({ events: [need], error: 'pass_required' }))
    link.account = 'other'
    await expect(groups.call('groups.bots.pending', { groupId: GROUP })).rejects.toMatchObject({ code: 'stale_generation' })
    expect(plus.posted).toHaveLength(0)
    managed.dispose()
  })

  it('retries reserve once with the same bytes when a lost reserve is confirmed missing by status, logs safe failure info, and maps unlinked', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      let first = true
      const { plus, managed } = setup(creationChild(), {
        reserve: () => {
          if (first) {
            first = false
            throw new SpacesTransportError('unavailable')
          }
        },
        status: () => 'missing'
      })
      const request = { target: 'hosted', opId: OP, name: 'Atlas', displayName: 'Mina' } as const
      expect(await managed.create(request)).toEqual({
        state: 'created',
        groupId: GROUP,
        channelId: CHANNEL
      })
      expect(plus.posted.map((p) => p.route).slice(0, 3)).toEqual(['reserve', 'status', 'reserve'])
      const [a, b] = plus.posted
        .filter((p) => p.route === 'reserve')
        .map((p) => Buffer.from(encodeCbor(p.body)).toString('hex'))
      expect(b).toBe(a)
      expect(warn).toHaveBeenCalled()
      for (const call of warn.mock.calls) {
        const text = JSON.stringify(call)
        expect(text).not.toContain(OP)
        expect(text).not.toContain(DEVICE)
        expect(text).not.toContain(PASS)
        expect(text).not.toContain('Atlas')
      }

      // A 401 `unlinked` answer finishes with `unauthorized` instead of stalling at `pending`.
      const secondOp = '9'.repeat(32)
      const second = setup(creationChild())
      vi.spyOn(second.plus.transport, 'post').mockResolvedValueOnce({
        status: 401,
        body: encodeCbor(new Map([[1, 'unlinked']]))
      })
      expect(
        await second.managed.create({ target: 'hosted', opId: secondOp, name: 'Beta', displayName: 'Mina' })
      ).toEqual({ state: 'failed', errorCode: 'unauthorized' })
      managed.dispose()
      second.managed.dispose()
    } finally {
      warn.mockRestore()
    }
  })

  it('syncs active spaces across paged /v1/spaces/list, stops on cursor cycles, discards stale linkGeneration, and clears on unlink/account switch', async () => {
    const spaceA = 'a'.repeat(32)
    const spaceB = 'b'.repeat(32)
    const spaceC = 'c'.repeat(32)
    const syncedInputs: Record<string, unknown>[] = []
    let cleared = 0
    let gen = 1
    let linked = true
    const syncCaps = [...CAPS, 'groups.hosted.sync', 'groups.hosted.clear']
    const dir = mkdtempSync(join(tmpdir(), 'hosted-sync-'))
    const child = new EventEmitter() as EventEmitter & {
      requests: Req[]
      stdin: Writable
      stdout: PassThrough
      kill: () => void
    }
    child.requests = []
    child.stdout = new PassThrough()
    child.kill = vi.fn(() => child.emit('close'))
    child.stdin = new Writable({
      write: (bytes: Buffer, _encoding, done) => {
        const req = JSON.parse(bytes.subarray(5).toString()) as Req
        child.requests.push(req)
        done()
        queueMicrotask(() => {
          const out = (v: unknown) => child.stdout.emit('data', Buffer.from(jsonFrame(v)))
          if (req.op === 'hello') return out({ re: req.id, result: { version: req.input.version, capabilities: syncCaps } })
          if (req.op === 'groups.issuers.set') return out({ re: req.id, result: { generation: req.input.generation } })
          if (req.op === 'groups.hosted.sync') {
            syncedInputs.push(req.input)
            return out({ re: req.id, result: { active: (req.input.spaces as unknown[]).length, pruned: 0 } })
          }
          if (req.op === 'groups.hosted.clear') {
            cleared++
            return out({ re: req.id, result: { cleared: 1 } })
          }
          out({ re: req.id, error: 'unsupported' })
        })
      }
    })
    const groups = new GroupService('p', dir, vi.fn(), () => child as never, () => true, () => true)
    let pageCalls = 0
    let cycle = false
    /** Pages of one Group each, far above the old cap of 32 pages. */
    let many = 0
    let stuck = false
    let hold = false
    let heldResolve: ((reply: { status: number; body: Uint8Array }) => void) | undefined
    const transport = {
      available: async () => true,
      linked: () => linked,
      account: () => 'acc',
      features: () => ['plus-spaces-resolve', 'plus-spaces-issuers'] as const,
      linkGeneration: () => gen,
      post: async (route: SpacesRoute, body: Uint8Array) => {
        if (route !== 'list') throw new SpacesTransportError('unsupported')
        const decoded = decodeCbor(body) as CborMap
        pageCalls++
        if (hold) {
          return new Promise<{ status: number; body: Uint8Array }>((resolve) => {
            heldResolve = resolve
          })
        }
        if (stuck) {
          // An empty page with a cursor never seen before, each time.
          const cursor = Buffer.alloc(16)
          cursor.writeUInt32BE(pageCalls, 12)
          return { status: 200, body: encodeCbor(new Map<number, CborValue>([[1, []], [2, cursor], [3, 1]])) }
        }
        if (many) {
          const at = decoded.has(1) ? Buffer.from(decoded.get(1) as Uint8Array).readUInt32BE(12) : 0
          const space = (n: number) => { const id = Buffer.alloc(16); id.writeUInt32BE(n + 1, 12); return id }
          return {
            status: 200,
            body: encodeCbor(
              new Map<number, CborValue>([
                [1, [new Map<number, CborValue>([[1, space(at)], [2, 'active'], [3, 'member']])]],
                ...(at + 1 < many ? [[2, space(at)] as [number, CborValue]] : []),
                [3, 1]
              ])
            )
          }
        }
        if (cycle) {
          // Always return cursor = spaceA to trigger cycle detection.
          return {
            status: 200,
            body: encodeCbor(
              new Map<number, CborValue>([
                [1, [new Map<number, CborValue>([[1, Buffer.from(spaceA, 'hex')], [2, 'active'], [3, 'owner']])]],
                [2, Buffer.from(spaceA, 'hex')],
                [3, 1]
              ])
            )
          }
        }
        if (!decoded.has(1)) {
          return {
            status: 200,
            body: encodeCbor(
              new Map<number, CborValue>([
                [
                  1,
                  [
                    new Map<number, CborValue>([[1, Buffer.from(spaceA, 'hex')], [2, 'active'], [3, 'owner']]),
                    new Map<number, CborValue>([[1, Buffer.from(spaceB, 'hex')], [2, 'reserved'], [3, 'owner']])
                  ]
                ],
                [2, Buffer.from(spaceA, 'hex')],
                [3, 1]
              ])
            )
          }
        }
        return {
          status: 200,
          body: encodeCbor(
            new Map<number, CborValue>([
              [1, [new Map<number, CborValue>([[1, Buffer.from(spaceC, 'hex')], [2, 'active'], [3, 'member']])]]
            ])
          )
        }
      }
    }
    const managed = new ManagedHosted(join(dir, 'managed.json'), transport, groups, dir, async () => ({
      generation: 1,
      issuers: [ISSUER]
    }))
    try {
      // 1. Full paged scan: filters to active only (spaceA + spaceC), complete = true.
      expect(await managed.sync()).toEqual({ synced: true, active: 2, pruned: 0 })
      expect(pageCalls).toBe(2)
      expect(syncedInputs[0]).toEqual({
        complete: true,
        spaces: [
          { spaceId: spaceA, state: 'active', epoch: 0, owned: true },
          { spaceId: spaceC, state: 'active', epoch: 0, owned: false }
        ]
      })

      // 2. Cursor cycle guard: stops and sends complete = false.
      cycle = true
      await managed.sync()
      expect(syncedInputs[1]).toMatchObject({ complete: false })

      // Every page is read, however many there are, and the scan is complete.
      cycle = false
      many = 50
      expect(await managed.sync()).toMatchObject({ synced: true, active: 50 })
      expect(syncedInputs.at(-1)).toMatchObject({ complete: true })
      expect((syncedInputs.at(-1)!.spaces as unknown[]).length).toBe(50)
      many = 0

      // Pages that name nothing new under ever new cursors end the scan, incomplete.
      stuck = true
      const callsBefore = pageCalls
      await managed.sync()
      expect(pageCalls - callsBefore).toBe(1)
      expect(syncedInputs.at(-1)).toMatchObject({ complete: false })
      stuck = false

      // 3. Stale linkGeneration discards result without calling groups.hosted.sync.
      const syncsBefore = syncedInputs.length
      hold = true
      heldResolve = undefined
      const pending = managed.sync()
      await vi.waitFor(() => expect(heldResolve).toBeTypeOf('function'))
      const finish = heldResolve!
      gen++
      finish({ status: 200, body: encodeCbor(new Map<number, CborValue>([[1, []]])) })
      expect(await pending).toMatchObject({ synced: false, stale: true })
      expect(syncedInputs).toHaveLength(syncsBefore)
      hold = false
      heldResolve = undefined

      // 4. Account switch clears before syncing; unlink clears without syncing.
      await managed.onLinkChanged(gen, true, 'account-a')
      expect(cleared).toBe(0)
      await managed.onLinkChanged(++gen, true, 'account-b')
      expect(cleared).toBe(1)
      linked = false
      await managed.onLinkChanged(++gen, false, undefined)
      expect(cleared).toBe(2)
    } finally {
      managed.dispose()
      await groups.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('maps terminal Plus denial codes in pass broker to access_denied instead of pass_required', async () => {
    const { groups, managed } = setup(() => ({
      events: [{ ev: 'pass.needed', purpose: 'open', groupId: GROUP, spaceId: SPACE, devicePublicKey: DEVICE }],
      error: 'pass_required'
    }))
    groups.setPassBroker(async () => {
      throw new SpacesTransportError('unlinked')
    })
    await expect(groups.call('groups.info', { groupId: GROUP })).rejects.toMatchObject({ code: 'access_denied' })
    managed.dispose()
  })

  it('tries a discovery that failed again after a pause, asks nothing for a sign-in that ended, and does not overlap syncs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(1_000_000)
    const spaceA = 'a'.repeat(32)
    const syncedInputs: Record<string, unknown>[] = []
    let gen = 1
    let linked = true
    let listCalls = 0
    let failList: 'ok' | 'http503' | 'throw' = 'http503'
    let failIssuers = false
    let holdList: ((reply: { status: number; body: Uint8Array }) => void) | undefined
    const syncCaps = [...CAPS, 'groups.hosted.sync', 'groups.hosted.clear']
    const dir = mkdtempSync(join(tmpdir(), 'hosted-retry-'))
    const child = new EventEmitter() as EventEmitter & {
      requests: Req[]
      stdin: Writable
      stdout: PassThrough
      kill: () => void
    }
    child.requests = []
    child.stdout = new PassThrough()
    child.kill = vi.fn(() => child.emit('close'))
    child.stdin = new Writable({
      write: (bytes: Buffer, _encoding, done) => {
        const req = JSON.parse(bytes.subarray(5).toString()) as Req
        child.requests.push(req)
        done()
        queueMicrotask(() => {
          const out = (v: unknown) => child.stdout.emit('data', Buffer.from(jsonFrame(v)))
          if (req.op === 'hello') return out({ re: req.id, result: { version: req.input.version, capabilities: syncCaps } })
          if (req.op === 'groups.issuers.set') return out({ re: req.id, result: { generation: req.input.generation } })
          if (req.op === 'groups.hosted.sync') {
            syncedInputs.push(req.input)
            return out({ re: req.id, result: { active: (req.input.spaces as unknown[]).length, pruned: 0 } })
          }
          if (req.op === 'groups.hosted.clear') return out({ re: req.id, result: { cleared: 0 } })
          out({ re: req.id, error: 'unsupported' })
        })
      }
    })
    const groups = new GroupService('p', dir, vi.fn(), () => child as never, () => true, () => true)
    const okList = () => ({
      status: 200,
      body: encodeCbor(
        new Map<number, CborValue>([
          [1, [new Map<number, CborValue>([[1, Buffer.from(spaceA, 'hex')], [2, 'active'], [3, 'owner']])]],
          [3, 1]
        ])
      )
    })
    const transport = {
      available: async () => true,
      linked: () => linked,
      account: () => 'acc',
      linkGeneration: () => gen,
      post: async (route: SpacesRoute) => {
        if (route !== 'list') throw new SpacesTransportError('unsupported')
        listCalls++
        if (holdList) {
          return new Promise<{ status: number; body: Uint8Array }>((resolve) => {
            holdList = resolve
          })
        }
        if (failList === 'throw') throw new SpacesTransportError('unavailable')
        if (failList === 'http503') return { status: 503, body: encodeCbor(new Map([[1, 'unavailable']])) }
        return okList()
      }
    }
    const managed = new ManagedHosted(join(dir, 'managed.json'), transport, groups, dir, async () => {
      if (failIssuers) throw new SpacesTransportError('unavailable')
      return { generation: 1, issuers: [ISSUER] }
    })
    try {
      // 1. Sign in while the list fails, without the stream: it is tried again by itself, and only until it worked.
      await managed.onLinkChanged(gen, true, 'account-a')
      expect(listCalls).toBe(1)
      failList = 'throw'
      await vi.advanceTimersByTimeAsync(1_000)
      expect(listCalls).toBe(2)
      failList = 'ok'
      await vi.advanceTimersByTimeAsync(2_000)
      expect(syncedInputs).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(2 * 3_600_000)
      expect(listCalls).toBe(3)
      expect(syncedInputs[0]).toMatchObject({
        complete: true,
        spaces: [{ spaceId: spaceA, state: 'active', epoch: 0, owned: true }]
      })

      // 2. Nothing is asked after signing out.
      failList = 'http503'
      await managed.onLinkChanged(++gen, true, 'account-b')
      expect(listCalls).toBe(4)
      linked = false
      await managed.onLinkChanged(++gen, false, undefined)
      managed.heardFromPlus({ live: true, seq: 9 })
      managed.requestSync()
      await vi.advanceTimersByTimeAsync(600_000)
      expect(listCalls).toBe(4)

      // 3. An answer for an earlier sign-in counts for nothing.
      linked = true
      holdList = () => undefined
      const stale = managed.sync()
      await vi.waitFor(() => expect(listCalls).toBe(5))
      const finishStale = holdList!
      gen++
      finishStale({ status: 503, body: encodeCbor(new Map([[1, 'unavailable']])) })
      expect(await stale).toMatchObject({ synced: false, stale: true })
      holdList = undefined
      await vi.advanceTimersByTimeAsync(600_000)
      expect(listCalls).toBe(5)

      // 4. Concurrent sync() calls for the same generation share one in-flight request.
      failList = 'ok'
      holdList = () => undefined
      const first = managed.sync()
      const second = managed.sync()
      await vi.waitFor(() => expect(listCalls).toBe(6))
      const finishOverlap = holdList!
      holdList = undefined
      finishOverlap(okList())
      expect(await Promise.all([first, second])).toEqual([
        { synced: true, active: 1, pruned: 0 },
        { synced: true, active: 1, pruned: 0 }
      ])
      expect(listCalls).toBe(6)

      // 5. An issuer failure on a new profile is owed as well.
      failIssuers = true
      const dir2 = mkdtempSync(join(tmpdir(), 'hosted-retry-issuers-'))
      dirs.push(dir2)
      const child2 = new EventEmitter() as EventEmitter & {
        requests: Req[]
        stdin: Writable
        stdout: PassThrough
        kill: () => void
      }
      child2.requests = []
      child2.stdout = new PassThrough()
      child2.kill = vi.fn(() => child2.emit('close'))
      child2.stdin = new Writable({
        write: (bytes: Buffer, _encoding, done) => {
          const req = JSON.parse(bytes.subarray(5).toString()) as Req
          child2.requests.push(req)
          done()
          queueMicrotask(() => {
            const out = (v: unknown) => child2.stdout.emit('data', Buffer.from(jsonFrame(v)))
            if (req.op === 'hello') return out({ re: req.id, result: { version: req.input.version, capabilities: syncCaps } })
            if (req.op === 'groups.issuers.set') return out({ re: req.id, result: { generation: req.input.generation } })
            if (req.op === 'groups.hosted.sync') {
              syncedInputs.push(req.input)
              return out({ re: req.id, result: { active: (req.input.spaces as unknown[]).length, pruned: 0 } })
            }
            if (req.op === 'groups.hosted.clear') return out({ re: req.id, result: { cleared: 0 } })
            out({ re: req.id, error: 'unsupported' })
          })
        }
      })
      const groups2 = new GroupService('p2', dir2, vi.fn(), () => child2 as never, () => true, () => true)
      const managed2 = new ManagedHosted(join(dir2, 'managed.json'), transport, groups2, dir2, async () => {
        if (failIssuers) throw new SpacesTransportError('unavailable')
        return { generation: 1, issuers: [ISSUER] }
      })
      try {
        await managed2.onLinkChanged(gen, true, 'account-b')
        expect(listCalls).toBe(6)
        failIssuers = false
        await vi.advanceTimersByTimeAsync(1_000)
        await vi.waitFor(() => expect(syncedInputs).toHaveLength(3))
        expect(listCalls).toBe(7)
        expect(syncedInputs).toHaveLength(3)
      } finally {
        managed2.dispose()
        await groups2.close()
      }
    } finally {
      managed.dispose()
      await groups.close()
      rmSync(dir, { recursive: true, force: true })
      vi.useRealTimers()
    }
  })

  it('asks Plus for a window that opens or comes back only while the stream cannot tell', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(2_000_000)
    const spaceA = 'a'.repeat(32)
    let listCalls = 0
    const syncCaps = [...CAPS, 'groups.hosted.sync', 'groups.hosted.clear']
    const dir = mkdtempSync(join(tmpdir(), 'hosted-debounce-'))
    const child = new EventEmitter() as EventEmitter & {
      requests: Req[]
      stdin: Writable
      stdout: PassThrough
      kill: () => void
    }
    child.requests = []
    child.stdout = new PassThrough()
    child.kill = vi.fn(() => child.emit('close'))
    child.stdin = new Writable({
      write: (bytes: Buffer, _encoding, done) => {
        const req = JSON.parse(bytes.subarray(5).toString()) as Req
        child.requests.push(req)
        done()
        queueMicrotask(() => {
          const out = (v: unknown) => child.stdout.emit('data', Buffer.from(jsonFrame(v)))
          if (req.op === 'hello') return out({ re: req.id, result: { version: req.input.version, capabilities: syncCaps } })
          if (req.op === 'groups.issuers.set') return out({ re: req.id, result: { generation: req.input.generation } })
          if (req.op === 'groups.hosted.sync') {
            return out({ re: req.id, result: { active: (req.input.spaces as unknown[]).length, pruned: 0 } })
          }
          out({ re: req.id, error: 'unsupported' })
        })
      }
    })
    const groups = new GroupService('p', dir, vi.fn(), () => child as never, () => true, () => true)
    const transport = {
      available: async () => true,
      linked: () => true,
      account: () => 'acc',
      linkGeneration: () => 1,
      post: async (route: SpacesRoute) => {
        if (route !== 'list') throw new SpacesTransportError('unsupported')
        listCalls++
        return {
          status: 200,
          body: encodeCbor(
            new Map<number, CborValue>([
              [1, [new Map<number, CborValue>([[1, Buffer.from(spaceA, 'hex')], [2, 'active'], [3, 'owner']])]],
              [3, 1]
            ])
          )
        }
      }
    }
    const managed = new ManagedHosted(join(dir, 'managed.json'), transport, groups, dir, async () => ({
      generation: 1,
      issuers: [ISSUER]
    }))
    try {
      // No stream (an older Plus, or not connected): each time it opens or comes back, and once for several at a time.
      managed.requestSync()
      managed.requestSync()
      await vi.waitFor(() => expect(listCalls).toBe(1))
      await managed.syncShared()
      expect(listCalls).toBe(2)
      // Live and nothing new: what is listed is all there is.
      managed.heardFromPlus({ live: true, seq: 4 })
      await vi.waitFor(() => expect(listCalls).toBe(3))
      for (let i = 0; i < 5; i++) {
        managed.requestSync()
        managed.heard()
        expect(await managed.syncShared()).toMatchObject({ synced: true })
        await vi.advanceTimersByTimeAsync(60_000)
      }
      expect(listCalls).toBe(3)
      // Disconnected: it can't tell again.
      managed.heardFromPlus({ live: false })
      await vi.advanceTimersByTimeAsync(3_600_000)
      expect(listCalls).toBe(3)
      await managed.syncShared()
      expect(listCalls).toBe(4)
    } finally {
      managed.dispose()
      await groups.close()
      rmSync(dir, { recursive: true, force: true })
      vi.useRealTimers()
    }
  })

  it('gates hosted discovery on top-level CBOR key 3 === 1 and prunes discovered-only rows otherwise', async () => {
    const spaceA = 'a'.repeat(32)
    const spaceB = 'b'.repeat(32)
    const syncedInputs: Record<string, unknown>[] = []
    let discoveredCount = 0
    let pageCalls = 0
    let enrollment: CborValue | undefined = undefined
    const syncCaps = [...CAPS, 'groups.hosted.sync', 'groups.hosted.clear']
    const dir = mkdtempSync(join(tmpdir(), 'hosted-enroll-gate-'))
    const child = new EventEmitter() as EventEmitter & {
      requests: Req[]
      stdin: Writable
      stdout: PassThrough
      kill: () => void
    }
    child.requests = []
    child.stdout = new PassThrough()
    child.kill = vi.fn(() => child.emit('close'))
    child.stdin = new Writable({
      write: (bytes: Buffer, _encoding, done) => {
        const req = JSON.parse(bytes.subarray(5).toString()) as Req
        child.requests.push(req)
        done()
        queueMicrotask(() => {
          const out = (v: unknown) => child.stdout.emit('data', Buffer.from(jsonFrame(v)))
          if (req.op === 'hello') return out({ re: req.id, result: { version: req.input.version, capabilities: syncCaps } })
          if (req.op === 'groups.issuers.set') return out({ re: req.id, result: { generation: req.input.generation } })
          if (req.op === 'groups.hosted.sync') {
            syncedInputs.push(req.input)
            const next = (req.input.spaces as unknown[]).length
            const pruned = req.input.complete ? Math.max(0, discoveredCount - next) : 0
            discoveredCount = next
            return out({ re: req.id, result: { active: next, pruned } })
          }
          out({ re: req.id, error: 'unsupported' })
        })
      }
    })
    const groups = new GroupService('p', dir, vi.fn(), () => child as never, () => true, () => true)
    const transport = {
      available: async () => true,
      linked: () => true,
      account: () => 'acc',
      linkGeneration: () => 1,
      post: async (route: SpacesRoute, body: Uint8Array) => {
        if (route !== 'list') throw new SpacesTransportError('unsupported')
        const decoded = decodeCbor(body) as CborMap
        pageCalls++
        if (!decoded.has(1)) {
          const reply = new Map<number, CborValue>([
            [1, [new Map<number, CborValue>([[1, Buffer.from(spaceA, 'hex')], [2, 'active'], [3, 'owner']])]],
            [2, Buffer.from(spaceA, 'hex')]
          ])
          if (enrollment !== undefined) reply.set(3, enrollment)
          return { status: 200, body: encodeCbor(reply) }
        }
        return {
          status: 200,
          body: encodeCbor(
            new Map<number, CborValue>([
              [1, [new Map<number, CborValue>([[1, Buffer.from(spaceB, 'hex')], [2, 'active'], [3, 'member']])]]
            ])
          )
        }
      }
    }
    const managed = new ManagedHosted(join(dir, 'managed.json'), transport, groups, dir, async () => ({
      generation: 1,
      issuers: [ISSUER]
    }))
    try {
      // Seed discovered rows with enrollment enabled (key 3 === 1).
      enrollment = 1
      expect(await managed.sync()).toEqual({ synced: true, active: 2, pruned: 0 })
      expect(pageCalls).toBe(2)
      expect(syncedInputs[0]).toEqual({
        complete: true,
        spaces: [
          { spaceId: spaceA, state: 'active', epoch: 0, owned: true },
          { spaceId: spaceB, state: 'active', epoch: 0, owned: false }
        ]
      })

      // Key 3 absent, 0, 2, or "1": do not store discovered Spaces, do not paginate, prune old rows.
      for (const value of [undefined, 0, 2, '1'] as const) {
        const callsBefore = pageCalls
        enrollment = value
        const res = await managed.sync()
        expect(res).toEqual({ synced: true, active: 0, pruned: value === undefined ? 2 : 0 })
        expect(pageCalls).toBe(callsBefore + 1)
        expect(syncedInputs.at(-1)).toEqual({ spaces: [], complete: true })
      }
    } finally {
      managed.dispose()
      await groups.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps joined Space mapping on sync() unless top-level CBOR key 3 === 1 and the scan is complete', async () => {
    const spaceX = 'c'.repeat(32)
    const spaceOther = 'd'.repeat(32)
    const cursorOne = 'e'.repeat(32)
    let openAsked = false
    let respondList!: (reqBody: CborMap) => { status: number; body: Uint8Array }
    const syncCaps = [...CAPS, 'groups.hosted.sync', 'groups.hosted.clear']
    const dir = mkdtempSync(join(tmpdir(), 'hosted-space-prune-'))
    const child = new EventEmitter() as EventEmitter & {
      requests: Req[]
      stdin: Writable
      stdout: PassThrough
      kill: () => void
    }
    child.requests = []
    child.stdout = new PassThrough()
    child.kill = vi.fn(() => child.emit('close'))
    child.stdin = new Writable({
      write: (bytes: Buffer, _encoding, done) => {
        const req = JSON.parse(bytes.subarray(5).toString()) as Req
        child.requests.push(req)
        done()
        queueMicrotask(() => {
          const out = (v: unknown) => child.stdout.emit('data', Buffer.from(jsonFrame(v)))
          if (req.op === 'hello') return out({ re: req.id, result: { version: req.input.version, capabilities: syncCaps } })
          if (req.op === 'groups.issuers.set') return out({ re: req.id, result: { generation: req.input.generation } })
          if (req.op === 'groups.pass.supply') return out({ re: req.id, result: {} })
          if (req.op === 'groups.list') {
            if (!openAsked) {
              openAsked = true
              out({ ev: 'pass.needed', purpose: 'open', groupId: GROUP, spaceId: spaceX, devicePublicKey: DEVICE })
              return out({ re: req.id, error: 'pass_required' })
            }
            return out({ re: req.id, result: { groups: [] } })
          }
          if (req.op === 'groups.hosted.sync') {
            const count = (req.input.spaces as unknown[]).length
            return out({ re: req.id, result: { active: count, pruned: 0 } })
          }
          out({ re: req.id, error: 'unsupported' })
        })
      }
    })
    const groups = new GroupService('p', dir, vi.fn(), () => child as never, () => true, () => true)
    const transport = {
      available: async () => true,
      linked: () => true,
      account: () => 'acc',
      linkGeneration: () => 1,
      post: async (route: SpacesRoute, body: Uint8Array) => {
        const decoded = decodeCbor(body) as CborMap
        if (route === 'resolve') {
          return {
            status: 200,
            body: encodeCbor(new Map<number, CborValue>([
              [1, 'wss://node.example:8443'],
              [2, Buffer.from(SERVER, 'hex')],
              [3, 1],
              [4, Buffer.from(PASS, 'hex')],
              [5, 1_900_000_000_000]
            ]))
          }
        }
        if (route === 'list') return respondList(decoded)
        throw new SpacesTransportError('unsupported')
      }
    }
    const managed = new ManagedHosted(join(dir, 'managed.json'), transport, groups, dir, async () => ({
      generation: 1,
      issuers: [ISSUER]
    }))
    try {
      // Seed GROUP -> spaceX via the real open pass.needed event path.
      await groups.call('groups.list', {})
      expect(managed.joinedGroupFor(spaceX, new Set())).toEqual({ groupId: GROUP, joining: false })

      // key 3 absent, 0, raw CBOR false, and malformed ('1', 2, byte string): mapping must stay.
      const keepKeys: Array<CborValue | undefined> = [undefined, 0, '1', 2, Buffer.from([1])]
      for (const key3 of keepKeys) {
        respondList = () => {
          const reply = new Map<number, CborValue>([[1, []]])
          if (key3 !== undefined) reply.set(3, key3)
          return { status: 200, body: encodeCbor(reply) }
        }
        const res = await managed.sync()
        expect(res.synced).toBe(true)
        expect(managed.joinedGroupFor(spaceX, new Set())).toEqual({ groupId: GROUP, joining: false })
      }
      // Raw CBOR `{ 1: [], 3: false }`: decoder rejects major type 7, sync fails, mapping stays.
      respondList = () => ({ status: 200, body: Uint8Array.from([0xa2, 0x01, 0x80, 0x03, 0xf4]) })
      expect((await managed.sync()).synced).toBe(false)
      expect(managed.joinedGroupFor(spaceX, new Set())).toEqual({ groupId: GROUP, joining: false })

      // key 3 === 1 but partial (repeated cursor): mapping must stay.
      respondList = () => ({
        status: 200,
        body: encodeCbor(new Map<number, CborValue>([
          [1, [new Map<number, CborValue>([[1, Buffer.from(spaceOther, 'hex')], [2, 'active'], [3, 'member']])]],
          [2, Buffer.from(cursorOne, 'hex')],
          [3, 1]
        ]))
      })
      expect((await managed.sync()).synced).toBe(true)
      expect(managed.joinedGroupFor(spaceX, new Set())).toEqual({ groupId: GROUP, joining: false })

      // key 3 === 1 but partial (failed second page): mapping must stay.
      respondList = (reqBody) => {
        if (!reqBody.has(1)) {
          return {
            status: 200,
            body: encodeCbor(new Map<number, CborValue>([
              [1, [new Map<number, CborValue>([[1, Buffer.from(spaceOther, 'hex')], [2, 'active'], [3, 'member']])]],
              [2, Buffer.from(cursorOne, 'hex')],
              [3, 1]
            ]))
          }
        }
        return { status: 500, body: encodeCbor(new Map<number, CborValue>([[1, 'internal']])) }
      }
      expect((await managed.sync()).synced).toBe(false)
      expect(managed.joinedGroupFor(spaceX, new Set())).toEqual({ groupId: GROUP, joining: false })

      // key 3 === 1 and complete (no cursor), spaceX absent: mapping is pruned.
      respondList = () => ({
        status: 200,
        body: encodeCbor(new Map<number, CborValue>([
          [1, [new Map<number, CborValue>([[1, Buffer.from(spaceOther, 'hex')], [2, 'active'], [3, 'member']])]],
          [3, 1]
        ]))
      })
      expect((await managed.sync()).synced).toBe(true)
      expect(managed.joinedGroupFor(spaceX, new Set())).toEqual({ joining: false })
    } finally {
      managed.dispose()
      await groups.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // Nightly 368 listed Groups with no enrollment gate, and opening one saved a device key the node never bound. The
  // client keeps that key and lists the Group as discovered each time the node refuses it.
  it('hides a refused Group until Plus has let devices enroll on this account, and never hides a joined one', async () => {
    const joined = {
      groupId: GROUP,
      name: 'testmaxx',
      revision: '1',
      myMemberId: '7'.repeat(32),
      role: 'owner',
      membersCanAddChannels: true,
      membersCanInvite: true,
      channels: [{ channelId: CHANNEL, name: 'general', isGeneral: true, unread: 0, unreadReplies: 0 }]
    }
    const refused = {
      groupId: 'd'.repeat(32),
      spaceId: SPACE,
      name: 'Group 222222',
      discovered: true,
      owned: true,
      epoch: 0,
      channels: []
    }
    const caps = [...CAPS, 'groups.hosted.sync', 'groups.hosted.clear']
    let enrollment: CborValue | undefined
    let reachable = true
    const dir = mkdtempSync(join(tmpdir(), 'hosted-refused-'))
    dirs.push(dir)
    const start = () => {
      const child = new Child((req) => {
        if (req.op === 'groups.issuers.set') return { result: { generation: req.input.generation } }
        if (req.op === 'groups.hosted.sync') return { result: { active: 0, pruned: 0 } }
        if (req.op === 'groups.list')
          return req.input.cursor ? { result: { groups: [refused] } } : { result: { groups: [joined], next: GROUP } }
        return { error: 'unsupported' }
      }, caps)
      const groups = new GroupService('p', dir, () => undefined, () => child, () => true, () => true)
      const transport = {
        available: async () => true,
        linked: () => true,
        account: () => 'acc',
        post: async () => {
          if (!reachable) throw new SpacesTransportError('unavailable')
          const reply = new Map<number, CborValue>([[1, []]])
          if (enrollment !== undefined) reply.set(3, enrollment)
          return { status: 200, body: encodeCbor(reply) }
        }
      }
      const managed = new ManagedHosted(join(dir, 'managed.json'), transport, groups, dir, async () => ({
        generation: 1,
        issuers: [ISSUER]
      }))
      const names = async () => [
        ...(await groups.call('groups.list', {})).groups,
        ...(await groups.call('groups.list', { cursor: GROUP })).groups
      ].map((group) => group.name)
      const stop = async () => {
        managed.dispose()
        await groups.close()
      }
      return { child, managed, names, stop }
    }

    let run = start()
    // Before Plus has answered, and when it answers without enrollment, only the joined Group is listed.
    expect(await run.names()).toEqual(['testmaxx'])
    await run.managed.sync()
    expect(await run.names()).toEqual(['testmaxx'])
    // Nothing is erased: the saved key is what lets this device join later.
    expect(run.child.ops()).not.toContain('groups.hosted.clear')
    // Plus lets devices enroll: the Group is offered again.
    enrollment = 1
    await run.managed.sync()
    expect(await run.names()).toEqual(['testmaxx', UNREAD_GROUP_NAME])
    await run.stop()
    // That holds across a restart while Plus can't be reached.
    reachable = false
    run = start()
    await run.managed.sync()
    expect(await run.names()).toEqual(['testmaxx', UNREAD_GROUP_NAME])
    // Enrollment turned off again: this device may have joined it meanwhile, and a joined Group the node refuses for a
    // moment looks the same, so it stays listed.
    reachable = true
    enrollment = undefined
    await run.managed.sync()
    expect(await run.names()).toEqual(['testmaxx', UNREAD_GROUP_NAME])
    await run.stop()
  })

  it('has the windows read their Groups again once for each Group another device made, or that is gone', async () => {
    const own = 'a'.repeat(32)
    const made = 'b'.repeat(32)
    let listed = [own]
    let enrollment: CborValue | undefined = 1
    let reachable = true
    let gen = 1
    let during: (() => void) | undefined
    let asked = 0
    let stored: string[] = []
    const dir = mkdtempSync(join(tmpdir(), 'hosted-told-'))
    dirs.push(dir)
    const row = (space: string) => ({ groupId: space, spaceId: space, name: `Group ${space.slice(0, 6)}`, discovered: true, owned: true, epoch: 0, channels: [] })
    const child = new Child((req) => {
      if (req.op === 'groups.issuers.set') return { result: { generation: req.input.generation } }
      if (req.op === 'groups.list') return { result: { groups: stored.map(row) } }
      if (req.op !== 'groups.hosted.sync') return { error: 'unsupported' }
      const next = (req.input.spaces as { spaceId: string }[]).map((space) => space.spaceId)
      const pruned = stored.filter((space) => !next.includes(space)).length
      stored = next
      return { result: { active: next.length, pruned } }
    }, [...CAPS, 'groups.hosted.sync', 'groups.hosted.clear'])
    const changed = vi.fn()
    const groups = new GroupService('p', dir, changed, () => child, () => true, () => true)
    const transport = {
      available: async () => true,
      linked: () => true,
      account: () => 'acc',
      linkGeneration: () => gen,
      post: async () => {
        asked++
        during?.()
        if (!reachable) throw new SpacesTransportError('unavailable')
        const items = listed.map((space) => new Map<number, CborValue>([[1, Buffer.from(space, 'hex')], [2, 'active'], [3, 'owner']]))
        const reply = new Map<number, CborValue>([[1, items]])
        if (enrollment !== undefined) reply.set(3, enrollment)
        return { status: 200, body: encodeCbor(reply) }
      }
    }
    const managed = new ManagedHosted(join(dir, 'managed.json'), transport, groups, dir, async () => ({ generation: 1, issuers: [ISSUER] }))
    const told = async () => {
      changed.mockClear()
      await managed.sync()
      // Only the list: a window that has to connect again would close what the person has open.
      expect(changed.mock.calls.every(([reason]) => reason === 'list')).toBe(true)
      return changed.mock.calls.length
    }
    const names = async () => (await groups.call('groups.list', {})).groups.map((group) => group.name)
    try {
      await told()
      expect(await told()).toBe(0)
      // Another device makes a Group while Plus can't be reached: nothing yet, then once.
      listed = [own, made]
      reachable = false
      expect(await told()).toBe(0)
      reachable = true
      // An answer that belongs to an earlier sign-in says nothing.
      during = () => void gen++
      expect(await told()).toBe(0)
      during = undefined
      expect(await told()).toBe(1)
      expect(await names()).toEqual([UNREAD_GROUP_NAME, UNREAD_GROUP_NAME])
      expect(await told()).toBe(0)
      // Deleted there, and made again.
      listed = [own]
      expect(await told()).toBe(1)
      listed = [own, made]
      expect(await told()).toBe(1)
      // Plus stops letting devices in: what was only discovered goes, once.
      enrollment = undefined
      expect(await told()).toBe(1)
      expect(await names()).toEqual([])
      expect(await told()).toBe(0)
      // After an account switch it is asked anew.
      asked = 0
      gen++
      enrollment = 1
      changed.mockClear()
      await managed.onLinkChanged(gen, true, 'another account')
      expect(asked).toBe(1)
      expect(changed).toHaveBeenCalledWith('list')
    } finally {
      vi.useRealTimers()
      managed.dispose()
      await groups.close()
    }
  })

  it('lists the Groups once for each change Plus tells, also one missed while away, and nothing by time while it works', async () => {
    let listed: string[] = []
    let gen = 1
    let asked = 0
    let hold: Promise<void> | undefined
    let failing = false
    const dir = mkdtempSync(join(tmpdir(), 'hosted-heard-'))
    dirs.push(dir)
    const child = new Child((req) => {
      if (req.op === 'groups.issuers.set') return { result: { generation: req.input.generation } }
      if (req.op === 'groups.hosted.sync') return { result: { active: listed.length, pruned: 0 } }
      return { error: 'unsupported' }
    }, [...CAPS, 'groups.hosted.sync', 'groups.hosted.clear'])
    const changed = vi.fn()
    const groups = new GroupService('p', dir, changed, () => child, () => true, () => true)
    const transport = {
      available: async () => true,
      linked: () => true,
      account: () => 'acc',
      linkGeneration: () => gen,
      post: async () => {
        asked++
        // What Plus had when it was asked, however late the answer comes.
        const items = listed.map((space) => new Map<number, CborValue>([[1, Buffer.from(space, 'hex')], [2, 'active'], [3, 'owner']]))
        const fails = failing
        await hold
        if (fails) throw new SpacesTransportError('unreachable')
        return { status: 200, body: encodeCbor(new Map<number, CborValue>([[1, items], [3, 1]])) }
      }
    }
    const managed = new ManagedHosted(join(dir, 'managed.json'), transport, groups, dir, async () => ({ generation: 1, issuers: [ISSUER] }))
    const told = () => changed.mock.calls.filter(([reason]) => reason === 'list').length
    const settled = () => vi.advanceTimersByTimeAsync(100)
    try {
      await managed.onLinkChanged(gen, true, 'account')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
      managed.heardFromPlus({ live: true, seq: 1 })
      await settled()
      asked = 0
      changed.mockClear()
      // Longer than every wait there used to be, up to the hourly one.
      await vi.advanceTimersByTimeAsync(2 * 3_600_000)
      expect(asked).toBe(0)
      listed = ['a'.repeat(32)]
      managed.heardFromPlus({ live: true, seq: 2 })
      await settled()
      expect([asked, told()]).toEqual([1, 1])
      // Said twice, or by another device as well: the same change.
      managed.heardFromPlus({ live: true, seq: 2 })
      managed.heard()
      await settled()
      expect(asked).toBe(1)
      // Two more changes while an older answer is on its way: exactly one more read, which has both.
      let release = () => undefined as void
      hold = new Promise((resolve) => (release = resolve))
      managed.heardFromPlus({ live: true, seq: 3 })
      await settled()
      expect(asked).toBe(2)
      listed = ['a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32)]
      managed.heardFromPlus({ live: true, seq: 4 })
      managed.heardFromPlus({ live: true, seq: 5 })
      hold = undefined
      release()
      await settled()
      expect([asked, told()]).toEqual([3, 2])
      // Away, and back with nothing missed; then with something missed.
      managed.heardFromPlus({ live: false })
      managed.heardFromPlus({ live: true, seq: 5 })
      await settled()
      expect(asked).toBe(3)
      managed.heardFromPlus({ live: false })
      listed = [...listed, 'd'.repeat(32)]
      managed.heardFromPlus({ live: true, seq: 6 })
      await settled()
      expect([asked, told()]).toEqual([4, 3])
      // A change is told while the list for the one before is on its way, and that list fails: once more, for the new one.
      failing = true
      hold = new Promise((resolve) => (release = resolve))
      managed.heardFromPlus({ live: true, seq: 7 })
      await settled()
      listed = [...listed, 'e'.repeat(32)]
      managed.heardFromPlus({ live: true, seq: 8 })
      failing = false
      hold = undefined
      release()
      await settled()
      expect([asked, told()]).toEqual([6, 4])
      // Another account's numbers mean nothing for this one: it is listed even though the number is the same.
      await managed.onLinkChanged(++gen, true, 'other')
      asked = 0
      managed.heardFromPlus({ live: true, seq: 6 })
      await settled()
      expect(asked).toBe(1)
    } finally {
      vi.useRealTimers()
      managed.dispose()
      await groups.close()
    }
  })

  /**
   * A list that fails while Plus's stream is live (#4051). Inputs: how it fails (no answer, busy, a proxy's page, the
   * client; or refused for good), what comes in a pause or during a try (a word, a window), and what ends it (it worked,
   * a refusal, signing out, another sign-in, a new helper, dispose).
   */
  function failingList(creations: Record<string, unknown> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'hosted-again-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'managed.json'), JSON.stringify({ v: 1, creations }))
    const [a, b] = ['a'.repeat(32), 'b'.repeat(32)]
    const refusal = (status: number, code: string) => async () => ({ status, body: encodeCbor(new Map([[1, code]])) })
    const w = {
      a,
      b,
      listed: [a],
      gen: 1,
      linked: true,
      asked: 0,
      caps: [...CAPS, 'groups.hosted.sync', 'groups.hosted.clear'],
      clientError: undefined as string | undefined,
      /** What Plus answers instead of its list. */
      fails: undefined as (() => Promise<{ status: number; body: Uint8Array }>) | undefined,
      lost: async () => Promise.reject(new SpacesTransportError('unavailable')),
      refusal,
      seq: 1
    }
    const row = (space: string) => ({ groupId: space, spaceId: space, name: `Group ${space.slice(0, 6)}`, discovered: true, owned: true, epoch: 0, channels: [] })
    let stored: string[] = []
    const child = new Child((req) => {
      if (req.op === 'groups.issuers.set') return { result: { generation: req.input.generation } }
      if (req.op === 'groups.hosted.clear') return { result: { cleared: 0 } }
      if (req.op === 'groups.list') return { result: { groups: stored.map(row) } }
      if (req.op === 'groups.info') return { error: 'unavailable' }
      if (req.op !== 'groups.hosted.sync') return { error: 'unsupported' }
      if (w.clientError) return { error: w.clientError }
      stored = (req.input.spaces as { spaceId: string }[]).map((space) => space.spaceId)
      return { result: { active: stored.length, pruned: 0 } }
    }, w.caps)
    const changed = vi.fn()
    const groups = new GroupService('p', dir, changed, () => child, () => true, () => true)
    const transport = {
      available: async () => true,
      linked: () => w.linked,
      account: () => 'acc',
      linkGeneration: () => w.gen,
      post: async () => {
        w.asked++
        if (w.fails) return w.fails()
        const items = w.listed.map((space) => new Map<number, CborValue>([[1, Buffer.from(space, 'hex')], [2, 'active'], [3, 'owner']]))
        return { status: 200, body: encodeCbor(new Map<number, CborValue>([[1, items], [3, 1]])) }
      }
    }
    const managed = new ManagedHosted(join(dir, 'managed.json'), transport, groups, dir, async () => ({ generation: 1, issuers: [ISSUER] }))
    return {
      w,
      child,
      groups,
      managed,
      told: () => changed.mock.calls.filter(([reason]) => reason === 'list').length,
      names: async () => (await groups.call('groups.list', {})).groups.map((group) => group.groupId),
      word: () => managed.heardFromPlus({ live: true, seq: ++w.seq }),
      /** What a window sends when it comes back to the front (`onFocusSync` in profileGroups.ts). */
      focus: () => hostedCall(new HostedGroups('p', transport, undefined, managed), 'groups.hosted.sync', {}),
      settled: () => vi.advanceTimersByTimeAsync(0),
      /** Signed in, connected and listed, with nothing left to do. */
      async start() {
        vi.spyOn(Math, 'random').mockReturnValue(0)
        await managed.onLinkChanged(w.gen, true, 'account')
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
        managed.heardFromPlus({ live: true, seq: 1 })
        await vi.advanceTimersByTimeAsync(0)
        w.asked = 0
        changed.mockClear()
      },
      async stop() {
        managed.dispose()
        vi.useRealTimers()
        vi.restoreAllMocks()
        await groups.close()
      }
    }
  }

  it('shows Groups made elsewhere although their list failed: it asks again after growing pauses, until it worked', async () => {
    const run = failingList()
    const { w } = run
    try {
      await run.start()
      w.fails = w.lost
      w.listed = [w.a, w.b]
      run.word()
      await run.settled()
      expect(w.asked).toBe(1)
      for (const seconds of [1, 2, 4, 8, 16, 32, 60, 60]) {
        const before = w.asked
        await vi.advanceTimersByTimeAsync(seconds * 1_000 - 1)
        expect(w.asked).toBe(before)
        await vi.advanceTimersByTimeAsync(1)
        expect(w.asked).toBe(before + 1)
      }
      w.fails = undefined
      await vi.advanceTimersByTimeAsync(60_000)
      expect([w.asked, run.told()]).toEqual([10, 1])
      // Right again: nothing waits and nothing asks.
      expect(vi.getTimerCount()).toBe(0)
      expect(await run.names()).toEqual([w.a, w.b])
      await vi.advanceTimersByTimeAsync(2 * 3_600_000)
      expect(w.asked).toBe(10)
      // The next failure starts with a short pause again.
      w.fails = w.lost
      run.word()
      await run.settled()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(w.asked).toBe(12)
    } finally {
      await run.stop()
    }
  })

  it.each(['a word from Plus', 'a window that reads its Groups', 'a window that comes to the front'] as const)('%s ends the pause, and is not lost during a try that fails', async (what) => {
    const run = failingList()
    const { w } = run
    const hear = () => {
      if (what === 'a word from Plus') run.word()
      else if (what === 'a window that reads its Groups') run.managed.requestSync()
      else void run.focus()
    }
    try {
      await run.start()
      w.fails = w.lost
      run.word()
      await run.settled()
      await vi.advanceTimersByTimeAsync(7_000)
      expect(w.asked).toBe(4)
      hear()
      await run.settled()
      expect(w.asked).toBe(5)
      // While a try is on its way: once more right after it, and then a pause again.
      let lose = () => undefined as void
      w.fails = () => new Promise((_resolve, reject) => (lose = () => reject(new SpacesTransportError('unavailable'))))
      await vi.advanceTimersByTimeAsync(8_000)
      expect(w.asked).toBe(6)
      hear()
      await run.settled()
      expect(w.asked).toBe(6)
      w.fails = w.lost
      lose()
      await run.settled()
      expect(w.asked).toBe(7)
      // Settled by it: the pause that was left is over too.
      w.fails = undefined
      hear()
      await run.settled()
      expect(w.asked).toBe(8)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      await run.stop()
    }
  })

  it('words of other devices, however many, end no pause and ask nothing after a refusal', async () => {
    const run = failingList()
    const { w, managed } = run
    try {
      await run.start()
      managed.heardFromPlus({ live: false })
      w.fails = w.lost
      w.listed = [w.a, w.b]
      managed.heard()
      await run.settled()
      expect(w.asked).toBe(1)
      for (const seconds of [1, 2, 4]) {
        const before = w.asked
        for (let i = 0; i < 9; i++) {
          managed.heard()
          await vi.advanceTimersByTimeAsync(seconds * 100)
        }
        expect(w.asked).toBe(before)
        await vi.advanceTimersByTimeAsync(seconds * 100)
        expect(w.asked).toBe(before + 1)
      }
      // What they said is in the next list that works, and then one is heard again.
      w.fails = undefined
      await vi.advanceTimersByTimeAsync(8_000)
      expect([w.asked, await run.names()]).toEqual([5, [w.a, w.b]])
      w.fails = w.refusal(401, 'unauthorized')
      managed.heard()
      await run.settled()
      expect(w.asked).toBe(6)
      managed.heard()
      managed.heard()
      await run.settled()
      expect([w.asked, vi.getTimerCount()]).toEqual([6, 0])
    } finally {
      await run.stop()
    }
  })

  it('a window that comes to the front after a refusal has the list tried until it works, also when its own try is lost', async () => {
    const run = failingList()
    const { w } = run
    try {
      await run.start()
      w.fails = w.refusal(401, 'unauthorized')
      w.listed = [w.a, w.b]
      run.word()
      await run.settled()
      expect([w.asked, vi.getTimerCount()]).toEqual([1, 0])
      w.fails = w.lost
      expect(await run.focus()).toMatchObject({ synced: false })
      expect(w.asked).toBe(2)
      w.fails = undefined
      await vi.advanceTimersByTimeAsync(2_000)
      expect(w.asked).toBe(3)
      expect(await run.names()).toEqual([w.a, w.b])
    } finally {
      await run.stop()
    }
  })

  it('a window that comes to the front while the list is being refused has it asked once more', async () => {
    const run = failingList()
    const { w } = run
    try {
      await run.start()
      let refuse = () => undefined as void
      const refused = w.refusal(401, 'unauthorized')
      w.fails = () => new Promise((resolve) => (refuse = () => void refused().then(resolve)))
      w.listed = [w.a, w.b]
      run.word()
      await run.settled()
      const focus = run.focus()
      await run.settled()
      expect(w.asked).toBe(1)
      w.fails = undefined
      refuse()
      await focus
      await run.settled()
      expect([w.asked, vi.getTimerCount()]).toEqual([2, 0])
      expect(await run.names()).toEqual([w.a, w.b])
    } finally {
      await run.stop()
    }
  })

  type FailingList = ReturnType<typeof failingList>['w']
  it.each<[string, (w: FailingList) => void, boolean]>([
    ['Plus is busy', (w) => (w.fails = w.refusal(429, 'rate_limited')), true],
    ['Plus is down', (w) => (w.fails = w.refusal(503, 'unavailable')), true],
    ['something in front of Plus answers', (w) => (w.fails = async () => ({ status: 404, body: new TextEncoder().encode('<html>') })), true],
    ['the client could not save it', (w) => (w.clientError = 'storage_unavailable'), true],
    ['the sign-in is refused', (w) => (w.fails = w.refusal(401, 'unauthorized')), false],
    // The other fixed answers of Plus (docs/spaces-api.md) and of the helper (plus/spaces.rs) to this same request.
    ['Plus does not take this version', (w) => (w.fails = w.refusal(400, 'version')), false],
    ['Plus calls it malformed', (w) => (w.fails = w.refusal(400, 'invalid')), false],
    ['Plus finds it too large', (w) => (w.fails = w.refusal(413, 'too_large')), false],
    ['Plus has Groups switched off', (w) => (w.fails = w.refusal(404, 'not_found')), false],
    ['Plus failed inside', (w) => (w.fails = w.refusal(500, 'internal')), true],
    ['the helper finds it too large', (w) => (w.fails = async () => Promise.reject(new SpacesTransportError('too_large'))), false],
    ['the account has no Plus', (w) => (w.fails = w.refusal(402, 'not_plus')), false],
    ['the helper is signed out', (w) => (w.fails = async () => Promise.reject(new SpacesTransportError('not_linked'))), false],
    ['the client cannot do it', (w) => (w.clientError = 'unsupported'), false],
    ['the client lacks the operations', (w) => w.caps.splice(0, w.caps.length, 'groups.list'), false]
  ])('when %s, it asks again only if that can pass', async (_what, fail, again) => {
    const run = failingList()
    const { w } = run
    const sync = vi.spyOn(run.managed, 'sync')
    try {
      await run.start()
      fail(w)
      sync.mockClear()
      run.word()
      await run.settled()
      expect(sync.mock.calls.length).toBe(1)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(sync.mock.calls.length).toBe(again ? 3 : 1)
      expect(vi.getTimerCount()).toBe(again ? 1 : 0)
      // Something new is asked for all the same.
      const lists = sync.mock.calls.length
      run.word()
      await run.settled()
      expect(sync.mock.calls.length).toBe(lists + 1)
    } finally {
      await run.stop()
    }
  })

  it.each(['signing out', 'another account', 'closing the profile'])('%s ends the pause and what was asked for', async (what) => {
    const run = failingList()
    const { w, managed } = run
    try {
      await run.start()
      w.fails = w.lost
      run.word()
      await run.settled()
      expect(vi.getTimerCount()).toBe(1)
      w.asked = 0
      if (what === 'closing the profile') managed.dispose()
      else {
        w.fails = undefined
        w.linked = what === 'another account'
        await managed.onLinkChanged(++w.gen, w.linked, w.linked ? 'other' : undefined)
      }
      await run.settled()
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(600_000)
      // The other account's own list, once.
      expect(w.asked).toBe(what === 'another account' ? 1 : 0)
    } finally {
      await run.stop()
    }
  })

  it('tries again for the account signed in now while the last one\'s list never answers', async () => {
    const run = failingList()
    const { w, managed } = run
    try {
      await run.start()
      w.fails = () => new Promise(() => undefined)
      run.word()
      await run.settled()
      w.fails = w.lost
      await managed.onLinkChanged(++w.gen, true, 'other')
      w.asked = 0
      w.fails = undefined
      await vi.advanceTimersByTimeAsync(1_000)
      expect(w.asked).toBe(1)
      expect(await run.names()).toEqual([w.a])
    } finally {
      await run.stop()
    }
  })

  it('a creation and a join go on at each word although the list fails, and not at each try', async () => {
    const run = failingList({ [OP]: { name: 'Mine', displayName: 'Ana', state: 'reserving', devicePublicKey: DEVICE } })
    const { w, child } = run
    const joins = () => child.ops().filter((op) => op === 'groups.info').length
    try {
      await run.start()
      await run.names()
      await run.settled()
      const before = [run.told(), joins()]
      w.fails = w.lost
      run.word()
      await run.settled()
      expect([run.told(), joins()]).toEqual([before[0] + 1, before[1] + 1])
      await vi.advanceTimersByTimeAsync(15_000)
      expect([run.told(), joins()]).toEqual([before[0] + 1, before[1] + 1])
      // In a pause as well: neither waits for the list.
      w.fails = () => new Promise(() => undefined)
      run.word()
      await run.settled()
      expect([run.told(), joins()]).toEqual([before[0] + 2, before[1] + 2])
    } finally {
      await run.stop()
    }
  })

  it('has the windows open a Group made here once a list that failed shows it', async () => {
    const run = failingList({ [OP]: { name: 'Mine', displayName: 'Ana', state: 'reserving', devicePublicKey: DEVICE } })
    const { w } = run
    try {
      await run.start()
      w.fails = w.lost
      run.word()
      await run.settled()
      const before = run.told()
      w.fails = undefined
      await vi.advanceTimersByTimeAsync(1_000)
      // No Group is new to the windows, so only the creation has them read again.
      expect(run.told()).toBe(before + 1)
    } finally {
      await run.stop()
    }
  })

  it('does not give a window the list of the last helper once another one runs', async () => {
    const run = failingList()
    const { w, managed } = run
    try {
      await run.start()
      expect(await managed.syncShared()).toMatchObject({ synced: true })
      expect(w.asked).toBe(0)
      // `EnginePlus.attach`: the generation moves before anything is said, and nobody is signed in until then.
      w.gen++
      w.linked = false
      expect(await managed.syncShared()).toMatchObject({ synced: false })
      w.linked = true
      expect(await managed.syncShared()).toMatchObject({ synced: true })
      expect(w.asked).toBe(1)
    } finally {
      await run.stop()
    }
  })

  it('takes a burst of lists far above the old limit of 8, answers each, and has no window list again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hosted-busy-'))
    dirs.push(dir)
    let release = () => undefined as void
    const held = new Promise<void>((resolve) => (release = resolve))
    const child = new Child(() => ({ result: { groups: [] } }), CAPS, (op) => (op === 'groups.list' ? held : undefined))
    const changed = vi.fn()
    const groups = new GroupService('p', dir, changed, () => child, () => true, () => true)
    try {
      const under = Array.from({ length: 40 }, () => groups.call('groups.list', {}))
      release()
      await expect(Promise.all(under)).resolves.toHaveLength(40)
      // Nothing was refused, so nobody is told to read again.
      expect(changed).not.toHaveBeenCalled()
    } finally {
      await groups.close()
    }
  })

  it('speaks to the other devices of a hosted Group it joins, leaves and joins again, and not of a private one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hosted-moved-'))
    dirs.push(dir)
    const row = {
      groupId: GROUP, name: 'Trip', revision: '1', myMemberId: '7'.repeat(32), role: 'member', membersCanAddChannels: true,
      membersCanInvite: true, channels: [{ channelId: CHANNEL, name: 'general', isGeneral: true, unread: 0, unreadReplies: 0 }]
    }
    const open = { ev: 'pass.needed', purpose: 'open', groupId: GROUP, spaceId: SPACE, devicePublicKey: DEVICE }
    let inside = true
    const child = new Child((req) => {
      if (req.op === 'groups.list') return inside ? { events: [open], result: { groups: [row] } } : { result: { groups: [] } }
      if (req.op === 'groups.pass.supply') return { result: { accepted: true } }
      return { error: 'unsupported' }
    })
    const groups = new GroupService('p', dir, vi.fn(), () => child, () => true, () => true)
    const moved = vi.fn()
    const managed = new ManagedHosted(join(dir, 'managed.json'), helper().transport, groups, dir, undefined, moved)
    const list = async () => {
      // The pass is supplied after the first answer, and the Group is noted as this device's own at the next one.
      for (let i = 0; i < 3; i++) await groups.call('groups.list', {})
    }
    try {
      await list()
      expect(moved).toHaveBeenCalledTimes(1)
      managed.left('9'.repeat(32))
      expect(moved).toHaveBeenCalledTimes(1)
      inside = false
      managed.left(GROUP)
      expect(moved).toHaveBeenCalledTimes(2)
      await list()
      inside = true
      await list()
      expect(moved).toHaveBeenCalledTimes(3)
    } finally {
      managed.dispose()
      await groups.close()
    }
  })

  /** A client process holding the account's Groups on `disk`, which outlives it as `client.sqlite` does. */
  function accountWorld() {
    const row = (name: string) => ({
      groupId: createHash('sha256').update(name).digest('hex').slice(0, 32),
      name,
      revision: '1',
      myMemberId: '7'.repeat(32),
      role: 'owner',
      membersCanAddChannels: true,
      membersCanInvite: true,
      channels: [{ channelId: CHANNEL, name: 'general', isGeneral: true, unread: 0, unreadReplies: 0 }]
    })
    const dir = mkdtempSync(join(tmpdir(), 'hosted-account-'))
    dirs.push(dir)
    pinned(dir, [ISSUER])
    const world = {
      disk: ['Private', 'Account A plans'],
      clear: 'ok' as 'ok' | 'storage_unavailable',
      /** What each operation's answer waits for. */
      holds: new Map<string, Promise<unknown>>(),
      /** How many of the next client processes end at once. */
      crashes: 0,
      heads: '0',
      passes: false,
      ops: [] as string[],
      gen: 1,
      linked: true,
      row,
      path: join(dir, 'managed.json'),
      journal: () => JSON.parse(readFileSync(join(dir, 'managed.json'), 'utf8')) as Record<string, unknown>,
      start() {
        const spawn = () => {
          let killed = false
          const child = new Child((req) => {
            if (req.op === 'groups.issuers.set') return { result: { generation: req.input.generation } }
            if (req.op === 'groups.hosted.sync') return { result: { active: 0, pruned: 0 } }
            if (req.op === 'groups.hosted.clear') {
              if (world.clear !== 'ok') return { error: world.clear }
              const cleared = world.disk.length - 1
              world.disk = ['Private']
              return { result: { cleared } }
            }
            if (req.op === 'groups.list') return { result: { groups: world.disk.map(row) } }
            if (req.op === 'groups.watch')
              return { result: { groupId: req.input.groupId, channels: [{ channelId: CHANNEL, place: 'p', head: world.heads }] } }
            if (req.op === 'groups.open' && world.passes)
              return { events: [{ ev: 'pass.needed', purpose: 'open', groupId: GROUP, spaceId: SPACE }], error: 'pass_required' }
            return { error: 'unsupported' }
          }, [...CAPS, 'groups.hosted.sync', 'groups.hosted.clear', 'groups.watch'], (op) => {
            if (op !== 'hello') world.ops.push(op)
            return world.holds.get(op)
          })
          if (world.crashes > 0) {
            world.crashes--
            queueMicrotask(() => child.emit('close'))
          }
          child.kill = vi.fn(() => {
            if (!killed) queueMicrotask(() => child.emit('close'))
            return (killed = true)
          })
          return child
        }
        const groups = new GroupService('p', dir, () => undefined, spawn, () => true, () => true)
        const transport = {
          available: async () => true,
          linked: () => world.linked,
          account: () => 'acc',
          linkGeneration: () => world.gen,
          post: async () => ({ status: 200, body: encodeCbor(new Map<number, CborValue>([[1, []]])) })
        }
        const managed = new ManagedHosted(join(dir, 'managed.json'), transport, groups, dir, async () => ({
          generation: 1,
          issuers: [ISSUER]
        }))
        const names = () =>
          groups.call('groups.list', {}).then(
            (page) => page.groups.map((group) => group.name),
            (error: { code?: string }) => error.code
          )
        const account = (name?: string) => {
          world.linked = !!name
          return managed.onLinkChanged(++world.gen, !!name, name)
        }
        const stop = async () => {
          managed.dispose()
          await groups.close()
        }
        return { groups, managed, names, account, stop }
      }
    }
    return world
  }

  it.each([
    ['client', 'account-b'],
    ['client', undefined],
    ['Plus', 'account-b']
  ] as const)(
    'with every slot waiting on the %s, nothing of the last account is answered once the account is %s',
    async (held, next) => {
      const world = accountWorld()
      const run = world.start()
      await run.account('account-a')
      expect(await run.names()).toEqual(['Private', 'Account A plans'])
      // Eight reads that never end, the most the client takes at once: one it never answers, or a pass Plus never gives.
      if (held === 'client') world.holds.set('groups.open', new Promise(() => undefined))
      else {
        world.passes = true
        run.groups.setPassBroker(() => new Promise(() => undefined))
      }
      const old = Array.from({ length: 8 }, () =>
        run.groups
          .call('groups.open', { groupId: world.row('Account A plans').groupId, channelId: CHANNEL })
          .then(() => 'answered', (error: { code?: string }) => error.code)
      )
      await vi.waitFor(() => expect(world.ops.at(-1)).toBe('groups.open'))
      const changed = run.account(next)
      // Asked at the very moment of the change, before the clear has run.
      expect(await run.names()).toEqual(['Private'])
      await changed
      if (held === 'client') expect(await Promise.all(old)).toEqual(Array(8).fill('unavailable'))
      expect(world.disk).toEqual(['Private'])
      expect(world.journal().clearing).toBeUndefined()
      await run.stop()
    }
  )

  it('answers no Group until a refused clear succeeds, also after a restart', async () => {
    const world = accountWorld()
    let run = world.start()
    await run.account('account-a')
    world.clear = 'storage_unavailable'
    await run.account('account-b')
    expect(await run.names()).toBe('unavailable')
    expect(await run.managed.sync()).toMatchObject({ synced: false })
    await run.stop()
    run = world.start()
    expect(await run.names()).toBe('unavailable')
    world.clear = 'ok'
    expect(await run.names()).toEqual(['Private'])
    // Done once: what the new account adds is never cleared.
    world.disk.push('Account B plans')
    await run.stop()
    run = world.start()
    await run.account('account-b')
    expect(await run.names()).toEqual(['Private', 'Account B plans'])
    await run.stop()
  })

  it('a client that ends before it answers has not cleared anything', async () => {
    const world = accountWorld()
    const run = world.start()
    await run.account('account-a')
    await run.names()
    // The process ends, and the next two end too: the clear, and its retry when the new account syncs.
    ;(run.groups as unknown as { session?: { stop(): void } }).session?.stop()
    await vi.waitFor(() => expect((run.groups as unknown as { session?: unknown }).session).toBeUndefined())
    world.crashes = 2
    await run.account('account-b')
    expect(world.disk).toContain('Account A plans')
    expect(await run.names()).toEqual(['Private'])
    await run.stop()
  })

  it('clears for another account that is the first one seen after a restart', async () => {
    const world = accountWorld()
    let run = world.start()
    await run.account('account-a')
    await run.stop()
    run = world.start()
    await run.account('account-b')
    expect(await run.names()).toEqual(['Private'])
    world.disk.push('Account B plans')
    await run.stop()
    run = world.start()
    await run.account('account-b')
    expect(await run.names()).toEqual(['Private', 'Account B plans'])
    await run.stop()
  })

  it('saves whose Groups these are as soon as it can, when it could not at first', async () => {
    const world = accountWorld()
    let run = world.start()
    const block = () => {
      rmSync(world.path, { recursive: true, force: true })
      mkdirSync(join(world.path, 'x'), { recursive: true })
    }
    await run.names()
    block()
    await run.account('account-a')
    rmSync(world.path, { recursive: true })
    expect(await run.names()).toEqual(['Private', 'Account A plans'])
    const saved = readFileSync(world.path)
    // The switch leaves nothing on disk: the clear fails, and its note can't be saved.
    block()
    world.clear = 'storage_unavailable'
    await run.account('account-b')
    await run.stop()
    rmSync(world.path, { recursive: true })
    writeFileSync(world.path, saved)
    world.clear = 'ok'
    run = world.start()
    await run.account('account-b')
    expect(await run.names()).toEqual(['Private'])
    await run.stop()
  })

  it('after two quick changes, answers only once the last clear is done', async () => {
    const world = accountWorld()
    const run = world.start()
    await run.account('account-a')
    const clears = () => world.ops.filter((op) => op === 'groups.hosted.clear').length
    let first!: () => void
    world.holds.set('groups.hosted.clear', new Promise<void>((resolve) => (first = resolve)))
    const b = run.account('account-b')
    let answered = false
    const list = run.names().then((names) => ((answered = true), names))
    await new Promise((resolve) => setImmediate(resolve))
    const c = run.account('account-c')
    let second!: () => void
    world.holds.set('groups.hosted.clear', new Promise<void>((resolve) => (second = resolve)))
    first()
    await vi.waitFor(() => expect(clears()).toBe(2))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(answered).toBe(false)
    expect(world.journal().clearing).toBe(true)
    second()
    await Promise.all([b, c])
    expect(await list).toEqual(['Private'])
    expect(world.journal().clearing).toBeUndefined()
    await run.stop()
  })

  it('a watch that was still starting when the account changed is refused', async () => {
    const world = accountWorld()
    const run = world.start()
    await run.account('account-a')
    world.heads = '123'
    let hello!: () => void
    ;(run.groups as unknown as { session?: { stop(): void } }).session?.stop()
    await vi.waitFor(() => expect((run.groups as unknown as { session?: unknown }).session).toBeUndefined())
    world.holds.set('hello', new Promise<void>((resolve) => (hello = resolve)))
    const watch = run.groups
      .watch({ groupId: world.row('Account A plans').groupId, channelIds: [CHANNEL] }, 'window', () => undefined)
      .then((reply) => reply.channels[0].head, (error: { code?: string }) => error.code)
    const changed = run.account('account-b')
    hello()
    expect(await watch).toBe('unavailable')
    await changed
    await run.stop()
  })

  it('a clear that could not be noted as done is not run again, and nothing is answered until it is noted', async () => {
    const world = accountWorld()
    const run = world.start()
    await run.account('account-a')
    let cleared!: () => void
    world.holds.set('groups.hosted.clear', new Promise<void>((resolve) => (cleared = resolve)))
    const changed = run.account('account-b')
    // A folder in the journal's place: it can't be written.
    rmSync(world.path)
    mkdirSync(join(world.path, 'x'), { recursive: true })
    cleared()
    await changed
    expect(await run.names()).toBe('unavailable')
    // The same account is reported again, by name and without.
    await run.managed.onLinkChanged(++world.gen, true, undefined)
    await run.account('account-b')
    rmSync(world.path, { recursive: true })
    expect(await run.names()).toEqual(['Private'])
    expect(world.ops.filter((op) => op === 'groups.hosted.clear')).toHaveLength(1)
    await run.stop()
  })

  it('clears for another account also when Mousse ID named none in between', async () => {
    const world = accountWorld()
    const run = world.start()
    await run.account('account-a')
    world.linked = true
    await run.managed.onLinkChanged(++world.gen, true, undefined)
    await run.account('account-a')
    expect(await run.names()).toEqual(['Private', 'Account A plans'])
    await run.managed.onLinkChanged(++world.gen, true, undefined)
    await run.account('account-b')
    expect(await run.names()).toEqual(['Private'])
    await run.stop()
  })

  it("names whose Groups these are for a bot's notes: the same for one account, never another's, and nobody while unsure", async () => {
    const world = accountWorld()
    world.linked = false
    let run = world.start()
    expect(run.managed.groupsOwner()).toBe('local')
    // Signed in, and Mousse ID has not named the account yet.
    world.linked = true
    expect(run.managed.groupsOwner()).toBeUndefined()
    await run.account('account-a')
    const a = run.managed.groupsOwner()
    expect(a).toMatch(/^[0-9a-f]{32}$/)
    await run.managed.onLinkChanged(++world.gen, true, undefined)
    expect(run.managed.groupsOwner()).toBe(a)
    await run.stop()
    // Known again after a restart, before Mousse ID answers.
    run = world.start()
    expect(run.managed.groupsOwner()).toBe(a)
    let cleared!: () => void
    world.holds.set('groups.hosted.clear', new Promise<void>((resolve) => (cleared = resolve)))
    const changed = run.account('account-b')
    expect(run.managed.groupsOwner()).toBeUndefined()
    cleared()
    await changed
    const b = run.managed.groupsOwner()
    expect(b).toMatch(/^[0-9a-f]{32}$/)
    expect(b).not.toBe(a)
    world.holds.clear()
    await run.account('account-a')
    expect(run.managed.groupsOwner()).toBe(a)
    await run.account(undefined)
    expect(run.managed.groupsOwner()).toBe('local')
    await run.stop()
  })

  it('keeps the Groups and their keys while the same account stays signed in across restarts', async () => {
    const world = accountWorld()
    for (let i = 0; i < 2; i++) {
      const run = world.start()
      await run.account('account-a')
      await run.account('account-a')
      expect(await run.names()).toEqual(['Private', 'Account A plans'])
      await run.stop()
    }
    expect(world.ops).not.toContain('groups.hosted.clear')
  })

  // Builds before this one let a device join while enrollment was on and kept no note of it.
  it('says which joined Group a refused one is, by its Space and never by its name, until it is left or another account signs in', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hosted-joined-id-'))
    dirs.push(dir)
    const own = {
      groupId: GROUP, name: 'Plans', revision: '1', myMemberId: '7'.repeat(32), role: 'owner', membersCanAddChannels: true, membersCanInvite: true,
      channels: [{ channelId: CHANNEL, name: 'general', isGeneral: true, unread: 0, unreadReplies: 0 }]
    }
    const found = (groupId: string, spaceId: string) => ({ groupId, spaceId, name: 'Plans', discovered: true, owned: true, epoch: 0, channels: [] })
    // The same Space as the client lists it while its server refuses this device, and one only found here.
    const [refusedId, newId] = ['d'.repeat(32), 'e'.repeat(32)]
    let refused = false
    const child = new Child((req) => {
      if (req.op === 'groups.issuers.set') return { result: { generation: req.input.generation } }
      if (req.op !== 'groups.list') return { result: { active: 0, pruned: 0 } }
      const groups = [refused ? found(refusedId, SPACE) : own, found(newId, 'f'.repeat(32))]
      // The client asks for a pass under the id of the joined Group before its server can let it in or refuse it.
      return { events: refused ? [] : [{ ev: 'pass.needed', purpose: 'open', groupId: GROUP, spaceId: SPACE, devicePublicKey: DEVICE }], result: { groups } }
    }, [...CAPS, 'groups.hosted.sync', 'groups.hosted.clear'])
    const groups = new GroupService('p', dir, () => undefined, () => child, () => true, () => true)
    let gen = 1
    const transport = {
      available: async () => true,
      linked: () => true,
      account: () => 'acc',
      linkGeneration: () => gen,
      post: async () => ({ status: 200, body: encodeCbor(new Map<number, CborValue>([[1, []], [3, 1]])) })
    }
    const managed = new ManagedHosted(join(dir, 'managed.json'), transport, groups, dir, async () => ({ generation: 1, issuers: [ISSUER] }))
    const rows = async () => (await groups.call('groups.list', {})).groups.map((g) => [g.groupId, g.spaceId, g.joinedId])
    const other = [newId, 'f'.repeat(32), undefined]
    const readable = [[GROUP, SPACE, undefined], other]
    const unknown = [[refusedId, SPACE, undefined], other]
    await managed.onLinkChanged(gen, true, 'account-a')
    for (const ends of ['left', 'another account']) {
      refused = false
      await rows()
      expect(await rows()).toEqual(readable)
      refused = true
      expect(await rows()).toEqual([[refusedId, SPACE, GROUP], other])
      if (ends === 'left') managed.left(GROUP)
      else await managed.onLinkChanged(++gen, true, 'account-b')
      expect(await rows()).toEqual(unknown)
    }
    managed.dispose()
    await groups.close()
  })

  it('after an upgrade, a joined Group the node refuses for a moment comes back by itself, and then is never hidden', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const dir = mkdtempSync(join(tmpdir(), 'hosted-upgrade-'))
    dirs.push(dir)
    pinned(dir, [ISSUER])
    writeFileSync(join(dir, 'managed.json'), JSON.stringify({ v: 1, creations: {}, issuerGeneration: 1 }))
    const own = {
      groupId: GROUP,
      name: 'Plans',
      revision: '1',
      myMemberId: '7'.repeat(32),
      role: 'member',
      membersCanAddChannels: false,
      membersCanInvite: false,
      channels: [{ channelId: CHANNEL, name: 'general', isGeneral: true, unread: 0, unreadReplies: 0 }]
    }
    const placeholder = { groupId: 'd'.repeat(32), spaceId: SPACE, name: 'Group 222222', discovered: true, owned: false, epoch: 0, channels: [] }
    let refused = true
    let omitted = false
    let lists = 0
    const changed = vi.fn()
    const start = () => {
      const child = new Child((req) => {
        if (req.op !== 'groups.list') return { result: {} }
        lists++
        if (omitted) return { result: { groups: [] } }
        return refused
          ? { result: { groups: [placeholder] } }
          : { events: [{ ev: 'pass.needed', purpose: 'open', groupId: GROUP, spaceId: SPACE, devicePublicKey: DEVICE }], result: { groups: [own] } }
      })
      const groups = new GroupService('p', dir, changed, () => child, () => true, () => true)
      const managed = new ManagedHosted(join(dir, 'managed.json'), helper().transport, groups, dir)
      return { groups, managed, names: async () => (await groups.call('groups.list', {})).groups.map((g) => g.name) }
    }
    try {
      let run = start()
      expect(await run.names()).toEqual([])
      // Nothing looks again by time.
      await vi.advanceTimersByTimeAsync(24 * 3_600_000)
      expect(lists).toBe(1)
      // Still refused when Plus says something changed: nothing to show, so the window is left alone.
      let seq = 0
      const moved = async () => {
        run.managed.heardFromPlus({ live: true, seq: ++seq })
        await vi.advanceTimersByTimeAsync(100)
      }
      await moved()
      expect(lists).toBe(2)
      expect(changed).not.toHaveBeenCalled()
      // Left out of one list altogether, as the client does when access changes while it reads the Group.
      omitted = true
      await moved()
      expect(lists).toBe(3)
      omitted = refused = false
      await moved()
      expect(changed).toHaveBeenCalledTimes(1)
      expect(await run.names()).toEqual(['Plans'])
      // From now on it stays, whatever Plus says about enrollment, and after a restart.
      refused = true
      expect(await run.names()).toEqual([UNREAD_GROUP_NAME])
      run.managed.dispose()
      await run.groups.close()
      run = start()
      expect(await run.names()).toEqual([UNREAD_GROUP_NAME])
      run.managed.dispose()
      await run.groups.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves a profile that never used Groups untouched when nobody is signed in', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hosted-unused-'))
    dirs.push(dir)
    const start = vi.fn(() => undefined)
    const groups = new GroupService('p', dir, () => undefined, start, () => true, () => false)
    const managed = new ManagedHosted(join(dir, 'groups', 'managed.json'), { ...helper().transport, linked: () => false }, groups, dir)
    await managed.onLinkChanged(0, false, undefined)
    expect(readdirSync(dir)).toEqual([])
    expect(start).not.toHaveBeenCalled()
    managed.dispose()
  })
})
