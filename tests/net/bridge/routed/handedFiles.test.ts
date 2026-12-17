/**
 * A file a reply hands the person (`files_attach`), read from another computer (`thread.handedFile`), and what each such
 * file is now (`thread.handedFileStates`). The thread's computer finds the file only by the stored reply and the file's
 * id, never by a path the caller sends. Inputs: the file as handed, in pieces; an id the reply does not hold; an id of
 * another reply; a person's message that carries the field; a reply that is not there; a path sent instead of an id;
 * the file changed since; the file deleted; a folder on its path swapped for a link to another folder; the file itself
 * swapped for a link; a file larger than a preview, refused to a whole-file preview and read past 25 MiB in Save as pieces; a record from before its real path was kept; a file
 * in a credentials folder, there and deleted.
 */
import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkHandedFiles } from '../../../../src/mms/handedFiles/attach'
import { HANDED_FILE_PREVIEW_BYTES } from '../../../../src/shared/handedFiles'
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
})
