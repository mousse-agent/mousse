import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { clearGitPolicyLog, gitPolicyLog, withGitAccess } from '../src/mms/git/gitPolicy'
import { trustRepositoryPrograms } from '../src/mms/git/repoPrograms'
import { measureTree } from '../src/mms/lifecycle/diskMeasure'
import { MousseMainService } from '../src/mms/MousseMainService'
import { GIT_ACCESS } from '../src/mms/protocol/gitAccess'
import { SettingsStore } from '../src/mms/settings/SettingsStore'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { changeSpareUses, checkoutBytes, readSpareUses, SPARE_LIMITS, spareDrive } from '../src/mms/worktree/spareLimits'
import { removeProjectSpare, removeSpare, setSpareWorktrees, spareProbe, SPARE_TIMING, startSpares, tidySpares } from '../src/mms/worktree/spareWorktree'
import { worktreeGit, type WorktreeGit } from '../src/mms/worktree/worktreeCheckout'
import { chooseWorktreeFolder } from '../src/mms/worktree/worktreeFolderSetting'
import { checkWorktreeFolder, forgetWorktreeFolders, refreshWorktreeFolders, setWorktreeFolders } from '../src/mms/worktree/worktreeLayout'

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 })
// The computer's own Git settings stay out of it: `git lfs install` alone changes what a checkout takes.
process.env.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_SYSTEM = '/dev/null'

/**
 * What spare worktrees may take of a computer (#765), and when they go.
 *
 * Inputs:
 * - the size of a repository's files: whole, sparse (cone and patterns), Git LFS, objects that are not on this computer;
 *   at, over and back under the limit; grown since the spare was made; more than Git knows of (a filter)
 * - free space on the drive before a build and while spares are there
 * - several repositories on one drive and on two, used in any order; more than fit, while one's spare is taken, and all
 *   built again after the computer started; the one used last can have no spare
 * - when a repository was last used; its project removed, with and without another project in it, with its folder gone
 * - where new worktrees go: another folder now, shared with another profile, not connected
 * - a stop or Remove in the middle of a build, and a start; a delete that fails; what is remembered damaged
 * - a folder in a spare's place that Mousse did not make: never deleted
 */
const KB = 1024
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

