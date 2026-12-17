import { existsSync, readFileSync } from 'node:fs'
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
 * real daemon the way the Electron main process does (as a window), and the way a script does (as a CLI).
 */
describe('files and Git reads by thread, through the daemon', () => {
  let f: ReturnType<typeof gitFoundationFixture>
  let mms: MousseMainService
  let server: MmsProtocolServer
  let window: LocalMmsClient
  let script: LocalMmsClient

  beforeEach(async () => {
    f = gitFoundationFixture()
    git(f.repo, 'config', 'commit.gpgsign', 'false')
    mms = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'test' })
    await mms.start()
    const ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    const endpoint = await server.start()
    window = new LocalMmsClient({ homeDir: f.home, endpoint, ownerToken, clientType: 'gui' })
    script = new LocalMmsClient({ homeDir: f.home, endpoint, ownerToken, clientType: 'cli' })
    await window.connect()
    await script.connect()
  }, 30_000)
  afterEach(async () => {
    folderAccess.reset()
    vi.restoreAllMocks()
    await window?.close()
    await script?.close()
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

  describe('a save from the editor', () => {
    it('lets an older window read thread files and refuses its unbound save', async () => {
      const t = await threadWorktree(project().id)
      const params = { threadId: t.threadId, path: 'value.txt' }
      const opened = await window.request<{ content: string; workspaceRoot?: string }>('files.read', params)
      expect(opened.workspaceRoot).toBeUndefined()
      await expect(window.request('files.writeDirect', { ...params, content: 'legacy edit' }))
        .rejects.toMatchObject({ code: 'workspace_binding_required' })
      expect(readFileSync(join(t.path, params.path), 'utf8')).toBe(opened.content)
    })

    it('refuses to write for another profile, and for a caller that is not a window', async () => {
      const p = project()
      await expect(window.request('files.writeDirect', { projectId: p.id, path: 'x.txt', content: 'x', expectedProfileId: 'another-profile' }))
        .rejects.toMatchObject({ code: 'profile_mismatch' })
      await expect(script.request('files.writeDirect', { projectId: p.id, path: 'x.txt', content: 'x' }))
        .rejects.toMatchObject({ code: 'forbidden' })
      await expect(window.request('files.writeDirect', { projectId: p.id, path: 'x.txt', content: 42 })).rejects.toMatchObject({ code: 'invalid_params' })
      expect(existsSync(join(f.repo, 'x.txt'))).toBe(false)
    })
  })
})
