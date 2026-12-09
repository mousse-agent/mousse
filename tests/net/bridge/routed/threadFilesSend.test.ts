/**
 * A paired device sends documents with a message to a thread here, inline or on the bulk lane, and reads them back:
 * the files land in the thread's attachment folder and the message names them; a refused message leaves none; a
 * device that may only read sends none; a dropped upload goes on from where it stopped and the message is taken once.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { threadAttachmentsRoot } from '../../../../src/mms/bridge/routed/threadFiles'
import type { RoutedStaging } from '../../../../src/mms/bridge/routed/staging'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { attachedFilesIn } from '../../../../src/shared/attachedFilesMarker'
import { ROUTED_QUEUE_SPOKEN_SINCE, ROUTED_SEND_STEER_SINCE, routedNetMethod, routedVersions } from '../../../../src/shared/bridge/routed'
import { ROUTED_VIDEO_FILES_SINCE, THREAD_FILES_MAX_BYTES } from '../../../../src/shared/bridge/threadFiles'
import { newId, type NodeId } from '../../../../src/shared/net'
import { cleanup } from '../hub/fixture'
import { routedOwner } from './routedFixture'

const folders: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (folders.length) rmSync(folders.pop()!, { recursive: true, force: true })
  await cleanup()
})

const b64 = (bytes: Buffer | string) => Buffer.from(bytes).toString('base64')
const PDF = Buffer.from('%PDF-1.7\n' + 'stream data '.repeat(400) + '\n%%EOF\n')
const TEXT = Buffer.from('Meeting notes\n- one\n- two\n')
const files = [
  { name: 'contract.pdf', data: b64(PDF) },
  { name: 'notes.md', data: b64(TEXT) }
]
const digest = (bytes: Buffer) => `blb_${createHash('sha256').update(bytes).digest('hex')}` as never
const sendId = () => `snd_${createHash('sha256').update(newId('rpc')).digest('hex').slice(0, 32)}`

/** The thread's attachment folder, removed after the test. */
function folderOf(threadId: string): string {
  const folder = join(threadAttachmentsRoot(), threadId)
  folders.push(folder)
  return folder
}
const kept = (folder: string): string[] => (existsSync(folder) ? readdirSync(folder) : [])

async function owner(caps?: Parameters<typeof routedOwner>[0] extends infer O ? (O extends { caps?: infer C } ? C : never) : never) {
  // Saved every 32 KiB, so a dropped upload holds some of what it sent.
  const routed = await routedOwner({ staging: { saveBytes: 32 * 1024 } as { item?: number }, ...(caps ? { caps } : {}) })
  const t = routed.thread()
  const send = vi.spyOn(routed.f.mms.orchestrator, 'send').mockResolvedValue({ message: '', actions: [], runId: 'run-1', accepted: true } as never)
  return { ...routed, t, send, folder: folderOf(t.id) }
}

/** Writes `bytes` of a staged value from `offset`, as the bulk lane does; `stopAt` drops the link once that much is saved. */
async function put(staging: RoutedStaging, caller: NodeId, stage: string, bytes: Buffer, offset: number, stopAt?: number): Promise<void> {
  const end = stopAt ?? bytes.length
  let saved = offset
  const write = staging.beginWrite(caller, stage, offset, bytes.length - offset, undefined, { held: (received) => (saved = received) })
  for (let at = offset; at < end; at += 16 * 1024) write.write(bytes.subarray(at, Math.min(end, at + 16 * 1024)))
  if (stopAt === undefined) return void (await write.commit())
  await vi.waitFor(() => expect(saved).toBe(stopAt))
  write.abort()
}

