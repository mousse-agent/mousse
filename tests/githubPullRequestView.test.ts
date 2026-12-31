/**
 * Reading a GitHub pull request by explicit repository identity (`host`, `owner/repo`, `number`)
 * without a local checkout: passes `--repo <host>/<owner>/<repo>` to `gh pr view`, shares the
 * identity cache, validates inputs, and reports clean failures when `gh` cannot read it. An issue is read the same way
 * with `gh issue view`.
 */
import { describe, expect, it, vi } from 'vitest'
import type { ExecutableRunner } from '../src/mms/git/ghRunner'
import { GitHubCodeHost, PullRequestReadError } from '../src/mms/git/GitHubCodeHost'

describe('GitHubCodeHost.getPullRequestDetailByIdentity', () => {
  it('rejects invalid host, repository, or number before invoking gh', async () => {
    let called = false
    const host = new GitHubCodeHost(async () => { called = true; return { stdout: '', stderr: '' } })
    for (const bad of [
      { host: 'github.com', nameWithOwner: 'other/repo', number: 0 },
      { host: '--evil', nameWithOwner: 'other/repo', number: 1 },
      { host: 'github.com', nameWithOwner: '-owner/repo', number: 1 },
      { host: 'github.com', nameWithOwner: 'onlyone', number: 1 },
      { host: 'github.com/bad', nameWithOwner: 'other/repo', number: 1 },
    ]) {
      await expect(host.getPullRequestDetailByIdentity(bad)).rejects.toBeInstanceOf(PullRequestReadError)
    }
    expect(called).toBe(false)
  })
})

describe('GitHubCodeHost.getIssueByIdentity', () => {
  const identity = { host: 'github.com', nameWithOwner: 'acme/app', number: 7 }
  // Hand-authored in the shapes gh 2.106.1 printed for a closed issue with a label, a comment and a pull request that closed it.
  const issue = {
    number: 7, title: 'Uploads stop', url: 'https://github.com/acme/app/issues/7', state: 'CLOSED', stateReason: 'NOT_PLANNED',
    author: { id: 'U_1', is_bot: false, login: 'ada', name: 'Ada' },
    labels: [{ id: 'LA_1', name: 'bug', description: "Something isn't working", color: 'd73a4a' }],
    assignees: [{ id: 'U_2', login: 'grace', name: 'Grace', databaseId: 2 }],
    milestone: { number: 1, title: 'Spring', description: '', dueOn: null },
    body: 'They stop at 1 GB.', bodyTruncated: false,
    comments: [{
      id: 'IC_1', author: { login: 'grace' }, authorAssociation: 'MEMBER', body: 'Seen here too.', bodyTruncated: false, createdAt: '2026-12-02T10:00:00Z',
      includesCreatedEdit: false, isMinimized: false, minimizedReason: '', reactionGroups: [], url: 'https://github.com/acme/app/issues/7#issuecomment-1', viewerDidAuthor: false
    }],
    createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-03T10:00:00Z', closedAt: '2026-12-03T10:00:00Z',
    closedByPullRequestsReferences: [{ id: 'PR_1', number: 9, repository: { id: 'R_1', name: 'app', owner: { id: 'O_1', login: 'acme' } }, url: 'https://github.com/acme/app/pull/9' }]
  }
  const failure = (stderr: string) => Object.assign(new Error('exit 1'), { stderr })
  const read = (view: (args: readonly string[]) => string) => {
    const run = vi.fn<ExecutableRunner>(async (_gh, args) => ({ stdout: args[0] === 'issue' ? view(args) : args[0] === '--version' ? '' : '[]', stderr: '' }))
    return new GitHubCodeHost(run).getIssueByIdentity(identity)
  }

  it('reads an issue with its state and why, labels, people, milestone, comments and pull requests', async () => {
    expect(await read(() => JSON.stringify(issue))).toMatchObject({
      identity, title: 'Uploads stop', state: 'closed', stateReason: 'not_planned', author: 'ada',
      labels: [{ name: 'bug', color: 'd73a4a' }], assignees: ['grace'], milestone: 'Spring', closedAt: '2026-12-03T10:00:00Z',
      comments: [{ author: 'grace', body: 'Seen here too.', path: null }],
      pullRequests: [{ number: 9, url: 'https://github.com/acme/app/pull/9', repository: 'acme/app' }]
    })
  })

  it('asks for the images without waiting for the issue itself', async () => {
    let answer!: () => void
    const allAsked = new Promise<void>((resolve) => { answer = resolve })
    let images = 0
    const run: ExecutableRunner = async (_gh, args) => {
      if (args.includes('Accept: application/vnd.github.full+json') && ++images === 2) answer()
      if (args[0] === 'issue') await allAsked
      return { stdout: args[0] === 'issue' ? JSON.stringify(issue) : '[]', stderr: '' }
    }
    expect(await new GitHubCodeHost(run).getIssueByIdentity(identity)).toMatchObject({ title: 'Uploads stop' })
  })

  // GitHub numbers issues and pull requests together, and gh answers `issue view` for either.
  it('says that a number is a pull request', async () => {
    expect(await read(() => JSON.stringify({ ...issue, url: 'https://github.com/acme/app/pull/7', state: 'MERGED', stateReason: '' }))).toBeNull()
  })

  it('reads the issue without its pull requests from a gh too old to list them', async () => {
    const { closedByPullRequestsReferences: _new, ...older } = issue
    const detail = await read((args) => {
      if (args.some((arg) => arg.includes('closedByPullRequestsReferences'))) throw failure('Unknown JSON field: "closedByPullRequestsReferences"')
      return JSON.stringify(older)
    })
    expect(detail).toMatchObject({ title: 'Uploads stop', pullRequests: [] })
  })

  it('names an issue that is not there', async () => {
    await expect(read(() => { throw failure('GraphQL: Could not resolve to an issue or pull request with the number of 7. (repository.issue)') }))
      .rejects.toMatchObject({ kind: 'not-found', message: expect.stringContaining("Couldn't find issue #7 in acme/app") })
  })
})
