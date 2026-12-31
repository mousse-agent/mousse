import { describe, expect, it, vi } from 'vitest'
import { classifyGhFailure, createGitHubCli, type ExecutableRunner } from '../src/mms/git/ghRunner'
import { classifyPullRequestFailure, GitHubCodeHost, LINE_COMMENT_JQ, parseOwnPullRequests, parsePushUrls, parseRemotes, parseRemoteUrl, remoteForIdentity } from '../src/mms/git/GitHubCodeHost'
import { summarizeCheckRollup } from '../src/mms/git/githubStates'
import { parsePullRequestReference, pullRequestIdentityKey, pullRequestReferenceMismatch } from '../src/shared/pullRequests'
import { FakeGh, ghFailure, stamp } from './fakeGh'

const enoent = () => Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })
const failure = (stderr: string) => Object.assign(new Error('exit 1'), { stderr })
const ok = (stdout = '') => ({ stdout, stderr: '' })

const FIELDS = 'number,title,url,state,isDraft,statusCheckRollup,isCrossRepository,headRefName,baseRefName'
const identityJson = (url = 'https://github.com/acme/app', nameWithOwner = 'acme/app') => JSON.stringify({ nameWithOwner, url })

describe('summarizeCheckRollup', () => {
  it.each(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'STARTUP_FAILURE'])('treats %s as failed', (conclusion) => {
    expect(summarizeCheckRollup([{ status: 'COMPLETED', conclusion }]).checks).toBe('failing')
  })

  it('treats a run awaiting maintainer approval as waiting, which is pending and never failing', () => {
    expect(summarizeCheckRollup([{ status: 'COMPLETED', conclusion: 'ACTION_REQUIRED' }])).toEqual({
      checks: 'pending',
      checkCounts: { passed: 0, failed: 0, pending: 1, waiting: 1, total: 1 }
    })
    // It is a barrier to "passing", and a real failure still wins over it.
    expect(summarizeCheckRollup([{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { status: 'COMPLETED', conclusion: 'ACTION_REQUIRED' }]).checks).toBe('pending')
    expect(summarizeCheckRollup([{ status: 'COMPLETED', conclusion: 'FAILURE' }, { status: 'COMPLETED', conclusion: 'ACTION_REQUIRED' }]).checks).toBe('failing')
  })
})

describe('classifyPullRequestFailure and classifyGhFailure', () => {
  it('recognises gh error text', () => {
    expect(classifyPullRequestFailure('no pull requests found for branch "x"')).toBe('none')
    expect(classifyPullRequestFailure('none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`')).toBe('not-github')
    expect(classifyPullRequestFailure('To get started with GitHub CLI, please run:  gh auth login')).toBe('unauthenticated')
    expect(classifyPullRequestFailure('HTTP 502')).toBe('error')
  })

  it('also names rate limits and missing pull requests', () => {
    expect(classifyGhFailure('GraphQL: API rate limit exceeded for user ID 1.')).toBe('rate-limited')
    expect(classifyGhFailure('HTTP 403: You have exceeded a secondary rate limit')).toBe('rate-limited')
    // A rate-limit message may suggest signing in; waiting is still the answer.
    expect(classifyGhFailure('API rate limit exceeded. Authenticated requests get a higher limit: gh auth login')).toBe('rate-limited')
    expect(classifyGhFailure('GraphQL: Could not resolve to a PullRequest with the number of 9. (repository.pullRequest)')).toBe('not-found')
    expect(classifyGhFailure('gh: Not Found (HTTP 404)')).toBe('not-found')
    expect(classifyGhFailure('HTTP 502: Bad Gateway')).toBe('error')
    expect(classifyGhFailure('To get started with GitHub CLI, please run:  gh auth login')).toBe('unauthenticated')
    // Callers that only know the older four outcomes see the new ones as plain errors.
    expect(classifyPullRequestFailure('API rate limit exceeded')).toBe('error')
    expect(classifyPullRequestFailure('Could not resolve to a PullRequest')).toBe('error')
  })
})

describe('pullRequestIdentityKey', () => {
  it('ignores case in the host and repository, and tells numbers and hosts apart', () => {
    const key = pullRequestIdentityKey({ host: 'GitHub.com', nameWithOwner: 'Acme/App', number: 7 })
    expect(key).toBe(pullRequestIdentityKey({ host: 'github.com', nameWithOwner: 'acme/app', number: 7 }))
    expect(key).not.toBe(pullRequestIdentityKey({ host: 'github.com', nameWithOwner: 'acme/app', number: 8 }))
    expect(key).not.toBe(pullRequestIdentityKey({ host: 'ghe.example.com', nameWithOwner: 'acme/app', number: 7 }))
  })
})

interface Overrides {
  pr?: () => Promise<{ stdout: string; stderr: string }>
  auth?: () => Promise<{ stdout: string; stderr: string }>
  branch?: string
  defaultBranch?: string
  identity?: (cwd: string | undefined) => string
  create?: (args: readonly string[]) => Promise<{ stdout: string; stderr: string }>
  view?: () => Promise<{ stdout: string; stderr: string }>
  remotes?: string
  refs?: string
  api?: (args: readonly string[]) => Promise<{ stdout: string; stderr: string }>
}

const prJson = JSON.stringify({
  number: 3, title: 'T', url: 'https://github.com/a/b/pull/3', state: 'OPEN', isDraft: true,
  statusCheckRollup: [], headRefName: 'feature', baseRefName: 'main'
})

