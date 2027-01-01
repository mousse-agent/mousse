import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { mapServerAccountDeviceError } from '../../../src/mms/groups/accountDevices'
import { command, UNCAPPED_COMMITS } from '../../../src/mms/groups/pipe'
import { DomainRpcError } from '../../../src/mms/protocol/domainRegistry'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import type { GroupSend } from '../../../src/shared/groups'
import { GROUP_MESSAGE_METHODS } from '../../../src/shared/groupMessages'
import spaces from '../../fixtures/groups/spacesOperations.json'

const frame = (value: unknown) => Buffer.from(jsonFrame(value))
const hello = frame({ re: 1, result: { version: 2, capabilities: ['groups.list', 'groups.send'] } })
const page = { groups: [] }
const send: GroupSend = {
  groupId: 'a'.repeat(32),
  channelId: 'b'.repeat(32),
  clientMessageId: 'c'.repeat(32),
  text: 'Hello',
  mentions: []
}
const receipt = {
  groupId: send.groupId,
  channelId: send.channelId,
  clientMessageId: send.clientMessageId,
  messageId: 'd'.repeat(32),
  sequence: '1',
  created: 1_790_000_000_000,
  committed: 1_790_000_000_100
}

class Child extends EventEmitter {
  requests: unknown[] = []
  stdin = new Writable({
    write: (bytes: Buffer, _encoding, done) => {
      expect(bytes.readUInt32BE()).toBe(bytes.length - 4)
      expect(bytes[4]).toBe(1)
      this.requests.push(JSON.parse(bytes.subarray(5).toString()))
      done()
    }
  })
  stdout = new PassThrough()
  kill = vi.fn((_signal?: NodeJS.Signals) => this.emit('close'))
  receive(bytes: Buffer) {
    this.stdout.emit('data', bytes)
  }
}
function setup() {
  const child = new Child()
  const changed = vi.fn()
  const start = vi.fn(() => child)
  const groups = new GroupService('studio', 'profile-root', changed, start)
  return { child, groups, changed, start }
}

afterEach(() => {
  vi.useRealTimers()
})

const inParts = frame({ re: 1, result: { version: 2, capabilities: ['groups.info', 'groups.list', 'groups.reply.parts'] } })
/** A Group far larger than one 256 KiB frame, and than the 256 people and bots a Group once had. */
function crowd() {
  const id = (kind: string, n: number) => kind + n.toString(16).padStart(31, '0')
  const people = Array.from({ length: 5000 }, (_, n) => ({ memberId: id('a', n), name: `Person "${n}" 😀`, role: n ? 'member' : 'owner' }))
  const bots = Array.from({ length: 3000 }, (_, n) => ({ botId: id('b', n), name: `Bot ${n}`, ownerMemberId: id('a', n), online: false }))
  return {
    groupId: send.groupId, name: 'Atlas', revision: '8000', myMemberId: people[0].memberId, role: 'owner',
    membersCanAddChannels: true, membersCanInvite: true, retentionDays: 0,
    channels: [{ channelId: send.channelId, name: 'general', isGeneral: true, unread: 0, unreadReplies: 0 }], members: people, bots
  }
}
function pieces(re: number, value: unknown, size = 100_000) {
  const text = JSON.stringify(value)
  return Array.from({ length: Math.ceil(text.length / size) }, (_, n) =>
    frame({ re, part: text.slice(n * size, (n + 1) * size), n, more: (n + 1) * size < text.length })
  )
}

