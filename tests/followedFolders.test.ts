/**
 * `FollowedFolders`: the one place that says files changed, on real folders and repositories.
 *
 * What a view relies on: a change by anyone in a followed folder is told once per burst, with what kind it was; what Git
 * ignores is not; one real folder has one set of watches; nothing is watched once nobody follows; and wherever watching
 * is not possible or stopped, followers are still told to read again.
 */
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { FilesChangedEvent } from '../src/shared/types'
import { liveFileWatchers } from '../src/mms/diagnostics/liveCounts'
import { FollowedFolders } from '../src/mms/files/FollowedFolders'
import { FOLDER_WATCH } from '../src/mms/files/folderWatch'
import { enterFolder } from '../src/mms/git/agentFolders'
import { getWorkspaceIndexRegistry } from '../src/mms/files/WorkspaceIndexRegistry'

/** Where set, a watch of a whole tree is this one, and a test gives it its events (`treeWatch`). */
const tree = vi.hoisted(() => ({ watch: undefined as ((folder: string, heard: (event: string, name: string) => void) => unknown) | undefined }))
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>()
  const watch = (folder: string, options: { recursive?: boolean }, heard: (event: string, name: string | null) => void) =>
    options.recursive && tree.watch ? tree.watch(folder, heard) : real.watch(folder, options, heard)
  return { ...real, watch }
})

let dir: string
let repo: string
let folders: Record<string, string>
let followed: FollowedFolders
let events: FilesChangedEvent[]
const timing = { ...FOLDER_WATCH }
const QUIET = 250
/** Read once: a test that runs into its time-out must not leave another platform to the tests after it. */
const platform = process.platform
const onPlatform = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value })
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' })
const write = (path: string, text = 'x\n') => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text) }

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))

/**
 * What `act` makes followers hear: from the first event, however long a busy computer takes, until it has been quiet.
 * Left out: that everything is to be read once more, as is said after a new folder came to be watched.
 */
async function toldBy(act: () => void): Promise<string[]> {
  return (await everythingToldBy(act)).filter((event) => event !== 'p: files+git')
}
async function everythingToldBy(act: () => void): Promise<string[]> {
  await told()
  events.length = 0
  act()
  await vi.waitFor(() => expect(events.length).toBeGreaterThan(0), { timeout: 10_000 })
  return told()
}
/** The same where `act` makes folders to be watched from now on. That they are is said by telling everything once more. */
async function toldByNewFolders(act: () => void): Promise<string[]> {
  const heard = await toldBy(act)
  await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ changed: ['files', 'git'] })), { timeout: 10_000 })
  return heard
}
/** What they hear of something that is no news. */
async function heardOf(act: () => void): Promise<string[]> {
  await told()
  await pause(QUIET)
  events.length = 0
  act()
  await pause(QUIET)
  return told()
}
async function told(): Promise<string[]> {
  for (let count = -1; count !== events.length;) {
    count = events.length
    await pause(QUIET)
  }
  return events.map((event) => `${event.threadId ?? event.projectId ?? 'root'}: ${[...event.changed].sort().join('+')}`).sort()
}

beforeEach(() => {
  FOLDER_WATCH.quietMs = 50
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-follow-')))
  repo = join(dir, 'repo')
  write(join(repo, 'src/app.ts'))
  write(join(repo, '.gitignore'), 'dist/\n*.log\n')
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'one')
  folders = { p: repo }
  events = []
  followed = new FollowedFolders(async ({ threadId, projectId, root }) => {
    const folder = root ?? folders[(threadId ?? projectId)!]
    return folder ? { folder } : undefined
  })
  followed.on('changed', (event: FilesChangedEvent) => events.push(event))
})

afterEach(async () => {
  onPlatform(platform)
  tree.watch = undefined
  followed.dispose()
  await vi.waitFor(() => expect(liveFileWatchers()).toBe(0))
  Object.assign(FOLDER_WATCH, timing)
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
})

