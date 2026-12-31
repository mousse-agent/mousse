/**
 * Pull requests land on the thread whose push they hold, and stay right, by one timer that is off when nothing can change.
 * The host is the real reader over a stand-in for `gh` that answers GitHub's GraphQL from a list of pull requests; the
 * threads are kept as `ThreadDataStore` keeps them.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import type { ExecutableRunner } from '../src/mms/git/ghRunner'
import { GitHubCodeHost } from '../src/mms/git/GitHubCodeHost'
import { ThreadPullRequestService } from '../src/mms/git/ThreadPullRequestService'
import type { ThreadPush } from '../src/mms/git/threadPushes'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

interface Pull { number: number; repo: string; head: string; branch: string; commits: string[]; state: string; closedAt?: string; checks?: Record<string, number> }

/** GitHub's answer to the follower's request. */
class FakeGitHub {
  pulls: Pull[] = []
  parents: Record<string, string> = {}
  fail: string | null = null
  readonly asked: Array<{ branches: string[]; urls: string[] }> = []

  private standing(pull: Pull) {
    return {
      number: pull.number, title: `Pull ${pull.number}`, url: `https://github.com/${pull.repo}/pull/${pull.number}`, state: pull.state, isDraft: false, repository: { nameWithOwner: pull.repo },
      statusCheckRollup: pull.checks ? { contexts: { checkRunCountsByState: Object.entries(pull.checks).map(([state, count]) => ({ state, count })), statusContextCountsByState: [] } } : null,
      closedAt: pull.closedAt ?? null, headRepository: { nameWithOwner: pull.head }, commits: { nodes: pull.commits.map((oid) => ({ commit: { oid } })) }
    }
  }

  readonly runner: ExecutableRunner = async (_executable, args) => {
    if (args[0] === '--version') return { stdout: 'gh version 2.76.1\n', stderr: '' }
    if (args[1] !== 'graphql') throw new Error(`unexpected gh ${args.join(' ')}`)
    const values = Object.fromEntries(args.flatMap((arg, index) => (args[index - 1] === '-f' ? [arg.split(/=(.*)/s).slice(0, 2)] : []))) as Record<string, string>
    const each = (name: string) => Object.keys(values).filter((key) => new RegExp(`^${name}\\d+$`).test(key)).map((key) => values[key])
    this.asked.push({ branches: each('b'), urls: each('u') })
    if (this.fail) throw Object.assign(new Error('failed'), { stderr: this.fail })
    const from = (repo: string, branch: string) => ({ nodes: this.pulls.filter((pull) => pull.repo === repo && pull.branch === branch).map((pull) => this.standing(pull)) })
    const missing = each('n').some((name) => name === 'gone')
    const data = {
      viewer: { login: 'me' },
      ...Object.fromEntries(each('b').map((branch, index) => {
        const repo = `${values[`o${index}`]}/${values[`n${index}`]}`
        const parent = this.parents[repo]
        return [`p${index}`, repo.endsWith('/gone') ? null : { nameWithOwner: repo, pullRequests: from(repo, branch), parent: parent ? { pullRequests: from(parent, branch) } : null }]
      })),
      ...Object.fromEntries(each('u').map((url, index) => [`l${index}`, this.pulls.map((pull) => this.standing(pull)).find((pull) => pull.url === url) ?? null]))
    }
    const stdout = JSON.stringify({ data })
    if (missing) throw Object.assign(new Error('failed'), { stdout, stderr: 'gh: Could not resolve to a Repository' })
    return { stdout, stderr: '' }
  }
}

