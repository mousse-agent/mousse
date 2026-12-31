import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GROUP_CHAT_METHODS, GROUP_DEVICE_ABILITIES, GROUP_EDIT_METHODS, type GroupSend } from '../../../src/shared/groups'
import { GroupService, type GroupWatchEvent } from '../../../src/mms/groups/GroupService'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { registerGroupMethods, registerGroupWatch } from '../../../src/mms/groups/registerMethods'
import { validPermissionInput } from '../../../src/mms/groups/validation'
import { DomainHandlerRegistry, type DomainConnectionContext } from '../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../src/mms/protocol/handlers'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'

const groupId = 'a'.repeat(32)
const other = 'e'.repeat(32)
const channelId = 'c'.repeat(32)
const all = [...GROUP_CHAT_METHODS, ...GROUP_EDIT_METHODS]
// What the pinned client advertises for a profile with a private server: more than this app uses.
const pinned = [...all, 'groups.connect', 'groups.create', 'groups.create.status', 'groups.pass.supply', 'groups.issuers.set', 'groups.watch']

class Child extends EventEmitter {
  requests: { id: number; op: string; input: unknown }[] = []
  stdin = new Writable({
    write: (bytes: Buffer, _encoding, done) => {
      this.requests.push(JSON.parse(bytes.subarray(5).toString()))
      done()
    }
  })
  stdout = new PassThrough()
  kill = vi.fn((_signal?: NodeJS.Signals) => this.emit('close'))
  receive(value: unknown) {
    this.stdout.emit('data', Buffer.from(jsonFrame(value)))
  }
}
/** Twelve channels, more than an older client watches. */
const ids = Array.from({ length: 12 }, (_, i) => i.toString(16).repeat(32))
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

async function started(capabilities: string[] = pinned, extraMentions?: boolean) {
  const child = new Child()
  const invalidate = vi.fn()
  const groups = new GroupService('p', 'home', invalidate, () => child, undefined, undefined, extraMentions)
  const caps = groups.capabilities()
  child.receive({ re: 1, result: { version: 2, capabilities } })
  return { child, groups, invalidate, caps: await caps }
}

async function watched(child: Child, groups: GroupService, events: GroupWatchEvent[], connection = 'w1', id = groupId) {
  const reply = groups.watch({ groupId: id, channelIds: [channelId] }, connection, (e) => events.push(e))
  await tick()
  const request = child.requests.at(-1)!
  child.receive({ re: request.id, result: { groupId: id, channels: [{ channelId, head: '4' }] } })
  return reply
}

describe('Groups hello from the pinned client', () => {
  it('takes a client that offers far more than 128 operations, and forwards what windows use', async () => {
    const more = Array.from({ length: 200 }, (_, i) => `groups.later.op${i}`)
    const { caps, child, groups } = await started([...pinned, ...more])
    expect(caps).toEqual(expect.arrayContaining([...GROUP_CHAT_METHODS]))
    expect(caps).not.toContain('groups.later.op0')
    expect(child.kill).not.toHaveBeenCalled()
    await groups.close()
  })

  it('forwards the message metadata flag only when advertised', async () => {
    const { caps, groups } = await started([...pinned, 'groups.messages.meta', 'groups.messages.unknown'])
    expect(caps).toContain('groups.messages.meta')
    expect(caps).not.toContain('groups.messages.unknown')
    await groups.close()
  })

  it('accepts capability names this app does not know and keeps only the known ones', async () => {
    const { caps, groups } = await started()
    // `groups.create` is forwarded for creating on your own server (D4); hosted operations stay with MMS.
    expect(caps).toEqual([...all, 'groups.connect', 'groups.create', 'groups.watch'])
    await groups.close()
  })
})

