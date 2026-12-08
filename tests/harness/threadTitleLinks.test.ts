/**
 * Bounded GitHub PR and issue link lookup for thread titles: extracts up to two safe `github.com` links,
 * reads title + description through CodeHost with a 3-second cap, and degrades to `unavailable` on failure.
 */
import { describe, expect, it, vi } from 'vitest'
import { GitHubCodeHost } from '../../src/mms/git/GitHubCodeHost'
import type { ExecutableRunner } from '../../src/mms/git/ghRunner'
import { extractGitHubTitleLinks, resolveThreadTitleLinks } from '../../src/mms/orchestrator/threadTitleLinks'

describe('extractGitHubTitleLinks', () => {
  it('extracts up to two deduplicated github.com PR and issue links and ignores unsafe or unrelated URLs', () => {
    const links = extractGitHubTitleLinks([
      [
        'https://docs.example.com/guide',
        'https://github.com/mousse-agent/mousse',
        'https://github.com/mousse-agent/mousse/commit/9541194a4abc',
        'https://user:pass@github.com/mousse-agent/mousse/pull/1',
        'https://github.com/-bad/mousse/pull/2',
        '[https://github.com/mousse-agent/mousse/pull/8588/files#diff-1]',
        'https://github.com/mousse-agent/mousse/pull/8588?w=1.',
        '`https://github.com/mousse-agent/mousse/issues/42,`',
        'https://github.com/mousse-agent/mousse/pull/9999'
      ].join(' ')
    ])
    expect(links).toEqual([
      {
        url: 'https://github.com/mousse-agent/mousse/pull/8588',
        host: 'github.com',
        nameWithOwner: 'mousse-agent/mousse',
        kind: 'pull',
        number: 8588,
        label: 'PR #8588'
      },
      {
        url: 'https://github.com/mousse-agent/mousse/issues/42',
        host: 'github.com',
        nameWithOwner: 'mousse-agent/mousse',
        kind: 'issue',
        number: 42,
        label: 'issue #42'
      }
    ])
  })
})

describe('resolveThreadTitleLinks', () => {
  it('resolves links in parallel, cleans pasted code from descriptions, and marks timeouts/failures unavailable', async () => {
    const readLinkSubject = vi.fn(async (query: { kind: string; number: number }) => {
      if (query.number === 8588) {
        return {
          url: 'https://github.com/mousse-agent/mousse/pull/8588',
          kind: 'pull' as const,
          number: 8588,
          title: 'Fix OAuth callback retries',
          body: 'Retries 502 responses.\n```ts\nconst x = 1\n```'
        }
      }
      return new Promise<null>(() => undefined)
    })

    const resolved = await resolveThreadTitleLinks(
      ['review https://github.com/mousse-agent/mousse/pull/8588 and https://github.com/mousse-agent/mousse/issues/42'],
      { codeHost: { readLinkSubject }, timeoutMs: 25 }
    )
    expect(resolved).toEqual([
      { label: 'PR #8588', title: 'Fix OAuth callback retries', excerpt: 'Retries 502 responses.' },
      { label: 'issue #42', unavailable: true }
    ])
  })

  it('returns empty immediately when aborted and skips codeHost when no supported links exist', async () => {
    const readLinkSubject = vi.fn(async () => null)
    const abort = new AbortController()
    abort.abort()
    expect(await resolveThreadTitleLinks(['https://github.com/mousse-agent/mousse/pull/8588'], { codeHost: { readLinkSubject }, signal: abort.signal })).toEqual([])
    expect(await resolveThreadTitleLinks(['please fix the sidebar spacing'], { codeHost: { readLinkSubject } })).toEqual([])
    expect(readLinkSubject).not.toHaveBeenCalled()
  })
})

describe('GitHubCodeHost.readLinkSubject', () => {
  it('reads PR and issue subjects via gh, caches reads, and rejects unsafe repository names', async () => {
    let now = 1_000
    const calls: Array<{ executable: string; args: readonly string[] }> = []
    const runner: ExecutableRunner = vi.fn(async (executable, args) => {
      calls.push({ executable, args })
      if (args[0] === '--version') return { stdout: 'gh version 2.60.0\n', stderr: '' }
      if (args[0] === 'pr') return { stdout: JSON.stringify({ title: 'Group limits picker', body: 'Groups rows by provider.' }), stderr: '' }
      if (args[0] === 'issue') return { stdout: JSON.stringify({ title: 'Titles stay provisional', body: 'Reordered keys dropped titles.' }), stderr: '' }
      throw new Error('unexpected')
    })

    const host = new GitHubCodeHost(runner, () => now)
    const pr = await host.readLinkSubject({ host: 'github.com', nameWithOwner: 'mousse-agent/mousse', kind: 'pull', number: 12 })
    const prCached = await host.readLinkSubject({ host: 'github.com', nameWithOwner: 'mousse-agent/mousse', kind: 'pull', number: 12 })
    const issue = await host.readLinkSubject({ host: 'github.com', nameWithOwner: 'mousse-agent/mousse', kind: 'issue', number: 34 })
    const invalid = await host.readLinkSubject({ host: 'github.com', nameWithOwner: '-evil/mousse', kind: 'pull', number: 12 })

    expect(pr).toEqual({
      url: 'https://github.com/mousse-agent/mousse/pull/12',
      kind: 'pull',
      number: 12,
      title: 'Group limits picker',
      body: 'Groups rows by provider.'
    })
    expect(prCached).toEqual(pr)
    expect(issue).toEqual({
      url: 'https://github.com/mousse-agent/mousse/issues/34',
      kind: 'issue',
      number: 34,
      title: 'Titles stay provisional',
      body: 'Reordered keys dropped titles.'
    })
    expect(invalid).toBeNull()
    expect(calls.map((call) => call.args)).toEqual([
      ['--version'],
      ['pr', 'view', '12', '--repo', 'github.com/mousse-agent/mousse', '--json', 'title,body'],
      ['issue', 'view', '34', '--repo', 'github.com/mousse-agent/mousse', '--json', 'title,body']
    ])
  })

  it('returns null when gh is missing without throwing', async () => {
    const runner: ExecutableRunner = vi.fn(async () => {
      throw Object.assign(new Error('not found'), { code: 'ENOENT' })
    })
    const host = new GitHubCodeHost(runner)
    expect(await host.readLinkSubject({ host: 'github.com', nameWithOwner: 'mousse-agent/mousse', kind: 'pull', number: 12 })).toBeNull()
  })
})