it('tells what changed, once per burst, and nothing Git ignores', async () => {
  await followed.follow('window', [{ projectId: 'p', files: true }])
  expect(await everythingToldBy(() => { for (let n = 0; n < 30; n++) write(join(repo, `src/new${n}.ts`)) })).toEqual(['p: files'])
  expect(await heardOf(() => { write(join(repo, 'dist/deep/out.js')); appendFileSync(join(repo, 'debug.log'), 'line\n') })).toEqual([])
  expect(await everythingToldBy(() => git(repo, 'add', '.'))).toEqual(['p: git'])
  expect((await toldBy(() => git(repo, 'checkout', '-qb', 'team/topic')))).toEqual(['p: git'])
  // A commit and a branch made elsewhere change only refs.
  expect(await toldBy(() => git(repo, 'branch', 'team/deeper/other'))).toEqual(['p: git'])
  // Reading the status, as every view does when told, is not a change: no loop.
  expect(await heardOf(() => execFileSync('git', ['status'], { cwd: repo, stdio: 'pipe', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }))).toEqual([])
})

it('follows folders made, moved and no longer ignored after it began', async () => {
  await followed.follow('window', [{ projectId: 'p', files: true }])
  expect(await toldByNewFolders(() => mkdirSync(join(repo, 'empty/inner'), { recursive: true }))).toEqual(['p: files'])
  expect(await toldBy(() => write(join(repo, 'empty/inner/a.ts')))).toEqual(['p: files'])
  expect(await toldByNewFolders(() => renameSync(join(repo, 'empty'), join(repo, 'moved')))).toEqual(['p: files'])
  expect(await toldBy(() => write(join(repo, 'moved/inner/b.ts')))).toEqual(['p: files'])
  write(join(repo, 'dist/deep/out.js'))
  // Heard first, then watched: what changed in the new folders in between is read by saying so once more.
  await everythingToldBy(() => write(join(repo, '.gitignore'), '*.log\n'))
  await vi.waitFor(() => expect(events.at(-1)).toEqual({ projectId: 'p', changed: ['files', 'git'] }))
  expect(await toldBy(() => write(join(repo, 'dist/deep/out.js'), 'y\n'))).toEqual(['p: files'])
})

it('keeps one set of watches for a folder however many follow it, and none once nobody does', async () => {
  folders.t = join(repo, 'src')
  await followed.follow('one', [{ projectId: 'p', files: true }])
  const alone = liveFileWatchers()
  expect(alone).toBeGreaterThan(0)
  await followed.follow('two', [{ projectId: 'p', files: true }, { threadId: 't', files: true }])
  expect(liveFileWatchers()).toBe(alone)
  // Both windows and the thread working in a folder of the same repository hear of it, once each.
  expect(await toldBy(() => write(join(repo, 'src/app.ts'), 'y\n'))).toEqual(['p: files', 't: files'])
  await followed.follow('one', [])
  expect(await toldBy(() => write(join(repo, 'src/app.ts'), 'z\n'))).toEqual(['p: files', 't: files'])
  const connection = new AbortController()
  await followed.follow('three', [{ projectId: 'p' }], { lifetime: connection.signal })
  await followed.follow('two', [])
  connection.abort()
  await vi.waitFor(() => expect(liveFileWatchers()).toBe(0))
})

it('says a change of a project once when one window shows its branch and another its files', async () => {
  await followed.follow('card', [{ projectId: 'p', files: false }])
  await followed.follow('changes', [{ projectId: 'p', files: true }])
  let entering!: ReturnType<typeof enterFolder>
  expect(await toldBy(() => { entering = enterFolder(repo, new AbortController().signal) })).toEqual(['p: git'])
  const leave = await entering
  expect(await toldBy(leave)).toEqual(['p: git'])
  expect(await toldBy(() => git(repo, 'checkout', '-qb', 'topic'))).toEqual(['p: git'])
  expect(await toldBy(() => git(repo, 'commit', '-q', '--allow-empty', '-m', 'two'))).toEqual(['p: git'])
  // The one that shows the branch hears of it by itself again once the other is gone.
  await followed.follow('changes', [])
  expect(await toldBy(() => git(repo, 'checkout', '-q', 'main'))).toEqual(['p: git'])
})

it('leaves nothing watched when a view closes before its folder is watched', async () => {
  for (const wait of [0, 1, 2, 5, 10, 20]) {
    const opening = followed.follow('window', [{ projectId: 'p', files: true }])
    await pause(wait)
    await Promise.all([opening, followed.follow('window', [])])
  }
  await pause(QUIET)
  expect(liveFileWatchers()).toBe(0)
})