describe('groups.watch', () => {
  it('discards an audience overtaken by a revision, then returns the new readers', async () => {
    const { child, groups } = await started([...pinned, 'groups.audience'])
    const events: GroupWatchEvent[] = []
    await watched(child, groups, events)
    const place = { groupId, channelId }
    const reader = { memberId: other, name: 'Pat', role: 'member', because: ['member'] }
    const read = async (revision: string) => {
      const pending = groups.audience(place)
      await tick()
      child.receive({ ev: 'groups.changed', groupId, reason: 'revision', revision: '9' })
      child.receive({ re: child.requests.at(-1)!.id, result: { ...place, revision, open: true, readers: [reader], bots: [] } })
      return pending
    }
    await expect(read('8')).rejects.toMatchObject({ code: 'stale_revision' })
    await expect(read('9')).resolves.toMatchObject({ version: 9, everyone: true, readers: [{ name: 'Pat', why: 'member' }] })
    const late = groups.audience(place)
    await tick()
    child.receive({ ev: 'groups.changed', groupId, reason: 'ended', error: 'access_denied' })
    child.receive({ re: child.requests.at(-1)!.id, result: { ...place, revision: '9', open: true, readers: [reader], bots: [] } })
    await expect(late).rejects.toMatchObject({ code: 'unavailable' })
    await groups.close()
  })
  it('is refused without the advertised capability and never reaches the client', async () => {
    const { child, groups } = await started(all)
    await expect(groups.watch({ groupId, channelIds: [channelId] }, 'w1', vi.fn())).rejects.toMatchObject({ code: 'unsupported' })
    expect(child.requests.map((r) => r.op)).toEqual(['hello'])
    await groups.close()
  })

  it('refuses malformed input', async () => {
    const { groups } = await started()
    for (const input of [{ groupId }, { groupId, channelIds: [] }, { groupId, channelIds: Array(9).fill(channelId) }, { groupId: 'x', channelIds: [channelId] }])
      await expect(groups.watch(input as never, 'w1', vi.fn())).rejects.toMatchObject({ code: 'invalid_params' })
    await groups.close()
  })

  it('forwards changes only to the windows watching that Group', async () => {
    const { child, groups } = await started()
    const one: GroupWatchEvent[] = [], two: GroupWatchEvent[] = []
    await expect(watched(child, groups, one)).resolves.toEqual({ groupId, channels: [{ channelId, head: '4' }] })
    await watched(child, groups, two, 'w2', other)
    child.receive({ ev: 'groups.changed', groupId, channelId, reason: 'message', head: '5' })
    child.receive({ ev: 'groups.changed', groupId, reason: 'revision', revision: '9' })
    expect(one).toEqual([
      { groupId, channelId, reason: 'message', head: '5' },
      { groupId, reason: 'revision', revision: '9' }
    ])
    expect(two).toEqual([])
    await groups.close()
  })

  it('refreshes permissions on a features flip without killing the watch, and refuses extra keys', async () => {
    const { child, groups } = await started()
    const heard: unknown[] = []
    groups.subscribePrivate((event) => heard.push(event))
    const pending = groups.watch({ groupId, channelIds: [channelId] }, 'w1', vi.fn())
    await tick()
    child.receive({
      re: child.requests.at(-1)!.id,
      result: { groupId, channels: [{ channelId, head: '4' }], watchId: '1', revision: '5', private: true }
    })
    await pending
    child.receive({ ev: 'groups.changed', reason: 'permissions', what: 'features', groupId, watchId: '1' })
    expect(heard).toEqual([{ groupId, reason: 'permissions', what: 'rights' }])
    expect(child.kill).not.toHaveBeenCalled()
    child.receive({ ev: 'groups.changed', reason: 'permissions', what: 'features', groupId, watchId: '1', extra: true })
    await tick()
    expect(child.kill).toHaveBeenCalled()
    await groups.close()
  })

  it('revokes only the Group reader on owner_changed without killing the native session', async () => {
    const privateMethods = [
      'groups.private.channels',
      'groups.private.list',
      'groups.private.start',
      'groups.private.open',
      'groups.private.history',
      'groups.private.send',
      'groups.private.people',
      'groups.private.preview',
      'groups.private.status'
    ]
    const { child, groups } = await started([...pinned, 'groups.features', ...privateMethods])
    const pendingWatch = groups.watch({ groupId, channelIds: [channelId] }, 'w1', vi.fn())
    await tick()
    child.receive({
      re: child.requests.at(-1)!.id,
      result: { groupId, channels: [{ channelId, head: '4' }], watchId: '1', revision: '5', private: true }
    })
    await pendingWatch
    const pendingSession = groups.privateSession(groupId)
    await tick()
    child.receive({ re: child.requests.at(-1)!.id, result: { methods: privateMethods, private: true } })
    const reader = (await pendingSession)!
    expect(reader.lifetime.aborted).toBe(false)
    const pendingCall = reader.call('groups.private.channels', { groupId }, new AbortController().signal)
    await tick()
    child.receive({ re: child.requests.at(-1)!.id, error: 'owner_changed' })
    await expect(pendingCall).rejects.toMatchObject({ code: 'owner_changed' })
    expect(reader.lifetime.aborted).toBe(true)
    expect(child.kill).not.toHaveBeenCalled()
    await groups.close()
  })

  it('forwards optional live mentions on message changes and rejects malformed mentions', async () => {
    const botA = 'b'.repeat(32)
    const botB = 'd'.repeat(32)
    // Opts in with `mentions: true` only when the client advertised `groups.watch.mentions`.
    const messageId = 'e'.repeat(32)
    const withoutOptIn = await started(pinned)
    const plain: GroupWatchEvent[] = []
    await watched(withoutOptIn.child, withoutOptIn.groups, plain)
    expect(withoutOptIn.child.requests.at(-1)!.input).toEqual({ groupId, channelIds: [channelId] })
    // A watch that did not opt in never passes mentions on, whatever the client sends.
    withoutOptIn.child.receive({ ev: 'groups.changed', groupId, channelId, reason: 'message', head: '5', mentions: [botA], messageId })
    expect(plain).toEqual([{ groupId, channelId, reason: 'message', head: '5' }])
    await withoutOptIn.groups.close()

    const { child, groups } = await started([...pinned, 'groups.watch.mentions'])
    const events: GroupWatchEvent[] = []
    await watched(child, groups, events)
    expect(child.requests.at(-1)!.input).toEqual({ groupId, channelIds: [channelId], mentions: true })
    child.receive({ ev: 'groups.changed', groupId, channelId, reason: 'message', head: '5', mentions: [botA, botB], messageId })
    expect(events).toEqual([{ groupId, channelId, reason: 'message', head: '5', mentions: [botA, botB], messageId }])
    expect(child.kill).not.toHaveBeenCalled()
    await groups.close()

    // Malformed mentions on message or mentions on revision are protocol faults.
    for (const bad of [
      { ev: 'groups.changed', groupId, channelId, reason: 'message', head: '5', mentions: ['not-hex'] },
      { ev: 'groups.changed', groupId, channelId, reason: 'message', head: '5', mentions: [botA, botA] },
      { ev: 'groups.changed', groupId, channelId, reason: 'message', head: '5', mentions: [botA], messageId: 'nope' },
      { ev: 'groups.changed', groupId, reason: 'revision', revision: '9', mentions: [botA] }
    ]) {
      const next = await started()
      await watched(next.child, next.groups, [])
      next.child.receive(bad)
      expect(next.child.kill).toHaveBeenCalled()
      await next.groups.close()
    }
  })

  it('shares one client watch between windows on the same Group', async () => {
    const { child, groups } = await started()
    const one: GroupWatchEvent[] = [], two: GroupWatchEvent[] = []
    await watched(child, groups, one)
    await expect(groups.watch({ groupId, channelIds: [channelId] }, 'w2', (e) => two.push(e))).resolves.toEqual({ groupId, channels: [{ channelId, head: '4' }] })
    expect(child.requests.filter((r) => r.op === 'groups.watch')).toHaveLength(1)
    child.receive({ ev: 'groups.changed', groupId, reason: 'revision', revision: '2' })
    expect(one).toHaveLength(1)
    expect(two).toHaveLength(1)
    groups.unwatch(groupId, 'w1')
    child.receive({ ev: 'groups.changed', groupId, reason: 'revision', revision: '3' })
    expect(one).toHaveLength(1)
    expect(two).toHaveLength(2)
    await groups.close()
  })

  it('ends the watch for every window and frees its slot', async () => {
    const { child, groups } = await started()
    const events: GroupWatchEvent[] = []
    await watched(child, groups, events)
    child.receive({ ev: 'groups.changed', groupId, reason: 'ended', error: 'access_denied' })
    child.receive({ ev: 'groups.changed', groupId, reason: 'revision', revision: '3' })
    expect(events).toEqual([{ groupId, reason: 'ended', error: 'access_denied' }])
    // Watching again asks the client again.
    await watched(child, groups, events)
    expect(child.requests.filter((r) => r.op === 'groups.watch')).toHaveLength(2)
    await groups.close()
  })

  it('ends every watch when the client stops', async () => {
    const { child, groups } = await started()
    const events: GroupWatchEvent[] = []
    await watched(child, groups, events)
    child.emit('close')
    expect(events).toEqual([{ groupId, reason: 'ended', error: 'unavailable' }])
    await groups.close()
  })

  it('stops the client on a malformed change and drops events nobody asked for', async () => {
    const { child, groups } = await started()
    const events: GroupWatchEvent[] = []
    await watched(child, groups, events)
    // Another kind of event (a pass step) and an unwatched Group are not for any window.
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    child.receive({ ev: 'groups.pass', step: 'secret-step' })
    child.receive({ ev: 'groups.pass', step: 'x' })
    expect(debug).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(debug.mock.calls)).not.toContain('secret-step')
    debug.mockRestore()
    child.receive({ ev: 'groups.changed', groupId: other, reason: 'revision', revision: '1' })
    expect(events).toEqual([])
    expect(child.kill).not.toHaveBeenCalled()
    child.receive({ ev: 'groups.changed', groupId, channelId, reason: 'message', head: '5', extra: 1 })
    expect(child.kill).toHaveBeenCalled()
    expect(events).toEqual([{ groupId, reason: 'ended', error: 'unavailable' }])
    await groups.close()
  })

  it('accepts only the client\'s own end codes', async () => {
    const { child, groups } = await started()
    const events: GroupWatchEvent[] = []
    await watched(child, groups, events)
    child.receive({ ev: 'groups.changed', groupId, reason: 'ended', error: 'made_up' })
    expect(child.kill).toHaveBeenCalled()
    await groups.close()
  })

  it('has no limit of its own on Groups watched at once', async () => {
    const { child, groups } = await started()
    for (let i = 0; i < 12; i++) await watched(child, groups, [], 'w1', i.toString(16).repeat(32))
    expect(child.requests.filter((r) => r.op === 'groups.watch')).toHaveLength(12)
    await groups.close()
  })

  it('watches the first 8 channels with a client that takes no more', async () => {
    const { child, groups } = await started()
    const reply = groups.watch({ groupId, channelIds: ids }, 'w1', vi.fn())
    await tick()
    const request = child.requests.at(-1)!
    expect(request.input).toEqual({ groupId, channelIds: ids.slice(0, 8) })
    child.receive({ re: request.id, result: { groupId, channels: ids.slice(0, 8).map((channelId) => ({ channelId, head: '4' })) } })
    // The window is told which ones: the others are not live.
    expect((await reply).channels.map((c) => c.channelId)).toEqual(ids.slice(0, 8))
    await groups.close()
  })

  it('drops a window from every watch when it closes', async () => {
    const { child, groups } = await started()
    const events: GroupWatchEvent[] = []
    await watched(child, groups, events)
    groups.forget('w1')
    child.receive({ ev: 'groups.changed', groupId, reason: 'revision', revision: '3' })
    expect(events).toEqual([])
    await groups.close()
  })

  it('answers pass.needed and retries once on pass_required when starting a hosted watch', async () => {
    const { child, groups } = await started()
    const broker = vi.fn(async () => {})
    groups.setPassBroker(broker)
    const need = {
      ev: 'pass.needed',
      purpose: 'open',
      groupId,
      spaceId: groupId,
      devicePublicKey: '04' + '11'.repeat(64)
    }
    const events: GroupWatchEvent[] = []
    const reply = groups.watch({ groupId, channelIds: [channelId] }, 'w1', (e) => events.push(e))
    await tick()
    const first = child.requests.at(-1)!
    expect(first.op).toBe('groups.watch')
    child.receive(need)
    child.receive({ re: first.id, error: 'pass_required' })
    await tick()
    await tick()
    expect(broker).toHaveBeenCalledTimes(1)
    expect(broker).toHaveBeenCalledWith([
      { purpose: 'open', groupId, spaceId: groupId, devicePublicKey: '04' + '11'.repeat(64) }
    ])
    const second = child.requests.at(-1)!
    expect(second.op).toBe('groups.watch')
    expect(second.id).not.toBe(first.id)
    // Early-renewal event beside the ok ack is forwarded without failing the watch.
    child.receive(need)
    child.receive({ re: second.id, result: { groupId, channels: [{ channelId, head: '4' }] } })
    await expect(reply).resolves.toEqual({ groupId, channels: [{ channelId, head: '4' }] })
    await tick()
    expect(broker).toHaveBeenCalledTimes(2)
    await groups.close()
  })

  it('answers pass.needed events received when no request is in flight without restarting the client', async () => {
    const { child, groups } = await started()
    const supplied: unknown[] = []
    groups.setPassBroker(async (events) => {
      supplied.push(...events)
      await groups.managed('groups.pass.supply', { spaceId: groupId, purpose: 'open' })
    })
    const events: GroupWatchEvent[] = []
    await watched(child, groups, events)
    const need = {
      ev: 'pass.needed',
      purpose: 'open',
      groupId,
      spaceId: groupId,
      devicePublicKey: '04' + '22'.repeat(64)
    }
    // No request is in flight: the client asks for a pass renewal mid-watch.
    child.receive(need)
    await tick()
    await tick()
    expect(child.kill).not.toHaveBeenCalled()
    expect(supplied).toEqual([
      { purpose: 'open', groupId, spaceId: groupId, devicePublicKey: '04' + '22'.repeat(64) }
    ])
    const supplyReq = child.requests.at(-1)!
    expect(supplyReq.op).toBe('groups.pass.supply')
    child.receive({ re: supplyReq.id, result: {} })
    await tick()
    // The existing watch continues uninterrupted.
    child.receive({ ev: 'groups.changed', groupId, reason: 'revision', revision: '5' })
    expect(events).toEqual([{ groupId, reason: 'revision', revision: '5' }])
    await groups.close()
  })

  it('answers every idle pass.needed of a burst far above the old 16, one at a time and in order', async () => {
    const { child, groups } = await started()
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const supplied: string[] = []
    groups.setPassBroker(async ([event]) => {
      supplied.push(event!.devicePublicKey)
      if (supplied.length === 1) await held
    })
    await watched(child, groups, [])
    const keys = Array.from({ length: 40 }, (_, i) => '04' + i.toString(16).padStart(2, '0').repeat(64))
    for (const devicePublicKey of keys) child.receive({ ev: 'pass.needed', purpose: 'open', groupId, spaceId: groupId, devicePublicKey })
    await tick()
    // The broker still has the first: the others wait their turn, none is dropped.
    expect(supplied).toEqual(keys.slice(0, 1))
    release()
    for (let i = 0; i < 50; i++) await tick()
    expect(supplied).toEqual(keys)
    expect(child.kill).not.toHaveBeenCalled()
    await groups.close()
  })

  it('answers the same renewal asked again while the first still waits, each in order, also after one failed', async () => {
    const { child, groups } = await started()
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const calls: string[] = []
    groups.setPassBroker(async ([event]) => {
      calls.push(event!.devicePublicKey)
      if (calls.length === 1) await held
      // The second answer fails: the ones after it are still answered.
      if (calls.length === 2) throw new Error('renewal failed')
    })
    await watched(child, groups, [])
    const key = '04' + '33'.repeat(64)
    const other = '04' + '34'.repeat(64)
    // The same renewal three times, one other between them, while the first is still being answered.
    for (const devicePublicKey of [key, key, other, key]) child.receive({ ev: 'pass.needed', purpose: 'open', groupId, spaceId: groupId, devicePublicKey })
    await tick()
    expect(calls).toEqual([key])
    release()
    for (let i = 0; i < 20; i++) await tick()
    expect(calls).toEqual([key, key, other, key])
    expect(child.kill).not.toHaveBeenCalled()
    await groups.close()
  })

  it('swallows a broker failure on an idle pass.needed without killing the client', async () => {
    const { child, groups } = await started()
    const broker = vi.fn(async () => {
      throw Object.assign(new Error('offline'), { code: 'unavailable' })
    })
    groups.setPassBroker(broker)
    const events: GroupWatchEvent[] = []
    await watched(child, groups, events)
    child.receive({
      ev: 'pass.needed',
      purpose: 'open',
      groupId,
      spaceId: groupId,
      devicePublicKey: '04' + '22'.repeat(64)
    })
    await tick()
    await tick()
    expect(broker).toHaveBeenCalledTimes(1)
    expect(child.kill).not.toHaveBeenCalled()
    await groups.close()
  })

  it.each(['pass_required', 'pass_expired', 'pass_invalid'] as const)(
    'renews the pass and re-opens just that watch when ended with %s, without restarting the client',
    async (code) => {
      const { child, groups } = await started()
      const broker = vi.fn(async () => {})
      groups.setPassBroker(broker)
      const events: GroupWatchEvent[] = []
      const otherEvents: GroupWatchEvent[] = []
      await watched(child, groups, events)
      await watched(child, groups, otherEvents, 'w1', other)
      const watchesBefore = child.requests.filter((r) => r.op === 'groups.watch').length

      const need = {
        ev: 'pass.needed',
        purpose: 'open',
        groupId,
        spaceId: groupId,
        devicePublicKey: '04' + '33'.repeat(64)
      }
      child.receive({ ev: 'groups.changed', groupId, reason: 'ended', error: code })
      await tick()
      expect(child.kill).not.toHaveBeenCalled()
      // It re-opens only the ended Group's watch on the same client.
      const reopen = child.requests.at(-1)!
      expect(reopen).toMatchObject({ op: 'groups.watch', input: { groupId, channelIds: [channelId] } })
      child.receive(need)
      child.receive({ re: reopen.id, error: 'pass_required' })
      await tick()
      await tick()
      expect(broker).toHaveBeenCalledTimes(1)
      expect(broker).toHaveBeenCalledWith([
        { purpose: 'open', groupId, spaceId: groupId, devicePublicKey: '04' + '33'.repeat(64) }
      ])
      const retry = child.requests.at(-1)!
      expect(retry).toMatchObject({ op: 'groups.watch', input: { groupId, channelIds: [channelId] } })
      child.receive({ re: retry.id, result: { groupId, channels: [{ channelId, head: '7' }] } })
      await tick()
      await tick()
      expect(child.requests.filter((r) => r.op === 'groups.watch')).toHaveLength(watchesBefore + 2)
      // No `ended` reached the window, and the advanced head is reported so missed messages load.
      expect(events).toEqual([{ groupId, channelId, reason: 'message', head: '7' }])
      // Subsequent events keep flowing to the same window.
      child.receive({ ev: 'groups.changed', groupId, reason: 'revision', revision: '9' })
      expect(events).toEqual([
        { groupId, channelId, reason: 'message', head: '7' },
        { groupId, reason: 'revision', revision: '9' }
      ])
      // The other Group's watch was untouched.
      expect(otherEvents).toEqual([])
      await groups.close()
    }
  )

  it('waits for an idle pass.needed broker call before re-opening a watch ended with pass_expired', async () => {
    const { child, groups } = await started()
    let finishBroker!: () => void
    const broker = vi.fn(() => new Promise<void>((resolve) => { finishBroker = resolve }))
    groups.setPassBroker(broker)
    const events: GroupWatchEvent[] = []
    await watched(child, groups, events)
    const watchesBefore = child.requests.filter((r) => r.op === 'groups.watch').length

    child.receive({
      ev: 'pass.needed',
      purpose: 'open',
      groupId,
      spaceId: groupId,
      devicePublicKey: '04' + '44'.repeat(64)
    })
    child.receive({ ev: 'groups.changed', groupId, reason: 'ended', error: 'pass_expired' })
    await tick()
    expect(broker).toHaveBeenCalledTimes(1)
    expect(child.kill).not.toHaveBeenCalled()
    // Has not sent the re-open watch yet while the broker is still supplying the pass.
    expect(child.requests.filter((r) => r.op === 'groups.watch')).toHaveLength(watchesBefore)

    finishBroker()
    await tick()
    await tick()
    const reopen = child.requests.at(-1)!
    expect(reopen).toMatchObject({ op: 'groups.watch', input: { groupId, channelIds: [channelId] } })
    child.receive({ re: reopen.id, result: { groupId, channels: [{ channelId, head: '4' }] } })
    await tick()
    expect(events).toEqual([])
    await groups.close()
  })

  it('delivers ended without killing the client when renewing a pass-ended watch fails', async () => {
    const { child, groups } = await started()
    const broker = vi.fn(async () => {
      throw Object.assign(new Error('denied'), { code: 'pass_required' })
    })
    groups.setPassBroker(broker)
    const events: GroupWatchEvent[] = []
    await watched(child, groups, events)
    child.receive({ ev: 'groups.changed', groupId, reason: 'ended', error: 'pass_required' })
    await tick()
    const reopen = child.requests.at(-1)!
    expect(reopen.op).toBe('groups.watch')
    child.receive({
      ev: 'pass.needed',
      purpose: 'open',
      groupId,
      spaceId: groupId,
      devicePublicKey: '04' + '55'.repeat(64)
    })
    child.receive({ re: reopen.id, error: 'pass_required' })
    await tick()
    await tick()
    expect(child.kill).not.toHaveBeenCalled()
    expect(events).toEqual([{ groupId, reason: 'ended', error: 'pass_required' }])
    await groups.close()
  })
})

