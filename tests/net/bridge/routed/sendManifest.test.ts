/**
 * A message's large values travel with it (`routed.send.open`): one send id for every attempt of the same request, a
 * manifest of the values in order, room held for all of them before any byte, offsets kept across a restart, the
 * message accepted only once every value is in, and a retry of it answered with the first receipt.
 *
 * Inputs the rules are held to (the rows below):
 * - send state: receiving, complete, accepted × events: items complete, items not complete, accepted
 * - opening: new, again while receiving, again once complete, again once accepted, same id with other content, over a limit
 * - bytes: from what is held, from another offset, a newer write while an older one is open, damaged, another computer's
 * - the call: before every value is in, naming only some values, for another method, once complete, again with the same request id
 * - a restart of the owner mid-send; an accepted send kept as long as the ledger keeps its result, then swept
 * - a message's files to a bot: the rows of its own block below
 */
import { createHash } from 'node:crypto'
import { closeSync, openSync, readFileSync, statSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { validateSendOpen } from '../../../../src/mms/bridge/routed/OwnerRoutes'
import {
  RoutedStaging,
  sendItemId,
  sendTransition,
  type ReceivedSendEvent,
  type ReceivedSendState
} from '../../../../src/mms/bridge/routed/staging'
import { ROUTED_STAGE_ITEM_BYTES, ROUTED_STAGE_PART_BYTES, routedNetMethod, routedVersions } from '../../../../src/shared/bridge/routed'
import { NetError, newId, type NodeId } from '../../../../src/shared/net'
import { cleanup } from '../hub/fixture'
import { routedOwner, testClock } from './routedFixture'
import { cleanupAll, linked } from './routerFixture'
import { remoteBotMethods } from '../../../../src/mms/bridge/remote/RemoteBots'
import type { RpcContext } from '../../../../src/mms/net/contracts'
import { createBot } from '../../../bots/botFixture'
import { pngData } from '../../../support/imageData'
import { MAX_BOT_CHAT_ATTACHMENT_BYTES } from '../../../../src/shared/bots/personal/methods'

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

const P = ROUTED_STAGE_PART_BYTES
const digest = (bytes: Buffer) => `blb_${createHash('sha256').update(bytes).digest('hex')}` as never
const sendId = () => `snd_${createHash('sha256').update(newId('rpc')).digest('hex').slice(0, 32)}`
const json = (value: unknown) => Buffer.from(JSON.stringify(value))
type Opened = { send: string; state: string; items: Array<{ stage: string; received: number }> }
const opened = (reply: unknown): Opened => {
  const r = reply as { ok: boolean; result?: Opened; error?: { code: string } }
  if (!r.ok) throw new Error(`send.open refused: ${r.error?.code}`)
  return r.result!
}
/** `routed.send.open` over the wire, as a caller makes it: a change, so with a fresh request id each time. */
const openOver = (f: Awaited<ReturnType<typeof routedOwner>>['f'], manifest: unknown) =>
  f.caller().rpc(routedNetMethod('send.open'), manifest, { id: newId('rpc'), idem: `open-${newId('rpc')}`, deadlineMs: 20_000 })
/** Writes `bytes` from `offset` to the end, as the bulk lane would, in chunks of `chunk`; answers each `held` said. */
async function writeAll(staging: RoutedStaging, caller: NodeId, stage: string, bytes: Buffer, offset = 0, chunk = 16 * 1024): Promise<number[]> {
  const held: number[] = []
  const write = staging.beginWrite(caller, stage, offset, bytes.length - offset, undefined, { held: (received) => held.push(received) })
  for (let at = offset; at < bytes.length; at += chunk) write.write(bytes.subarray(at, Math.min(bytes.length, at + chunk)))
  await write.commit()
  return held
}

describe('the state of a send on the computer taking it', () => {
  const states: ReceivedSendState[] = [{ kind: 'receiving' }, { kind: 'complete' }, { kind: 'accepted' }]
  const events: ReceivedSendEvent[] = [{ kind: 'items', complete: true }, { kind: 'items', complete: false }, { kind: 'accepted' }]
  // Every state against every event: what it moves to, or that it cannot happen.
  const table: Record<string, Record<string, string>> = {
    receiving: { 'items:true': 'complete', 'items:false': 'receiving', accepted: 'throws' },
    complete: { 'items:true': 'complete', 'items:false': 'receiving', accepted: 'accepted' },
    accepted: { 'items:true': 'accepted', 'items:false': 'accepted', accepted: 'accepted' }
  }
  for (const state of states)
    for (const event of events) {
      const key = event.kind === 'items' ? `items:${event.complete}` : 'accepted'
      const want = table[state.kind]![key]!
      it(`${state.kind} on ${key} → ${want}`, () => {
        if (want === 'throws') expect(() => sendTransition(state, event)).toThrow(RangeError)
        else expect(sendTransition(state, event).kind).toBe(want)
      })
    }
})

describe('routed.send.open', () => {
  it('is advertised, and takes only a send id, a staging method and one to four values (and a message\'s ten files)', () => {
    expect(routedVersions()['send.open']).toBe(1)
    const item = { size: 10, blob: digest(Buffer.from('x')) }
    expect(validateSendOpen({ send: sendId(), method: 'orchestrator.send', items: [item] }).items).toEqual([item])
    for (const bad of [
      { send: 'snd_short', method: 'orchestrator.send', items: [item] },
      { send: sendId(), method: 'threads.rename', items: [item] },
      { send: sendId(), method: 'orchestrator.send', items: [] },
      { send: sendId(), method: 'files.write', items: [item, item, item, item, item] },
      // A message's own four values and ten files sent raw with it (`sentFiles`), and no more.
      { send: sendId(), method: 'orchestrator.send', items: Array.from({ length: 15 }, () => item) },
      { send: sendId(), method: 'orchestrator.send', items: [{ size: 0, blob: item.blob }] },
      { send: sendId(), method: 'orchestrator.send', items: [{ ...item, extra: 1 }] },
      { send: sendId(), method: 'orchestrator.send', items: [item], more: 1 }
    ])
      expect(() => validateSendOpen(bad)).toThrow(NetError)
    // A value larger than this computer takes is the staging's to refuse, with the limit in its words.
    const large = { size: ROUTED_STAGE_ITEM_BYTES + 1, blob: item.blob }
    expect(validateSendOpen({ send: sendId(), method: 'orchestrator.send', items: [large] }).items).toEqual([large])
    expect(validateSendOpen({ send: sendId(), method: 'orchestrator.send', items: Array.from({ length: 14 }, () => item) }).items).toHaveLength(14)
  })

  it('accepts a message once every value is in, and answers a retry with the first receipt without taking bytes again', async () => {
    const { f, call, thread, staging } = await routedOwner({ staging: {} })
    const t = thread()
    const send = vi
      .spyOn(f.mms.orchestrator, 'send')
      .mockResolvedValue({ message: '', actions: [], runId: 'run-1', accepted: true } as never)
    const images = [{ name: 'shot.png', mimeType: 'image/png', data: pngData(160_000) }]
    const text = 'a long message '.repeat(8000)
    const values = [json(text), json(images)]
    const id = sendId()
    const manifest = { send: id, method: 'orchestrator.send', items: values.map((bytes) => ({ size: bytes.length, blob: digest(bytes) })) }

    // Over the wire, as a caller opens it: room is held for both values before any byte.
    const first = opened(await openOver(f, manifest))
    expect(first.state).toBe('receiving')
    expect(first.items.map((item) => item.received)).toEqual([0, 0])
    expect(staging!.used(f.callerNode)).toBe(values[0]!.length + values[1]!.length)
    // The ids are the same for every attempt of this send.
    expect(first.items.map((item) => item.stage)).toEqual(values.map((bytes, index) => sendItemId(f.callerNode, id, index, { size: bytes.length, blob: digest(bytes) })))
    const [contentId, imagesId] = first.items.map((item) => item.stage) as [string, string]
    const message = { threadId: t.id, stagedValues: { content: contentId, images: imagesId } }

    // Before every value is in, the message is refused and nothing runs.
    await writeAll(staging!, f.callerNode, contentId, values[0]!)
    expect(await call('orchestrator.send', message, 'early')).toMatchObject({ ok: false, error: { code: 'send_incomplete' } })
    expect(send).not.toHaveBeenCalled()

    await writeAll(staging!, f.callerNode, imagesId, values[1]!)
    expect(opened(await openOver(f, manifest)).state).toBe('complete')
    // A call that names only some of its values, or is another method, is refused too.
    expect(await call('orchestrator.send', { threadId: t.id, content: 'short', stagedValues: { images: imagesId } }, 'some')).toMatchObject({ ok: false, error: { code: 'send_incomplete' } })
    expect(await call('queue.enqueue', message, 'other')).toMatchObject({ ok: false, error: { code: 'send_incomplete' } })
    expect(send).not.toHaveBeenCalled()

    const accepted = await call('orchestrator.send', message, 'request-1')
    expect(accepted).toMatchObject({ ok: true, result: { runId: 'run-1' } })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]![0]).toMatchObject({ content: text, images })
    // The values are gone; the send is kept as accepted.
    expect(staging!.used(f.callerNode)).toBe(0)

    // The reply was lost: the caller opens the same send again and is told it was accepted, with nothing to send.
    const again = opened(await openOver(f, manifest))
    expect(again.state).toBe('accepted')
    expect(again.items.map((item) => item.received)).toEqual(values.map((bytes) => bytes.length))
    expect(staging!.used(f.callerNode)).toBe(0)
    // The call itself, with the same request id and the same ids, is answered with the first receipt: no second message.
    expect(await call('orchestrator.send', message, 'request-1')).toEqual(accepted)
    expect(send).toHaveBeenCalledTimes(1)
  }, 120_000)

  it('refuses the same send id with other content, and a send over a limit with nothing held', async () => {
    const { f, call, staging } = await routedOwner({ staging: { item: 300 * 1024, caller: 400 * 1024 } })
    const a = Buffer.alloc(100 * 1024, 1)
    const id = sendId()
    opened(await openOver(f, { send: id, method: 'orchestrator.send', items: [{ size: a.length, blob: digest(a) }] }))
    const b = Buffer.alloc(100 * 1024, 2)
    expect(await openOver(f, { send: id, method: 'orchestrator.send', items: [{ size: b.length, blob: digest(b) }] })).toMatchObject({
      ok: false,
      error: { code: 'send_changed' }
    })
    expect(await openOver(f, { send: id, method: 'queue.enqueue', items: [{ size: a.length, blob: digest(a) }] })).toMatchObject({
      ok: false,
      error: { code: 'send_changed' }
    })
    const before = staging!.used(f.callerNode)
    // Two values that fit alone but not together with what is held: the whole send is refused.
    const big = Buffer.alloc(200 * 1024, 3)
    expect(
      await openOver(f, { send: sendId(), method: 'orchestrator.send', items: [{ size: big.length, blob: digest(big) }, { size: big.length, blob: digest(Buffer.alloc(200 * 1024, 4)) }] })
    ).toMatchObject({ ok: false, error: { code: 'stage_full' } })
    // (A message's own files may be larger: `threadSentFiles.test.ts`.)
    expect(await openOver(f, { send: sendId(), method: 'files.write', items: [{ size: 301 * 1024, blob: digest(big) }] })).toMatchObject({
      ok: false,
      error: { code: 'stage_too_large', message: expect.stringContaining('300 KB') }
    })
    expect(staging!.used(f.callerNode)).toBe(before)
  }, 120_000)

  // Rows: the value leaves the disk's reserve free, exactly or not; a send opened earlier still has bytes to bring; the
  // disk's free space can't be read.
  it('refuses a send the disk has no room for, with nothing held, counting what earlier sends still have to bring', async () => {
    const KiB = 1024
    let free: number | undefined
    const { f, staging } = await routedOwner({ staging: { diskReserve: 1000 * KiB, freeBytes: () => free } })
    const open = (fill: number) => {
      const bytes = Buffer.alloc(100 * KiB, fill)
      return openOver(f, { send: sendId(), method: 'orchestrator.send', items: [{ size: bytes.length, blob: digest(bytes) }] })
    }
    free = 1099 * KiB
    expect(await open(1)).toMatchObject({ ok: false, error: { code: 'stage_no_room', message: expect.stringContaining('1 MB free') } })
    expect(staging!.used(f.callerNode)).toBe(0)
    free = 1100 * KiB
    opened(await open(2))
    // None of that send's bytes are in yet, and they will take room too: a second send of the same size doesn't fit.
    expect(await open(3)).toMatchObject({ ok: false, error: { code: 'stage_no_room' } })
    free = 1200 * KiB
    opened(await open(4))
    free = undefined
    opened(await open(5))
  }, 120_000)

  it('keeps what it saved across a restart of the owner, and goes on from there', async () => {
    const { f, staging, stagingFolder } = await routedOwner({ staging: {} })
    const bytes = Buffer.from(Array.from({ length: 20 * P + 123 }, (_, i) => (i * 7) % 251))
    const id = sendId()
    const manifest = { send: id, method: 'orchestrator.send', items: [{ size: bytes.length, blob: digest(bytes) }] }
    const { stage } = opened(staging!.openSend(manifest, f.callerNode)).items[0]!
    // Bytes up to 9 parts and a bit arrive, saved every 4 parts; then the link goes.
    const said: number[] = []
    const write = staging!.beginWrite(f.callerNode, stage, 0, bytes.length, undefined, { held: (received) => said.push(received) })
    for (let at = 0; at < 9 * P + 100; at += 1000) write.write(bytes.subarray(at, Math.min(at + 1000, 9 * P + 100)))
    // Every byte sent is on disk before the link goes.
    await vi.waitFor(() => expect(statSync(join(stagingFolder!, stage)).size).toBe(9 * P + 100))
    write.abort()
    expect(said).toEqual([8 * P])

    const restarted = new RoutedStaging({
      db: f.targetDb,
      blobs: f.targetBlobs,
      store: f.targetStore,
      clock: { now: () => Date.now() },
      readInput: () => new Uint8Array(),
      folder: stagingFolder!,
      limits: { saveBytes: 4 * P }
    })
    // What was saved is held; the bytes past it are not.
    const again = opened(restarted.openSend(manifest, f.callerNode))
    expect(again.items).toEqual([{ stage, received: 8 * P }])
    // From another offset is refused; from what is held it goes on to the end.
    expect(() => restarted.beginWrite(f.callerNode, stage, 0, bytes.length)).toThrow(expect.objectContaining({ code: 'conflict', details: { reason: 'stage_offset' } }))
    await writeAll(restarted, f.callerNode, stage, bytes, 8 * P)
    expect(opened(restarted.openSend(manifest, f.callerNode)).state).toBe('complete')
    // The digest of the saved start was built from the file once, after the restart; nothing read it again at the end.
    expect(restarted.prefixReads).toBe(1)
    expect((await restarted.resolve(f.callerNode, [stage], 'orchestrator.send')).get(stage)!.equals(bytes)).toBe(true)
  }, 120_000)

  it('drops a value that arrived damaged, starts it again on the next open, and lets a newer write end an older one', async () => {
    const { f, staging } = await routedOwner({ staging: {} })
    const bytes = Buffer.alloc(3 * P + 10, 9)
    const manifest = { send: sendId(), method: 'orchestrator.send', items: [{ size: bytes.length, blob: digest(bytes) }] }
    const { stage } = opened(staging!.openSend(manifest, f.callerNode)).items[0]!
    const damaged = Buffer.from(bytes)
    damaged[5] = 1
    await expect(writeAll(staging!, f.callerNode, stage, damaged)).rejects.toMatchObject({ details: { reason: 'stage_corrupt' } })
    expect(opened(staging!.openSend(manifest, f.callerNode)).items).toEqual([{ stage, received: 0 }])

    const old = staging!.beginWrite(f.callerNode, stage, 0, bytes.length)
    old.write(bytes.subarray(0, 1000))
    // The caller came back on a new link: the newer write goes on, the older one writes nothing more.
    const newer = staging!.beginWrite(f.callerNode, stage, 0, bytes.length)
    expect(() => old.write(bytes.subarray(1000, 2000))).toThrow(expect.objectContaining({ details: { reason: 'stage_offset' } }))
    newer.write(bytes)
    expect(await newer.commit()).toBe(bytes.length)
    old.abort()
    expect(opened(staging!.openSend(manifest, f.callerNode)).state).toBe('complete')
  }, 120_000)

  it('checks the last byte from the bytes as they came, never by reading the file again, and checks the file again for the call', async () => {
    const { f, staging, stagingFolder } = await routedOwner({ staging: {} })
    const bytes = Buffer.from(Array.from({ length: 10 * P + 77 }, (_, i) => (i * 31) % 251))
    const manifest = { send: sendId(), method: 'orchestrator.send', items: [{ size: bytes.length, blob: digest(bytes) }] }
    const { stage } = opened(staging!.openSend(manifest, f.callerNode)).items[0]!
    const path = join(stagingFolder!, stage)
    const write = staging!.beginWrite(f.callerNode, stage, 0, bytes.length)
    write.write(bytes.subarray(0, 10 * P))
    await vi.waitFor(() => expect(statSync(path).size).toBe(10 * P))
    // The file is changed on disk under the write: a check that read it back would find it damaged.
    const changed = Buffer.from([bytes[0]! ^ 0xff])
    const handle = openSync(path, 'r+')
    writeSync(handle, changed, 0, 1, 0)
    closeSync(handle)
    write.write(bytes.subarray(10 * P))
    await expect(write.commit()).resolves.toBe(bytes.length)
    expect(opened(staging!.openSend(manifest, f.callerNode)).state).toBe('complete')
    expect(staging!.prefixReads).toBe(0)
    // The call that uses it reads it, checked again: the change is caught there.
    await expect(staging!.resolve(f.callerNode, [stage], 'orchestrator.send')).rejects.toMatchObject({ code: 'conflict' })
  }, 120_000)

  it("never lets one computer write or use another's send, and never writes a value that is not a send's", async () => {
    const { f, staging } = await routedOwner({ staging: {} })
    const bytes = Buffer.alloc(P, 5)
    const { stage } = opened(staging!.openSend({ send: sendId(), method: 'orchestrator.send', items: [{ size: bytes.length, blob: digest(bytes) }] }, f.callerNode)).items[0]!
    const other = newId('node') as NodeId
    expect(() => staging!.beginWrite(other, stage, 0, bytes.length)).toThrow(expect.objectContaining({ details: { reason: 'stage_not_found' } }))
    // A value sent with `routed.stage.open` is not written on the bulk lane.
    const parted = (staging!.openParts({ size: bytes.length, blob: digest(Buffer.alloc(P, 6)) }, f.callerNode) as { result: { stage: string } }).result.stage
    expect(() => staging!.beginWrite(f.callerNode, parted, 0, bytes.length)).toThrow(expect.objectContaining({ details: { reason: 'stage_not_found' } }))
    // A caller that lost its access is refused before the first byte and before each one after.
    let allowed = true
    const check = () => {
      if (!allowed) throw new NetError('forbidden')
    }
    const write = staging!.beginWrite(f.callerNode, stage, 0, bytes.length, check)
    allowed = false
    expect(() => write.write(bytes)).toThrow(expect.objectContaining({ code: 'forbidden' }))
  }, 120_000)

  it('keeps an accepted send for as long as the ledger keeps its result, and one nobody came back to for an hour', async () => {
    const clock = testClock()
    const { f, staging, call, thread } = await routedOwner({ staging: { ttlMs: 60_000, acceptedTtlMs: 600_000 } as never, clock })
    vi.spyOn(f.mms.orchestrator, 'send').mockResolvedValue({ message: '', actions: [], runId: 'run-1', accepted: true } as never)
    const t = thread()
    const bytes = json('x'.repeat(60_000))
    const manifest = { send: sendId(), method: 'orchestrator.send', items: [{ size: bytes.length, blob: digest(bytes) }] }
    const { stage } = opened(staging!.openSend(manifest, f.callerNode)).items[0]!
    await writeAll(staging!, f.callerNode, stage, bytes)
    expect(await call('orchestrator.send', { threadId: t.id, stagedValues: { content: stage } })).toMatchObject({ ok: true })
    const idle = { send: sendId(), method: 'orchestrator.send', items: [{ size: 10, blob: digest(Buffer.alloc(10)) }] }
    opened(staging!.openSend(idle, f.callerNode))

    clock.advance(61_000)
    staging!.sweep()
    expect(opened(staging!.openSend(manifest, f.callerNode)).state).toBe('accepted')
    // The idle one went with its value: opened again it starts from nothing.
    expect(staging!.used(f.callerNode)).toBe(0)
    clock.advance(600_000)
    staging!.sweep()
    expect(opened(staging!.openSend(manifest, f.callerNode)).state).toBe('receiving')
  }, 120_000)
})

