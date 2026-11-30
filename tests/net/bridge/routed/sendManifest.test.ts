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
 */
import { createHash } from 'node:crypto'
import { closeSync, openSync, statSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateSendOpen } from '../../../../src/mms/bridge/routed/OwnerRoutes'
import {
  RoutedStaging,
  sendItemId,
  sendTransition,
  type ReceivedSendEvent,
  type ReceivedSendState
} from '../../../../src/mms/bridge/routed/staging'
import { ROUTED_STAGE_PART_BYTES, routedNetMethod, routedVersions } from '../../../../src/shared/bridge/routed'
import { NetError, newId, type NodeId } from '../../../../src/shared/net'
import { cleanup } from '../hub/fixture'
import { routedOwner, testClock } from './routedFixture'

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
  it('is advertised, and takes only a send id, a staging method and one to four values', () => {
    expect(routedVersions()['send.open']).toBe(1)
    const item = { size: 10, blob: digest(Buffer.from('x')) }
    expect(validateSendOpen({ send: sendId(), method: 'orchestrator.send', items: [item] }).items).toEqual([item])
    for (const bad of [
      { send: 'snd_short', method: 'orchestrator.send', items: [item] },
      { send: sendId(), method: 'threads.rename', items: [item] },
      { send: sendId(), method: 'orchestrator.send', items: [] },
      { send: sendId(), method: 'orchestrator.send', items: [item, item, item, item, item] },
      { send: sendId(), method: 'orchestrator.send', items: [{ size: 0, blob: item.blob }] },
      { send: sendId(), method: 'orchestrator.send', items: [{ ...item, extra: 1 }] },
      { send: sendId(), method: 'orchestrator.send', items: [item], more: 1 }
    ])
      expect(() => validateSendOpen(bad)).toThrow(NetError)
  })

  it('accepts a message once every value is in, and answers a retry with the first receipt without taking bytes again', async () => {
    const { f, call, thread, staging } = await routedOwner({ staging: {} })
    const t = thread()
    const send = vi
      .spyOn(f.mms.orchestrator, 'send')
      .mockResolvedValue({ message: '', actions: [], runId: 'run-1', accepted: true } as never)
    const images = [{ name: 'shot.png', mimeType: 'image/png', data: 'QUJD'.repeat(40_000) }]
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
    expect(await openOver(f, { send: sendId(), method: 'orchestrator.send', items: [{ size: 301 * 1024, blob: digest(big) }] })).toMatchObject({
      ok: false,
      error: { code: 'stage_too_large' }
    })
    expect(staging!.used(f.callerNode)).toBe(before)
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
