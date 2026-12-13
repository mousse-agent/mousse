/**
 * A paired device sends a thread large files raw with a message (`sentFiles: [{ name, stage }]`): each file is its own
 * value of the call's send (`routed.send.open`), its bytes on the bulk lane, and it lands in the thread's own folder,
 * linked to the file that arrived, never read whole, and named in the message as `files` are.
 *
 * Inputs the rules are held to (the rows below):
 * - size: over the 18 MiB `files` took and the 25 MiB one value could be; at 2 GiB (opened only); over it
 * - with the message: content inline, content staged in the same send; `orchestrator.send`, `queue.enqueue`
 * - type: taken (MP4, a QuickTime file whose first box runs past the bytes looked at, long UTF-8 text with a character
 *   across a piece's edge); not taken (.exe); not what its name says (a program as .mp4, a zero byte late in a .txt)
 * - shape: beside `files`, a value named twice, an id that is no value of a send, a file still arriving
 * - after: the thread refuses the message (no file kept, the values given back), the same request again, a value of the
 *   send read whole over 25 MiB, reading the file back (a small one; one over 25 MiB is refused, unread)
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sentThreadFilesRoot } from '../../../../src/mms/bridge/routed/threadFiles'
import type { RoutedStaging } from '../../../../src/mms/bridge/routed/staging'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { attachedFilesIn } from '../../../../src/shared/attachedFilesMarker'
import { ROUTED_STAGE_ITEM_BYTES, ROUTED_STAGE_PART_BYTES, routedNetMethod } from '../../../../src/shared/bridge/routed'
import { THREAD_FILES_MAX, isThreadAttachmentPath } from '../../../../src/shared/bridge/threadFiles'
import { newId, type NodeId } from '../../../../src/shared/net'
import { cleanup } from '../hub/fixture'
import { routedOwner } from './routedFixture'

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const digest = (bytes: Buffer) => `blb_${createHash('sha256').update(bytes).digest('hex')}` as never
const sendId = () => `snd_${createHash('sha256').update(newId('rpc')).digest('hex').slice(0, 32)}`
/** An MP4 of `size` bytes: its `ftyp` box, then one media box to the end. */
function mp4(size: number, fill = 7): Buffer {
  const bytes = Buffer.alloc(size, fill)
  bytes.writeUInt32BE(20, 0)
  bytes.write('ftypisom\0\0\0\0isom', 4, 'latin1')
  bytes.writeUInt32BE(size - 20, 20)
  bytes.write('mdat', 24, 'latin1')
  return bytes
}

async function owner() {
  // A disk with room to spare, whatever the machine running the test has.
  const routed = await routedOwner({ staging: { freeBytes: () => 64 * GiB } })
  const t = routed.thread()
  const send = vi.spyOn(routed.f.mms.orchestrator, 'send').mockResolvedValue({ message: '', actions: [], runId: 'run-1', accepted: true } as never)
  const folder = join(sentThreadFilesRoot(routed.f.mms.threads.getThreadDir(t.id)), t.id)
  const kept = (): string[] => (existsSync(folder) ? readdirSync(folder) : [])
  /** `routed.send.open` over the wire: its answer, or its refusal. */
  const open = async (method: string, values: Buffer[] | Array<{ size: number; blob: string }>, send = sendId()) =>
    (await routed.f.caller().rpc(
      routedNetMethod('send.open'),
      { send, method, items: values.map((value) => (Buffer.isBuffer(value) ? { size: value.length, blob: digest(value) } : value)) },
      { id: newId('rpc'), idem: `open-${newId('rpc')}`, deadlineMs: 20_000 }
    )) as { ok: true; result: { send: string; state: string; items: Array<{ stage: string; received: number }> } } | { ok: false; error: { code: string; message: string } }
  const stages = (reply: Awaited<ReturnType<typeof open>>): string[] => {
    if (!reply.ok) throw new Error(`send.open refused: ${reply.error.code}`)
    return reply.result.items.map((item) => item.stage)
  }
  return { ...routed, t, send, folder, kept, open, stages }
}

/** Writes all of a value, as the bulk lane does. */
async function put(staging: RoutedStaging, caller: NodeId, stage: string, bytes: Buffer): Promise<void> {
  const write = staging.beginWrite(caller, stage, 0, bytes.length)
  for (let at = 0; at < bytes.length; at += MiB) write.write(bytes.subarray(at, Math.min(bytes.length, at + MiB)))
  await write.commit()
}

