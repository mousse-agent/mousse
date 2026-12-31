/**
 * When a worktree was last really used (`lookAtWorktree`), on real repositories. Wrong one way, an idle worktree is never
 * cleaned up; wrong the other way, one somebody works in is taken away.
 *
 * Inputs that change the outcome:
 * - what happened: Git's own housekeeping (gc, maintenance, an index refresh, expired log entries), another checkout's work
 *   (fetch, commits, branches, stashes), Mousse's own leftovers; against a commit, a checkout, a stash, a stopped rebase,
 *   staging, an edit, a new, moved in or deleted file, an edit put back
 * - what a change leaves: a time and other content, or other content alone
 * - the times found: past, a little ahead of now, far ahead, before 1970, a log entry with a date of its own choosing
 * - the repository: no HEAD log, reftable, SHA-256, detached, sparse, a submodule, a rebase in progress
 * - file names: spaces, line breaks, tabs, other letters, not UTF-8
 * - what cannot be answered: no worktree any more, one inside another repository, a broken index
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { LEGACY_AGENT_PROGRESS_FILE } from '../src/mms/worktree/controlFiles'
import { lookAtWorktree } from '../src/mms/worktree/worktreeActivity'
import { worktreeLastUsed } from '../src/mms/worktree/WorktreeList'
import { fixtureGit as git, ownedHome } from './support/fixtureGit'

const HOUR = 3_600_000, DAY = 24 * HOUR
const NOW = Math.floor(Date.now() / 1000) * 1000
/** When each fixture's worktree was made, its untracked file written, and its tracked file edited. */
const MADE = NOW - 20 * DAY, NOTED = NOW - 12 * DAY, EDITED = NOW - 10 * DAY

const undo: Array<() => unknown> = []
afterEach(() => { for (const step of undo.splice(0).reverse()) step() })

/** Git with the date it writes in its log and commits. */
function gitAt(ms: number, cwd: string, args: string[]): string {
  const before = process.env.GIT_COMMITTER_DATE
  process.env.GIT_COMMITTER_DATE = `${ms / 1000} +0000`
  try { return git(cwd, args) } finally {
    if (before === undefined) delete process.env.GIT_COMMITTER_DATE; else process.env.GIT_COMMITTER_DATE = before
  }
}
function put(path: string, text: string, at?: number): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  if (at !== undefined) utimesSync(path, new Date(at), new Date(at))
}
/** Git, for a command that is meant to stop half way. */
function gitStops(cwd: string, args: string[]): void {
  expect(() => execFileSync('git', args, { cwd, stdio: 'pipe' })).toThrow()
}