describe('watch frames with a watchId (mousse-spaces #58)', () => {
  it('sends no queued watch for a window that closed while an earlier call was in flight', async () => {
    const { child, groups } = await started()
    const read = groups.call('groups.info', { groupId })
    await tick()
    const lifetime = new AbortController()
    const watch = groups.watch({ groupId, channelIds: [channelId] }, 'w1', vi.fn(), lifetime.signal)
    await tick()
    lifetime.abort()
    child.receive({ re: child.requests.at(-1)!.id, error: 'unavailable' })
    await expect(read).rejects.toBeTruthy()
    await expect(watch).rejects.toMatchObject({ code: 'unavailable' })
    await tick()
    expect(child.requests.map((r) => r.op)).not.toContain('groups.watch')
    await groups.close()
  })

  it('keeps a queued watch for the second window when the first closes', async () => {
    const { child, groups } = await started()
    const read = groups.call('groups.info', { groupId })
    await tick()
    const one = new AbortController(), two = new AbortController()
    const events: GroupWatchEvent[] = []
    const first = groups.watch({ groupId, channelIds: [channelId] }, 'w1', vi.fn(), one.signal)
    const second = groups.watch({ groupId, channelIds: [channelId] }, 'w2', (e) => events.push(e), two.signal)
    await tick()
    one.abort()
    groups.forget('w1')
    child.receive({ re: child.requests.at(-1)!.id, error: 'unavailable' })
    await expect(read).rejects.toBeTruthy()
    await tick()
    const watch = child.requests.at(-1)!
    expect(watch.op).toBe('groups.watch')
    child.receive({ re: watch.id, result: { groupId, channels: [{ channelId, head: '4' }] } })
    await expect(second).resolves.toEqual({ groupId, channels: [{ channelId, head: '4' }] })
    await first.catch(() => {})
    child.receive({ ev: 'groups.changed', groupId, reason: 'revision', revision: '5' })
    expect(events).toEqual([{ groupId, reason: 'revision', revision: '5' }])
    await groups.close()
  })

  it('accepts a watchId and lets an old watch\'s end not end a new one', async () => {
    const { child, groups } = await started([...pinned, 'groups.unwatch'])
    const first: GroupWatchEvent[] = []
    const reply = groups.watch({ groupId, channelIds: [channelId] }, 'w1', (e) => first.push(e))
    await tick()
    child.receive({ re: child.requests.at(-1)!.id, result: { groupId, channels: [{ channelId, head: '4' }], watchId: '1' } })
    await expect(reply).resolves.toEqual({ groupId, channels: [{ channelId, head: '4' }] })
    child.receive({ ev: 'groups.changed', groupId, watchId: '1', reason: 'revision', revision: '2' })
    expect(first).toEqual([{ groupId, reason: 'revision', revision: '2' }])

    // The last window leaves: MMS unwatches. A new window watches before the old watch's end arrives.
    groups.unwatch(groupId, 'w1')
    await tick()
    const unwatch = child.requests.at(-1)!
    expect(unwatch).toMatchObject({ op: 'groups.unwatch', input: { groupId } })
    const second: GroupWatchEvent[] = []
    const again = groups.watch({ groupId, channelIds: [channelId] }, 'w2', (e) => second.push(e))
    await tick()
    child.receive({ re: unwatch.id, result: { groupId, unwatched: true } })
    await tick()
    // It waits for the old watch's end before asking again.
    expect(child.requests.at(-1)!.op).toBe('groups.unwatch')
    child.receive({ ev: 'groups.changed', groupId, watchId: '1', reason: 'ended', error: 'unwatched' })
    await tick()
    const next = child.requests.at(-1)!
    expect(next.op).toBe('groups.watch')
    child.receive({ re: next.id, result: { groupId, channels: [{ channelId, head: '6' }], watchId: '2' } })
    await expect(again).resolves.toEqual({ groupId, channels: [{ channelId, head: '6' }] })
    // A late frame of the old watch is not the new one's.
    child.receive({ ev: 'groups.changed', groupId, watchId: '1', reason: 'ended', error: 'unwatched' })
    child.receive({ ev: 'groups.changed', groupId, watchId: '2', reason: 'revision', revision: '7' })
    expect(second).toEqual([{ groupId, reason: 'revision', revision: '7' }])
    await groups.close()
  })
})

describe('groups.unwatch on a newer client', () => {
  it('ends the client watch when its last window leaves, and a new watch waits for that', async () => {
    const { child, groups } = await started([...pinned, 'groups.unwatch'])
    const events: GroupWatchEvent[] = []
    await watched(child, groups, events)
    groups.unwatch(groupId, 'w1')
    await tick()
    const request = child.requests.at(-1)!
    expect(request).toMatchObject({ op: 'groups.unwatch', input: { groupId } })
    // Watching again before the client confirmed waits, then asks the client again.
    const again = groups.watch({ groupId, channelIds: [channelId] }, 'w2', vi.fn())
    child.receive({ re: request.id, result: { groupId, unwatched: true } })
    child.receive({ ev: 'groups.changed', groupId, reason: 'ended', error: 'unwatched' })
    await tick()
    const next = child.requests.at(-1)!
    expect(next.op).toBe('groups.watch')
    child.receive({ re: next.id, result: { groupId, channels: [{ channelId, head: '6' }] } })
    await expect(again).resolves.toEqual({ groupId, channels: [{ channelId, head: '6' }] })
    expect(events).toEqual([])
    await groups.close()
  })

  it('sends no unwatch to a client that does not offer it', async () => {
    const { child, groups } = await started()
    await watched(child, groups, [])
    groups.forget('w1')
    await tick()
    expect(child.requests.map((r) => r.op)).not.toContain('groups.unwatch')
    await groups.close()
  })
})

