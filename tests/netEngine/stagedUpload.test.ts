/**
 * The bytes of a value sent with a message go on the bulk lane (`stage.put` on `mousse.put`), not as routed calls: the
 * owner writes them through the send's saved state, says how much it holds as it saves, and the caller's wait follows
 * those answers, so a slow link that keeps moving never times out while one that stops does.
 */
import { createHash } from 'node:crypto'
import { createReadStream, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../src/shared/net'
import { NetError } from '../../src/shared/net/errors'
import { NetDatabase } from '../../src/mms/net/store/database'
import { RoutedStaging } from '../../src/mms/bridge/routed/staging'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { EngineHost, type EngineHostPort, type StagedWrite } from '../../src/mms/netEngine/session/host'
import { engineLimits } from '../../src/mms/netEngine/limits'
import { ROUTED_STAGE_PART_BYTES } from '../../src/shared/bridge/routed'
import { sendWithValues, valueOfBytes, type SendDeps } from '../../src/mms/bridge/routed/sendUpload'
import type { EngineConnection } from '../../src/mms/netEngine/session/transport'
import { fakeLink, helloFirst } from './fakeLink'

const cleanups: Array<() => void> = []
const limits = { ...engineLimits() }
afterEach(() => {
  Object.assign(engineLimits(), limits)
  while (cleanups.length) cleanups.pop()!()
})

const P = ROUTED_STAGE_PART_BYTES
const digest = (bytes: Uint8Array) => `blb_${createHash('sha256').update(bytes).digest('hex')}` as never

/** A caller and an owner over an in-memory link; the owner's sends are held by a real `RoutedStaging`. */
function pair(
  wrap?: (write: StagedWrite) => StagedWrite,
  options: { stagedWrite?: boolean; unread?: boolean; slowMs?: number; refuse?: () => boolean; monotonic?: () => number; limits?: { item?: number; caller?: number; total?: number; saveBytes?: number } } = {}
) {
  // One chunk a part, so the saves fall where the test says.
  engineLimits().blobChunkBytes = P
  const caller = newId('node') as NodeId
  const dir = mkdtempSync(join(tmpdir(), 'staged-upload-'))
  const db = new NetDatabase({ profileDir: dir })
  cleanups.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => db.close()
  )
  const stagingOf = () => new RoutedStaging({
    db,
    blobs: {} as never,
    store: {} as never,
    clock: { now: Date.now, monotonic: options.monotonic ?? (() => performance.now()) },
    folder: join(dir, 'staging'),
    limits: { saveBytes: 2 * P, ...options.limits }
  })
  // The owner's staging; `restart` puts a new one over the same saved state and folder in its place.
  let staging = stagingOf()
  const link = fakeLink({ ownerOnCaller: newId('node') as NodeId, callerOnOwner: caller, grant: '1', endpoint: 'e' })
  const port: Partial<EngineHostPort> = {
    gate: () => undefined,
    allowed: () => ({ level: 'full', isMe: true }),
    caller: () => ({ node: caller, grant: '1' }),
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => 'Owner',
    ...(options.stagedWrite === false
      ? {}
      : {
          stagedWrite: (who, request, events) => {
            const write = staging.beginWrite(who.node, request.stage, request.offset, request.bytes, undefined, events)
            return wrap ? wrap(write) : write
          }
        })
  }
  const inbound: EngineConnection = Object.create(link.inbound)
  // `refuse`: the owner refuses a stream before reading it, as a full connection does.
  const refuse = options.refuse
  if (refuse) inbound.onStream = (listener) => link.inbound.onStream((stream) => (stream.label !== 'mousse.hello' && refuse() ? stream.reset('refused_stream') : listener(stream)))
  // `unread`: the owner never reads what comes (it stopped answering, the link with it still up).
  if (options.unread) inbound.onStream = () => undefined
  // `slowMs`: a slow link, each chunk reaching the owner that long after the one before.
  const slowMs = options.slowMs
  if (slowMs)
    inbound.onStream = (listener) =>
      link.inbound.onStream((stream) => {
        let chain = Promise.resolve()
        const later = (deliver: () => void, wait: number) => {
          chain = chain.then(() => new Promise<void>((resolve) => setTimeout(resolve, wait))).then(deliver)
        }
        listener({
          label: stream.label,
          write: (bytes) => stream.write(bytes),
          end: () => stream.end(),
          reset: (reason) => stream.reset(reason),
          onData: (deliver) => stream.onData((bytes) => later(() => deliver(bytes), slowMs)),
          onEnd: (deliver) => stream.onEnd((reason) => later(() => deliver(reason), 0))
        })
      })
  new EngineHost(inbound, port as EngineHostPort)
  helloFirst(link.outbound)
  const client = new EngineClient(link.outbound, {})
  const open = (bytes: Buffer) => {
    const reply = staging.openSend({ send: `snd_${'a'.repeat(32)}`, method: 'orchestrator.send', items: [{ size: bytes.length, blob: digest(bytes) }] }, caller)
    if (!reply.ok) throw new Error(reply.error.code)
    return (reply.result as { items: Array<{ stage: string; received: number }> }).items[0]!
  }
  /** The owner restarts: a new staging over the same saved state and folder takes the bulk lane's writes. */
  const restart = () => (staging = stagingOf())
  return { client, staging, caller, open, crossed: link.crossed, restart, cut: link.cut }
}