/** A repository with a linked worktree on `feature`, made 20 days ago and left alone since, but for one edit and one note. */
function made(options: { init?: string[]; config?: Array<[string, string]>; clean?: true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-activity-')))
  undo.push(() => rmSync(root, { recursive: true, force: true }), ownedHome(root))
  const repo = join(root, 'repo'), worktree = join(root, 'wt')
  mkdirSync(repo)
  git(repo, ['init', '-q', '-b', 'main', ...options.init ?? []])
  for (const [key, value] of [['user.email', 'test@example.com'], ['user.name', 'Test'], ['commit.gpgsign', 'false'], ...options.config ?? []]) git(repo, ['config', key!, value!])
  put(join(repo, 'a.txt'), 'first\n'); put(join(repo, 'edited.txt'), 'first\n')
  git(repo, ['add', '.']); gitAt(MADE, repo, ['commit', '-qm', 'base'])
  gitAt(MADE, repo, ['worktree', 'add', '-q', '-b', 'feature', worktree])
  const admin = git(worktree, ['rev-parse', '--path-format=absolute', '--git-dir'])
  // The files' times no longer match the index, so a plain `git status` writes it anew, as after any checkout or restore.
  for (const name of ['a.txt', 'edited.txt']) put(join(worktree, name), 'first\n', MADE)
  if (!options.clean) { put(join(worktree, 'edited.txt'), 'second\n', EDITED); put(join(worktree, 'note.txt'), 'mine\n', NOTED) }
  const backdate = (): void => {
    for (const file of [join(admin, 'index'), join(admin, 'logs', 'HEAD')]) try { utimesSync(file, new Date(MADE), new Date(MADE)) } catch { /* This repository keeps no log. */ }
  }
  backdate()
  return { root, repo, worktree, admin, backdate }
}
type Fixture = ReturnType<typeof made>

test('Git tidying up and a plain `git status` made the old reading say "used just now"; the look says what it said before', async () => {
  const f = made()
  const old = () => worktreeLastUsed({ path: f.worktree, lastUsedAt: new Date(MADE).toISOString() })
  const before = await lookAtWorktree(f.worktree)
  expect(before.changedAt).toBe(EDITED)
  expect(await old()).toBe(EDITED)

  git(f.repo, ['gc', '-q'])
  expect(await old()).toBeGreaterThanOrEqual(NOW)
  expect(await lookAtWorktree(f.worktree)).toEqual(before)

  f.backdate()
  expect(await old()).toBe(EDITED)
  git(f.worktree, ['status'])
  expect(await old()).toBeGreaterThanOrEqual(NOW)
  expect(await lookAtWorktree(f.worktree)).toEqual(before)
})

test('a look writes nothing, also where a `git status` would', async () => {
  const f = made()
  const seen = () => readdirSync(f.admin, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name)).sort().map((file) => [file, statSync(file).mtimeMs, readFileSync(file, 'hex')])
  const before = seen()
  await lookAtWorktree(f.worktree)
  expect(seen()).toEqual(before)
  git(f.worktree, ['status'])
  expect(seen()).not.toEqual(before)
})

describe('not use: the look says the same as before', () => {
  const rows: Array<[string, (f: Fixture) => void]> = [
    ['git maintenance run', (f) => git(f.repo, ['maintenance', 'run'])],
    ['git reflog expire, for entries past their time', (f) => git(f.repo, ['reflog', 'expire', '--all', '--expire=now', '--expire-unreachable=now'])],
    ['git update-index --refresh', (f) => git(f.worktree, ['update-index', '-q', '--refresh'])],
    ['a tracked file touched, its bytes the same', (f) => put(join(f.worktree, 'a.txt'), 'first\n')],
    ['a fetch that brings commits of the branch it follows', (f) => {
      git(f.repo, ['--git-dir', join(f.root, 'remote.git'), 'update-ref', 'refs/heads/shared', git(f.repo, ['commit-tree', '-p', 'main', '-m', 'theirs', 'main^{tree}'])])
      git(f.repo, ['fetch', '-q'])
      expect(git(f.worktree, ['status', '-sb'])).toContain('behind 1')
    }],
    ['a commit, a branch and a stash in the main checkout', (f) => {
      put(join(f.repo, 'a.txt'), 'theirs\n'); git(f.repo, ['stash', '-q'])
      put(join(f.repo, 'a.txt'), 'theirs\n'); git(f.repo, ['commit', '-qam', 'theirs']); git(f.repo, ['branch', 'other'])
      expect(git(f.worktree, ['status', '--porcelain=v2'])).toContain('# stash 1')
    }],
    ['what Mousse leaves: a control file, and a folder a trim renamed aside and could not delete', (f) => {
      put(join(f.worktree, LEGACY_AGENT_PROGRESS_FILE), '{}')
      put(join(f.worktree, 'app', 'node_modules.mousse-trim-0123456789ab', 'pkg', 'index.js'), 'x')
    }]
  ]
  test.each(rows)('%s', async (_name, act) => {
    const f = made({ config: [['status.showStash', 'true']] })
    // Its branch follows one on a remote that shares this repository's objects.
    git(f.root, ['clone', '-q', '--bare', '--shared', f.repo, 'remote.git']); git(f.repo, ['--git-dir', join(f.root, 'remote.git'), 'branch', 'shared', 'main'])
    git(f.repo, ['remote', 'add', 'origin', join(f.root, 'remote.git')]); git(f.repo, ['fetch', '-q']); git(f.worktree, ['branch', '-q', '--set-upstream-to=origin/shared'])
    const before = await lookAtWorktree(f.worktree)
    expect(before.changedAt).toBe(EDITED)
    act(f)
    expect(await lookAtWorktree(f.worktree)).toEqual(before)
  })
})

