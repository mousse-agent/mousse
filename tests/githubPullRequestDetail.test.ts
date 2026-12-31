import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { ExecutableRunner } from '../src/mms/git/ghRunner'
import { assertGitAllowed, GitPolicyError } from '../src/mms/git/gitPolicy'
import { CONVERSATION_COMMENT_EDITS_JQ, GitHubCodeHost, LINE_COMMENT_JQ, parseCheckRuns, parseConversationCommentEditsPage, parsePullRequestDetail, PULL_REQUEST_FACTS_JQ, PULL_REQUEST_VIEW_JQ, PullRequestReadError } from '../src/mms/git/GitHubCodeHost'
import { readPageActivity } from '../src/mms/git/githubRemarks'
import type { PullRequestIdentity } from '../src/shared/pullRequests'
import { isTrustedAssociation } from '../src/shared/pullRequestSeed'

const fixture = (name: string) => readFileSync(new URL(`./fixtures/github/${name}.json`, import.meta.url), 'utf8')
const failure = (stderr: string) => Object.assign(new Error('exit 1'), { stderr })
const ok = (stdout = '') => ({ stdout, stderr: '' })
const identity: PullRequestIdentity = { host: 'github.com', nameWithOwner: 'acme/app', number: 7 }
const identityJson = (url = 'https://github.com/acme/app') => JSON.stringify({ nameWithOwner: 'acme/app', url })

/** What `LINE_COMMENT_JQ` leaves of one REST line comment, written the way the host's projection writes it. */
function projected(id: number, createdAt: string, patch: Record<string, unknown> = {}) {
  return {
    id,
    path: 'src/a.ts',
    line: 14,
    start_line: null,
    side: 'RIGHT',
    created_at: createdAt,
    updated_at: createdAt,
    in_reply_to_id: null,
    html_url: `https://github.com/acme/app/pull/7#discussion_r${id}`,
    author_association: 'MEMBER',
    user: { login: 'grace' },
    body: `comment ${id}`,
    body_truncated: false,
    ...patch
  }
}

/** `count` comments, ids `first…first+count-1`, created one minute apart, listed newest first as the host's pages are. */
function newestFirst(first: number, count: number) {
  const items = Array.from({ length: count }, (_, index) => projected(first + index, new Date(Date.UTC(2026, 9, 26, 0, 0, 0) + (first + index) * 60_000).toISOString().replace('.000Z', 'Z')))
  return items.reverse()
}

/** What `PULL_REQUEST_FACTS_JQ` leaves of the REST pull request. */
const facts = (association: string, patch: Record<string, unknown> = {}) => JSON.stringify({ association, commits: 1, reviewers: [], teams: [], ...patch })

interface Setup {
  view?: string | (() => Promise<{ stdout: string; stderr: string }>)
  /** The line comment page requested (1-based). */
  page?: (page: number, args: readonly string[]) => Promise<{ stdout: string; stderr: string }>
  identity?: (cwd: string | undefined) => string
  viewer?: () => Promise<{ stdout: string; stderr: string }>
  /** The REST read of the pull request, projected to its author's association. */
  association?: () => Promise<{ stdout: string; stderr: string }>
  /** The REST issue-comments page requested for edited conversation comment timestamps (1-based). */
  conversationEdits?: (page: number, args: readonly string[]) => Promise<{ stdout: string; stderr: string }>
  /** What `gh api rate_limit` prints with the projection that keeps only the reset. */
  rateLimit?: () => Promise<{ stdout: string; stderr: string }>
  imagePage?: (endpoint: string, args: readonly string[]) => Promise<{ stdout: string; stderr: string }>
}

const isImageRead = (args: readonly string[]) => args.includes('Accept: application/vnd.github.full+json')
const isAssociationRead = (args: readonly string[]) => args[0] === 'api' && args.some((arg) => /^repos\/[^?]+\/pulls\/\d+$/.test(arg))
const isIssueCommentsRead = (args: readonly string[]) => args[0] === 'api' && args.some((arg) => /^repos\/[^?]+\/issues\/\d+\/comments/.test(arg))

