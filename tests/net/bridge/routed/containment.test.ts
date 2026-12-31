/**
 * What another of the user's computers can reach through the routed file, Git, review and Undo
 * methods stays inside the thread's folder, and a window of this computer is not held to it.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dispatchMethod } from '../../../../src/mms/protocol/handlers'
import { ThreadWorkspaceManager } from '../../../../src/mms/workspace/ThreadWorkspaceManager'
import { cleanup, resources } from '../hub/fixture'
import { repo, routedOwner } from './routedFixture'

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

const windows = process.platform === 'win32'
const folderLink = (target: string, path: string): void =>
  symlinkSync(target, path, windows ? 'junction' : 'dir')

type Owner = Awaited<ReturnType<typeof routedOwner>>

/**
 * A thread with a folder of its own on the owner, and a folder beside it. The folder is provisioned the way
 * the first routed save does it, from a repository that already commits `seed.txt`: a routed save for the
 * seed ran a whole checkpoint, and every test here pays for it.
 */
async function folderThread(o: Owner) {
  const path = repo()
  const project = o.f.mms.projects.openProject(path)
  const t = o.thread('Works on files', project.id, path)
  writeFileSync(join(path, 'seed.txt'), 'seed\n')
  execFileSync('git', ['add', 'seed.txt'], { cwd: path, stdio: 'pipe' })
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture seed'], { cwd: path, stdio: 'pipe' })
  await new ThreadWorkspaceManager(o.f.mms.threads.getThreadDir(t.id)).provision(t.id, 'main', path)
  const root = new ThreadWorkspaceManager(o.f.mms.threads.getThreadDir(t.id)).load()!.worktreePath
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'routed-outside-')))
  resources.push(() => rmSync(outside, { recursive: true, force: true }))
  writeFileSync(join(outside, 'secret.txt'), 'topsecret\n')
  writeFileSync(join(outside, 'pic.png'), 'png')
  return { t, root, outside, project, path }
}

/** Opens a file and saves it from another computer, as its editor does. */
async function save(o: Owner, threadId: string, path: string, content: string) {
  const { folder, revision } = await o.ok('files.read', { threadId, path })
  return o.call('files.save', { threadId, path, content, folder, revision })
}

/** A call as a Mousse window of this computer makes it. */
function windowCall(o: Owner, method: string, params: Record<string, unknown>): Promise<any> {
  return dispatchMethod(
    {
      mms: o.f.mms,
      globalSequence: () => 0,
      connection: {
        id: 'window-1',
        clientType: 'gui',
        capabilities: new Set(),
        binding: { profileId: o.f.mms.getProfileId(), epoch: 1 },
        lifetime: new AbortController().signal
      }
    },
    method,
    params
  )
}

const refused = (code: string) => ({ ok: false, error: { code } })

describe('a link that leads out of the thread folder', () => {
  it('is not followed for listing, reading, previews or saving, and a window of this computer still follows it', async () => {
    const o = await routedOwner()
    const { t, root, outside } = await folderThread(o)
    folderLink(outside, join(root, 'out'))
    const asked = { threadId: t.id }
    for (const [method, params] of [
      ['files.list', { path: 'out' }],
      ['files.read', { path: 'out/secret.txt' }],
      ['files.readAsset', { path: 'out/pic.png' }],
      ['files.save', { path: 'out/secret.txt', content: 'planted', folder: root, revision: 'v' }]
    ] as const)
      expect(
        await o.call(method, { ...asked, ...params }),
        `${method} ${params.path}`
      ).toMatchObject(refused('path_outside_folder'))
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('topsecret\n')
    // The refusal is audited as a refused change.
    expect(o.audit.recent(10, [o.f.callerNode]).filter((row) => row.kind === 'refused')).toEqual([
      expect.objectContaining({ method: 'files.save', outcome: 'path_outside_folder' })
    ])
    // The search never offers a file it cannot read.
    const found = await o.ok('files.grep', { ...asked, query: 'topsecret' })
    expect(JSON.stringify(found)).not.toContain('secret.txt')

    // The user's own window opens it as before.
    expect(
      (await windowCall(o, 'files.read', { threadId: t.id, path: 'out/secret.txt' })).content
    ).toBe('topsecret\n')
    expect(
      (await windowCall(o, 'files.list', { threadId: t.id, path: 'out' })).entries.map(
        (e: any) => e.name
      )
    ).toContain('secret.txt')
  }, 180_000)
})

