import { execFileSync } from 'child_process'
import { closeSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { readFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join, sep } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FolderAccessGate, FolderNotAnsweringError, volumeKey, type FolderAccessDeps } from '../src/mms/files/folderAccess'

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((settle) => { resolve = settle })
  return { promise, resolve }
}

/** Whether `promise` settles within a few macrotask turns. */
async function settledSoon(promise: Promise<unknown>): Promise<boolean> {
  let settled = false
  void promise.then(() => { settled = true }, () => { settled = true })
  for (let turn = 0; turn < 20 && !settled; turn += 1) await new Promise((r) => setTimeout(r, 5))
  return settled
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd, stdio: 'ignore' })
}

/** The `/Volumes/<name>` part of a path, else the system volume. */
const byVolumesFolder = (path: string): string => path.split('/').slice(0, 3).join('/').startsWith('/Volumes/') ? path.split('/').slice(0, 3).join('/') : '/'

/** A gate over made-up paths: nothing is a symlink, nothing is a repository. */
function fakeGate(deps: Partial<FolderAccessDeps>): FolderAccessGate {
  return new FolderAccessGate({
    lstat: async () => ({ isSymbolicLink: () => false }),
    commonDir: async () => null,
    keyOf: byVolumesFolder,
    platform: 'darwin',
    ...deps
  })
}

describe('volumeKey', () => {
  it('tells volumes and macOS protected folders apart by path', () => {
    expect(volumeKey('/Volumes/Backup/code/app', 'darwin', '/Users/me')).toBe('/Volumes/Backup')
    expect(volumeKey('/Users/me/Documents/app', 'darwin', '/Users/me')).toBe('/Users/me/Documents')
    expect(volumeKey('/Users/me/Library/Mobile Documents/com~apple~CloudDocs/app', 'darwin', '/Users/me')).toBe('/Users/me/Library/Mobile Documents')
    expect(volumeKey('/Users/me/Library/CloudStorage/Dropbox/app', 'darwin', '/Users/me')).toBe('/Users/me/Library/CloudStorage/Dropbox')
    expect(volumeKey('/Users/me/code/app', 'darwin', '/Users/me')).toBe('/')
    expect(volumeKey('/media/me/usb/app', 'linux', '/home/me')).toBe('/media/me/usb')
    expect(volumeKey('/home/me/app', 'linux', '/home/me')).toBe('/')
  })
})