const commentPage = (args: readonly string[]) => Number(/[?&]page=(\d+)/.exec(args.find((arg) => arg.startsWith('repos/')) ?? '')?.[1])

const runner = (setup: Setup = {}) =>
  vi.fn<ExecutableRunner>(async (executable, args, options) => {
    if (executable !== 'gh') throw new Error(`unexpected ${executable} ${args.join(' ')}`)
    assertGitAllowed({ executable: 'gh', args, cwd: options?.cwd ?? '/repo', userRequested: options?.userRequested })
    if (args[0] === '--version') return ok()
    if (args[0] === 'repo') return ok((setup.identity ?? (() => identityJson()))(options?.cwd))
    if (args[0] === 'pr' && args[1] === 'view') {
      const view = setup.view ?? fixture('pr-view')
      return typeof view === 'string' ? ok(view) : view()
    }
    if (args[0] === 'api' && args.includes('user')) return (setup.viewer ?? (async () => ok('octocat\n')))()
    if (args.includes('rate_limit')) return (setup.rateLimit ?? (async () => ok()))()
    if (isImageRead(args)) {
      if (!setup.imagePage) throw failure('HTTP 415: Unsupported Media Type')
      return setup.imagePage(args[3] ?? '', args)
    }
    if (isAssociationRead(args)) return (setup.association ?? (async () => ok(facts('MEMBER'))))()
    if (isIssueCommentsRead(args)) return (setup.conversationEdits ?? (async () => ok('[]')))(commentPage(args), args)
    if (args[0] === 'api') return (setup.page ?? (async () => ok('[]')))(commentPage(args), args)
    throw new Error(`unexpected ${args.join(' ')}`)
  })

const callsTo = (run: ReturnType<typeof runner>, kind: 'view' | 'comments') =>
  run.mock.calls.filter((call) => (kind === 'view' ? call[1][0] === 'pr' && call[1][1] === 'view' : call[1].includes(LINE_COMMENT_JQ)))

describe('parseCheckRuns', () => {
  it('gives each check its own state and link', () => {
    expect(parseCheckRuns(JSON.parse(fixture('pr-view')).statusCheckRollup, identity)).toEqual([
      { name: 'build', state: 'passing', url: 'https://github.com/acme/app/actions/runs/1/job/1', workflowName: 'CI', run: '1', job: '1' },
      { name: 'test', state: 'failing', url: 'https://github.com/acme/app/actions/runs/1/job/2', workflowName: 'CI', run: '1', job: '2' },
      { name: 'lint', state: 'pending', url: 'https://github.com/acme/app/actions/runs/1/job/3', workflowName: 'CI', run: '1', job: '3' },
      { name: 'docs', state: 'skipped', url: 'https://github.com/acme/app/actions/runs/2/job/4', workflowName: 'Docs', run: '2', job: '4' },
      { name: 'ci/deploy-preview', state: 'passing', url: 'https://preview.example.com/7' }
    ])
  })

  it('reads a status context\'s state, a neutral run as skipped, and a run held for approval as waiting', () => {
    expect(parseCheckRuns([
      { __typename: 'StatusContext', context: 'ci/a', state: 'FAILURE', targetUrl: 'https://ci.example.com/a' },
      { __typename: 'StatusContext', context: 'ci/b', state: 'PENDING' },
      { __typename: 'StatusContext', context: 'ci/c', state: 'ERROR' },
      { __typename: 'CheckRun', name: 'n', status: 'COMPLETED', conclusion: 'NEUTRAL' },
      { __typename: 'CheckRun', name: 'w', status: 'COMPLETED', conclusion: 'ACTION_REQUIRED' },
      { __typename: 'CheckRun', name: 'q', status: 'QUEUED', conclusion: '' },
      { __typename: 'CheckRun', name: 'x', status: 'COMPLETED', conclusion: 'TIMED_OUT' }
    ], identity).map((check) => [check.name, check.state, check.url])).toEqual([
      ['ci/a', 'failing', 'https://ci.example.com/a'],
      ['ci/b', 'pending', null],
      ['ci/c', 'failing', null],
      ['n', 'skipped', null],
      ['w', 'waiting', null],
      ['q', 'pending', null],
      ['x', 'failing', null]
    ])
  })
})

