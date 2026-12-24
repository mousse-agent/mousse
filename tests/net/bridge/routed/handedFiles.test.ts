/**
 * A file a reply hands the person (`files_attach`), read from another computer (`thread.handedFile`), and what each such
 * file is now (`thread.handedFileStates`). The thread's computer finds the file only by the stored reply and the file's
 * id, never by a path the caller sends. Inputs: the file as handed, in pieces; an id the reply does not hold; an id of
 * another reply; a person's message that carries the field; a reply that is not there; a path sent instead of an id;
 * the file changed since, deleted, its folder removed or swapped for a link to another folder, and the file itself
 * swapped for a link, each then read from the copy the thread kept; the file saved by the person themselves, before and
 * after its agent changed it; a file with no copy, changed and then deleted; a file
 * whose path came to lead into a credentials folder.
 */
import { mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { forgetResolvedSensitiveFolders } from '../../../../src/mms/files/sensitiveFolders'
import { readHandedFilePiece } from '../../../../src/mms/handedFiles/read'
import { checkHandedFiles } from '../../../../src/mms/handedFiles/attach'
import { dispatchMethod } from '../../../../src/mms/protocol/handlers'
import { MAX_STAGED_FILE_BYTES } from '../../../../src/shared/attachedFilesMarker'
import { HANDED_FILE_PREVIEW_BYTES } from '../../../../src/shared/handedFiles'
import type { HandedFile, HandedFileNow } from '../../../../src/shared/handedFiles'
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
  const t = routed.thread()
  const threadDir = routed.f.mms.threads.getThreadDir(t.id)
  let ids = 0
  const hand = async (path: string): Promise<HandedFile> =>
    (await checkHandedFiles({ files: [{ path }] }, { held: [], threadDir, newId: () => `hf_${++ids}` })).files[0]!
  const report = await hand(file('out', 'report.md'))
  const other = await hand(file('out', 'other.md'))
  const big = await hand(file('big.bin'))
  routed.f.mms.orchestrator.getOrCreateSession(t.id).messages = [
    { id: 'm-0', role: 'user', content: 'Make the report', handedFiles: [await hand(file('secret.txt'))] },
    { id: 'm-1', role: 'assistant', content: 'Here it is.', handedFiles: [report, big] },
    { id: 'm-2', role: 'assistant', content: 'And this.', handedFiles: [other] }
  ].map((message, index) => ({ ...message, timestamp: new Date(Date.UTC(2026, 11, 4, 0, index)).toISOString() })) as never
  const read = (params: Record<string, unknown>) => routed.call('thread.handedFile', { threadId: t.id, messageId: 'm-1', ...params })
  const text = async (fileId = report.id) => {
    const reply = await read({ fileId })
    return reply.ok ? Buffer.from((reply.result as { data: string }).data, 'base64').toString() : (reply.error as { code: string; message: string })
  }
  const states = async () => (await routed.ok('thread.handedFileStates', { threadId: t.id, messageId: 'm-1' })).files as HandedFileNow[]
  return { ...routed, t, threadDir, file, report, other, big, read, text, states }
}