describe('a send that takes longer than the hour', () => {
  it('is kept with every value of it while its bytes keep coming, and goes an hour after they stop', async () => {
    const clock = testClock()
    const { f, staging } = await routedOwner({ staging: { saveBytes: 4 * P } as never, clock })
    const bytes = Buffer.from(Array.from({ length: 40 * P }, (_, i) => (i * 7) % 251))
    const other = Buffer.alloc(P, 9)
    const manifest = { send: sendId(), method: 'orchestrator.send', items: [{ size: bytes.length, blob: digest(bytes) }, { size: other.length, blob: digest(other) }] }
    const [first, second] = opened(staging!.openSend(manifest, f.callerNode)).items
    // A slow link: a little more every twelve minutes, two hours in all, the second value not started.
    const write = staging!.beginWrite(f.callerNode, first!.stage, 0, bytes.length)
    for (let at = 0; at < bytes.length; at += 4 * P) {
      write.write(bytes.subarray(at, at + 4 * P))
      await write.drained!()
      clock.advance(12 * 60_000)
      staging!.sweep()
    }
    await write.commit()
    await writeAll(staging!, f.callerNode, second!.stage, other)
    expect(opened(staging!.openSend(manifest, f.callerNode)).state).toBe('complete')
    // Nothing more comes for an hour: it goes.
    clock.advance(61 * 60_000)
    staging!.sweep()
    expect(staging!.used(f.callerNode)).toBe(0)
  }, 120_000)
})

