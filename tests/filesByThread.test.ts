import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { folderAccess } from '../src/mms/files/folderAccess'
import { MousseMainService } from '../src/mms/MousseMainService'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { WorkspaceResolver } from '../src/mms/workspace/WorkspaceResolver'
import { git, gitFoundationFixture } from './fixtures/gitFoundation'

/**
 * The Files and Git panels name a thread or a project; the daemon resolves its folder. These tests talk to a
 * real daemon the way the Electron main process does (as a window).
 */
describe('files and Git reads by thread, through the daemon', () => {
  let f: ReturnType<typeof gitFoundationFixture>
  let mms: MousseMainService
  let server: MmsProtocolServer
  let window: LocalMmsClient

  beforeEach(async () => {
    f = gitFoundationFixture()
    git(f.repo, 'config', 'commit.gpgsign', 'false')
    mms = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'test' })
    await mms.start()
    const ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    const endpoint = await server.start()
    window = new LocalMmsClient({ homeDir: f.home, endpoint, ownerToken, clientType: 'gui' })
    await window.connect()
  }, 30_000)
  afterEach(async () => {
    folderAccess.reset()
    vi.restoreAllMocks()
    await window?.close()
    await server?.stop()
    await mms?.stop()
    f?.dispose()
  })

  const project = () => mms.projects.openProject(f.repo)
  const threadWorktree = async (projectId: string) => {
    const thread = mms.threads.createThread('Worktree thread', projectId)
    const path = (await new WorkspaceResolver(mms.threads.getThreadDir(thread.id), thread.id, f.repo).resolve('agent')).workspacePath!
    return { threadId: thread.id, path }
  }
  const rootOf = async (params: Record<string, unknown>) => (await window.request<{ root: string }>('files.root', params)).root

  describe('a save of an opened file', () => {
    type Opened = { content: string; folder: string; revision: string }
    /** A thread's file, opened, with a save of `content` as the editor sends it. */
    const opened = async () => {
      const t = await threadWorktree(project().id)
      const params = { threadId: t.threadId, path: 'value.txt' }
      const { content, folder, revision } = await window.request<Opened>('files.read', params)
      const save = (text: string, as = revision, path = params.path) => window.request<{ revision: string }>('files.save', { ...params, path, folder, revision: as, content: text })
      return { t, file: join(t.path, 'value.txt'), content, save }
    }

    it('writes the text, and takes the next save with the revision it answered', async () => {
      const o = await opened()
      const { revision } = await o.save('first\n')
      // The answer was lost and the same text is sent again: it is saved already.
      expect(await o.save('first\n')).toEqual({ path: 'value.txt', revision })
      await o.save('', revision)
      expect(readFileSync(o.file, 'utf8')).toBe('')
    })

    it.each(['value.txt', 'linked/value.txt'])('takes one of two saves sent together for the same revision (the other as %s)', async (path) => {
      const o = await opened()
      symlinkSync(o.t.path, join(o.t.path, 'linked'), 'junction')
      const answers = await Promise.allSettled([o.save('one\n'), o.save('two\n', undefined, path)])
      expect(answers.map((answer) => answer.status).sort()).toEqual(['fulfilled', 'rejected'])
      expect(readFileSync(o.file, 'utf8')).toBe(answers[0].status === 'fulfilled' ? 'one\n' : 'two\n')
    })

    it('writes nothing over a file that changed or went away since it was opened', async () => {
      const o = await opened()
      // Same length and the same time: only what it holds tells.
      const other = o.content.replace(/^./, '#')
      writeFileSync(o.file, other)
      await expect(o.save('mine\n')).rejects.toMatchObject({ code: 'file_changed' })
      expect(readFileSync(o.file, 'utf8')).toBe(other)
      rmSync(o.file)
      await expect(o.save('mine\n')).rejects.toMatchObject({ code: 'file_changed' })
      expect(existsSync(o.file)).toBe(false)
    })

    // A pull request names the file, so where the name leads counts and not only how it is spelled.
    it.each<[string, string, (o: Awaited<ReturnType<typeof opened>>) => void, string]>([
      ['a link to a file outside', 'link.txt', (o) => symlinkSync(join(f.root, 'outside.txt'), join(o.t.path, 'link.txt')), 'path_outside_folder'],
      ['a folder link that leads outside', 'linked/outside.txt', (o) => symlinkSync(f.root, join(o.t.path, 'linked'), 'junction'), 'path_outside_folder'],
      ['a step out of the folder', '../outside.txt', () => undefined, 'path_outside_folder'],
      ['a full path', join('/', 'etc', 'hosts'), () => undefined, 'path_outside_folder'],
      ["Git's own file", '.git', () => undefined, 'path_protected']
    ])('held to its folder: %s is not written', async (_name, path, prepare, code) => {
      const o = await opened(), outside = join(f.root, 'outside.txt')
      writeFileSync(outside, 'outside\n')
      prepare(o)
      const before = readFileSync(join(o.t.path, '.git'), 'utf8')
      const { revision } = await window.request<Opened>('files.read', { threadId: o.t.threadId, path }).catch(() => ({ revision: 'v' }))
      await expect(window.request('files.save', { threadId: o.t.threadId, path, folder: o.t.path, revision, content: 'mine\n', contained: true })).rejects.toMatchObject({ code })
      if (code === 'path_outside_folder') await expect(window.request('files.read', { threadId: o.t.threadId, path, contained: true })).rejects.toThrow()
      expect([readFileSync(outside, 'utf8'), readFileSync(join(o.t.path, '.git'), 'utf8')]).toEqual(['outside\n', before])
    })

    it('needs the folder and revision of the read', async () => {
      const o = await opened()
      for (const missing of ['folder', 'revision'])
        await expect(window.request('files.save', { threadId: o.t.threadId, path: 'value.txt', content: 'x', folder: o.t.path, revision: 'v', [missing]: undefined }), missing)
          .rejects.toMatchObject({ code: 'invalid_params' })
      expect(readFileSync(o.file, 'utf8')).toBe(o.content)
    })
  })
})
