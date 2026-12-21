import type { ChatMessage, QueuedMessage, TurnState } from '../../shared/types'
import { withoutLandedCopies } from '../stores/appStore'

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
 * The transcript with the live turn's waiting steers, and the messages whose delivery is uncertain, at the tail of the
 * reply, as the steered messages they are. One whose own row (the same id) is in the transcript already is not shown
 * twice. The same array when there is nothing to show.
 */
export function withPendingSteers(messages: ChatMessage[], steers: readonly QueuedMessage[], uncertain: readonly QueuedMessage[] = []): ChatMessage[] {
  if (steers.length === 0 && uncertain.length === 0) return messages
  const shown = new Set(messages.map((message) => message.id))
  const pending = [
    ...steers.map((item) => ({ item, kind: 'waiting' as const })),
    ...uncertain.map((item) => ({ item, kind: 'uncertain' as const }))
  ].filter(({ item }) => !shown.has(item.id) && (item.content.trim() || item.images?.length))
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
      steerState: kind
    }
  })
  // The service can list a Steer before the reply reads it. Its queue row replaces the copy shown at the click.
  const previews = messages.filter((message) => message.steered && message.id.startsWith('optimistic:'))
  if (!previews.length) return [...messages, ...rows]
  const remaining = new Set(withoutLandedCopies(previews, rows.filter((row) => row.steerState === 'waiting')))
  const replaced = new Set(previews.filter((message) => !remaining.has(message)))
  return [...messages.filter((message) => !replaced.has(message)), ...rows]
}
