/**
 * The worktree list (`WorktreeList`): one record for every worktree Mousse makes, kept current at start.
 *
 * Inputs that change the outcome:
 * - who made the worktree: a thread's provision, a subagent's provision; adopted from a thread's or subagent's
 *   `workspace.json`, or a workflow agent's record; a project-folder thread (no worktree, never adopted)
 * - its folder: there and registered by Git, there but not a worktree of the repository (a folder a provision found
 *   occupied: no record), gone before the list knew it (no record), deleted by hand since (lost), back again
 * - where the folder is: Mousse's own folder (on the home's drive), a chosen worktree folder that is connected, one that
 *   is not (its drive gone), a folder no open profile names whose parent is there or gone
 * - last used: the stamp, the index, the HEAD log, a changed tracked file, an untracked file; reading it must not
 *   count as activity (Git's status would otherwise rewrite the index)
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { resolveRepositoryIdentity } from '../src/mms/git/RepositoryIdentity'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { checkWorktreeFolder, forgetWorktreeFolders, refreshWorktreeFolders, setWorktreeFolders } from '../src/mms/worktree/worktreeLayout'
import { WorktreeList, worktreeLastUsed, worktreeListFor, WORKTREE_LIST_FOLDER, type WorktreeRecord } from '../src/mms/worktree/WorktreeList'
import { fixtureGit as git, ownedHome } from './support/fixtureGit'

const roots: string[] = []
const undo: Array<() => unknown> = []
const previousHome = process.env.MOUSSE_HOME
afterEach(() => {
  for (const step of undo.splice(0)) step()
  if (previousHome === undefined) delete process.env.MOUSSE_HOME; else process.env.MOUSSE_HOME = previousHome
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** An installation home with one profile `p1`, and a repository `shop` beside it. */
function installation() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-wtlist-'))); roots.push(root)
  const home = join(root, 'home'), profile = join(home, 'profiles', 'p1'), repo = join(root, 'shop')
  mkdirSync(profile, { recursive: true }); mkdirSync(repo)
  writeFileSync(join(home, 'installation.json'), JSON.stringify({ profiles: [{ id: 'p1', rootRelativePath: 'profiles/p1' }] }))
  git(repo, ['init', '-q', '-b', 'main']); git(repo, ['config', 'user.email', 'test@example.com']); git(repo, ['config', 'user.name', 'Test'])
  writeFileSync(join(repo, 'a.txt'), 'first\n'); git(repo, ['add', '.']); git(repo, ['commit', '-qm', 'base'])
  undo.push(ownedHome(home))
  process.env.MOUSSE_HOME = home
  /** A thread folder of the profile, with its lifecycle record (as an older version left it) and its `meta.json`. */
  const thread = (id: string, meta: Record<string, unknown> = {}): string => {
    const location = join(profile, 'thread-data', 'repositories', 'project', id)
    mkdirSync(location, { recursive: true })
    writeFileSync(join(location, 'meta.json'), JSON.stringify({ id, ...meta }))
    mkdirSync(join(profile, 'lifecycle', 'tasks'), { recursive: true })
    writeFileSync(join(profile, 'lifecycle', 'tasks', `${id}.json`), JSON.stringify({ taskId: id, location, state: 'active' }))
    return location
  }
  return { root, home, profile, repo, key: resolveRepositoryIdentity(repo).key, thread }
}

const stateOf = async (list: WorktreeList, path: string) => (await list.atPath(path))?.state.kind

test('a thread and a subagent each record the worktree their provision makes, under their owner, and the record is on disk', async () => {
  const f = installation()
  const parent = await new ThreadWorkspaceManager(f.thread('t-parent')).provision('t-parent', 'main', f.repo)
  const child = await new ThreadWorkspaceManager(f.thread('t-child', { lineage: { parentThreadId: 't-parent', rootThreadId: 't-parent', relationship: 'subagent' } }))
    .provision('t-child', 'main', f.repo)

  const list = worktreeListFor(f.home)
  const own = await list.atPath(parent.worktreePath)
  expect(own).toMatchObject({ repositoryId: f.key, branch: parent.branch, owner: { kind: 'thread', profileId: 'p1', threadId: 't-parent' }, state: { kind: 'live' }, keepReady: false })
  expect(await list.atPath(child.worktreePath)).toMatchObject({ branch: child.branch, owner: { kind: 'subagent', profileId: 'p1', threadId: 't-child', parentThreadId: 't-parent' } })
  expect((await list.ownedByThread('p1', 't-parent')).map((record) => record.path)).toEqual([parent.worktreePath])
  // Written through: a list read fresh from the installation home has the same records.
  const fresh = new WorktreeList(f.home)
  expect((await fresh.list()).map((record) => record.path).sort()).toEqual([child.worktreePath, parent.worktreePath].sort())
  expect(JSON.parse(readFileSync(join(f.home, WORKTREE_LIST_FOLDER, `${own!.id}.json`), 'utf8')).path).toBe(parent.worktreePath)
})

