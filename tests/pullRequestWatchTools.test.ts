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
  const startAgentWatch = vi.fn(async (_threadId: string, pr?: { repo: string; number: number }, _setByRun?: string) => {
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
  const ctx = { transport: 'mcp', caller: { threadId: 'thread-a' }, turn: { threadId: 'thread-a', runId: 'run-1' } } as unknown as ToolCallContext
  const call = (name: string, args: Record<string, unknown> = {}) => Promise.resolve(tools.get(name)!.handler(args, ctx))
  return { tools, startAgentWatch, stopAgentWatch, call }
}

describe('pull request watch agent tools', () => {
  it('starts the watch for the run that asks', async () => {
    const { call, startAgentWatch } = setup()
    await call('watch_pull_request', { pr: 'acme/app#12' })
    expect(startAgentWatch).toHaveBeenCalledWith('thread-a', { repo: 'acme/app', number: 12 }, 'run-1')
  })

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
})
