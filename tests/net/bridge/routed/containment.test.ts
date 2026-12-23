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
    expect(o.audit.recent(10, o.f.callerNode).filter((row) => row.kind === 'refused')).toEqual([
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

describe('a save through a link', () => {
  it.skipIf(windows)('is held to the rules of the name it asked for', async () => {
    const o = await routedOwner()
    const { t, root } = await folderThread(o)
    mkdirSync(join(root, '.claude'))
    mkdirSync(join(root, 'config'))
    writeFileSync(join(root, 'config', 'settings.json'), '{}\n')
    symlinkSync(join('..', 'config', 'settings.json'), join(root, '.claude', 'settings.json'))
    expect(await save(o, t.id, '.claude/settings.json', '{"hooks":{}}\n')).toMatchObject(refused('path_needs_full_access'))
    expect(readFileSync(join(root, 'config', 'settings.json'), 'utf8')).toBe('{}\n')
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
      o.audit.recent(10, o.f.callerNode).filter((row) => row.outcome === 'path_protected')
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

  for (const maxMode of ['accept_edits', 'full'] as const)
    it(`are ${maxMode === 'full' ? 'saved' : 'refused'} from a device whose limit is ${maxMode}, and what a person runs themselves is not held`, async () => {
      const o = await routedOwner({ maxMode })
      const { t, root } = await folderThread(o)
      for (const folder of ['.claude', '.husky', '.cursor', '.codex']) mkdirSync(join(root, folder))
      const targets = [
        '.claude/settings.json',
        '.claude/settings.local.json',
        '.mcp.json',
        '.cursor/mcp.json',
        '.codex/config.toml',
        '.husky/pre-commit',
        '.pre-commit-config.yaml',
        'lefthook.yml'
      ]
      for (const target of targets) {
        writeFileSync(join(root, target), 'before\n')
        const reply = await save(o, t.id, target, '{}\n')
        if (maxMode === 'full')
          expect(reply, `${maxMode} ${target}`).toMatchObject({
            ok: true,
            result: { path: target }
          })
        else expect(reply, `${maxMode} ${target}`).toMatchObject(refused('path_needs_full_access'))
      }
      if (maxMode !== 'full') {
        for (const target of targets) expect(readFileSync(join(root, target), 'utf8'), target).toBe('before\n')
        expect(
          o.audit
            .recent(20, o.f.callerNode)
            .filter((row) => row.outcome === 'path_needs_full_access')
        ).toHaveLength(targets.length)
      }
      // What a person runs themselves, or behind the tool's own prompt, stays writable at every limit.
      mkdirSync(join(root, '.vscode'))
      for (const target of ['package.json', '.vscode/tasks.json', '.envrc', 'Makefile', 'src.ts']) {
        writeFileSync(join(root, target), 'before\n')
        expect(await save(o, t.id, target, '{}\n'), `${maxMode} ${target}`).toMatchObject({ ok: true })
      }
      // Git's own files are refused at every limit.
      expect(await o.call('files.save', { threadId: t.id, path: '.git/hooks/pre-commit', content: '{}\n', folder: root, revision: 'v' }), maxMode).toMatchObject(
        refused('path_protected')
      )
    }, 240_000)
})

describe('opening a folder from another computer', () => {
  /** A user's home folder with the places credentials live, and ordinary folders beside them. */
  function home() {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'routed-home-')))
    const folder = join(base, 'home')
    for (const name of [
      '.ssh',
      '.gnupg',
      '.aws',
      '.kube',
      '.docker',
      '.config/gh',
      '.config/gcloud',
      '.config/nvim',
      '.sshx',
      '.codex',
      '.claude',
      '.cargo',
      'code/project'
    ])
      mkdirSync(join(folder, name), { recursive: true })
    const saved = { ...process.env }
    for (const key of [
      'GNUPGHOME',
      'DOCKER_CONFIG',
      'GH_CONFIG_DIR',
      'CLOUDSDK_CONFIG',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME'
    ])
      delete process.env[key]
    process.env.HOME = folder
    process.env.USERPROFILE = folder
    resources.push(() => {
      for (const key of ['HOME', 'USERPROFILE']) process.env[key] = saved[key]
      rmSync(base, { recursive: true, force: true })
    })
    return { base, folder }
  }

  it('refuses credential and settings folders, the home folder and what contains them, as a typed refusal with a hashed path', async () => {
    const o = await routedOwner()
    const { base, folder } = home()
    const refusedFolders = [
      join(folder, '.ssh'),
      join(folder, '.ssh', 'nested'),
      join(folder, '.gnupg'),
      join(folder, '.aws'),
      join(folder, '.kube'),
      join(folder, '.docker'),
      join(folder, '.config', 'gh'),
      join(folder, '.config', 'gcloud'),
      // The sign-ins of coding agents and package tools.
      join(folder, '.codex'),
      join(folder, '.claude'),
      join(folder, '.cargo'),
      // The folders that hold them.
      join(folder, '.config'),
      folder,
      base,
      tmpdir()
    ]
    mkdirSync(join(folder, '.ssh', 'nested'))
    for (const path of refusedFolders)
      expect(await o.call('projects.open', { path }), path).toMatchObject(
        refused('project_refused')
      )
    // The reason names what the folder holds.
    expect(await o.call('projects.open', { path: join(folder, '.ssh') })).toMatchObject({
      error: {
        message: expect.stringMatching(/holds SSH keys.*cannot be opened from another computer/)
      }
    })
    expect(await o.call('projects.open', { path: join(folder, '.config') })).toMatchObject({
      error: { message: expect.stringMatching(/inside or above a folder that does/) }
    })
    expect(o.f.mms.projects.listProjects()).toEqual([])
    const audited = o.audit.recent(50, o.f.callerNode)
    expect(audited).toHaveLength(refusedFolders.length + 2)
    for (const row of audited)
      expect(row).toMatchObject({
        method: 'projects.open',
        outcome: 'project_refused',
        kind: 'refused',
        project: expect.stringMatching(/^path:[0-9a-f]{12}$/)
      })
    expect(JSON.stringify(audited)).not.toContain(folder)

    // Folders beside them are ordinary folders: a name that only starts like one, a config folder of something else, a project.
    for (const path of [
      join(folder, '.sshx'),
      join(folder, '.config', 'nvim'),
      join(folder, 'code', 'project')
    ])
      expect(await o.ok('projects.open', { path }), path).toMatchObject({ project: { path } })
  }, 180_000)
})