it('watches only HEAD, and the checkout being replaced, for a card that shows a branch, in a worktree too', async () => {
  folders.t = join(dir, 'tree')
  git(repo, 'worktree', 'add', '-q', '-b', 'card', folders.t)
  await followed.follow('window', [{ threadId: 't' }])
  expect(liveFileWatchers()).toBe(2)
  expect(await heardOf(() => { write(join(folders.t!, 'a.ts')); git(folders.t!, 'add', '.') })).toEqual([])
  expect(await toldBy(() => git(folders.t!, 'checkout', '-q', '--detach'))).toEqual(['t: git'])
})

it('follows a tracked file inside a folder a rule ignores, and nothing else there', async () => {
  write(join(repo, 'dist/kept/config.json'))
  git(repo, 'add', '-f', 'dist/kept/config.json')
  await followed.follow('window', [{ projectId: 'p', files: true }])
  expect(await toldBy(() => write(join(repo, 'dist/kept/config.json'), 'y\n'))).toEqual(['p: files'])
  expect(await heardOf(() => write(join(repo, 'dist/other/out.js')))).toEqual([])
})

it('follows an open file and an open folder that Git ignores, and any folder outside a project', async () => {
  write(join(repo, '.git/info/exclude'), '.env\n')
  write(join(repo, '.env'))
  write(join(dir, 'elsewhere/deep/x.txt'))
  await followed.follow('window', [{ root: repo, paths: ['.env'] }, { root: join(dir, 'elsewhere'), paths: ['.'] }])
  expect(await toldBy(() => write(join(repo, '.env'), 'KEY=1\n'))).toEqual(['root: files'])
  expect(await heardOf(() => write(join(repo, 'README.md')))).toEqual([])
  expect(await toldBy(() => write(join(dir, 'elsewhere/y.txt')))).toEqual(['root: files'])
  // Below the folders on screen nobody looks.
  expect(await heardOf(() => write(join(dir, 'elsewhere/deep/z.txt')))).toEqual([])
})

it('follows an open folder that was deleted and made again, as a build does with an ignored one', async () => {
  write(join(repo, 'dist/a.js'))
  await followed.follow('window', [{ root: repo, paths: ['.', 'dist'] }])
  await toldBy(() => { rmSync(join(repo, 'dist'), { recursive: true }); write(join(repo, 'dist/a.js')) })
  expect(await toldBy(() => write(join(repo, 'dist/b.js')))).toEqual(['root: files'])
})

it.runIf(process.platform !== 'win32')('follows the file an open link names', async () => {
  write(join(dir, 'elsewhere/rules.md'))
  symlinkSync(join(dir, 'elsewhere/rules.md'), join(repo, 'src/rules.md'))
  await followed.follow('window', [{ root: join(repo, 'src'), paths: ['rules.md'] }])
  expect(await toldBy(() => appendFileSync(join(dir, 'elsewhere/rules.md'), 'more\n'))).toEqual(['root: files'])
  // And another file once the link names that one.
  write(join(dir, 'other/rules.md'))
  await toldBy(() => { unlinkSync(join(repo, 'src/rules.md')); symlinkSync(join(dir, 'other/rules.md'), join(repo, 'src/rules.md')) })
  expect(await toldBy(() => appendFileSync(join(dir, 'other/rules.md'), 'more\n'))).toEqual(['root: files'])
})

