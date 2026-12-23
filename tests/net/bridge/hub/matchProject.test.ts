import { afterEach, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newId } from '../../../../src/shared/net'
import { executeBridgeHubLocal } from '../../../../src/mms/bridge/hub'
import { routedOwner } from '../routed/routedFixture'
import { callerHub, cleanup, resources } from './fixture'
afterEach(cleanup)

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const C = 'c'.repeat(40)

function folder(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-match-')))
  resources.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8'
  }).trim()
}
/** A repository with one commit, optionally a clone of another, and its remote set to `remote`. */
function repository(remote?: string, from?: string): { path: string; root: string } {
  const path = folder()
  if (from) git(path, 'clone', '-q', from, '.')
  else {
    git(path, 'init', '-q')
    git(path, 'commit', '-q', '--allow-empty', '-m', `root ${Math.random()}`)
  }
  if (remote) {
    if (from) git(path, 'remote', 'set-url', 'origin', remote)
    else git(path, 'remote', 'add', 'origin', remote)
  }
  return { path, root: git(path, 'rev-list', '--max-parents=0', 'HEAD') }
}

it('matches a project of the target by a shared root commit, and answers an id, never a path', async () => {
  const { f } = await routedOwner(),
    { hub } = await callerHub({ engine: { isEngine: (node) => node === f.targetNode }, client: () => f.caller() }),
    mine = repository('https://example.com/org/app.git'),
    theirs = repository('git@example.com:org/app.git', mine.path),
    other = repository(),
    plain = folder()
  for (const path of [other.path, plain, theirs.path]) f.mms.projects.openProject(path)
  const project = f.mms.projects.listProjects().find((entry) => entry.path === theirs.path)!
  const ask = (roots: string[], remotes: string[] = []) =>
    executeBridgeHubLocal(hub(), 'bridge.hub.matchProject', {
      target: f.targetNode,
      roots,
      remotes,
      options: { id: newId('rpc') }
    })
  const answer = await ask([mine.root], ['example.com/org/app'])
  expect(answer).toEqual({ projectId: project.id })
  expect(JSON.stringify(answer)).not.toContain(theirs.path)
  // A repository with different history, or a folder that is not one, has no match.
  expect(await ask([A])).toEqual({})
  expect(await ask([other.root])).toMatchObject({ projectId: expect.any(String) })
  expect(await ask([B], ['example.com/org/app'])).toEqual({})
  // The target reads each repository once for a few minutes: the identity survives its repository going away.
  rmSync(join(theirs.path, '.git'), { recursive: true, force: true })
  // (With no remote asked about, the match rests on the history alone and says so.)
  expect(await ask([mine.root])).toEqual({ projectId: project.id, weak: true })
})