describe('a paired device sends a thread a large file raw', () => {
  it('a video over the 25 MiB one value could be lands in the thread’s own folder, linked to what arrived, and the message names it', async () => {
    const { f, call, t, send, folder, kept, open, stages, staging, stagingFolder } = await owner()
    const video = mp4(ROUTED_STAGE_ITEM_BYTES + 3 * ROUTED_STAGE_PART_BYTES + 5)
    const id = sendId()
    const [stage] = stages(await open('orchestrator.send', [video], id))
    await put(staging!, f.callerNode, stage!, video)
    const arrived = statSync(join(stagingFolder!, stage!))
    const reply = await call('orchestrator.send', { threadId: t.id, content: 'Watch this', clientRequestId: 'c-1', sentFiles: [{ name: 'clip.mp4', stage }] })
    expect(reply).toMatchObject({ ok: true })
    const content = send.mock.calls[0]![0] as unknown as string
    const [named] = attachedFilesIn(content)
    expect(named).toMatchObject({ name: 'clip.mp4' })
    // In the thread's own folder, as a path a viewer reads as the thread's attachment; the very file that arrived.
    expect(kept()).toHaveLength(1)
    expect(named!.path!.startsWith(folder)).toBe(true)
    expect(isThreadAttachmentPath(t.id, named!.path!)).toBe(true)
    expect(statSync(named!.path!).ino).toBe(arrived.ino)
    expect(digest(readFileSync(named!.path!))).toBe(digest(video))
    // The send is used up and answered as accepted.
    expect(staging!.used(f.callerNode)).toBe(0)
    expect(await open('orchestrator.send', [video], id)).toMatchObject({ ok: true, result: { state: 'accepted' } })
    // Read back from another device it is refused as too large to read in pages, before any of it is read.
    expect(await call('thread.attachedFile', { threadId: t.id, path: named!.path })).toMatchObject({ ok: false, error: { code: 'file_too_large' } })
  }, 120_000)

  it('goes with content staged in the same send, to the queue too, and a small one is read back in pages', async () => {
    const { f, call, t, kept, open, stages, staging } = await owner()
    const content = Buffer.from(JSON.stringify('A long message '.repeat(100)))
    const notes = Buffer.from('Notes\n- one\n')
    const enqueue = vi.spyOn(f.mms.orchestrator, 'enqueueForThread')
    const [contentStage, fileStage] = stages(await open('queue.enqueue', [content, notes]))
    await put(staging!, f.callerNode, contentStage!, content)
    await put(staging!, f.callerNode, fileStage!, notes)
    expect(await call('queue.enqueue', { threadId: t.id, stagedValues: { content: contentStage }, sentFiles: [{ name: 'notes.md', stage: fileStage }] })).toMatchObject({ ok: true })
    // What is queued: the message's text, or the message with it.
    const input = enqueue.mock.calls[0]![1] as unknown
    const queued = typeof input === 'string' ? input : (input as { content: string }).content
    expect(queued).toContain('A long message')
    expect(kept()).toHaveLength(1)
    const [named] = attachedFilesIn(queued)
    expect(named).toMatchObject({ name: 'notes.md' })
    const page = await call('thread.attachedFile', { threadId: t.id, path: named!.path })
    expect(page).toMatchObject({ ok: true, result: { name: 'notes.md', size: notes.length, offset: 0 } })
    expect(Buffer.from((page as { result: { dataB64: string } }).result.dataB64, 'base64').equals(notes)).toBe(true)
  }, 120_000)

  it('takes a file only by its name and its bytes, judged from its start, and long text through to its end', async () => {
    const { f, call, t, kept, open, stages, staging } = await owner()
    // A QuickTime file whose first box is its media, running far past the bytes looked at.
    const mov = Buffer.alloc(3 * MiB, 1)
    mov.writeUInt32BE(mov.length, 0)
    mov.write('mdat', 4, 'latin1')
    // Text over a megabyte, with a character of three bytes across the edge of the first piece read.
    const text = Buffer.concat([Buffer.alloc(MiB - 1, 0x61), Buffer.from('€', 'utf8'), Buffer.alloc(100, 0x62)])
    const lateZero = Buffer.concat([Buffer.alloc(200 * 1024, 0x61), Buffer.from([0]), Buffer.alloc(10, 0x61)])
    const program = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(100 * 1024, 0)])
    const take = async (name: string, bytes: Buffer) => {
      const [stage] = stages(await open('orchestrator.send', [bytes]))
      await put(staging!, f.callerNode, stage!, bytes)
      return call('orchestrator.send', { threadId: t.id, content: 'x', sentFiles: [{ name, stage }] })
    }
    expect(await take('old.mov', mov)).toMatchObject({ ok: true })
    expect(await take('long.txt', text)).toMatchObject({ ok: true })
    for (const [name, bytes] of [['late-zero.txt', lateZero], ['clip.mp4', program], ['setup.exe', program]] as const)
      expect(await take(name, bytes), name).toMatchObject({ ok: false, error: { code: 'file_unsupported' } })
    expect(kept()).toHaveLength(2)
  }, 120_000)

  it('refuses a malformed list, files beside it, and files that are not all in, keeping none', async () => {
    const { f, call, t, send, kept, open, stages, staging } = await owner()
    const a = mp4(64 * 1024, 1)
    const b = mp4(64 * 1024, 2)
    const [first, second] = stages(await open('orchestrator.send', [a, b]))
    await put(staging!, f.callerNode, first!, a)
    const message = (sentFiles: unknown, extra: Record<string, unknown> = {}) => call('orchestrator.send', { threadId: t.id, content: 'x', sentFiles, ...extra })
    // The second file is still on its way: the message waits for both.
    expect(await message([{ name: 'a.mp4', stage: first }, { name: 'b.mp4', stage: second }])).toMatchObject({ ok: false, error: { code: 'send_incomplete' } })
    await put(staging!, f.callerNode, second!, b)
    for (const bad of [[], [{ name: 'a.mp4', stage: first }, { name: 'again.mp4', stage: first }], [{ name: '', stage: first }], [{ name: 'a.mp4', stage: 'stg_1' }], [{ name: 'a.mp4', stage: first, size: 2 }]])
      expect(await message(bad), JSON.stringify(bad)).toMatchObject({ ok: false, error: { code: 'invalid_params' } })
    expect(await message([{ name: 'a.mp4', stage: first }, { name: 'b.mp4', stage: second }], { files: [{ name: 'n.txt', data: 'YQ==' }] })).toMatchObject({ ok: false, error: { code: 'invalid_params' } })
    // Staged files (`stagedValues.files`) count as files too: never beside sentFiles.
    expect(await message([{ name: 'a.mp4', stage: first }, { name: 'b.mp4', stage: second }], { stagedValues: { files: first } })).toMatchObject({ ok: false, error: { code: 'invalid_params' } })
    // Only one of the send's two files named: the message is all of them or none.
    expect(await message([{ name: 'a.mp4', stage: first }])).toMatchObject({ ok: false, error: { code: 'send_incomplete' } })
    expect(send).not.toHaveBeenCalled()
    expect(kept()).toEqual([])
    // Both, and the message goes.
    expect(await message([{ name: 'a.mp4', stage: first }, { name: 'b.mp4', stage: second }])).toMatchObject({ ok: true })
    expect(kept()).toHaveLength(2)
  }, 120_000)

  it('gives its files back when the thread refuses the message, and takes them once when it is sent again', async () => {
    const { f, call, t, send, kept, open, stages, staging } = await owner()
    const video = mp4(200 * 1024)
    const opened = await open('orchestrator.send', [video])
    const [stage] = stages(opened)
    await put(staging!, f.callerNode, stage!, video)
    const message = { threadId: t.id, content: 'x', clientRequestId: 'c-9', sentFiles: [{ name: 'clip.mp4', stage }] }
    send.mockRejectedValueOnce(new DomainRpcError('thread_busy', 'The thread is busy.'))
    expect(await call('orchestrator.send', message, 'first')).toMatchObject({ ok: false, error: { code: 'thread_busy' } })
    await vi.waitFor(() => expect(kept()).toEqual([]))
    // Still held, whole: the message sent again takes it, and the same request again is answered as it was.
    expect(await call('orchestrator.send', message, 'second')).toMatchObject({ ok: true })
    expect(await call('orchestrator.send', message, 'second')).toMatchObject({ ok: true })
    expect(send).toHaveBeenCalledTimes(2)
    expect(kept()).toHaveLength(1)
  }, 120_000)

  it('opens a send of a message’s files up to 2 GiB each and ten of them, refuses larger with the limit, and reads no large value whole', async () => {
    const { f, call, t, open, stages, staging } = await owner()
    const blob = digest(Buffer.from('x'))
    expect((await open('orchestrator.send', [{ size: 2 * GiB, blob }])).ok).toBe(true)
    expect(await open('orchestrator.send', [{ size: 2 * GiB + 1, blob }])).toMatchObject({ ok: false, error: { code: 'stage_too_large', message: expect.stringContaining('2 GB') } })
    // Four values of the message itself, and ten files.
    expect((await open('queue.enqueue', Array.from({ length: 4 + THREAD_FILES_MAX }, () => ({ size: 10, blob })))).ok).toBe(true)
    // Files that together are more than one device may hold at once (4 GiB) are too large, never "try again".
    expect(await open('orchestrator.send', [{ size: 2 * GiB, blob }, { size: 2 * GiB, blob }, { size: 10, blob }])).toMatchObject({
      ok: false,
      error: { code: 'stage_too_large', message: expect.stringContaining('4 GB') }
    })
    // A row that takes no sent files keeps the 25 MiB a value may be.
    expect(await open('files.write', [{ size: ROUTED_STAGE_ITEM_BYTES + 1, blob }])).toMatchObject({ ok: false, error: { code: 'stage_too_large' } })
    // A value over 25 MiB named as a value the call reads whole is refused, unread.
    const large = Buffer.from(JSON.stringify('y'.repeat(ROUTED_STAGE_ITEM_BYTES)))
    const [stage] = stages(await open('orchestrator.send', [large]))
    await put(staging!, f.callerNode, stage!, large)
    expect(await call('orchestrator.send', { threadId: t.id, stagedValues: { content: stage } })).toMatchObject({ ok: false, error: { code: 'stage_too_large' } })
  }, 120_000)
})