describe('FolderAccessGate', () => {
  it('never delays a healthy folder behind hung volumes', async () => {
    const probe = vi.fn((path: string) => path.startsWith('/Volumes/Ssd/') ? Promise.resolve() : new Promise<void>(() => undefined))
    const gate = fakeGate({ probe, stuckAfterMs: 60_000 })
    const hung = [gate.ready(['/Volumes/Network/app']), gate.ready(['/Volumes/Usb/app'])]
    await expect(gate.ready(['/Volumes/Ssd/app'])).resolves.toBeUndefined()
    expect(await settledSoon(Promise.race(hung))).toBe(false)
    expect(probe).toHaveBeenCalledTimes(3)
  })

  it('a cancelled wait releases its volume: the stuck check is left behind, and new requests fail at once', async () => {
    const answer = deferred()
    const probe = vi.fn(() => answer.promise)
    const gate = fakeGate({ probe, stuckAfterMs: 60_000 })
    const abort = new AbortController()
    const waiting = gate.ready(['/Volumes/Usb/app'], { signal: abort.signal })
    expect(await settledSoon(waiting)).toBe(false)
    abort.abort(new DOMException('Stopped', 'AbortError'))
    await expect(waiting).rejects.toThrow('Stopped')
    // No new check queues behind the stuck one.
    await expect(gate.ready(['/Volumes/Usb/other'], { whenNotAnswering: 'fail' })).rejects.toBeInstanceOf(FolderNotAnsweringError)
    expect(probe).toHaveBeenCalledTimes(1)
    // A turn waits for the check left behind; once the prompt is answered the volume is trusted again.
    const turn = gate.ready(['/Volumes/Usb/app'])
    expect(await settledSoon(turn)).toBe(false)
    answer.resolve()
    await turn
    await gate.ready(['/Volumes/Usb/third'])
    expect(probe).toHaveBeenCalledTimes(1)
  })

  // One folder's `lstat` hangs and a request for another folder on the same volume follows. No folder read
  // ever answers either: the system volume has nothing to wait for, so it must not wait for one.
  it.each([
    { on: 'the system volume', slow: '/Users/me/slow/app', other: '/Users/me/code/app', outcome: 'still runs', notAnswering: null },
    { on: 'another volume', slow: '/Volumes/Usb/slow/app', other: '/Volumes/Usb/code/app', outcome: 'fails as not answering', notAnswering: '/Volumes/Usb' }
  ])('a hung call on $on: the next request there $outcome', async ({ slow, other, notAnswering }) => {
    const gate = fakeGate({
      lstat: (path) => path.includes('/slow') ? new Promise(() => undefined) : Promise.resolve({ isSymbolicLink: () => false }),
      probe: () => new Promise(() => undefined),
      stuckAfterMs: 20
    })
    const held = gate.ready([slow])
    const request = gate.ready([other], { whenNotAnswering: 'fail' })
    expect(await settledSoon(request)).toBe(true)
    if (notAnswering) await expect(request).rejects.toMatchObject({ code: 'folder_not_answering', volume: notAnswering })
    else await expect(request).resolves.toBeUndefined()
    expect(await settledSoon(held)).toBe(false)
  })

  // A request's folder answers, but its Git lookup answers only after the stuck time, as on a busy computer whose
  // main thread was held past it. Only another volume can count as not answering.
  it.each([
    { on: 'the system volume', folder: '/Users/me/code/app', notAnswering: null },
    { on: 'another volume', folder: '/Volumes/Usb/code/app', notAnswering: '/Volumes/Usb' }
  ])('a Git lookup on $on that outlasts the stuck time', async ({ folder, notAnswering }) => {
    const lookup = deferred()
    const gate = fakeGate({ probe: async () => undefined, commonDir: () => lookup.promise.then(() => null), stuckAfterMs: 20 })
    const request = gate.ready([folder], { whenNotAnswering: 'fail' })
    const settled = await settledSoon(request)
    lookup.resolve()
    if (notAnswering) {
      expect(settled).toBe(true)
      await expect(request).rejects.toMatchObject({ code: 'folder_not_answering', volume: notAnswering })
    } else {
      expect(settled).toBe(false)
      await expect(request).resolves.toBeUndefined()
    }
  })

  it('a symlink on the system volume into another volume waits on that volume', async () => {
    const gate = fakeGate({
      lstat: async (path) => ({ isSymbolicLink: () => path === '/Users/me/usb' }),
      readlink: async () => '/Volumes/Usb',
      probe: () => new Promise(() => undefined),
      stuckAfterMs: 20
    })
    await expect(gate.ready(['/Users/me/usb/app'], { whenNotAnswering: 'fail' })).rejects.toMatchObject({ code: 'folder_not_answering', volume: '/Volumes/Usb' })
  })

  it('a check that runs too long fails waiting requests at once and lets turns keep waiting', async () => {
    const answer = deferred()
    const gate = fakeGate({ probe: () => answer.promise, stuckAfterMs: 20 })
    const request = gate.ready(['/Volumes/Usb/app'], { whenNotAnswering: 'fail' })
    const turn = gate.ready(['/Volumes/Usb/app'])
    await expect(request).rejects.toMatchObject({ code: 'folder_not_answering', volume: '/Volumes/Usb' })
    expect(await settledSoon(turn)).toBe(false)
    answer.resolve()
    await expect(turn).resolves.toBeUndefined()
  })
})

