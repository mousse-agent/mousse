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
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateSendOpen } from '../../../../src/mms/bridge/routed/OwnerRoutes'
import { RoutedStaging, sendItemId } from '../../../../src/mms/bridge/routed/staging'
import { ROUTED_STAGE_ITEM_BYTES, ROUTED_STAGE_PART_BYTES, routedNetMethod, routedVersions } from '../../../../src/shared/bridge/routed'
import { NetError, newId, type NodeId } from '../../../../src/shared/net'
import { cleanup } from '../hub/fixture'
import { routedOwner } from './routedFixture'
import { remoteBotMethods } from '../../../../src/mms/bridge/remote/RemoteBots'
import type { RpcContext } from '../../../../src/mms/net/contracts'
import { createBot } from '../../../bots/botFixture'
import { pngData } from '../../../support/imageData'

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