it('hears the first fetch of a repository, and a branch folder that was made again', async () => {
  await followed.follow('window', [{ projectId: 'p', files: true }])
  expect(await toldByNewFolders(() => git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD'))).toEqual(['p: git'])
  git(repo, 'branch', 'team/one')
  await toldByNewFolders(() => { git(repo, 'branch', '-D', 'team/one'); git(repo, 'branch', 'team/two') })
  expect(await toldBy(() => git(repo, 'branch', 'team/three'))).toEqual(['p: git'])
  // Mousse's own refs are no news.
  expect(await heardOf(() => git(repo, 'update-ref', 'refs/mousse/kept', 'HEAD'))).toEqual([])
})

it('hears nothing of a large install in an ignored folder where one watch covers the whole tree', async () => {
  onPlatform('darwin')
  // The events are given here: on Linux, Node makes up a watch of a tree itself and takes a minute for this many files.
  const watching = new Map<string, (event: string, name: string) => void>()
  tree.watch = (folder, heard) => {
    watching.set(folder, heard)
    const watcher = new EventEmitter()
    return Object.assign(watcher, { close: () => { watching.delete(folder); watcher.emit('close') } })
  }
  write(join(repo, 'dist/a.js'))
  await followed.follow('window', [{ projectId: 'p', files: true }])
  expect([...watching.keys()]).toEqual([repo])
  expect(liveFileWatchers()).toBe(1)
  const heard = watching.get(repo)!
  expect(await heardOf(() => { for (let n = 0; n < 6_000; n++) heard('rename', join('dist', `${n}.js`)) })).toEqual([])
  expect(await toldBy(() => heard('change', join('src', 'app.ts')))).toEqual(['p: files'])
})

it('hears of nested files where one watch covers the whole tree, also after only the top folder was on screen', async () => {
  onPlatform('darwin')
  const list = { root: repo, paths: ['.'] }
  await followed.follow('window', [list])
  await followed.follow('window', [list, { projectId: 'p', files: true }])
  await pause(QUIET)
  expect(await toldBy(() => write(join(repo, 'src/app.ts'), 'y\n'))).toEqual(['p: files'])
})

it('looks again for a folder that could not be found at first when it is named again', async () => {
  delete folders.p
  await followed.follow('window', [{ projectId: 'p', files: true }])
  folders.p = repo
  await followed.follow('window', [{ projectId: 'p', files: true }], { again: true })
  expect(await toldBy(() => write(join(repo, 'src/app.ts'), 'y\n'))).toEqual(['p: files'])
})

it('follows for the one who comes as the last one leaves, whichever moment that is', async () => {
  for (let moment = 0; moment < 40; moment++) {
    await followed.follow('leaves', [{ projectId: 'p', files: true }])
    const comes = followed.follow('comes', [{ root: repo, paths: ['.', 'src'] }])
    for (let n = 0; n < moment; n++) await new Promise(setImmediate)
    await Promise.all([comes, followed.follow('leaves', [])])
    await vi.waitFor(() => expect(liveFileWatchers(), `left after ${moment} turns`).toBe(2))
    await followed.follow('comes', [])
    await vi.waitFor(() => expect(liveFileWatchers()).toBe(0))
  }
}, 30_000)

it('follows a folder a rule ignores from the moment a file in it is tracked', async () => {
  write(join(repo, 'dist/config.json'))
  await followed.follow('window', [{ projectId: 'p', files: true }])
  expect(await toldByNewFolders(() => git(repo, 'add', '-f', 'dist/config.json'))).toEqual(['p: git'])
  expect(await toldBy(() => write(join(repo, 'dist/config.json'), 'y\n'))).toEqual(['p: files'])
})

it('hears that another checkout took the place of one whose branch alone is followed, and follows that one', async () => {
  folders.t = join(dir, 'tree')
  for (const name of ['tree', 'other']) git(dir, 'clone', '-q', repo, join(dir, name))
  git(join(dir, 'other'), 'checkout', '-qb', 'another')
  await followed.follow('window', [{ threadId: 't' }])
  expect(await toldBy(() => {
    renameSync(folders.t!, join(dir, 'aside'))
    renameSync(join(dir, 'other'), folders.t!)
  })).toEqual(['t: git'])
  expect(await toldBy(() => git(folders.t!, 'checkout', '-qb', 'new'))).toEqual(['t: git'])
})

it.runIf(process.platform !== 'win32')('reads a folder the system refuses to watch on a timer, and leaves out one below', async () => {
  FOLDER_WATCH.pollMs = 100
  const [closed, below] = [join(dir, 'closed'), join(repo, 'secret')]
  for (const path of [closed, below]) { mkdirSync(path); chmodSync(path, 0o311) }
  try {
    await followed.follow('window', [{ root: closed, paths: ['.'] }])
    await vi.waitFor(() => expect(events.filter(({ root }) => root === closed).length).toBeGreaterThan(1))
    await followed.follow('window', [{ projectId: 'p', files: true }])
    expect(await heardOf(() => undefined)).toEqual([])
    expect(await toldBy(() => write(join(repo, 'src/app.ts'), 'y\n'))).toEqual(['p: files'])
  } finally {
    for (const path of [closed, below]) chmodSync(path, 0o755)
  }
})

it.runIf(process.platform === 'linux')('covers every folder again when a burst in one may have cost another its events', async () => {
  const quiet = join(dir, 'quiet')
  mkdirSync(quiet)
  git(quiet, 'init', '-q')
  folders.q = quiet
  // As if the system's queue were this small: a burst that fills half of it may have pushed out anyone's events.
  FOLDER_WATCH.queuedMax = 200
  await followed.follow('window', [{ projectId: 'p', files: true }, { projectId: 'q', files: true }])
  const burst = (files: number) => () => { for (let n = 0; n < files; n++) writeFileSync(join(repo, `src/${n}`), '') }
  expect(await toldBy(burst(10))).toEqual(['p: files'])
  expect(await toldBy(burst(150))).toContain('q: files+git')
})

it.runIf(process.platform === 'linux')('reads again on a timer when a checkout has too many folders to watch', async () => {
  FOLDER_WATCH.pollMs = 100
  FOLDER_WATCH.foldersMax = 1
  await followed.follow('window', [{ projectId: 'p', files: true }])
  await vi.waitFor(() => expect(liveFileWatchers()).toBe(0))
  await vi.waitFor(() => expect(events.length).toBeGreaterThan(1))
  expect(events[0]).toEqual({ projectId: 'p', changed: ['files', 'git'] })
})

it('says everything changed when a folder goes away and once it is back, and follows the new one', async () => {
  FOLDER_WATCH.pollMs = 100
  await followed.follow('window', [{ projectId: 'p', files: true }])
  expect(await everythingToldBy(() => renameSync(repo, join(dir, 'aside')))).toEqual(['p: files+git'])
  expect(await heardOf(() => undefined)).toEqual([])
  expect((await everythingToldBy(() => renameSync(join(dir, 'aside'), repo))).at(-1)).toBe('p: files+git')
  expect(await toldBy(() => write(join(repo, 'src/after.ts')))).toEqual(['p: files'])
})

it('follows a thread into its new worktree when Mousse says it has one', async () => {
  await followed.follow('window', [{ threadId: 't', files: true }])
  folders.t = join(dir, 'tree')
  git(repo, 'worktree', 'add', '-q', '-b', 'late', folders.t)
  expect(await toldBy(() => followed.announce({ threadId: 't', changed: ['folder', 'files', 'git'] }))).toContain('t: files+folder+git')
  expect(await toldBy(() => write(join(folders.t!, 'src/app.ts'), 'y\n'))).toEqual(['t: files'])
})

it('says when a newer file index replaced the one a search answered from', async () => {
  const index = getWorkspaceIndexRegistry()
  await followed.follow('window', [{ projectId: 'p', files: true }])
  await index.getComplete(repo, { deadline: Date.now() + 5_000 })
  expect(await toldBy(() => write(join(repo, 'src/found.ts')))).toEqual(['p: files'])
  // The first search after a change still answers from the old index, and starts the new one.
  let stale: string[] = []
  expect(await toldBy(() => void index.get(repo).then(({ snapshot }) => { stale = snapshot!.files }))).toEqual(['p: search'])
  expect(stale).not.toContain('src/found.ts')
  expect((await index.get(repo)).snapshot!.files).toContain('src/found.ts')
})

it('has the file index built again for what changed while nobody followed', async () => {
  const index = getWorkspaceIndexRegistry()
  await index.getComplete(repo, { deadline: Date.now() + 5_000 })
  await followed.follow('window', [{ projectId: 'p', files: true }])
  await followed.follow('window', [])
  await index.getComplete(repo, { deadline: Date.now() + 5_000 })
  write(join(repo, 'src/meanwhile.ts'))
  await followed.follow('window', [{ projectId: 'p', files: true }])
  expect(await toldBy(() => void index.get(repo))).toEqual(['p: search'])
  expect((await index.get(repo)).snapshot!.files).toContain('src/meanwhile.ts')
})