describe('groups.watch dispatch', () => {
  const ctx = (overrides: Partial<DomainConnectionContext> = {}) =>
    ({
      connection: {
        id: 'win',
        clientType: 'gui',
        capabilities: new Set([CHAT_CAPABILITY]),
        binding: { profileId: 'p', epoch: 1 },
        emitConnectionEvent: vi.fn(async () => {}),
        ...overrides
      }
    }) as HandlerContext

  it('serves only local windows and sends their changes on their own connection', async () => {
    const { child, groups } = await started()
    const domains = new DomainHandlerRegistry()
    registerGroupWatch(domains, async () => groups)
    for (const c of [ctx({ clientType: 'bridge' }), ctx({ clientType: 'cli' }), { ...ctx(), routedAgent: true } as HandlerContext])
      await expect(domains.dispatch(c, 'groups.watch', { groupId, channelIds: [channelId] })).rejects.toMatchObject({ code: 'access_denied' })
    await expect(domains.dispatch(ctx(), 'groups.watch', { groupId, channelIds: [channelId], extra: 1 })).rejects.toMatchObject({ code: 'invalid_params' })
    const lifetime = new AbortController()
    const win = ctx({ lifetime: lifetime.signal })
    const reply = domains.dispatch(win, 'groups.watch', { groupId, channelIds: [channelId] })
    await tick()
    await tick()
    child.receive({ re: child.requests.at(-1)!.id, result: { groupId, channels: [{ channelId, head: '1' }] } })
    await expect(reply).resolves.toEqual({ groupId, channels: [{ channelId, head: '1' }] })
    child.receive({ ev: 'groups.changed', groupId, reason: 'revision', revision: '2' })
    expect(win.connection!.emitConnectionEvent).toHaveBeenCalledWith('groups.watch', { groupId, reason: 'revision', revision: '2' }, lifetime.signal)
    // The window closes: nothing more is sent to it.
    lifetime.abort()
    child.receive({ ev: 'groups.changed', groupId, reason: 'revision', revision: '3' })
    expect(win.connection!.emitConnectionEvent).toHaveBeenCalledTimes(1)
    await domains.dispatch(ctx(), 'groups.unwatch', { groupId })
    await groups.close()
  })

  it('sends no waiting read of a window that was hidden meanwhile, and answers it so', async () => {
    const { child, groups } = await started()
    const domains = new DomainHandlerRegistry()
    registerGroupWatch(domains, async () => groups)
    registerGroupMethods(domains, async () => groups)
    const lifetime = new AbortController()
    const win = ctx({ lifetime: lifetime.signal })
    const second = ctx({ id: 'other window' } as never)
    const ops = () => child.requests.map((r) => r.op).filter((op) => op !== 'hello')
    const open = { groupId, channelId }
    const page = { groupId, channelId, head: '0', messages: [] }
    // Another request keeps the client, and both windows wait.
    const slow = domains.dispatch(win, 'groups.info', { groupId }).catch(() => undefined)
    await tick()
    const mine = domains.dispatch(win, 'groups.open', open)
    const theirs = domains.dispatch(second, 'groups.open', open)
    const refused = expect(mine).rejects.toMatchObject({ code: 'withdrawn' })
    await tick()
    await domains.dispatch(win, 'groups.away', { away: true })
    child.receive({ re: child.requests.at(-1)!.id, error: 'busy' })
    await slow
    await refused
    await tick()
    expect(ops()).toEqual(['groups.info', 'groups.open'])
    child.receive({ re: child.requests.at(-1)!.id, result: page })
    await expect(theirs).resolves.toEqual(page)
    // It shows again.
    await domains.dispatch(win, 'groups.away', { away: false })
    const again = domains.dispatch(win, 'groups.open', open)
    await tick()
    child.receive({ re: child.requests.at(-1)!.id, result: page })
    await expect(again).resolves.toEqual(page)
    for (const params of [{}, { away: 1 }, { away: true, more: 1 }])
      await expect(domains.dispatch(win, 'groups.away', params)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(domains.dispatch(ctx({ clientType: 'cli' }), 'groups.away', { away: true })).rejects.toMatchObject({ code: 'access_denied' })
    // A window that closed leaves nothing behind.
    await domains.dispatch(win, 'groups.away', { away: true })
    lifetime.abort()
    expect(groups.seen(win.connection!.id)).toBe(true)
    // Nor does one that closed while its profile was being found.
    const closing = new AbortController()
    const late = Promise.withResolvers<GroupService>()
    const slowly = new DomainHandlerRegistry()
    registerGroupWatch(slowly, () => late.promise)
    const gone = expect(slowly.dispatch(ctx({ lifetime: closing.signal }), 'groups.away', { away: true })).rejects.toMatchObject({ code: 'unavailable' })
    await tick()
    closing.abort()
    late.resolve(groups)
    await gone
    expect(groups.seen(win.connection!.id)).toBe(true)
    await groups.close()
  })

  it('makes every window read its Groups again when a change cannot reach one', async () => {
    const { child, groups, invalidate } = await started()
    const domains = new DomainHandlerRegistry()
    registerGroupWatch(domains, async () => groups)
    // Too many frames pending: the send is refused.
    const win = ctx({ emitConnectionEvent: vi.fn(async () => Promise.reject(new Error('resource_limit'))) })
    const reply = domains.dispatch(win, 'groups.watch', { groupId, channelIds: [channelId] })
    await tick()
    await tick()
    child.receive({ re: child.requests.at(-1)!.id, result: { groupId, channels: [{ channelId, head: '1' }] } })
    await reply
    invalidate.mockClear()
    child.receive({ ev: 'groups.changed', groupId, reason: 'ended', error: 'access_denied' })
    await tick()
    expect(invalidate).toHaveBeenCalledWith('disconnect')
    await groups.close()
  })

  it('starts no client watch for a window that closed while its profile was resolved', async () => {
    const { child, groups } = await started()
    const domains = new DomainHandlerRegistry()
    let release!: () => void
    const resolving = new Promise<void>((resolve) => (release = resolve))
    registerGroupWatch(domains, async () => {
      await resolving
      return groups
    })
    const lifetime = new AbortController()
    const reply = domains.dispatch(ctx({ lifetime: lifetime.signal }), 'groups.watch', { groupId, channelIds: [channelId] })
    lifetime.abort()
    release()
    await expect(reply).rejects.toMatchObject({ code: 'unavailable' })
    await tick()
    expect(child.requests.filter((r) => r.op === 'groups.watch')).toEqual([])
    await groups.close()
  })

  it('opts into readSync only when supported, delivers read events without killing child, and drops them otherwise', async () => {
    // Older client without groups.hosted.sync: never sends readSync.
    const older = await started(pinned)
    const olderEvents: GroupWatchEvent[] = []
    await watched(older.child, older.groups, olderEvents)
    expect(older.child.requests.at(-1)!.input).not.toHaveProperty('readSync')
    older.child.receive({ ev: 'groups.changed', groupId, channelId, reason: 'read', maxRead: '5' })
    await tick()
    expect(olderEvents).toEqual([])
    expect(older.child.kill).not.toHaveBeenCalled()
    await older.groups.close()

    // Newer client with groups.hosted.sync: sends readSync: true and delivers read events.
    const newer = await started([...pinned, 'groups.hosted.sync'])
    const newerEvents: GroupWatchEvent[] = []
    await watched(newer.child, newer.groups, newerEvents)
    expect(newer.child.requests.at(-1)!.input).toMatchObject({ readSync: true })
    newer.child.receive({ ev: 'groups.changed', groupId, channelId, reason: 'read', maxRead: '9' })
    await tick()
    expect(newerEvents).toEqual([{ groupId, channelId, reason: 'read', maxRead: '9' }])
    expect(newer.child.kill).not.toHaveBeenCalled()
    await newer.groups.close()
  })

  it('asks for reaction changes only of a client that keeps them, and drops them otherwise and for other channels', async () => {
    const reaction = { groupId, channelId, reason: 'reaction', messageId: 'd'.repeat(32), version: '2' }
    for (const [capabilities, asks] of [[pinned, false], [[...pinned, 'groups.reactions', 'groups.react'], true]] as const) {
      const { child, groups } = await started([...capabilities])
      const events: GroupWatchEvent[] = []
      await watched(child, groups, events)
      expect('reactions' in (child.requests.at(-1)!.input as object)).toBe(asks)
      child.receive({ ev: 'groups.changed', ...reaction })
      child.receive({ ev: 'groups.changed', ...reaction, channelId: other })
      await tick()
      expect(events).toEqual(asks ? [reaction] : [])
      expect(child.kill).not.toHaveBeenCalled()
      await groups.close()
    }
  })

  it('accepts an enrolled handle from groups.info when opening a discovered-only Group', async () => {
    const enrolledId = 'f'.repeat(32)
    const memberId = 'b'.repeat(32)
    const { child, groups } = await started([...pinned, 'groups.hosted.sync'])
    const listCall = groups.call('groups.list', {})
    await tick()
    const listReq = child.requests.at(-1)!
    child.receive({
      re: listReq.id,
      result: {
        groups: [
          { groupId, spaceId: '2'.repeat(32), name: 'Atlas', discovered: true, owned: false, epoch: 1, channels: [] }
        ]
      }
    })
    await listCall

    const infoCall = groups.call('groups.info', { groupId })
    await tick()
    const infoReq = child.requests.at(-1)!
    child.receive({
      re: infoReq.id,
      result: {
        groupId: enrolledId,
        name: 'Atlas',
        revision: '1',
        myMemberId: memberId,
        role: 'member',
        membersCanAddChannels: false,
        membersCanInvite: false,
        retentionDays: 0,
        channels: [{ channelId, name: 'general', isGeneral: true, unread: 0 }],
        members: [{ memberId, name: 'Ana', role: 'member' }],
        bots: []
      }
    })
    await expect(infoCall).resolves.toMatchObject({ groupId: enrolledId })
    expect(child.kill).not.toHaveBeenCalled()
    await groups.close()
  })
})

describe('a client whose watches resume', () => {
  const resuming = [...pinned, 'groups.watch.resume', 'groups.hosted.sync', 'groups.unwatch']
  type Ack = { channels: { channelId: string; head: string; maxRead?: string; floor?: string }[]; revision?: string }
  const settle = async () => {
    for (let i = 0; i < 4; i++) await tick()
  }
  const answer = async (child: Child, watchId: string, ack: Ack) => {
    const request = child.requests.at(-1)!
    expect(request.op).toBe('groups.watch')
    child.receive({ re: request.id, result: { groupId, watchId, revision: '7', ...ack } })
    await settle()
  }
  const says = (child: Child, watchId: string, event: object) => child.receive({ ev: 'groups.changed', groupId, watchId, ...event })
  async function live(channelIds: string[], ack: Ack) {
    const { child, groups } = await started(resuming)
    const events: GroupWatchEvent[] = []
    const reply = groups.watch({ groupId, channelIds }, 'w1', (e) => events.push(e))
    await tick()
    expect(child.requests.at(-1)!.input).toEqual({ groupId, channelIds, readSync: true, resume: true })
    await answer(child, '1', ack)
    return { child, groups, events, reply: await reply }
  }

  it('covers every channel and says the revision, without the floors', async () => {
    const { groups, reply } = await live(ids, { channels: ids.map((channelId) => ({ channelId, head: '4', floor: '2' })) })
    expect(reply).toEqual({ groupId, revision: '7', channels: ids.map((channelId) => ({ channelId, head: '4' })) })
    await groups.close()
  })

  it.each([
    ['none', []],
    ['one nobody asked for', [{ channelId: 'f'.repeat(32), head: '1' }]],
    ['only some, without a word about the others', ids.slice(0, 8).map((channelId) => ({ channelId, head: '1' }))]
  ])('refuses an answer that covers %s', async (_what, channels) => {
    const { child, groups } = await started(resuming)
    const reply = groups.watch({ groupId, channelIds: ids }, 'w1', vi.fn())
    reply.catch(() => undefined)
    await tick()
    child.receive({ re: child.requests.at(-1)!.id, result: { groupId, watchId: '1', revision: '7', channels } })
    await expect(reply).rejects.toMatchObject({ code: 'unavailable' })
    await groups.close()
  })

  it('goes on after a pass ended from what it saw last, and tells only what came meanwhile', async () => {
    const { child, groups, events } = await live([ids[0], ids[1]], { channels: [{ channelId: ids[0], head: '4', maxRead: '3' }, { channelId: ids[1], head: '9' }] })
    groups.setPassBroker(async () => {})
    says(child, '1', { channelId: ids[0], reason: 'message', head: '6' })
    says(child, '1', { channelId: ids[0], reason: 'read', maxRead: '5' })
    says(child, '1', { reason: 'revision', revision: '8' })
    events.length = 0
    says(child, '1', { reason: 'ended', error: 'pass_expired' })
    await settle()
    expect(child.requests.at(-1)!.input).toEqual({
      groupId,
      channelIds: [ids[0], ids[1]],
      readSync: true,
      resume: true,
      cursors: { [ids[0]]: '6', [ids[1]]: '9' },
      revision: '8',
      readMarks: { [ids[0]]: '5' }
    })
    await answer(child, '2', { revision: '9', channels: [{ channelId: ids[0], head: '6', maxRead: '6' }, { channelId: ids[1], head: '10' }] })
    expect(events).toEqual([
      { groupId, channelId: ids[0], reason: 'read', maxRead: '6' },
      { groupId, channelId: ids[1], reason: 'message', head: '10' },
      { groupId, reason: 'revision', revision: '9' }
    ])
    await groups.close()
  })

  it('says that reactions may have changed while a watch was renewed', async () => {
    const { child, groups } = await started([...resuming, 'groups.reactions', 'groups.react'])
    groups.setPassBroker(async () => {})
    const events: GroupWatchEvent[] = []
    const reply = groups.watch({ groupId, channelIds: [ids[0]] }, 'w1', (e) => events.push(e))
    await tick()
    await answer(child, '1', { channels: [{ channelId: ids[0], head: '4' }] })
    await reply
    expect(events).toEqual([])
    says(child, '1', { reason: 'ended', error: 'pass_expired' })
    await settle()
    await answer(child, '2', { channels: [{ channelId: ids[0], head: '4' }] })
    expect(events).toEqual([{ groupId, channelId: ids[0], reason: 'reaction' }])
    await groups.close()
  })

  it('covers a new channel before it tells the windows of it, and misses nothing in the others', async () => {
    const { child, groups, events } = await live([ids[0]], { channels: [{ channelId: ids[0], head: '4' }] })
    says(child, '1', { reason: 'revision', revision: '8', channelsAdded: [ids[1]] })
    await settle()
    const unwatch = child.requests.at(-1)!
    expect(unwatch.op).toBe('groups.unwatch')
    expect(events).toEqual([])
    // Said on the old watch before it ended.
    says(child, '1', { channelId: ids[0], reason: 'message', head: '5' })
    child.receive({ re: unwatch.id, result: { groupId, unwatched: true } })
    says(child, '1', { reason: 'ended', error: 'unwatched' })
    await settle()
    expect(child.requests.at(-1)!.input).toMatchObject({ channelIds: [ids[0], ids[1]], cursors: { [ids[0]]: '5' }, revision: '8' })
    // The replacement and both channels' next messages arrive in the same pipe read.
    const channels = [{ channelId: ids[0], head: '5' }, { channelId: ids[1], head: '1' }]
    child.stdout.emit('data', Buffer.concat([
      jsonFrame({ re: child.requests.at(-1)!.id, result: { groupId, watchId: '2', revision: '8', channels } }),
      jsonFrame({ ev: 'groups.changed', groupId, watchId: '2', channelId: ids[1], reason: 'message', head: '2' }),
      jsonFrame({ ev: 'groups.changed', groupId, watchId: '2', channelId: ids[0], reason: 'message', head: '6' })
    ]))
    await settle()
    expect(events).toEqual([
      { groupId, channelId: ids[0], reason: 'message', head: '5' },
      { groupId, channelId: ids[1], reason: 'message', head: '1', begins: true },
      { groupId, reason: 'revision', revision: '8', channelsAdded: [ids[1]] },
      { groupId, channelId: ids[1], reason: 'message', head: '2' },
      { groupId, channelId: ids[0], reason: 'message', head: '6' }
    ])
    const current = await groups.watch({ groupId, channelIds: [ids[0], ids[1]] }, 'w2', vi.fn())
    expect(current.channels).toEqual([{ channelId: ids[0], head: '6' }, { channelId: ids[1], head: '2' }])
    await groups.close()
  })

  it('ends for the windows when access is lost while a channel is added', async () => {
    const { child, groups, events } = await live([ids[0]], { channels: [{ channelId: ids[0], head: '4' }] })
    says(child, '1', { reason: 'revision', revision: '8', channelsAdded: [ids[1]] })
    await settle()
    // It ended by itself just before it was asked to.
    says(child, '1', { reason: 'ended', error: 'access_denied' })
    child.receive({ re: child.requests.at(-1)!.id, result: { groupId, unwatched: false } })
    await settle()
    child.receive({ re: child.requests.at(-1)!.id, error: 'access_denied' })
    await settle()
    expect(events).toEqual([{ groupId, reason: 'ended', error: 'access_denied' }])
    await groups.close()
  })

  it('covers a removed channel no longer', async () => {
    const { child, groups, events } = await live([ids[0], ids[1]], { channels: [{ channelId: ids[0], head: '4' }, { channelId: ids[1], head: '4' }] })
    says(child, '1', { reason: 'revision', revision: '8', channelsRemoved: [ids[1]] })
    says(child, '1', { channelId: ids[1], reason: 'message', head: '5' })
    expect(events).toEqual([{ groupId, reason: 'revision', revision: '8', channelsRemoved: [ids[1]] }])
    expect(child.requests.filter((r) => r.op === 'groups.watch')).toHaveLength(1)
    await groups.close()
  })

  it('takes in the channels a second window knows and the first did not', async () => {
    const { child, groups } = await live([ids[0]], { channels: [{ channelId: ids[0], head: '4' }] })
    const second = groups.watch({ groupId, channelIds: [ids[0], ids[1]] }, 'w2', vi.fn())
    await settle()
    child.receive({ re: child.requests.at(-1)!.id, result: { groupId, unwatched: true } })
    await settle()
    await answer(child, '2', { channels: [{ channelId: ids[0], head: '4' }, { channelId: ids[1], head: '3' }] })
    expect((await second).channels).toEqual([{ channelId: ids[0], head: '4' }, { channelId: ids[1], head: '3' }])
    await groups.close()
  })

  it('has a channel read again when messages expired before they were pushed', async () => {
    const { child, groups, events } = await live([ids[0]], { channels: [{ channelId: ids[0], head: '4' }] })
    says(child, '1', { channelId: ids[0], reason: 'reset', cause: 'floor', floor: '9' })
    expect(events).toEqual([{ groupId, channelId: ids[0], reason: 'message', head: '9' }])
    await groups.close()
  })

  it('says when the server went back to an earlier state', async () => {
    const { child, groups, events } = await live([ids[0]], { channels: [{ channelId: ids[0], head: '4' }] })
    says(child, '1', { reason: 'ended', error: 'reset_required' })
    expect(events).toEqual([{ groupId, reason: 'ended', error: 'reset_required' }])
    expect(child.kill).not.toHaveBeenCalled()
    await groups.close()
  })
})

describe('a server that takes 8 channels in a watch', () => {
  /** A client over a server that is old until `updated`. It keeps every watch until it is ended, as the real one does. */
  async function old() {
    const child = new Child()
    const invalidate = vi.fn()
    const groups = new GroupService('p', 'home', invalidate, () => child)
    const server = { updated: false, full: false, open: new Set<string>(), most: 0, tag: 0, inputs: [] as { channelIds: string[]; cursors?: Record<string, string> }[] }
    let done = 0
    const settle = async () => {
      for (let turn = 0; turn < 10; turn++) {
        for (; done < child.requests.length; done++) {
          const { id, op, input } = child.requests[done] as { id: number; op: string; input: { channelIds: string[] } }
          if (op === 'hello') child.receive({ re: id, result: { version: 2, capabilities: [...pinned, 'groups.watch.resume', 'groups.unwatch'] } })
          else if (op === 'groups.unwatch') {
            const ended = [...server.open]
            server.open.clear()
            child.receive({ re: id, result: { groupId, unwatched: ended.length > 0 } })
            for (const watchId of ended) child.receive({ ev: 'groups.changed', groupId, watchId, reason: 'ended', error: 'unwatched' })
          } else if (op === 'groups.watch') {
            if (server.full) {
              child.receive({ re: id, error: 'busy' })
              continue
            }
            const watchId = String(++server.tag)
            server.open.add(watchId)
            server.most = Math.max(server.most, server.open.size)
            server.inputs.push(input)
            const covered = server.updated ? input.channelIds : input.channelIds.slice(0, 8)
            const rest = input.channelIds.slice(covered.length)
            child.receive({ re: id, result: { groupId, watchId, revision: '7', channels: covered.map((channelId) => ({ channelId, head: '4' })), ...(rest.length ? { notLive: { channelIds: rest, reason: 'server_update' } } : {}) } })
          }
        }
        await tick()
      }
    }
    const watch = async (channelIds: string[], window: string, events: GroupWatchEvent[], shown = true) => {
      const reply = groups.watch({ groupId, channelIds, ...(shown ? { shown: true as const } : {}) }, window, (e) => events.push(e))
      reply.catch(() => undefined)
      await settle()
      return reply
    }
    const first = (id: string) => [id, ...ids.filter((other) => other !== id)]
    return { child, groups, server, settle, watch, first }
  }

  it('names the channels that are not live, tells the client nothing of the screen, and asks nothing more by itself', async () => {
    const t = await old()
    const reply = await t.watch(ids, 'w1', [])
    expect(reply.channels.map((c) => c.channelId)).toEqual(ids.slice(0, 8))
    expect(reply.notLive).toEqual({ channelIds: ids.slice(8), reason: 'server_update' })
    expect(t.server.inputs[0]).not.toHaveProperty('shown')
    // Another window on a covered channel, and one that only counts unread messages, change nothing.
    await t.watch(t.first(ids[3]), 'w2', [])
    await t.watch(t.first(ids[10]), 'w3', [], false)
    expect(t.server.inputs).toHaveLength(1)
    await t.groups.close()
  })

  it('moves its one watch to the channel on screen, five times, and goes on where it was', async () => {
    const t = await old()
    const events: GroupWatchEvent[] = []
    await t.watch(ids, 'w1', events)
    t.child.receive({ ev: 'groups.changed', groupId, watchId: '1', channelId: ids[0], reason: 'message', head: '9' })
    for (const at of [11, 10, 9, 8, 7]) {
      const reply = await t.watch(t.first(ids[at]), 'w1', events)
      expect(reply.channels[0].channelId).toBe(ids[at])
      expect(reply.notLive!.channelIds).not.toContain(ids[at])
      expect([...reply.channels.map((c) => c.channelId), ...reply.notLive!.channelIds].sort()).toEqual([...ids].sort())
    }
    // Never two on the server at once.
    expect(t.server.most).toBe(1)
    expect(t.server.open.size).toBe(1)
    expect(t.server.inputs[1].cursors).toMatchObject({ [ids[0]]: '9' })
    // What the replaced watch says late changes nothing.
    events.length = 0
    t.child.receive({ ev: 'groups.changed', groupId, watchId: '1', channelId: ids[0], reason: 'message', head: '10' })
    t.child.receive({ ev: 'groups.changed', groupId, watchId: '1', reason: 'ended', error: 'unavailable' })
    expect(events).toEqual([])
    await t.groups.close()
  })

  it('keeps the channels of two windows live, and tells one when it lost its place', async () => {
    const t = await old()
    const one: GroupWatchEvent[] = []
    await t.watch(t.first(ids[11]), 'w1', one)
    const two = await t.watch(t.first(ids[10]), 'w2', [])
    expect(two.channels.map((c) => c.channelId).slice(0, 2)).toEqual([ids[10], ids[11]])
    expect(one.filter((e) => e.reason === 'coverage')).toEqual([
      { groupId, reason: 'coverage', channelIds: two.channels.map((c) => c.channelId), notLive: two.notLive }
    ])
    await t.groups.close()
  })

  it('is never called live when its place was taken between ending and opening', async () => {
    const t = await old()
    const events: GroupWatchEvent[] = []
    await t.watch(ids, 'w1', events)
    t.server.full = true
    await expect(t.watch(t.first(ids[11]), 'w1', events)).rejects.toMatchObject({ code: 'unavailable' })
    expect(events).toEqual([{ groupId, reason: 'ended', error: 'unavailable' }])
    expect(t.server.open.size).toBe(0)
    // The window tries the connection again, as after any loss.
    t.server.full = false
    expect((await t.watch(t.first(ids[11]), 'w1', events)).channels[0].channelId).toBe(ids[11])
    await t.groups.close()
  })

  it('covers every channel once the server was updated, and remembers nothing', async () => {
    const t = await old()
    const events: GroupWatchEvent[] = []
    await t.watch(ids, 'w1', events)
    t.server.updated = true
    t.server.open.clear()
    t.child.receive({ ev: 'groups.changed', groupId, watchId: '1', reason: 'ended', error: 'unavailable' })
    const reply = await t.watch(ids, 'w1', events)
    expect(reply.channels).toHaveLength(12)
    expect(reply).not.toHaveProperty('notLive')
    await t.groups.close()
  })
})

describe('a request that failed', () => {
  const caps = [...pinned, 'groups.watch.resume', 'groups.unwatch']
  /** Answers each request the client got since, by its operation. */
  function clientOf(children: Child[], answers: Record<string, (input: { groupId?: string }) => object>) {
    const seen = new WeakMap<Child, number>()
    return async () => {
      for (let turn = 0; turn < 12; turn++) {
        await Promise.resolve()
        for (const child of children)
          for (let at = seen.get(child) ?? 0; at < child.requests.length; seen.set(child, ++at)) {
            const { id, op, input } = child.requests[at]
            const reply = op === 'hello' ? { result: { version: 2, capabilities: caps } } : answers[op]?.(input as never)
            if (reply) child.receive({ re: id, ...reply })
          }
        await vi.advanceTimersByTimeAsync(0)
      }
    }
  }
  const watchOk = (input: { groupId?: string }) => ({ result: { groupId: input.groupId, revision: '1', channels: [{ channelId, head: '4' }] } })
  function setup(answers: Record<string, (input: { groupId?: string }) => object>, starts: () => boolean = () => true) {
    const children: Child[] = []
    const invalidate = vi.fn()
    const groups = new GroupService('p', 'home', invalidate, () => {
      if (!starts()) throw new Error('no client')
      const child = new Child()
      children.push(child)
      return child
    })
    const run = clientOf(children, answers)
    const info = async () => {
      const asked = groups.call('groups.info', { groupId }).catch((error: { code: string }) => error.code)
      await run()
      return asked
    }
    const lists = () => invalidate.mock.calls.filter(([reason]) => reason === 'list').length
    const asked = (op: string) => children.flatMap((c) => c.requests).filter((r) => r.op === op).length
    return { groups, children, run, info, lists, asked }
  }
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it.each(['busy', 'storage_unavailable', 'unavailable'])('makes the live connection again once after %s, says so when it works, and asks nothing for a day', async (code) => {
    const t = setup({ 'groups.info': () => ({ error: code }), 'groups.watch': watchOk, 'groups.unwatch': () => ({ result: { groupId, unwatched: true } }) })
    const live = t.groups.watch({ groupId, channelIds: [channelId] }, 'w1', vi.fn())
    await t.run()
    await live
    expect(t.lists()).toBe(0)
    expect(await t.info()).toBe(code)
    await t.run()
    expect(t.asked('groups.watch')).toBe(2)
    expect(t.lists()).toBe(1)
    // The windows asked once more, and it fails again: the connection was not the trouble.
    expect(await t.info()).toBe(code)
    await t.run()
    await vi.advanceTimersByTimeAsync(24 * 3_600_000)
    await t.run()
    expect(t.asked('groups.watch')).toBe(2)
    expect(t.lists()).toBe(1)
    expect(t.asked('groups.info')).toBe(2)
    await t.groups.close()
  })

  it.each(['access_denied', 'pass_required'])('says nothing by itself after %s, and once when Plus answered', async (code) => {
    const t = setup({ 'groups.info': () => ({ error: code }), 'groups.watch': watchOk })
    const live = t.groups.watch({ groupId, channelIds: [channelId] }, 'w1', vi.fn())
    await t.run()
    await live
    await t.info()
    await vi.advanceTimersByTimeAsync(24 * 3_600_000)
    await t.run()
    expect(t.lists()).toBe(0)
    expect(t.asked('groups.watch')).toBe(1)
    t.groups.mayWorkNow()
    t.groups.mayWorkNow()
    expect(t.lists()).toBe(1)
    await t.groups.close()
  })

  it('says nothing about a Group that never failed, or that nothing can change', async () => {
    let code = 'unsupported'
    const t = setup({ 'groups.info': () => ({ error: code }), 'groups.watch': watchOk })
    await t.info()
    t.groups.mayWorkNow()
    expect(t.lists()).toBe(0)
    code = 'unavailable'
    await t.info()
    t.groups.mayWorkNow('e'.repeat(32))
    expect(t.lists()).toBe(0)
    // The first live connection to it since.
    const live = t.groups.watch({ groupId, channelIds: [channelId] }, 'w1', vi.fn())
    await t.run()
    await live
    expect(t.lists()).toBe(1)
    await t.groups.close()
  })

  it('starts the client again after growing waits, and says once that it runs', async () => {
    let runs = false
    let tries = 0
    const t = setup({}, () => (tries++, runs))
    expect(await t.info()).toBe('unavailable')
    const at: number[] = []
    for (let second = 1; second <= 200; second++) {
      const before = tries
      await vi.advanceTimersByTimeAsync(1000)
      if (tries > before) at.push(second)
    }
    expect(at).toEqual([2, 6, 14, 30, 62, 122, 182])
    expect(t.lists()).toBe(0)
    runs = true
    for (let second = 0; second < 60; second++) {
      await vi.advanceTimersByTimeAsync(1000)
      await t.run()
    }
    expect(t.lists()).toBe(1)
    const last = tries
    await vi.advanceTimersByTimeAsync(24 * 3_600_000)
    expect(tries).toBe(last)
    await t.groups.close()
  })

  it('says that the client runs to a window that could not be told what it offers', async () => {
    let runs = false
    const t = setup({}, () => runs)
    await expect(t.groups.capabilities()).rejects.toMatchObject({ code: 'unavailable' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.lists()).toBe(0)
    runs = true
    await vi.advanceTimersByTimeAsync(1000)
    await t.run()
    expect(t.lists()).toBe(1)
    await t.groups.close()
  })

  it('lets a request still waiting its turn go when its window closes, and keeps the client and the one in flight', async () => {
    const t = setup({})
    const first = t.groups.call('groups.info', { groupId }).catch((e: { code?: string }) => e.code)
    const closing = new AbortController()
    const queued = t.groups.call('groups.info', { groupId: other }, closing.signal).catch((e: { code?: string }) => e.code)
    const third = t.groups.call('groups.info', { groupId }).catch((e: { code?: string }) => e.code)
    await t.run()
    const written = t.children[0].requests.at(-1)!
    closing.abort()
    expect(await queued).toBe('unavailable')
    expect(t.children[0].kill).not.toHaveBeenCalled()
    t.children[0].receive({ re: written.id, error: 'not_found' })
    expect(await first).toBe('not_found')
    await vi.advanceTimersByTimeAsync(0)
    // The one that left was never written: the next one is.
    const next = t.children[0].requests.at(-1)!
    expect((next.input as { groupId: string }).groupId).toBe(groupId)
    t.children[0].receive({ re: next.id, error: 'not_found' })
    expect(await third).toBe('not_found')
    expect(t.children[0].requests.filter((r) => r.op === 'groups.info')).toHaveLength(2)
    await t.groups.close()
  })

  it('writes none of the waiting requests of a window that closes just as the one before is answered', async () => {
    const t = setup({})
    const first = t.groups.call('groups.info', { groupId }).catch((e: { code?: string }) => e.code)
    const closing = new AbortController()
    const b = t.groups.call('groups.info', { groupId: other }, closing.signal).catch((e: { code?: string }) => e.code)
    const c = t.groups.call('groups.info', { groupId: other }, closing.signal).catch((e: { code?: string }) => e.code)
    const after = t.groups.call('groups.info', { groupId }).catch((e: { code?: string }) => e.code)
    await t.run()
    // The answer to the first and the window closing come together, before the queue moves on.
    t.children[0].receive({ re: t.children[0].requests.at(-1)!.id, error: 'not_found' })
    closing.abort()
    expect(await first).toBe('not_found')
    expect(await b).toBe('unavailable')
    expect(await c).toBe('unavailable')
    await vi.advanceTimersByTimeAsync(0)
    expect(t.children[0].kill).not.toHaveBeenCalled()
    const infos = t.children[0].requests.filter((r) => r.op === 'groups.info')
    expect(infos.map((r) => (r.input as { groupId: string }).groupId)).toEqual([groupId, groupId])
    t.children[0].receive({ re: infos[1].id, error: 'not_found' })
    expect(await after).toBe('not_found')
    await t.groups.close()
  })

  it('still ends the client when a request it already has is taken back', async () => {
    const t = setup({})
    const closing = new AbortController()
    const written = t.groups.call('groups.info', { groupId }, closing.signal).catch((e: { code?: string }) => e.code)
    await t.run()
    closing.abort()
    expect(await written).toBe('unavailable')
    expect(t.children[0].kill).toHaveBeenCalled()
    await t.groups.close()
  })

  it('takes a burst far above the old limit of 8, answers every request in order, and refuses none', async () => {
    const t = setup({})
    const settled: number[] = []
    const burst = Array.from({ length: 100 }, (_, i) =>
      t.groups.call('groups.info', { groupId }).catch((e: { code?: string }) => {
        settled.push(i)
        return e.code
      })
    )
    await t.run()
    for (let i = 0; i < 100; i++) {
      const last = t.children[0].requests.at(-1)!
      expect(last.op).toBe('groups.info')
      t.children[0].receive({ re: last.id, error: 'not_found' })
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(await Promise.all(burst)).toEqual(Array(100).fill('not_found'))
    expect(settled).toEqual(Array.from({ length: 100 }, (_, i) => i))
    // One client the whole time, and no window was told to read again.
    expect(t.children).toHaveLength(1)
    expect(t.lists()).toBe(0)
    await t.groups.close()
  })
})


// mousse-spaces#152: a client that offers `groups.limits` says on each watch, and when it changes, what the Group's
// server takes. Desktop takes exactly that shape, and nothing else is let through for it.
describe('what a Group server takes, as the client reports it', () => {
  const offers = [...pinned, 'groups.limits']
  async function watchWith(child: Child, groups: GroupService, ack: object) {
    const events: GroupWatchEvent[] = []
    const reply = groups.watch({ groupId, channelIds: [channelId] }, 'w1', (e) => events.push(e)).then(
      (r) => r,
      (e: { code?: string }) => e.code
    )
    await tick()
    child.receive({ re: child.requests.at(-1)!.id, result: { groupId, channels: [{ channelId, head: '4' }], ...ack } })
    return { reply: await reply, events }
  }

  it.each([
    ['both taken', { limits: { unbounded: true, longBody: true } }],
    ['neither taken', { limits: { unbounded: false, longBody: false } }],
    ['nothing said, as an older client', {}]
  ])('takes a watch reply with %s, and the client goes on', async (_name, ack) => {
    const { child, groups } = await started(offers)
    const { reply } = await watchWith(child, groups, ack)
    expect(reply).toMatchObject({ groupId, channels: [{ channelId, head: '4' }] })
    expect(child.kill).not.toHaveBeenCalled()
    await groups.close()
  })

  it.each([
    ['a word that is not a flag', { limits: { unbounded: 'yes', longBody: false } }],
    ['a flag missing', { limits: { unbounded: true } }],
    ['a flag it does not know', { limits: { unbounded: true, longBody: true, files: true } }],
    ['no object', { limits: true }]
  ])('refuses a watch reply whose limits have %s, as any malformed reply', async (_name, ack) => {
    const { child, groups } = await started(offers)
    const { reply } = await watchWith(child, groups, ack)
    expect(reply).toBe('unavailable')
    expect(child.kill).toHaveBeenCalled()
    await groups.close()
  })

  it('takes the word that what the server takes changed, tells the window, and refuses it malformed', async () => {
    const { child, groups } = await started(offers)
    const { events } = await watchWith(child, groups, { limits: { unbounded: false, longBody: false } })
    child.receive({ ev: 'groups.changed', groupId, reason: 'capabilities', limits: { unbounded: true, longBody: false } })
    child.receive({ ev: 'groups.changed', groupId, channelId, reason: 'message', head: '5' })
    expect(events).toEqual([
      { groupId, reason: 'limits', limits: { unbounded: true, longBody: false } },
      { groupId, channelId, reason: 'message', head: '5' }
    ])
    expect(child.kill).not.toHaveBeenCalled()
    child.receive({ ev: 'groups.changed', groupId, reason: 'capabilities', limits: { unbounded: true } })
    expect(child.kill).toHaveBeenCalled()
    await groups.close()
  })

  it('works on with a client that offers it no longer after it starts again', async () => {
    let caps = offers
    const children: Child[] = []
    const groups = new GroupService('p', 'home', vi.fn(), () => {
      const child = new Child()
      children.push(child)
      return child
    })
    const hello = async () => {
      await tick()
      children.at(-1)!.receive({ re: 1, result: { version: 2, capabilities: caps } })
      await tick()
    }
    const first = groups.capabilities()
    await hello()
    await first
    expect((await watchWith(children[0], groups, { limits: { unbounded: true, longBody: true } })).reply).toMatchObject({ groupId })
    children[0].emit('close')
    await tick()
    caps = pinned
    const second = groups.capabilities()
    await hello()
    await second
    expect(children).toHaveLength(2)
    expect((await watchWith(children[1], groups, {})).reply).toMatchObject({ groupId })
    expect(children[1].kill).not.toHaveBeenCalled()
    await groups.close()
  })
})

// mousse-spaces#152 (docs/groups-wire-caps.md): `groups.limits` from the client and `limits` on a Group's watch.
describe('messages past the old limits, only past those the client and the Group take', () => {
  const offers = [...pinned, 'groups.limits']
  const both = { limits: { unbounded: true, longBody: true } }
  const long = 'x'.repeat(20_000)
  const many = Array.from({ length: 40 }, (_, i) => 'f'.repeat(24) + i.toString(16).padStart(8, '0'))
  const sendTo = (id: string, over: Partial<GroupSend> = {}): GroupSend =>
    ({ groupId: id, channelId, clientMessageId: 'e'.repeat(32), text: long, mentions: [], ...over })
  async function watchedWith(child: Child, groups: GroupService, id: string, ack: object, events: GroupWatchEvent[] = []) {
    const reply = groups.watch({ groupId: id, channelIds: [channelId] }, 'w1', (e) => events.push(e))
    await tick()
    child.receive({ re: child.requests.at(-1)!.id, result: { groupId: id, channels: [{ channelId, head: '4' }], ...ack } })
    return reply
  }
  const written = (child: Child) => child.requests.filter((r) => r.op === 'groups.send').length
  const refused = (groups: GroupService, send: GroupSend) => expect(groups.call('groups.send', send)).rejects.toMatchObject({ code: 'invalid_params' })

  it('asks for limits on each watch only from a client that offers them', async () => {
    for (const [caps, asks] of [[offers, true], [pinned, false]] as const) {
      const { child, groups } = await started([...caps])
      await watchedWith(child, groups, groupId, {})
      expect((child.requests.find((r) => r.op === 'groups.watch')?.input as { limits?: boolean }).limits).toBe(asks ? true : undefined)
      await groups.close()
    }
  })

  it('tells the window what its Group takes, and sends past 32 mentions only when the stage is on', async () => {
    const { child: offChild, groups: off } = await started(offers, false)
    expect(await watchedWith(offChild, off, groupId, both)).toMatchObject(both)
    await refused(off, sendTo(groupId))
    await refused(off, sendTo(groupId, { text: 'Hi', mentions: many }))
    void off.call('groups.send', sendTo(groupId, { text: 'Hi', mentions: many.slice(0, 32) })).catch(() => undefined)
    await tick()
    expect(written(offChild)).toBe(1)
    await off.close()

    const { child, groups } = await started(offers)
    expect(await watchedWith(child, groups, groupId, both)).toMatchObject(both)
    await refused(groups, sendTo(groupId))
    void groups.call('groups.send', sendTo(groupId, { text: 'Hi', mentions: many })).catch(() => undefined)
    await tick()
    expect(written(child)).toBe(1)
    await groups.close()
  })

  it('follows the client word that what the server takes changed, and tells the windows', async () => {
    const { child, groups } = await started(offers)
    const events: GroupWatchEvent[] = []
    await watchedWith(child, groups, groupId, {}, events)
    child.receive({ ev: 'groups.changed', groupId, reason: 'capabilities', limits: { unbounded: true, longBody: true } })
    expect(events).toContainEqual({ groupId, reason: 'limits', limits: { unbounded: true, longBody: true } })
    child.receive({ ev: 'groups.changed', groupId, reason: 'capabilities', limits: { unbounded: false, longBody: false } })
    expect(events.at(-1)).toEqual({ groupId, reason: 'limits' })
    await refused(groups, sendTo(groupId))
    expect(child.kill).not.toHaveBeenCalled()
    await groups.close()
  })

  it.each([
    ['the client does not offer it', pinned, both],
    ['the Group\'s server says nothing', offers, {}],
    ['the Group\'s server takes neither', offers, { limits: { unbounded: false, longBody: false } }]
  ])('keeps them when %s', async (_name, caps, ack) => {
    const { child, groups } = await started(caps)
    const reply = await watchedWith(child, groups, groupId, ack)
    expect(reply.limits?.unbounded ?? false).toBe(false)
    await refused(groups, sendTo(groupId))
    await refused(groups, sendTo(groupId, { text: 'Hi', mentions: many }))
    expect(written(child)).toBe(0)
    await groups.close()
  })

  it('keeps them for another Group, and for one with no live watch', async () => {
    const { child, groups } = await started(offers)
    await watchedWith(child, groups, groupId, both)
    await refused(groups, sendTo(other))
    expect(written(child)).toBe(0)
    await groups.close()
  })

  it('keeps them again once the client starts over, until a new watch says otherwise', async () => {
    const { child, groups } = await started(offers)
    await watchedWith(child, groups, groupId, both)
    child.emit('close')
    await tick()
    await refused(groups, sendTo(groupId))
    expect(written(child)).toBe(0)
    await groups.close()
  })

  it('tells the windows and keeps them when the server goes back to an older version', async () => {
    const { child, groups } = await started(offers)
    groups.setPassBroker(async () => {})
    const events: GroupWatchEvent[] = []
    await watchedWith(child, groups, groupId, both, events)
    child.receive({ ev: 'groups.changed', groupId, reason: 'ended', error: 'pass_expired' })
    await tick()
    await tick()
    const reopen = child.requests.at(-1)!
    expect(reopen.op).toBe('groups.watch')
    child.receive({ re: reopen.id, result: { groupId, channels: [{ channelId, head: '4' }] } })
    await tick()
    expect(events).toContainEqual({ groupId, reason: 'limits' })
    await refused(groups, sendTo(groupId))
    expect(written(child)).toBe(0)
    await groups.close()
  })
})

// Mirrors mousse-spaces crates/mousse-spaces-client/tests/stdio.rs (forty_mentions_send_once_and_every_reader_gets_one_merged_list)
// and crates/mousse-spaces/tests/standalone_roundtrip/unbounded.rs at the desktop layer.
describe('40-mention sends with extra mentions enabled', () => {
  const offers = [...pinned, 'groups.limits', 'groups.watch.mentions']
  const unbounded = { limits: { unbounded: true, longBody: false } }
  const many = Array.from({ length: 40 }, (_, i) => 'f'.repeat(24) + i.toString(16).padStart(8, '0'))
  const sendForty = (id: string, over: Partial<GroupSend> = {}): GroupSend =>
    ({ groupId: id, channelId, clientMessageId: 'e'.repeat(32), text: 'All hands', mentions: many, ...over })
  const sends = (child: Child) => child.requests.filter((r) => r.op === 'groups.send')
  const refused = (groups: GroupService, send: GroupSend) =>
    expect(groups.call('groups.send', send)).rejects.toMatchObject({ code: 'invalid_params' })
  async function watchedWith(child: Child, groups: GroupService, id: string, ack: object, events: GroupWatchEvent[] = []) {
    const reply = groups.watch({ groupId: id, channelIds: [channelId] }, 'w1', (e) => events.push(e))
    await tick()
    child.receive({ re: child.requests.at(-1)!.id, result: { groupId: id, channels: [{ channelId, head: '4' }], ...ack } })
    return reply
  }

  // mousse-spaces 9fff7fde can say `longBody: true`: it alone lets nothing past the old limits, and a message of only files
  // still goes whatever its Group says.
  it.each([
    ['takes long messages only', { limits: { unbounded: false, longBody: true } }],
    ['takes both', { limits: { unbounded: true, longBody: true } }],
    ['says nothing', {}]
  ])('when the Group %s, sends no text over 16K, more than 32 mentions only where it takes them, and a message of only files', async (name, ack) => {
    const { child, groups } = await started(offers, true)
    await watchedWith(child, groups, groupId, ack)
    await refused(groups, sendForty(groupId, { text: 'x'.repeat(20_000), mentions: [] }))
    if (name !== 'takes both') await refused(groups, sendForty(groupId))
    expect(sends(child)).toHaveLength(0)
    // As MMS sends a kept message: its files are upload IDs (`GroupSendRequest`).
    const filesOnly = { ...sendForty(groupId, { text: '', mentions: [] }), files: ['a'.repeat(32)] }
    void groups.call('groups.send', filesOnly as never).catch(() => undefined)
    await tick()
    expect(sends(child)).toHaveLength(1)
    expect(sends(child)[0]!.input).toMatchObject({ text: '', mentions: [], files: ['a'.repeat(32)] })
    await groups.close()
  })

  it('writes all 40 mentions once in order without duplicates, and reads all 40 back over live and history', async () => {
    const { child, groups } = await started(offers, true)
    const events: GroupWatchEvent[] = []
    await watchedWith(child, groups, groupId, unbounded, events)

    // Duplicate IDs are refused before anything is written.
    await refused(groups, sendForty(groupId, { mentions: [...many.slice(0, 39), many[0]!] }))
    expect(sends(child)).toHaveLength(0)

    const payload = sendForty(groupId)
    const pending = groups.call('groups.send', payload)
    await tick()
    const written = sends(child)
    expect(written).toHaveLength(1)
    const sent = written[0]!.input as GroupSend
    expect(sent.clientMessageId).toBe(payload.clientMessageId)
    expect(sent.mentions).toEqual(many)
    expect(new Set(sent.mentions).size).toBe(40)
    child.receive({ re: written[0]!.id, result: { groupId, channelId, clientMessageId: payload.clientMessageId, messageId: 'd'.repeat(32), sequence: '1' } })
    await expect(pending).resolves.toMatchObject({ clientMessageId: payload.clientMessageId, messageId: 'd'.repeat(32), sequence: '1' })

    // Live and history carry all 40 mentions intact.
    child.receive({ ev: 'groups.changed', groupId, channelId, reason: 'message', head: '1', messageId: 'd'.repeat(32), mentions: many })
    expect(events).toContainEqual({ groupId, channelId, reason: 'message', head: '1', messageId: 'd'.repeat(32), mentions: many })
    const opened = groups.call('groups.open', { groupId, channelId, includeMeta: true })
    await tick()
    child.receive({
      re: child.requests.at(-1)!.id,
      result: { groupId, channelId, head: '1', messages: [{ messageId: 'd'.repeat(32), memberId: 'b'.repeat(32), text: 'All hands', sequence: '1', mentions: many }] }
    })
    await expect(opened).resolves.toMatchObject({ messages: [{ mentions: many }] })
    await groups.close()
  })

  it('retries a failed reply with the same clientMessageId and all 40 mentions', async () => {
    const { child, groups } = await started(offers, true)
    await watchedWith(child, groups, groupId, unbounded)

    const payload = sendForty(groupId)
    const first = groups.call('groups.send', payload)
    await tick()
    const firstReq = sends(child)[0]!
    child.receive({ re: firstReq.id, error: 'unavailable' })
    await expect(first).rejects.toMatchObject({ code: 'unavailable' })

    const retry = groups.call('groups.send', payload)
    await tick()
    const both = sends(child)
    expect(both).toHaveLength(2)
    expect(both[0]!.input).toEqual(payload)
    expect(both[1]!.input).toEqual(payload)
    child.receive({ re: both[1]!.id, result: { groupId, channelId, clientMessageId: payload.clientMessageId, messageId: 'd'.repeat(32), sequence: '1' } })
    await expect(retry).resolves.toMatchObject({ clientMessageId: payload.clientMessageId, messageId: 'd'.repeat(32), sequence: '1' })
    await groups.close()
  })

  it('refuses a queued 40-mention send before writing when capabilities downgrade to unbounded: false', async () => {
    const { child, groups } = await started(offers, true)
    await watchedWith(child, groups, groupId, unbounded)

    const blocker = groups.call('groups.list', {})
    await tick()
    const blockerReq = child.requests.at(-1)!
    expect(blockerReq.op).toBe('groups.list')

    const waiting = groups.call('groups.send', sendForty(groupId))
    const check = expect(waiting).rejects.toMatchObject({ code: 'invalid_params' })
    await tick()
    expect(sends(child)).toHaveLength(0)

    child.receive({ ev: 'groups.changed', groupId, reason: 'capabilities', limits: { unbounded: false, longBody: false } })
    child.receive({ re: blockerReq.id, result: { groups: [] } })
    await blocker
    await check
    expect(sends(child)).toHaveLength(0)
    expect(child.kill).not.toHaveBeenCalled()
    await groups.close()
  })

  it('refuses a queued 40-mention send before writing when the watch ends', async () => {
    const { child, groups } = await started(offers, true)
    await watchedWith(child, groups, groupId, unbounded)

    const blocker = groups.call('groups.list', {})
    await tick()
    const blockerReq = child.requests.at(-1)!
    expect(blockerReq.op).toBe('groups.list')

    const waiting = groups.call('groups.send', sendForty(groupId))
    const check = expect(waiting).rejects.toMatchObject({ code: 'invalid_params' })
    await tick()
    child.receive({ ev: 'groups.changed', groupId, reason: 'ended', error: 'access_denied' })
    child.receive({ re: blockerReq.id, result: { groups: [] } })
    await blocker
    await check
    expect(sends(child)).toHaveLength(0)
    await groups.close()
  })

  it('refuses a 40-mention send while a pass_expired watch is renewing, and sends it after a new watch says unbounded: true', async () => {
    const { child, groups } = await started(offers, true)
    groups.setPassBroker(async () => {})
    await watchedWith(child, groups, groupId, unbounded)

    child.receive({ ev: 'groups.changed', groupId, reason: 'ended', error: 'pass_expired' })
    await tick()
    await tick()
    const reopen = child.requests.at(-1)!
    expect(reopen.op).toBe('groups.watch')
    expect(groups.limitsFor(groupId)).toBeUndefined()
    await refused(groups, sendForty(groupId))
    expect(sends(child)).toHaveLength(0)

    child.receive({ re: reopen.id, result: { groupId, channels: [{ channelId, head: '4' }], ...unbounded } })
    await tick()
    const payload = sendForty(groupId)
    const sending = groups.call('groups.send', payload)
    await tick()
    expect(sends(child)).toHaveLength(1)
    expect(sends(child)[0]!.input).toEqual(payload)
    child.receive({ re: sends(child)[0]!.id, result: { groupId, channelId, clientMessageId: payload.clientMessageId, messageId: 'd'.repeat(32), sequence: '1' } })
    await expect(sending).resolves.toMatchObject({ clientMessageId: payload.clientMessageId, sequence: '1' })
    await groups.close()
  })

  it('refuses a 40-mention send after a client restart until a new watch says unbounded: true again', async () => {
    const children: Child[] = []
    const groups = new GroupService('p', 'home', vi.fn(), () => {
      const child = new Child()
      children.push(child)
      return child
    }, undefined, undefined, true)
    const hello = async () => {
      await tick()
      children.at(-1)!.receive({ re: 1, result: { version: 2, capabilities: offers } })
      await tick()
    }
    const first = groups.capabilities()
    await hello()
    await first
    await watchedWith(children[0]!, groups, groupId, unbounded)

    children[0]!.emit('close')
    await tick()
    await refused(groups, sendForty(groupId))
    expect(children).toHaveLength(1)
    expect(sends(children[0]!)).toHaveLength(0)

    const second = groups.capabilities()
    await hello()
    await second
    await watchedWith(children[1]!, groups, groupId, unbounded)
    const payload = sendForty(groupId)
    const sending = groups.call('groups.send', payload)
    await tick()
    expect(sends(children[1]!)).toHaveLength(1)
    expect(sends(children[1]!)[0]!.input).toEqual(payload)
    children[1]!.receive({ re: sends(children[1]!)[0]!.id, result: { groupId, channelId, clientMessageId: payload.clientMessageId, messageId: 'd'.repeat(32), sequence: '1' } })
    await expect(sending).resolves.toMatchObject({ clientMessageId: payload.clientMessageId, sequence: '1' })
    await groups.close()
  })

  it('still refuses more than 32 mentions for another Group and for a private conversation', async () => {
    const { child, groups } = await started(offers, true)
    await watchedWith(child, groups, groupId, unbounded)
    await refused(groups, sendForty(other))
    expect(sends(child)).toHaveLength(0)

    const privateBase = { groupId, conversationId: channelId, clientMessageId: 'e'.repeat(32), text: 'Hi', audienceVersion: 1 }
    expect(validPermissionInput('groups.private.send', { ...privateBase, mentions: many.slice(0, 32) })).toBe(true)
    expect(validPermissionInput('groups.private.send', { ...privateBase, mentions: many.slice(0, 33) })).toBe(false)
    expect(validPermissionInput('groups.private.send', { ...privateBase, mentions: many })).toBe(false)
    await groups.close()
  })
})

describe('owner device abilities and uncapped watch gates (mousse-spaces#243, #251)', () => {
  const fullAbilities = [...GROUP_DEVICE_ABILITIES]
  const bothUncapped = { uncapped: { approvals: true, botText: true } }

  async function startedWithAbilities(abilities: readonly string[] = fullAbilities, supportsUncapped = true) {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child, undefined, undefined, true, supportsUncapped)
    const caps = groups.capabilities()
    child.receive({ re: 1, result: { version: 2, capabilities: pinned, ...(supportsUncapped ? { abilities } : {}) } })
    return { child, groups, caps: await caps }
  }

  async function watchedWithUncapped(child: Child, groups: GroupService, ack: object, events: GroupWatchEvent[] = []) {
    const reply = groups.watch({ groupId, channelIds: [channelId] }, 'w1', (e) => events.push(e))
    await tick()
    const req = child.requests.at(-1)!
    child.receive({ re: req.id, result: { groupId, channels: [{ channelId, head: '4' }], ...ack } })
    return { req, reply: await reply }
  }

  it('sends hello.abilities and watch.uncapped only to a supporting client', async () => {
    const old = await startedWithAbilities(fullAbilities, false)
    expect(old.child.requests[0]!.input).toEqual({ version: 2 })
    expect(Object.hasOwn(old.child.requests[0]!.input as object, 'abilities')).toBe(false)
    const { req: oldWatch } = await watchedWithUncapped(old.child, old.groups, {})
    expect(Object.hasOwn(oldWatch.input as object, 'uncapped')).toBe(false)
    expect(old.groups.uncappedFor(groupId)).toBeUndefined()
    await old.groups.close()

    const modern = await startedWithAbilities()
    expect(modern.child.requests[0]!.input).toEqual({ version: 2, abilities: fullAbilities })
    const { req: newWatch, reply } = await watchedWithUncapped(modern.child, modern.groups, bothUncapped)
    expect((newWatch.input as { uncapped?: boolean }).uncapped).toBe(true)
    expect(reply.uncapped).toEqual({ approvals: true, botText: true })
    expect(modern.groups.uncappedFor(groupId)).toEqual({ approvals: true, botText: true })
    await modern.groups.close()
  })

  it.each([
    ['missing abilities when declared', true, { version: 2, capabilities: pinned }],
    ['unknown ability name', true, { version: 2, capabilities: pinned, abilities: ['approvals-uncapped', 'later-v9'] }],
    ['unsorted abilities', true, { version: 2, capabilities: pinned, abilities: ['bot-text-uncapped', 'approvals-uncapped'] }],
    ['duplicate ability', true, { version: 2, capabilities: pinned, abilities: ['approvals-uncapped', 'approvals-uncapped'] }],
    ['extra hello key', true, { version: 2, capabilities: pinned, abilities: fullAbilities, extra: true }],
    ['abilities returned when not declared', false, { version: 2, capabilities: pinned, abilities: fullAbilities }]
  ])('refuses malformed hello reply: %s', async (_name, supportsUncapped, result) => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child, undefined, undefined, true, supportsUncapped)
    const caps = groups.capabilities()
    child.receive({ re: 1, result })
    await expect(caps).rejects.toMatchObject({ code: 'unavailable' })
    expect(child.kill).toHaveBeenCalled()
    await groups.close()
  })

  it.each([
    ['string instead of boolean', { uncapped: { approvals: 'yes', botText: false } }],
    ['missing botText flag', { uncapped: { approvals: true } }],
    ['unknown flag', { uncapped: { approvals: true, botText: true, receipts: true } }],
    ['boolean instead of object', { uncapped: true }]
  ])('refuses a watch reply whose uncapped has %s and stops the client', async (_name, ack) => {
    const { child, groups } = await startedWithAbilities()
    const reply = groups.watch({ groupId, channelIds: [channelId] }, 'w1', vi.fn())
    await tick()
    child.receive({ re: child.requests.at(-1)!.id, result: { groupId, channels: [{ channelId, head: '4' }], ...ack } })
    await expect(reply).rejects.toMatchObject({ code: 'unavailable' })
    expect(child.kill).toHaveBeenCalled()
    await groups.close()
  })

  it('tracks uncapped changes, downgrades to undefined, and rejects malformed uncapped events', async () => {
    const { child, groups } = await startedWithAbilities()
    const events: GroupWatchEvent[] = []
    await watchedWithUncapped(child, groups, { uncapped: { approvals: false, botText: false } }, events)
    expect(groups.uncappedFor(groupId)).toBeUndefined()

    child.receive({ ev: 'groups.changed', groupId, reason: 'uncapped', uncapped: { approvals: true, botText: false } })
    expect(groups.uncappedFor(groupId)).toEqual({ approvals: true, botText: false })
    expect(events.at(-1)).toEqual({ groupId, reason: 'uncapped', uncapped: { approvals: true, botText: false } })

    child.receive({ ev: 'groups.changed', groupId, reason: 'uncapped', uncapped: { approvals: false, botText: false } })
    expect(groups.uncappedFor(groupId)).toBeUndefined()
    expect(events.at(-1)).toEqual({ groupId, reason: 'uncapped' })
    expect(child.kill).not.toHaveBeenCalled()

    child.receive({ ev: 'groups.changed', groupId, reason: 'uncapped', uncapped: { approvals: true } })
    expect(child.kill).toHaveBeenCalled()
    await groups.close()
  })

  it('keeps what was heard when a new watch says uncapped later, and tells the windows only a change', async () => {
    const { child, groups } = await startedWithAbilities()
    groups.setPassBroker(async () => {})
    const events: GroupWatchEvent[] = []
    const said = (approvals: boolean, watchId: string) =>
      child.receive({ ev: 'groups.changed', groupId, watchId, reason: 'uncapped', uncapped: { approvals, botText: approvals } })
    const { reply } = await watchedWithUncapped(child, groups, { watchId: '1' }, events)
    expect(reply.uncapped).toBeUndefined()
    expect(groups.uncappedFor(groupId)).toBeUndefined()
    said(true, '1')
    expect(groups.uncappedFor(groupId)).toEqual(bothUncapped.uncapped)
    expect(events).toEqual([{ groupId, reason: 'uncapped', ...bothUncapped }])

    child.receive({ ev: 'groups.changed', groupId, watchId: '1', reason: 'ended', error: 'pass_expired' })
    await tick()
    await tick()
    child.receive({ re: child.requests.at(-1)!.id, result: { groupId, channels: [{ channelId, head: '4' }], watchId: '2' } })
    await tick()
    expect(groups.uncappedFor(groupId)).toEqual(bothUncapped.uncapped)
    said(true, '2')
    expect(events).toHaveLength(1)
    said(false, '2')
    expect(groups.uncappedFor(groupId)).toBeUndefined()
    expect(events.slice(1)).toEqual([{ groupId, reason: 'uncapped' }])
    await groups.close()
  })

  it('treats uncapped as unknown while a watch renews and after a client restart', async () => {
    const children: Child[] = []
    const groups = new GroupService('p', 'home', vi.fn(), () => {
      const child = new Child()
      children.push(child)
      return child
    }, undefined, undefined, true, true)
    groups.setPassBroker(async () => {})
    const hello = async () => {
      await tick()
      children.at(-1)!.receive({ re: 1, result: { version: 2, capabilities: pinned, abilities: fullAbilities } })
      await tick()
    }
    const first = groups.capabilities()
    await hello()
    await first
    await watchedWithUncapped(children[0]!, groups, bothUncapped)
    expect(groups.uncappedFor(groupId)).toEqual({ approvals: true, botText: true })

    children[0]!.receive({ ev: 'groups.changed', groupId, reason: 'ended', error: 'pass_expired' })
    await tick()
    await tick()
    const reopen = children[0]!.requests.at(-1)!
    expect(reopen.op).toBe('groups.watch')
    expect(groups.uncappedFor(groupId)).toBeUndefined()

    children[0]!.receive({ re: reopen.id, result: { groupId, channels: [{ channelId, head: '4' }], ...bothUncapped } })
    await tick()
    expect(groups.uncappedFor(groupId)).toEqual({ approvals: true, botText: true })

    children[0]!.emit('close')
    await tick()
    expect(groups.uncappedFor(groupId)).toBeUndefined()
    await groups.close()
  })
})
