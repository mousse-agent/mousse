import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/**
 * Source scans for the central Git check: Git and `gh` start only from files that run the check, and the
 * commands that can delete what nothing else keeps never appear in Mousse's code.
 */

const ROOT = join(__dirname, '..')

/** Every file that starts `git` itself, and how it reaches the central check. */
const APPROVED_GIT_SPAWNERS: Record<string, string> = {
  'src/mms/actions/git.ts': 'withoutRepoPrograms',
  'src/mms/bridge/dispatch/git.ts': 'assertGitAllowed',
  'src/mms/files/WorkspaceGrep.ts': 'withoutRepoPrograms',
  'src/mms/files/WorkspaceIndex.ts': 'withoutRepoPrograms',
  'src/mms/files/folderAccess.ts': 'assertGitAllowed',
  'src/mms/files/gitControl.ts': 'assertGitAllowed',
  'src/mms/git/GitService.ts': 'withoutRepoPrograms',
  'src/mms/git/RepositoryIdentity.ts': 'withoutRepoPrograms',
  // The runner behind `runExecutable('git', …)`.
  'src/mms/git/ghRunner.ts': 'withoutRepoProgramsAsync',
  'src/mms/git/gitProcess.ts': 'callers pass withoutRepoPrograms',
  // The async Git process runner (`runGitProcess`): its callers pass arguments from `withoutRepoProgramsAsync`, `guardedAsync` or the store check.
  'src/mms/git/runGitProcess.ts': 'callers pass withoutRepoPrograms',
  // The check itself reads where a symbolic ref points (`git symbolic-ref -q`), a read.
  'src/mms/git/gitPolicy.ts': 'finalRef',
  'src/mms/git/repoPrograms.ts': 'assertGitAllowed',
  // `guarded` (actions/git.ts): `withoutRepoPrograms`, or for a snapshot store `checkStoreCommand`.
  'src/mms/git/reviewDiff.ts': 'guarded',
  'src/mms/actions/snapshots.ts': 'guarded',
  // Streamed Git commands for filtered files (`streamGitAsync`), checked by `guardedAsync`.
  'src/mms/actions/heldBytes.ts': 'guardedAsync',
  // A snapshot store's own commands (`runStoreGit`) and the check of every store command (`checkStoreCommand`).
  'src/mms/git/scopedRead.ts': 'assertGitAllowed',
  'src/mms/git/workingTreeStatus.ts': 'withoutRepoPrograms',
  // A ref transaction held open while its caller verifies (`verifiedRefTransactionAsync`).
  'src/mms/lifecycle/lifecycleGit.ts': 'withoutRepoProgramsAsync',
  'src/mms/workspace/ThreadWorkspaceManager.ts': 'assertGitAllowed',
  'src/mms/workspace/WorkflowWorkspace.ts': 'withoutRepoPrograms'
}

/** The one place a `gh` process starts; everything else passes `'gh'` to an `ExecutableRunner`. */
const GH_SPAWNER = 'src/mms/git/ghRunner.ts'

const SPAWNERS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork', 'spawnGit', 'spawnGitSync', 'execFileGitSync', 'execFileGit', 'execFileGitAsync', 'execFileAsync', 'nodeSpawn', 'runFollowed'])
/** Calls that take `'gh'` without starting it themselves: the runner checks it. */
const RUNNERS = new Set(['runExecutable', 'base', 'run', 'runner', 'gitHubRunner'])

/** Whether a spawn's program is Git: the name, or `gitFile()` (the program `gitExecutable.ts` resolves). */
function startsGit(node: ts.Expression | undefined): boolean {
  if (!node) return false
  if (ts.isStringLiteralLike(node)) return /^git(\.exe)?$/i.test(node.text)
  if (ts.isCallExpression(node)) return ts.isIdentifier(node.expression) && node.expression.text === 'gitFile'
  if (ts.isConditionalExpression(node)) return startsGit(node.whenTrue) || startsGit(node.whenFalse)
  return false
}

function sources(dir: string): string[] {
  const found: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) found.push(...sources(path))
    else if (/\.(ts|tsx|mts)$/.test(name) && !name.endsWith('.d.ts')) found.push(path)
  }
  return found
}

interface Finding { file: string; line: number; text: string }

