import type { ChatMessage, QueuedMessage, TurnState } from '../../shared/types'

/**
 * Whether the thread's turn runs and takes a steer now: its prompt is in the transcript, so a steer joins its reply. Not
 * while it is still being set up (`queued`), nor once its provider has finished (`finalizing`): the message then goes
 * into the next turn that runs.
 */
export function turnTakesSteer(state: Pick<TurnState, 'phase' | 'turnId'> | undefined): boolean {
  if (!state) return false
  return state.phase === 'thinking' || state.phase === 'streaming' || state.phase === 'tool_running' || (state.phase === 'awaiting_input' && Boolean(state.turnId))
}

/**
 * A queued message the transcript shows in the live reply before the turn reads it: a steer the turn has not read yet
 * (`waiting`), or a message whose delivery is uncertain (`uncertain`). Its id is the queued message's, which is also the
 * id of the row the service writes once the turn reads it, so the row replaces it in place.
 */
export type QueuedSteerRow = ChatMessage & { steerState: 'waiting' | 'uncertain' }

/** Whether a transcript row is a queued message shown before the turn read it (`withPendingSteers`). */
export function steerStateOf(message: ChatMessage): QueuedSteerRow['steerState'] | undefined {
  return (message as Partial<QueuedSteerRow>).steerState
}

/**
 * A notice Mousse wrote for the agent (`<mousse_notice …>`) with nothing structured to show it by: shown as nothing,
 * never as its markup. Another agent's message (`<mousse_message …>`) still shows, in that agent's words.
 */
function bareNotice(item: QueuedMessage): boolean {
  return !item.subagentNotice?.length && !item.settleNotice?.length && /^<mousse_notice(?![\w-])/.test(item.content.trimStart())
}

/**
 * The transcript with the live turn's waiting steers, and the messages whose delivery is uncertain, at the tail of the
 * reply, as the steered messages they are. One whose own row (the same id) is in the transcript already is not shown
 * twice. A notice shows as its delivered row does (`subagentNotice`, `settleNotice`), or not at all. The same array
 * when there is nothing to show.
 */
export function withPendingSteers(messages: ChatMessage[], steers: readonly QueuedMessage[], uncertain: readonly QueuedMessage[] = []): ChatMessage[] {
  if (steers.length === 0 && uncertain.length === 0) return messages
  const shown = new Set(messages.map((message) => message.id))
  const pending = [
    ...steers.map((item) => ({ item, kind: 'waiting' as const })),
    ...uncertain.map((item) => ({ item, kind: 'uncertain' as const }))
  ].filter(({ item }) => !shown.has(item.id) && (item.content.trim() || item.images?.length) && !bareNotice(item))
  if (pending.length === 0) return messages
  // After every row, whatever the clocks: the service writes a steer's row last in the turn, once it is read.
  let last = messages.reduce((latest, message) => Math.max(latest, Date.parse(message.timestamp) || 0), 0)
  const rows = pending.map(({ item, kind }): QueuedSteerRow => {
    last = Math.max(last + 1, Date.parse(item.enqueuedAt) || 0)
    return {
      id: item.id,
      role: 'user',
      content: item.content.trim(),
      timestamp: new Date(last).toISOString(),
      steered: true,
      ...(item.images?.length ? { images: item.images } : {}),
      ...(item.origin?.kind === 'agent' ? { origin: item.origin } : {}),
      // What the row the service writes once the turn reads it carries (`consumeSteers`): a notice shows as that row
      // shows it (a subagent's result as its notice, a person's answer not at all), never as its markup.
      ...(item.subagentNotice?.length ? { subagentNotice: item.subagentNotice } : {}),
      ...(item.settleNotice?.length ? { settleNotice: item.settleNotice } : {}),
      steerState: kind
    }
  })
  return [...messages, ...rows]
}
