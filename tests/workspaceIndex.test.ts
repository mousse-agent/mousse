import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildWorkspaceIndex, isPhysicallyWithin, type GitRoute } from '../src/mms/files/WorkspaceIndex'

const roots: string[] = []
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function tempDir(prefix = 'mousse-index-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function put(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, path)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, content)
  }
}

function repo(): string {
  const cwd = tempDir('mousse-index-repo-')
  git(cwd, 'init', '-b', 'main')
  git(cwd, 'config', 'user.name', 'Index fixture')
  git(cwd, 'config', 'user.email', 'index-fixture@example.invalid')
  git(cwd, 'config', 'commit.gpgsign', 'false')
  git(cwd, 'config', 'core.hooksPath', join(cwd, '.no-hooks'))
  return cwd
}

const notARepo = async (): Promise<GitRoute> => ({ ok: false, reason: 'not-a-repo' })
const sorted = (values: string[]): string[] => [...values].sort()

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('buildWorkspaceIndex: Git repository', () => {
  it('honours .gitignore, negation and nested .gitignore, and lists untracked files', async () => {
    const cwd = repo()
    put(cwd, {
      '.gitignore': '*.log\n!keep.log\nbuild-cache/\n',
      'a.log': 'x',
      'keep.log': 'x',
      'tracked.txt': 'x',
      'untracked.txt': 'x',
      'build-cache/blob.bin': 'x',
      'sub/.gitignore': 'secret.txt\n',
      'sub/secret.txt': 'x',
      'sub/visible.txt': 'x'
    })
    git(cwd, 'add', 'tracked.txt')

    const snapshot = await buildWorkspaceIndex(cwd)

    expect(snapshot.source).toBe('git')
    expect(snapshot.fallbackReason).toBeUndefined()
    expect(snapshot.complete).toBe(true)
    expect(sorted(snapshot.files)).toEqual(
      sorted(['.gitignore', 'keep.log', 'tracked.txt', 'untracked.txt', 'sub/.gitignore', 'sub/visible.txt'])
    )
    expect(snapshot.folders).toEqual(['sub'])
    expect(snapshot.lowerFiles).toEqual(snapshot.files.map((path) => path.toLowerCase()))
  })

  it('round-trips paths with spaces, unicode and shell characters verbatim', async () => {
    const cwd = repo()
    const names = ['dir with space/ünï cödé #1 (a).txt', 'emoji/😀 note.md', 'plain.txt']
    put(cwd, Object.fromEntries(names.map((name) => [name, 'x'])))

    const snapshot = await buildWorkspaceIndex(cwd)

    expect(sorted(snapshot.files)).toEqual(sorted(names))
    expect(sorted(snapshot.folders)).toEqual(['dir with space', 'emoji'])
    expect(snapshot.files.every((path) => !path.includes('\\'))).toBe(true)
  })
})

describe('buildWorkspaceIndex: walk', () => {
  const walk = (root: string, options: Parameters<typeof buildWorkspaceIndex>[1] = {}) =>
    buildWorkspaceIndex(root, { detectGit: notARepo, ...options })

  describe('symlinks', () => {
    function fixture() {
      const root = tempDir('mousse-index-links-')
      const outside = tempDir('mousse-index-outside-')
      put(root, { 'real/inner.txt': 'x', 'plain.txt': 'x' })
      put(outside, { 'secret.txt': 'x', 'dir/leak.txt': 'x' })
      return { root, outside }
    }

    it('lists an internal directory link as a folder and never descends it', async () => {
      const { root } = fixture()
      symlinkSync(join(root, 'real'), join(root, 'linkin'), 'junction')

      const snapshot = await walk(root)

      expect(snapshot.folders).toContain('linkin')
      expect(snapshot.files).toContain('real/inner.txt')
      expect(snapshot.files.some((path) => path.startsWith('linkin/'))).toBe(false)
    })

    it('skips an external directory link entirely', async () => {
      const { root, outside } = fixture()
      symlinkSync(join(outside, 'dir'), join(root, 'linkout'), 'junction')

      const snapshot = await walk(root)

      expect(snapshot.folders).not.toContain('linkout')
      expect(snapshot.files.some((path) => path.startsWith('linkout/'))).toBe(false)
    })

    it.skipIf(process.platform === 'win32')('skips an external file alias (file symlinks need elevation on Windows)', async () => {
      const { root, outside } = fixture()
      symlinkSync(join(outside, 'secret.txt'), join(root, 'leak.txt'))

      const snapshot = await walk(root)

      expect(snapshot.files).not.toContain('leak.txt')
    })

    it('isPhysicallyWithin follows links to their physical target', async () => {
      const { root, outside } = fixture()
      symlinkSync(join(root, 'real'), join(root, 'linkin'), 'junction')
      symlinkSync(join(outside, 'dir'), join(root, 'linkout'), 'junction')
      const rootReal = realpathSync(root)

      expect(await isPhysicallyWithin(rootReal, join(root, 'plain.txt'))).toBe(true)
      expect(await isPhysicallyWithin(rootReal, join(root, 'linkin', 'inner.txt'))).toBe(true)
      expect(await isPhysicallyWithin(rootReal, join(root, 'linkout', 'leak.txt'))).toBe(false)
      expect(await isPhysicallyWithin(rootReal, join(root, 'missing.txt'))).toBe(false)
    })
  })
})
