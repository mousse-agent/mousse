/**
 * A file a reply hands the person (`files_attach`), read from another computer (`thread.handedFile`), and what each such
 * file is now (`thread.handedFileStates`). The thread's computer finds the file only by the stored reply and the file's
 * id, never by a path the caller sends. Inputs: the file as handed, in pieces; an id the reply does not hold; an id of
 * another reply; a person's message that carries the field; a reply that is not there; a path sent instead of an id;
 * the file changed since; the file deleted; a folder on its path swapped for a link to another folder; the file itself
 * swapped for a link; a file larger than a preview, refused to a whole-file preview and read past 25 MiB in Save as pieces; a record from before its real path was kept; a file
 * in a credentials folder, there and deleted.
 */
import { mkdir, mkdtemp, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkHandedFiles } from '../../../../src/mms/handedFiles/attach'
import { HANDED_FILE_LARGE_PIECE_BYTES, HANDED_FILE_PREVIEW_BYTES } from '../../../../src/shared/handedFiles'
import { forgetResolvedSensitiveFolders } from '../../../../src/mms/files/sensitiveFolders'
import type { HandedFile } from '../../../../src/shared/handedFiles'
import { cleanup } from '../hub/fixture'
import { routedOwner } from './routedFixture'

let folder: string | undefined
afterEach(async () => {
  await cleanup()
  if (folder) await rm(folder, { recursive: true, force: true })
  folder = undefined
})

const REPORT = Buffer.from('# Report\n\nNumbers to 3 December.\n')
const SECRET = Buffer.from('not handed to anyone')

async function owner() {
  const routed = await routedOwner()
  folder = await mkdtemp(join(tmpdir(), 'handed files '))
  const file = (...names: string[]) => join(folder!, ...names)
  await mkdir(file('out'))
  await mkdir(file('elsewhere'))
  await writeFile(file('out', 'report.md'), REPORT)
  await writeFile(file('out', 'other.md'), 'another reply\'s file')
  await writeFile(file('elsewhere', 'report.md'), SECRET)
  await writeFile(file('secret.txt'), SECRET)
  await writeFile(file('big.bin'), '')
  await truncate(file('big.bin'), HANDED_FILE_PREVIEW_BYTES + 1)
  let ids = 0
  const hand = async (path: string): Promise<HandedFile> =>
    (await checkHandedFiles({ files: [{ path }] }, { held: [], newId: () => `hf_${++ids}` })).files[0]!
  const report = await hand(file('out', 'report.md'))
  const other = await hand(file('out', 'other.md'))
  const big = await hand(file('big.bin'))
  const t = routed.thread()
  routed.f.mms.orchestrator.getOrCreateSession(t.id).messages = [
    { id: 'm-0', role: 'user', content: 'Make the report', handedFiles: [await hand(file('secret.txt'))] },
    { id: 'm-1', role: 'assistant', content: 'Here it is.', handedFiles: [report, big] },
    { id: 'm-2', role: 'assistant', content: 'And this.', handedFiles: [other] }
  ].map((message, index) => ({ ...message, timestamp: new Date(Date.UTC(2026, 11, 4, 0, index)).toISOString() })) as never
  const read = (params: Record<string, unknown>) => routed.call('thread.handedFile', { threadId: t.id, messageId: 'm-1', ...params })
  const states = async (messageId = 'm-1') =>
    Object.fromEntries(((await routed.ok('thread.handedFileStates', { threadId: t.id, messageId })).files as Array<{ id: string; state: string }>)
      .map((entry) => [entry.id, entry.state]))
  return { ...routed, t, file, report, other, big, read, states }
}

const bytesOf = (result: { result?: unknown }) => Buffer.from((result.result as { data: string }).data, 'base64')

