/**
 * Large values are sent ahead of the call that uses them: uploaded as a request artifact of
 * `routed.stage`, held in the blob store within limits, and named in `stagedValues`.
 */
import { createHash } from 'node:crypto'
import { linkSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateRoutedParams } from '../../../../src/mms/bridge/routed/OwnerRoutes'
import { RoutedStaging, partedTransition, type PartedState } from '../../../../src/mms/bridge/routed/staging'
import { uploadInParts, uploadTransition, type StageCall, type UploadState } from '../../../../src/mms/bridge/routed/stager'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { ThreadWorkspaceManager } from '../../../../src/mms/workspace/ThreadWorkspaceManager'
import { ROUTED_METHODS, ROUTED_STAGE_PART_BYTES, ROUTED_STAGE_PARTS_IN_FLIGHT, ROUTED_STAGE_TTL_MS } from '../../../../src/shared/bridge/routed'
import { NetError, newId } from '../../../../src/shared/net'
import { translateNetError } from '../../../../src/mms/bridge/routed/computerErrors'
import { queueFullError } from '../../../../src/mms/net/link/mux'
import { cleanup } from '../hub/fixture'
import { repo, routedOwner, testClock } from './routedFixture'
import { pngData } from '../../../support/imageData'

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

const KIB = 1024
const stageId = (reply: Awaited<ReturnType<Awaited<ReturnType<typeof routedOwner>>['stage']>>) => {
  if (!reply.ok) throw new Error(`stage refused: ${reply.error.code}`)
  return (reply.result as { stage: string }).stage
}

