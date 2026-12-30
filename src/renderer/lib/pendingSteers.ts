import type { ChatMessage, QueuedMessage, TurnState } from '../../shared/types'

const isSendingCopy = (message: ChatMessage): boolean => message.id.startsWith('optimistic:')

/**
 * `messages` split where the copies of steers still on their way from this window begin, those copies last. A send
 * waits for the one before it, so a steer the thread's computer has (listed, or read by the turn) was sent before any
 * copy left here. Its time says nothing about that: it is when the turn read it, by that computer's clock.
 */
function splitSending(messages: ChatMessage[]): { settled: ChatMessage[]; sending: ChatMessage[] } {
  const first = messages.findIndex((message) => message.steered && isSendingCopy(message))
  if (first < 0) return { settled: messages, sending: [] }
  // A prompt still on its way after the first of them was sent after it, and stays there.
  const sending = messages.filter((message, index) => index >= first && message.role === 'user' && isSendingCopy(message))
  return { settled: messages.filter((message) => !sending.includes(message)), sending }
}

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
 * (`waiting`), one it holds back for a stated reason (`held`: `TurnState.steerWait` names it), one the agent has and has not answered yet (`taken`: it is in its place, and what the agent does now comes
 * after it), or a message whose delivery is uncertain (`uncertain`). Its id is the queued message's, which is also the
 * id of the row the service writes once the turn reads it, so the row replaces it in place.
 */
export type SteerRowState = 'waiting' | 'held' | 'taken' | 'uncertain'
export type QueuedSteerRow = ChatMessage & { steerState: SteerRowState }

/** Whether a transcript row is a queued message shown before the turn read it (`withPendingSteers`). */
export function steerStateOf(message: ChatMessage): QueuedSteerRow['steerState'] | undefined {
  return (message as Partial<QueuedSteerRow>).steerState
}

/**
 * The transcript with the live turn's waiting steers, and the messages whose delivery is uncertain, at the tail of the
 * reply, as the steered messages they are. One whose own row (the same id) is in the transcript already is not shown
 * twice. Those the agent has (`taken`, their ids) come before those that wait; `held` are the ids the turn says why it holds. Steers still on their way from this window come after them all (`splitSending`). The same array when nothing
 * changes.
 */
export function withPendingSteers(messages: ChatMessage[], steers: readonly QueuedMessage[], uncertain: readonly QueuedMessage[] = [], taken: readonly string[] = [], held: readonly string[] = []): ChatMessage[] {
  const { settled, sending } = splitSending(messages)
  const inOrder = (): ChatMessage[] => (sending.length && messages[settled.length] !== sending[0] ? [...settled, ...sending] : messages)
  if (steers.length === 0 && uncertain.length === 0) return inOrder()
  const shown = new Set(messages.map((message) => message.id))
  const has = (item: QueuedMessage): boolean => taken.includes(item.id)
  const pending = [
    ...steers.filter(has).map((item) => ({ item, kind: 'taken' as const })),
    ...steers.filter((item) => !has(item)).map((item) => ({ item, kind: held.includes(item.id) ? 'held' as const : 'waiting' as const })),
    ...uncertain.map((item) => ({ item, kind: 'uncertain' as const }))
  ].filter(({ item }) => !shown.has(item.id) && (item.content.trim() || item.images?.length))
  if (pending.length === 0) return inOrder()
  // After every row, whatever the clocks: the service writes a steer's row last in the turn, once it is read.
  let last = settled.reduce((latest, message) => Math.max(latest, Date.parse(message.timestamp) || 0), 0)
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
  return [...settled, ...rows, ...sending]
}
