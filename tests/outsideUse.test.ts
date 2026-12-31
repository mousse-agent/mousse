/**
 * Who works in a folder now (`readOutsideUse`), with a real program in a real folder. Missing it takes the folder from under
 * a person's terminal; seeing one that is not there means the folder is never cleaned up.
 *
 * Inputs that change the outcome: where the program is (the folder, below it, beside it under a longer name, above it, a
 * folder deleted since), how the folder is named (other letters, a link to it), whose program it is (our own), that it ended, and a look
 * that failed or was cut short.
 */
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { parseLsofPrograms, readOutsideUse } from '../src/mms/worktree/outsideUse'

const proc = vi.hoisted(() => ({ fails: (_path: string): boolean => false }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const readFile = async (path: string, ...rest: []): Promise<unknown> => {
    if (proc.fails(String(path))) throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' })
    return actual.readFile(path, ...rest)
  }
  return { ...actual, readFile, default: { ...actual, readFile } }
})

const undo: Array<() => unknown> = []
afterEach(async () => { for (const step of undo.splice(0).reverse()) await step() })

function folder(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-outside-')))
  undo.push(() => rmSync(root, { recursive: true, force: true }))
  for (const name of ['wt', 'wt é/src/deep', 'wt é/build']) mkdirSync(join(root, name), { recursive: true })
  return root
}
/** A program with its current folder in `cwd`, until `end` or the test's end. */
async function program(cwd: string): Promise<() => Promise<void>> {
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("up"); process.stdin.resume()'], { cwd, stdio: ['pipe', 'pipe', 'inherit'] })
  const ended = once(child, 'exit')
  const end = async (): Promise<void> => { child.kill('SIGKILL'); await ended }
  undo.push(end)
  await once(child.stdout, 'data')
  return end
}

/** The way each system is read. `lsof` is macOS's; where it is installed it answers the same on Linux. */
const ways: NodeJS.Platform[] = [
  ...(process.platform === 'linux' ? ['linux' as const] : []),
  ...(process.platform !== 'win32' && spawnSync('lsof', ['-v']).status === 0 ? ['darwin' as const] : [])
]

test('on macOS and Linux there is a way to look', () => {
  if (process.platform === 'win32') expect(ways).toEqual([])
  else expect(ways).toContain(process.platform)
})

describe.each(ways)('read as on %s', (platform) => {
  // On Linux Node names its first thread, `node-MainThread` or `MainThread` by its version, and `lsof` tells that name.
  const NODE_HERE = expect.stringMatching(platform === 'linux' ? /^node is running in this folder$/ : /^(node.*|MainThread) is running in this folder$/)
  test('a program in the folder or below it is named, one beside or above it is not, and it no longer is once it ended', async () => {
    const root = folder(), wt = join(root, 'wt é')
    symlinkSync(wt, join(root, 'link'))
    const end = await program(join(wt, 'src'))
    const use = await readOutsideUse(platform)
    expect([wt, join(wt, 'src'), join(root, 'link')].map((path) => use.in(path))).toEqual([NODE_HERE, NODE_HERE, NODE_HERE])
    expect([join(wt, 'src', 'deep'), join(wt, 'build'), join(root, 'wt')].map((path) => use.in(path))).toEqual([undefined, undefined, undefined])

    await end()
    expect((await readOutsideUse(platform)).in(wt)).toBeUndefined()
  })
})

test.skipIf(process.platform === 'win32')('our own process does not count', async () => {
  const root = folder(), before = process.cwd()
  undo.push(() => process.chdir(before))
  process.chdir(join(root, 'wt é'))
  const use = await readOutsideUse()
  expect(use.in(join(root, 'wt é'))).toBeUndefined()
  // The look did see programs: others are somewhere.
  expect(use.in('/')).toEqual(expect.any(String))
})

test.runIf(process.platform === 'linux')('a program that could not be read is an error, never "nobody"', async () => {
  const root = folder()
  await program(join(root, 'wt'))
  undo.push(() => { proc.fails = () => false })
  proc.fails = (path) => path.endsWith('/comm') && !path.includes(`/${process.pid}/`)
  await expect(readOutsideUse()).rejects.toThrow('EMFILE')
})

test.runIf(process.platform === 'linux')('a program whose own folder was deleted under it still works in the worktree', async () => {
  const root = folder(), wt = join(root, 'wt é'), other = join(root, 'wt')
  await program(join(wt, 'build'))
  // The worktree itself deleted and made again: the terminal at its path is still the person's place of work.
  await program(other)
  rmSync(join(wt, 'build'), { recursive: true })
  rmSync(other, { recursive: true }); mkdirSync(other)
  const use = await readOutsideUse()
  expect([use.in(wt), use.in(other)]).toEqual(['node is running in this folder', 'node is running in this folder'])
})

/** Recorded from `lsof -w -a -u <uid> -d cwd -F pcn` (lsof 4.99.4 on Linux, whose field output macOS's shares); folders renamed. */
const RECORDED = 'p3097\ncnpm exec tavily\nfcwd\nn/home/me/work/thread-2\np3851\ncnode-MainThread\nfcwd\nn/home/me/work/thread-2\np352388\ncbash\nfcwd\nn/tmp/caf é/x\n'

test('each program of an lsof listing, with its name and folder', () => {
  expect(parseLsofPrograms(RECORDED)).toEqual([
    { pid: 3097, name: 'npm exec tavily', folder: '/home/me/work/thread-2' },
    { pid: 3851, name: 'node-MainThread', folder: '/home/me/work/thread-2' },
    { pid: 352388, name: 'bash', folder: '/tmp/caf é/x' }
  ])
})

describe.skipIf(process.platform === 'win32')('an lsof look that went wrong is an error, never "nobody"', () => {
  const own = `printf 'p${process.pid}\\ncnode\\nfcwd\\nn/\\np7\\ncvim\\nfcwd\\nn/work/wt\\n'`
  const rows: Array<[string, string | undefined, 'answers' | 'throws']> = [
    ['a program ended meanwhile: it exits 1, and what it listed holds', `${own}; exit 1`, 'answers'],
    ['stopped half way through its list', `${own}; kill -TERM $$`, 'throws'],
    ['nothing listed', 'exit 1', 'throws'],
    ['not installed', undefined, 'throws']
  ]
  test.each(rows)('%s', async (_name, script, outcome) => {
    const root = folder(), before = process.env.PATH
    undo.push(() => { process.env.PATH = before })
    if (script !== undefined) { writeFileSync(join(root, 'lsof'), `#!/bin/sh\n${script}\n`); chmodSync(join(root, 'lsof'), 0o755) }
    process.env.PATH = root
    if (outcome === 'throws') await expect(readOutsideUse('darwin')).rejects.toThrow('Could not check which programs are running')
    else expect((await readOutsideUse('darwin')).in('/work/wt')).toBe('vim is running in this folder')
  })
})

test('Windows has nothing to read', async () => {
  expect((await readOutsideUse('win32')).in(tmpdir())).toBeUndefined()
})
