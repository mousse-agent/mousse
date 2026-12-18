import type { spawn as nodeSpawn } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { grepWorkspace, type GrepWorkspaceOptions } from '../src/mms/files/WorkspaceGrep'
import { buildWorkspaceIndex, type GitRoute, type WorkspaceIndexSnapshot } from '../src/mms/files/WorkspaceIndex'
import { WorkspaceIndexRegistry } from '../src/mms/files/WorkspaceIndexRegistry'
import type { FileGrepResponse } from '../src/shared/types'

const roots: string[] = []
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function tempDir(prefix = 'mousse-grep-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function put(root: string, files: Record<string, string | Buffer>): void {
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, path)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, content)
  }
}

function repo(): string {
  const cwd = tempDir('mousse-grep-repo-')
  git(cwd, 'init', '-b', 'main')
  git(cwd, 'config', 'user.name', 'Grep fixture')
  git(cwd, 'config', 'user.email', 'grep-fixture@example.invalid')
  git(cwd, 'config', 'commit.gpgsign', 'false')
  git(cwd, 'config', 'core.hooksPath', join(cwd, '.no-hooks'))
  return cwd
}

const notARepo = async (): Promise<GitRoute> => ({ ok: false, reason: 'not-a-repo' })
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
const paths = (response: FileGrepResponse): string[] => response.matches.map((match) => match.path).sort()

let registry: WorkspaceIndexRegistry

beforeEach(() => {
  registry = new WorkspaceIndexRegistry({
    build: (root, options) => buildWorkspaceIndex(root, { ...options, detectGit: notARepo })
  })
})

