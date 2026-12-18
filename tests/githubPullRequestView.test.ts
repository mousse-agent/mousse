/**
 * Reading a GitHub pull request by explicit repository identity (`host`, `owner/repo`, `number`)
 * without a local checkout: passes `--repo <host>/<owner>/<repo>` to `gh pr view`, shares the
 * identity cache, validates inputs, and reports clean failures when `gh` cannot read it.
 */
import { describe, expect, it } from 'vitest'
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
