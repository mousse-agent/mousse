import { beforeEach, describe, expect, it } from 'vitest'
import type { ExecutableRunner } from '../src/mms/git/ghRunner'
import { GitHubCodeHost } from '../src/mms/git/GitHubCodeHost'
import { repositoryListRequest } from '../src/mms/protocol/repositoryListParams'
import type { RepositoryListRequest } from '../src/shared/repositoryLists'

type Item = Record<string, unknown> & { number: number; is: 'pr' | 'issue'; state: string; author: { login: string } }

/** GitHub's search over a few pull requests and issues: the qualifiers the lists use, counts, and pages by cursor. */
class FakeSearch {
  readonly reads: Array<{ query: string; variables: Record<string, string> }> = []
  items: Item[] = []
  fail: Error | null = null

  private search(words: string, first: number, after: string | undefined, fields: string) {
    const all = words.match(/-?[\w-]+:"[^"]*"|\S+/g)!.reduce((left, word) => {
      const not = word.startsWith('-')
      const [name, value = ''] = word.slice(not ? 1 : 0).split(/:(.*)/s)
      const me = (login: unknown) => login === (value === '@me' ? 'me' : value)
      const matches: Record<string, (item: Item) => boolean> = {
        repo: () => value === 'acme/app',
        is: (item) => (value === 'pr' || value === 'issue' ? item.is === value : value === 'unmerged' ? item.state !== 'MERGED' : value === 'closed' ? item.state !== 'OPEN' : item.state === value.toUpperCase()),
        author: (item) => me(item.author.login),
        assignee: (item) => ((item.assignees ?? []) as string[]).some(me),
        'review-requested': (item) => ((item.asked ?? []) as string[]).some(me),
        label: (item) => (item.labels as { nodes: Array<{ name: string }> }).nodes.some((label) => `"${label.name}"` === value),
        merged: (item) => String(item.mergedAt) >= value.slice(2),
        closed: (item) => String(item.closedAt) >= value.slice(2),
        sort: () => true
      }
      const test = matches[name!] ?? ((item: Item) => String(item.title).includes(word))
      return left.filter((item) => test(item) !== not)
    }, this.items)
    const from = Number(after ?? 0)
    return {
      issueCount: all.length,
      ...(fields.includes('nodes') ? { pageInfo: { hasNextPage: from + first < all.length, endCursor: String(from + first) }, nodes: all.slice(from, from + first) } : {})
    }
  }

  readonly runner: ExecutableRunner = async (_executable, args) => {
    if (args[0] === '--version') return { stdout: 'gh version 2.76.1\n', stderr: '' }
    if (args[0] === 'repo') return { stdout: JSON.stringify({ nameWithOwner: 'acme/app', url: 'https://github.com/acme/app' }), stderr: '' }
    if (args[0] !== 'api' || args[1] !== 'graphql') throw new Error(`unexpected gh ${args.join(' ')}`)
    if (this.fail) throw this.fail
    const variables = Object.fromEntries(args.flatMap((arg, index) => (args[index - 1] === '-f' ? [arg.split(/=(.*)/s).slice(0, 2)] : []))) as Record<string, string>
    const query = variables.query!
    this.reads.push({ query, variables })
    const open = (is: Item['is']) => ({ totalCount: this.items.filter((item) => item.is === is && item.state === 'OPEN').length })
    const parts = [...query.matchAll(/ (\w+):search\(type:ISSUE,query:\$\w+,first:(\d+),after:\$after\)\{(.*?)(?= \w+:search|\}$)/gs)]
    return { stdout: JSON.stringify({ data: {
      viewer: { login: 'me' }, repository: { pullRequests: open('pr'), issues: open('issue') },
      ...Object.fromEntries(parts.map(([, part, first, fields]) => [part, this.search(variables[part!]!, Number(first), variables.after, fields!)]))
    } }), stderr: '' }
  }
}

const NOW = Date.parse('2026-12-20T12:00:00Z')
const item = (is: Item['is'], number: number, patch: Partial<Item> & Record<string, unknown> = {}): Item => ({
  is, number, title: `Row ${number}`, url: `https://github.com/acme/app/${is === 'pr' ? 'pull' : 'issues'}/${number}`, state: 'OPEN', author: { login: 'ada' }, labels: { nodes: [] },
  createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-19T00:00:00Z', closedAt: null, mergedAt: null, headRefName: `row-${number}`, isDraft: false, mergeable: 'MERGEABLE', reviewDecision: '', ...patch
})

let gh: FakeSearch
let host: GitHubCodeHost
let now: number
beforeEach(() => {
  now = NOW
  gh = new FakeSearch()
  host = new GitHubCodeHost(gh.runner, () => now)
})
const read = (request: RepositoryListRequest) => host.readRepositoryList('/repo', request, { force: true })
const numbers = (rows: ReadonlyArray<{ number: number }> = []) => rows.map(({ number }) => number)