describe('use: other content, and the time of it when it leaves one', () => {
  const rows: Array<[string, 'now' | 'no time', (f: Fixture) => void]> = [
    ['a commit', 'now', (f) => git(f.worktree, ['commit', '-qam', 'work'])],
    ['a checkout of another branch', 'now', (f) => git(f.worktree, ['checkout', '-q', '-b', 'other'])],
    ['a checkout of the same commit, detached', 'now', (f) => git(f.worktree, ['checkout', '-q', '--detach'])],
    ['a stash', 'now', (f) => git(f.worktree, ['stash', '-q'])],
    ['a rebase that stops on a conflict', 'now', (f) => {
      put(join(f.repo, 'edited.txt'), 'theirs\n'); git(f.repo, ['commit', '-qam', 'theirs'])
      gitAt(EDITED, f.worktree, ['commit', '-qam', 'ours'])
      gitStops(f.worktree, ['rebase', '-q', 'main'])
    }],
    ['an edit of a tracked file', 'now', (f) => put(join(f.worktree, 'a.txt'), 'second\n')],
    ['another edit of an edited file, as long as before', 'now', (f) => put(join(f.worktree, 'edited.txt'), 'fourth')],
    ['a new file in a new folder', 'now', (f) => put(join(f.worktree, 'notes', 'todo.md'), 'x\n')],
    ['git add of an old edit', 'no time', (f) => git(f.worktree, ['add', 'edited.txt'])],
    ['a deleted file', 'no time', (f) => rmSync(join(f.worktree, 'a.txt'))],
    ['a file moved in with its old time', 'no time', (f) => put(join(f.worktree, 'photo.png'), 'x', MADE - 90 * DAY)]
  ]
  test.each(rows)('%s: %s', async (_name, time, act) => {
    const f = made()
    const before = await lookAtWorktree(f.worktree)
    act(f)
    const after = await lookAtWorktree(f.worktree)
    expect(after.content).not.toBe(before.content)
    if (time === 'now') expect(after.changedAt).toBeGreaterThanOrEqual(NOW)
    else expect(after.changedAt).toBe(EDITED)
    // Looked at again, nothing happened since.
    expect(await lookAtWorktree(f.worktree)).toEqual(after)
  })
})

test('an edit put back leaves what was there before it', async () => {
  const f = made({ clean: true })
  const before = await lookAtWorktree(f.worktree)
  expect(before.changedAt).toBe(MADE)
  put(join(f.worktree, 'a.txt'), 'second\n')
  expect((await lookAtWorktree(f.worktree)).content).not.toBe(before.content)
  put(join(f.worktree, 'a.txt'), 'first\n')
  expect(await lookAtWorktree(f.worktree)).toEqual(before)
})

