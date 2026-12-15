import type { Thread } from '../../shared/types'
import { parseThreadLink } from '../../shared/threadLink'
import type { ParsedArgs } from '../parseArgs'
import { exitWithError, writeOutput } from '../output'
import { closeMmsContext, openMms } from '../mmsContext'
import { THREADS_HELP } from '../help'

/**
 * `mousse-cli threads get <thread>`: one thread, named by its reference (`cmp_<computer>:<id>`), its link, or its id
 * here. A reference to another computer's thread is read there; one that can't be opened says why, as a window does.
 */
export async function runThreads(args: ParsedArgs): Promise<void> {
  const { globals, subcommand, positional } = args
  if (!subcommand || subcommand === 'help' || globals.help) {
    process.stdout.write(THREADS_HELP)
    return
  }
  if (subcommand !== 'get') exitWithError(`Unknown threads command: ${subcommand}`, globals.mode)
  const given = positional[0]?.trim()
  if (!given) exitWithError('threads get requires a thread: its reference, link or id.', globals.mode)
  const threadId = parseThreadLink(given) ?? given
  const ctx = await openMms(globals)
  try {
    const { thread } = await ctx.client.request<{ thread: Thread }>('threads.get', { threadId })
    writeOutput(globals.mode, thread, (data) => {
      const row = data as Thread
      return [`${row.name || 'Untitled'}`, `ID: ${row.id}`, ...(row.archivedAt ? [`Archived: ${row.archivedAt}`] : [])].join('\n')
    })
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : 'The thread could not be read.'
    exitWithError(message, globals.mode)
  } finally {
    await closeMmsContext(ctx)
  }
}
