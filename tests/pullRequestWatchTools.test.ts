/**
 * `watch_pull_request` and `unwatch_pull_request` let a thread's agent continuously watch a PR via
 * `PullRequestWatchService` (`wake` mode). Hidden from personal bots and subagents.
 */
import { describe, expect, it, vi } from 'vitest'
import { PullRequestWatchError, type PullRequestWatchService } from '../src/mms/git/PullRequestWatchService'
import type { AppToolHost } from '../src/mms/run/mcp/appTools/host'
import { pullRequestWatchTools } from '../src/mms/run/mcp/appTools/pullRequestWatch'
import type { ToolCallContext } from '../src/mms/run/mcp/appTools/types'

function setup() {
  const startAgentWatch = vi.fn(async (_threadId: string, pr?: { repo: string; number: number }) => {
    if (pr?.number === 99) throw new PullRequestWatchError('project_not_found', 'other/repo is not one of the person\'s projects in Mousse')
    if (pr?.number === 50) {
      return { watching: false, wasWatching: false, number: 50, url: 'https://github.com/acme/app/pull/50', nameWithOwner: 'acme/app', host: 'github.com', state: 'merged' as const }
    }
    return {
      watching: true,
      wasWatching: false,
      number: pr?.number ?? 12,
      url: `https://github.com/${pr?.repo ?? 'acme/app'}/pull/${pr?.number ?? 12}`,
      nameWithOwner: pr?.repo ?? 'acme/app',
      host: 'github.com',
      state: 'open' as const,
      checks: pr?.number === 13 ? ('passing' as const) : ('pending' as const)
    }
  })
  const stopAgentWatch = vi.fn((_threadId: string) => ({ watching: false as const, wasWatching: true, number: 12, nameWithOwner: 'acme/app' }))
  const service = { startAgentWatch, stopAgentWatch } as unknown as PullRequestWatchService
  const host = { pullRequestWatch: () => service } as unknown as AppToolHost
  const tools = new Map(pullRequestWatchTools(host).map((tool) => [tool.name, tool]))
  const ctx = { transport: 'mcp', caller: { threadId: 'thread-a' }, turn: { threadId: 'thread-a' } } as unknown as ToolCallContext
  const call = (name: string, args: Record<string, unknown> = {}) => Promise.resolve(tools.get(name)!.handler(args, ctx))
  return { tools, startAgentWatch, stopAgentWatch, call }
}

describe('pull request watch agent tools', () => {
  it('lists only for non-bot, non-subagent threads and refuses subagents', () => {
    const { tools } = setup()
    for (const name of ['watch_pull_request', 'unwatch_pull_request']) {
      const tool = tools.get(name)!
      expect(tool.listed?.({ threadId: 'thread-a' } as never)).toBe(true)
      expect(tool.listed?.({ threadId: 'child-1', subagent: true } as never)).toBe(false)
      expect(tool.listed?.({ botRole: 'activation' } as never)).toBe(false)
      expect(tool.available?.({ subagent: true } as never)).toMatch(/Subagents cannot watch pull requests/)
      expect(tool.available?.({ subagent: false } as never)).toBe(true)
    }
  })

  it('starts a watch from an explicit PR, an omitted PR, and reports already-ended or already-passing PRs', async () => {
    const { call, startAgentWatch } = setup()
    expect(await call('watch_pull_request', { pr: 'not a pr' })).toMatchObject({ isError: true })

    const explicit = await call('watch_pull_request', { pr: 'https://github.com/acme/app/pull/12' })
    expect(explicit.isError).toBeFalsy()
    expect(startAgentWatch).toHaveBeenLastCalledWith('thread-a', { repo: 'acme/app', number: 12 })
    expect(JSON.parse(explicit.text)).toMatchObject({ watching: true, number: 12, next: expect.stringContaining('End your turn now') })

    const passing = await call('watch_pull_request', { pr: 'acme/app#13' })
    expect(JSON.parse(passing.text)).toMatchObject({ watching: true, checks: 'passing', next: expect.stringContaining('Checks already pass') })

    const merged = await call('watch_pull_request', { pr: 'acme/app#50' })
    expect(JSON.parse(merged.text)).toMatchObject({ watching: false, state: 'merged', next: expect.stringContaining('already merged') })

    const implicit = await call('watch_pull_request', {})
    expect(implicit.isError).toBeFalsy()
    expect(startAgentWatch).toHaveBeenLastCalledWith('thread-a', undefined)

    const missingProject = await call('watch_pull_request', { pr: 'other/repo#99' })
    expect(missingProject).toMatchObject({ isError: true, text: expect.stringContaining('not one of the person') })
  })

  it('stops only the caller thread\'s watch', async () => {
    const { call, stopAgentWatch } = setup()
    const stopped = await call('unwatch_pull_request', {})
    expect(stopped.isError).toBeFalsy()
    expect(stopAgentWatch).toHaveBeenLastCalledWith('thread-a')
    expect(JSON.parse(stopped.text)).toMatchObject({ watching: false, wasWatching: true, number: 12 })
  })
})