const runner = (overrides: Overrides = {}) =>
  vi.fn<ExecutableRunner>(async (executable, args, options) => {
    if (executable === 'git') {
      if (args[0] === 'symbolic-ref') {
        if (overrides.branch === '') throw failure('fatal')
        return ok(`refs/heads/${overrides.branch ?? 'feature'}\n`)
      }
      if (args[0] === 'remote') {
        return ok(overrides.remotes ?? 'origin\thttps://github.com/acme/app.git (fetch)\norigin\thttps://github.com/acme/app.git (push)\n')
      }
      if (args[0] === 'for-each-ref') return ok(overrides.refs ?? 'HEAD\nmain\nfeature\n')
      throw new Error(`unexpected git ${args.join(' ')}`)
    }
    if (args[0] === '--version') return (overrides.auth ?? (async () => ok()))()
    if (args[0] === 'repo') {
      if (args.includes('nameWithOwner,url')) return ok((overrides.identity ?? (() => identityJson()))(options?.cwd))
      return ok(`${overrides.defaultBranch ?? 'main'}\n`)
    }
    if (args[0] === 'pr' && args[1] === 'list') return (overrides.pr ?? (async () => ok(`[${prJson}]`)))()
    if (args[0] === 'pr' && args[1] === 'create') return (overrides.create ?? (async () => ok('https://github.com/acme/app/pull/3\n')))(args)
    if (args[0] === 'pr' && args[1] === 'view') return (overrides.view ?? (async () => ok(prJson)))()
    if (args[0] === 'api') return (overrides.api ?? (async () => ok('octocat\n')))(args)
    throw new Error(`unexpected ${args.join(' ')}`)
  })

const prListCalls = (run: ReturnType<typeof runner>) =>
  run.mock.calls.filter((call) => call[1][0] === 'pr' && call[1][1] === 'list')

describe('GitHubCodeHost.lookupPullRequest', () => {
  it('asks for open ones as well when a full page holds only closed ones', async () => {
    const item = (number: number, state: string) =>
      JSON.stringify({ number, title: `PR ${number}`, url: `https://github.com/a/b/pull/${number}`, state, isDraft: false, statusCheckRollup: [] })
    const full = Array.from({ length: 10 }, (_, index) => item(30 - index, 'CLOSED'))
    const run = vi.fn<ExecutableRunner>(async (executable, args) => {
      if (executable === 'git') return ok('refs/heads/feature\n')
      if (args[0] === 'repo') return ok(identityJson())
      if (args[0] === 'pr') return ok(args.includes('open') ? `[${item(4, 'OPEN')}]` : `[${full.join(',')}]`)
      return ok()
    })
    expect(await new GitHubCodeHost(run).lookupPullRequest('/repo')).toMatchObject({ state: 'found', pullRequest: { number: 4, state: 'open' } })
    expect(run.mock.calls.filter((call) => call[1][0] === 'pr').map((call) => call[1][5])).toEqual(['all', 'open'])
  })

  it('skips a fork pull request whose branch has the same name', () => {
    const fork = JSON.stringify({ number: 12, title: 'Fork', url: 'https://github.com/x/b/pull/12', state: 'OPEN', isDraft: false, statusCheckRollup: [], isCrossRepository: true })
    const own = JSON.stringify({ number: 10, title: 'Own', url: 'https://github.com/a/b/pull/10', state: 'OPEN', isDraft: false, statusCheckRollup: [], isCrossRepository: false })
    expect(parseOwnPullRequests(`[${fork},${own}]`)).toMatchObject([{ number: 10 }])
    expect(parseOwnPullRequests(`[${fork}]`)).toEqual([])
  })

  it('never passes a branch that could read as a flag', async () => {
    const run = runner()
    expect(await new GitHubCodeHost(run).lookupPullRequest('/repo', '--web')).toMatchObject({ state: 'unavailable', reason: 'error' })
    expect(run.mock.calls.some((call) => call[1][0] === 'pr')).toBe(false)
  })

  it('maps unavailable reasons', async () => {
    const missing = await new GitHubCodeHost(runner({ auth: async () => { throw enoent() } })).lookupPullRequest('/repo')
    expect(missing).toMatchObject({ state: 'unavailable', reason: 'gh-missing' })
    const signedOut = await new GitHubCodeHost(runner({ pr: async () => { throw failure('You are not logged into any GitHub hosts. To log in, run: gh auth login') } })).lookupPullRequest('/repo')
    expect(signedOut).toMatchObject({ state: 'unavailable', reason: 'unauthenticated' })
    const noBranch = await new GitHubCodeHost(runner({ branch: '' })).lookupPullRequest('/repo')
    expect(noBranch).toMatchObject({ state: 'unavailable', reason: 'no-branch' })
    const notGithub = await new GitHubCodeHost(runner({ pr: async () => { throw failure('none of the git remotes configured for this repository point to a known GitHub host') } })).lookupPullRequest('/repo')
    expect(notGithub).toMatchObject({ state: 'unavailable', reason: 'not-github' })
    const other = await new GitHubCodeHost(runner({ pr: async () => { throw failure('HTTP 502: Bad Gateway') } })).lookupPullRequest('/repo')
    expect(other).toMatchObject({ state: 'unavailable', reason: 'error', message: 'HTTP 502: Bad Gateway' })
    // A folder whose repository cannot be identified fails the same way.
    const unidentified = await new GitHubCodeHost(runner({ identity: () => { throw failure('none of the git remotes configured for this repository point to a known GitHub host') } })).lookupPullRequest('/repo')
    expect(unidentified).toMatchObject({ state: 'unavailable', reason: 'not-github' })
  })
})