describe('a turn or a fork starting on a volume that is not answering', () => {
  it('gives it a while, then fails naming the folder; the next try fails at once until the volume answers', async () => {
    const answer = deferred()
    const probe = vi.fn(() => answer.promise)
    const gate = fakeGate({ probe, stuckAfterMs: 5, startWaitMs: 200 })
    const first = gate.ready(['/Volumes/Usb/app'], { whenNotAnswering: 'start' })
    // Slow is not stuck: a request would have failed by now.
    expect(await settledSoon(first)).toBe(false)
    await expect(first).rejects.toMatchObject({ code: 'folder_not_answering', volume: '/Volumes/Usb', message: expect.stringMatching(/^The folder \/Volumes\/Usb\/app on .+ isn't answering\. /) })
    const at = Date.now()
    await expect(gate.ready(['/Volumes/Usb/other'], { whenNotAnswering: 'start' })).rejects.toBeInstanceOf(FolderNotAnsweringError)
    expect(Date.now() - at).toBeLessThan(150)
    answer.resolve()
    await new Promise((r) => setTimeout(r, 0))
    await gate.ready(['/Volumes/Usb/app'], { whenNotAnswering: 'start' })
  })

  it('a disk that answers late, before the limit, starts the turn', async () => {
    const gate = fakeGate({ probe: () => new Promise((r) => setTimeout(r, 60)), stuckAfterMs: 5, startWaitMs: 5_000 })
    await gate.ready(['/Volumes/Usb/app'], { whenNotAnswering: 'start' })
  })

  it.each(['start', 'fail'] as const)('reads the folder again though its volume answered a moment ago (%s)', async (whenNotAnswering) => {
    const probe = vi.fn(async () => undefined)
    let now = 1_000
    const gate = fakeGate({ probe, now: () => now })
    await gate.ready(['/Volumes/Usb/app'])
    now += 1_000
    await gate.ready(['/Volumes/Usb/app'])
    expect(probe).toHaveBeenCalledTimes(1)
    await gate.ready(['/Volumes/Usb/app'], { whenNotAnswering })
    expect(probe).toHaveBeenCalledTimes(2)
  })
})

/**
 * A pipe nobody writes to: opening it holds one of Node's few file threads until a writer comes, as a read of a disk that
 * never answers does. Node has 4 of them; with all held, no file of any thread is read any more.
 */
describe.skipIf(process.platform === 'win32')('tries on a folder that never answers', () => {
  let base: string
  const pipes: string[] = []

  beforeEach(() => { base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-dead-folder-'))) })
  afterEach(() => {
    // Opening for reading and writing never waits, and lets every reader still waiting go.
    for (const pipe of pipes.splice(0)) closeSync(openSync(pipe, 'r+'))
    rmSync(base, { recursive: true, force: true })
  })

  /** A read that never answers, one more held thread each time it is called. */
  function hang(): Promise<null> {
    const pipe = join(base, `pipe-${pipes.length}`)
    execFileSync('mkfifo', [pipe])
    pipes.push(pipe)
    return readFile(pipe).then(() => null, () => null)
  }

  it.each([
    { stuck: 'its check', deps: { probe: async () => { await hang() } } },
    // The disk still answers the check, then stops: the look for its repository is what hangs.
    { stuck: 'the look for its repository', deps: { probe: async () => undefined, commonDir: hang } }
  ])('hold one file thread between them when $stuck hangs, however many there are', async ({ deps }) => {
    const gate = fakeGate({ ...deps, stuckAfterMs: 5, startWaitMs: 20 })
    for (let turn = 0; turn < 12; turn += 1) {
      await expect(gate.ready([`/Volumes/Usb/app${turn}`], { whenNotAnswering: turn % 2 ? 'fail' : 'start' })).rejects.toBeInstanceOf(FolderNotAnsweringError)
    }
    expect(pipes).toHaveLength(1)
    writeFileSync(join(base, 'other.txt'), 'read')
    await expect(readFile(join(base, 'other.txt'), 'utf8')).resolves.toBe('read')
  })

  it('nothing trusts an answer from before the volume stopped, nor reads there itself', async () => {
    let stopped = false
    const gate = fakeGate({ probe: async () => { if (stopped) await hang() }, stuckAfterMs: 5, startWaitMs: 20 })
    await gate.ready(['/Volumes/Usb/app'])
    stopped = true
    // Only an answer from the request's own millisecond on counts.
    await new Promise((r) => setTimeout(r, 2))
    // What a window asks at once: each would go on to read there itself.
    const asked = await Promise.allSettled([1, 2, 3, 4, 5, 6].map(() => gate.ready(['/Volumes/Usb/app'], { whenNotAnswering: 'fail' }).then(hang)))
    expect(asked.map((one) => one.status)).toEqual(Array(6).fill('rejected'))
    expect(await settledSoon(gate.ready(['/Volumes/Usb/app']))).toBe(false)
    for (let look = 0; look < 6; look += 1) await expect(gate.read(`/Volumes/Usb/app${look}`, hang)).rejects.toBeInstanceOf(FolderNotAnsweringError)
    expect(pipes).toHaveLength(1)
  })
})

describe('FolderAccessGate on real folders', () => {
  let base: string

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-folder-access-')))
    mkdirSync(join(base, 'internal'), { recursive: true })
    mkdirSync(join(base, 'external'), { recursive: true })
  })

  afterEach(() => rmSync(base, { recursive: true, force: true }))

  /** `external/` stands in for a removable volume whose permission prompt is not answered yet. */
  function gateWithStuckExternal(probed: string[]): FolderAccessGate {
    const external = join(base, 'external')
    return new FolderAccessGate({
      keyOf: (path) => path === external || path.startsWith(external + sep) ? 'external' : 'internal',
      probe: async (path) => {
        probed.push(path)
        if (path.startsWith(external)) await new Promise(() => undefined)
      }
    })
  }

  it("checks a linked worktree's repository on another volume", async () => {
    const repo = join(base, 'external', 'repo')
    mkdirSync(repo)
    git(repo, 'init', '-q')
    writeFileSync(join(repo, 'file.txt'), 'one\n')
    git(repo, 'add', 'file.txt')
    git(repo, 'commit', '-q', '-m', 'one')
    git(repo, 'worktree', 'add', '-q', join(base, 'internal', 'worktree'))
    mkdirSync(join(base, 'internal', 'other'))
    const probed: string[] = []
    const gate = gateWithStuckExternal(probed)
    const waiting = gate.ready([join(base, 'internal', 'worktree')])
    await gate.ready([join(base, 'internal', 'other')])
    expect(await settledSoon(waiting)).toBe(false)
    expect(probed).toContain(join(repo, '.git'))
  })
})
