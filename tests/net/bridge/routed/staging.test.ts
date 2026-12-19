/**
 * Large values arrive in resumable parts and are named by id in the call’s `stagedValues`.
 */
import { createHash } from 'node:crypto'
import { linkSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateRoutedParams } from '../../../../src/mms/bridge/routed/OwnerRoutes'
import { RoutedStaging } from '../../../../src/mms/bridge/routed/staging'
import { ROUTED_METHODS, ROUTED_STAGE_PART_BYTES } from '../../../../src/shared/bridge/routed'
import { newId } from '../../../../src/shared/net'
import { cleanup } from '../hub/fixture'
import { repo, routedOwner } from './routedFixture'

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

const KIB = 1024
const stageId = (reply: Awaited<ReturnType<Awaited<ReturnType<typeof routedOwner>>['stage']>>) => {
  if (!reply.ok) throw new Error(`stage refused: ${reply.error.code}`)
  return (reply.result as { stage: string }).stage
}

describe('using staged values', () => {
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
    // A successful call uses the value up, and releases its storage.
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
    const open = (size: number, blob: string) => {
      const id = newId('rpc')
      return f.caller().rpc('routed.stage.open', { size, blob }, { id, idem: id, deadlineMs: 20_000 }) as Promise<{ result: { stage: string } }>
    }
    const wrongDigest = await open(small.length, digest(Buffer.from('other')))
    const damaged = await part(f, { stage: wrongDigest.result.stage, offset: 0, dataB64: small.toString('base64') })
    expect(damaged).toMatchObject({ ok: false, error: { code: 'stage_corrupt' } })
    expect(staging!.count(f.callerNode)).toBe(1)
    expect(await open(401 * KIB, digest(small))).toMatchObject({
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
    const again = new RoutedStaging({ ...{ db: f.targetDb, blobs: f.targetBlobs, store: f.targetStore }, clock: { now: () => Date.now() }, folder: stagingFolder! })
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

    const restarted = new RoutedStaging({ db: f.targetDb, blobs: f.targetBlobs, store: f.targetStore, clock: { now: () => Date.now() }, folder: stagingFolder! })
    expect(restarted.openParts(value, f.callerNode)).toMatchObject({ ok: true, result: { received: 0 } })
    expect(readFileSync(linked).equals(before)).toBe(true)
    expect(statSync(linked).nlink).toBe(1)
  }, 120_000)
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
})

describe('a send with a value of no bytes', () => {
  const EMPTY = `blb_${createHash('sha256').digest('hex')}` as never
  const send = (blob: never) => ({ send: `snd_${'e'.repeat(32)}`, method: 'orchestrator.send', items: [{ size: 0, blob }] })

  it('is refused, with nothing held, under any other digest', async () => {
    const { f, staging } = await routedOwner({ staging: {} })
    const other = `blb_${createHash('sha256').update('x').digest('hex')}` as never
    expect(staging!.openRefusal(send(other), f.callerNode)).toMatchObject({ ok: false, error: { code: 'stage_corrupt' } })
    expect(staging!.openSend(send(other), f.callerNode)).toMatchObject({ ok: false, error: { code: 'stage_corrupt' } })
    expect(staging!.count(f.callerNode)).toBe(0)
  }, 120_000)
})