describe('a file a reply hands over, read from another computer', () => {
  it('comes back by the reply and the file\'s id, in pieces, as it was handed', async () => {
    const { read, report, states } = await owner()
    const whole = await read({ fileId: report.id })
    expect(whole).toMatchObject({ ok: true, result: { size: REPORT.length, offset: 0, changed: false } })
    expect(bytesOf(whole)).toEqual(REPORT)
    const piece = await read({ fileId: report.id, offset: 2, length: 6 })
    expect(bytesOf(piece)).toEqual(REPORT.subarray(2, 8))
    expect(await states()).toMatchObject({ [report.id]: 'ready' })
  }, 120_000)

  it('is refused for anything but a file the named reply hands', async () => {
    const { read, call, t, report, other, file } = await owner()
    const refused: Array<[string, Record<string, unknown>, string]> = [
      ['an id the reply does not hold', { fileId: 'hf_nope' }, 'file_not_found'],
      ['another reply\'s file', { fileId: other.id }, 'file_not_found'],
      ['a person\'s message that carries the field', { messageId: 'm-0', fileId: 'hf_1' }, 'file_not_found'],
      ['a reply that is not there', { messageId: 'm-9', fileId: report.id }, 'file_not_found']
    ]
    for (const [why, params, code] of refused) expect(await read(params), why).toMatchObject({ ok: false, error: { code } })
    // A path is not a key of the call: the request is refused before the thread's computer looks at anything.
    await expect(read({ fileId: report.id, path: file('secret.txt') })).rejects.toThrow()
    expect(await call('thread.handedFile', { threadId: 'thread-nope', messageId: 'm-1', fileId: report.id })).toMatchObject({ ok: false })
  }, 120_000)

  it('is still read once it changed, and said to have changed', async () => {
    const { read, report, file, states } = await owner()
    const now = Buffer.from('# Report, rewritten\n')
    await writeFile(file('out', 'report.md'), now)
    const result = await read({ fileId: report.id })
    expect(result).toMatchObject({ ok: true, result: { changed: true } })
    expect(bytesOf(result)).toEqual(now)
    expect(await states()).toMatchObject({ [report.id]: 'changed' })
  }, 120_000)

  it('is said to be gone once deleted', async () => {
    const { read, report, file, states } = await owner()
    await rm(file('out', 'report.md'))
    expect(await read({ fileId: report.id })).toMatchObject({ ok: false, error: { code: 'file_gone' } })
    expect(await states()).toMatchObject({ [report.id]: 'gone' })
  }, 120_000)

  it('is refused once a folder on its path leads somewhere else, and nothing of the other file comes back', async () => {
    const { read, report, file, states } = await owner()
    await rename(file('out'), file('out-moved'))
    // A junction needs no rights on Windows; elsewhere it is a link to a folder.
    await symlink(file('elsewhere'), file('out'), 'junction')
    const result = await read({ fileId: report.id })
    expect(result).toMatchObject({ ok: false, error: { code: 'file_gone' } })
    expect(JSON.stringify(result)).not.toContain(SECRET.toString('base64'))
    expect(await states()).toMatchObject({ [report.id]: 'gone' })
  }, 120_000)

  it('is refused once the file itself is a link to another file', async (context) => {
    const { read, report, file, states } = await owner()
    await rm(file('out', 'report.md'))
    try {
      await symlink(file('secret.txt'), file('out', 'report.md'), 'file')
    } catch {
      // Windows without the right to make links: the folder case above covers the check.
      context.skip()
    }
    expect(await read({ fileId: report.id })).toMatchObject({ ok: false, error: { code: 'file_gone' } })
    expect(await states()).toMatchObject({ [report.id]: 'gone' })
  }, 120_000)

  it('is read a piece at a time past the 25 MiB a preview takes, so Save as… can write it whole', async () => {
    const { read, big } = await owner()
    const last = await read({ fileId: big.id, offset: HANDED_FILE_PREVIEW_BYTES, length: 16 })
    expect(last).toMatchObject({ ok: true, result: { size: HANDED_FILE_PREVIEW_BYTES + 1, offset: HANDED_FILE_PREVIEW_BYTES, changed: false } })
    expect(bytesOf(last)).toEqual(Buffer.alloc(1))
    expect(await read({ fileId: big.id, offset: 0, length: HANDED_FILE_LARGE_PIECE_BYTES })).toMatchObject({ ok: true })
  }, 120_000)

  it('is refused to a whole-file preview, as a window from before Save as read in pieces asks for one', async () => {
    const { read, big } = await owner()
    // That window asks with no length, or 8 MiB pieces.
    expect(await read({ fileId: big.id })).toMatchObject({ ok: false, error: { code: 'file_too_large' } })
    expect(await read({ fileId: big.id, offset: 0, length: HANDED_FILE_LARGE_PIECE_BYTES + 1 })).toMatchObject({ ok: false, error: { code: 'file_too_large' } })
  }, 120_000)
})

describe('a file a reply hands over that another computer may not read', () => {
  const before = process.env.GNUPGHOME
  afterEach(() => {
    if (before === undefined) delete process.env.GNUPGHOME
    else process.env.GNUPGHOME = before
    forgetResolvedSensitiveFolders()
  })

  it('is refused when its record is from before its real path was kept', async () => {
    const { call, t, f, file } = await owner()
    const { realPath: _kept, ...legacy } = (await checkHandedFiles({ files: [{ path: file('out', 'report.md') }] }, { held: [], newId: () => 'hf_old' })).files[0]!
    f.mms.orchestrator.getOrCreateSession(t.id).messages.push({ id: 'm-3', role: 'assistant', content: 'Old.', handedFiles: [legacy], timestamp: '2026-12-04T01:00:00.000Z' } as never)
    expect(await call('thread.handedFile', { threadId: t.id, messageId: 'm-3', fileId: 'hf_old' })).toMatchObject({ ok: false, error: { code: 'file_refused' } })
  }, 120_000)

  it('in a credentials folder is unavailable, whether it is there or not, and its bytes are refused', async () => {
    const { call, ok, t, f, file } = await owner()
    // The folder GnuPG is told to use is one another computer never reads.
    await mkdir(file('keys'))
    process.env.GNUPGHOME = file('keys')
    forgetResolvedSensitiveFolders()
    await writeFile(file('keys', 'here.txt'), SECRET)
    await writeFile(file('keys', 'deleted.txt'), SECRET)
    const records = (await checkHandedFiles({ files: [{ path: file('keys', 'here.txt') }, { path: file('keys', 'deleted.txt') }] }, { held: [], newId: () => `hf_key_${Math.random()}` })).files
    await rm(file('keys', 'deleted.txt'))
    f.mms.orchestrator.getOrCreateSession(t.id).messages.push({ id: 'm-4', role: 'assistant', content: 'Keys.', handedFiles: records, timestamp: '2026-12-04T01:00:00.000Z' } as never)
    const states = (await ok('thread.handedFileStates', { threadId: t.id, messageId: 'm-4' })).files as Array<{ state: string }>
    expect(states.map((entry) => entry.state)).toEqual(['unavailable', 'unavailable'])
    const read = await call('thread.handedFile', { threadId: t.id, messageId: 'm-4', fileId: records[0]!.id })
    expect(read).toMatchObject({ ok: false, error: { code: 'path_protected' } })
    expect(JSON.stringify(read)).not.toContain(SECRET.toString('base64'))
  }, 120_000)
})