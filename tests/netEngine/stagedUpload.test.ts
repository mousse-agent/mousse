/**
 * The bytes of a value sent with a message go on the bulk lane (`stage.put` on `mousse.put`), not as routed calls: the
 * owner writes them through the send's saved state, says how much it holds as it saves, and the caller's wait follows
 * those answers, so a slow link that keeps moving never times out while one that stops does.
 */
import { createHash } from 'node:crypto'
import { closeSync, createReadStream, mkdtempSync, openSync, rmSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../src/shared/net'
import { NetError } from '../../src/shared/net/errors'
import { DomainRpcError } from '../../src/mms/protocol/domainRegistry'
import { NetDatabase } from '../../src/mms/net/store/database'
import { RoutedStaging } from '../../src/mms/bridge/routed/staging'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { EngineHost, type EngineHostPort, type StagedWrite } from '../../src/mms/netEngine/session/host'
import { engineLimits } from '../../src/mms/netEngine/limits'
import { ROUTED_STAGE_ITEM_BYTES, ROUTED_STAGE_PART_BYTES, type RoutedReply } from '../../src/shared/bridge/routed'
import { SEND_READ_BYTES, sendWithValues, valueOfBytes, valueOfFile, type SendDeps } from '../../src/mms/bridge/routed/sendUpload'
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
  options: { stagedWrite?: boolean; unread?: boolean; slowMs?: number; refuse?: () => boolean; limits?: { item?: number; caller?: number; total?: number; saveBytes?: number } } = {}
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
    clock: { now: () => Date.now() },
    readInput: () => new Uint8Array(),
    folder: join(dir, 'staging'),
    limits: { saveBytes: 2 * P, ...options.limits }
  })
  // The owner's staging; `restart` puts a new one over the same saved state and folder in its place.
  let staging = stagingOf()
  const link = fakeLink({ ownerOnCaller: newId('node') as NodeId, callerOnOwner: caller, grant: '1', endpoint: 'e' })
  const port: Partial<EngineHostPort> = {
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
  const client = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined })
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
  it('arrives whole on mousse.put, saved as it goes, and is complete at the end', async () => {
    const { client, staging, caller, open, crossed } = pair()
    const bytes = Buffer.from(Array.from({ length: 7 * P + 300 }, (_, i) => (i * 13) % 251))
    const { stage } = open(bytes)
    const held: number[] = []
    await expect(client.putStaged(stage, 0, bytes, { onHeld: (received) => held.push(received) })).resolves.toBe(bytes.length)
    expect(held).toEqual([2 * P, 4 * P, 6 * P, bytes.length])
    expect((await staging.resolve(caller, [stage], 'orchestrator.send')).get(stage)!.equals(bytes)).toBe(true)
    // It rode the bulk lane alone: no routed call carried any of it.
    expect(new Set(crossed.filter((message) => message.label !== 'mousse.hello').map((message) => message.label))).toEqual(new Set(['mousse.put']))
  })

  it('goes on from what the owner holds, and is refused from another offset', async () => {
    const { client, staging, caller, open } = pair()
    const bytes = Buffer.alloc(5 * P, 3)
    const { stage } = open(bytes)
    const held: number[] = []
    const write = staging.beginWrite(caller, stage, 0, bytes.length, undefined, { held: (received) => held.push(received) })
    for (const at of [0, P, 2 * P]) write.write(bytes.subarray(at, at + P))
    await vi.waitFor(() => expect(held).toEqual([2 * P]))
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

  it('keeps waiting while the owner keeps saying it holds more, however long it takes in all', async () => {
    engineLimits().uploadIdleMs = 300
    // Each chunk arrives 60 ms after the one before and a save is said every second chunk: the whole value takes far
    // longer than one idle wait, and never stops moving.
    const { client, open } = pair(undefined, { slowMs: 60 })
    const bytes = Buffer.alloc(8 * P, 1)
    const { stage } = open(bytes)
    const started = Date.now()
    await expect(client.putStaged(stage, 0, bytes)).resolves.toBe(bytes.length)
    expect(Date.now() - started).toBeGreaterThan(300)
  })

  it('ends as not answered when the owner stops saying it holds more', async () => {
    engineLimits().uploadIdleMs = 200
    const { client, open } = pair(undefined, { unread: true })
    const bytes = Buffer.alloc(4 * P, 1)
    const { stage } = open(bytes)
    const error = await client.putStaged(stage, 0, bytes).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'deadline_exceeded' })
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

/** A send's deps over a real bulk lane to a real staging; the call checks the bytes held and uses them, once. */
function sendOver(
  staging: RoutedStaging,
  client: EngineClient,
  caller: NodeId,
  seen: { put: number; held: number[]; digests: string[]; calls: number },
  ledger = new Map<string, RoutedReply>()
): SendDeps {
  return {
    open: async (manifest) => staging.openSend(manifest, caller),
    put: (stage, offset, bytes, onHeld, signal) => {
      seen.put += 1
      return client.putStaged(stage, offset, bytes, {
        signal,
        onHeld: (received) => {
          seen.held.push(received)
          onHeld(received)
        }
      })
    },
    reconnected: async () => undefined,
    call: async (stages) => {
      // The call that names the values is answered from the ledger when it was answered before, as a routed call is.
      const answered = ledger.get(stages.join())
      if (answered) return answered
      seen.calls += 1
      const paths = await staging.claimFiles(caller, stages, 'orchestrator.send')
      for (const stage of stages) seen.digests.push(await fileDigest(paths.get(stage)!))
      staging.consume(stages)
      const reply: RoutedReply = { ok: true, result: { receiptId: `r${ledger.size + 1}` } }
      ledger.set(stages.join(), reply)
      return reply
    },
    stallMs: 60_000,
    stalled: () => new Error('stalled'),
    explain: (error) => error
  }
}

describe('a file larger than one staged value may be, read a range at a time', () => {
  it('reaches the owner whole after the sender gives up and the owner restarts, with no read of the whole file', async () => {
    // Saves every megabyte, so what the owner held when the sender gave up survives its restart.
    const allowed = { item: 40 * 1024 * 1024, caller: 64 * 1024 * 1024, saveBytes: 1024 * 1024 }
    const first = pair(undefined, { limits: allowed })
    // Parts as large as the engine sends them.
    engineLimits().blobChunkBytes = limits.blobChunkBytes
    const dir = mkdtempSync(join(tmpdir(), 'large-file-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'clip.mov')
    const size = ROUTED_STAGE_ITEM_BYTES + 5 * 1024 * 1024 + 123
    const block = Buffer.from(Array.from({ length: 1024 * 1024 }, (_, i) => (i * 7) % 253))
    const out = openSync(path, 'w')
    for (let at = 0; at < size; at += block.length) writeSync(out, block, 0, Math.min(block.length, size - at), at)
    closeSync(out)

    const value = await valueOfFile(path, () => new Error('changed'))
    expect(value.size).toBe(size)
    const reads: Array<[number, number]> = []
    const range = value.range!
    const observed = { ...value, range: (start: number, end: number) => (reads.push([start, end]), range(start, end)), read: () => Promise.reject(new Error('read whole')) }
    const request = { send: `snd_${'b'.repeat(32)}`, method: 'orchestrator.send' }

    // The sender gives up past 10 MiB held.
    const giveUp = new AbortController()
    const seen = { put: 0, held: [] as number[], digests: [] as string[], calls: 0 }
    const deps = sendOver(first.staging, first.client, first.caller, seen)
    const put = deps.put
    deps.put = (stage, offset, bytes, onHeld, signal) =>
      put(stage, offset, bytes, (received) => (onHeld(received), received >= 10 * 1024 * 1024 && giveUp.abort()), signal)
    await expect(sendWithValues([observed], request, deps, giveUp.signal, { item: allowed.item })).rejects.toMatchObject({ code: 'cancelled' })
    expect(seen.calls).toBe(0)
    const before = reads.length

    // The owner restarts; the same send opened again goes on from what it saved.
    const staging = first.restart()
    const client = first.client
    const ledger = new Map<string, RoutedReply>()
    const resumed = { put: 0, held: [] as number[], digests: [] as string[], calls: 0 }
    const held = ((staging.openSend({ ...request, items: [{ size, blob: value.blob }] }, first.caller) as { result: { items: Array<{ received: number }> } }).result.items[0]!).received
    expect(held).toBeGreaterThanOrEqual(10 * 1024 * 1024)
    await expect(sendWithValues([observed], request, sendOver(staging, client, first.caller, resumed, ledger), new AbortController().signal, { item: allowed.item })).resolves.toEqual({
      ok: true,
      result: { receiptId: 'r1' }
    })
    // The bytes the owner holds are the file's, and it read only from where the owner held them.
    expect(resumed.digests).toEqual([value.blob])
    expect(reads[before]![0]).toBe(held)
    expect(reads.slice(before).reduce((sum, [start, end]) => sum + end - start, 0)).toBe(size - held)
    // No read took more than one bounded range.
    expect(Math.max(...reads.map(([start, end]) => end - start))).toBeLessThanOrEqual(SEND_READ_BYTES)

    // Sent again after it was accepted: the first receipt, with no bytes and no second call.
    const replayed = { put: 0, held: [] as number[], digests: [] as string[], calls: 0 }
    const after = reads.length
    await expect(sendWithValues([observed], request, sendOver(staging, client, first.caller, replayed, ledger), new AbortController().signal, { item: allowed.item })).resolves.toEqual({
      ok: true,
      result: { receiptId: 'r1' }
    })
    expect(replayed).toMatchObject({ put: 0, calls: 0 })
    expect(reads.length).toBe(after)
  }, 120_000)

  it('ends with the error of the file itself, not a link error, when the file changes while its bytes go', async () => {
    const { client, staging, caller } = pair()
    const dir = mkdtempSync(join(tmpdir(), 'changed-file-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'clip.mov')
    const out = openSync(path, 'w')
    writeSync(out, Buffer.alloc(3 * SEND_READ_BYTES, 5))
    closeSync(out)
    const changed = () => new DomainRpcError('bot_attachment_refused', 'clip.mov changed while it was sent.')
    const value = await valueOfFile(path, changed)
    const range = value.range!
    // The file is cut short once its first range is on the lane.
    const cutting = { ...value, range: async (start: number, end: number) => {
      if (start > 0) rmSync(path)
      return range(start, end)
    } }
    const seen = { put: 0, held: [] as number[], digests: [] as string[], calls: 0 }
    await expect(sendWithValues([cutting], { send: `snd_${'c'.repeat(32)}`, method: 'orchestrator.send' }, sendOver(staging, client, caller, seen), new AbortController().signal)).rejects.toMatchObject({
      code: 'bot_attachment_refused'
    })
    expect(seen).toMatchObject({ put: 1, calls: 0 })
  })
})
