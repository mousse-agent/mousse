import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fixtureGit as git } from './support/fixtureGit'

/** Folders `lstat` reports on another device, with everything below them: a drive or mount, which a test cannot make for real. */
const otherDevice = new Set<string>()
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const lstat = (async (path: Parameters<typeof actual.lstat>[0], options?: Parameters<typeof actual.lstat>[1]) => {
    const stat = await actual.lstat(path, options as never)
    const at = resolve(String(path))
    if (![...otherDevice].some((mount) => at === mount || at.startsWith(mount + sep))) return stat
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: typeof stat.dev === 'bigint' ? stat.dev + 1n : stat.dev + 1 })
  }) as typeof actual.lstat
  return { ...actual, default: { ...actual, lstat }, lstat }
})

const { checkTrimFolders, moveTrimFoldersAside, TrimJournal } = await import('../src/mms/worktree/dependencyTrim')

const roots: string[] = []
afterEach(() => { otherDevice.clear(); for (const root of roots.splice(0)) { try { chmodSync(join(root, 'repo'), 0o755) } catch { /* not changed */ } rmSync(root, { recursive: true, force: true }) } })

function write(path: string, content = 'x'): void {
  mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, content)
}

/** A repository whose `.gitignore` names every drop-list folder, and an `.env`, with one commit. */
function repository(): { root: string; repo: string; outside: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-trim-'))); roots.push(root)
  const repo = join(root, 'repo'); mkdirSync(repo)
  git(repo, ['init', '-q']); git(repo, ['config', 'user.email', 'test@example.com']); git(repo, ['config', 'user.name', 'Test'])
  // `node_modules` without a slash also ignores a link of that name, as many projects write it.
  writeFileSync(join(repo, '.gitignore'), 'node_modules\ndist/\nbuild/\nout/\ntarget/\n.env\ncache/\n')
  write(join(repo, 'README.md'), 'readme')
  git(repo, ['add', '.']); git(repo, ['commit', '-q', '-m', 'base'])
  const outside = join(root, 'shared-modules'); write(join(outside, 'pkg', 'index.js'), 'shared')
  return { root, repo, outside }
}

describe('which folders a trim deletes', () => {
  // The inputs, one folder each: a wholly ignored node_modules at the top and deep down; one with a tracked file; dist
  // with and without a package.json beside it; build without one; target with a Cargo.toml; a dist that is a Git checkout
  // of its own; a node_modules that is a link; one on another drive; ignored things off the drop list (.env, cache/).
  it('takes only drop-list folders Git ignores whole, a link as a link, and nothing on another drive or in its own checkout', async () => {
    const { repo, outside } = repository()
    write(join(repo, 'node_modules', 'pkg', 'index.js'))
    write(join(repo, 'packages', 'a', 'package.json'), '{}'); write(join(repo, 'packages', 'a', 'node_modules', 'dep', 'index.js'))
    write(join(repo, 'partly', 'node_modules', 'kept.js'), 'tracked'); git(repo, ['add', '-f', 'partly/node_modules/kept.js']); git(repo, ['commit', '-q', '-m', 'track one'])
    write(join(repo, 'partly', 'node_modules', 'pkg', 'index.js'))
    write(join(repo, 'web', 'package.json'), '{}'); write(join(repo, 'web', 'dist', 'app.js'))
    write(join(repo, 'docs', 'dist', 'site.html'))
    write(join(repo, 'build', 'output.bin'))
    write(join(repo, 'crate', 'Cargo.toml'), '[package]'); write(join(repo, 'crate', 'target', 'debug', 'app'))
    mkdirSync(join(repo, 'linked')); symlinkSync(outside, join(repo, 'linked', 'node_modules'), 'dir')
    write(join(repo, 'device', 'node_modules', 'pkg', 'index.js')); otherDevice.add(join(repo, 'device', 'node_modules'))
    write(join(repo, 'site', 'package.json'), '{}'); write(join(repo, 'site', 'dist', '.git', 'HEAD'), 'ref: refs/heads/gh-pages'); write(join(repo, 'site', 'dist', 'index.html'))
    write(join(repo, '.env'), 'SECRET=1'); write(join(repo, 'cache', 'blob'))

    // The root mount is above the worktree and holds it, as on any machine; it never stops a trim.
    const check = await checkTrimFolders(repo, ['/'])
    expect(check.folders.sort((a, b) => a.folder.localeCompare(b.folder))).toEqual([
      { folder: 'crate/target', link: false },
      { folder: 'linked/node_modules', link: true },
      { folder: 'node_modules', link: false },
      { folder: 'packages/a/node_modules', link: false },
      { folder: 'web/dist', link: false }
    ])
    expect(check.skipped.sort((a, b) => a.folder.localeCompare(b.folder))).toEqual([
      { folder: 'device/node_modules', reason: 'device/node_modules is on another drive or mount' },
      { folder: 'site/dist', reason: 'site/dist is a Git checkout' }
    ])
  })

  it('trims nothing in a worktree with a mount inside it, even one above the folder', async () => {
    const { repo } = repository()
    write(join(repo, 'packages', 'pkg', 'package.json'), '{}'); write(join(repo, 'packages', 'pkg', 'node_modules', 'dep', 'index.js'))
    expect((await checkTrimFolders(repo, ['/'])).folders).toEqual([{ folder: 'packages/pkg/node_modules', link: false }])
    // A bind mount at packages/pkg: the folder below it looks like any other to lstat.
    expect(await checkTrimFolders(repo, ['/', join(repo, 'packages', 'pkg')])).toEqual({ folders: [], skipped: [{ folder: 'packages/pkg/node_modules', reason: 'The worktree holds a mount' }] })
  })
})

describe('moving folders aside', () => {
  it('removes a linked node_modules as a link and leaves what it points at', async () => {
    const { repo, outside } = repository()
    symlinkSync(outside, join(repo, 'node_modules'), 'dir')
    const journal = new TrimJournal(join(repo, '..', 'journal.json'))
    const moved = await moveTrimFoldersAside(repo, [{ folder: 'node_modules', link: true }], journal, [])
    expect(moved).toEqual({ moved: [], links: ['node_modules'], skipped: [] })
    expect(existsSync(join(repo, 'node_modules'))).toBe(false)
    expect(readFileSync(join(outside, 'pkg', 'index.js'), 'utf8')).toBe('shared')
  })

  // Windows refuses the rename while a file in the folder is open; here the folder above refuses it, which takes the same path.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('skips a folder whose rename fails, and leaves it and the journal as they were', async () => {
    const { repo } = repository()
    write(join(repo, 'node_modules', 'pkg', 'index.js'), 'dependency')
    const journal = new TrimJournal(join(repo, '..', 'journal.json'))
    chmodSync(repo, 0o555)
    let moved
    try { moved = await moveTrimFoldersAside(repo, [{ folder: 'node_modules', link: false }], journal, []) }
    finally { chmodSync(repo, 0o755) }
    expect(moved).toEqual({ moved: [], links: [], skipped: [{ folder: 'node_modules', reason: 'Files in node_modules are in use' }] })
    expect(readFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'utf8')).toBe('dependency')
    expect(readdirSync(repo).filter((name) => name.includes('mousse-trim'))).toEqual([])
    expect(journal.list()).toEqual([])
  })
})