describe('parsePullRequestDetail', () => {
  it('reads reviews, the decision, conversation and line comments, and what was edited', () => {
    const line = [
      projected(901, '2026-10-26T09:30:00Z', { updated_at: '2026-10-26T09:45:00Z', in_reply_to_id: 900, line: null, start_line: 10, side: 'LEFT' }),
      projected(900, '2026-10-26T09:15:00Z')
    ]
    const detail = parsePullRequestDetail(identity, fixture('pr-view'), [JSON.stringify(line)])!
    expect(detail).toMatchObject({
      number: 7,
      state: 'open',
      isDraft: false,
      author: 'ada',
      headRefName: 'feature/retry',
      baseRefName: 'main',
      headSha: '0123456789abcdef0123456789abcdef01234567',
      headRepository: 'acme/app',
      baseRepository: 'acme/app',
      isCrossRepository: false,
      reviewDecision: 'changes_requested',
      commentsTruncated: false,
      checks: 'failing',
      mergedAt: null,
      closedAt: null,
      identity
    })
    expect(detail.reviews.map((review) => [review.id, review.author, review.authorAssociation, review.state, review.edited])).toEqual([
      ['PRR_approved', 'grace', 'MEMBER', 'approved', true],
      ['PRR_changes', 'linus', 'COLLABORATOR', 'changes_requested', false],
      ['PRR_commented', 'outsider', 'NONE', 'commented', false]
    ])
    // A review with no link of its own points at the pull request.
    expect(detail.reviews[2].url).toBe('https://github.com/acme/app/pull/7')
    // Oldest first across both kinds; a missing author is "ghost".
    expect(detail.comments.map((comment) => [comment.id, comment.path, comment.author, comment.edited])).toEqual([
      ['IC_second', null, 'ghost', false],
      ['900', 'src/a.ts', 'grace', false],
      ['901', 'src/a.ts', 'grace', true],
      ['IC_first', null, 'ada', true]
    ])
    expect(detail.comments[2]).toMatchObject({ inReplyTo: '900', line: null, startLine: 10, side: 'LEFT', bodyTruncated: false, edited: true, editedAt: '2026-10-26T09:45:00Z' })
    expect(detail.comments[1].editedAt).toBeUndefined()
    expect(detail.comments[0]).toMatchObject({ line: null, startLine: null, side: null, inReplyTo: null })
    expect(detail.checkRuns).toHaveLength(5)
  })

  it('shows a run held for a maintainer\'s approval as waiting, for a pull request from a fork', () => {
    const detail = parsePullRequestDetail({ ...identity, number: 12 }, fixture('pr-view-fork-awaiting-approval'), [])!
    expect(detail).toMatchObject({ isCrossRepository: true, headRepository: 'forker/app', reviewDecision: 'review_required', checks: 'pending' })
    expect(detail.checkRuns.map((check) => check.state)).toEqual(['waiting', 'passing'])
    expect(detail.checkCounts).toMatchObject({ failed: 0, waiting: 1, pending: 1, passed: 1 })
  })

  it('has no head repository when the fork was deleted, and keeps the merge time', () => {
    const detail = parsePullRequestDetail({ ...identity, number: 5 }, fixture('pr-view-head-repo-deleted'), [])!
    expect(detail).toMatchObject({ state: 'merged', headRepository: null, isCrossRepository: true, reviewDecision: 'approved', mergedAt: '2026-10-20T12:00:00Z', closedAt: '2026-10-20T12:00:00Z' })
  })
})