describe('a file a reply hands over, read from another computer', () => {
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

  // What the thread's computer keeps is the version handed over; its own window is told where that is now.
  const later: Array<[string, (file: (...names: string[]) => string) => Promise<void>]> = [
    ['is deleted', (file) => rm(file('out', 'report.md'))],
    ['is changed', (file) => writeFile(file('out', 'report.md'), 'Other numbers.\n')],
    ['has its folder removed, as a worktree is', (file) => rm(file('out'), { recursive: true })],
    ['is swapped for a link to a file nobody handed over', async (file) => {
      await rm(file('out', 'report.md'))
      await symlink(file('secret.txt'), file('out', 'report.md'))
    }],
    ['has its folder swapped for a link to another one', async (file) => {
      await rm(file('out'), { recursive: true })
      await symlink(file('elsewhere'), file('out'), 'junction')
    }]
  ]
  it.each(later)('is read as it was handed over once it %s', async (_what, change) => {
    const { read, text, states, file, report, t, f, threadDir } = await owner()
    const first = await read({ fileId: report.id })
    expect(await text()).toBe(REPORT.toString())
    await change(file)
    expect(await text()).toBe(REPORT.toString())
    // The same version by its size and write time, so a read under way goes on.
    const { data: _data, ...version } = (await read({ fileId: report.id })).result as Record<string, unknown>
    expect(first.result).toMatchObject(version)
    expect((await states())[0]).toEqual({ id: report.id, state: 'ready' })
    const here = (await dispatchMethod({ mms: f.mms, globalSequence: () => 0 } as never, 'thread.handedFileStates', { threadId: t.id, messageId: 'm-1' })) as { files: HandedFileNow[] }
    expect(here.files[0]).toEqual({ id: report.id, state: 'ready', path: join(await realpath(threadDir), 'shown-files', ...report.kept!.split('/')) })
  }, 120_000)

  it('is read as the person saved it in Files, until the agent changes it', async () => {
    const { text, file, report, t, f } = await owner()
    const as = (clientType: string) => ({ mms: f.mms, globalSequence: () => 0, connection: { id: 'c', capabilities: new Set(), clientType } }) as never
    const at = { threadId: t.id, root: await realpath(file('out')), path: 'report.md' }
    const save = async (content: string) => {
      const opened = (await dispatchMethod(as('gui'), 'files.read', at)) as { folder: string; revision: string }
      await dispatchMethod(as('gui'), 'files.save', { ...at, folder: opened.folder, revision: opened.revision, content })
    }
    const opens = async () => ((await dispatchMethod(as('gui'), 'thread.handedFileStates', { threadId: t.id, messageId: 'm-1' })) as { files: HandedFileNow[] }).files[0]!.path
    await save('My numbers.\n')
    expect(await text()).toBe('My numbers.\n')
    await save('My numbers, again.\n')
    // As stored, too: the next start reads it from the disk.
    expect((await f.mms.threads.readMessage(t.id, 'm-1'))?.handedFiles?.[0]).toMatchObject({ size: REPORT.length, edited: { size: 19 } })
    expect(await text()).toBe('My numbers, again.\n')
    expect(await opens()).toBe(report.path)
    await writeFile(file('out', 'report.md'), 'The next task\'s numbers.\n')
    expect(await text()).toBe(REPORT.toString())
    // A save of what the agent wrote since is not an edit of what was handed over.
    await save('The next task\'s numbers, corrected.\n')
    expect(await text()).toBe(REPORT.toString())
    expect(await opens()).not.toBe(report.path)
  }, 120_000)

  it('with no copy is read as it is now, and said to be gone once it is', async () => {
    const { text, read, states, file, report, threadDir, big } = await owner()
    await rm(join(threadDir, 'shown-files'), { recursive: true, force: true })
    await writeFile(file('out', 'report.md'), 'Other numbers.\n')
    expect(await text()).toBe('Other numbers.\n')
    await rm(file('out', 'report.md'))
    expect(await text()).toMatchObject({ code: 'file_gone', message: 'report.md is no longer there.' })
    expect((await states())[0]).toEqual({ id: report.id, state: 'gone' })
    await expect(readHandedFilePiece({ ...big, size: MAX_STAGED_FILE_BYTES + 1, path: file('no.bin') }, threadDir, 0, 1))
      .rejects.toMatchObject({ code: 'file_gone', message: 'big.bin is no longer there. It was too large to keep.' })
    expect(await read({ fileId: big.id })).toMatchObject({ ok: false, error: { code: 'file_too_large' } })
  }, 120_000)

  it('is refused, copy and all, while its path leads into a credentials folder', async () => {
    const before = process.env.GNUPGHOME
    const { text, states, file, report } = await owner()
    try {
      process.env.GNUPGHOME = file('elsewhere')
      forgetResolvedSensitiveFolders()
      await rm(file('out'), { recursive: true })
      await symlink(file('elsewhere'), file('out'), 'junction')
      expect(await text()).toMatchObject({ code: 'path_protected' })
      expect((await states())[0]).toEqual({ id: report.id, state: 'unavailable' })
    } finally {
      if (before === undefined) delete process.env.GNUPGHOME
      else process.env.GNUPGHOME = before
      forgetResolvedSensitiveFolders()
    }
  }, 120_000)
})
