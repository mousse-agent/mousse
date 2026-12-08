import type { Agent } from '../../shared/types'
import type { ParsedArgs } from '../parseArgs'
import { flagBool } from '../parseArgs'
import { exitWithError, formatTable, writeOutput } from '../output'
import { closeMmsContext, openMms } from '../mmsContext'
import { AGENTS_HELP } from '../help'

export async function runAgents(args: ParsedArgs): Promise<void> {
  const { globals, subcommand, positional, flags } = args

  if (!subcommand || subcommand === 'help' || globals.help) {
    process.stdout.write(AGENTS_HELP)
    return
  }

  const ctx = await openMms(globals)
  const client = ctx.client

  try {
    switch (subcommand) {
      case 'list': {
        // A named thread needs no thread list (a large read with many threads).
        const openThreads = globals.sessionId
          ? []
          : (await client.request<{ threads: { id: string; archivedAt?: string }[] }>('threads.list')).threads.filter(
              (thread) => !thread.archivedAt
            )
        const threadId = globals.sessionId ?? (openThreads.length === 1 ? openThreads[0].id : undefined)
        if (!threadId) {
          if (openThreads.length > 1) exitWithError('agents list requires --session when multiple threads are open.', globals.mode)
          writeOutput(globals.mode, [], () => 'No agents (no open thread).')
          break
        }
        const res = await client.request<{ agents: Agent[] }>('agents.list', { threadId })
        writeOutput(globals.mode, res.agents, (data) => {
          const rows = data as Agent[]
          if (rows.length === 0) return 'No agents.'
          return formatTable([
            ['ID', 'CLI', 'STATUS', 'TASK'],
            ...rows.map((agent: Agent) => [
              agent.id.slice(0, 8),
              agent.cliType,
              agent.status,
              agent.task.slice(0, 40)
            ])
          ])
        })
        break
      }
      case 'stop': {
        const agentId = positional[0]
        if (!agentId) exitWithError('agents stop requires an agent id.', globals.mode)
        const threadId = await resolveThreadId(client, globals.sessionId)
        const res = await client.request<{ logs: string[] }>('agents.stop', {
          threadId,
          agentId,
          merge: flagBool(flags, 'merge')
        })
        writeOutput(globals.mode, res, (data) => (data as { logs: string[] }).logs.join('\n'))
        break
      }
      default:
        exitWithError(`Unknown agents subcommand: ${subcommand}`, globals.mode)
    }
  } finally {
    await closeMmsContext(ctx)
  }
}

async function resolveThreadId(
  client: { request<T>(method: string, params?: unknown): Promise<T> },
  requestedThreadId?: string
): Promise<string> {
  if (requestedThreadId) return requestedThreadId
  const res = await client.request<{ threads: { id: string; archivedAt?: string }[] }>('threads.list')
  const open = res.threads.filter((thread) => !thread.archivedAt)
  if (open.length !== 1) throw new Error(`--session is required when ${open.length} open threads are available.`)
  return open[0].id
}
