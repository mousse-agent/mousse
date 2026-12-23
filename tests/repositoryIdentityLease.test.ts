import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveRepositoryIdentity } from '../src/mms/git/RepositoryIdentity'
import { acquireRepositoryLease, RepositoryLeaseAbortedError, RepositoryLeaseBusyError } from '../src/mms/git/RepositoryLease'

const dirs: string[] = []
function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-repo-')); dirs.push(dir)
  execFileSync('git', ['init', '-q'], { cwd: dir }); execFileSync('git', ['config', 'user.email', 'test@example.test'], { cwd: dir }); execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
  writeFileSync(join(dir, 'README'), 'x'); execFileSync('git', ['add', '.'], { cwd: dir }); execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir })
  return dir
}
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }) })

describe('RepositoryIdentity', () => {
  it('uses git common-dir so linked worktrees share one identity', () => {
    const root = repo(); const linked = `${root}-linked`; dirs.push(linked)
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'linked', linked], { cwd: root })
    expect(resolveRepositoryIdentity(root).commonDir).toBe(resolveRepositoryIdentity(linked).commonDir)
    expect(resolveRepositoryIdentity(root).key).toBe(resolveRepositoryIdentity(linked).key)
  })
  it('refuses mutation capability for bare and unborn repositories', () => {
    const bare = mkdtempSync(join(tmpdir(), 'mousse-bare-')); dirs.push(bare); execFileSync('git', ['init', '--bare', '-q'], { cwd: bare })
    expect(resolveRepositoryIdentity(bare).capability).toEqual({ allowed: false, reason: 'bare-repository' })
    const unborn = mkdtempSync(join(tmpdir(), 'mousse-unborn-')); dirs.push(unborn); execFileSync('git', ['init', '-q'], { cwd: unborn })
    expect(resolveRepositoryIdentity(unborn).capability).toEqual({ allowed: false, reason: 'unborn-head' })
  })
})

describe('RepositoryLease', () => {
  it('serializes contenders fairly and keeps independent repositories independent', async () => {
    const a = resolveRepositoryIdentity(repo()); const b = resolveRepositoryIdentity(repo())
    const first = await acquireRepositoryLease(a); const second = acquireRepositoryLease(a); const other = await acquireRepositoryLease(b)
    let acquired = false; void second.then(() => { acquired = true })
    await new Promise(resolve => setTimeout(resolve, 15)); expect(acquired).toBe(false)
    other.release(); first.release()
    ;(await second).release()
  })
  it('an aborted caller leaves the queue, and the next one still gets its turn', async () => {
    const identity = resolveRepositoryIdentity(repo()); const first = await acquireRepositoryLease(identity)
    const controller = new AbortController()
    const leaving = acquireRepositoryLease(identity, { signal: controller.signal }); const next = acquireRepositoryLease(identity)
    controller.abort()
    await expect(leaving).rejects.toBeInstanceOf(RepositoryLeaseAbortedError)
    first.release()
    ;(await next).release()
  })
  it('ends a wait that runs past maxWaitMs as busy, and an aborted wait as aborted', async () => {
    const identity = resolveRepositoryIdentity(repo()); const first = await acquireRepositoryLease(identity)
    await expect(acquireRepositoryLease(identity, { maxWaitMs: 50 })).rejects.toBeInstanceOf(RepositoryLeaseBusyError)
    const controller = new AbortController(); const aborted = acquireRepositoryLease(identity, { maxWaitMs: 5_000, signal: controller.signal }); controller.abort()
    await expect(aborted).rejects.toBeInstanceOf(RepositoryLeaseAbortedError)
    first.release()
    ;(await acquireRepositoryLease(identity, { maxWaitMs: 5_000 })).release()
  })
})
