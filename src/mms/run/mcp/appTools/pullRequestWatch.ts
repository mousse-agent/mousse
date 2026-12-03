import { pullRequestOf } from '../../../../shared/bots/personal/wakes'
import { MAX_CONSECUTIVE_REMARK_WAKES } from '../../../git/pullRequestWatch'
import { PullRequestWatchError, type PullRequestWatchService } from '../../../git/PullRequestWatchService'
import type { AppToolHost } from './host'
import { json, type MousseTool, type ToolCallContext, type ToolOutcome } from './types'

export const PULL_REQUEST_WATCH_TOOL_NAMES = ['watch_pull_request', 'unwatch_pull_request'] as const

const error = (text: string): ToolOutcome => ({ text, isError: true })

function threadOf(ctx: ToolCallContext): string {
  return ctx.transport === 'mcp' ? ctx.caller.threadId : ctx.turn.threadId
}

/**
 * `watch_pull_request` and `unwatch_pull_request`: a continuous daemon pull request watch for a thread's agent
 * (`PullRequestWatchService` in `wake` mode). Hidden from personal bots and subagents (subagents finish and report to
 * their parent instead of owning a pull request watch).
 */
export function pullRequestWatchTools(host: AppToolHost): MousseTool[] {
  if (!host.pullRequestWatch) return []
  const service = (): PullRequestWatchService | undefined => host.pullRequestWatch?.()
  const listed = (listing: { botRole?: unknown; subagent?: boolean }): boolean =>
    !listing.botRole && !listing.subagent && Boolean(service())
  const available = (turn: { subagent?: boolean }): true | string => {
    if (turn.subagent) return 'Subagents cannot watch pull requests: finish your task and report back to your parent thread instead.'
    return service() ? true : 'Pull request watching is not available here.'
  }
  return [
    {
      name: 'watch_pull_request',
      description: [
        'Continuously watch an open pull request for this thread, linking it if needed.',
        'Mousse wakes this thread (<mousse_notice kind="thread_wake">) on failed checks, all checks passing, new or edited reviews and PR comments from others (including review bots that edit a summary comment, skipping review-triggered acknowledgement replies), merge conflicts, and once on merge or close.',
        'Handle existing comments first: only changes after the watch starts wake you.',
        'After calling this, end your turn. The watch stays on across wakes and restarts until you call unwatch_pull_request, the PR merges or closes, the thread is stopped or archived, or ' +
          `${MAX_CONSECUTIVE_REMARK_WAKES} comment/review-only updates occur in a row.`,
        'Pass pr as "owner/repo#12" or its GitHub URL, or omit it to watch the PR already linked to this thread (or open for its branch).'
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          pr: {
            type: 'string',
            description: 'Optional pull request as "owner/repo#12" or its GitHub URL. Omit to watch this thread\'s linked PR or current branch\'s PR.'
          }
        }
      },
      access: 'actsAsCaller',
      class: 'mutation',
      listed,
      available,
      describe: () => 'Watch a pull request',
      handler: async (args, ctx) => {
        const watch = service()
        if (!watch) return error('Pull request watching is not available here.')
        let pr: { repo: string; number: number } | undefined
        if (args.pr !== undefined) {
          const parsed = pullRequestOf(args.pr)
          if (!parsed) return error('pr must be a GitHub pull request as "owner/repo#12" or its URL.')
          pr = parsed
        }
        try {
          const result = await watch.startAgentWatch(threadOf(ctx), pr)
          if (!result.watching) {
            return json({
              ...result,
              next: `This PR is already ${result.state}, so there is nothing to watch. Report that and end your turn.`
            })
          }
          const next = result.checks === 'passing'
            ? 'Checks already pass on this head, so no wake will come for them. The watch stays on and wakes you on later changes.'
            : 'End your turn now; Mousse will wake this thread when the pull request changes. Call unwatch_pull_request when handing the work back to the user.'
          return json({ ...result, next })
        } catch (failure) {
          if (failure instanceof PullRequestWatchError) return error(failure.message)
          throw failure
        }
      }
    },
    {
      name: 'unwatch_pull_request',
      description: 'Stop this thread\'s continuous pull request watch. The pull request stays linked to the thread.',
      inputSchema: { type: 'object', properties: {} },
      access: 'actsAsCaller',
      class: 'mutation',
      listed,
      available,
      describe: () => 'Stop watching a pull request',
      handler: (_args, ctx) => {
        const watch = service()
        if (!watch) return error('Pull request watching is not available here.')
        return json(watch.stopAgentWatch(threadOf(ctx)))
      }
    }
  ]
}