describe('routed.stage', () => {
  it('holds an uploaded value for the call that names it, which puts it back before it checks the call', async () => {
    const { f, ok, thread, stage, staging } = await routedOwner({ staging: {} })
    const path = repo()
    const project = f.mms.projects.openProject(path)
    const t = thread('Saved', project.id, path)
    // A value far over what a request may carry inline.
    const content = `${'line of a long file\n'.repeat(10_000)}`
    expect(Buffer.byteLength(content)).toBeGreaterThan(190 * KIB)

    const reply = await stage(content)
    expect(reply).toMatchObject({ ok: true, result: { bytes: expect.any(Number) } })
    const id = stageId(reply)
    expect(id).toMatch(/^stg_[0-9a-f]{32}$/)
    expect(staging!.count()).toBe(1)

    const saved = await ok('files.write', {
      threadId: t.id,
      path: 'big.txt',
      stagedValues: { content: id }
    })
    expect(saved).toMatchObject({ path: 'big.txt', receiptId: expect.any(String) })
    // The thread's own folder holds it (a thread with a worktree has its own copy of the project).
    expect((await ok('files.read', { threadId: t.id, path: 'big.txt' })).content).toBe(content)
    // A successful call uses the value up, and the bytes it came in are no longer referenced.
    expect(staging!.count()).toBe(0)
    const again = await f
      .caller()
      .rpc(
        'routed.files.write',
        { threadId: t.id, path: 'again.txt', stagedValues: { content: id } },
        { id: newId('rpc'), idem: 'again', deadlineMs: 20_000 }
      )
    expect(again).toMatchObject({ ok: false, error: { code: 'stage_not_found' } })
  }, 120_000)

  it('stages images and a message for a send, which reaches the handler as an inline call would', async () => {
    const { f, ok, thread, stage } = await routedOwner({ staging: {} })
    const t = thread()
    const send = vi
      .spyOn(f.mms.orchestrator, 'send')
      .mockResolvedValue({ message: '', actions: [], runId: 'run-1', accepted: true } as never)
    const images = [{ name: 'shot.png', mimeType: 'image/png', data: pngData(160_000) }]
    const text = 'a long message '.repeat(8000)
    const imagesId = stageId(await stage(images))
    const contentId = stageId(await stage(text))

    await ok('orchestrator.send', {
      threadId: t.id,
      clientRequestId: 'req-staged',
      stagedValues: { content: contentId, images: imagesId }
    })
    expect(send).toHaveBeenCalledTimes(1)
    const input = send.mock.calls[0][0] as { content: string; images: unknown[] }
    expect(input.content).toBe(text)
    expect(input.images).toEqual(images)
  }, 120_000)

  it('keeps a staged value when the call that named it was refused, so it can be tried again', async () => {
    const { call, thread, stage, staging } = await routedOwner({ staging: {} })
    const id = stageId(await stage('kept for the second try'))
    const refused = await call('files.write', {
      threadId: 'no-such-thread',
      path: 'x.txt',
      stagedValues: { content: id }
    })
    expect(refused).toMatchObject({ ok: false, error: { code: 'thread_not_found' } })
    expect(staging!.count()).toBe(1)
    // A value that was never staged is a refusal that says so, not a crash.
    const missing = await call('files.write', {
      threadId: thread().id,
      path: 'x.txt',
      stagedValues: { content: `stg_${'0'.repeat(32)}` }
    })
    expect(missing).toMatchObject({ ok: false, error: { code: 'stage_not_found' } })
  }, 120_000)

  it('refuses a value past its limits as a result, and frees room as values are used or expire', async () => {
    const clock = testClock()
    // One value 300 KiB at most, 500 KiB per computer, 700 KiB in all.
    const { f, stage, staging } = await routedOwner({
      clock,
      staging: { item: 300 * KIB, caller: 500 * KIB, total: 700 * KIB }
    })
    const of = (kib: number) => 'v'.repeat(kib * KIB - 2)
    expect(await stage(of(400))).toMatchObject({ ok: false, error: { code: 'stage_too_large' } })
    expect(staging!.count()).toBe(0)

    const first = stageId(await stage(of(250)))
    expect(staging!.used()).toBeGreaterThan(249 * KIB)
    expect(await stage(of(260))).toMatchObject({ ok: false, error: { code: 'stage_full' } })
    // A refused upload leaves nothing held.
    expect(staging!.count()).toBe(1)

    // Held for an hour from when it was staged, and not a moment longer.
    clock.advance(ROUTED_STAGE_TTL_MS - 1000)
    expect((await staging!.resolve(f.callerNode, [first])).size).toBe(1)
    clock.advance(2000)
    expect(staging!.sweep()).toBe(1)
    expect(staging!.count()).toBe(0)
    await expect(staging!.resolve(f.callerNode, [first])).rejects.toThrow(
      expect.objectContaining({ code: 'stage_not_found' })
    )
    // Room again.
    expect(await stage(of(250))).toMatchObject({ ok: true })
  }, 120_000)

  it('holds no more than the total across computers, whoever staged it', async () => {
    const { f, stage, staging } = await routedOwner({
      staging: { item: 400 * KIB, caller: 10 * 1024 * KIB, total: 600 * KIB }
    })
    const of = (kib: number) => 'w'.repeat(kib * KIB - 2)
    // Another computer already holds 350 KiB of the total.
    f.targetDb.database
      .prepare('INSERT INTO routed_stage VALUES(?,?,?,?,?,?,?)')
      .run('stg_' + 'a'.repeat(32), newId('node'), 'strm', 'evnt', 'blb_x', 350 * KIB, Date.now())
    expect(staging!.used()).toBe(350 * KIB)
    expect(await stage(of(300))).toMatchObject({ ok: false, error: { code: 'stage_full' } })
    expect(await stage(of(200))).toMatchObject({ ok: true })
  }, 120_000)

  it('keeps the uploaded bytes in the blob store while the value is held and lets them go when it is used', async () => {
    const { f, upload, staging } = await routedOwner({ staging: {} })
    const { id, ref } = await upload(Buffer.from(JSON.stringify('held in the blob store')))
    const reply = (await f
      .caller()
      .rpc('routed.stage', { input: ref }, { id, idem: `stage-${id}`, deadlineMs: 20_000 })) as {
      ok: true
      result: { stage: string }
    }
    expect(f.targetBlobs.has(ref.blob)).toBe(true)
    expect(f.targetBlobs.isReferenced(ref.blob, ref.stream)).toBe(true)
    staging!.consume([reply.result.stage])
    expect(staging!.count()).toBe(0)
    expect(f.targetBlobs.isReferenced(ref.blob, ref.stream)).toBe(false)
  }, 120_000)

  it('lets one call use a staged value at a time, and gives it back to a call that did not use it', async () => {
    const { f, ok, call, thread, stage, staging } = await routedOwner({ staging: {} })
    const path = repo()
    const project = f.mms.projects.openProject(path)
    const t = thread('Saved', project.id, path)
    const id = stageId(await stage('same text, sent once'))

    // Two calls name the same value at once: one uses it, the other is told it is in use. (Two large saves at once are
    // refused earlier, one at a time per computer, so this is a queued message.)
    const [first, second] = await Promise.all([
      call('queue.enqueue', { threadId: t.id, stagedValues: { content: id } }),
      call('queue.enqueue', { threadId: t.id, stagedValues: { content: id } })
    ])
    const replies = [first, second]
    expect(replies.filter((reply) => reply.ok)).toHaveLength(1)
    const refused = replies.find((reply) => !reply.ok)!
    expect(refused).toMatchObject({
      ok: false,
      error: { code: expect.stringMatching(/^(stage_in_use|stage_not_found)$/) }
    })
    expect(staging!.count()).toBe(0)

    // A call that is refused before it uses the value gives it back, and the next call can use it.
    const again = stageId(await stage('second value'))
    expect(
      await call('files.write', {
        threadId: 'nothing',
        path: 'x.txt',
        stagedValues: { content: again }
      })
    ).toMatchObject({ ok: false, error: { code: 'thread_not_found' } })
    expect(staging!.count()).toBe(1)
    expect(
      await ok('files.write', {
        threadId: t.id,
        path: 'three.txt',
        stagedValues: { content: again }
      })
    ).toMatchObject({ path: 'three.txt' })
    expect(staging!.count()).toBe(0)
  }, 120_000)

  it('refuses a claim on a value that is in use, without reading it again', async () => {
    const { f, stage, staging } = await routedOwner({ staging: {} })
    const id = stageId(await stage('big'))
    const held = await staging!.resolve(f.callerNode, [id])
    expect(held.get(id)!.toString()).toBe('"big"')
    await expect(staging!.resolve(f.callerNode, [id])).rejects.toThrow(
      expect.objectContaining({ code: 'stage_in_use' })
    )
    staging!.release([id])
    expect((await staging!.resolve(f.callerNode, [id])).size).toBe(1)
  }, 120_000)

  it('looks for expired values when it starts and on a timer, not only when someone stages again', async () => {
    const clock = testClock()
    const { f, stage, staging } = await routedOwner({ clock, staging: { sweepMs: 20 } })
    stageId(await stage('one'))
    stageId(await stage('two'))
    expect(staging!.count()).toBe(2)
    // At start: values left from before are dropped once they are older than their hour.
    clock.advance(ROUTED_STAGE_TTL_MS + 1000)
    const stop = staging!.start()
    expect(staging!.count()).toBe(0)
    // On a timer: a value that expires later goes without any call.
    stageId(await stage('three'))
    expect(staging!.count()).toBe(1)
    clock.advance(ROUTED_STAGE_TTL_MS + 1000)
    await vi.waitFor(() => expect(staging!.count()).toBe(0), { timeout: 5000 })
    stop()
    void f
  }, 120_000)

  it('saves a staged file over 512 KiB, which is what staging is for, up to what staging holds', async () => {
    const { f, ok, thread, stage, staging } = await routedOwner({ staging: {} })
    const path = repo()
    const project = f.mms.projects.openProject(path)
    const t = thread('Saved', project.id, path)
    // The editor opens files of at most 512 KiB but can save more; a save from another computer is not cut at that size.
    const content = 'y'.repeat(600 * KIB)
    const id = stageId(await stage(content))
    expect(
      await ok('files.write', { threadId: t.id, path: 'big.txt', stagedValues: { content: id } })
    ).toMatchObject({
      path: 'big.txt',
      receiptId: expect.any(String)
    })
    expect(staging!.count()).toBe(0)
    const worktree = new ThreadWorkspaceManager(f.mms.threads.getThreadDir(t.id)).load()!
      .worktreePath
    expect(readFileSync(join(worktree, 'big.txt'), 'utf8')).toBe(content)
  }, 120_000)

  it('saves a file of several megabytes sent staged', async () => {
    const { f, ok, thread, stage } = await routedOwner({ staging: {} })
    const path = repo()
    const project = f.mms.projects.openProject(path)
    const t = thread('Saved', project.id, path)
    const content = `${'a line of text that repeats\n'.repeat(150_000)}`
    expect(Buffer.byteLength(content)).toBeGreaterThan(4 * 1024 * KIB)
    await ok('files.write', {
      threadId: t.id,
      path: 'huge.txt',
      stagedValues: { content: stageId(await stage(content)) }
    })
    const worktree = new ThreadWorkspaceManager(f.mms.threads.getThreadDir(t.id)).load()!
      .worktreePath
    expect(statSync(join(worktree, 'huge.txt')).size).toBe(Buffer.byteLength(content))
  }, 120_000)

  it('drops what a device has staged or is waiting to fetch when it is blocked here', async () => {
    const { f, stage, staging, thread, raw, routes, policy } = await routedOwner({ staging: {} })
    stageId(await stage('staged before the block'))
    const t = thread()
    f.mms.orchestrator.getOrCreateSession(t.id).messages = [
      {
        id: 'm-0',
        role: 'user',
        content: 'z'.repeat(200 * KIB),
        timestamp: new Date().toISOString()
      }
    ] as never
    expect(await raw('thread.snapshot', { threadId: t.id })).toMatchObject({
      paged: expect.any(Object)
    })
    expect(staging!.count(f.callerNode)).toBe(1)
    expect(routes.pages.heldCount(f.callerNode)).toBe(1)

    policy.set(f.callerNode, { blocked: true })
    expect(staging!.count(f.callerNode)).toBe(0)
    expect(routes.pages.heldCount(f.callerNode)).toBe(0)
    // Closing the routes ends the watch: a later block changes nothing here.
    routes.close()
    policy.set(f.callerNode, { blocked: false })
  }, 120_000)

  it("never gives one computer another's value, and drops what a computer staged when it goes", async () => {
    const { f, stage, staging, call, thread } = await routedOwner({ staging: {} })
    const mine = stageId(await stage('mine'))
    const other = newId('node')
    const theirs = 'stg_' + 'b'.repeat(32)
    f.targetDb.database
      .prepare('INSERT INTO routed_stage VALUES(?,?,?,?,?,?,?)')
      .run(theirs, other, 'strm', 'evnt', 'blb_x', 10, Date.now())
    expect(
      await call('files.write', {
        threadId: thread().id,
        path: 'x',
        stagedValues: { content: theirs }
      })
    ).toMatchObject({
      ok: false,
      error: { code: 'stage_not_found' }
    })
    await expect(staging!.resolve(other, [mine])).rejects.toThrow(
      expect.objectContaining({ code: 'stage_not_found' })
    )
    staging!.dropCaller(f.callerNode)
    expect(staging!.count(f.callerNode)).toBe(0)
    expect(staging!.count(other)).toBe(1)
  }, 120_000)
})