describe('image proxies', () => {
  const hasJq = spawnSync('jq', ['--version'], { stdio: 'ignore' }).status === 0

  it.skipIf(!hasJq)('finds the signed copy of each attached image and video, by its lasting address', async () => {
    const id = (last: number) => `40790887-169c-48e5-9c76-7d3412e7c23${last}`
    const signed = (last: number, type: string, origin = 'https://private-user-images.githubusercontent.com') => `${origin}/5/74-${id(last)}.${type}?jwt=a.b.c`
    const body_html = [
      `<img width="100%" alt="a" src="${signed(1, 'png')}">`,
      `<video src="${signed(2, 'mp4')}" data-canonical-src="${signed(2, 'mp4')}" controls="controls"></video>`,
      '<source media="(prefers-color-scheme: dark)" srcset="https://camo.githubusercontent.com/dark" data-canonical-src="https://example.test/dark.png">',
      `<img src="${signed(3, 'png', 'https://example.test')}" alt="https://private-user-images.githubusercontent.com/">`
    ].join('\n')
    const run = runner({
      imagePage: async (endpoint, args) => ok(execFileSync('jq', ['-c', args[args.indexOf('--jq') + 1]!], {
        input: JSON.stringify(endpoint === 'repos/acme/app/pulls/7' ? { body_html } : []), encoding: 'utf8'
      })),
      page: async () => ok('[]')
    })
    expect((await new GitHubCodeHost(run).getPullRequestDetail('/repo', 7)).imageProxies).toEqual({
      [`https://github.com/user-attachments/assets/${id(1)}`]: signed(1, 'png'),
      [`https://github.com/user-attachments/assets/${id(2)}`]: signed(2, 'mp4'),
      'https://example.test/dark.png': 'https://camo.githubusercontent.com/dark'
    })
  })

  it.skipIf(!hasJq)('projects camo image tags from all four recorded REST responses through the Git policy', async () => {
    // Response excerpts from Azure/kafka-sink-azure-kusto#211 and mousse-agent/mousse#2655.
    const recorded = JSON.parse(fixture('pr-camo-rest'))
    const gif = '<img data-canonical-src="https://example.test/demo(1).gif?x=1&amp;y=2" src="https://camo.githubusercontent.com/gif/image">'
    const rejected = '<img data-canonical-src="https://example.test/bad.gif" src="https://example.test/bad.gif?redirect=https://camo.githubusercontent.com/fake">'
    const replies = new Map([
      ['repos/acme/app/pulls/7', { ...recorded.description, body_html: recorded.description.body_html + gif + rejected }],
      ['repos/acme/app/issues/7/comments?per_page=100', recorded.conversation],
      ['repos/acme/app/pulls/7/reviews?per_page=100', recorded.review],
      ['repos/acme/app/pulls/7/comments?sort=created&direction=desc&per_page=100&page=1', recorded.line]
    ])
    const run = runner({
      imagePage: async (endpoint, args) => {
        const projection = args[args.indexOf('--jq') + 1]!
        return ok(execFileSync('jq', ['-c', projection], { input: JSON.stringify(replies.get(endpoint)), encoding: 'utf8' }))
      },
      page: async () => ok(JSON.stringify([projected(10, '2026-10-26T09:50:00Z')]))
    })
    const detail = await new GitHubCodeHost(run).getPullRequestDetail('/repo', 7)
    const images = Object.entries(detail.imageProxies ?? {})
    expect(images).toHaveLength(7)
    expect(images.every(([, proxy]) => new URL(proxy).origin === 'https://camo.githubusercontent.com')).toBe(true)
    expect(images.map(([original]) => new URL(original).pathname.split('/').pop())).toEqual(expect.arrayContaining([
      'giphy.gif', 'explain-change.svg', 'major.svg', 'major-16.svg', 'demo%281%29.gif',
      // The pictures' dark looks.
      'explain-change-dark.svg', 'major-dark.svg'
    ]))
    expect(detail.imageProxies?.['https://example.test/demo%281%29.gif?x=1&y=2']).toBe('https://camo.githubusercontent.com/gif/image')
    expect(detail.authorAssociation).toBe('MEMBER')
    expect(detail.comments.find((comment) => comment.id === '10')?.body).toBe('comment 10')
    expect(callsTo(run, 'comments')).toHaveLength(1)
  })

  it.skipIf(!hasJq)('reads line comments whole, and cuts the long ones only on a page that would be too large', () => {
    const read = (comments: number, length: number) => JSON.parse(execFileSync('jq', ['-c', LINE_COMMENT_JQ], {
      input: JSON.stringify(Array.from({ length: comments }, (_, id) => ({ id, path: 'a.ts', line: null, original_line: 3, original_commit_id: 'abc', user: { login: 'mona' }, body: 'é'.repeat(length), diff_hunk: '@@ -1 +1 @@\n+a' }))), encoding: 'utf8'
    })) as Array<{ body: string; body_truncated?: boolean; made: object }>
    expect(read(2, 9_000)[0]).toMatchObject({ body: 'é'.repeat(9_000), made: { commit: 'abc', line: 3 } })
    expect(read(2, 9_000)[0].body_truncated).toBeFalsy()
    expect(read(100, 9_000)[0]).toMatchObject({ body: 'é'.repeat(2_000), body_truncated: true })
  })

  it.each([
    ['unsupported media', failure('HTTP 415: Unsupported Media Type')],
    ['policy refusal', new GitPolicyError({ access: 'userRequested', allowed: false, reason: 'Preview read refused' }, 'gh api')]
  ])('opens the detail with its comments and author association after %s', async (_reason, error) => {
    const run = runner({
      imagePage: async () => { throw error },
      page: async () => ok(JSON.stringify([projected(10, '2026-10-26T09:50:00Z')]))
    })
    const detail = await new GitHubCodeHost(run).getPullRequestDetail('/repo', 7)
    expect(detail.imageProxies).toEqual({})
    expect(detail.authorAssociation).toBe('MEMBER')
    expect(detail.comments.find((comment) => comment.id === '10')?.body).toBe('comment 10')
  })

  it.skipIf(!hasJq)('reads when comments were edited in the request for their images', async () => {
    const conversation = [{ node_id: 'IC_first', created_at: '2026-10-26T09:50:00Z', updated_at: '2026-10-26T10:15:00Z', body_html: '<img src="https://camo.githubusercontent.com/a" data-canonical-src="https://example.test/a.png">' }]
    const run = runner({
      imagePage: async (endpoint, args) => ok(execFileSync('jq', ['-c', args[args.indexOf('--jq') + 1]!], {
        input: JSON.stringify(endpoint.includes('/issues/7/comments') ? conversation : []), encoding: 'utf8'
      }))
    })
    const detail = await new GitHubCodeHost(run).getPullRequestDetail('/repo', 7)
    expect(detail.comments.find((comment) => comment.id === 'IC_first')?.editedAt).toBe('2026-10-26T10:15:00Z')
    expect(detail.imageProxies).toEqual({ 'https://example.test/a.png': 'https://camo.githubusercontent.com/a' })
    expect(run.mock.calls.filter(([, args]) => isIssueCommentsRead(args))).toHaveLength(1)
  })

  it('uses the last REST requests for the PR detail before trying previews', async () => {
    let quota = 2
    const read = runner({
      view: fixture('pr-view-no-checks'),
      page: async () => ok(JSON.stringify([projected(10, '2026-10-26T09:50:00Z')]))
    })
    const limited: ExecutableRunner = async (executable, args, options) => {
      // GitHub counts GraphQL requests apart.
      if (args[0] === 'api' && args[1] !== 'graphql' && quota-- <= 0) throw failure('API rate limit exceeded for user ID 1.')
      return read(executable, args, options)
    }
    const detail = await new GitHubCodeHost(limited).getPullRequestDetail('/repo', 7)
    expect(detail.authorAssociation).toBe('MEMBER')
    expect(detail.comments.find((comment) => comment.id === '10')?.body).toBe('comment 10')
    expect(detail.imageProxies).toEqual({})
  })
})