describe('GitHubCodeHost shared read cache', () => {
  it('says when the host was asked, also of an answer served again, and tells each answer once', async () => {
    let now = 1_000
    const host = new GitHubCodeHost(runner({ pr: async () => { now += 500; return ok(`[${prJson}]`) } }), () => now)
    const heard: Array<number | undefined> = []
    host.onPullRequests((standings) => { heard.push(...standings.map(({ askedAt }) => askedAt)) })
    expect(await host.lookupPullRequest('/repo')).toMatchObject({ state: 'found', pullRequest: { askedAt: 1_000 } })
    now += 5_000
    expect(await host.lookupPullRequest('/repo')).toMatchObject({ state: 'found', pullRequest: { askedAt: 1_000 } })
    expect(heard).toEqual([1_000])
  })

  it('serves a kept answer with where the pull request stands by now', async () => {
    let now = 1_000
    const node = { number: 3, title: 'Renamed', url: 'https://github.com/a/b/pull/3', state: 'MERGED', isDraft: false, repository: { nameWithOwner: 'a/b' }, statusCheckRollup: null }
    const run = runner({ api: async () => ok(JSON.stringify({ data: { viewer: { login: 'me' }, l0: node } })) })
    const host = new GitHubCodeHost(run, () => now)
    expect(await host.lookupPullRequest('/repo')).toMatchObject({ pullRequest: { state: 'open', isDraft: true, title: 'T' } })
    now = 2_000
    await host.followPullRequests('github.com', [], ['https://github.com/a/b/pull/3'])
    now = 3_000
    let told = 0
    host.onPullRequests(() => { told++ })
    expect(await host.lookupPullRequest('/repo')).toMatchObject({ pullRequest: { state: 'merged', isDraft: false, title: 'Renamed', headRefName: 'feature', askedAt: 2_000 } })
    expect([prListCalls(run).length, told]).toEqual([1, 0])
  })

  it('never says where a pull request stood before what it said already, however late an answer comes', async () => {
    let now = 1_000
    const pull = (state: 'FAILURE' | 'SUCCESS') => ({ number: 3, title: 'T', url: 'https://github.com/a/b/pull/3', state: 'OPEN', isDraft: false, statusCheckRollup: [{ name: 'test', status: 'COMPLETED', conclusion: state }] })
    let answer!: () => void
    const late = new Promise<void>((resolve) => { answer = resolve })
    const failing = { ...pull('FAILURE'), repository: { nameWithOwner: 'a/b' }, statusCheckRollup: { contexts: { checkRunCountsByState: [{ state: 'FAILURE', count: 1 }] } } }
    const host = new GitHubCodeHost(runner({
      pr: async () => { await late; return ok(JSON.stringify([pull('SUCCESS')])) },
      api: async () => ok(JSON.stringify({ data: { viewer: { login: 'me' }, l0: failing } }))
    }), () => now)
    const heard: Array<[number | undefined, number]> = []
    host.onPullRequests((standings) => { heard.push(...standings.map(({ askedAt, checkCounts }): [number | undefined, number] => [askedAt, checkCounts.failed])) })
    await host.followPullRequests('github.com', [], ['https://github.com/a/b/pull/3'])
    now = 2_000
    const passing = host.lookupPullRequest('/repo')
    await new Promise((resolve) => setTimeout(resolve, 0))
    now = 3_000
    await host.followPullRequests('github.com', [], ['https://github.com/a/b/pull/3'])
    answer()
    expect(await passing).toMatchObject({ state: 'found', pullRequest: { checks: 'failing', checkCounts: { failed: 1, total: 1 }, askedAt: 3_000 } })
    expect(heard).toEqual([[1_000, 1], [3_000, 1], [3_000, 1]])
  })

  it('does not share entries between two hosts with the same owner and repository', async () => {
    const run = runner({
      identity: (cwd) => (cwd === '/enterprise' ? identityJson('https://ghe.example.com/acme/app') : identityJson())
    })
    const host = new GitHubCodeHost(run)
    await host.lookupPullRequest('/public')
    await host.lookupPullRequest('/enterprise')
    expect(prListCalls(run)).toHaveLength(2)
  })
})

describe('GitHubCodeHost.repositoryIdentity', () => {
  it('reads host and repository from an https URL and from an Enterprise Server URL', async () => {
    const host = new GitHubCodeHost(runner({
      identity: (cwd) => (cwd === '/enterprise' ? identityJson('https://ghe.example.com/acme/app', 'acme/app') : identityJson('https://github.com/Acme/App', 'Acme/App'))
    }))
    expect(await host.repositoryIdentity('/public')).toEqual({ host: 'github.com', nameWithOwner: 'Acme/App' })
    expect(await host.repositoryIdentity('/enterprise')).toEqual({ host: 'ghe.example.com', nameWithOwner: 'acme/app' })
  })
})

