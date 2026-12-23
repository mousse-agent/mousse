/**
 * `editor.folder`: the owner says which folder an editor on another computer opens for a thread. The folder
 * is the thread's ready worktree, else its project's folder, resolved on the owner from the thread id alone,
 * and the reply carries what the caller needs to build a Remote-SSH address.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EDITOR_FOLDER_PATH_MAX, isSafeLoginName, remoteEditorPath } from '../../../../src/shared/bridge/editorFolder'
import {
  forgetResolvedSensitiveFolders,
  sensitiveFolderContaining,
  type FolderRuleEnvironment
} from '../../../../src/mms/files/sensitiveFolders'
import { resolveEditorFolder } from '../../../../src/mms/workspace/editorFolder'
import { ThreadWorkspaceManager } from '../../../../src/mms/workspace/ThreadWorkspaceManager'
import { cleanup, resources } from '../hub/fixture'
import { repo, routedOwner } from './routedFixture'

afterEach(cleanup)

const windows = process.platform === 'win32'

describe('the path of a Remote-SSH address', () => {
  it('accepts a login name only when it is safe in an SSH config’s User line', () => {
    for (const name of ['ana', 'Ana.Maria-2', 'svc_build', 'josé', '日本', 'a'.repeat(64)])
      expect(isSafeLoginName(name), name).toBe(true)
    for (const name of [
      '',
      'Ana Maria',
      'a"b',
      'a#b',
      'a\nb',
      'a b',
      "a'b",
      '-oProxyCommand=x',
      'a/b',
      '.ana',
      'a\\b',
      'DOMAIN\\ana',
      'a'.repeat(65),
      undefined,
      5
    ])
      expect(isSafeLoginName(name), String(name)).toBe(false)
  })

  it('refuses what an address cannot carry', () => {
    const windowsRefused = [
      'C:relative',
      'relative\\path',
      '\\\\server\\share\\app',
      '//server/share/app',
      '\\\\?\\C:\\app',
      '/home/ana/app',
      'C:\\work\\..\\..\\other',
      'C:\\work\\app:stream',
      'C:\\work\\a*b',
      'C:\\work\\app\n'
    ]
    for (const path of windowsRefused) expect(remoteEditorPath(path, 'windows'), path).toBeUndefined()
    const posixRefused = ['relative/path', '', 'C:\\work', '/home/../etc', '/home/ana/\u0000x', '/a/b\u001b']
    for (const path of posixRefused) expect(remoteEditorPath(path, 'posix'), path).toBeUndefined()
    expect(remoteEditorPath(`/${'a'.repeat(EDITOR_FOLDER_PATH_MAX)}`, 'posix')).toBeUndefined()
    for (const value of [undefined, null, 5, {}]) expect(remoteEditorPath(value, 'posix')).toBeUndefined()
  })
})

/** What a thread's folder is for a caller on the owner's own system, as a reader of the reply would work it out. */
const expected = (path: string) => (windows ? `/${path.replaceAll('\\', '/')}` : path)