test('the start-up check adds the worktrees an older version made that are still there, and marks one deleted by hand since lost', async () => {
  const f = installation()
  const own = (id: string) => join(f.home, 'repositories', f.key, 'worktrees', 'threads', id, 'main')
  const worktree = (path: string) => git(f.repo, ['worktree', 'add', '-q', '--detach', path])
  const workspace = (location: string, id: string, extra: Record<string, unknown> = {}) =>
    writeFileSync(join(location, 'workspace.json'), JSON.stringify({ schemaVersion: 1, threadId: id, repositoryId: f.key, branch: `mousse/${id}`, worktreePath: own(id), lifecycle: 'ready', ...extra }))
  workspace(f.thread('kept', { updatedAt: '2026-12-01T10:00:00.000Z' }), 'kept')
  worktree(own('kept'))
  // Its folder was gone before the list existed: nothing on disk to manage, so no record.
  workspace(f.thread('gone-long-ago'), 'gone-long-ago')
  workspace(f.thread('helper', { lineage: { parentThreadId: 'kept', rootThreadId: 'kept', relationship: 'subagent' } }), 'helper')
  worktree(own('helper'))
  // A folder that is there but no worktree of the repository (someone else's, which a provision found occupied).
  workspace(f.thread('occupied'), 'occupied')
  mkdirSync(own('occupied'), { recursive: true })
  writeFileSync(join(own('occupied'), 'notes.txt'), 'mine\n')
  // A thread in its project's own folder: the person's folder, never a worktree of Mousse's.
  workspace(f.thread('in-project'), 'in-project', { kind: 'project-folder', worktreePath: f.repo })
  const agentPath = join(f.home, 'wf', 'agent-1')
  worktree(agentPath)
  mkdirSync(join(f.profile, 'workflow-agent-bindings', 'workspaces'), { recursive: true })
  writeFileSync(join(f.profile, 'workflow-agent-bindings', 'workspaces', 'a.json'), JSON.stringify({ version: 1, kind: 'git-worktree', profileId: 'p1', threadId: 'kept', idempotencyKey: 'k', repositoryId: f.key, worktreePath: agentPath, branch: 'mousse/agent/agent-1', lifecycle: 'ready' }))

  const list = new WorktreeList(f.home)
  expect(await list.check({ adopt: true })).toMatchObject({ records: 3, adopted: 3, goneBeforeAdoption: 1, notRegistered: 1, live: 3, lost: 0, unchanged: 0 })
  expect(await list.atPath(own('kept'))).toMatchObject({ branch: 'mousse/kept', owner: { kind: 'thread', profileId: 'p1', threadId: 'kept' }, lastUsedAt: '2026-12-01T10:00:00.000Z', state: { kind: 'live' } })
  expect(await list.atPath(own('helper'))).toMatchObject({ owner: { kind: 'subagent', threadId: 'helper', parentThreadId: 'kept' } })
  expect(await list.atPath(agentPath)).toMatchObject({ owner: { kind: 'workflow', profileId: 'p1', threadId: 'kept', agentId: 'agent-1' } })
  expect(await list.atPath(own('gone-long-ago'))).toBeUndefined()
  expect(await list.atPath(own('occupied'))).toBeUndefined()
  expect(await list.atPath(f.repo)).toBeUndefined()

  // Once each: the next start adds nothing and changes nothing.
  expect(await new WorktreeList(f.home).check({ adopt: true })).toMatchObject({ records: 3, adopted: 0, changed: 0 })
  // A recorded folder deleted by hand since is lost; a folder an older record names that is back now is added, live.
  rmSync(own('kept'), { recursive: true })
  worktree(own('gone-long-ago'))
  expect(await list.check({ adopt: true })).toMatchObject({ records: 4, adopted: 1, changed: 1, lost: 1, live: 3 })
  expect(await stateOf(list, own('kept'))).toBe('lost')
  expect(await stateOf(list, own('gone-long-ago'))).toBe('live')
})