describe('remote URLs', () => {
  it.each([
    ['https://github.com/acme/app.git', 'github.com', 'acme/app'],
    ['https://github.com/acme/app', 'github.com', 'acme/app'],
    ['git@github.com:acme/app.git', 'github.com', 'acme/app'],
    ['ssh://git@github.com/acme/app.git', 'github.com', 'acme/app'],
    ['ssh://git@ghe.example.com:2222/acme/app.git', 'ghe.example.com', 'acme/app'],
    ['https://ghe.example.com/acme/app/', 'ghe.example.com', 'acme/app']
  ])('reads %s', (url, host, nameWithOwner) => {
    expect(parseRemoteUrl(url)).toEqual({ host, nameWithOwner })
  })

  it('picks the remote that points at the repository, whatever the scheme or case', () => {
    const remotes = parseRemotes([
      'origin\tgit@github.com:me/app.git (fetch)',
      'origin\tgit@github.com:me/app.git (push)',
      'upstream\thttps://github.com/Acme/App.git (fetch)',
      'upstream\thttps://github.com/Acme/App.git (push)'
    ].join('\n'))
    expect(remotes).toEqual([
      { name: 'origin', url: 'git@github.com:me/app.git' },
      { name: 'upstream', url: 'https://github.com/Acme/App.git' }
    ])
    expect(remoteForIdentity(remotes, { host: 'github.com', nameWithOwner: 'acme/app' })).toBe('upstream')
    expect(remoteForIdentity(remotes, { host: 'ghe.example.com', nameWithOwner: 'acme/app' })).toBeNull()
  })
})

describe('GitHubCodeHost.createPullRequest', () => {
  const input = { title: ' Add a thing ', body: 'Why\n\n- one', base: 'main', draft: false, head: 'feature' }
  const bodyFileOf = (args: readonly string[]) => (args.find((arg) => arg.startsWith('--body-file=')) ?? '').slice('--body-file='.length)

  it('binds every value to its flag, so a value that looks like a flag stays a value', async () => {
    const run = runner()
    await new GitHubCodeHost(run).createPullRequest('/repo', { ...input, title: '--web' })
    const args = run.mock.calls.find((call) => call[1][1] === 'create')?.[1] ?? []
    expect(args[2]).toBe('--title=--web')
    // Every argument after `pr create` is one self-contained `--flag=value`.
    expect(args.slice(2).every((arg) => /^--[a-z-]+=/.test(arg))).toBe(true)
  })

  it('still returns the pull request when it cannot be read back', async () => {
    const run = runner({ view: async () => { throw failure('HTTP 502') } })
    expect(await new GitHubCodeHost(run).createPullRequest('/repo', { ...input, head: 'feature', draft: true })).toMatchObject({
      number: 3, title: 'Add a thing', url: 'https://github.com/acme/app/pull/3', state: 'open', isDraft: true,
      headRefName: 'feature', baseRefName: 'main', checks: 'none'
    })
  })

  it('validates before running anything', async () => {
    const run = runner()
    const host = new GitHubCodeHost(run)
    await expect(host.createPullRequest('/repo', { ...input, title: '   ' })).rejects.toThrow('1–256')
    await expect(host.createPullRequest('/repo', { ...input, title: 'x'.repeat(257) })).rejects.toThrow('1–256')
    await expect(host.createPullRequest('/repo', { ...input, base: '--web' })).rejects.toThrow('Unsupported branch name')
    await expect(host.createPullRequest('/repo', { ...input, head: '-x' })).rejects.toThrow('Unsupported branch name')
    await expect(host.createPullRequest('/repo', { ...input, head: '' })).rejects.toThrow('Name the branch')
    await expect(host.createPullRequest('/repo', { ...input, head: '  ' })).rejects.toThrow('Name the branch')
    await expect(host.createPullRequest('/repo', { ...input, base: ' ' })).rejects.toThrow('base branch')
    expect(run).not.toHaveBeenCalled()
    await host.createPullRequest('/repo', { ...input, title: 'x'.repeat(256) })
  })
})

describe('GitHubCodeHost.viewerLogin', () => {
  it('asks the repository\'s own host', async () => {
    const run = runner({ identity: () => identityJson('https://ghe.example.com/acme/app') })
    expect(await new GitHubCodeHost(run).viewerLogin('/repo')).toBe('octocat')
    expect(run).toHaveBeenCalledWith('gh', ['api', '--hostname', 'ghe.example.com', 'user', '--jq', '.login'], { cwd: '/repo' })
  })
})

describe('GitHub CLI discovery', () => {
  it('finds a new installation when the previously found executable disappears', async () => {
    const withCli = createGitHubCli('darwin')
    let installed = '/opt/homebrew/bin/gh'
    const run = async (executable: string): Promise<string> => {
      if (executable === installed) return executable
      throw Object.assign(new Error('executable missing'), { code: 'ENOENT' })
    }

    await expect(withCli(run)).resolves.toBe('/opt/homebrew/bin/gh')
    installed = '/usr/local/bin/gh'
    await expect(withCli(run)).resolves.toBe('/usr/local/bin/gh')
  })

  it('does not retry when gh runs but fails', async () => {
    const base = vi.fn<ExecutableRunner>(async () => { throw failure('not logged in') })
    await expect(createGitHubCli('darwin')((gh) => base(gh, []))).rejects.toThrow('exit 1')
    expect(base).toHaveBeenCalledTimes(1)
  })
})

describe('parsePullRequestReference', () => {
  it.each([
    '',
    '   ',
    '0',
    '#0',
    '-1',
    '1.5',
    '007x',
    '1234567890123456',
    'feature-branch',
    'gh pr checkout feature-branch',
    'gh pr checkout 12 --force',
    'gh pr view 12',
    'https://github.com/acme/app/issues/12',
    'https://github.com/acme/app/pull/0',
    'https://github.com/acme/app/pull/abc',
    'https://github.com/acme/app/pull/-4',
    'https://github.com/acme/pull/12',
    'https://github.com/acme/app/pulls/12',
    'https://github.com//app/pull/12',
    'https://user:secret@github.com/acme/app/pull/12',
    'ftp://github.com/acme/app/pull/12',
    'javascript:alert(1)//acme/app/pull/12',
    'github.com/acme/app/pull/12',
    `https://github.com/acme/app/pull/${'1'.repeat(3000)}`
  ])('refuses %j', (text) => {
    expect(parsePullRequestReference(text)).toBeNull()
  })
})