afterEach(() => {
  registry.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function search(root: string, query: string, options: GrepWorkspaceOptions = {}): Promise<FileGrepResponse> {
  return grepWorkspace(root, query, { ...options, deps: { registry, ...options.deps } })
}

/** The same files for both routes: a Git repository and a plain folder. */
const ROUTES: Array<[string, (files: Record<string, string | Buffer>) => string]> = [
  ['git route', (files) => { const root = repo(); put(root, files); return root }],
  ['scan route', (files) => { const root = tempDir(); put(root, files); return root }]
]

describe.each(ROUTES)('grepWorkspace: %s', (name, makeRoot) => {
  const source = name === 'git route' ? 'git' : 'walk'

  it('returns paths with spaces, parentheses and # verbatim', async () => {
    const root = makeRoot({ 'my dir/a b#(1).txt': 'needle\n' })
    expect(paths(await search(root, 'needle'))).toEqual(['my dir/a b#(1).txt'])
  })

  it('searches a query that starts with a dash literally', async () => {
    const root = makeRoot({ 'a.txt': 'run -rf now\n', 'b.txt': 'run now\n' })
    const response = await search(root, '-rf')
    expect(paths(response)).toEqual(['a.txt'])
    expect(response.matches[0].column).toBe(5)
    const option = await search(root, '--no-index')
    expect(option.matches).toEqual([])
  })
})

interface FakeChild extends EventEmitter {
  stdout: PassThrough
  stderr: PassThrough
  killed: boolean
  kill: () => boolean
}

const record = (path: string, line: number, column: number, text: string | Buffer): Buffer =>
  Buffer.concat([Buffer.from(`${path}\0${line}\0${column}\0`), Buffer.from(text), Buffer.from('\n')])

function fakeGit(script: (child: FakeChild) => void): { spawn: typeof nodeSpawn; calls: string[][]; children: FakeChild[] } {
  const calls: string[][] = []
  const children: FakeChild[] = []
  const spawn = ((_command: string, args: string[]) => {
    calls.push(args)
    const child = new EventEmitter() as FakeChild
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.killed = false
    child.kill = () => {
      child.killed = true
      setImmediate(() => child.emit('close', null))
      return true
    }
    children.push(child)
    setImmediate(() => script(child))
    return child
  }) as unknown as typeof nodeSpawn
  return { spawn, calls, children }
}

const gitRoute = (version: [number, number] = [2, 55]) => async (): Promise<GitRoute> => ({ ok: true, version })

describe('grepWorkspace: git arguments and output handling', () => {
  it('passes the query only as the value of -e, before --', async () => {
    const root = tempDir()
    const fake = fakeGit((child) => { child.stdout.end(); child.emit('close', 1) })
    await search(root, '--no-index', { deps: { spawn: fake.spawn, detectGit: gitRoute() } })
    // The settings that keep the repository's programs from running (`repoPrograms`) come first.
    const args = fake.calls[0].slice(fake.calls[0].indexOf('grep'))
    expect(fake.calls[0].slice(0, fake.calls[0].indexOf('grep'))).toContain('core.fsmonitor=false')
    expect(args.slice(0, 2)).toEqual(['grep', '-I'])
    expect(args[args.indexOf('-e') + 1]).toBe('--no-index')
    expect(args.at(-1)).toBe('--')
    expect(args.indexOf('-e')).toBeLessThan(args.indexOf('--'))
    expect(args.filter((arg) => arg === '--no-index')).toHaveLength(1)
    expect(args).toContain('-F')
    expect(args).not.toContain('-E')
  })

  it('parses records split at arbitrary byte boundaries', async () => {
    const root = tempDir()
    // "é" is 2 bytes and the emoji 4, so "needle" starts at byte column 8 and UTF-16 column 5.
    const bytes = Buffer.concat([record('é dir/a.txt', 3, 8, 'é😀 needle\r'), record('b.txt', 1, 1, 'needle')])
    const fake = fakeGit((child) => {
      for (const byte of bytes) child.stdout.write(Buffer.from([byte]))
      child.stdout.end()
      child.emit('close', 0)
    })
    const response = await search(root, 'needle', { deps: { spawn: fake.spawn, detectGit: gitRoute() } })
    expect(response.matches).toEqual([
      { path: 'é dir/a.txt', line: 3, column: 5, matchLength: 6, text: 'é😀 needle', snippetStart: 0 },
      { path: 'b.txt', line: 1, column: 1, matchLength: 6, text: 'needle', snippetStart: 0 }
    ])
  })

  it('never returns a path outside the root or under a skipped directory', async () => {
    const root = tempDir()
    const fake = fakeGit((child) => {
      for (const path of ['../escape.txt', 'a/../../escape.txt', '/etc/passwd', 'C:\\Windows\\win.ini', 'C:win.ini', '\\\\server\\share\\x', 'node_modules/pkg/i.js', 'dist/x.js', 'src/ok.ts']) {
        child.stdout.write(record(path, 1, 1, 'needle'))
      }
      child.stdout.end()
      child.emit('close', 0)
    })
    const response = await search(root, 'needle', { deps: { spawn: fake.spawn, detectGit: gitRoute() } })
    expect(paths(response)).toEqual(['src/ok.ts'])
  })

  it('kills the child and rejects when the search is cancelled', async () => {
    const root = tempDir()
    const hung = fakeGit(() => undefined)
    const controller = new AbortController()
    const running = search(root, 'needle', { signal: controller.signal, timeoutMs: 10_000, deps: { spawn: hung.spawn, detectGit: gitRoute() } })
    // Git starts once the check before it has finished, which runs without blocking.
    await vi.waitFor(() => expect(hung.children).toHaveLength(1))
    controller.abort()
    await expect(running).rejects.toMatchObject({ name: 'AbortError' })
    expect(hung.children[0].killed).toBe(true)

    await expect(search(root, 'needle', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('surfaces a git failure that is not a bad pattern', async () => {
    const root = tempDir()
    const failing = fakeGit((child) => { child.stderr.write('fatal: something broke\n'); child.stdout.end(); child.emit('close', 128) })
    await expect(search(root, 'needle', { deps: { spawn: failing.spawn, detectGit: gitRoute() } })).rejects.toThrow('something broke')
  })
})

describe('grepWorkspace: scan route', () => {
  it('answers a regular expression literally and never builds a RegExp from the query', async () => {
    const root = tempDir()
    put(root, { 'a.txt': `${'a'.repeat(5000)}b\nliteral (a+)+$ here\n` })
    const started = Date.now()
    const evil = await search(root, '(a+)+$', { regex: true })
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(evil.regexError).toBe('Regular expressions need a Git repository')
    expect(evil.matches).toHaveLength(1)
    expect(evil.matches[0]).toMatchObject({ line: 2, column: 9, matchLength: 6 })
    expect(evil.timedOut).toBe(false)

    const plain = await search(root, 'literal')
    expect(plain.regexError).toBeUndefined()
  })

  it('does not search ignored-by-skip directories or follow links out of the root', async () => {
    const outside = tempDir('mousse-grep-outside-')
    put(outside, { 'secret.txt': 'needle\n' })
    const root = tempDir()
    put(root, { 'node_modules/p/i.js': 'needle\n', 'ok.txt': 'needle\n' })
    symlinkSync(outside, join(root, 'linkdir'), 'junction')
    expect(paths(await search(root, 'needle'))).toEqual(['ok.txt'])
  })

  it('checks the physical location again before reading an indexed path', async () => {
    const outside = tempDir('mousse-grep-outside-')
    put(outside, { 'secret.txt': 'needle\n' })
    const root = tempDir()
    put(root, { 'ok.txt': 'needle\n' })
    symlinkSync(outside, join(root, 'linkdir'), 'junction')
    const read: string[] = []
    const snapshot = {
      root, source: 'walk', files: ['linkdir/secret.txt', 'ok.txt'], folders: [], lowerFiles: [], lowerFolders: [],
      builtAt: Date.now(), truncated: false, complete: true
    } as WorkspaceIndexSnapshot
    const response = await search(root, 'needle', {
      deps: {
        registry: { getComplete: async () => ({ snapshot, indexing: false }) },
        readCapped: async (absolute) => { read.push(absolute); return Buffer.from('needle\n') }
      }
    })
    expect(paths(response)).toEqual(['ok.txt'])
    expect(read).toEqual([join(root, 'ok.txt')])
  })

  it('does not read a path that escapes the root even when the index lists it', async () => {
    const root = tempDir()
    const read: string[] = []
    const snapshot = {
      root, source: 'walk', files: ['../escape.txt', 'a/../../escape.txt', '/etc/hosts'], folders: [], lowerFiles: [], lowerFolders: [],
      builtAt: Date.now(), truncated: false, complete: true
    } as WorkspaceIndexSnapshot
    const response = await search(root, 'needle', {
      deps: {
        registry: { getComplete: async () => ({ snapshot, indexing: false }) },
        readCapped: async (absolute) => { read.push(absolute); return Buffer.from('needle\n') }
      }
    })
    expect(response.matches).toEqual([])
    expect(read).toEqual([])
  })

  it('rejects when cancelled while waiting for the index', async () => {
    const root = tempDir()
    const controller = new AbortController()
    const running = search(root, 'needle', {
      signal: controller.signal,
      timeoutMs: 10_000,
      deps: { detectGit: notARepo, registry: { getComplete: () => new Promise(() => undefined) } }
    })
    await sleep(10)
    controller.abort()
    await expect(running).rejects.toMatchObject({ name: 'AbortError' })
  })
})