describe('a save from another computer', () => {
  it('is refused, and changes neither folder, once the thread works in another folder than the file was opened from', async () => {
    const o = await routedOwner()
    const path = repo()
    const t = o.thread('Moves', o.f.mms.projects.openProject(path).id, path)
    const { folder, revision, content } = await o.ok('files.read', { threadId: t.id, path: 'a.txt' })
    expect(folder).toBe(realpathSync(path))
    const { worktreePath } = await new ThreadWorkspaceManager(o.f.mms.threads.getThreadDir(t.id)).provision(t.id, 'main', path)
    const asked = { threadId: t.id, path: 'a.txt', content: 'mine\n', folder, revision }
    expect(await o.call('files.save', asked)).toMatchObject(refused('file_folder_changed'))
    expect(await o.call('files.read', { threadId: t.id, path: 'a.txt', folder })).toMatchObject(refused('file_folder_changed'))
    for (const root of [path, worktreePath]) expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe(content)
    // Opened again, it saves where the thread works now.
    expect(await save(o, t.id, 'a.txt', 'mine\n')).toMatchObject({ ok: true })
    expect(readFileSync(join(worktreePath, 'a.txt'), 'utf8')).toBe('mine\n')
    expect(readFileSync(join(path, 'a.txt'), 'utf8')).toBe(content)
  }, 60_000)
})

describe("Git's own files and Mousse's control files", () => {
  it('cannot be written from another computer, and nothing is created when one is refused', async () => {
    const o = await routedOwner()
    const { t, root } = await folderThread(o)
    const hook = '#!/bin/sh\necho owned\n'
    for (const path of [
      '.git/hooks/pre-commit',
      '.GIT/hooks/pre-commit',
      'vendor/lib/.git/config',
      '.git',
      '.mousse/task-progress.json',
      '.mousse/materialized-inputs.exclude'
    ])
      expect(
        await o.call('files.save', { threadId: t.id, path, content: hook, folder: root, revision: 'v' }),
        path
      ).toMatchObject(refused('path_protected'))
    expect(existsSync(join(root, 'vendor'))).toBe(false)
    expect(readFileSync(join(root, '.git'), 'utf8')).toMatch(/^gitdir: /)
    expect(
      o.audit.recent(10, [o.f.callerNode]).filter((row) => row.outcome === 'path_protected')
    ).toHaveLength(6)
    // A file that only looks like one is an ordinary file.
    mkdirSync(join(root, '.mousse'))
    for (const path of ['.gitignore', '.mousse/notes.md']) {
      writeFileSync(join(root, path), 'before\n')
      expect(await save(o, t.id, path, 'after\n'), path).toMatchObject({ ok: true, result: { path } })
      expect(readFileSync(join(root, path), 'utf8')).toBe('after\n')
    }
  }, 180_000)
})

describe('files that start programs by themselves', () => {
  it("are saved by somebody with Full; Git's own files by nobody", async () => {
    const o = await routedOwner()
    const { t, root } = await folderThread(o)
    for (const folder of ['.claude', '.husky', '.cursor', '.codex']) mkdirSync(join(root, folder))
    for (const target of ['.claude/settings.json', '.mcp.json', '.cursor/mcp.json', '.codex/config.toml', '.husky/pre-commit', 'package.json']) {
      writeFileSync(join(root, target), 'before\n')
      expect(await save(o, t.id, target, '{}\n'), target).toMatchObject({ ok: true, result: { path: target } })
    }
    expect(await o.call('files.save', { threadId: t.id, path: '.git/hooks/pre-commit', content: '{}\n', folder: root, revision: 'v' })).toMatchObject(refused('path_protected'))
  }, 240_000)
})