describe('pullRequestReferenceMismatch', () => {
  const identity = { host: 'github.com', nameWithOwner: 'acme/app' }

  it('refuses another repository and another host, naming both', () => {
    expect(pullRequestReferenceMismatch({ number: 4, host: 'github.com', nameWithOwner: 'other/app' }, identity))
      .toBe("That pull request belongs to github.com/other/app, not this project's repository (github.com/acme/app).")
    expect(pullRequestReferenceMismatch({ number: 4, host: 'ghe.example.com', nameWithOwner: 'acme/app' }, identity)).toMatch(/ghe\.example\.com\/acme\/app/)
    // A look-alike host is another host.
    expect(pullRequestReferenceMismatch({ number: 4, host: 'github.com.evil.example', nameWithOwner: 'acme/app' }, identity)).not.toBeNull()
    expect(pullRequestReferenceMismatch({ number: 4, host: 'github.com:8443', nameWithOwner: 'acme/app' }, identity)).not.toBeNull()
  })
})

describe('GitHubCodeHost.listPullRequests', () => {
  const rows = JSON.stringify([
    { number: 3, title: 'Old', url: 'https://github.com/acme/app/pull/3', state: 'OPEN', isDraft: false, author: { login: 'ann' }, headRefName: 'old', isCrossRepository: false, updatedAt: '2026-10-01T10:00:00Z' },
    { number: 9, title: 'New', url: 'https://github.com/acme/app/pull/9', state: 'OPEN', isDraft: true, author: { login: 'bob' }, headRefName: 'new', headRepositoryOwner: { login: 'bob' }, isCrossRepository: true, updatedAt: '2026-10-20T10:00:00Z' },
    { number: 5, title: 'Merged', url: 'https://github.com/acme/app/pull/5', state: 'MERGED', isDraft: false, author: { login: 'cy' }, headRefName: 'm', isCrossRepository: false, updatedAt: '2026-10-25T10:00:00Z' },
    { number: 'x', title: 'Broken' }
  ])

  const listRunner = (list: () => Promise<{ stdout: string; stderr: string }> = async () => ok(rows)) =>
    vi.fn<ExecutableRunner>(async (executable, args) => {
      if (executable === 'git') throw new Error(`unexpected git ${args.join(' ')}`)
      if (args[0] === '--version') return ok()
      if (args[0] === 'repo') return ok(identityJson())
      if (args[0] === 'pr' && args[1] === 'list') return list()
      throw new Error(`unexpected ${args.join(' ')}`)
    })

  it('names why the list could not be read', async () => {
    await expect(new GitHubCodeHost(listRunner(async () => { throw failure('To get started with GitHub CLI, please run:  gh auth login') })).listPullRequests('/repo'))
      .rejects.toMatchObject({ kind: 'unauthenticated' })
    await expect(new GitHubCodeHost(listRunner(async () => ok('nope'))).listPullRequests('/repo')).rejects.toMatchObject({ kind: 'error' })
    await expect(new GitHubCodeHost(vi.fn<ExecutableRunner>(async () => { throw enoent() })).listPullRequests('/repo')).rejects.toMatchObject({ kind: 'gh-missing' })
  })
})

describe('GitHubCodeHost.remoteForRepository with a repository', () => {
  const base = { host: 'github.com', nameWithOwner: 'acme/app' }
  const remotesRunner = (remotes: string) =>
    vi.fn<ExecutableRunner>(async (executable, args) => {
      if (executable === 'git' && args[0] === 'remote') return ok(remotes)
      if (args[0] === 'repo') return ok(identityJson('https://github.com/me/app', 'me/app'))
      throw new Error(`unexpected ${executable} ${args.join(' ')}`)
    })

  it('picks the remote whose URL is that repository, not the fork the folder resolves to', async () => {
    const remotes = ['origin\tgit@github.com:me/app.git (fetch)', 'upstream\thttps://github.com/acme/app.git (fetch)'].join('\n')
    expect(await new GitHubCodeHost(remotesRunner(remotes)).remoteForRepository('/repo', base)).toBe('upstream')
  })

  it('never falls back to origin or the only remote', async () => {
    expect(await new GitHubCodeHost(remotesRunner('origin\tgit@github.com:me/app.git (fetch)')).remoteForRepository('/repo', base)).toBeNull()
    expect(await new GitHubCodeHost(remotesRunner('origin\thttps://ghe.example.com/acme/app.git (fetch)')).remoteForRepository('/repo', base)).toBeNull()
    expect(await new GitHubCodeHost(remotesRunner('origin\t/srv/git/app.git (fetch)')).remoteForRepository('/repo', base)).toBeNull()
    expect(await new GitHubCodeHost(remotesRunner('')).remoteForRepository('/repo', base)).toBeNull()
  })
})