test('a record whose folder is gone becomes lost only when its drive and folder root are there', async () => {
  const f = installation()
  const drive = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-wtlist-drive-'))); roots.push(drive, `${drive}-unplugged`)
  const chosen = await checkWorktreeFolder(join(drive, 'Worktrees'), f.home)
  setWorktreeFolders(f.profile, { worktreeFolder: chosen, previousWorktreeFolders: [] }); undo.push(() => forgetWorktreeFolders(f.profile))
  await refreshWorktreeFolders()
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-wtlist-elsewhere-'))); roots.push(elsewhere)
  const rows: Array<{ name: string; path: string; expected: WorktreeRecord['state']['kind'] }> = [
    { name: "in Mousse's own folder, whose drive is the home's", path: join(f.home, 'repositories', f.key, 'worktrees', 'threads', 'gone', 'main'), expected: 'lost' },
    { name: 'in a chosen folder that is connected', path: join(chosen.path, 'shop-abc', 'gone-123456'), expected: 'lost' },
    { name: 'in a folder no open profile names, whose parent is there', path: join(elsewhere, 'gone'), expected: 'lost' },
    { name: 'in a folder no open profile names, whose parent is gone too', path: join(elsewhere, 'unmounted', 'gone'), expected: 'live' }
  ]
  const list = new WorktreeList(f.home)
  for (const row of rows) await list.register({ path: row.path, repositoryId: f.key, branch: 'b', owner: { kind: 'thread', profileId: 'p1', threadId: row.name } })
  await list.check()
  for (const row of rows) expect([row.name, await stateOf(list, row.path)]).toEqual([row.name, row.expected])

  // The chosen folder's drive goes away: its record is left as it was, then judged once the drive is back.
  const inChosen = join(chosen.path, 'shop-abc', 'there-654321')
  mkdirSync(inChosen, { recursive: true })
  await list.register({ path: inChosen, repositoryId: f.key, branch: 'b', owner: { kind: 'thread', profileId: 'p1', threadId: 'there' } })
  renameSync(drive, `${drive}-unplugged`)
  // Both records in the chosen folder, and the one whose parent is gone.
  expect(await list.check()).toMatchObject({ unchanged: 3 })
  expect(await stateOf(list, inChosen)).toBe('live')
  renameSync(`${drive}-unplugged`, drive)
  rmSync(inChosen, { recursive: true })
  await list.check()
  expect(await stateOf(list, inChosen)).toBe('lost')
})

test('last used is the newest of the stamp, Git activity and changed files, and reading it changes nothing', async () => {
  const f = installation()
  const worktree = join(f.root, 'wt')
  git(f.repo, ['worktree', 'add', '-q', '-b', 'feature', worktree])
  const admin = git(worktree, ['rev-parse', '--path-format=absolute', '--git-dir'])
  const hour = 3_600_000, t0 = Date.parse('2026-01-01T00:00:00.000Z')
  const at = (ms: number) => new Date(ms)
  // Everything Git and the checkout wrote, as of t0.
  for (const file of [join(admin, 'index'), join(admin, 'logs', 'HEAD'), join(worktree, 'a.txt')]) utimesSync(file, at(t0), at(t0))
  const record = { path: worktree, lastUsedAt: at(t0 + hour).toISOString() }

  expect(await worktreeLastUsed(record)).toBe(t0 + hour)
  // The file's times no longer match what the index says of it: a plain `git status` would rewrite the index here.
  expect(statSync(join(admin, 'index')).mtimeMs).toBe(t0)
  utimesSync(join(admin, 'index'), at(t0 + 2 * hour), at(t0 + 2 * hour))
  expect(await worktreeLastUsed(record)).toBe(t0 + 2 * hour)
  utimesSync(join(admin, 'logs', 'HEAD'), at(t0 + 3 * hour), at(t0 + 3 * hour))
  expect(await worktreeLastUsed(record)).toBe(t0 + 3 * hour)

  // A changed tracked file: its change time is now.
  const beforeEdit = Date.now() - 1_000
  writeFileSync(join(worktree, 'a.txt'), 'second\n')
  expect(await worktreeLastUsed(record)).toBeGreaterThanOrEqual(beforeEdit)

  // An untracked file in a new folder counts the same way.
  git(worktree, ['checkout', '-q', '--', 'a.txt'])
  utimesSync(join(admin, 'index'), at(t0 + 2 * hour), at(t0 + 2 * hour))
  expect(await worktreeLastUsed(record)).toBe(t0 + 3 * hour)
  mkdirSync(join(worktree, 'notes'))
  const beforeNote = Date.now() - 1_000
  writeFileSync(join(worktree, 'notes', 'todo.md'), 'x\n')
  expect(await worktreeLastUsed(record)).toBeGreaterThanOrEqual(beforeNote)
})

/**
 * Rule 1: only the list's module makes worktrees. Its makers go through the checkout helper (`worktreeCheckout.ts`,
 * `addWorktree`), which records each in the list; nothing else in the source runs `git worktree add`, in an argument list
 * or a command line. Comments are not code and are left out.
 */
test('no code but the checkout helper runs `git worktree add`', () => {
  const allowed = new Set([join('src', 'mms', 'worktree', 'worktreeCheckout.ts')])
  const sources: string[] = []
  const walk = (folder: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) sources.push(path)
    }
  }
  walk('src')
  const runs = /['"`]worktree['"`]\s*,\s*['"`]add['"`]|['"`][^'"`\n]*\bgit\b[^'"`\n]*\bworktree\s+add\b/
  const offenders = sources.filter((path) => {
    const code = readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
    return runs.test(code) && !allowed.has(path)
  })
  expect(sources.length).toBeGreaterThan(100)
  expect(offenders).toEqual([])
  // The pattern finds the helper's own call.
  expect(runs.test(readFileSync(join('src', 'mms', 'worktree', 'worktreeCheckout.ts'), 'utf8'))).toBe(true)
})
