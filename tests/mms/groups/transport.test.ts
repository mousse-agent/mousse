import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import type { GroupSend } from '../../../src/shared/groups'

const frame = (value: unknown) => Buffer.from(jsonFrame(value))
const hello = frame({ re: 1, result: { version: 1, capabilities: ['groups.list', 'groups.send'] } })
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
  sequence: '1'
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

describe('profile child transport', () => {
  it('shares one handshake, accepts split frames and sends one request at a time', async () => {
    const { child, groups, start, changed } = setup()
    const first = groups.call('groups.list', {})
    const next = groups.call('groups.send', send)
    expect(start).toHaveBeenCalledExactlyOnceWith('profile-root')
    expect(child.requests).toEqual([{ id: 1, op: 'hello', input: { version: 1 } }])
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
  it('starts each deadline when the sequential child receives the call', async () => {
    vi.useFakeTimers()
    const { child, groups } = setup()
    const first = groups.call('groups.list', {})
    const next = groups.call('groups.send', send)
    const settled = Promise.allSettled([first, next])
    child.receive(hello)
    await vi.advanceTimersByTimeAsync(20000)
    const beforeReply = child.requests.length
    child.receive(frame({ re: 2, result: page }))
    await vi.advanceTimersByTimeAsync(20000)
    child.receive(frame({ re: 3, result: receipt }))
    expect(await settled).toEqual([
      { status: 'fulfilled', value: page },
      { status: 'fulfilled', value: receipt }
    ])
    expect(beforeReply).toBe(2)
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
  it('bounds the live queue and rejects every waiter on a stalled first request', async () => {
    vi.useFakeTimers()
    const { child, groups } = setup()
    const results = Promise.allSettled(
      Array.from({ length: 8 }, () => groups.call('groups.list', {}))
    )
    child.receive(hello)
    await Promise.resolve()
    await expect(groups.call('groups.list', {})).rejects.toMatchObject({ code: 'busy' })
    await vi.advanceTimersByTimeAsync(35000)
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
    child.receive(frame({ re: 1, result: { version: 2, capabilities: ['groups.list'] } }))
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
  it('bounds queued startup and a stalled work or shutdown phase', async () => {
    vi.useFakeTimers()
    const { child, groups } = setup()
    const queued = Promise.allSettled(
      Array.from({ length: 8 }, () => groups.call('groups.list', {}))
    )
    await expect(groups.call('groups.list', {})).rejects.toMatchObject({ code: 'busy' })
    vi.advanceTimersByTime(5000)
    expect((await queued).every((r) => r.status === 'rejected')).toBe(true)
    expect(child.kill).toHaveBeenCalledOnce()
    const next = setup()
    next.child.kill.mockReturnValue(true)
    const pending = next.groups.call('groups.send', send)
    next.child.receive(hello)
    await Promise.resolve()
    vi.advanceTimersByTime(35000)
    await expect(pending).rejects.toMatchObject({ code: 'unavailable' })
    const closing = next.groups.close()
    vi.advanceTimersByTime(1000)
    await closing
    expect(next.child.kill).toHaveBeenLastCalledWith('SIGKILL')
    expect(next.child.requests).toHaveLength(2)
  })
})