describe('PULL_REQUEST_VIEW_JQ', () => {
  const hasJq = spawnSync('jq', ['--version'], { stdio: 'ignore' }).status === 0
  // 20 texts of 20,000 bytes are the most that is kept whole; one byte more cuts the long ones.
  it.skipIf(!hasJq).each([['', false], ['x', true]])('keeps long comments and reviews whole until together they are too much for one read (one more: %j)', (more, cut) => {
    const long = Array.from({ length: 10 }, () => ({ body: 'é'.repeat(10_000) }))
    const view = { body: '', comments: [...long, { body: more }], reviews: long }
    const value = JSON.parse(execFileSync('jq', ['-c', PULL_REQUEST_VIEW_JQ], { input: JSON.stringify(view), encoding: 'utf8' }))
    for (const item of [value.comments[0], value.reviews[9]]) expect([item.body.length, item.bodyTruncated]).toEqual(cut ? [4_000, true] : [10_000, false])
    expect(value.comments[10]).toEqual({ body: more, bodyTruncated: false })
  })
})

describe('GitHubCodeHost.getPullRequestDetail', () => {
  it('reads the view with capped bodies and the line comments newest first, passing the host on every api call', async () => {
    const run = runner({ identity: () => identityJson('https://ghe.example.com/acme/app'), page: async () => ok('[]') })
    const detail = await new GitHubCodeHost(run).getPullRequestDetail('/repo', 7)
    expect(detail.identity).toEqual({ host: 'ghe.example.com', nameWithOwner: 'acme/app', number: 7 })
    const [view] = callsTo(run, 'view')
    expect(view[1].slice(0, 5)).toEqual(['pr', 'view', '7', '--json', expect.stringContaining('statusCheckRollup')])
    expect(view[1].slice(5)).toEqual(['--jq', PULL_REQUEST_VIEW_JQ])
    expect(view[2]).toEqual({ cwd: '/repo' })
    const [comments] = callsTo(run, 'comments')
    expect(comments[1]).toEqual([
      'api', '--hostname', 'ghe.example.com',
      'repos/acme/app/pulls/7/comments?sort=created&direction=desc&per_page=100&page=1',
      '--jq', LINE_COMMENT_JQ
    ])
  })

  it('asks gh only for fields gh 2.98 knows, and reads authorAssociation and edited conversation comment timestamps from REST', async () => {
    // `gh pr view --json` with no fields lists what gh 2.98.0 accepts; `authorAssociation` and `updatedAt` on comments are not among them.
    const GH_2_98_PR_VIEW_FIELDS = new Set([
      'additions', 'assignees', 'author', 'autoMergeRequest', 'baseRefName', 'baseRefOid', 'body', 'changedFiles', 'closed',
      'closedAt', 'closingIssuesReferences', 'comments', 'commits', 'createdAt', 'deletions', 'files', 'fullDatabaseId',
      'headRefName', 'headRefOid', 'headRepository', 'headRepositoryOwner', 'id', 'isCrossRepository', 'isDraft', 'labels',
      'latestReviews', 'maintainerCanModify', 'mergeCommit', 'mergeStateStatus', 'mergeable', 'mergedAt', 'mergedBy',
      'milestone', 'number', 'potentialMergeCommit', 'projectCards', 'projectItems', 'reactionGroups', 'reviewDecision',
      'reviewRequests', 'reviews', 'state', 'statusCheckRollup', 'title', 'updatedAt', 'url'
    ])
    const run = runner({
      association: async () => ok(facts('OWNER', { commits: 5, reviewers: ['linus', 'mona'], teams: ['core'] })),
      conversationEdits: async () => ok(JSON.stringify([
        { id: 'IC_first', created_at: '2026-10-26T09:50:00Z', updated_at: '2026-10-26T10:15:00Z' },
        { id: 'IC_second', created_at: '2026-10-26T09:05:00Z', updated_at: '2026-10-26T09:05:00Z' }
      ]))
    })
    const detail = await new GitHubCodeHost(run).getPullRequestDetail('/repo', 7)
    const [view] = callsTo(run, 'view')
    const fields = String(view[1][4]).split(',')
    expect(fields.filter((field) => !GH_2_98_PR_VIEW_FIELDS.has(field))).toEqual([])
    expect(run).toHaveBeenCalledWith('gh', ['api', '--hostname', 'github.com', 'repos/acme/app/pulls/7', '--jq', PULL_REQUEST_FACTS_JQ], { cwd: '/repo' })
    expect(run).toHaveBeenCalledWith(
      'gh',
      ['api', '--hostname', 'github.com', 'repos/acme/app/issues/7/comments?per_page=100&page=1', '--jq', CONVERSATION_COMMENT_EDITS_JQ],
      { cwd: '/repo' }
    )
    expect(detail).toMatchObject({ authorAssociation: 'OWNER', commitCount: 5, reviewRequests: ['linus', 'mona', 'acme/core'] })
    expect(detail.comments.find((comment) => comment.id === 'IC_first')?.editedAt).toBe('2026-10-26T10:15:00Z')
    expect(detail.comments.find((comment) => comment.id === 'IC_second')?.editedAt).toBeUndefined()
    expect(parseConversationCommentEditsPage('not json')).toBeNull()
  })

  it('reads labels, people, size and the issues it closes, and which verdicts are about an older commit', async () => {
    const head = '0123456789abcdef0123456789abcdef01234567'
    const review = (id: string, oid: string) => ({ id, author: { login: 'grace' }, state: 'APPROVED', body: '', submittedAt: '2026-10-26T09:00:00Z', commit: { oid } })
    const view = JSON.stringify({
      ...JSON.parse(fixture('pr-view')),
      labels: [{ id: 'LA_1', name: 'ready', color: '22a778', description: 'Checks pass' }, { id: 'LA_2', name: 'odd', color: 'nope' }],
      assignees: [{ login: 'ada' }], additions: 1297, deletions: 377, changedFiles: 36,
      closingIssuesReferences: [{ number: 4290, url: 'https://github.com/acme/app/issues/4290', repository: { name: 'app', owner: { login: 'acme' } } }],
      reviews: [review('old', 'f'.repeat(40)), review('new', head)]
    })
    const detail = await new GitHubCodeHost(runner({ view })).getPullRequestDetail('/repo', 7)
    expect(detail).toMatchObject({
      labels: [{ name: 'ready', color: '22a778', description: 'Checks pass' }, { name: 'odd', color: '', description: '' }],
      assignees: ['ada'], additions: 1297, deletions: 377, changedFiles: 36,
      closingIssues: [{ number: 4290, url: 'https://github.com/acme/app/issues/4290', repository: 'acme/app' }]
    })
    expect(detail.reviews.map(({ id, outdated }) => [id, outdated])).toEqual([['old', true], ['new', false]])
  })

  it('opens the pull request as unchecked, and so untrusted, when its author\'s association cannot be read', async () => {
    const limited = await new GitHubCodeHost(runner({ association: async () => { throw failure('API rate limit exceeded for user ID 1.') } })).getPullRequestDetail('/repo', 7)
    expect(limited).toMatchObject({ number: 7, authorAssociation: 'UNCHECKED' })
    expect(isTrustedAssociation(limited.authorAssociation)).toBe(false)
    const garbled = await new GitHubCodeHost(runner({ association: async () => ok('{"message":"nope"}') })).getPullRequestDetail('/repo', 7)
    expect(garbled.authorAssociation).toBe('UNCHECKED')
  })

  it('asks for the comments and images without waiting for the pull request itself', async () => {
    const others = new Set<string>()
    let answer!: () => void
    const allAsked = new Promise<void>((resolve) => { answer = resolve })
    const asked = (kind: string) => { if (others.add(kind).size === 4) answer() }
    const run = runner({
      // Answered only once the rest was asked for: one that waits for it never ends.
      view: async () => { await allAsked; return ok(fixture('pr-view')) },
      page: async () => { asked('line comments'); return ok('[]') },
      imagePage: async (endpoint) => { asked(endpoint); return ok('[]') }
    })
    expect((await new GitHubCodeHost(run).getPullRequestDetail('/repo', 7)).number).toBe(7)
  })

  it('merges two pages (100 and 37) and shows them oldest first', async () => {
    const run = runner({
      view: fixture('pr-view-no-checks'),
      page: async (page) => ok(JSON.stringify(page === 1 ? newestFirst(38, 100) : newestFirst(1, 37)))
    })
    const detail = await new GitHubCodeHost(run).getPullRequestDetail('/repo', 3)
    expect(callsTo(run, 'comments')).toHaveLength(2)
    expect(detail.comments).toHaveLength(137)
    expect(detail.comments.map((comment) => comment.id)).toEqual(Array.from({ length: 137 }, (_, index) => String(index + 1)))
    expect(detail.commentsTruncated).toBe(false)
  })

  it('does not share a pull request between the same owner and repository on two hosts, or two numbers', async () => {
    const run = runner({ identity: (cwd) => (cwd === '/enterprise' ? identityJson('https://ghe.example.com/acme/app') : identityJson()) })
    const host = new GitHubCodeHost(run)
    await host.getPullRequestDetail('/a', 7)
    await host.getPullRequestDetail('/enterprise', 7)
    await host.getPullRequestDetail('/a', 8)
    expect(callsTo(run, 'view')).toHaveLength(3)
  })
})

