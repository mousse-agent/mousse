/**
 * A file a thread's agent wrote, opened from another computer (`review.turnFile`): the changed-files summary under a
 * turn opens it as a diff against its own repository, as a file, or says it is gone. The computer that runs the thread
 * answers only for a path the thread's own Edit and Write calls name, and never for one on a network share, in its
 * Mousse data folder or in a folder of the user's keys, also when a link leads there. Asked, it says only where the
 * file is still there (`read: 'exists'`, without Git), or sends a plain file's content (`read: 'file'`), under the same refusals.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { forgetResolvedSensitiveFolders } from '../../../../src/mms/files/sensitiveFolders'
import { isInsidePath } from '../../../../src/mms/files/pathGuard'
import { dispatchMethod } from '../../../../src/mms/protocol/handlers'
import { readTurnFileContent } from '../../../../src/mms/git/turnFile'
import { ThreadWorkspaceManager } from '../../../../src/mms/workspace/ThreadWorkspaceManager'
import type { ChatMessage } from '../../../../src/shared/types'
import { REVIEW_MAX_FILE_BYTES } from '../../../../src/shared/review'
import { cleanup } from '../hub/fixture'
import { repo, routedOwner } from './routedFixture'

const folders: string[] = []
const keysBefore = process.env.GNUPGHOME
afterEach(async () => {
  await cleanup()
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
  if (keysBefore === undefined) delete process.env.GNUPGHOME
  else process.env.GNUPGHOME = keysBefore
  forgetResolvedSensitiveFolders()
})

const folder = (prefix: string) => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  folders.push(path)
  return path
}
const write = (path: string): ChatMessage => ({
  id: `w:${path}`, role: 'system', kind: 'tool_call', content: '', timestamp: '2026-11-29T00:00:00.000Z',
  toolCall: { title: 'Write', summary: 'Write', details: [], status: 'complete', toolName: 'Write', input: { file_path: path, content: 'x' } }
})

async function owner() {
  const routed = await routedOwner()
  // The thread works in one repository; its agent also wrote files in another, in a folder of no repository, in a
  // folder of keys, through a link into that folder, and in Mousse's own data folder.
  const own = repo()
  const other = repo()
  writeFileSync(join(other, 'a.txt'), 'two\n')
  const loose = folder('turn-files-loose-')
  writeFileSync(join(loose, 'free.txt'), 'free\n')
  writeFileSync(join(loose, 'unwritten.txt'), 'not the agent’s\n')
  writeFileSync(join(loose, 'image.bin'), Buffer.from([0x89, 0x50, 0x00, 0x01]))
  writeFileSync(join(loose, 'huge.txt'), 'x'.repeat(REVIEW_MAX_FILE_BYTES + 1))
  writeFileSync(join(loose, 'empty.txt'), '')
  // A link at the file itself, to a file in another repository (Windows makes one only with Developer Mode on).
  let fileLink = true
  try {
    symlinkSync(join(other, 'a.txt'), join(loose, 'pointer.txt'), 'file')
  } catch {
    fileLink = false
  }
  mkdirSync(join(loose, 'sub'))
  const keys = folder('turn-files-keys-')
  writeFileSync(join(keys, 'key.txt'), 'secret\n')
  process.env.GNUPGHOME = keys
  forgetResolvedSensitiveFolders()
  // A junction on Windows needs no extra rights; elsewhere a link to the folder.
  symlinkSync(keys, join(loose, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  const data = join(routed.f.mms.getProfileHomeDir(), 'agent-notes.txt')
  writeFileSync(data, 'in the data folder\n')
  const share = String.raw`\\fileserver\share\notes.txt`
  const project = routed.f.mms.projects.openProject(own)
  const thread = routed.f.mms.threads.createThread('Outside files', project.id)
  const written = [
    join(other, 'a.txt'), join(loose, 'free.txt'), join(loose, 'gone.txt'), join(loose, 'sub', 'x.txt'),
    join(keys, 'key.txt'), join(loose, 'link', 'key.txt'), data, share,
    ...['image.bin', 'huge.txt', 'empty.txt', 'pointer.txt'].map((name) => join(loose, name)),
    // Git's own settings of the other repository.
    join(other, '.git', 'config')
  ]
  routed.f.mms.orchestrator.replaceConversationState(thread.id, written.map(write), { version: 2, fidelity: 'native', activeStartIndex: 0, messages: [] })
  return { ...routed, threadId: thread.id, other, loose, keys, data, share, fileLink }
}

describe('a file a thread wrote, opened from another computer', () => {
  it('comes back only for a file the thread wrote, and never from a share, a folder of keys or Mousse’s data', async () => {
    const { call, threadId, other, loose, keys, data, share } = await owner()
    const ask = (path: string) => call('review.turnFile', { threadId, path })

    // Outside the thread's folder: a diff against its own repository, a plain file, or gone.
    const diff = await ask(join(other, 'a.txt'))
    expect(diff).toMatchObject({ ok: true, result: { kind: 'diff', version: { original: { content: 'one\n' }, modified: { content: 'two\n' } } } })
    expect(await ask(join(loose, 'free.txt'))).toMatchObject({ ok: true, result: { kind: 'plain' } })
    expect(await ask(join(loose, 'gone.txt'))).toMatchObject({ ok: true, result: { kind: 'missing' } })

    const refused: Array<[string, string, string]> = [
      // [why, path, code]
      ['the thread never wrote it', join(loose, 'unwritten.txt'), 'forbidden'],
      ['it climbs out of a written file’s folder to one the thread never wrote', join(loose, 'sub', '..', 'unwritten.txt'), 'forbidden'],
      ['it has a NUL in it', `${join(loose, 'free.txt')}\0.png`, 'invalid_params'],
      ['it is in a folder of keys', join(keys, 'key.txt'), 'forbidden'],
      ['a link in an ordinary folder leads into a folder of keys', join(loose, 'link', 'key.txt'), 'forbidden'],
      ['it is in Mousse’s data folder', data, 'forbidden'],
      ['it is in Git’s own folder', join(other, '.git', 'config'), 'forbidden']
    ]
    // A network share is a Windows path; elsewhere it is an ordinary folder's name.
    if (process.platform === 'win32') refused.push(['it is on a network share', share, 'forbidden'])
    for (const [why, path, code] of refused) expect(await ask(path), why).toMatchObject({ ok: false, error: { code } })
  }, 120_000)

  it('says only where a file stands, or sends a plain file’s content, as asked, with every refusal kept', async () => {
    const { call, threadId, other, loose, keys, data, fileLink } = await owner()
    const ask = (path: string, read: string) => call('review.turnFile', { threadId, path, read })

    // `exists`: only whether the file is there. A file Git has a change for says no more than a plain one.
    const changed = await ask(join(other, 'a.txt'), 'exists') as { ok: true; result: Record<string, unknown> }
    expect(changed).toEqual({ ok: true, result: { kind: 'present', path: join(other, 'a.txt') } })
    expect(await ask(join(loose, 'free.txt'), 'exists')).toEqual({ ok: true, result: { kind: 'present', path: join(loose, 'free.txt') } })
    expect(await ask(join(loose, 'gone.txt'), 'exists')).toMatchObject({ ok: true, result: { kind: 'missing' } })

    // `file`: a diff as before, and a plain file with what it holds now, bounded as the review reads a file.
    expect(await ask(join(other, 'a.txt'), 'file')).toMatchObject({ ok: true, result: { kind: 'diff', version: { modified: { content: 'two\n' } } } })
    const rows: Array<[string, string, unknown]> = [
      // [why, file, what comes back]
      ['a text file', 'free.txt', { content: 'free\n', size: 5 }],
      ['a binary file', 'image.bin', { binary: true }],
      ['a file over the review’s size limit', 'huge.txt', { tooLarge: true, reason: 'bytes' }],
      ['an empty file', 'empty.txt', { content: '' }]
    ]
    // A link at the file itself is sent as its link text, never followed.
    if (fileLink) rows.push(['a link at the file', 'pointer.txt', { content: join(other, 'a.txt'), symlink: true }])
    for (const [why, name, file] of rows) expect(await ask(join(loose, name), 'file'), why).toMatchObject({ ok: true, result: { kind: 'plain', file } })
    // A plain file asked without `read` carries no content, as before.
    expect((await call('review.turnFile', { threadId, path: join(loose, 'free.txt') }) as { result: Record<string, unknown> }).result.file).toBeUndefined()

    for (const read of ['exists', 'file']) {
      for (const path of [join(loose, 'unwritten.txt'), join(keys, 'key.txt'), join(loose, 'link', 'key.txt'), data, join(other, '.git', 'config')])
        expect(await ask(path, read), `${read}: ${path}`).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    }
    expect(await ask(join(loose, 'free.txt'), 'everything')).toMatchObject({ ok: false, error: { code: 'invalid_params' } })
  }, 120_000)

  it('comes back for a file in the thread’s own worktree inside Mousse’s data folder, and only there', async () => {
    const routed = await routedOwner()
    const { f, call } = routed
    const own = repo()
    const project = f.mms.projects.openProject(own)
    const thread = f.mms.threads.createThread('Worktree', project.id, own, { started: true, worktreeEnabled: true })
    const worktree = (await new ThreadWorkspaceManager(f.mms.threads.getThreadDir(thread.id)).provision(thread.id, 'main', own)).worktreePath
    // Where worktrees go by default off Windows (and in tests on every computer): inside Mousse's own folder.
    expect(isInsidePath(worktree, f.mms.getHomeDir())).toBe(true)
    writeFileSync(join(worktree, 'notes.md'), 'notes\n')
    writeFileSync(join(worktree, '..', 'beside.txt'), 'beside the worktree\n')
    const secret = join(f.mms.getProfileHomeDir(), 'secret.txt')
    writeFileSync(secret, 'in the data folder\n')
    symlinkSync(f.mms.getProfileHomeDir(), join(worktree, 'out'), process.platform === 'win32' ? 'junction' : 'dir')
    // As written: relative to the worktree, absolute, climbing out of it, and through a link out of it.
    const written = ['notes.md', join(worktree, 'a.txt'), join('..', 'beside.txt'), join('out', 'secret.txt')]
    f.mms.orchestrator.replaceConversationState(thread.id, written.map(write), { version: 2, fidelity: 'native', activeStartIndex: 0, messages: [] })
    const ask = (path: string) => call('review.turnFile', { threadId: thread.id, path })

    expect(await ask('notes.md')).toMatchObject({ ok: true, result: { kind: 'diff', version: { original: null, modified: { content: 'notes\n' } } } })
    expect(await ask(join(worktree, 'a.txt'))).toMatchObject({ ok: true, result: { kind: 'plain' } })
    const refused: Array<[string, string]> = [
      ['it climbs out of the worktree into the data folder', join('..', 'beside.txt')],
      ['a link in the worktree leads into the data folder', join('out', 'secret.txt')]
    ]
    for (const [why, path] of refused) expect(await ask(path), why).toMatchObject({ ok: false, error: { code: 'forbidden' } })

    // A thread whose folder holds the data folder (a project opened at the folder above it) does not reach into it.
    const above = f.mms.projects.openProject(dirname(f.mms.getHomeDir()))
    const wide = f.mms.threads.createThread('Above the data folder', above.id)
    f.mms.orchestrator.replaceConversationState(wide.id, [write(secret)], { version: 2, fidelity: 'native', activeStartIndex: 0, messages: [] })
    expect(isInsidePath(secret, dirname(f.mms.getHomeDir()))).toBe(true)
    expect(await call('review.turnFile', { threadId: wide.id, path: secret })).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  }, 120_000)

  it('leaves a window of this computer as it was: it still opens a file in a folder of keys the thread wrote', async () => {
    const { f, threadId, keys } = await owner()
    const window = { id: 'window-1', clientType: 'gui' as const, capabilities: new Set<string>(), binding: { profileId: f.mms.profileId, epoch: 1 } }
    const result = await dispatchMethod({ mms: f.mms, connection: window, globalSequence: () => 0 }, 'review.turnFile', { threadId, path: join(keys, 'key.txt') })
    expect(result).toMatchObject({ kind: 'plain' })
  }, 120_000)
})

describe('a plain file’s content, read for another computer', () => {
  it('comes only from the file the check approved, and never from Git’s own folder', async () => {
    const root = folder('turn-files-bound-')
    for (const name of ['approved', 'other', join('repo', '.git')]) mkdirSync(join(root, name), { recursive: true })
    writeFileSync(join(root, 'approved', 'notes.txt'), 'approved\n')
    writeFileSync(join(root, 'other', 'notes.txt'), 'someone else’s\n')
    writeFileSync(join(root, 'repo', '.git', 'config'), '[remote]\n')
    // The thread's file is reached through a folder link; the check approves where it leads at the time.
    const type = process.platform === 'win32' ? 'junction' : 'dir'
    const link = join(root, 'link')
    symlinkSync(join(root, 'approved'), link, type)
    const path = join(link, 'notes.txt')
    const approved = realpathSync(path)
    const swapLink = () => {
      // The link now leads elsewhere, as if changed between the check and the read.
      if (process.platform === 'win32') rmdirSync(link)
      else unlinkSync(link)
      symlinkSync(join(root, 'other'), link, type)
    }
    const rows: Array<[string, () => void, string, string | undefined, unknown]> = [
      // [case, before the read, path, approved, what comes back ('throws' when the read is refused)]
      ['a window of this computer: nothing to bind', () => undefined, path, undefined, { content: 'approved\n' }],
      ['the file the check approved', () => undefined, path, approved, { content: 'approved\n' }],
      ['the link swapped after the check', swapLink, path, approved, 'throws'],
      ['a file in Git’s own folder', () => undefined, join(root, 'repo', '.git', 'config'), undefined, null],
      ['a file approved by a path through Git’s own folder', () => undefined, join(root, 'other', 'notes.txt'), join(root, 'repo', '.git', 'config'), null]
    ]
    for (const [why, before, file, check, expected] of rows) {
      before()
      if (expected === 'throws') await expect(readTurnFileContent(file, check), why).rejects.toThrow(/changed while it was being opened/)
      else expect(await readTurnFileContent(file, check), why).toEqual(expected === null ? null : expect.objectContaining(expected as object))
    }
  })
})