let base: string, home: string, previousHome: string | undefined, info: ReturnType<typeof vi.spyOn>
let threads = 0
let built: string[] = []
const defaults = { limits: { ...SPARE_LIMITS }, drive: { ...spareDrive }, timing: { ...SPARE_TIMING } }

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-spare-limits-')))
  home = join(base, 'home'); mkdirSync(home)
  previousHome = process.env.MOUSSE_HOME; process.env.MOUSSE_HOME = home
  info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
  built = []
  spareProbe.step = (step, folder) => { if (step === 'build-written') built.push(folder) }
  Object.assign(SPARE_TIMING, { afterThreadMs: 0, afterMoveMs: 0 })
  spareDrive.free = async () => 1000 * 1024 ** 3
  await setSpareWorktrees(true)
})
afterEach(async () => {
  spareProbe.step = undefined
  await setSpareWorktrees(false)
  Object.assign(SPARE_LIMITS, defaults.limits); Object.assign(spareDrive, defaults.drive); Object.assign(SPARE_TIMING, defaults.timing)
  vi.restoreAllMocks()
  forgetWorktreeFolders(home); forgetWorktreeFolders(join(base, 'other-profile'))
  if (previousHome === undefined) delete process.env.MOUSSE_HOME; else process.env.MOUSSE_HOME = previousHome
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

async function waitUntil(met: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 30_000
  while (!await met()) {
    if (Date.now() > deadline) throw new Error(`Waited too long for ${what}`)
    await new Promise((resolve) => { setTimeout(resolve, 10) })
  }
}
/** Long enough for a build that should not come. */
const quiet = () => new Promise((resolve) => { setTimeout(resolve, 600) })

/** A repository with one file of `kib` and a small one. */
function repository(name: string, kib = 16) {
  const path = join(base, name)
  mkdirSync(path)
  git(path, 'init', '-q', '-b', 'main'); git(path, 'config', 'user.name', 'Test'); git(path, 'config', 'user.email', 'test@example.test'); git(path, 'config', 'core.autocrlf', 'false')
  const write = (file: string, bytes: number | string): void => {
    mkdirSync(dirname(join(path, file)), { recursive: true })
    writeFileSync(join(path, file), typeof bytes === 'string' ? bytes : Buffer.alloc(bytes, 'x'))
  }
  const commit = (message: string): string => { git(path, 'add', '-A'); git(path, 'commit', '-qm', message); return git(path, 'rev-parse', 'HEAD') }
  write('small.txt', 'small\n'); write('data/large.bin', kib * KB)
  commit('base')
  /** The `spare` folder where its last worktree went. */
  let place = ''
  const id = (): Promise<string> => readSpareUses(home).then((uses) => Object.keys(uses).find((key) => uses[key]!.checkout === path)!)
  const thread = async (): Promise<string> => {
    const thread = `t${++threads}`
    const directory = join(home, 'thread-data', thread)
    mkdirSync(directory, { recursive: true })
    const { worktreePath, repositoryId } = await new ThreadWorkspaceManager(directory).provision(thread, 'main', path)
    const own = join(home, 'repositories', repositoryId, 'worktrees')
    place = join(worktreePath.startsWith(own) ? own : dirname(worktreePath), 'spare')
    return (info.mock.calls.findLast(([line, detail]) => line === '[worktree] made' && (detail as { threadId: string }).threadId === thread)![1] as { files: string }).files
  }
  const ready = (): boolean => existsSync(join(place, 'ready', 'spare.json'))
  const spareAt = (commit: string): Promise<void> => waitUntil(() => { try { return JSON.parse(readFileSync(join(place, 'ready', 'spare.json'), 'utf8')).made.commit === commit } catch { return false } }, `a spare of ${name}`)
  const withSpare = async (): Promise<void> => { await thread(); await spareAt(git(path, 'rev-parse', 'HEAD')); await tidySpares(home) }
  const usedAt = async (at: number): Promise<void> => { const key = await id(); await changeSpareUses(home, (uses) => { uses[key]!.lastUsedAt = at }) }
  const tooLarge = async (): Promise<number | undefined> => (await readSpareUses(home))[await id()]?.tooLargeBytes
  return { path, write, commit, thread, ready, spareAt, withSpare, usedAt, tooLarge, id, place: () => place }
}

describe('the size of a checkout, told before it is written', () => {
  const written = async (cwd: string): Promise<number> => {
    const { bytes } = await measureTree(cwd, { mode: 'usage', filesOnly: true, budgetMs: 30_000 })
    const own = lstatBytes(join(cwd, '.git'))
    return bytes - own
  }
  const lstatBytes = (path: string): number => Math.ceil(readFileSync(path).length / 4096) * 4096
  const worktree = (repo: string, ...options: string[]): string => { const path = join(base, `wt${++threads}`); git(repo, 'worktree', 'add', '-q', '--detach', ...options, path); return path }

  // Windows and some Linux drives count a file's space otherwise.
  it.runIf(process.platform === 'darwin').each([
    { name: 'a whole checkout', patterns: undefined },
    { name: 'a sparse checkout of folders', patterns: ['--cone', 'app/deep'] },
    { name: 'a sparse checkout of patterns', patterns: ['--no-cone', '/app/', '!/app/deep/', '*.md'] }
  ])('is what $name takes on the disk', async ({ patterns }) => {
    const { path, write, commit } = repository('repo', 300)
    write('app/a.bin', 40 * KB); write('app/deep/b.bin', 9 * KB); write('app/other/c.bin', 70 * KB); write('docs/read.md', 'read\n'); write('empty', '')
    const head = commit('more')
    git(path, 'config', 'extensions.worktreeConfig', 'true')
    const cwd = worktree(path, '--no-checkout')
    if (patterns) git(cwd, 'sparse-checkout', 'set', ...patterns)
    const told = await checkoutBytes(cwd, head)
    git(cwd, 'checkout', '-q', '--detach', 'HEAD')
    expect(existsSync(join(cwd, 'data', 'large.bin'))).toBe(!patterns)
    expect(told).toBe(await written(cwd))
  })

  it('counts a Git LFS file, not its pointer, unless Git LFS leaves the pointer there', async () => {
    const { path, write, commit } = repository('repo')
    const pointer = (size: number): string => `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize ${size}\n`
    write('one.bin', pointer(5 * 1024 * KB)); write('two.bin', pointer(3)); write('note.txt', `${pointer(9)}and more text\n`)
    const head = commit('lfs')
    const plain = await checkoutBytes(path, head)
    git(path, 'config', 'filter.lfs.smudge', 'git-lfs smudge -- %f'); git(path, 'config', 'filter.lfs.process', 'git-lfs filter-process')
    expect(await checkoutBytes(path, head)).toBe(plain + 5 * 1024 * KB - 4 * KB)
    git(path, 'config', 'filter.lfs.smudge', 'git-lfs smudge --skip -- %f'); git(path, 'config', 'filter.lfs.process', 'git-lfs filter-process --skip')
    expect(await checkoutBytes(path, head)).toBe(plain)
  })

  it('is not told, and nothing is downloaded, when a file is not on this computer', async () => {
    const origin = repository('origin')
    git(origin.path, 'config', 'uploadpack.allowFilter', 'true')
    git(base, 'clone', '-q', '--no-checkout', '--filter=blob:none', `file://${origin.path}`, 'partial')
    const partial = join(base, 'partial')
    const objects = (): string => git(partial, 'count-objects', '-v')
    const before = objects()
    await expect(checkoutBytes(partial, 'HEAD')).rejects.toThrow()
    expect(objects()).toBe(before)
  })

  it('counts every path of a sparse checkout with a Git that cannot name its own', async () => {
    const { path } = repository('repo', 64)
    const whole = await checkoutBytes(path, 'HEAD')
    git(path, 'sparse-checkout', 'set', 'none')
    const older: WorktreeGit = (cwd, args, input) => args.includes('check-rules') ? Promise.reject(new Error('usage')) : worktreeGit(cwd, args, input)
    expect([await checkoutBytes(path, 'HEAD', older), await checkoutBytes(path, 'HEAD')]).toEqual([whole, 4 * KB])
  })
})

describe('a repository too large for a spare', () => {
  beforeEach(() => { SPARE_LIMITS.spareBytes = 100 * KB })

  it('gets none and nothing is written for it, its size is kept, and it gets one once it is smaller', async () => {
    const repo = repository('repo', 200)
    await repo.thread()
    await waitUntil(async () => await repo.tooLarge() !== undefined, 'its size')
    expect(await repo.tooLarge()).toBe(204 * KB)
    expect(await repo.thread()).toBe('checkout')
    await quiet()
    expect([built, repo.ready(), readdirSync(repo.place())]).toEqual([[], false, []])
    repo.write('data/large.bin', 96 * KB); await repo.spareAt(repo.commit('at the limit'))
    expect(await repo.tooLarge()).toBeUndefined()
    expect(await repo.thread()).toBe('spare')
  })

  it('counts only its own paths when its worktrees are sparse', async () => {
    const repo = repository('repo', 200)
    writeFileSync(join(repo.path, '.git', 'patterns'), 'app\n'); repo.write('app/a.txt', 'a\n'); repo.commit('app')
    git(repo.path, 'config', 'extensions.worktreeConfig', 'true'); git(repo.path, 'config', 'mousse.sparseCheckout', '.git/patterns')
    await repo.withSpare()
    expect(await repo.thread()).toBe('spare')
  })

  it('loses the one it has when it grows past the limit', async () => {
    const repo = repository('repo')
    await repo.withSpare()
    repo.write('data/more.bin', 100 * KB); repo.commit('more')
    await waitUntil(async () => await repo.tooLarge() !== undefined, 'its size')
    await waitUntil(() => !readdirSync(repo.place()).length, 'the spare to go')
    expect(built).toHaveLength(1)
  })

  it('counts what a filter writes, and does not try for ever', async () => {
    const repo = repository('repo')
    repo.write('.gitattributes', 'small.txt filter=grow\n')
    git(repo.path, 'config', 'filter.grow.smudge', 'cat; head -c 200000 /dev/zero'); git(repo.path, 'config', 'filter.grow.clean', 'head -n 1')
    repo.commit('filter'); trustRepositoryPrograms(repo.path)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    // Once for a commit, and for two commits in all.
    for (const builds of [1, 2, 2]) {
      for (let n = 0; n < (builds === 1 ? 2 : 1); n++) { await repo.thread(); await quiet() }
      expect([built.length, repo.ready(), readdirSync(repo.place())]).toEqual([builds, false, []])
      repo.write('more.txt', `${threads}\n`); repo.commit('more'); await quiet()
    }
    expect(await repo.tooLarge()).toBeGreaterThan(200_000)
  })
})

describe('the space on a drive', () => {
  it('stays free: a spare is built only when enough is left after it', async () => {
    const repo = repository('repo')
    const size = 20 * KB
    spareDrive.free = async () => SPARE_LIMITS.leaveFreeBytes + size - 1
    await repo.thread(); await quiet()
    expect([built, repo.ready(), readdirSync(repo.place())]).toEqual([[], false, []])
    spareDrive.free = async () => SPARE_LIMITS.leaveFreeBytes + size
    await repo.withSpare()
  })

  it('is freed of every spare when little is left, and a spare stays until then', async () => {
    const [one, two] = [repository('one'), repository('two')]
    await one.withSpare(); await two.withSpare()
    spareDrive.free = async () => SPARE_LIMITS.lowFreeBytes
    await tidySpares(home)
    expect([one.ready(), two.ready()]).toEqual([true, true])
    spareDrive.free = async () => SPARE_LIMITS.lowFreeBytes - 1
    await tidySpares(home)
    expect([readdirSync(one.place()), readdirSync(two.place())]).toEqual([[], []])
  })

  it('has spares up to its share, of the repositories used last, and each drive has its own share', async () => {
    const repos = ['one', 'two', 'three'].map((name) => repository(name))
    const [one, two, three] = repos as [typeof repos[0], typeof repos[0], typeof repos[0]]
    const ready = () => repos.map((repo) => repo.ready())
    // Two of these fit.
    SPARE_LIMITS.driveBytes = 50 * KB
    const together: number[] = []
    spareProbe.step = (step, folder) => { if (step === 'build-written') { built.push(folder); together.push(ready().filter(Boolean).length + 1) } }
    for (const repo of repos) await repo.withSpare()
    expect(ready()).toEqual([false, true, true])
    // The first made room before the third was written.
    expect(together).toEqual([1, 2, 2])
    // The first is used again, so the second was used longest ago.
    await one.withSpare()
    expect(ready()).toEqual([true, false, true])
    // A project that moves is no use of it: its spare does not push out one that was used later.
    const builds = built.length
    two.write('small.txt', 'moved\n'); two.commit('moved')
    await quiet(); await tidySpares(home)
    expect([ready(), built.length]).toEqual([[true, false, true], builds])
    spareDrive.device = async (path) => path === two.place() ? 'another' : 'first'
    await two.withSpare(); await tidySpares(home)
    expect(ready()).toEqual([true, true, true])
    SPARE_LIMITS.driveBytes = 30 * KB
    await tidySpares(home)
    expect(ready()).toEqual([true, true, false])
    expect(three.place()).not.toBe('')
  })
})

describe('more repositories than fit a drive\'s share', () => {
  it('have no spare built that would be deleted again: one build for each thread, and after the computer started one for each that fits', async () => {
    const repos = ['one', 'two', 'three', 'four'].map((name) => repository(name))
    // Two of these fit.
    SPARE_LIMITS.driveBytes = 50 * KB
    for (const repo of repos) await repo.withSpare()
    built = []
    for (const [n, repo] of [repos[3]!, repos[2]!, repos[3]!].entries()) {
      expect(await repo.thread()).toBe('spare')
      await waitUntil(repo.ready, 'the next spare'); await quiet()
      expect(built).toHaveLength(n + 1)
    }
    await setSpareWorktrees(false)
    for (const repo of repos.slice(2)) {
      const path = join(repo.place(), 'ready', 'spare.json'), record = JSON.parse(readFileSync(path, 'utf8'))
      record.made.at = 1_000; writeFileSync(path, JSON.stringify(record))
    }
    built = []
    // The two used last take longest, so the others must know of them from before.
    spareProbe.step = async (step, folder) => {
      if (step === 'build-written') built.push(folder)
      if (step === 'build-made' && repos.slice(2).some((repo) => folder.startsWith(repo.place()))) await quiet()
    }
    await setSpareWorktrees(true); await startSpares(home)
    await waitUntil(() => built.length >= 2 && repos.slice(2).every((repo) => repo.ready()), 'both again'); await quiet()
    expect([repos.map((repo) => repo.ready()), built.length]).toEqual([[false, false, true, true], 2])
  })

  const unable: Array<{ name: string; change: (repo: ReturnType<typeof repository>) => void }> = [
    { name: 'whose folder is gone', change: (repo) => rmSync(repo.path, { recursive: true }) },
    { name: 'that is no repository any more', change: (repo) => rmSync(join(repo.path, '.git'), { recursive: true }) },
    { name: 'that is too large now', change: (repo) => { SPARE_LIMITS.spareBytes = 100 * KB; repo.write('data/more.bin', 100 * KB); repo.commit('more') } },
    { name: 'with too little free for it', change: (repo) => { spareDrive.free = async (path) => path === repo.place() ? 0 : 1000 * 1024 ** 3 } },
    { name: 'whose build fails', change: (repo) => { repo.write('.gitattributes', 'small.txt text\n'); repo.commit('text'); repo.write('small.txt', 'small\r\n'); git(repo.path, '-c', 'core.safecrlf=false', 'update-index', '--add', '--cacheinfo', `100644,${git(repo.path, 'hash-object', '-w', '--no-filters', 'small.txt')},small.txt`); git(repo.path, 'commit', '-qm', 'crlf') } },
    { name: 'with someone\'s folder in the place of its spare', change: (repo) => mkdirSync(join(repo.place(), 'ready')) }
  ]
  it.each(unable)('give their place to the next when the last one used is one $name', async ({ change }) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const [next, last] = [repository('next'), repository('last')]
    // One of these fits.
    SPARE_LIMITS.driveBytes = 30 * KB
    await next.withSpare(); await last.withSpare()
    expect([next.ready(), last.ready()]).toEqual([false, true])
    await setSpareWorktrees(false)
    rmSync(join(last.place(), 'ready'), { recursive: true })
    change(last)
    await setSpareWorktrees(true); await startSpares(home)
    await next.spareAt(git(next.path, 'rev-parse', 'HEAD'))
  })
})

describe('a spare no thread would take', () => {
  it('goes a week after the repository\'s last new worktree, and does not come back when the project moves', async () => {
    const [kept, unused] = [repository('kept'), repository('unused')]
    await kept.withSpare(); await unused.withSpare()
    await kept.usedAt(Date.now() - SPARE_LIMITS.unusedMs + 60_000); await unused.usedAt(Date.now() - SPARE_LIMITS.unusedMs)
    await tidySpares(home)
    expect([kept.ready(), existsSync(unused.place())]).toEqual([true, false])
    unused.write('small.txt', 'moved\n'); unused.commit('moved')
    await quiet()
    expect(existsSync(unused.place())).toBe(false)
    expect(Object.values(await readSpareUses(home)).map(({ checkout }) => checkout)).toEqual([kept.path])
    await unused.withSpare()
  })

  it('goes with its project, unless another project is in the same repository', async () => {
    const [repo, other] = [repository('repo'), repository('other')]
    await repo.withSpare(); await other.withSpare()
    await removeProjectSpare(home, repo.path, [other.path, join(repo.path, 'data')])
    expect([repo.ready(), other.ready()]).toEqual([true, true])
    await removeProjectSpare(home, join(repo.path, 'data'), [other.path, join(base, 'gone')])
    expect([existsSync(repo.place()), other.ready()]).toEqual([false, true])
    // Its folder is gone already.
    renameSync(other.path, join(base, 'moved'))
    await removeProjectSpare(home, other.path, [repo.path])
    expect([existsSync(other.place()), await readSpareUses(home)]).toEqual([false, {}])
  })

  it('goes when its project is removed in Mousse, unless it is in another profile', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    try {
      const [repo, shared] = [repository('repo'), repository('shared')]
      const host = mms.getInstallationHost()!
      const other = await host.getProfileServices(host.manager.create({ displayName: 'Other', slug: 'other' }).id)
      const projects = [repo, shared].map(({ path }) => mms.projects.openProject(path))
      other.projects.openProject(shared.path)
      await repo.withSpare(); await shared.withSpare()
      clearGitPolicyLog()
      for (const { id } of projects) withGitAccess('projects.remove', GIT_ACCESS['projects.remove'], () => mms.projects.removeProject(id))
      await waitUntil(() => !existsSync(repo.place()), 'the spare to go')
      expect(gitPolicyLog()).toEqual([])
      await tidySpares(home)
      expect(shared.ready()).toBe(true)
    } finally { await mms.stop() }
  })

  it('goes when new worktrees go to another folder, also once a drive is back, and that folder is not kept known for it', async () => {
    const settings = new SettingsStore(MousseConfigStore.loadProfile(home))
    const choose = (folder: string | null) => chooseWorktreeFolder(settings, home, home, folder, async () => [])
    const [first, second] = [join(base, 'first'), join(base, 'second')]
    const repo = repository('repo')
    await repo.withSpare()
    const own = repo.place()
    await choose(first)
    await waitUntil(() => !existsSync(own), 'the spare in Mousse\'s own folder to go')

    await refreshWorktreeFolders(); await repo.withSpare()
    const inFirst = repo.place()
    expect(inFirst.startsWith(first)).toBe(true)
    // The thread's worktree keeps the folder known; without it, the spare alone does not.
    for (const name of readdirSync(dirname(inFirst))) if (!['spare', '.mousse-repository.json'].includes(name)) rmSync(join(dirname(inFirst), name), { recursive: true })
    expect((await choose(second)).previous).toEqual([])
    expect(existsSync(inFirst)).toBe(false)

    await refreshWorktreeFolders(); await repo.withSpare()
    const inSecond = repo.place()
    expect(inSecond.startsWith(second)).toBe(true)
    renameSync(second, join(base, 'unplugged'))
    expect((await choose(null)).previous).toEqual([{ folder: second, connected: false }])
    await tidySpares(home)
    renameSync(join(base, 'unplugged'), second)
    expect(repo.ready()).toBe(true)
    await tidySpares(home)
    expect(existsSync(inSecond)).toBe(false)
  })

  it('stays in a folder another profile\'s new worktrees go to', async () => {
    const entry = await checkWorktreeFolder(join(base, 'shared'), home)
    const settings = new SettingsStore(MousseConfigStore.loadProfile(home))
    await chooseWorktreeFolder(settings, home, home, entry.path, async () => [])
    setWorktreeFolders(join(base, 'other-profile'), { worktreeFolder: entry, previousWorktreeFolders: [] })
    await refreshWorktreeFolders()
    const repo = repository('repo')
    await repo.withSpare()
    await chooseWorktreeFolder(settings, home, home, null, async () => [])
    await tidySpares(home)
    expect(repo.ready()).toBe(true)
  })

  it('goes when the next worktree is made in another folder: a repository has one spare', async () => {
    // The other profile's new worktrees still go to Mousse's own folder.
    setWorktreeFolders(join(base, 'other-profile'), { worktreeFolder: null, previousWorktreeFolders: [] })
    const repo = repository('repo')
    await repo.withSpare()
    const own = repo.place()
    await chooseWorktreeFolder(new SettingsStore(MousseConfigStore.loadProfile(home)), home, home, join(base, 'first'), async () => [])
    await refreshWorktreeFolders(); await tidySpares(home)
    expect(existsSync(join(own, 'ready'))).toBe(true)
    await repo.thread()
    await waitUntil(() => repo.ready() && !existsSync(own), 'the spare to be in the new folder only')
    expect(repo.place()).not.toBe(own)
  })

  it('is gone once Remove answers, also while it is written', async () => {
    const repo = repository('repo')
    let go = (): void => undefined, reached = false, removed = false
    spareProbe.step = (step) => { if (step !== 'build-written') return; reached = true; return new Promise<void>((resolve) => { go = resolve }) }
    await repo.thread(); await waitUntil(() => reached, 'the build')
    const removing = removeSpare(home, await repo.id()).then(() => { removed = true })
    await quiet()
    expect([removed, readdirSync(repo.place()).length]).toEqual([false, 1])
    go(); await removing
    expect(existsSync(repo.place())).toBe(false)
  })

  it('goes with a later clean-up when it could not be deleted, as on a drive that was pulled out while it was written', async () => {
    const repo = repository('repo'), away = join(base, 'unplugged')
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let stopped: Promise<void> | undefined
    spareProbe.step = (step, folder) => { if (step === 'build-written') { renameSync(dirname(folder), away); stopped = setSpareWorktrees(false) } }
    await repo.thread(); await waitUntil(() => stopped !== undefined, 'the stop'); await stopped
    renameSync(away, repo.place())
    expect(readdirSync(repo.place())).toEqual([expect.stringMatching(/^build-/)])
    await tidySpares(home)
    expect([readdirSync(repo.place()), warned.mock.calls.length]).toEqual([[], 1])
  })

  it('is one of Mousse\'s own: a folder in its place that Mousse did not make always stays', async () => {
    const repo = repository('repo')
    await repo.withSpare()
    const mine = join(repo.place(), 'ready')
    rmSync(mine, { recursive: true }); mkdirSync(mine); writeFileSync(join(mine, 'keep.txt'), 'keep\n')
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    spareDrive.free = async () => 0
    await tidySpares(home)
    await repo.usedAt(0); await tidySpares(home)
    await removeProjectSpare(home, repo.path, [])
    expect(readFileSync(join(mine, 'keep.txt'), 'utf8')).toBe('keep\n')
  })
})