describe('GitHubCodeHost.fetchPullRequestHead', () => {
  const SHA = 'a'.repeat(40)
  const pullRequest = { host: 'github.com', nameWithOwner: 'acme/app', number: 7 }
  const fetchRunner = (overrides: { remotes?: string; fetch?: () => Promise<{ stdout: string; stderr: string }>; revParse?: string } = {}) =>
    vi.fn<ExecutableRunner>(async (executable, args) => {
      if (executable !== 'git') throw new Error(`unexpected ${executable}`)
      if (args[0] === 'remote') return ok(overrides.remotes ?? 'origin\tgit@github.com:me/app.git (fetch)\nupstream\thttps://github.com/acme/app.git (fetch)\n')
      if (args.includes('fetch')) return (overrides.fetch ?? (async () => ok()))()
      if (args[0] === 'rev-parse') return ok(overrides.revParse ?? `${SHA}\n`)
      throw new Error(`unexpected git ${args.join(' ')}`)
    })

  it('fetches refs/pull/<n>/head from the remote that is the base repository into a ref of its own', async () => {
    const run = fetchRunner()
    expect(await new GitHubCodeHost(run).fetchPullRequestHead('/repo', pullRequest)).toBe(SHA)
    const fetch = run.mock.calls.find((call) => call[1].includes('fetch'))!
    expect(fetch[1]).toEqual(['-c', 'transfer.fsckObjects=true', 'fetch', '--no-tags', '--no-prune', '--no-prune-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=', '--', 'upstream', '+refs/pull/7/head:refs/mousse/pull/7/head'])
    expect(fetch[2]).toEqual({ cwd: '/repo', env: { GIT_TERMINAL_PROMPT: '0' }, timeoutMs: 5 * 60_000 })
    expect(run).toHaveBeenCalledWith('git', ['rev-parse', '--verify', '--quiet', 'refs/mousse/pull/7/head^{commit}'], { cwd: '/repo' })
    // No remote is added and no branch is created.
    expect(run.mock.calls.some((call) => call[1][0] === 'remote' && call[1][1] === 'add')).toBe(false)
  })

  it("refuses when no remote is the pull request's repository, without fetching", async () => {
    const run = fetchRunner({ remotes: 'origin\tgit@github.com:me/app.git (fetch)\n' })
    await expect(new GitHubCodeHost(run).fetchPullRequestHead('/repo', pullRequest))
      .rejects.toThrow("No remote of this checkout points at github.com/acme/app, the pull request's repository. (A remote that reaches it through an SSH host alias is not recognised")
    expect(run.mock.calls.some((call) => call[1].includes('fetch'))).toBe(false)
  })

  it('refuses an unusable number, a remote name that reads as an option, and a ref that is not a commit', async () => {
    const run = fetchRunner()
    await expect(new GitHubCodeHost(run).fetchPullRequestHead('/repo', { ...pullRequest, number: 0 })).rejects.toThrow(/Unsupported pull request number/)
    await expect(new GitHubCodeHost(run).fetchPullRequestHead('/repo', { ...pullRequest, number: 1.5 })).rejects.toThrow(/Unsupported pull request number/)
    const dashed = fetchRunner({ remotes: '--upload-pack=x\thttps://github.com/acme/app.git (fetch)\n' })
    await expect(new GitHubCodeHost(dashed).fetchPullRequestHead('/repo', pullRequest)).rejects.toThrow(/cannot be used/)
    expect(dashed.mock.calls.some((call) => call[1].includes('fetch'))).toBe(false)
    await expect(new GitHubCodeHost(fetchRunner({ revParse: '' })).fetchPullRequestHead('/repo', pullRequest)).rejects.toThrow(/did not produce a commit/)
  })
})

describe('GitHubCodeHost fetch failures and the fetched ref', () => {
  const SHA = 'c'.repeat(40)
  const pullRequest = { host: 'github.com', nameWithOwner: 'acme/app', number: 7 }
  const remotes = 'upstream\thttps://github.com/acme/app.git (fetch)\n'

  const failing = (error: unknown) =>
    vi.fn<ExecutableRunner>(async (executable, args) => {
      if (executable === 'git' && args[0] === 'remote') return ok(remotes)
      if (args.includes('fetch')) throw error
      throw new Error(`unexpected git ${args.join(' ')}`)
    })

  it('releases the fetched ref only while it still holds the commit, and never throws', async () => {
    const run = vi.fn<ExecutableRunner>(async () => ok())
    await new GitHubCodeHost(run).releasePullRequestHead('/repo', pullRequest, SHA)
    expect(run).toHaveBeenCalledWith('git', ['update-ref', '--no-deref', '-d', 'refs/mousse/pull/7/head', SHA], { cwd: '/repo' })
    run.mockClear()
    await new GitHubCodeHost(vi.fn<ExecutableRunner>(async () => { throw failure('cannot lock ref') })).releasePullRequestHead('/repo', pullRequest, SHA)
    await new GitHubCodeHost(run).releasePullRequestHead('/repo', pullRequest, 'not a sha')
    await new GitHubCodeHost(run).releasePullRequestHead('/repo', { ...pullRequest, number: 0 }, SHA)
    expect(run).not.toHaveBeenCalled()
  })
})