describe('a reply too large for one frame', () => {
  async function asked() {
    const made = setup()
    const info = made.groups.call('groups.info', { groupId: send.groupId })
    made.child.receive(inParts)
    await vi.waitFor(() => expect(made.child.requests).toHaveLength(2))
    return { ...made, info }
  }

  it('gives every person and bot of a large Group, and the next request still works', async () => {
    const { child, groups, info } = await asked()
    expect(child.requests).toEqual([
      { id: 1, op: 'hello', input: { version: 2 } },
      { id: 2, op: 'groups.info', input: { groupId: send.groupId }, parts: true }
    ])
    const large = crowd()
    const frames = pieces(2, large)
    expect(frames.length).toBeGreaterThan(5)
    child.receive(Buffer.concat(frames))
    await expect(info).resolves.toEqual(large)
    const next = groups.call('groups.list', {})
    await vi.waitFor(() => expect(child.requests).toHaveLength(3))
    child.receive(frame({ re: 3, result: page }))
    await expect(next).resolves.toEqual(page)
    await groups.close()
  })

  it.each([
    ['a piece of another request', () => [frame({ re: 3, part: '{', n: 0, more: true })]],
    ['a missing piece', () => pieces(2, crowd()).toSpliced(1, 1)],
    ['a piece that came twice', () => pieces(2, crowd()).flatMap((piece, n) => (n === 1 ? [piece, piece] : [piece]))],
    ['pieces with no number', () => [frame({ re: 2, part: JSON.stringify(crowd()), more: false })]],
    ['an error after the first piece', () => [pieces(2, crowd())[0], frame({ re: 2, error: 'limit' })]],
    ['a plain reply after the first piece', () => [pieces(2, crowd())[0], frame({ re: 2, result: { ...crowd(), members: crowd().members.slice(0, 1), bots: [] } })]],
    ['an empty piece', () => [frame({ re: 2, part: '', n: 0, more: true })]]
  ])('never shows part of a Group: %s', async (_what, frames) => {
    const { child, groups, info } = await asked()
    child.receive(Buffer.concat(frames()))
    await expect(info).rejects.toMatchObject({ code: 'unavailable' })
    expect(child.kill).toHaveBeenCalled()
    await groups.close()
  })

  it('is refused when the text without a missing piece is still a valid, smaller Group', async () => {
    const { child, groups, info } = await asked()
    const members = Array.from({ length: 3000 }, (_, n) => ({ memberId: n.toString(16).padStart(32, '0'), name: 'Someone', role: 'member' }))
    const large = { ...crowd(), myMemberId: members[0].memberId, role: 'member', members, bots: [] }
    // Every person takes the same room, so pieces cut at a multiple of it line up.
    const size = 1000 * (JSON.stringify(members[0]).length + 1)
    const text = JSON.stringify(large)
    const without = text.slice(0, size) + text.slice(2 * size)
    expect(JSON.parse(without).members).toHaveLength(2000)
    child.receive(Buffer.concat(pieces(2, large, size).toSpliced(1, 1)))
    await expect(info).rejects.toMatchObject({ code: 'unavailable' })
    await groups.close()
  })

  it('is refused from a client that never offered parts', async () => {
    const { child, groups } = setup()
    const list = groups.call('groups.list', {})
    child.receive(hello)
    await vi.waitFor(() => expect(child.requests).toHaveLength(2))
    child.receive(frame({ re: 2, part: '{"groups":[]}', n: 0, more: false }))
    await expect(list).rejects.toMatchObject({ code: 'unavailable' })
    await groups.close()
  })
})

