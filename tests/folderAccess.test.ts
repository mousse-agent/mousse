import { execFileSync } from 'child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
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
    await gate.ready(['/Volumes/Usb/third'], { whenNotAnswering: 'fail' })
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
    { on: 'another volume', folder: '/Volumes/Usb/code/app', notAnswering: '/Volumes/Usb/code/app' }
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