describe('GitHubCodeHost.getPullRequestDetail failures', () => {
  // `gh api rate_limit` with the projection prints the reset in seconds, and nothing while no limit is used up (a secondary limit).
  it.each([['1792922400\n', '2026-10-25T10:00:00.000Z'], ['', undefined]])('passes a rate limit on in the host\'s words, with when it ends when the host says so (%j)', async (reset, resetAt) => {
    const limited = runner({
      view: async () => { throw failure('GraphQL: API rate limit exceeded for user ID 1.') },
      rateLimit: async () => ok(reset)
    })
    const rateLimited = await new GitHubCodeHost(limited).getPullRequestDetail('/repo', 7).catch((caught: unknown) => caught as PullRequestReadError)
    expect(rateLimited).toMatchObject({ kind: 'rate-limited', message: 'GraphQL: API rate limit exceeded for user ID 1.' })
    expect(rateLimited).toHaveProperty('resetAt', resetAt)
  })

  it('still gives the pull request when a page of line comments fails, says why, and reads them again when asked again', async () => {
    let broken = true
    const run = runner({
      page: async (page) => {
        if (page === 1) return ok(JSON.stringify(newestFirst(101, 100)))
        if (broken) throw failure('HTTP 502: Bad Gateway')
        return ok(JSON.stringify(newestFirst(1, 100)))
      }
    })
    const host = new GitHubCodeHost(run)
    const partial = await host.getPullRequestDetail('/repo', 7)
    expect(partial).toMatchObject({ number: 7, lineCommentsError: 'HTTP 502: Bad Gateway' })
    const lines = (detail: typeof partial) => detail.comments.filter((comment) => comment.path !== null).length
    expect(lines(partial)).toBe(100)
    broken = false
    const whole = await host.getPullRequestDetail('/repo', 7)
    expect(whole.lineCommentsError).toBeUndefined()
    expect(lines(whole)).toBeGreaterThan(100)
  })
})

it('asks how far a pull request is behind its base in the one request for what is around its remarks', async () => {
  const run = vi.fn(async (_file: string, args: readonly string[]) => ok(JSON.stringify({ viewer: 'ada', permission: 'WRITE', behind: args.some((arg) => arg.startsWith('query=') && arg.includes('behindBy')) ? 12 : null })))
  const read = (kind: 'pull' | 'issue') => readPageActivity(run as unknown as ExecutableRunner, identity, kind)
  expect((await read('pull'))?.behind).toBe(12)
  // The host's own name of the branch: one of a fork has no other in this repository.
  expect(run.mock.lastCall![1]).toContain('head=refs/pull/7/head')
  expect((await read('issue'))?.behind).toBeNull()
  expect(run).toHaveBeenCalledTimes(2)
})