describe('routed.stage.part', () => {
  type Owner = Awaited<ReturnType<typeof routedOwner>>
  const part = async (f: Owner['f'], params: Record<string, unknown>) => {
    const id = newId('rpc')
    return (await f.caller().rpc('routed.stage.part', params, { id, idem: `part-${id}`, deadlineMs: 20_000 })) as {
      ok: boolean
      result?: { stage: string; received: number }
      error?: { code: string }
    }
  }
  const digest = (bytes: Buffer) => `blb_${createHash('sha256').update(bytes).digest('hex')}`

  it('puts a value together from its parts, which a send then uses like a value staged whole', async () => {
    const { f, ok, thread, staging } = await routedOwner({ staging: {} })
    const t = thread()
    const send = vi
      .spyOn(f.mms.orchestrator, 'send')
      .mockResolvedValue({ message: '', actions: [], runId: 'run-1', accepted: true } as never)
    const images = [{ name: 'shot.png', mimeType: 'image/png', data: pngData(80_000) }]
    const bytes = Buffer.from(JSON.stringify(images))
    let stage: string | undefined
    for (let offset = 0; offset < bytes.length; ) {
      const data = bytes.subarray(offset, offset + ROUTED_STAGE_PART_BYTES)
      const reply = await part(f, {
        offset,
        dataB64: data.toString('base64'),
        ...(stage ? { stage } : { size: bytes.length, blob: digest(bytes) })
      })
      expect(reply).toMatchObject({ ok: true, result: { received: offset + data.length } })
      stage = reply.result!.stage
      offset += data.length
      // A value still arriving can't be used yet.
      if (offset < bytes.length)
        await expect(staging!.resolve(f.callerNode, [stage!])).rejects.toThrow(expect.objectContaining({ code: 'stage_not_found' }))
    }
    expect(stage).toMatch(/^stg_[0-9a-f]{32}$/)

    await ok('orchestrator.send', { threadId: t.id, content: 'look', clientRequestId: 'req-parts', stagedValues: { images: stage } })
    expect((send.mock.calls[0][0] as { images: unknown[] }).images).toEqual(images)
    // Used up by the call that named it.
    expect(staging!.count()).toBe(0)
  }, 120_000)

  it('refuses a part that does not fit its value and keeps what it holds; drops bytes that do not match; refuses a value past its limits', async () => {
    const { f, staging } = await routedOwner({ staging: { item: 400 * KIB } })
    const P = ROUTED_STAGE_PART_BYTES
    const bytes = Buffer.alloc(10 * P + 100, 5)
    const opened = await f.caller().rpc('routed.stage.open', { size: bytes.length, blob: digest(bytes) }, { id: newId('rpc'), idem: 'open-fit', deadlineMs: 20_000 })
    expect(opened).toMatchObject({ ok: true, result: { received: 0 } })
    const stage = (opened as { result: { stage: string } }).result.stage
    // Counted at its whole size from when it is opened.
    expect(staging!.used(f.callerNode)).toBe(bytes.length)
    const at = (offset: number, end = offset + P) => ({ stage, offset, dataB64: bytes.subarray(offset, end).toString('base64') })
    const rows: Array<[string, Record<string, unknown>]> = [
      ['not on a part boundary', at(P + 1)],
      ['a short part that is not the last', at(P, P + 100)],
      ['past the parts taken ahead', at(8 * P)],
      ['past the end of the value', { stage, offset: 10 * P, dataB64: Buffer.alloc(200).toString('base64') }]
    ]
    for (const [name, params] of rows)
      expect({ name, reply: await part(f, params) }).toMatchObject({ name, reply: { ok: false, error: { code: 'stage_bad_part' } } })
    expect(await part(f, at(0))).toMatchObject({ ok: true, result: { received: P } })
    expect(staging!.count(f.callerNode)).toBe(1)

    const small = Buffer.from('not what the digest says')
    const damaged = await part(f, { offset: 0, dataB64: small.toString('base64'), size: small.length, blob: digest(Buffer.from('other')) })
    expect(damaged).toMatchObject({ ok: false, error: { code: 'stage_corrupt' } })
    expect(staging!.count(f.callerNode)).toBe(1)
    expect(await part(f, { offset: 0, dataB64: small.toString('base64'), size: 401 * KIB, blob: digest(small) })).toMatchObject({
      ok: false,
      error: { code: 'stage_too_large' }
    })
  }, 120_000)

  it('keeps what it received across a restart, and the same value opened again goes on from there', async () => {
    const { f, staging, stagingFolder } = await routedOwner({ staging: {} })
    const P = ROUTED_STAGE_PART_BYTES
    const bytes = Buffer.from(Array.from({ length: 6 * P + 500 }, (_, i) => i % 251))
    const value = { size: bytes.length, blob: digest(bytes) as never }
    const at = (stage: string, offset: number) => ({ stage, offset, data: bytes.subarray(offset, offset + P) })
    const opened = staging!.openParts(value, f.callerNode) as { ok: true; result: { stage: string; received: number } }
    const { stage } = opened.result
    // Parts 0, 2 and 1 arrive (out of order), then 4 ahead of the gap at 3.
    for (const offset of [0, 2 * P, P, 4 * P]) expect((await staging!.stagePart(at(stage, offset), f.callerNode)).ok).toBe(true)
    expect(await staging!.stagePart(at(stage, 4 * P), f.callerNode)).toMatchObject({ ok: true, result: { received: 3 * P } })
    expect(statSync(join(stagingFolder!, stage)).size).toBe(5 * P)

    // The owner restarts: what it held in order is kept, the part that came ahead is not.
    const restarted = new RoutedStaging({
      db: f.targetDb,
      blobs: f.targetBlobs,
      store: f.targetStore,
      clock: { now: () => Date.now() },
      readInput: () => new Uint8Array(),
      folder: stagingFolder!
    })
    // The caller restarted too: it has only the value, and opens it again.
    expect(restarted.openParts(value, f.callerNode)).toMatchObject({ ok: true, result: { stage, received: 3 * P } })
    expect(statSync(join(stagingFolder!, stage)).size).toBe(3 * P)
    for (const offset of [3 * P, 4 * P, 5 * P, 6 * P])
      expect((await restarted.stagePart(at(stage, offset), f.callerNode)).ok).toBe(true)
    expect(await restarted.stagePart(at(stage, 6 * P), f.callerNode)).toMatchObject({ ok: true, result: { received: bytes.length, bytes: bytes.length } })
    // The digest of what was held was built from the file once after the restart, and the last part needed no re-read.
    expect(restarted.prefixReads).toBe(1)
    expect((await restarted.resolve(f.callerNode, [stage])).get(stage)!.equals(bytes)).toBe(true)

    // A file gone with its record still there is not held, and the same value starts again from nothing.
    const other = Buffer.alloc(P + 10, 7)
    const lost = (restarted.openParts({ size: other.length, blob: digest(other) as never }, f.callerNode) as { result: { stage: string } }).result.stage
    await restarted.stagePart({ stage: lost, offset: 0, data: other.subarray(0, P) }, f.callerNode)
    rmSync(join(stagingFolder!, lost))
    const again = new RoutedStaging({ ...{ db: f.targetDb, blobs: f.targetBlobs, store: f.targetStore }, clock: { now: () => Date.now() }, readInput: () => new Uint8Array(), folder: stagingFolder! })
    expect(again.openParts({ size: other.length, blob: digest(other) as never }, f.callerNode)).toMatchObject({ ok: true, result: { received: 0 } })
  }, 120_000)

  it('never changes a staged file a message holds a link to: the value is not held after a restart, and the copy keeps its bytes', async () => {
    const { f, staging, stagingFolder } = await routedOwner({ staging: {} })
    const P = ROUTED_STAGE_PART_BYTES
    const bytes = Buffer.from(Array.from({ length: 3 * P + 500 }, (_, i) => i % 251))
    const value = { size: bytes.length, blob: digest(bytes) as never }
    const { stage } = (staging!.openParts(value, f.callerNode) as { ok: true; result: { stage: string } }).result
    // Part 0 is held; part 2 came ahead, so the file is longer than what is held and a restart would cut it back.
    for (const offset of [0, 2 * P]) await staging!.stagePart({ stage, offset, data: bytes.subarray(offset, offset + P) }, f.callerNode)
    const linked = join(stagingFolder!, '..', `kept-${stage}`)
    linkSync(join(stagingFolder!, stage), linked)
    const before = readFileSync(linked)
    expect(before.length).toBe(3 * P)

    const restarted = new RoutedStaging({ db: f.targetDb, blobs: f.targetBlobs, store: f.targetStore, clock: { now: () => Date.now() }, readInput: () => new Uint8Array(), folder: stagingFolder! })
    expect(restarted.openParts(value, f.callerNode)).toMatchObject({ ok: true, result: { received: 0 } })
    expect(readFileSync(linked).equals(before)).toBe(true)
    expect(statSync(linked).nlink).toBe(1)
  }, 120_000)

  it('lets two sends of the same value share it: each may use it once, and it goes after the last', async () => {
    const { f, staging } = await routedOwner({ staging: {} })
    const bytes = Buffer.from('"the same picture, sent to two threads"')
    const value = { size: bytes.length, blob: digest(bytes) as never }
    const first = (staging!.openParts(value, f.callerNode) as { result: { stage: string } }).result.stage
    expect(await staging!.stagePart({ stage: first, offset: 0, data: bytes }, f.callerNode)).toMatchObject({ result: { received: bytes.length } })
    // The second send finds it complete.
    expect(staging!.openParts(value, f.callerNode)).toMatchObject({ result: { stage: first, received: bytes.length } })
    expect(staging!.used(f.callerNode)).toBe(bytes.length)
    staging!.resolve(f.callerNode, [first])
    staging!.resolve(f.callerNode, [first])
    await expect(staging!.resolve(f.callerNode, [first])).rejects.toThrow(expect.objectContaining({ code: 'stage_in_use' }))
    staging!.consume([first])
    expect(staging!.count(f.callerNode)).toBe(1)
    staging!.consume([first])
    expect(staging!.count(f.callerNode)).toBe(0)
    // Once used up, the same value starts again from nothing.
    expect(staging!.openParts(value, f.callerNode)).toMatchObject({ result: { received: 0 } })
  }, 120_000)
})

