import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import {
  RepositoryIdentities,
  sameFolder
} from '../../../../src/mms/bridge/remote/repositoryIdentity'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean()
})

function folder(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-identity-')))
  cleanups.push(() =>
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  )
  return path
}
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8'
  }).trim()
}
function repository(): string {
  const path = folder()
  git(path, 'init', '-q')
  git(path, 'commit', '-q', '--allow-empty', '-m', 'root')
  git(path, 'remote', 'add', 'origin', 'https://example.com/org/app.git')
  return path
}

it('gives a subfolder the identity of its repository', async () => {
  const top = repository()
  mkdirSync(join(top, 'packages', 'app'), { recursive: true })
  const identities = new RepositoryIdentities()
  const whole = await identities.of(top)
  const sub = await identities.of(join(top, 'packages', 'app'))
  expect(whole).toMatchObject({ root: top, remotes: ['example.com/org/app'] })
  expect(whole?.roots).toHaveLength(1)
  expect(sub).toEqual(whole)
})

it('gives a folder reached through a link the identity of the repository it leads to', async () => {
  const top = repository()
  const link = join(folder(), 'linked')
  try {
    symlinkSync(top, link, 'junction')
  } catch {
    // The machine cannot make links: there is nothing to check.
    return
  }
  const identities = new RepositoryIdentities()
  const direct = await identities.of(top)
  const linked = await identities.of(link)
  expect(direct).not.toBeNull()
  expect(linked).toEqual(direct)
})

it('stops the Git calls of a slow repository when it gives up, and compares folders as Windows does', async () => {
  const slow = repository()
  let stopped = false
  const identities = new RepositoryIdentities({
    // Finding the repository's top folder with Git has to fit in it too, on a busy computer as well.
    budgetMs: 1_000,
    read: (_root, signal) =>
      new Promise((resolve) => {
        signal?.addEventListener('abort', () => {
          stopped = true
          resolve({ roots: [], remotes: [] })
        })
      })
  })
  expect(await identities.of(slow)).toBeNull()
  expect(stopped).toBe(true)
  // Windows ignores case and takes either separator; other systems compare exactly.
  if (process.platform === 'win32') {
    expect(sameFolder(String.raw`C:\Work\App`, 'c:/work/app')).toBe(true)
    expect(await identities.isTop(slow.toUpperCase(), slow)).toBe(true)
  } else {
    expect(sameFolder('/work/App', '/work/app')).toBe(false)
    expect(sameFolder('/work/app', '/work/app')).toBe(true)
  }
  expect(sameFolder('/work/app', '/work/other')).toBe(false)
})