describe('times', () => {
  // The worktree was made 20 days before `NOW`: what is left when a time says nothing.
  const rows: Array<[string, number, number]> = [
    ['three days ago', NOW - 3 * DAY, NOW - 3 * DAY],
    ['an hour ahead counts as now', NOW + HOUR, NOW],
    ['just within a day ahead counts as now', NOW + DAY, NOW],
    ['more than a day ahead says nothing', NOW + DAY + 1000, MADE],
    ['years ahead says nothing', NOW + 4000 * DAY, MADE],
    ['before 1970 says nothing', -DAY, MADE]
  ]
  test.each(rows)('a changed file from %s', async (_name, at, expected) => {
    const f = made({ clean: true })
    put(join(f.worktree, 'note.txt'), 'x', at)
    expect((await lookAtWorktree(f.worktree, NOW)).changedAt).toBe(expected)
  })

  test('a file an hour ahead ages from then on, so it keeps the worktree no longer than another', async () => {
    const f = made({ clean: true })
    put(join(f.worktree, 'note.txt'), 'x', NOW + HOUR)
    expect((await lookAtWorktree(f.worktree, NOW + 15 * DAY)).changedAt).toBe(NOW + HOUR)
  })

  test.each([['years ago', NOW - 9000 * DAY], ['years ahead', NOW + 4000 * DAY]])('a commit dated %s hides neither the entries before it nor itself', async (_name, date) => {
    const f = made()
    const before = await lookAtWorktree(f.worktree)
    gitAt(date, f.worktree, ['commit', '-qam', 'dated'])
    const after = await lookAtWorktree(f.worktree)
    expect(readFileSync(join(f.admin, 'logs', 'HEAD'), 'utf8')).toContain(`> ${date / 1000} +0000\tcommit: dated`)
    expect(after.changedAt).toBe(NOTED)
    expect(after.content).not.toBe(before.content)
    rmSync(join(f.worktree, 'note.txt'))
    expect((await lookAtWorktree(f.worktree)).changedAt).toBe(MADE)
  })

  test('the end of a long log is what counts, whatever names and messages it holds; one that is empty or gone says nothing', async () => {
    const f = made({ clean: true })
    const log = join(f.admin, 'logs', 'HEAD'), id = git(f.worktree, ['rev-parse', 'HEAD'])
    const entry = (ms: number, rest = '\tcommit: work') => `${id} ${id} Zoë van > der Berg <zoe@example.com> ${ms / 1000} +0530${rest}\n`
    appendFileSync(log, entry(NOW - 9 * DAY).repeat(3000) + entry(NOW - 5 * DAY, `\tcommit: closes a > 1700000000 +0000`))
    expect((await lookAtWorktree(f.worktree)).changedAt).toBe(NOW - 5 * DAY)
    appendFileSync(log, entry(NOW - 4 * DAY, ''))
    expect((await lookAtWorktree(f.worktree)).changedAt).toBe(NOW - 4 * DAY)
    // Cut short by a crash: the entries before it still count.
    appendFileSync(log, '\0'.repeat(200))
    const { content } = await lookAtWorktree(f.worktree)
    git(f.repo, ['reflog', 'expire', '--all', '--expire=now', '--expire-unreachable=now'])
    expect(await lookAtWorktree(f.worktree)).toEqual({ changedAt: 0, content })
    rmSync(log)
    expect(await lookAtWorktree(f.worktree)).toEqual({ changedAt: 0, content })
  })
})

describe('other repositories: housekeeping says nothing, work shows', () => {
  const commit = (f: Fixture): void => { git(f.worktree, ['commit', '-qam', 'work']) }
  const rows: Array<[string, Parameters<typeof made>[0], (f: Fixture) => void, (f: Fixture) => void]> = [
    ['no HEAD log', { config: [['core.logAllRefUpdates', 'false']] }, (f) => expect(() => statSync(join(f.admin, 'logs', 'HEAD'))).toThrow(), commit],
    ['SHA-256', { init: ['--object-format=sha256'] }, (f) => expect(git(f.worktree, ['rev-parse', 'HEAD'])).toHaveLength(64), commit],
    ['reftable', { init: ['--ref-format=reftable'] }, () => undefined, commit],
    ['a detached HEAD', {}, (f) => git(f.worktree, ['checkout', '-q', '--detach']), commit],
    ['a sparse checkout', {}, (f) => {
      put(join(f.worktree, 'far', 'b.txt'), 'x'); git(f.worktree, ['add', 'far']); git(f.worktree, ['commit', '-qm', 'far'])
      git(f.worktree, ['sparse-checkout', 'set', 'near'])
      expect(() => statSync(join(f.worktree, 'far'))).toThrow()
    }, commit],
    ['a rebase in progress', {}, (f) => {
      put(join(f.repo, 'edited.txt'), 'theirs\n'); git(f.repo, ['commit', '-qam', 'theirs']); git(f.worktree, ['commit', '-qam', 'ours'])
      gitStops(f.worktree, ['rebase', '-q', 'main'])
    }, (f) => put(join(f.worktree, 'edited.txt'), 'solved\n')],
    ['a commit in a submodule', {}, (f) => {
      const library = join(f.root, 'library')
      git(f.root, ['init', '-q', '-b', 'main', library]); git(library, ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'one'])
      git(f.worktree, ['-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', library, 'library'])
      git(f.worktree, ['config', '-f', '.gitmodules', 'submodule.library.ignore', 'all'])
      git(f.worktree, ['commit', '-qam', 'library'])
    }, (f) => git(join(f.worktree, 'library'), ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'two'])]
  ]
  const known = (init: string[] | undefined): boolean => {
    const root = mkdtempSync(join(tmpdir(), 'mousse-activity-'))
    try { execFileSync('git', ['init', '-q', ...init ?? [], root], { stdio: 'pipe' }); return true } catch { return false } finally { rmSync(root, { recursive: true, force: true }) }
  }
  test.each(rows)('%s', async (_name, options, setUp, use) => {
    // Only reftable is newer than the oldest Git Mousse runs with.
    if (_name === 'reftable' && !known(options?.init)) return
    const f = made(options)
    setUp(f)
    const before = await lookAtWorktree(f.worktree)
    git(f.repo, ['gc', '-q']); git(f.worktree, ['status'])
    expect(await lookAtWorktree(f.worktree)).toEqual(before)
    use(f)
    expect((await lookAtWorktree(f.worktree)).content).not.toBe(before.content)
  })
})