describe('a value sent a part at a time by the caller', () => {
  const P = ROUTED_STAGE_PART_BYTES
  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      // As the real call does: one made after the caller gave up is refused at once.
      if (signal.aborted) return reject(signal.reason)
      const timer = setTimeout(resolve, ms)
      signal.addEventListener('abort', () => (clearTimeout(timer), reject(signal.reason)), { once: true })
    })
  /** The caller's side, talking to a real owner's staging, with each part's answer held back `delayMs`. */
  const link = (staging: RoutedStaging, node: Parameters<RoutedStaging['openParts']>[1], delayMs = 0) => {
    const seen = { inFlight: 0, most: 0, offsets: [] as number[] }
    const call: StageCall = async (method, params, { signal }) => {
      if (method === 'stage.open') return staging.openParts(params as never, node)
      const { stage, offset, dataB64 } = params as { stage: string; offset: number; dataB64: string }
      seen.offsets.push(offset)
      seen.inFlight += 1
      seen.most = Math.max(seen.most, seen.inFlight)
      try {
        await sleep(delayMs, signal)
        return staging.stagePart({ stage, offset, data: Buffer.from(dataB64, 'base64') }, node)
      } finally {
        seen.inFlight -= 1
      }
    }
    return { call, seen }
  }
  const stalled = () => new Error('stalled')
  const studio = { node: 'nod_studio' as never, name: 'Studio' }

  it('sends a part again while this computer\'s link has no room for it, and says it was busy if it never goes', async () => {
    const { f, staging } = await routedOwner({ staging: {} })
    const value = 'x'.repeat(12 * P)
    const { call } = link(staging!, f.callerNode)
    // Every part is refused twice before it goes, as a full queue on a link that other calls share refuses it, having
    // sent nothing, and as the routed client passes that on. It goes again as the same request.
    const keys = new Map<number, string[]>()
    const busy = () => translateNetError(queueFullError(), studio, 'stage.part')!
    const crowded: StageCall = async (method, params, options) => {
      const offset = (params as { offset?: number }).offset ?? -1
      const tried = keys.get(offset) ?? []
      keys.set(offset, [...tried, options.idem])
      if (method === 'stage.part' && tried.length < 2) throw busy()
      return call(method, params, options)
    }
    const stage = await uploadInParts(crowded, value, { signal: new AbortController().signal, stallMs: 5_000, stalled })
    expect((await staging!.resolve(f.callerNode, [stage])).get(stage)!.toString()).toBe(JSON.stringify(value))
    const parts = [...keys.entries()].filter(([offset]) => offset >= 0)
    expect(parts.length).toBe(Math.ceil(JSON.stringify(value).length / P))
    for (const [, idems] of parts) expect(idems.length === 3 && new Set(idems).size === 1).toBe(true)

    // Busy until the upload stops moving: it ends as busy, not as a generic stall, after trying again meanwhile.
    let tries = 0
    const always: StageCall = async (method, params, options) => {
      if (method !== 'stage.part') return call(method, params, options)
      tries += 1
      throw busy()
    }
    await expect(
      uploadInParts(always, 'y'.repeat(4 * P), { signal: new AbortController().signal, stallMs: 300, stalled })
    ).rejects.toMatchObject({ code: 'rate_limited' })
    expect(tries).toBeGreaterThan(4)
  }, 120_000)

  it('ends at once when the other computer is busy: its link already waited for it', async () => {
    const { f, staging } = await routedOwner({ staging: {} })
    const { call } = link(staging!, f.callerNode)
    let tries = 0
    const owner: StageCall = async (method, params, options) => {
      if (method !== 'stage.part') return call(method, params, options)
      tries += 1
      throw translateNetError(new NetError('rate_limited'), studio, 'stage.part')!
    }
    await expect(
      uploadInParts(owner, 'z'.repeat(2 * P), { signal: new AbortController().signal, stallMs: 120_000, stalled, window: 1 })
    ).rejects.toMatchObject({ code: 'rate_limited' })
    expect(tries).toBe(1)
  }, 120_000)

  it('keeps several parts in flight, and a slow link that keeps moving gets there however long it takes in all', async () => {
    const { f, staging } = await routedOwner({ staging: {} })
    const value = 'x'.repeat(40 * P)
    const { call, seen } = link(staging!, f.callerNode, 60)
    const started = Date.now()
    const stage = await uploadInParts(call, value, { signal: new AbortController().signal, stallMs: 250, stalled })
    // Ten rounds of four parts, each answered after 60 ms: longer in all than the upload may go without progress.
    expect(Date.now() - started).toBeGreaterThan(250)
    expect(seen.most).toBe(ROUTED_STAGE_PARTS_IN_FLIGHT)
    expect((await staging!.resolve(f.callerNode, [stage])).get(stage)!.toString()).toBe(JSON.stringify(value))
  }, 120_000)

  it('ends when the owner stops taking parts for the stall time, not before', async () => {
    const { f, staging } = await routedOwner({ staging: {} })
    const { call } = link(staging!, f.callerNode, 60_000)
    const started = Date.now()
    await expect(uploadInParts(call, 'y'.repeat(3 * P), { signal: new AbortController().signal, stallMs: 300, stalled })).rejects.toThrow('stalled')
    expect(Date.now() - started).toBeGreaterThanOrEqual(290)
  }, 120_000)

  it('goes on from what the owner holds after the caller lost its own progress', async () => {
    const { f, staging } = await routedOwner({ staging: {} })
    const value = 'z'.repeat(20 * P)
    const cut = new AbortController()
    const first = link(staging!, f.callerNode, 5)
    const once: StageCall = async (method, params, options) => {
      const reply = await first.call(method, params, options)
      // The caller goes away once the owner holds eight parts in order.
      if (reply.ok && ((reply.result as { received: number }).received ?? 0) >= 8 * P) cut.abort()
      return reply
    }
    await expect(uploadInParts(once, value, { signal: cut.signal, stallMs: 5_000, stalled })).rejects.toBeTruthy()
    const held = (staging!.openParts({ size: Buffer.byteLength(JSON.stringify(value)), blob: `blb_${createHash('sha256').update(JSON.stringify(value)).digest('hex')}` as never }, f.callerNode) as { result: { received: number } }).result.received
    expect(held).toBeGreaterThanOrEqual(8 * P)

    // A new run of the caller sends the same value: nothing the owner holds goes again.
    const second = link(staging!, f.callerNode)
    const stage = await uploadInParts(second.call, value, { signal: new AbortController().signal, stallMs: 5_000, stalled })
    expect(Math.min(...second.seen.offsets)).toBeGreaterThanOrEqual(held)
    expect((await staging!.resolve(f.callerNode, [stage])).get(stage)!.toString()).toBe(JSON.stringify(value))
  }, 120_000)
})