/**
 * A message's files to a bot, sent with it (`bots.send.open`, the bytes on the bulk lane, then `bots.chat.send` naming
 * them as `sent`): the same send path as a thread call's values, behind the bot gate, each send bound to the device that
 * opened it and to one bot's chat.
 *
 * Rows: a device that does not reach the bot; a send over a limit; the message before every file is in, once they all
 * are, and again with the same request id; another bot's message, another device's, a thread call naming the files.
 */
describe("a message's files to a bot, sent with it", () => {
  const png = (size: number, fill: number): Buffer => {
    const data = Buffer.alloc(size, fill)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(data)
    return data
  }
  /** A bot call over the wire, as another computer makes it; a change, so with `idem` (fresh unless given). */
  const botCall = (f: Awaited<ReturnType<typeof routedOwner>>['f'], method: string, params: unknown, idem = `idem-${newId('rpc')}`) =>
    f.caller().rpc(method, params, { id: newId('rpc'), idem, deadlineMs: 20_000 })
  const failure = async (work: Promise<unknown>): Promise<NetError> => {
    try {
      await work
    } catch (error) {
      return error as NetError
    }
    throw new Error('The call was not refused.')
  }
  const manifestOf = (files: Buffer[]) => files.map((bytes) => ({ size: bytes.length, blob: digest(bytes) }))

  it('is refused, with nothing held, to a device that does not reach the bot, and over a limit', async () => {
    let reaches = false
    const { f, staging, bots } = await routedOwner({ staging: { caller: 300 * 1024 }, bots: { reaches: () => reaches } })
    const file = png(100 * 1024, 1)
    const gone = await failure(botCall(f, 'bots.send.open', { botId: bots!.botId, send: sendId(), items: manifestOf([file]) }))
    expect(gone).toMatchObject({ code: 'stream_unknown' })
    expect(staging!.used(f.callerNode)).toBe(0)
    reaches = true
    // Files that together are more than a device may hold at once, with nothing else held: too large, never "try again".
    const together = await failure(botCall(f, 'bots.send.open', { botId: bots!.botId, send: sendId(), items: manifestOf([file, png(250 * 1024, 2)]) }))
    expect(together).toMatchObject({ code: 'too_large' })
    expect(staging!.used(f.callerNode)).toBe(0)
    // Refused before the call is taken: certain, never a change that may have happened. With another send holding room,
    // one that would fit alone is refused as full for now.
    await botCall(f, 'bots.send.open', { botId: bots!.botId, send: sendId(), items: manifestOf([file]) })
    const held = staging!.used(f.callerNode)
    expect(held).toBeGreaterThan(0)
    const full = await failure(botCall(f, 'bots.send.open', { botId: bots!.botId, send: sendId(), items: manifestOf([png(250 * 1024, 3)]) }))
    // (This link passes on no reason or words but a forbidden one's; the engine's passes them on.)
    expect(full).toMatchObject({ code: 'conflict' })
    // A file over the 2 GiB a bot takes from another device: too large, said so before the call is taken.
    const huge = await failure(botCall(f, 'bots.send.open', { botId: bots!.botId, send: sendId(), items: [{ size: 2 * 1024 ** 3 + 1, blob: digest(file) }] }))
    expect(huge).toMatchObject({ code: 'too_large' })
    expect(staging!.used(f.callerNode)).toBe(held)
  }, 120_000)

  it('takes the message only once every file is in, with the files attached; the same request again answers the first message', async () => {
    const { f, staging, bots } = await routedOwner({ staging: {}, bots: {} })
    const { botId } = bots!
    const files = [png(300 * 1024, 1), png(40 * 1024, 2)]
    const send = sendId()
    const open = async () =>
      (await botCall(f, 'bots.send.open', { botId, send, items: manifestOf(files) })) as { state: string; items: Array<{ stage: string; received: number }> }
    const first = await open()
    expect(first.state).toBe('receiving')
    const stages = first.items.map((item) => item.stage)
    const message = { botId, text: 'Look', clientRequestId: 'bot-files-1', sent: [{ stage: stages[0], name: 'a.png' }, { stage: stages[1], name: 'b.png' }] }
    const chat = () => bots!.f.bots.service.chatList(botId, {}).messages.filter((row) => row.text === 'Look')

    await writeAll(staging!, f.callerNode, stages[0]!, files[0]!)
    // Refused before it is taken (certain, not a message that may have gone), and nothing runs.
    expect(await failure(botCall(f, 'bots.chat.send', message, 'early'))).toMatchObject({ code: 'conflict' })
    expect(chat()).toHaveLength(0)

    await writeAll(staging!, f.callerNode, stages[1]!, files[1]!)
    expect((await open()).state).toBe('complete')
    const taken = (await botCall(f, 'bots.chat.send', message, 'bot-files-1')) as { message: { attachments: Array<{ name: string; path: string }> } }
    expect(taken.message.attachments.map((file) => file.name)).toEqual(['a.png', 'b.png'])
    const folder = bots!.f.bots.service.filesFolderOf(botId)
    taken.message.attachments.forEach((file, index) => expect(readFileSync(join(folder, file.path)).equals(files[index]!)).toBe(true))
    // The files are used up; the send is kept as accepted.
    expect(staging!.used(f.callerNode)).toBe(0)
    expect((await open()).state).toBe('accepted')

    // The reply was lost: the same request is answered with the first message, and no second one is added.
    expect(await botCall(f, 'bots.chat.send', message, 'bot-files-1')).toEqual(taken)
    expect(chat()).toHaveLength(1)
  }, 120_000)

  it("takes a file far over the 50 MiB it took before, and links it into the bot's files instead of copying it", async () => {
    const { f, staging, stagingFolder, bots } = await routedOwner({ staging: {}, bots: {} })
    const { botId } = bots!
    // Over the 50 MiB a file sent to a bot could be before; the larger sizes run in `largeSend.test.ts`.
    const file = png(MAX_BOT_CHAT_ATTACHMENT_BYTES + 3 * P + 17, 5)
    const first = (await botCall(f, 'bots.send.open', { botId, send: sendId(), items: manifestOf([file]) })) as Opened
    const stage = first.items[0]!.stage
    await writeAll(staging!, f.callerNode, stage, file, 0, 1024 * 1024)
    const arrived = statSync(join(stagingFolder!, stage))
    const taken = (await botCall(f, 'bots.chat.send', { botId, text: 'Clip', clientRequestId: 'large-1', sent: [{ stage, name: 'clip.mp4' }] })) as {
      message: { attachments: Array<{ name: string; path: string }> }
    }
    expect(taken.message.attachments.map((attached) => attached.name)).toEqual(['clip.mp4'])
    const copy = join(bots!.f.bots.service.filesFolderOf(botId), taken.message.attachments[0]!.path)
    // The bot's copy is the very file that arrived, not its bytes read and written again; and it is whole.
    expect(statSync(copy).ino).toBe(arrived.ino)
    expect(digest(readFileSync(copy))).toBe(digest(file))
    // The staged file is let go of, and the bot's copy stays.
    expect(staging!.used(f.callerNode)).toBe(0)
    expect(statSync(copy).size).toBe(file.length)
  }, 120_000)

  it("never lets another bot's message, another device's, or a thread call take a send's files", async () => {
    const { f, staging, bots, call, thread } = await routedOwner({ staging: {}, bots: {} })
    const { botId } = bots!
    const other = (await createBot(bots!.f, { name: 'Otto', reply: 'Hi.' })).botId
    const file = png(50 * 1024, 3)
    const opened = (await botCall(f, 'bots.send.open', { botId, send: sendId(), items: manifestOf([file]) })) as { items: Array<{ stage: string }> }
    const stage = opened.items[0]!.stage
    await writeAll(staging!, f.callerNode, stage, file)
    const sent = [{ stage, name: 'a.png' }]

    expect(await failure(botCall(f, 'bots.chat.send', { botId: other, text: 'Mine', clientRequestId: 'other-bot', sent }))).toMatchObject({ code: 'conflict' })
    // Another device names it: the same methods, called as that device.
    const methods = remoteBotMethods({ bots: () => bots!.f.bots.service, sends: staging! })
    const chatSend = methods.find((method) => method.method === 'bots.chat.send')!
    const tablet = { caller: { node: newId('node'), user: 'u' }, signal: new AbortController().signal } as unknown as RpcContext
    const params = chatSend.validate!({ botId, text: 'Mine', clientRequestId: 'other-device', sent })
    await expect(Promise.resolve().then(() => chatSend.authorizeNew!(params, tablet))).rejects.toMatchObject({ code: 'stream_unknown', details: { reason: 'stage_not_found' } })
    // A thread call naming it.
    expect(await call('orchestrator.send', { threadId: thread().id, stagedValues: { content: stage } }, 'thread')).toMatchObject({ ok: false, error: { code: 'send_incomplete' } })

    // Still the device's, whole and unused: its own message takes it.
    expect(await botCall(f, 'bots.chat.send', { botId, text: 'Mine', clientRequestId: 'own', sent })).toMatchObject({ message: { attachments: [{ name: 'a.png' }] } })
    expect(bots!.f.bots.service.chatList(other, {}).messages.some((row) => row.text === 'Mine')).toBe(false)
  }, 120_000)
})

describe('a computer of the user’s', () => {
  afterAll(cleanupAll)
  it('says in net.info how large the files of a message to a bot or a thread here may be', async () => {
    const t = await linked()
    const info = (await t.caller.net.session(t.node).rpc('net.info', {}, { id: newId('rpc'), deadlineMs: 15_000 })) as { botFiles?: unknown; threadFiles?: { maxBytes?: unknown; sentFiles?: unknown } }
    // What a phone reads to let a long video through: 2 GiB a file, 4 GiB a message.
    expect(info.botFiles).toEqual({ v: 1, maxFileBytes: 2 * 1024 ** 3, maxBytes: 4 * 1024 ** 3 })
    // A thread's files sent raw (`sentFiles`); `maxBytes` stays the 18 MiB of `files`, which older phones read.
    expect(info.threadFiles).toMatchObject({ maxBytes: 18 * 1024 * 1024, sentFiles: { maxFileBytes: 2 * 1024 ** 3, maxBytes: 4 * 1024 ** 3 } })
  }, 120_000)
})