describe('profile child transport', () => {
  it('tells the windows when an account leaves an idle client, and sends nothing for a window before its own next list', async () => {
    const { child, groups, changed } = setup()
    const first = groups.call('groups.list', {})
    child.receive(hello)
    await vi.waitFor(() => expect(child.requests).toHaveLength(2))
    child.receive(frame({ re: 2, result: page }))
    await first
    await groups.retire()
    expect(changed).toHaveBeenCalledExactlyOnceWith('disconnect')
    const [mine, other] = [new AbortController().signal, new AbortController().signal]
    await expect(groups.call('groups.send', send, mine)).rejects.toMatchObject({ code: 'unavailable' })
    const again = groups.call('groups.list', {}, mine)
    await vi.waitFor(() => expect(child.requests).toHaveLength(3))
    child.receive(frame({ re: 3, result: page }))
    await again
    // Another window has not heard of the change yet: what this one listed releases nothing there.
    await expect(groups.call('groups.send', send, other)).rejects.toMatchObject({ code: 'unavailable' })
    const sent = groups.call('groups.send', send, mine)
    await vi.waitFor(() => expect(child.requests).toHaveLength(4))
    child.receive(frame({ re: 4, result: receipt }))
    await expect(sent).resolves.toEqual(receipt)
    await groups.close()
  })

  it('lets the client finish opening a large profile before starting the first request timer', async () => {
    vi.useFakeTimers()
    const { child, groups } = setup()
    const result = groups.call('groups.list', {}).catch((error) => error)
    await vi.advanceTimersByTimeAsync(40_000)
    expect(child.kill).not.toHaveBeenCalled()
    expect(child.requests).toHaveLength(1)
    child.receive(hello)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(child.requests[1]).toMatchObject({ op: 'groups.list' })
    child.receive(frame({ re: 2, result: page }))
    expect(await result).toEqual(page)
    await groups.close()
  })

  it('stops a client that never opens the profile without sending queued work', async () => {
    vi.useFakeTimers()
    const { child, groups } = setup()
    const failed = expect(groups.call('groups.send', send)).rejects.toMatchObject({ code: 'unavailable' })
    await vi.advanceTimersByTimeAsync(45_000)
    expect(child.kill).toHaveBeenCalledOnce()
    expect(child.requests).toHaveLength(1)
    await failed
    await groups.close()
  })

  it('starts with every operation of the client', async () => {
    const { child, groups } = setup()
    const listed = groups.call('groups.list', {})
    child.receive(frame({ re: 1, result: { version: 2, capabilities: spaces.operations } }))
    await Promise.resolve()
    child.receive(frame({ re: 2, result: page }))
    await expect(listed).resolves.toEqual(page)
    expect(spaces.operations).toHaveLength(136)
    expect(await groups.listed()).toEqual(spaces.operations)
    expect(await groups.capabilities()).toEqual(expect.arrayContaining([...GROUP_MESSAGE_METHODS]))
    await groups.close()
  })

  it('lists the pinned SPACES_COMMIT in UNCAPPED_COMMITS so bumps cannot silently turn abilities off', () => {
    const pin = readFileSync('native/spaces-client/SPACES_COMMIT', 'utf8').trim()
    expect(
      UNCAPPED_COMMITS.has(pin),
      `SPACES_COMMIT ${pin} is missing from UNCAPPED_COMMITS in src/mms/groups/pipe.ts: add the new pin to UNCAPPED_COMMITS after checking it keeps hello.abilities and groups.watch.uncapped`
    ).toBe(true)
  })

  it('shares one handshake, accepts split frames and sends one request at a time', async () => {
    const { child, groups, start, changed } = setup()
    const first = groups.call('groups.list', {})
    const next = groups.call('groups.send', send)
    expect(start).toHaveBeenCalledExactlyOnceWith('profile-root')
    expect(child.requests).toEqual([{ id: 1, op: 'hello', input: { version: 2 } }])
    for (const byte of hello) child.receive(Buffer.from([byte]))
    await Promise.resolve()
    expect(child.requests.slice(1)).toEqual([{ id: 2, op: 'groups.list', input: {} }])
    child.receive(frame({ re: 2, result: page }))
    await expect(first).resolves.toEqual(page)
    expect(child.requests.slice(2)).toEqual([{ id: 3, op: 'groups.send', input: send }])
    child.receive(frame({ re: 3, result: receipt }))
    await expect(next).resolves.toEqual(receipt)
    expect(changed).toHaveBeenCalledOnce()
    await expect(groups.call('groups.info', { groupId: send.groupId })).rejects.toMatchObject({
      code: 'unsupported'
    })
    expect(child.requests).toHaveLength(3)
    await groups.close()
    expect(changed).toHaveBeenCalledTimes(2)
    expect(child.kill).toHaveBeenCalledOnce()
    await expect(groups.call('groups.list', {})).rejects.toMatchObject({ code: 'unavailable' })
    expect(start).toHaveBeenCalledOnce()
  })
  it('sends a save for a whole large Group in pieces the client can join', async () => {
    const child = new Child()
    const sizes: number[] = []
    // Several frames may come in one write.
    child.stdin = new Writable({
      write: (bytes: Buffer, _encoding, done) => {
        for (let at = 0; at < bytes.length; at += 4 + bytes.readUInt32BE(at)) {
          sizes.push(bytes.readUInt32BE(at))
          child.requests.push(JSON.parse(bytes.subarray(at + 5, at + 4 + bytes.readUInt32BE(at)).toString()))
        }
        done()
      }
    })
    const groups = new GroupService('studio', 'profile-root', vi.fn(), () => child)
    const id = (n: number) => n.toString(16).padStart(32, '0')
    // Two-unit characters at every offset, so some piece would end inside one.
    const input = {
      groupId: send.groupId, opId: 'save', expectedRevision: '1', name: '😀'.repeat(60),
      memberIds: Array.from({ length: 65_000 }, (_, n) => id(n)), botIds: []
    }
    // More than the network helper's own frame takes as well (1 MiB).
    expect(JSON.stringify(input).length).toBeGreaterThan(2 * 1024 * 1024)
    const save = groups.call('groups.channels.create', input)
    child.receive(frame({ re: 1, result: { version: 2, capabilities: ['groups.channels.create', 'groups.request.parts'] } }))
    await vi.waitFor(() => expect(child.requests.length).toBeGreaterThan(2))
    const pieces = child.requests.slice(1) as { id: number; op: string; part: string; n: number; more: boolean }[]
    expect(pieces.every((piece) => piece.id === 2 && piece.op === 'groups.channels.create')).toBe(true)
    expect(pieces.map((piece) => piece.n)).toEqual(pieces.map((_, n) => n))
    expect(pieces.map((piece) => piece.more)).toEqual([...pieces.slice(1).map(() => true), false])
    expect(JSON.parse(pieces.map((piece) => piece.part).join(''))).toEqual(input)
    expect(Math.max(...sizes)).toBeLessThanOrEqual(262144)
    const saved = { revision: '2', channelId: send.channelId }
    child.receive(frame({ re: 2, result: saved }))
    await expect(save).resolves.toEqual(saved)
    await groups.close()
  })
  it('never ends a piece inside a character', () => {
    for (const pad of ['', 'a']) {
      const text = pad + '😀'.repeat(200_000)
      const bytes = Buffer.from(command(1, 'x', { text }, { requestParts: true }))
      let joined = ''
      for (let at = 0; at < bytes.length; at += 4 + bytes.readUInt32BE(at)) {
        const raw = bytes.subarray(at + 5, at + 4 + bytes.readUInt32BE(at)).toString()
        expect(raw).not.toMatch(/\\ud[89a-f]/)
        joined += JSON.parse(raw).part
      }
      expect(JSON.parse(joined)).toEqual({ text })
    }
  })
  it('refuses a request too large for the client alone, and the ones around it go on', async () => {
    const child = new Child()
    const groups = new GroupService('studio', 'profile-root', vi.fn(), () => child)
    const before = groups.call('groups.list', {})
    const id = (n: number) => n.toString(16).padStart(32, '0')
    const large = groups.call('groups.channels.create', {
      groupId: send.groupId, opId: 'save', expectedRevision: '1', name: 'Everyone',
      memberIds: Array.from({ length: 8000 }, (_, n) => id(n)), botIds: []
    })
    const after = groups.call('groups.list', {})
    child.receive(frame({ re: 1, result: { version: 2, capabilities: ['groups.list', 'groups.channels.create'] } }))
    await vi.waitFor(() => expect(child.requests).toHaveLength(2))
    child.receive(frame({ re: 2, result: page }))
    await expect(before).resolves.toEqual(page)
    await expect(large).rejects.toMatchObject({ code: 'limit' })
    await vi.waitFor(() => expect(child.requests).toHaveLength(3))
    child.receive(frame({ re: 4, result: page }))
    await expect(after).resolves.toEqual(page)
    expect(child.kill).not.toHaveBeenCalled()
    await groups.close()
  })
  it('rejects a coalesced reply for a send that has not been dispatched', async () => {
    const { child, groups } = setup()
    const results = Promise.allSettled([
      groups.call('groups.list', {}),
      groups.call('groups.send', send)
    ])
    child.receive(hello)
    await Promise.resolve()
    child.receive(
      Buffer.concat([frame({ re: 2, result: page }), frame({ re: 3, result: receipt })])
    )
    expect((await results).every((r) => r.status === 'rejected')).toBe(true)
    expect(child.requests).toHaveLength(2)
    expect(child.kill).toHaveBeenCalledOnce()
  })
  it('retiring one profile during hello never closes another or sends queued work', async () => {
    const first = new Child()
    const second = new Child()
    const start = vi.fn((home: string) => (home === 'first-home' ? first : second))
    const a = new GroupService('a', 'first-home', vi.fn(), start)
    const b = new GroupService('b', 'second-home', vi.fn(), start)
    const pending = a.call('groups.send', send)
    const read = b.call('groups.list', {})
    await a.close()
    first.receive(hello)
    second.receive(hello)
    await expect(pending).rejects.toMatchObject({ code: 'unavailable' })
    expect(first.requests).toHaveLength(1)
    expect(second.kill).not.toHaveBeenCalled()
    second.receive(frame({ re: 2, result: page }))
    await expect(read).resolves.toEqual(page)
    await b.close()
  })
  it('a failing display listener cannot hide a receipt or prevent termination', async () => {
    const { child, groups, changed } = setup()
    changed.mockImplementation(() => {
      throw Error('display closed')
    })
    const pending = groups.call('groups.send', send)
    child.receive(hello)
    await Promise.resolve()
    child.receive(frame({ re: 2, result: receipt }))
    await expect(pending).resolves.toEqual(receipt)
    await groups.close()
    expect(child.kill).toHaveBeenCalledOnce()
  })
  it('does not activate GUI chat on a partial handshake', async () => {
    const { child, groups } = setup()
    const probe = groups.call('groups.list', {}, undefined, true)
    child.receive(hello)
    await expect(probe).rejects.toMatchObject({ code: 'unsupported' })
    expect(child.requests).toHaveLength(1)
    await groups.close()
  })
  it('keeps missing, incompatible and unprovisioned clients unavailable', async () => {
    for (const start of [
      () => undefined,
      () => {
        throw Error('internal detail')
      }
    ]) {
      const groups = new GroupService('one', 'home', vi.fn(), start)
      await expect(groups.call('groups.list', {})).rejects.toMatchObject({
        code: 'unavailable',
        message: 'Group request could not be completed'
      })
    }
    const { child, groups } = setup()
    const pending = groups.call('groups.list', {})
    child.receive(frame({ re: 1, result: { version: 3, capabilities: ['groups.list'] } }))
    await expect(pending).rejects.toMatchObject({ code: 'unavailable' })
    expect(child.requests).toHaveLength(1)
    expect(child.kill).toHaveBeenCalledOnce()
  })

  const bad = [
    Buffer.from([0, 4, 0, 1]),
    Buffer.from([0, 0, 0, 0]),
    Buffer.from([0, 0, 0, 3, 2, 123, 125]),
    Buffer.from([0, 0, 0, 3, 1, 255, 125]),
    Buffer.from([0, 0, 0, 3, 1, 123, 123]),
    frame({ re: 99, result: page }),
    hello,
    frame({ re: 2, result: { groups: [], extra: true } }),
    frame({ re: 2, error: 'internal detail' }),
    frame({ re: 2, error: 'busy', detail: 'internal detail' }),
    frame({ re: 2, result: page, error: 'busy' })
  ]
  it.each(bad.map((bytes, index) => ({ index, bytes })))(
    'retires malformed or unexpected reply $index without leaking details',
    async ({ bytes }) => {
      const { child, groups } = setup()
      const pending = groups.call('groups.list', {})
      child.receive(hello)
      await Promise.resolve()
      child.receive(bytes)
      await expect(pending).rejects.toMatchObject({
        code: 'unavailable',
        message: 'Group request could not be completed'
      })
      expect(child.kill).toHaveBeenCalledOnce()
    }
  )
  it('preserves allowed failures but never satisfies another call with a duplicate reply', async () => {
    const { child, groups } = setup()
    const first = groups.call('groups.list', {})
    const second = groups.call('groups.list', {})
    child.receive(hello)
    await Promise.resolve()
    child.receive(frame({ re: 2, error: 'access_denied' }))
    await expect(first).rejects.toMatchObject({ code: 'access_denied' })
    child.receive(frame({ re: 2, result: page }))
    await expect(second).rejects.toMatchObject({ code: 'unavailable' })
  })
  it('cancels the whole pipe and fences old replies even when the next process reuses IDs', async () => {
    const { child, groups, start, changed } = setup()
    const controller = new AbortController()
    const first = groups.call('groups.list', {}, controller.signal)
    const pending = groups.call('groups.send', send, controller.signal)
    const sibling = groups.call('groups.list', {})
    child.receive(hello)
    await Promise.resolve()
    child.receive(frame({ re: 2, result: page }))
    await first
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'unavailable' })
    await expect(sibling).rejects.toMatchObject({ code: 'unavailable' })
    const replacement = new Child()
    start.mockReturnValueOnce(replacement)
    const retry = groups.call('groups.send', send)
    replacement.receive(hello)
    await Promise.resolve()
    expect(replacement.requests.slice(1)).toEqual([{ id: 2, op: 'groups.send', input: send }])
    child.receive(frame({ re: 2, result: { ...receipt, sequence: '22' } }))
    replacement.receive(frame({ re: 2, result: receipt }))
    await expect(retry).resolves.toEqual(receipt)
    expect(changed).toHaveBeenCalledTimes(2)
    await groups.close()
  })
  it('lets groups.pass.supply finish when active requests already hit the cap', async () => {
    const child = new Child()
    const groups = new GroupService('studio', 'profile-root', vi.fn(), () => child)
    groups.setPassBroker(async () => {
      await groups.managed('groups.pass.supply', {
        spaceId: '1'.repeat(32),
        purpose: 'open',
        origin: 'https://node.example',
        serverKey: '04' + '2'.repeat(128),
        pass: 'aa',
        expires: Date.now() + 60_000
      })
    })
    const calls = Array.from({ length: 8 }, () => groups.call('groups.list', {}))
    child.receive(
      frame({ re: 1, result: { version: 2, capabilities: ['groups.list', 'groups.pass.supply'] } })
    )
    await Promise.resolve()
    // Call 1 gets pass_required while all 8 slots are occupied.
    child.receive(frame({ ev: 'pass.needed', purpose: 'open', spaceId: '1'.repeat(32) }))
    child.receive(frame({ re: 2, error: 'pass_required' }))
    // Respond to the remaining 7 calls first (re: 3..9), then pass.supply (re: 10), then retry (re: 11).
    for (let id = 3; id <= 9; id++) {
      await Promise.resolve()
      child.receive(frame({ re: id, result: page }))
    }
    await new Promise((r) => setTimeout(r, 0))
    const supply = child.requests.find((r) => (r as { op: string }).op === 'groups.pass.supply') as
      | { id: number }
      | undefined
    expect(supply).toBeDefined()
    child.receive(frame({ re: supply!.id, result: { ok: true } }))
    await new Promise((r) => setTimeout(r, 0))
    const retryReq = child.requests.at(-1) as { id: number; op: string }
    expect(retryReq.op).toBe('groups.list')
    child.receive(frame({ re: retryReq.id, result: page }))
    await expect(Promise.all(calls)).resolves.toHaveLength(8)
    await groups.close()
  })

  it('forwards allowlisted account-devices error codes without killing the client, rejects unlisted codes, and matches accountDevices mapping', async () => {
    const allowed = [
      'issuer_suspended',
      'ticket_unknown',
      'current_list_needed',
      'fresh_proof_invalid',
      'handoff_needed',
      'access_denied',
      'suspended',
      'revoked'
    ] as const

    const { child, groups } = setup()
    let nextId = 2
    const first = groups.call('groups.list', {})
    child.receive(hello)
    await vi.waitFor(() => expect(child.requests).toHaveLength(2))
    child.receive(frame({ re: nextId++, result: page }))
    await expect(first).resolves.toEqual(page)

    for (const code of allowed) {
      const pending = groups.call('groups.list', {})
      const expectedReqId = nextId++
      await vi.waitFor(() => expect(child.requests.at(-1)).toMatchObject({ id: expectedReqId, op: 'groups.list' }))
      child.receive(frame({ re: expectedReqId, error: code }))
      const err = await pending.catch((caught: unknown) => caught)
      expect(err, code).toBeInstanceOf(DomainRpcError)
      expect((err as DomainRpcError).code, code).toBe(code)
      expect(mapServerAccountDeviceError(code), code).toMatchObject({ state: code, clearOutbox: false })
    }

    // Client kept running after every allowlisted error.
    expect(child.kill).not.toHaveBeenCalled()
    const after = groups.call('groups.list', {})
    const afterId = nextId++
    await vi.waitFor(() => expect(child.requests.at(-1)).toMatchObject({ id: afterId, op: 'groups.list' }))
    child.receive(frame({ re: afterId, result: page }))
    await expect(after).resolves.toEqual(page)

    // An unlisted error string is still treated as a protocol failure.
    const unlisted = groups.call('groups.list', {})
    const unlistedId = nextId++
    await vi.waitFor(() => expect(child.requests.at(-1)).toMatchObject({ id: unlistedId, op: 'groups.list' }))
    child.receive(frame({ re: unlistedId, error: 'not_allowlisted_error' }))
    await expect(unlisted).rejects.toMatchObject({
      code: 'unavailable',
      message: 'Group request could not be completed'
    })
    expect(child.kill).toHaveBeenCalledOnce()
    await groups.close()
  })
})