describe('the state of a value sent a part at a time', () => {
  const P = ROUTED_STAGE_PART_BYTES
  const size = 3 * P + 10
  const receiving = (received: number): PartedState => ({ kind: 'receiving', received })
  // Every state, against every kind of event, and where it goes.
  const rows: Array<[string, PartedState, Parameters<typeof partedTransition>[1], PartedState]> = [
    ['receiving: more bytes held in order', receiving(P), { kind: 'held', received: 2 * P }, receiving(2 * P)],
    ['receiving: no more held than before (a part sent again)', receiving(2 * P), { kind: 'held', received: P }, receiving(2 * P)],
    ['receiving: the last byte in, matching', receiving(3 * P), { kind: 'held', received: size, matches: true }, { kind: 'complete' }],
    ['receiving: the last byte in, not matching', receiving(3 * P), { kind: 'held', received: size, matches: false }, { kind: 'failed', reason: 'damaged' }],
    ['receiving: file as long as what is held', receiving(2 * P), { kind: 'found', size: 2 * P }, receiving(2 * P)],
    ['receiving: file longer (parts that came ahead)', receiving(P), { kind: 'found', size: 3 * P }, receiving(P)],
    ['receiving: file shorter, mid-part', receiving(2 * P), { kind: 'found', size: P + 7 }, receiving(P)],
    ['receiving: file gone', receiving(P), { kind: 'found', size: undefined }, { kind: 'failed', reason: 'lost' }],
    ['complete: a part sent again', { kind: 'complete' }, { kind: 'held', received: P }, { kind: 'complete' }],
    ['complete: file whole', { kind: 'complete' }, { kind: 'found', size }, { kind: 'complete' }],
    ['complete: file shorter', { kind: 'complete' }, { kind: 'found', size: 2 * P + 1 }, receiving(2 * P)],
    ['complete: file gone', { kind: 'complete' }, { kind: 'found', size: undefined }, { kind: 'failed', reason: 'lost' }],
    ['failed: more bytes', { kind: 'failed', reason: 'damaged' }, { kind: 'held', received: size, matches: true }, { kind: 'failed', reason: 'damaged' }],
    ['failed: file found', { kind: 'failed', reason: 'lost' }, { kind: 'found', size }, { kind: 'failed', reason: 'lost' }]
  ]
  it.each(rows)('%s', (_name, from, event, to) => {
    expect(partedTransition(from, event, size)).toEqual(to)
  })

  it('is saved with the value, so a restart reads the same state back', async () => {
    const { f, staging, stagingFolder } = await routedOwner({ staging: {} })
    const bytes = Buffer.alloc(P + 5, 3)
    const blob = `blb_${createHash('sha256').update(bytes).digest('hex')}` as never
    const stage = (staging!.openParts({ size: bytes.length, blob }, f.callerNode) as { result: { stage: string } }).result.stage
    await staging!.stagePart({ stage, offset: P, data: bytes.subarray(P) }, f.callerNode)
    await staging!.stagePart({ stage, offset: 0, data: bytes.subarray(0, P) }, f.callerNode)
    const restarted = new RoutedStaging({
      db: f.targetDb,
      blobs: f.targetBlobs,
      store: f.targetStore,
      clock: { now: () => Date.now() },
      readInput: () => new Uint8Array(),
      folder: stagingFolder!
    })
    expect(restarted.openParts({ size: bytes.length, blob }, f.callerNode)).toMatchObject({
      result: { stage, received: bytes.length, bytes: bytes.length }
    })
    expect(f.targetDb.database.prepare('SELECT state, received, reason FROM routed_stage_part WHERE id=?').get(stage)).toMatchObject({
      state: 'complete',
      received: bytes.length,
      reason: null
    })
  }, 120_000)
})

