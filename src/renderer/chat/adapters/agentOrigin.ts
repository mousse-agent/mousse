import type { UIMessage } from 'ai'
import type { AgentOrigin } from '../../../shared/types'

/**
 * The agent or bot that sent this message, from the origin stored with it (never from its text); undefined for anyone
 * else. A sender is a thread of this computer (`threadId`) or an agent on another of the user's computers (`from`). Its
 * message is a small row (`AgentMessageRow`) that names the sender and offers Copy of its words, never Edit.
 */
export function agentOriginOfMessage(message: Pick<UIMessage, 'metadata'>): AgentOrigin | undefined {
  const origin = (message.metadata as { origin?: AgentOrigin } | undefined)?.origin
  if (origin?.kind !== 'agent') return undefined
  return typeof origin.threadId === 'string' || (typeof origin.from === 'object' && origin.from !== null) ? origin : undefined
}
