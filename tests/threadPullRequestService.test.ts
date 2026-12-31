/**
 * Pull requests land on the thread whose push they hold, and stay right, by one timer that is off when nothing can change.
 * The host is the real reader over a stand-in for `gh` that answers GitHub's GraphQL from a list of pull requests; the
 * threads are kept as `ThreadDataStore` keeps them.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import type { ExecutableRunner } from '../src/mms/git/ghRunner'
import { GitHubCodeHost } from '../src/mms/git/GitHubCodeHost'
import { ThreadPullRequestService } from '../src/mms/git/ThreadPullRequestService'
import type { ThreadPush } from '../src/mms/git/threadPushes'
import type { PullRequestStanding } from '../src/shared/pullRequests'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

interface Pull { number: number; repo: string; head: string; branch: string; commits: string[]; state: string; closedAt?: string; checks?: Record<string, number>; checksFail?: true }

/** GitHub's answer to the follower's request. */
class FakeGitHub {
  pulls: Pull[] = []
  parents: Record<string, string> = {}
  fail: string | null = null
  readonly asked: Array<{ branches: string[]; urls: string[] }> = []

  private standing(pull: Pull) {
    return {
      number: pull.number, title: `Pull ${pull.number}`, url: `https://github.com/${pull.repo}/pull/${pull.number}`, state: pull.state, isDraft: false, repository: { nameWithOwner: pull.repo },
      statusCheckRollup: pull.checks && !pull.checksFail ? { contexts: { checkRunCountsByState: Object.entries(pull.checks).map(([state, count]) => ({ state, count })), statusContextCountsByState: [] } } : null,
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
    const missing = each('n').some((name) => name === 'gone' || name === 'hidden')
    const data = {
      viewer: { login: 'me' },
      ...Object.fromEntries(each('b').map((branch, index) => {
        const repo = `${values[`o${index}`]}/${values[`n${index}`]}`
        const parent = this.parents[repo]
        return [`p${index}`, repo.endsWith('/gone') ? null : { nameWithOwner: repo, pullRequests: from(repo, branch), parent: parent ? { pullRequests: from(parent, branch) } : null }]
      })),
      ...Object.fromEntries(each('u').map((url, index) => [`l${index}`, this.pulls.map((pull) => this.standing(pull)).find((pull) => pull.url === url) ?? null]))
    }
    // A fork whose parent it does not show: the rest of the repository is there.
    const errors = [
      ...each('n').flatMap((name, index) => (name === 'hidden' ? [{ type: 'FORBIDDEN', path: [`p${index}`, 'parent'], message: 'no' }] : [])),
      ...each('b').flatMap((branch, index) => this.pulls.some((pull) => pull.checksFail && pull.branch === branch) ? [{ path: [`p${index}`, ...(this.parents[`${values[`o${index}`]}/${values[`n${index}`]}`] ? ['parent'] : []), 'pullRequests', 'nodes', 0, 'statusCheckRollup'], message: 'timeout' }] : []),
      ...each('u').flatMap((url, index) => this.pulls.some((pull) => pull.checksFail && this.standing(pull).url === url) ? [{ path: [`l${index}`, 'statusCheckRollup'], message: 'timeout' }] : [])
    ]
    const stdout = JSON.stringify({ data, errors })
    if (missing || errors.length) throw Object.assign(new Error('failed'), { stdout, stderr: 'gh: Could not resolve to a Repository' })
    return { stdout, stderr: '' }
  }
}

describe('the pull requests of threads', () => {
  let folder: string
  let github: FakeGitHub
  let threads: ThreadDataStore
  let service: ThreadPullRequestService
  let host: GitHubCodeHost
  let tell: (pushes: readonly ThreadPush[]) => void
  let late: ThreadPush[]
  let runEnded: (threadId: string) => void

  const make = () => new ThreadPullRequestService({
    threads,
    codeHost: host,
    pushes: { onPush: (listener) => { tell = listener; return () => { tell = () => {} } }, collect: async () => {}, flush: async () => { tell(late) } },
    threadOf: async (path) => (path === '/worktrees/shared' ? owner : undefined),
    onRunEnd: (listener) => { runEnded = listener; return () => {} },
    file: join(folder, 'thread-pushes.json')
  })
  let owner: string | undefined
  const thread = (name = 'thread', lineage?: { root: string }) => {
    const made = threads.createThread(name)
    return lineage ? threads.updateThreadMeta(made.id, { lineage: { parentThreadId: lineage.root, rootThreadId: lineage.root, relationship: 'subagent' } }).id : made.id
  }
  const pushOf = (threadId: string | null, branch: string, commit: string, more: Partial<ThreadPush> = {}): ThreadPush =>
    ({ threadId, folder: '/repo', host: 'github.com', nameWithOwner: 'acme/app', branch, commit, at: Date.now(), ...more })
  const push = (...of: Parameters<typeof pushOf>) => tell([pushOf(...of)])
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
    late = []
    service = make()
    service.start()
  })
  afterEach(async () => {
    await service.stop()
    vi.useRealTimers()
    const writing = threads['indexWriter'].writeInFlight
    threads.closeThreadStorage()
    await writing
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

  it('follows running checks closely to their end, also after a merge, and a finished pull request not at all', async () => {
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

    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['acme/app', 'me/app'])('does not take checks that could not be read for none: it goes on asking, and lists one only once they are known (from %s)', async (head) => {
    github.parents['me/app'] = 'acme/app'
    const mine = thread()
    push(mine, 'one', 'c1', { nameWithOwner: head })
    const merged = pull(1, 'one', ['c1'], { head, state: 'MERGED', checks: { IN_PROGRESS: 1, SUCCESS: 7 } })
    await later(5_000)
    merged.checksFail = true
    push(mine, 'one', 'c1', { nameWithOwner: head })
    push(mine, 'two', 'c2', { nameWithOwner: head })
    const second = pull(2, 'two', ['c2'], { head, checks: { SUCCESS: 1 }, checksFail: true })
    // The others in the request count.
    push(mine, 'three', 'c3', { nameWithOwner: head })
    pull(3, 'three', ['c3'], { head })
    await later(MINUTE)
    expect(listed(mine)).toEqual([[1, 'merged', '7 of 8'], [3, 'open']])
    merged.checks = { SUCCESS: 8 }
    delete merged.checksFail
    delete second.checksFail
    await later(MINUTE)
    expect(listed(mine)).toEqual([[1, 'merged', '8 of 8'], [3, 'open'], [2, 'open', '1 of 1']])
  })

  it('sees at once what is done to a pull request while someone works on it, and asks less and less about a quiet one', async () => {
    const mine = thread()
    push(mine, 'one', 'c1')
    const quiet = pull(1, 'one', ['c1'], { checks: { IN_PROGRESS: 1 } })
    await later(8 * MINUTE)
    quiet.checks = { SUCCESS: 1 }
    await later(MINUTE)
    // Merged on the website, or in a terminal, once its checks passed.
    await later(MINUTE)
    quiet.state = 'MERGED'
    await later(35_000)
    expect(listed(mine)).toEqual([[1, 'merged', '1 of 1']])

    push(mine, 'two', 'c2')
    const forgotten = pull(2, 'two', ['c2'])
    expect(await asks(HOUR)).toBeLessThan(45)
    await later(HOUR)
    expect(await asks(HOUR)).toBe(6)
    forgotten.state = 'CLOSED'
    await later(10 * MINUTE)
    expect(listed(mine).at(-1)).toEqual([2, 'closed'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('follows checks that ran at a restart, and gives up on ones of a merged pull request that never end', async () => {
    const mine = thread()
    push(mine, 'one', 'c1')
    const merged = pull(1, 'one', ['c1'], { state: 'MERGED', checks: { IN_PROGRESS: 2, SUCCESS: 1 } })
    await later(5_000)
    await service.stop()
    service = make()
    service.start()
    await later(5 * HOUR)
    merged.checks = { IN_PROGRESS: 1, SUCCESS: 2 }
    await later(10 * MINUTE)
    expect(listed(mine)).toEqual([[1, 'merged', '2 of 3']])
    await later(6 * HOUR + 10 * MINUTE)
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
    threads.updateThreadMeta(mine, { pullRequest: link(1, 'one') })
    threads.updateThreadMeta(mine, { pullRequest: undefined })
    pull(1, 'one', ['c1'])
    push(mine, 'one', 'c1')
    await later(5_000)
    expect(listed(mine)).toEqual([])
    threads.updateThreadMeta(mine, { pullRequest: link(1, 'one') })
    expect(listed(mine)).toEqual([[1, undefined]])
    await later(MINUTE)
    expect(listed(mine)).toEqual([[1, 'open']])
    expect(threads.getThread(mine)?.unlinkedPullRequests).toBeUndefined()
    // Unlinked by another process since this one read the thread.
    const meta = join(threads.getThreadDir(mine), 'meta.json')
    const { pullRequest: _link, ...unlinked } = JSON.parse(readFileSync(meta, 'utf8')) as Record<string, unknown>
    writeFileSync(meta, JSON.stringify({ ...unlinked, pullRequests: [], unlinkedPullRequests: ['https://github.com/acme/app/pull/1'] }))
    threads.addPullRequests(mine, [{ number: 1, nameWithOwner: 'acme/app', title: 'Pull 1', url: 'https://github.com/acme/app/pull/1', state: 'merged', isDraft: false, checkCounts: { passed: 0, failed: 0, pending: 0, waiting: 0, total: 0 } }])
    expect(threads.threadOnDisk(mine)?.pullRequests).toEqual([])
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

  const link = (number: number, branch: string) => ({ number, url: `https://github.com/acme/app/pull/${number}`, host: 'github.com', nameWithOwner: 'acme/app', headRefName: branch, baseRefName: 'main', headRepository: 'acme/app', isCrossRepository: false, linkedAt: '2026-12-31T08:00:00Z' })
  const standing = (askedAt: number, more: Partial<PullRequestStanding> = {}) => ({ url: 'https://github.com/acme/app/pull/1', number: 1, nameWithOwner: 'acme/app', title: 'One', state: 'open' as const, isDraft: false, checkCounts: { passed: 0, failed: 0, pending: 0, waiting: 0, total: 0 }, askedAt, ...more })

  it('follows one that was linked by hand, and again once its thread is out of the archive', async () => {
    const mine = thread()
    const linked = pull(1, 'one', ['c1'], { checks: { IN_PROGRESS: 1 } })
    // The host answers before the thread has the link.
    threads.updateThreadMeta(mine, { pullRequest: link(1, 'one') }, { pullRequestInfo: standing(Date.now(), { checkCounts: { passed: 0, failed: 0, pending: 1, waiting: 0, total: 1 } }) })
    linked.checks = { SUCCESS: 1 }
    await later(MINUTE)
    expect(listed(mine)).toEqual([[1, 'open', '1 of 1']])
    threads.setThreadArchived(mine, true)
    await later(11 * MINUTE)
    expect(vi.getTimerCount()).toBe(0)
    linked.state = 'MERGED'
    threads.setThreadArchived(mine, false)
    await later(5_000)
    expect(listed(mine)).toEqual([[1, 'merged', '1 of 1']])
  })

  it('is not kept from asking by a list that never rests', async () => {
    const mine = thread()
    push(mine, 'one', 'c1')
    pull(1, 'one', ['c1'])
    for (let index = 0; index < 50; index++) {
      threads.emit('list-changed', {})
      await later(100)
    }
    expect(listed(mine)).toEqual([[1, 'open']])
  })

  it('keeps a push until its pull request is written, and one the host did not answer about', async () => {
    const mine = thread()
    push(mine, 'one', 'c1')
    push(mine, 'fix', 'x', { nameWithOwner: 'acme/gone' })
    push(mine, 'fix', 'y', { nameWithOwner: 'acme/gone' })
    push(mine, 'fix', 'z', { nameWithOwner: 'me/hidden' })
    push(mine, 'fix', 'w', { nameWithOwner: 'me/hidden' })
    pull(1, 'one', ['c1'])
    const write = vi.spyOn(threads, 'addPullRequests').mockImplementationOnce(() => { throw new Error('disk full') })
    await later(5_000)
    expect(listed(mine)).toEqual([])
    const kept = () => (JSON.parse(readFileSync(join(folder, 'thread-pushes.json'), 'utf8')) as { pushes: ThreadPush[] }).pushes.map(({ commit }) => commit)
    expect(kept()).toEqual(['c1', 'x', 'y', 'z', 'w'])
    write.mockRestore()
    await later(MINUTE)
    expect(listed(mine)).toEqual([[1, 'open']])
    expect(kept()).toEqual(['x', 'y', 'z', 'w'])
    // What is there counts.
    pull(2, 'fix', ['w'], { repo: 'me/hidden', head: 'me/hidden' })
    await later(2 * MINUTE)
    expect(listed(mine)).toEqual([[1, 'open'], [2, 'open']])
    expect(kept()).toEqual(['x', 'y', 'z'])
  })

  it('keeps what was pushed right before a stop, and starts with whatever its file holds', async () => {
    const mine = thread()
    late = [pushOf(mine, 'one', 'c1')]
    await service.stop()
    const file = join(folder, 'thread-pushes.json')
    const { pushes: [kept] } = JSON.parse(readFileSync(file, 'utf8')) as { pushes: object[] }
    expect(kept).toMatchObject({ threadId: mine, branch: 'one', commit: 'c1' })
    writeFileSync(file, JSON.stringify({ pushes: [null, 'x', { ...kept, at: null }, { ...kept, askedAt: 'x' }, { ...kept, branch: '' }, kept] }))
    pull(1, 'one', ['c1'])
    service = make()
    service.start()
    await later(5_000)
    expect(github.asked.map(({ branches }) => branches)).toEqual([['one']])
    expect(listed(mine)).toEqual([[1, 'open']])
  })

  it('says of a listed one since when it stands so, and lists it the same on every thread', () => {
    const [mine, other] = [thread(), thread()]
    threads.addPullRequests(mine, [standing(1_500)])
    threads.notePullRequestStates([standing(2_000, { state: 'merged' })])
    threads.notePullRequestStates([standing(3_000, { state: 'merged' })])
    threads.addPullRequests(other, [standing(3_000, { state: 'merged' })])
    expect([mine, other].map((id) => threads.getThread(id)?.pullRequests?.map(({ state, askedAt }) => [state, askedAt]))).toEqual([[['merged', 2_000]], [['merged', 3_000]]])
  })
})
