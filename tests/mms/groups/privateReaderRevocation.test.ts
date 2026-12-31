import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { privateNativeMethods } from '../../../src/mms/groups/runtime/private'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { GROUP_CHAT_METHODS, GROUP_EDIT_METHODS } from '../../../src/shared/groups'

const groupId = 'a'.repeat(32)
const channelId = 'c'.repeat(32)
const channels = {
  groupId, memberId: 'b'.repeat(32), ownerId: 'd'.repeat(32), channelIds: [channelId]
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve))

// Keep the service's real single-flight queue. Never reply to a held request.
class Client extends EventEmitter {
  readonly sent: { id: number; op: string }[] = []
  readonly stdin = new Writable({
    write: (bytes: Buffer, _encoding, done) => {
      this.sent.push(JSON.parse(bytes.subarray(5).toString()))
      done()
    }
  })
  readonly stdout = new PassThrough()
  readonly kill = vi.fn((_signal?: NodeJS.Signals) => this.emit('close'))

  receive(...frames: unknown[]) {
    this.stdout.emit('data', Buffer.concat(frames.map(frame => Buffer.from(jsonFrame(frame)))))
  }

  async reply(op: string, answer: { result: unknown } | { error: string }) {
    await flush()
    const request = this.sent.shift()
    expect(request?.op).toBe(op)
    this.receive({ re: request!.id, ...answer })
  }
}

async function start() {
  const client = new Client()
  const groups = new GroupService('p', 'home', vi.fn(), () => client)
  const hello = groups.capabilities()
  await client.reply('hello', { result: {
    version: 2,
    capabilities: [
      ...GROUP_CHAT_METHODS, ...GROUP_EDIT_METHODS, 'groups.watch', 'groups.features',
      ...privateNativeMethods
    ]
  } })
  await hello
  async function watch(watchId: string) {
    const pending = groups.watch({ groupId, channelIds: [channelId] }, 'window', vi.fn())
    await client.reply('groups.watch', { result: {
      groupId, channels: [{ channelId, place: 'p', head: '4' }], watchId, revision: '5', private: true
    } })
    await pending
  }
  async function open() {
    const pending = groups.privateSession(groupId)
    await client.reply('groups.features', { result: { methods: privateNativeMethods, private: true } })
    const reader = await pending
    if (!reader) throw new Error('missing verified reader')
    return {
      lifetime: reader.lifetime,
      read: () => reader.call('groups.private.channels', { groupId }, new AbortController().signal)
    }
  }
  await watch('1')
  return { client, groups, watch, open }
}

describe('private reader revocation through the native pipe', () => {
  it.each([
    { result: channels },
    { error: 'owner_changed' },
    { error: 'readers_changed' }
  ])('preserves only the originating refusal when a concurrent call finishes late %#', async late => {
    const { client, groups, open } = await start()
    try {
      const reader = await open()
      const first = reader.read().catch((error: unknown) => error)
      const second = expect(reader.read()).rejects.toMatchObject({ code: 'cannot_check' })
      const held = expect(reader.read()).rejects.toMatchObject({ code: 'cannot_check' })
      await client.reply('groups.private.channels', { error: 'owner_changed' })
      const refusal = await first
      expect(refusal).toMatchObject({ code: 'owner_changed' })
      expect(reader.lifetime.aborted).toBe(true)
      expect(reader.lifetime.reason).toBe(refusal)

      // The next frame can already be written before the first rejection
      // reaches the reader. Even an identical native error is a different call.
      await client.reply('groups.private.channels', late)
      await Promise.all([second, held])
      expect(client.sent).toEqual([])
      const fresh = await open()
      const current = fresh.read()
      await client.reply('groups.private.channels', { result: channels })
      await expect(current).resolves.toEqual(channels)
      expect(client.kill).not.toHaveBeenCalled()
    } finally {
      await groups.close()
    }
  })

  it.each(['roles', 'rights', 'features'])('binds %s changes to the current watch only', async what => {
    const { client, groups, watch, open } = await start()
    const changed = (watchId: string) => ({
      ev: 'groups.changed', groupId, watchId, reason: 'permissions', what
    })
    try {
      const old = await open()
      const stale = expect(old.read()).rejects.toMatchObject({ code: 'cannot_check' })
      await flush()
      const request = client.sent.shift()
      expect(request?.op).toBe('groups.private.channels')
      // Permission loss overtakes the reply before the promise can deliver it.
      client.receive({ re: request!.id, result: channels }, changed('1'))
      await stale
      expect(old.lifetime.aborted).toBe(true)
      client.receive({ ev: 'groups.changed', groupId, watchId: '1', reason: 'ended', error: 'unavailable' })
      await watch('2')
      const replacement = await open()
      await expect(old.read()).rejects.toMatchObject({ code: 'cannot_check' })
      const current = replacement.read()
      client.receive(changed('1'))
      await client.reply('groups.private.channels', { result: channels })
      await expect(current).resolves.toEqual(channels)
      expect(replacement.lifetime.aborted).toBe(false)

      const pending = expect(replacement.read()).rejects.toMatchObject({ code: 'cannot_check' })
      await flush()
      client.receive(changed('2'))
      expect(replacement.lifetime.aborted).toBe(true)
      await client.reply('groups.private.channels', { error: 'owner_changed' })
      await pending
      expect(client.kill).not.toHaveBeenCalled()
    } finally {
      await groups.close()
    }
  })
})