function scan(): { git: Map<string, Finding[]>; byName: Finding[]; gh: Finding[]; banned: Finding[] } {
  const git = new Map<string, Finding[]>()
  const byName: Finding[] = []
  const gh: Finding[] = []
  const banned: Finding[] = []
  for (const path of sources(join(ROOT, 'src'))) {
    const file = relative(ROOT, path).split('\\').join('/')
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
    const at = (node: ts.Node): Finding => ({ file, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, text: node.getText().slice(0, 120) })
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : ''
        const first = node.arguments[0]
        const program = first && ts.isStringLiteralLike(first) ? first.text : null
        if ((SPAWNERS.has(callee) && startsGit(first)) || callee === 'simpleGit') git.set(file, [...(git.get(file) ?? []), at(node)])
        if (SPAWNERS.has(callee) && program !== null && /^git(\.exe)?$/i.test(program)) byName.push(at(node))
        if (program !== null && /^gh(\.exe)?$/i.test(program) && !RUNNERS.has(callee)) gh.push(at(node))
      }
      if (ts.isArrayLiteralExpression(node)) {
        const words = node.elements.map((element) => (ts.isStringLiteralLike(element) ? element.text : null))
        words.forEach((word, index) => {
          const next = words[index + 1]
          if ((word === 'worktree' && next === 'prune') || (word === 'reflog' && (next === 'expire' || next === 'delete')) || word === 'gc' || word === 'prune') banned.push(at(node))
        })
      }
      if (ts.isStringLiteralLike(node) && /^git\s+(gc|prune|worktree\s+prune|reflog\s+expire)\b/.test(node.text)) banned.push(at(node))
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return { git, byName, gh, banned }
}

describe('Git command sources', () => {
  const found = scan()

  it('starts git only from approved files', () => {
    const unapproved = [...found.git.entries()].filter(([file]) => !(file in APPROVED_GIT_SPAWNERS)).flatMap(([, findings]) => findings)
    expect(unapproved).toEqual([])
  })

  it('runs the central check in every approved file', () => {
    for (const [file, route] of Object.entries(APPROVED_GIT_SPAWNERS)) {
      const text = readFileSync(join(ROOT, file), 'utf8')
      if (route === 'callers pass withoutRepoPrograms') continue
      expect(text, file).toContain(route)
    }
    // The approved list has no stale entries.
    expect(Object.keys(APPROVED_GIT_SPAWNERS).filter((file) => !found.git.has(file))).toEqual([])
  })

  it('starts daemon Git through the tracked launcher', () => {
    const direct = /^(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork|execFileAsync|nodeSpawn|simpleGit)\(/
    expect([...found.git.values()].flat().filter((finding) => direct.test(finding.text))).toEqual([])
  })

  it('starts Git as the program gitExecutable.ts resolves, never by name', () => {
    // By name, Windows runs Git for Windows' launcher, which starts the real Git: two processes for each command.
    expect(found.byName).toEqual([])
  })

  it('starts gh only from the checked runner', () => {
    expect(found.gh).toEqual([])
    const runner = readFileSync(join(ROOT, GH_SPAWNER), 'utf8')
    expect(runner).toContain("assertGitAllowed({ executable: 'gh'")
  })

  it('never runs gc, prune, worktree prune or reflog expire', () => {
    // The one exception: the garbage of a snapshot store Mousse owns (`collectStoreGarbage`), which the central check
    // allows only for a store under the Mousse home (`isOwnedSnapshotStore`), after Mousse released the refs.
    const storeGarbage = (finding: Finding): boolean => finding.file === 'src/mms/workspace/SnapshotWorkspace.ts' && finding.text.startsWith("['gc', '--prune=now', '--quiet']")
    expect(found.banned.filter((finding) => !storeGarbage(finding))).toEqual([])
    expect(found.banned.filter(storeGarbage)).toHaveLength(1)
  })

  it('imports the Git process runner only where its callers guard the arguments', () => {
    const importers = sources(join(ROOT, 'src'))
      .filter((path) => /import\s*\{[^}]*\brunGit\b[^}]*\}\s*from\s*'[^']*gitProcess'/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(ROOT, path).split('\\').join('/'))
      .filter((file) => !file.endsWith('gitProcess.ts'))
      .sort()
    expect(importers).toEqual(['src/mms/git/GitService.ts', 'src/mms/git/trustFolder.ts'])
    const trust = readFileSync(join(ROOT, 'src/mms/git/trustFolder.ts'), 'utf8')
    const runCalls = [...trust.matchAll(/\brunGit\([^,]+,\s*(\w+)\)/g)].map((match) => match[1])
    expect(runCalls.length).toBeGreaterThanOrEqual(2)
    for (const argsVar of runCalls) {
      expect(trust).toMatch(new RegExp(`assertGitAllowedAsync\\(\\{[^}]*\\bargs:\\s*${argsVar}\\b[\\s\\S]*?\\brunGit\\([^,]+,\\s*${argsVar}\\)`))
    }
  })
})