describe('the state of an upload on the caller', () => {
  const size = 100
  const sending = (held: number, more: Partial<Extract<UploadState, { kind: 'sending' }>> = {}): UploadState => ({
    kind: 'sending',
    attempt: 0,
    stage: 'stg_1',
    held,
    round: 0,
    roundFrom: 0,
    ...more
  })
  const notHeld = new DomainRpcError('stage_not_found', 'gone')
  const full = new DomainRpcError('stage_full', 'full')
  const rows: Array<[string, UploadState, Parameters<typeof uploadTransition>[1], UploadState | 'failed']> = [
    ['opening: the owner holds part of it', { kind: 'opening', attempt: 0 }, { kind: 'opened', stage: 'stg_1', received: 40 }, sending(40, { roundFrom: 40 })],
    ['opening: the owner holds all of it', { kind: 'opening', attempt: 0 }, { kind: 'opened', stage: 'stg_1', received: 100 }, { kind: 'complete', stage: 'stg_1' }],
    ['opening: refused', { kind: 'opening', attempt: 0 }, { kind: 'refused', error: full }, 'failed'],
    ['opening: a part answer belongs to no opening', { kind: 'opening', attempt: 1 }, { kind: 'held', received: 50 }, { kind: 'opening', attempt: 1 }],
    ['sending: more held', sending(10), { kind: 'held', received: 30 }, sending(30)],
    ['sending: a late answer saying less', sending(30), { kind: 'held', received: 10 }, sending(30)],
    ['sending: all held', sending(90), { kind: 'held', received: 100 }, { kind: 'complete', stage: 'stg_1' }],
    ['sending: a pass that got further', sending(60, { roundFrom: 20 }), { kind: 'passed' }, sending(60, { round: 1, roundFrom: 60 })],
    ['sending: a pass that got nowhere', sending(60, { roundFrom: 60 }), { kind: 'passed' }, 'failed'],
    ['sending: the owner no longer holds it', sending(60), { kind: 'refused', error: notHeld }, { kind: 'opening', attempt: 1 }],
    ['sending: no longer held after opening once more', sending(60, { attempt: 1 }), { kind: 'refused', error: notHeld }, 'failed'],
    ['sending: refused otherwise (link, stall, cancel)', sending(60), { kind: 'refused', error: new Error('stalled') }, 'failed'],
    ['complete: anything', { kind: 'complete', stage: 'stg_1' }, { kind: 'refused', error: full }, { kind: 'complete', stage: 'stg_1' }]
  ]
  it.each(rows)('%s', (_name, from, event, to) => {
    const next = uploadTransition(from, event, size)
    if (to === 'failed') expect(next.kind).toBe('failed')
    else expect(next).toEqual(to)
  })
})