describe('remoteForRepository with push URLs', () => {
  const base = { host: 'github.com', nameWithOwner: 'acme/app' }
  const listing = (...lines: string[]) => lines.join('\n')
  const runnerFor = (output: string) =>
    vi.fn<ExecutableRunner>(async (executable, args) => {
      if (executable === 'git' && args[0] === 'remote') return ok(output)
      throw new Error('unexpected')
    })
  const ask = (output: string) => new GitHubCodeHost(runnerFor(output)).remoteForRepository('/repo', base, { push: true })

  it('reads the push URLs of every remote, pushurl and rewrites included', () => {
    expect(parsePushUrls(listing('a\thttps://x/y/z (fetch)', 'a\thttps://p/q/r (push)', 'a\thttps://p2/q/r (push)', 'b\tgit@h:o/r (fetch)', 'b\tgit@h:o/r (push)')))
      .toEqual(new Map([['a', ['https://p/q/r', 'https://p2/q/r']], ['b', ['git@h:o/r']]]))
  })

  it('accepts a remote that fetches from and pushes to the repository', async () => {
    expect(await ask(listing('upstream\thttps://github.com/acme/app.git (fetch)', 'upstream\tgit@github.com:acme/app.git (push)'))).toBe('upstream')
  })

  it('refuses a remote that fetches from the repository but pushes elsewhere, with one push URL or several', async () => {
    expect(await ask(listing('upstream\thttps://github.com/acme/app.git (fetch)', 'upstream\tDISABLED (push)'))).toBeNull()
    expect(await ask(listing('upstream\thttps://github.com/acme/app.git (fetch)', 'upstream\thttps://github.com/me/app.git (push)'))).toBeNull()
    expect(await ask(listing('upstream\thttps://github.com/acme/app.git (fetch)', 'upstream\thttps://github.com/acme/app.git (push)', 'upstream\thttps://github.com/me/app.git (push)'))).toBeNull()
    expect(await ask(listing('upstream\thttps://github.com/acme/app.git (fetch)'))).toBeNull()
  })

  it('falls to the next remote that does match on both sides, and ignores push URLs for a fetch-only question', async () => {
    const output = listing(
      'origin\thttps://github.com/acme/app.git (fetch)', 'origin\tDISABLED (push)',
      'mirror\thttps://github.com/acme/app.git (fetch)', 'mirror\thttps://github.com/acme/app.git (push)'
    )
    expect(await ask(output)).toBe('mirror')
    expect(await new GitHubCodeHost(runnerFor(output)).remoteForRepository('/repo', base)).toBe('origin')
  })
})

describe('line comment reads for a watch', () => {
  const T0 = Date.parse('2026-10-12T00:00:00Z')
  const pr = { host: 'github.com', nameWithOwner: 'acme/app', number: 7 }
  const comment = (id: number, createdSeconds: number, updatedSeconds = createdSeconds) => ({
    id,
    createdAt: stamp(T0 + createdSeconds * 1000),
    updatedAt: stamp(T0 + updatedSeconds * 1000),
    user: 'maria',
    association: 'COLLABORATOR',
    body: `comment ${id}`
  })
  const many = (count: number) => Array.from({ length: count }, (_, index) => comment(index + 1, index + 1))

  it('asks for comments updated since the cursor, oldest update first, from the cursor page, projected, on the pull request host', async () => {
    const gh = new FakeGh()
    gh.host = 'ghe.example.com'
    gh.lines = many(3)
    const read = await new GitHubCodeHost(gh.runner).listLineCommentsSince('/repo', { ...pr, host: 'ghe.example.com' }, { since: '2026-10-12T00:00:01Z', page: 1 })
    expect(gh.linePages()).toEqual([
      ['api', '--hostname', 'ghe.example.com', 'repos/acme/app/pulls/7/comments?sort=updated&direction=asc&since=2026-10-12T00%3A00%3A01Z&per_page=100&page=1', '--jq', LINE_COMMENT_JQ]
    ])
    expect(read.comments.map((item) => item.id)).toEqual(['1', '2', '3'])
    expect(read).toMatchObject({ drained: true, nextPage: 1, newestUpdatedAt: stamp(T0 + 3000) })
  })

  it('stops after the page limit with the next page to read, and not drained', async () => {
    const gh = new FakeGh()
    gh.lines = many(650)
    const host = new GitHubCodeHost(gh.runner)
    const first = await host.listLineCommentsSince('/repo', pr, { since: '2026-10-11T23:59:59Z', page: 1 })
    expect(first.comments).toHaveLength(500)
    expect(first).toMatchObject({ drained: false, nextPage: 6 })
    expect(gh.linePages()).toHaveLength(5)
    const rest = await host.listLineCommentsSince('/repo', pr, { since: '2026-10-11T23:59:59Z', page: first.nextPage })
    expect(rest.comments).toHaveLength(150)
    expect(rest).toMatchObject({ drained: true })
    // A smaller bound reads fewer pages.
    gh.calls.length = 0
    expect((await host.listLineCommentsSince('/repo', pr, { since: '2026-10-11T23:59:59Z', page: 1 }, 2)).nextPage).toBe(3)
    expect(gh.linePages()).toHaveLength(2)
  })

  it('reads in creation order, newest first, and ends at the first comment older than the cutoff', async () => {
    const gh = new FakeGh()
    // 150 created after the cutoff, then 60 created before it and edited since (they sort after every newer one).
    gh.lines = [...many(150), ...Array.from({ length: 60 }, (_, index) => comment(1000 + index, -86_400 + index, 200 + index))]
    const host = new GitHubCodeHost(gh.runner)
    const read = await host.listLineCommentsCreatedSince('/repo', pr, stamp(T0 - 1000), 1)
    expect(gh.linePages()[0][3]).toBe('repos/acme/app/pulls/7/comments?sort=created&direction=desc&since=2026-10-11T23%3A59%3A59Z&per_page=100&page=1')
    expect(gh.linePages()[0].at(-1)).toBe(LINE_COMMENT_JQ)
    // Page 1 is full; page 2 holds the last 50 new ones and the 60 edited old ones, so the read ends there.
    expect(gh.linePages()).toHaveLength(2)
    expect(read.drained).toBe(true)
    expect(read.comments.filter((item) => Date.parse(item.createdAt) >= T0)).toHaveLength(150)
  })

  it('refuses a malformed timestamp or page and reports failures by kind', async () => {
    const gh = new FakeGh()
    const host = new GitHubCodeHost(gh.runner)
    await expect(host.listLineCommentsSince('/repo', pr, { since: 'yesterday', page: 1 })).rejects.toThrow('Unsupported timestamp')
    await expect(host.listLineCommentsSince('/repo', pr, { since: '2026-10-12T00:00:00Z', page: 0 })).rejects.toThrow('Unsupported page')
    await expect(host.listLineCommentsCreatedSince('/repo', pr, '2026-10-12T00:00:00Z&per_page=1', 1)).rejects.toThrow('Unsupported timestamp')
    gh.fail = (args) => (args[0] === 'api' ? ghFailure('API rate limit exceeded') : null)
    await expect(host.listLineCommentsSince('/repo', pr, { since: '2026-10-12T00:00:00Z', page: 1 })).rejects.toMatchObject({ kind: 'rate-limited' })
    gh.fail = (args) => (args[0] === 'api' ? ghFailure('HTTP 404: Not Found') : null)
    await expect(host.listLineCommentsSince('/repo', pr, { since: '2026-10-12T00:00:00Z', page: 1 })).rejects.toMatchObject({ kind: 'not-found' })
  })

  it('reads a pull request without its line comments as its own cache entry, and with them as before', async () => {
    const gh = new FakeGh()
    gh.lines = many(3)
    const host = new GitHubCodeHost(gh.runner)
    const plain = await host.getPullRequestDetail('/repo', 7, { lineComments: false })
    expect(plain.comments).toEqual([])
    expect(gh.linePages()).toHaveLength(0)
    expect(gh.prViews()).toBe(1)
    await host.getPullRequestDetail('/repo', 7, { lineComments: false })
    expect(gh.prViews()).toBe(1)
    const full = await host.getPullRequestDetail('/repo', 7)
    expect(full.comments).toHaveLength(3)
    expect(gh.prViews()).toBe(2)
    expect(gh.linePages()).toHaveLength(2)
  })
})