describe('reading the lists of a repository', () => {
  it('shows every open pull request in one part, all from one read', async () => {
    gh.items = [
      item('pr', 1, { author: { login: 'me' } }), item('pr', 2, { asked: ['me'] }), item('pr', 3), item('pr', 4, { author: { login: 'me' }, asked: ['me'] }),
      item('pr', 5, { state: 'MERGED', mergedAt: '2026-12-18T00:00:00Z' }), item('pr', 6, { state: 'MERGED', mergedAt: '2026-11-01T00:00:00Z' }), item('issue', 7)
    ]
    const { open, viewer, parts } = await read({ kind: 'pulls' })
    expect(Object.fromEntries(Object.entries(parts).map(([part, { rows, total }]) => [part, [numbers(rows), total]]))).toEqual({ yours: [[1, 4], 2], asked: [[2], 1], open: [[3], 1], recent: [[], 1] })
    expect({ open, viewer }).toEqual({ open: { pulls: 4, issues: 1 }, viewer: 'me' })
    expect(gh.reads).toHaveLength(1)
  })

  it('does the same for issues, with how each ended and the pull requests that close it', async () => {
    const closing = { nodes: [{ number: 9, url: 'https://github.com/acme/app/pull/9', repository: { nameWithOwner: 'acme/app' } }] }
    gh.items = [
      item('issue', 1, { assignees: ['me'], closedByPullRequestsReferences: closing }), item('issue', 2),
      item('issue', 3, { state: 'CLOSED', stateReason: 'NOT_PLANNED', closedAt: '2026-12-15T00:00:00Z' }), item('issue', 4, { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-12-19T00:00:00Z' })
    ]
    const { parts } = await read({ kind: 'issues', rows: { recent: 30 } })
    expect(numbers(parts.yours?.rows)).toEqual([1])
    expect(parts.yours?.rows[0]).toMatchObject({ state: 'open', pullRequests: [{ number: 9, repository: 'acme/app' }] })
    expect(numbers(parts.open?.rows)).toEqual([2])
    // The one closed last is first.
    expect(parts.recent?.rows).toMatchObject([{ number: 4, stateReason: 'completed' }, { number: 3, stateReason: 'not_planned' }])
  })

  it('pages through a part to its end, each row once', async () => {
    gh.items = Array.from({ length: 70 }, (_, index) => item('pr', index + 1))
    const first = await read({ kind: 'pulls' })
    const seen = numbers(first.parts.open?.rows)
    let after = first.parts.open!.after
    while (after !== null) {
      const { parts } = await read({ kind: 'pulls', more: { part: 'open', after } })
      expect(Object.keys(parts)).toEqual(['open'])
      seen.push(...numbers(parts.open?.rows))
      after = parts.open!.after
    }
    expect(seen).toEqual(gh.items.map(({ number }) => number))
    expect(gh.reads).toHaveLength(3)
  })

  it('finds by words, state, author and label within the repository, and closed leaves out the merged', async () => {
    gh.items = [
      item('pr', 1, { title: 'Fix the lamp', labels: { nodes: [{ name: 'good first', color: 'ff0000' }] }, author: { login: 'me' } }), item('pr', 2, { title: 'Fix the door' }),
      item('pr', 3, { state: 'CLOSED' }), item('pr', 4, { state: 'MERGED' })
    ]
    const found = async (filter: RepositoryListRequest['filter']) => numbers((await read({ kind: 'pulls', filter })).parts.found?.rows)
    expect(await found({ text: 'lamp' })).toEqual([1])
    expect(await found({ state: 'closed' })).toEqual([3])
    expect(await found({ state: 'merged' })).toEqual([4])
    expect(await found({ state: 'open', mine: true, label: 'good first' })).toEqual([1])
    expect(await found({ label: 'good first" repo:other/private' })).toEqual([])
    expect(gh.reads.every(({ variables }) => variables.found!.startsWith('repo:acme/app is:pr '))).toBe(true)
  })

  it('counts the checks of a row by how they ended', async () => {
    const statusCheckRollup = { contexts: {
      checkRunCountsByState: [{ state: 'SUCCESS', count: 3 }, { state: 'SKIPPED', count: 1 }, { state: 'FAILURE', count: 2 }, { state: 'IN_PROGRESS', count: 1 }, { state: 'QUEUED', count: 1 }, { state: 'ACTION_REQUIRED', count: 1 }],
      statusContextCountsByState: [{ state: 'SUCCESS', count: 1 }, { state: 'PENDING', count: 1 }]
    } }
    gh.items = [item('pr', 1, { statusCheckRollup, author: { login: 'me' }, mergeStateStatus: 'BLOCKED' })]
    const { parts } = await read({ kind: 'pulls' })
    expect(parts.yours?.rows[0]).toMatchObject({ checkCounts: { passed: 5, failed: 2, pending: 4, waiting: 1, total: 11 }, mergeState: 'blocked' })
  })

  it('says why a list could not be read', async () => {
    const failed = async (stderr: string) => {
      gh.fail = Object.assign(new Error('exit 1'), { stderr })
      now += 60_000
      return host.readRepositoryList('/repo', { kind: 'pulls' }, { force: true }).then(() => null, (error: { kind?: string }) => error.kind)
    }
    expect(await failed('GraphQL: API rate limit exceeded for user ID 1.')).toBe('rate-limited')
    expect(await failed('To get started with GitHub CLI, please run:  gh auth login')).toBe('unauthenticated')
    expect(await failed('error connecting to api.github.com')).toBe('error')
  })
})

describe('what a list may be asked for', () => {
  it.each<[string, Record<string, unknown>]>([
    ['another kind', { kind: 'gists' }],
    ['a field a filter does not have', { kind: 'pulls', filter: { repo: 'other/private' } }],
    ['more rows than a read brings', { kind: 'pulls', rows: { open: 101 } }],
    ['a part that is none', { kind: 'pulls', more: { part: 'stars', after: null } }],
    ['the next page of a search without the search', { kind: 'pulls', more: { part: 'found', after: 'x' } }]
  ])('not %s', (_name, params) => {
    expect(() => repositoryListRequest(params)).toThrow()
  })

  it('is passed on as it was asked', () => {
    const request = { kind: 'issues', filter: { text: 'lamp', state: 'closed', mine: true, label: 'bug' }, more: { part: 'found', after: 'abc' } }
    expect(repositoryListRequest(request)).toEqual(request)
  })
})
