/** Run by Electron as Node (plainFs-electron.test.ts): measures, trims, saves, deletes and brings back a worktree with `.asar` files. */
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { plainFs } from '../../../src/mms/data/plainFs'
import { measureTree } from '../../../src/mms/lifecycle/diskMeasure'
import { checkTrimFolders, deleteAside, moveTrimFoldersAside, TrimJournal } from '../../../src/mms/worktree/dependencyTrim'
import { lookAtWorktree } from '../../../src/mms/worktree/worktreeActivity'
import { WorktreeList } from '../../../src/mms/worktree/WorktreeList'
import { bringBackSavedAsync, sweepWorktreeAsync } from '../../../src/mms/worktree/worktreeSave'

const root = process.argv[2]!
// Electron's own.
const archive = join(dirname(process.execPath), process.platform === 'darwin' ? '../Resources/default_app.asar' : 'resources/default_app.asar')
const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim()
// Mousse's Git check lets it change only worktrees in its own home.
const repo = join(root, 'repo'), path = join(root, 'home', 'repositories', 'r', 'worktrees', 'threads', 't', 'main')
const bytes = plainFs.readFileSync(archive)
const put = (file: string): void => { mkdirSync(join(file, '..'), { recursive: true }); plainFs.writeFileSync(file, bytes) }
const same = (file: string): boolean => plainFs.lstatSync(file).isFile() && plainFs.readFileSync(file).equals(bytes)

void (async () => {
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main'); plainFs.writeFileSync(join(repo, '.gitignore'), 'node_modules/\n'); put(join(repo, 'packed', 'tracked.asar')); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base')
  git(repo, 'worktree', 'add', '-q', '-b', 'feature', path)
  put(join(path, 'packed', 'untracked.asar')); put(join(path, 'node_modules', 'electron', 'dist', 'resources', 'default_app.asar'))
  const list = new WorktreeList(join(root, 'home'))
  const record = await list.register({ path, repositoryId: 'r', branch: 'feature', owner: { kind: 'thread', profileId: 'p', threadId: 't' } })

  const modules = join(path, 'node_modules')
  const measured = (await measureTree(modules, { mode: 'reclaim', budgetMs: 10_000 })).files
  const look = await lookAtWorktree(path)
  const journal = new TrimJournal(join(root, 'home', 'trim-pending.json'))
  const moved = await moveTrimFoldersAside(path, (await checkTrimFolders(path, undefined)).folders, journal, undefined, () => undefined)
  for (const { aside } of moved.moved) await deleteAside(aside, journal)
  const trimmed = { left: plainFs.readdirSync(path).filter((name) => name.startsWith('node_modules')), pending: journal.list().length, sameContent: (await lookAtWorktree(path)).content === look.content }

  const swept = await sweepWorktreeAsync({ list, record, stillDue: () => undefined })
  const removed = 'saved' in swept && !plainFs.existsSync(path)
  await bringBackSavedAsync({ list, record: (await list.get(record.id))!, add: async (target) => { git(repo, 'worktree', 'add', '-q', ...target) } })
  const back = [same(join(path, 'packed', 'tracked.asar')), same(join(path, 'packed', 'untracked.asar'))]
  process.stdout.write(`\n${JSON.stringify({ measured, trimmed, swept: 'saved' in swept ? 'saved' : swept, removed, back, status: git(path, 'status', '--porcelain') })}\n`)
})().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