describe('the staged key of a call', () => {
  const row = ROUTED_METHODS['files.write']
  const base = { threadId: 't', path: 'a.txt' }
  const id = 'stg_' + 'c'.repeat(32)

  it('stands for a required value, and for no value the row does not name', () => {
    expect(() =>
      validateRoutedParams('files.write', row, { ...base, stagedValues: { content: id } })
    ).not.toThrow()
    // Staged and inline at once, or a value the row cannot stage, or something that is not an id.
    for (const bad of [
      { ...base, content: 'x', stagedValues: { content: id } },
      { ...base, stagedValues: { path: id } },
      { ...base, stagedValues: { threadId: id, content: id } },
      { ...base, stagedValues: { content: 'stg_short' } },
      { ...base, stagedValues: { content: 7 } },
      { ...base, stagedValues: {} },
      { ...base, stagedValues: [id] },
      { ...base, stagedValues: id }
    ])
      expect(() => validateRoutedParams('files.write', row, bad), JSON.stringify(bad)).toThrow(
        expect.objectContaining({ code: 'bad_request' })
      )
    // A row that stages nothing does not take the key at all.
    expect(() =>
      validateRoutedParams('threads.rename', ROUTED_METHODS['threads.rename'], {
        threadId: 't',
        name: 'n',
        stagedValues: { name: id }
      })
    ).toThrow(expect.objectContaining({ code: 'bad_request' }))
    // The value is still required: neither inline nor staged is refused.
    expect(() => validateRoutedParams('files.write', row, base)).toThrow(
      expect.objectContaining({ code: 'bad_request' })
    )
  })

  it('is refused over the wire when the owner offers no staging', async () => {
    const { call, thread } = await routedOwner()
    expect(
      await call('files.write', { threadId: thread().id, path: 'x', stagedValues: { content: id } })
    ).toMatchObject({ ok: false, error: { code: 'stage_unavailable' } })
  }, 120_000)
})

