import { memo, useMemo, type ReactNode } from 'react'
import { isPersonsReviewQuestion } from '../../shared/agentMessageWords'
import type { AgentOrigin, QueuedMessage } from '../../shared/types'
import { ArrowTurnForward, Trash2 } from '../lib/icons'
import { mousseToUIMessages } from '../chat/adapters/mousseToUI'
import { AgentMessageGroup } from '../chat/components/agent-elements/agent-message-row'
import { UserMessage } from '../chat/components/agent-elements/user-message'
import { formatMessageTime } from '../chat/components/agent-elements/utils/message-time'
import { isOptimisticQueueItem, type ThreadQueue } from '../hooks/useThreadQueue'

/** A held message whose conversation changed since (an edited prompt, another version, Undo, /clear): no reply sends it. */
export const HELD_FOR_CHANGED_HISTORY_LABEL = 'Not sent: the conversation changed'
export const HELD_FOR_CHANGED_HISTORY_TITLE = 'Sends only when you send it. You can also edit or remove it'

type AgentItem = QueuedMessage & { origin: AgentOrigin }

/** Whether another thread's agent queued it: it waits as a small row, not as a bubble of the person's (a review's question is theirs). */
export const isAgentItem = (item: QueuedMessage): item is AgentItem => item.origin?.kind === 'agent' && !isPersonsReviewQuestion(item.content, item.origin)

/** The whole queue's order for a new `order` of the person's messages: the agents' ones keep their places. */
export function queueOrderWith(all: readonly QueuedMessage[], order: readonly string[]): string[] {
  let next = 0
  return all.flatMap((item) => (isAgentItem(item) ? item.id : isOptimisticQueueItem(item) ? [] : order[next++] ?? []))
}

/** The queue as it runs: the person's messages, each with the agents' ones right before it, and those behind them all. */
export interface QueueByPerson {
  /** Ahead of every message of the person's. */
  first: AgentItem[]
  /** Between two of the person's messages, by the id of the one that follows. */
  before: Map<string, AgentItem[]>
  /** Behind the person's last message. */
  last: AgentItem[]
}

/** Where the agents' messages of `items` (in the queue's order) stand among the person's. */
export function queueByPerson(items: readonly QueuedMessage[]): QueueByPerson {
  const before = new Map<string, AgentItem[]>()
  let first: AgentItem[] | undefined
  let waiting: AgentItem[] = []
  for (const item of items) {
    if (isAgentItem(item)) waiting.push(item)
    else {
      if (!first) first = waiting
      else if (waiting.length) before.set(item.id, waiting)
      waiting = []
    }
  }
  return first ? { first, before, last: waiting } : { first: waiting, before, last: [] }
}

/** The message as its row in the conversation: the same one it has once it is sent. */
const Message = memo(function Message({ item }: { item: AgentItem }) {
  const message = useMemo(
    () => mousseToUIMessages([{ id: `queued:${item.id}`, role: 'user', content: item.content, timestamp: item.enqueuedAt, images: item.images, origin: item.origin }])[0],
    [item.id, item.content, item.enqueuedAt, item.images, item.origin]
  )
  return message ? <UserMessage message={message} /> : null
})

/**
 * What other agents sent and still waits, at its place in the queue: each the small row it will be once it is sent, with
 * Send now and Remove at its end, and several in a row behind one that opens on them. They go first, ahead of the
 * person's messages, unless the agent asked to wait its turn or the person moved them.
 */
export function QueuedAgentMessages({ items, queue, sendLabel, state }: {
  items: readonly AgentItem[]
  queue: Pick<ThreadQueue, 'busyIds' | 'steer' | 'remove'>
  sendLabel: (item: QueuedMessage) => string
  /** "Queued", when none of the person's messages below says it. Messages held since the conversation changed say that. */
  state?: ReactNode
}) {
  if (items.length === 0) return null
  const held = items.filter((item) => item.heldForChangedHistory).length
  const rows = items.map((item) => {
    const busy = Boolean(queue.busyIds[item.id])
    const queuedAt = formatMessageTime(item.enqueuedAt)
    const send = sendLabel(item)
    return (
      <div key={item.id} role="listitem" className="queued-agent-message" data-queued-id={item.id}>
        <Message item={item} />
        <span className="queued-message-actions">
          {queuedAt && <span>{queuedAt}</span>}
          {/* The second click of a double click must not send the message that moved under the pointer. */}
          <button type="button" className="queued-message-btn queued-message-send" title={send} aria-label={send} disabled={busy || item.intent === 'steer'} onClick={(event) => { if (event.detail <= 1) void queue.steer(item.id) }}>
            <ArrowTurnForward size={14} strokeWidth={1.8} />
          </button>
          <button type="button" className="queued-message-btn" title="Remove" aria-label="Remove queued message" disabled={busy} onClick={() => void queue.remove(item.id)}>
            <Trash2 size={14} strokeWidth={1.8} />
          </button>
        </span>
      </div>
    )
  })
  return (
    <div className="queued-agent-messages">
      <div role="list" aria-label="Waiting messages from agents">
        {rows.length === 1 ? rows : (
          <AgentMessageGroup messageIds={items.map((item) => `queued:${item.id}`)} origins={items.map((item) => item.origin)}>{rows}</AgentMessageGroup>
        )}
      </div>
      {held > 0
        ? <span className="queued-message-state" title={HELD_FOR_CHANGED_HISTORY_TITLE}>{held === items.length ? HELD_FOR_CHANGED_HISTORY_LABEL : `${held} not sent: the conversation changed`}</span>
        : state}
    </div>
  )
}