describe('after a start', () => {
  it('each repository used lately has a spare again, also one whose build the stop cut short', async () => {
    const [cut, whole, old, gone] = ['cut', 'whole', 'old', 'gone'].map((name) => repository(name)) as Array<ReturnType<typeof repository>> as [ReturnType<typeof repository>, ReturnType<typeof repository>, ReturnType<typeof repository>, ReturnType<typeof repository>]
    for (const repo of [whole, old, gone]) await repo.withSpare()
    let stopped: Promise<void> | undefined
    spareProbe.step = (step, folder) => { if (step === 'build-written' && folder.startsWith(cut.place())) stopped = setSpareWorktrees(false) }
    await cut.thread()
    await waitUntil(() => stopped !== undefined, 'the stop')
    await stopped
    expect([cut.ready(), whole.ready()]).toEqual([false, true])
    await old.usedAt(Date.now() - SPARE_LIMITS.unusedMs)
    rmSync(gone.path, { recursive: true })
    whole.write('small.txt', 'moved\n'); const moved = whole.commit('moved')
    // A place that is none of Mousse's is never written to.
    const outside = join(base, 'outside'); mkdirSync(outside)
    await changeSpareUses(home, (uses) => { uses['f'.repeat(32)] = { base: join(outside, 'spare'), commonDir: join(whole.path, '.git'), checkout: whole.path, top: whole.path, lastUsedAt: Date.now() } })

    spareProbe.step = undefined
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await setSpareWorktrees(true)
    await startSpares(home)
    await cut.spareAt(git(cut.path, 'rev-parse', 'HEAD')); await whole.spareAt(moved)
    expect([existsSync(old.place()), readdirSync(outside)]).toEqual([false, []])
    expect(await cut.thread()).toBe('spare')
  })

  it('no spare is made while spares are off', async () => {
    const repo = repository('repo')
    await repo.withSpare()
    await setSpareWorktrees(false)
    rmSync(join(repo.place(), 'ready'), { recursive: true })
    await startSpares(home); await quiet()
    expect(readdirSync(repo.place())).toEqual([])
  })

  it('a spare stays for a week when what was remembered is lost', async () => {
    const repo = repository('repo')
    await repo.withSpare()
    writeFileSync(join(home, 'spare-worktrees.json'), '{"repositories":')
    await setSpareWorktrees(false); await setSpareWorktrees(true)
    await startSpares(home)
    expect(repo.ready()).toBe(true)
    expect(await repo.thread()).toBe('spare')
    await waitUntil(async () => Object.keys(await readSpareUses(home)).length === 1, 'the repository to be known again')
    expect(basename(repo.place())).toBe('spare')
  })
})