describe('the pull requests of threads', () => {
  let folder: string
  let github: FakeGitHub
  let threads: ThreadDataStore
  let service: ThreadPullRequestService
  let host: GitHubCodeHost
  let tell: (push: ThreadPush) => void
  let runEnded: (threadId: string) => void

  const make = () => new ThreadPullRequestService({
    threads,
    codeHost: host,
    pushes: { onPush: (listener) => { tell = listener; return () => { tell = () => {} } }, collect: async () => {} },
    threadOf: async (path) => (path === '/worktrees/shared' ? owner : undefined),
    onRunEnd: (listener) => { runEnded = listener; return () => {} },
    file: join(folder, 'thread-pushes.json')
  })
  let owner: string | undefined
  const thread = (name = 'thread', lineage?: { root: string }) => {
    const made = threads.createThread(name)
    return lineage ? threads.updateThreadMeta(made.id, { lineage: { parentThreadId: lineage.root, rootThreadId: lineage.root, relationship: 'subagent' } }).id : made.id
  }
  const push = (threadId: string | null, branch: string, commit: string, more: Partial<ThreadPush> = {}) =>
    tell({ threadId, folder: '/repo', host: 'github.com', nameWithOwner: 'acme/app', branch, commit, at: Date.now(), ...more })
  const pull = (number: number, branch: string, commits: string[], more: Partial<Pull> = {}): Pull => {
    const made = { number, repo: 'acme/app', head: 'acme/app', branch, commits, state: 'OPEN', ...more }
    github.pulls.push(made)
    return made
  }
  const listed = (id: string) => (threads.getThread(id)?.pullRequests ?? []).map(({ number, state, checkCounts }) => [number, state, ...(checkCounts ? [`${checkCounts.total - checkCounts.pending} of ${checkCounts.total}`] : [])])
  const later = (ms: number) => vi.advanceTimersByTimeAsync(ms)
  const asks = async (ms: number) => {
    const before = github.asked.length
    await later(ms)
    return github.asked.length - before
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-31T08:00:00Z') })
    folder = mkdtempSync(join(tmpdir(), 'mousse-thread-prs-'))
    threads = new ThreadDataStore(new ProjectManager(folder), folder)
    github = new FakeGitHub()
    host = new GitHubCodeHost(github.runner)
    owner = undefined
    service = make()
    service.start()
  })
  afterEach(async () => {
    await service.stop()
    // The store writes its list a moment later.
    await later(5_000)
    vi.useRealTimers()
    rmSync(folder, { recursive: true, force: true })
  })

  it('lists a pull request on the thread that pushed it, whoever opened it and whenever, and on the thread a helper works for', async () => {
    const [mine, other] = [thread('mine'), thread('other')]
    const helper = thread('helper', { root: mine })
    push(mine, 'one', 'c1')
    push(helper, 'two', 'c2')
    push(other, 'three', 'c3')
    pull(1, 'one', ['c0', 'c1'], { state: 'MERGED' })
    await later(5_000)
    expect([listed(mine), listed(helper), listed(other)]).toEqual([[[1, 'merged']], [], []])
    // A week later, on the website.
    await later(7 * 24 * HOUR)
    pull(2, 'two', ['c2', 'later'])
    pull(3, 'three', ['c3'])
    await later(HOUR + MINUTE)
    expect([listed(mine), listed(other)]).toEqual([[[1, 'merged'], [2, 'open']], [[3, 'open']]])
    // The main link, which Push and a watch follow, is left to the person.
    expect(threads.getThread(mine)?.pullRequest).toBeUndefined()
  })

  it('never lists another’s: the same branch name without the pushed commit, or from another fork', async () => {
    const mine = thread()
    push(mine, 'fix', 'c1')
    pull(1, 'fix', ['someone'])
    pull(2, 'fix', ['c1'], { head: 'stranger/app' })
    await later(HOUR)
    expect(listed(mine)).toEqual([])
    // Pushed again, over it: now it holds the thread's commit.
    push(mine, 'fix', 'c2')
    github.pulls[0].commits = ['c2']
    await later(5_000)
    expect(listed(mine)).toEqual([[1, 'open']])
  })

  it('tells a branch made anew from the merged one it was named after', async () => {
    const mine = thread()
    pull(1, 'fix', ['c1'], { state: 'MERGED', closedAt: '2026-12-31T07:00:00Z' })
    push(mine, 'fix', 'c1')
    await later(5_000)
    expect(listed(mine)).toEqual([])
    push(mine, 'fix', 'c2')
    pull(2, 'fix', ['c1', 'c2'])
    await later(5_000)
    expect(listed(mine)).toEqual([[2, 'open']])
  })

  it('finds a pull request that was merged before the thread pushed its branch again, and stops asking about the older push', async () => {
    const mine = thread()
    push(mine, 'fix', 'c1')
    await later(5_000)
    pull(1, 'fix', ['c1'], { state: 'MERGED', closedAt: '2026-12-31T08:00:20Z' })
    await later(20_000)
    push(mine, 'fix', 'c2')
    await later(MINUTE)
    expect(listed(mine)).toEqual([[1, 'merged']])
    push(mine, 'fix', 'c3')
    await later(HOUR)
    expect(github.asked.at(-1)?.branches).toEqual(['fix'])
  })

  it('finds a fork’s pull request in the repository it was forked from, and the rest of a request when a repository is gone', async () => {
    const mine = thread()
    github.parents['me/app'] = 'acme/app'
    pull(9, 'fix', ['c1'], { head: 'me/app' })
    push(mine, 'fix', 'x', { nameWithOwner: 'acme/gone' })
    push(mine, 'fix', 'c1', { nameWithOwner: 'me/app' })
    await later(5_000)
    expect(listed(mine)).toEqual([[9, 'open']])
  })

  it('follows running checks closely to their end, also after a merge, then an open pull request now and then, and a finished one not at all', async () => {
    const mine = thread()
    push(mine, 'one', 'c1')
    const opened = pull(1, 'one', ['c1'], { checks: { IN_PROGRESS: 3, SUCCESS: 5 } })
    await later(5_000)
    expect(listed(mine)).toEqual([[1, 'open', '5 of 8']])
    opened.checks = { IN_PROGRESS: 1, SUCCESS: 7 }
    opened.state = 'MERGED'
    await later(31_000)
    expect(listed(mine)).toEqual([[1, 'merged', '7 of 8']])
    opened.checks = { SUCCESS: 8 }
    await later(31_000)
    expect(listed(mine)).toEqual([[1, 'merged', '8 of 8']])
    expect(await asks(24 * HOUR)).toBe(0)

    push(mine, 'two', 'c2')
    const quiet = pull(2, 'two', ['c2'])
    await later(10 * MINUTE)
    expect(await asks(HOUR)).toBe(6)
    quiet.state = 'CLOSED'
    await later(10 * MINUTE)
    expect(listed(mine).at(-1)).toEqual([2, 'closed'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('asks for everything due in one request, and less and less about a push that gets no pull request', async () => {
    const mine = thread()
    for (let index = 0; index < 20; index++) push(mine, `b${index}`, `c${index}`)
    await later(5_000)
    expect(github.asked.map(({ branches }) => branches.length)).toEqual([20])
    expect(await asks(HOUR)).toBeLessThan(40)
    await later(23 * HOUR)
    expect(await asks(24 * HOUR)).toBeLessThanOrEqual(24)
    await later(13 * 24 * HOUR)
    expect(vi.getTimerCount()).toBe(0)
    expect(JSON.parse(readFileSync(join(folder, 'thread-pushes.json'), 'utf8'))).toEqual({ pushes: [] })
  })

  it('looks again when a run ends in the thread, at most twice a minute', async () => {
    const mine = thread()
    push(mine, 'one', 'c1')
    await later(5 * HOUR)
    pull(1, 'one', ['c1'])
    runEnded(mine)
    await later(2_000)
    expect(listed(mine)).toEqual([[1, 'open']])
    await later(HOUR)
    const before = github.asked.length
    for (let index = 0; index < 60; index++) {
      runEnded(mine)
      await later(1_000)
    }
    expect(github.asked.length - before).toBeLessThanOrEqual(3)
  })

  it('goes on after a restart, waits out a host that refuses, and does nothing at rest', async () => {
    expect(vi.getTimerCount()).toBe(0)
    const mine = thread()
    push(mine, 'one', 'c1')
    github.fail = 'API rate limit exceeded for user ID 1.'
    expect(await asks(9 * MINUTE)).toBe(1)
    await service.stop()
    expect(vi.getTimerCount()).toBe(0)
    github.fail = null
    pull(1, 'one', ['c1'])
    service = make()
    service.start()
    await later(5_000)
    expect(listed(mine)).toEqual([[1, 'open']])
  })

  it('keeps an unlinked pull request off the list until it is linked by hand', async () => {
    const mine = thread()
    const link = { number: 1, url: 'https://github.com/acme/app/pull/1', host: 'github.com', nameWithOwner: 'acme/app', headRefName: 'one', baseRefName: 'main', headRepository: 'acme/app', isCrossRepository: false, linkedAt: '2026-12-31T08:00:00Z' }
    threads.updateThreadMeta(mine, { pullRequest: link })
    threads.updateThreadMeta(mine, { pullRequest: undefined })
    pull(1, 'one', ['c1'])
    push(mine, 'one', 'c1')
    await later(5_000)
    expect(listed(mine)).toEqual([])
    threads.updateThreadMeta(mine, { pullRequest: link })
    expect(listed(mine)).toEqual([[1, undefined]])
    expect(threads.getThread(mine)?.unlinkedPullRequests).toBeUndefined()
  })

  it('gives a push of a process several threads share to the one that owns the folder, or to nobody', async () => {
    const mine = thread()
    owner = mine
    pull(1, 'one', ['c1'])
    push(null, 'one', 'c1', { folder: '/project' })
    push(null, 'one', 'c1', { folder: '/worktrees/shared' })
    await later(5_000)
    expect(listed(mine)).toEqual([[1, 'open']])
    expect(github.asked.map(({ branches }) => branches)).toEqual([['one']])
    expect(existsSync(join(folder, 'thread-pushes.json'))).toBe(true)
  })

  it('never puts an older answer over a newer one', () => {
    const mine = thread()
    const standing = { url: 'https://github.com/acme/app/pull/1', number: 1, nameWithOwner: 'acme/app', title: 'One', state: 'open' as const, isDraft: false, checkCounts: { passed: 0, failed: 0, pending: 0, waiting: 0, total: 0 } }
    threads.addPullRequests(mine, [standing], 1_500)
    threads.notePullRequestStates([{ ...standing, state: 'merged' }], 2_000)
    threads.notePullRequestStates([standing], 1_000)
    expect(listed(mine)).toEqual([[1, 'merged']])
    // Found again by a later push, with an answer from before.
    threads.addPullRequests(mine, [standing], 1_500)
    expect(listed(mine)).toEqual([[1, 'merged']])
  })
})