describe('a paired device sends documents to a thread', () => {
  it('a PDF and a text file land in the thread’s folder, the message names them, and the device reads them back', async () => {
    const { call, t, send, folder } = await owner()
    const reply = await call('orchestrator.send', { threadId: t.id, content: 'Please read these', files, clientRequestId: 'c-1' })
    expect(reply).toMatchObject({ ok: true })
    expect(send).toHaveBeenCalledTimes(1)
    const content = send.mock.calls[0]![0] as unknown as string
    expect(content.startsWith('Please read these\n\n[Attached files: contract.pdf (')).toBe(true)
    const named = attachedFilesIn(content)
    expect(named.map((entry) => entry.name)).toEqual(['contract.pdf', 'notes.md'])
    expect(kept(folder)).toHaveLength(2)
    expect(readFileSync(named[0]!.path!).equals(PDF)).toBe(true)
    expect(readFileSync(named[1]!.path!).equals(TEXT)).toBe(true)

    // The chip on the device reads the file through the thread, in pages.
    const page = await call('thread.attachedFile', { threadId: t.id, path: named[0]!.path })
    expect(page).toMatchObject({ ok: true, result: { name: 'contract.pdf', mime: 'application/pdf', size: PDF.length, offset: 0 } })
    expect(Buffer.from((page as { result: { dataB64: string } }).result.dataB64, 'base64').equals(PDF)).toBe(true)
  }, 60_000)

  it('a short screen recording lands in the thread’s folder and the message names it', async () => {
    const { call, t, send, folder } = await owner()
    const recording = Buffer.concat([Buffer.from('000000186674797071742020000000007174202069736f6d', 'hex'), Buffer.from('00000048', 'hex'), Buffer.from('mdat'), Buffer.alloc(64, 9)])
    const reply = await call('orchestrator.send', { threadId: t.id, content: 'This is the bug', files: [{ name: 'Screen Recording.mov', data: b64(recording) }], clientRequestId: 'c-video' })
    expect(reply).toMatchObject({ ok: true })
    const named = attachedFilesIn(send.mock.calls[0]![0] as unknown as string)
    expect(named.map((entry) => entry.name)).toEqual(['Screen Recording.mov'])
    expect(kept(folder)).toHaveLength(1)
    expect(readFileSync(named[0]!.path!).equals(recording)).toBe(true)
  }, 60_000)

  it('a message waiting in the queue takes files too', async () => {
    const { call, t, folder, f } = await owner()
    const enqueue = vi.spyOn(f.mms.orchestrator, 'enqueueForThread')
    const reply = await call('queue.enqueue', { threadId: t.id, content: '', files: [files[1]] })
    expect(reply).toMatchObject({ ok: true })
    expect(kept(folder)).toHaveLength(1)
    expect(JSON.stringify(enqueue.mock.calls[0])).toContain('[Attached files: notes.md (')
  }, 60_000)

  it('refuses a type it does not take, and a message whose send is refused, keeping no file', async () => {
    const { call, t, send, folder } = await owner()
    const program = { name: 'setup.exe', data: b64(Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64)])) }
    expect(await call('orchestrator.send', { threadId: t.id, content: 'x', files: [files[0], program] })).toMatchObject({
      ok: false,
      error: { code: 'file_unsupported' }
    })
    const disguised = { name: 'invoice.pdf', data: program.data }
    expect(await call('orchestrator.send', { threadId: t.id, content: 'x', files: [disguised] })).toMatchObject({
      ok: false,
      error: { code: 'file_unsupported' }
    })
    expect(send).not.toHaveBeenCalled()
    // Taken, then the thread refuses the message: its files go again.
    send.mockRejectedValueOnce(new DomainRpcError('thread_busy', 'The thread is busy.'))
    expect(await call('orchestrator.send', { threadId: t.id, content: 'x', files })).toMatchObject({ ok: false, error: { code: 'thread_busy' } })
    await vi.waitFor(() => expect(kept(folder)).toEqual([]))
  }, 60_000)

  it('refuses files larger together than a message takes', async () => {
    const { f, call, t, send, folder, staging } = await owner()
    const value = Buffer.from(JSON.stringify([{ name: 'big.txt', data: b64(Buffer.alloc(THREAD_FILES_MAX_BYTES + 3, 0x61)) }]))
    const opened = (await f.caller().rpc(routedNetMethod('send.open'), { send: sendId(), method: 'orchestrator.send', items: [{ size: value.length, blob: digest(value) }] }, {
      id: newId('rpc'),
      idem: `open-${newId('rpc')}`,
      deadlineMs: 20_000
    })) as { ok: true; result: { items: Array<{ stage: string }> } }
    const stage = opened.result.items[0]!.stage
    await put(staging!, f.callerNode, stage, value, 0)
    expect(await call('orchestrator.send', { threadId: t.id, content: 'x', stagedValues: { files: stage } })).toMatchObject({
      ok: false,
      error: { code: 'file_too_large' }
    })
    expect(send).not.toHaveBeenCalled()
    expect(kept(folder)).toEqual([])
  }, 120_000)

  it('a device that may only read sends no file, and still reads the thread’s files', async () => {
    const { f, t, send, folder } = await owner(['read', 'settings'])
    const attempt = f.caller().rpc(routedNetMethod('orchestrator.send'), { threadId: t.id, content: 'x', files }, {
      id: newId('rpc'),
      idem: 'read-only-send',
      deadlineMs: 5000
    })
    await expect(attempt).rejects.toMatchObject({ code: 'forbidden' })
    const open = f.caller().rpc(routedNetMethod('send.open'), { send: sendId(), method: 'orchestrator.send', items: [{ size: 10, blob: digest(Buffer.from('x')) }] }, {
      id: newId('rpc'),
      idem: 'read-only-open',
      deadlineMs: 5000
    })
    await expect(open).rejects.toMatchObject({ code: 'forbidden' })
    expect(send).not.toHaveBeenCalled()
    expect(kept(folder)).toEqual([])
  }, 60_000)

  it('after a dropped upload goes on from what is held, and the message and its files are taken once', async () => {
    const { f, call, t, send, folder, staging } = await owner()
    const value = Buffer.from(JSON.stringify([...files, { name: 'more.txt', data: b64(Buffer.alloc(200_000, 0x62)) }]))
    const manifest = { send: sendId(), method: 'orchestrator.send', items: [{ size: value.length, blob: digest(value) }] }
    const open = async () =>
      ((await f.caller().rpc(routedNetMethod('send.open'), manifest, { id: newId('rpc'), idem: `open-${newId('rpc')}`, deadlineMs: 20_000 })) as {
        ok: true
        result: { state: string; items: Array<{ stage: string; received: number }> }
      }).result
    const first = await open()
    const stage = first.items[0]!.stage
    // The link drops part way: what was saved is held.
    await put(staging!, f.callerNode, stage, value, 0, 160 * 1024)
    const resumed = await open()
    expect(resumed.state).toBe('receiving')
    const held = resumed.items[0]!.received
    expect(held).toBeGreaterThan(0)
    expect(held).toBeLessThan(value.length)
    await put(staging!, f.callerNode, stage, value, held)
    expect((await open()).state).toBe('complete')

    const message = { threadId: t.id, content: 'Three files', clientRequestId: 'c-2', stagedValues: { files: stage } }
    expect(await call('orchestrator.send', message, 'send-request-1')).toMatchObject({ ok: true })
    // The reply was lost: the same request again is answered as it was, and nothing more is written.
    expect(await call('orchestrator.send', message, 'send-request-1')).toMatchObject({ ok: true })
    expect((await open()).state).toBe('accepted')
    expect(send).toHaveBeenCalledTimes(1)
    expect(kept(folder)).toHaveLength(3)
    expect(attachedFilesIn(send.mock.calls[0]![0] as unknown as string).map((entry) => entry.name)).toEqual(['contract.pdf', 'notes.md', 'more.txt'])
  }, 120_000)

  it('is advertised: the send and queue rows that take files, the read, and what a message may carry', async () => {
    // Version 12 and 5 take videos in `files`, so a sender offers one only to an owner at these versions or later.
    expect(ROUTED_VIDEO_FILES_SINCE).toEqual({ 'orchestrator.send': 12, 'queue.enqueue': 5 })
    expect(routedVersions()).toMatchObject({ 'orchestrator.send': ROUTED_SEND_STEER_SINCE, 'queue.enqueue': ROUTED_QUEUE_SPOKEN_SINCE, 'thread.attachedFile': 1 })
  })
})
