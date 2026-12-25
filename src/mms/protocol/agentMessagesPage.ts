import { ROUTED_AGENT_READ } from '../../shared/bridge/routed'
import { hasReadableMessage, messageRows, textOffsetProblem, type TranscriptMessage } from '../run/mcp/appTools/messageRows'
import { DomainRpcError } from './domainRegistry'
import { asBoundedInt, asOptionalBoundedInt } from './validators'

/** At most this many messages in one page (an agent's `thread_read` asks for up to 200). */
const AGENT_MESSAGES_PAGE_MAX = 200

/**
 * `thread.messages` with `index` (issue #1160): the page an agent's `thread_read` on another computer shows, built here
 * from `all` as for this computer's own agents (`messageRows`). Each message's text is cut to `textMax` characters (the
 * first from `textOffset`) and the rows stop once they pass the page's bytes, so only what the tool can return crosses.
 * The text goes as `content`, so the router names the references in it the way the reader's computer does.
 */
export function agentMessagesPage(all: readonly TranscriptMessage[], p: Record<string, unknown>): { messages: Array<Record<string, unknown>>; total: number; hasMore: boolean } {
  if (p.before !== undefined || p.after !== undefined) throw new DomainRpcError('invalid_params', 'index pages without before or after.')
  const index = asBoundedInt(p.index, 'index', { min: 0, max: Number.MAX_SAFE_INTEGER })
  const limit = asOptionalBoundedInt(p.limit, 'limit', { min: 1, max: AGENT_MESSAGES_PAGE_MAX }) ?? 50
  const textOffset = asOptionalBoundedInt(p.textOffset, 'textOffset', { min: 0, max: Number.MAX_SAFE_INTEGER }) ?? 0
  const textMax = asOptionalBoundedInt(p.textMax, 'textMax', { min: 1, max: ROUTED_AGENT_READ.textMax }) ?? ROUTED_AGENT_READ.textMax
  const problem = textOffsetProblem(all, index, textOffset)
  if (problem) throw new DomainRpcError('invalid_params', problem)
  const messages: Array<Record<string, unknown>> = []
  let bytes = 0
  let hasMore = false
  for (const { text, ...row } of messageRows(all, { afterIndex: index, limit, textOffset, maxChars: textMax })) {
    const shown = { ...row, content: text }
    bytes += Buffer.byteLength(JSON.stringify(shown), 'utf8')
    if (messages.length > 0 && bytes > ROUTED_AGENT_READ.pageBytes) {
      hasMore = true
      break
    }
    messages.push(shown)
  }
  if (!hasMore && messages.length === limit && messages.length > 0) {
    hasMore = hasReadableMessage(all, (messages.at(-1)!.index as number) + 1)
  }
  return { messages, total: all.length, hasMore }
}