describe('a send with a value of no bytes', () => {
  const EMPTY = `blb_${createHash('sha256').digest('hex')}` as never
  const send = (blob: never) => ({ send: `snd_${'e'.repeat(32)}`, method: 'orchestrator.send', items: [{ size: 0, blob }] })

  it('holds it complete once its digest is the empty one, across a restart, and the call uses it once', async () => {
    const { f, staging, stagingFolder } = await routedOwner({ staging: {} })
    const opened = staging!.openSend(send(EMPTY), f.callerNode) as { ok: true; result: { state: string; items: Array<{ stage: string; received: number }> } }
    expect(opened.result).toMatchObject({ state: 'complete', items: [{ received: 0 }] })
    const { stage } = opened.result.items[0]!
    const restarted = new RoutedStaging({ db: f.targetDb, blobs: f.targetBlobs, store: f.targetStore, clock: { now: () => Date.now() }, readInput: () => new Uint8Array(), folder: stagingFolder! })
    expect(restarted.openSend(send(EMPTY), f.callerNode)).toMatchObject({ ok: true, result: { state: 'complete', items: [{ stage, received: 0 }] } })
    const paths = await restarted.claimFiles(f.callerNode, [stage], 'orchestrator.send')
    expect(statSync(paths.get(stage)!).size).toBe(0)
    restarted.consume([stage])
    // The same send again is answered as accepted, with nothing held.
    expect(restarted.openSend(send(EMPTY), f.callerNode)).toMatchObject({ ok: true, result: { state: 'accepted' } })
    expect(restarted.count(f.callerNode)).toBe(0)
  }, 120_000)

  it('is refused, with nothing held, under any other digest', async () => {
    const { f, staging } = await routedOwner({ staging: {} })
    const other = `blb_${createHash('sha256').update('x').digest('hex')}` as never
    expect(staging!.openRefusal(send(other), f.callerNode)).toMatchObject({ ok: false, error: { code: 'stage_corrupt' } })
    expect(staging!.openSend(send(other), f.callerNode)).toMatchObject({ ok: false, error: { code: 'stage_corrupt' } })
    expect(staging!.count(f.callerNode)).toBe(0)
  }, 120_000)
})
