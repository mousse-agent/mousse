/**
 * The bytes of a value sent with a message go on the bulk lane (`stage.put` on `mousse.put`), not as routed calls: the
 * owner writes them through the send's saved state, says how much it holds as it saves, and the caller's wait follows
 * those answers, so a slow link that keeps moving never times out while one that stops does.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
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
import type { EngineConnection } from '../../src/mms/netEngine/session/transport'
import { fakeLink } from './fakeLink'

const cleanups: Array<() => void> = []
const limits = { ...engineLimits() }
afterEach(() => {
  Object.assign(engineLimits(), limits)
  while (cleanups.length) cleanups.pop()!()
})

const P = ROUTED_STAGE_PART_BYTES
const digest = (bytes: Uint8Array) => `blb_${createHash('sha256').update(bytes).digest('hex')}` as never

/** A caller and an owner over an in-memory link; the owner's sends are held by a real `RoutedStaging`. */
function pair(wrap?: (write: StagedWrite) => StagedWrite, options: { stagedWrite?: boolean; unread?: boolean; slowMs?: number } = {}) {
  // One chunk a part, so the saves fall where the test says.
  engineLimits().blobChunkBytes = P
  const caller = newId('node') as NodeId
  const dir = mkdtempSync(join(tmpdir(), 'staged-upload-'))
  const db = new NetDatabase({ profileDir: dir })
  cleanups.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => db.close()
  )
  const staging = new RoutedStaging({
    db,
    blobs: {} as never,
    store: {} as never,
    clock: { now: () => Date.now() },
    readInput: () => new Uint8Array(),
    folder: join(dir, 'staging'),
    limits: { saveBytes: 2 * P }
  })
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
  const client = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined })
  const open = (bytes: Buffer) => {
    const reply = staging.openSend({ send: `snd_${'a'.repeat(32)}`, method: 'orchestrator.send', items: [{ size: bytes.length, blob: digest(bytes) }] }, caller)
    if (!reply.ok) throw new Error(reply.error.code)
    return (reply.result as { items: Array<{ stage: string; received: number }> }).items[0]!
  }
  return { client, staging, caller, open, crossed: link.crossed }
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
    expect(new Set(crossed.map((message) => message.label))).toEqual(new Set(['mousse.put']))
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