test('files whose names hold spaces, line breaks, tabs and other letters count, untracked, edited and in conflict', async () => {
  const f = made({ clean: true })
  const names = ['two words.txt', ' first', 'tab\there', 'line\nbreak.txt', '# branch.oid x', 'naïve–日本.txt', '1 .M N... 100644 x'].filter((name) => process.platform !== 'win32' || !/[\t\n]/.test(name))
  let at = NOW - 9 * DAY
  const eachSeen = async (text: string): Promise<void> => {
    for (const name of names) {
      put(join(f.worktree, name), text, at += HOUR)
      expect([name, (await lookAtWorktree(f.worktree)).changedAt]).toEqual([name, at])
    }
  }
  await eachSeen('x\n')
  git(f.worktree, ['add', '-A']); gitAt(MADE, f.worktree, ['commit', '-qm', 'names'])
  expect((await lookAtWorktree(f.worktree)).changedAt).toBe(MADE)
  await eachSeen('ours\n')
  gitAt(MADE, f.worktree, ['commit', '-qam', 'ours']); gitAt(MADE, f.worktree, ['checkout', '-q', '-b', 'theirs', 'HEAD~'])
  for (const name of names) put(join(f.worktree, name), 'theirs\n')
  gitAt(MADE, f.worktree, ['commit', '-qam', 'theirs'])
  gitStops(f.worktree, ['merge', '-q', 'feature'])
  for (const name of names) utimesSync(join(f.worktree, name), new Date(MADE), new Date(MADE))
  expect(git(f.worktree, ['status', '--porcelain=v2']).match(/^u /gm)).toHaveLength(names.length)
  await eachSeen('solved\n')
})

describe('what cannot be answered is an error, never "unused"', () => {
  test('a folder that is no worktree any more, though Git would answer for the repository above it', async () => {
    const f = made()
    const inside = join(f.repo, 'inside')
    git(f.repo, ['worktree', 'add', '-q', '--detach', inside])
    rmSync(join(inside, '.git'))
    expect(git(inside, ['status', '--porcelain=v2', '--branch'])).toContain('# branch.head main')
    await expect(lookAtWorktree(inside)).rejects.toThrow()
    await expect(lookAtWorktree(join(f.root, 'gone'))).rejects.toThrow()
  })

  test('a broken index, and a repository that was moved away', async () => {
    const f = made()
    writeFileSync(join(f.admin, 'index'), 'broken')
    await expect(lookAtWorktree(f.worktree)).rejects.toThrow(/index/)
    renameSync(f.repo, `${f.repo}-moved`)
    await expect(lookAtWorktree(f.worktree)).rejects.toThrow()
  })

  // Other systems refuse such a name.
  test.runIf(process.platform === 'linux')('a changed file whose name is not UTF-8', async () => {
    const f = made()
    writeFileSync(Buffer.concat([Buffer.from(join(f.worktree, 'caf')), Buffer.from([0xe9])]), 'x')
    await expect(lookAtWorktree(f.worktree)).rejects.toThrow(/could not be checked/)
  })
})