describe('the folder an editor opens for a thread', () => {
  it('is refused, not answered with the project’s folder, while the thread’s worktree is not ready', async () => {
    const o = await routedOwner()
    o.policy.set(o.f.callerNode, { editor: true })
    const primary = repo()
    const project = o.f.mms.projects.openProject(primary)

    // A storage rule removed the checkout: the caller restores it (`workspace.restore`, a row of its own) and asks again.
    const retired = o.thread('Retired', project.id, primary)
    const manager = new ThreadWorkspaceManager(o.f.mms.threads.getThreadDir(retired.id))
    const { worktreePath } = await manager.provision(retired.id, 'main', primary)
    expect(await o.ok('editor.folder', { threadId: retired.id })).toMatchObject({
      path: worktreePath,
      kind: 'worktree'
    })
    rmSync(worktreePath, { recursive: true, force: true })
    for (let attempt = 0; attempt < 2; attempt++) {
      const refused = await o.call('editor.folder', { threadId: retired.id })
      expect(refused).toMatchObject({
        ok: false,
        error: { code: 'workspace_not_ready', details: { threadId: retired.id, state: 'missing' } }
      })
      expect(JSON.stringify(refused)).not.toContain(primary)
      expect(JSON.stringify(refused)).not.toContain(worktreePath)
    }
    // Asking never brings the checkout back.
    expect((await manager.verify()).lifecycle).toBe('missing')

    // Its HEAD moved (an agent committed in it): the worktree is still the thread's folder, as HEAD and the branch are the agent's to move.
    const moved = o.thread('Moved', project.id, primary)
    const movedMeta = await new ThreadWorkspaceManager(o.f.mms.threads.getThreadDir(moved.id)).provision(
      moved.id,
      'main',
      primary
    )
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'outside the thread'], {
      cwd: movedMeta.worktreePath,
      stdio: 'pipe'
    })
    expect(await o.ok('editor.folder', { threadId: moved.id })).toMatchObject({
      path: movedMeta.worktreePath,
      kind: 'worktree'
    })
  }, 180_000)

  it('takes no path, folder or other key from the caller', async () => {
    const o = await routedOwner()
    o.policy.set(o.f.callerNode, { editor: true })
    const primary = repo()
    const project = o.f.mms.projects.openProject(primary)
    const t = o.thread('Asked', project.id, primary)
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'editor-folder-elsewhere-')))
    resources.push(() => rmSync(elsewhere, { recursive: true, force: true }))
    for (const extra of [
      { path: elsewhere },
      { cwd: elsewhere },
      { projectPath: elsewhere },
      { projectId: project.id },
      { folder: elsewhere },
      { expectedJournalGeneration: 0 }
    ])
      await expect(o.call('editor.folder', { threadId: t.id, ...extra }), JSON.stringify(extra)).rejects.toMatchObject({
        code: 'bad_request'
      })
    await expect(o.call('editor.folder', {})).rejects.toMatchObject({ code: 'bad_request' })
    await expect(o.call('editor.folder', { threadId: '' })).rejects.toMatchObject({ code: 'bad_request' })
    // What the owner answers is still its own folder for the thread.
    expect(await o.ok('editor.folder', { threadId: t.id })).toMatchObject({ path: primary })
  }, 120_000)
})

describe('the folder on the owner', () => {
  const directory = (): string => {
    const path = realpathSync(mkdtempSync(join(tmpdir(), 'editor-folder-unit-')))
    resources.push(() => rmSync(path, { recursive: true, force: true }))
    return path
  }

  it('opens a project reached through a link under the link’s name, and checks where the link leads', async () => {
    const real = directory()
    const link = join(directory(), 'linked project')
    symlinkSync(real, link, windows ? 'junction' : 'dir')
    const found = await resolveEditorFolder({
      threadId: 't1',
      threadDirectory: directory(),
      projectPath: link
    })
    expect(found).toMatchObject({ path: link, uriPath: expected(link), kind: 'project' })

    // The same link into a credentials folder is refused: the real path is what is checked.
    const home = directory()
    mkdirSync(join(home, '.aws'))
    const environment: FolderRuleEnvironment = { platform: process.platform, home, env: {} }
    const sensitive = (path: string) => sensitiveFolderContaining(path, environment)
    forgetResolvedSensitiveFolders()
    const toAws = join(directory(), 'innocent')
    symlinkSync(join(home, '.aws'), toAws, windows ? 'junction' : 'dir')
    let thrown: unknown
    try {
      await resolveEditorFolder({ threadId: 't1', threadDirectory: directory(), projectPath: toAws, sensitive })
    } catch (error) {
      thrown = error
    }
    forgetResolvedSensitiveFolders()
    expect(thrown).toMatchObject({ code: 'folder_protected', details: { threadId: 't1' } })
    expect(String((thrown as Error).message)).toContain('AWS credentials')
    for (const spelled of [toAws, home]) expect(String((thrown as Error).message)).not.toContain(spelled)
  })
})