describe('a value sent with a message, on the bulk lane', () => {
  it('saves the first part at once, batches fast writes and reports slow progress before the next batch fills', async () => {
    let now = 1000
    const { staging, caller, open, restart } = pair(undefined, { monotonic: () => now, limits: { saveBytes: undefined } })
    const bytes = Buffer.alloc(3 * 1024 * 1024, 8)
    const { stage } = open(bytes)
    const held: number[] = []
    const write = staging.beginWrite(caller, stage, 0, bytes.length, undefined, { held: (n) => held.push(n) })
    write.write(bytes.subarray(0, P))
    await write.drained!()
    expect(held).toEqual([P])
    for (let at = P; at < 2 * 1024 * 1024; at += P) write.write(bytes.subarray(at, at + P))
    await write.drained!()
    expect(held).toEqual([P, 2 * 1024 * 1024])
    now += 1000
    const resumed = 2 * 1024 * 1024 + P
    write.write(bytes.subarray(resumed - P, resumed))
    await write.drained!()
    expect(held.at(-1)).toBe(resumed)
    write.abort()
    const after = restart()
    expect(open(bytes).received).toBe(resumed)
    const rest = after.beginWrite(caller, stage, resumed, bytes.length - resumed)
    rest.write(bytes.subarray(resumed))
    expect(await rest.commit()).toBe(bytes.length)
  })

  it('arrives whole on mousse.put, saved as it goes, and is complete at the end', async () => {
    const { client, staging, caller, open, crossed } = pair(undefined, { monotonic: () => 1000 })
    const bytes = Buffer.from(Array.from({ length: 7 * P + 300 }, (_, i) => (i * 13) % 251))
    const { stage } = open(bytes)
    const held: number[] = []
    await expect(client.putStaged(stage, 0, bytes, { onHeld: (received) => held.push(received) })).resolves.toBe(bytes.length)
    expect(held).toEqual([P, 2 * P, 4 * P, 6 * P, bytes.length])
    expect((await staging.resolve(caller, [stage], 'orchestrator.send')).get(stage)!.equals(bytes)).toBe(true)
    // It rode the bulk lane alone: no routed call carried any of it.
    expect(new Set(crossed.filter((message) => message.label !== 'mousse.hello').map((message) => message.label))).toEqual(new Set(['mousse.put']))
  })

  it('resumes from a whole part without hashing the abandoned tail of a 48 KiB frame', async () => {
    const { staging, caller, open } = pair(undefined, { monotonic: () => 1000, limits: { saveBytes: 8 * P } })
    const bytes = Buffer.alloc(5 * P + 17, 4)
    const { stage } = open(bytes)
    const write = staging.beginWrite(caller, stage, 0, bytes.length)
    const frame = 48 * 1024
    const first = Buffer.from(bytes.subarray(0, frame))
    first.fill(9, P)
    write.write(first)
    write.write(Buffer.alloc(frame, 7))
    await write.drained!()
    write.abort()
    expect(open(bytes).received).toBe(P)
    const resumed = staging.beginWrite(caller, stage, P, bytes.length - P)
    for (let at = P; at < bytes.length; at += frame) resumed.write(bytes.subarray(at, at + frame))
    expect(await resumed.commit()).toBe(bytes.length)
    expect((await staging.resolve(caller, [stage], 'orchestrator.send')).get(stage)!.equals(bytes)).toBe(true)
  })

  it('goes on from what the owner holds, and is refused from another offset', async () => {
    const { client, staging, caller, open } = pair(undefined, { monotonic: () => 1000 })
    const bytes = Buffer.alloc(5 * P, 3)
    const { stage } = open(bytes)
    const held: number[] = []
    const write = staging.beginWrite(caller, stage, 0, bytes.length, undefined, { held: (received) => held.push(received) })
    for (const at of [0, P, 2 * P]) write.write(bytes.subarray(at, at + P))
    await write.drained!()
    expect(held).toEqual([P, 2 * P])
    write.abort()
    const error = await client.putStaged(stage, 0, bytes).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(NetError)
    expect(error).toMatchObject({ code: 'conflict', details: { reason: 'stage_offset' } })
    expect(open(bytes).received).toBe(2 * P)
    await expect(client.putStaged(stage, 2 * P, bytes.subarray(2 * P))).resolves.toBe(bytes.length)
  })

  it.each(['an empty chunk', 'a failed read'])('sends from a newer stream once the pending read of a refused one settles with %s, which ends nothing', async (settles) => {
    let refusals = 1
    const { client, staging, caller, open } = pair(undefined, { refuse: () => refusals-- > 0 })
    const bytes = Buffer.from(Array.from({ length: 3 * P + 7 }, (_, i) => (i * 11) % 251))
    const { stage } = open(bytes)
    // The first attempt's read waits until the second attempt starts; then it settles, with bytes or with an error.
    let second!: () => void
    const reopened = new Promise<void>((resolve) => (second = resolve))
    let attempts = 0
    const source = {
      byteLength: bytes.length,
      async *chunks() {
        attempts += 1
        if (attempts === 1) {
          await reopened
          await new Promise((resolve) => setTimeout(resolve, 20))
          if (settles === 'a failed read') throw new Error('the first attempt read a file that changed')
          yield new Uint8Array(0)
          yield bytes.subarray(0, P)
          throw new Error('the first attempt read a file that changed')
        }
        second()
        await new Promise((resolve) => setTimeout(resolve, 60))
        yield bytes.subarray(0, 2 * P)
        yield bytes.subarray(2 * P)
      }
    }
    await expect(client.putStaged(stage, 0, source)).resolves.toBe(bytes.length)
    expect(attempts).toBe(2)
    expect((await staging.resolve(caller, [stage], 'orchestrator.send')).get(stage)!.equals(bytes)).toBe(true)
  })

  it('sends from a newer stream when the pending read of a refused one fails while it waits to open again', async () => {
    // A long wait before the refused stream opens again, so the read fails inside it.
    engineLimits().refusedStreamRetryFirstMs = 300
    let refusals = 1
    const { client, staging, caller, open } = pair(undefined, { refuse: () => refusals-- > 0 })
    const bytes = Buffer.from(Array.from({ length: 2 * P + 5 }, (_, i) => (i * 7) % 251))
    const { stage } = open(bytes)
    let attempts = 0
    let opened = 0
    const source = {
      byteLength: bytes.length,
      async *chunks() {
        attempts += 1
        if (attempts === 1) {
          await new Promise((resolve) => setTimeout(resolve, 50))
          // Still the first attempt's wait: no second stream yet.
          opened = attempts
          throw new Error('the first attempt read a file that changed')
        }
        yield bytes
      }
    }
    await expect(client.putStaged(stage, 0, source)).resolves.toBe(bytes.length)
    expect({ opened, attempts }).toEqual({ opened: 1, attempts: 2 })
    expect((await staging.resolve(caller, [stage], 'orchestrator.send')).get(stage)!.equals(bytes)).toBe(true)
  })

  it('goes on after a lost link when the pending read of a refused stream failed while it waited to open again', async () => {
    engineLimits().refusedStreamRetryFirstMs = 300
    let refusals = 1
    const first = pair(undefined, { refuse: () => refusals-- > 0 })
    const bytes = Buffer.from(Array.from({ length: 2 * P + 9 }, (_, i) => (i * 5) % 251))
    const value = { ...valueOfBytes(bytes), range: async (start: number, end: number) => bytes.subarray(start, end) }
    let reads = 0
    const ranged = {
      ...value,
      range: async (start: number, end: number) => {
        // The refused stream's read fails inside its wait, and the link goes before the stream opens again.
        if (++reads === 1) {
          await new Promise((resolve) => setTimeout(resolve, 50))
          setTimeout(() => first.cut(), 50)
          throw new Error('the refused stream read a file that changed')
        }
        return value.range(start, end)
      }
    }
    // The link comes back as a new one, to a computer that holds the send afresh.
    const second = pair()
    let now: typeof first = first
    let reconnected = 0
    const seen = { put: 0, held: [] as number[], digests: [] as string[], calls: 0 }
    const deps: SendDeps = {
      open: async (manifest) => now.staging.openSend(manifest, now.caller),
      put: (stage, offset, data, onHeld, signal) => now.client.putStaged(stage, offset, data, { signal, onHeld }),
      reconnected: async () => {
        reconnected += 1
        now = second
      },
      call: async (stages) => {
        seen.digests.push(await fileDigest((await now.staging.claimFiles(now.caller, stages, 'orchestrator.send')).get(stages[0]!)!))
        return { ok: true, result: { receiptId: 'r1' } }
      },
      stallMs: 60_000,
      stalled: () => new Error('stalled'),
      explain: (error) => error
    }
    await expect(sendWithValues([ranged], { send: `snd_${'d'.repeat(32)}`, method: 'orchestrator.send' }, deps, new AbortController().signal)).resolves.toEqual({
      ok: true,
      result: { receiptId: 'r1' }
    })
    expect(reconnected).toBe(1)
    expect(seen.digests).toEqual([value.blob])
  })

  it('is refused by an owner that takes no such bytes', async () => {
    const { client, open } = pair(undefined, { stagedWrite: false })
    const bytes = Buffer.alloc(P, 1)
    const { stage } = open(bytes)
    await expect(client.putStaged(stage, 0, bytes)).rejects.toMatchObject({ code: 'bad_request' })
  })
})

/** The bytes of the file at `path`, as a digest worked out a megabyte at a time. */
async function fileDigest(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) hash.update(chunk as Buffer)
  return `blb_${hash.digest('hex')}`
}