describe('merging and closing through gh', () => {
  const merged = JSON.stringify({ number: 7, title: 'T', url: 'https://github.com/acme/app/pull/7', state: 'MERGED', isDraft: false, statusCheckRollup: [] })
  const actionRunner = (change: (args: readonly string[]) => Promise<{ stdout: string; stderr: string }> = async () => ok()) =>
    vi.fn<ExecutableRunner>(async (_executable, args) => {
      if (args[0] === '--version') return ok()
      if (args[0] === 'repo' && args.includes('nameWithOwner,url')) return ok(identityJson())
      if (args[0] === 'repo') return ok(JSON.stringify({ viewerDefaultMergeMethod: 'MERGE', mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: false }))
      if (args[0] === 'pr' && (args[1] === 'merge' || args[1] === 'close')) return change(args)
      if (args[0] === 'pr' && args[1] === 'view') return ok(merged)
      if (args[0] === 'pr' && args[1] === 'list') return ok('[]')
      throw new Error(`unexpected ${args.join(' ')}`)
    })

  it('merges with the method asked for, keeps the branch, guards the head and reads the pull request back', async () => {
    const run = actionRunner()
    const result = await new GitHubCodeHost(run).mergePullRequest('/repo', 7, { method: 'squash', headSha: 'abc1234' })
    expect(result).toMatchObject({ number: 7, state: 'merged' })
    expect(run).toHaveBeenCalledWith('gh', ['pr', 'merge', '7', '--squash', '--match-head-commit=abc1234'], { cwd: '/repo' })
    expect(run.mock.calls.some((call) => call[1].includes('--delete-branch'))).toBe(false)
    expect(run).toHaveBeenCalledWith('gh', ['pr', 'view', '7', '--json', FIELDS], { cwd: '/repo' })
  })

  it('closes without deleting the branch', async () => {
    const run = actionRunner()
    await new GitHubCodeHost(run).closePullRequest('/repo', 7)
    expect(run).toHaveBeenCalledWith('gh', ['pr', 'close', '7'], { cwd: '/repo' })
  })

  it('throws the host\'s own reason without gh\'s cross mark, and never passes a bad number or commit', async () => {
    const run = actionRunner(async () => { throw failure('X Pull request acme/app#7 is not mergeable: the base branch policy prohibits the merge.\nTo have the pull request merged after all the requirements have been met, add the `--auto` flag.') })
    const host = new GitHubCodeHost(run)
    await expect(host.mergePullRequest('/repo', 7, { method: 'merge' })).rejects.toThrow(/^Pull request acme\/app#7 is not mergeable: the base branch policy prohibits the merge\.$/)
    await expect(host.closePullRequest('/repo', 0)).rejects.toThrow('Unsupported pull request number.')
    await expect(host.mergePullRequest('/repo', 7, { method: 'merge', headSha: '--admin' })).rejects.toThrow('Unsupported commit.')
    await expect(new GitHubCodeHost(vi.fn<ExecutableRunner>(async (_e, args) => {
      if (args[0] === 'repo') return ok(identityJson())
      throw enoent()
    })).closePullRequest('/repo', 7)).rejects.toThrow('GitHub CLI (gh) was not found')
  })
})
