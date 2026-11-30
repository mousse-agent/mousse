import { describe, expect, it } from 'vitest'
// @ts-expect-error: a plain script of the Docker harness (scripts/xdev-e2e.mjs), without types.
import { REMOTE_URL, answer } from '../scripts/xdev-e2e/fake-gh.mjs'
import { parsePullRequestDetail, parseRemotes, parseRepositoryIdentity, remoteForIdentity } from '../src/mms/git/GitHubCodeHost'

// The Docker harness's Start from PR check runs on a fake `gh`; if the app reads gh differently, the fake must follow.
describe('the xdev-e2e fake gh', () => {
  const head = 'a'.repeat(40)
  const gh = (...args: string[]) => answer(args, { headOf: (n: number) => (n === 1 ? head : undefined), clone: () => undefined })
  const json = (result: { out?: unknown }) => JSON.stringify(result.out)

  it('names a repository the app reads, which its project remote matches', () => {
    const identity = parseRepositoryIdentity(json(gh('repo', 'view', '--json', 'nameWithOwner,url')))
    expect(identity).toEqual({ host: 'localhost', nameWithOwner: 'xdev/app' })
    expect(remoteForIdentity(parseRemotes(`origin\t${REMOTE_URL} (fetch)\norigin\t${REMOTE_URL} (push)\n`), identity!)).toBe('origin')
  })

  it('gives a pull request the app reads in full, at the ref’s head', () => {
    const view = json(gh('pr', 'view', '1', '--json', 'number'))
    const detail = parsePullRequestDetail({ host: 'localhost', nameWithOwner: 'xdev/app', number: 1 }, view, [json(gh('api', 'repos/xdev/app/pulls/1/comments'))])
    expect(detail).toMatchObject({ number: 1, state: 'open', headSha: head, baseRefName: 'main', isCrossRepository: false })
    expect(gh('pr', 'view', '2').error).toMatch(/Could not resolve/)
  })
})
