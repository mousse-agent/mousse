import { memo, useMemo, type ReactNode } from 'react'
import type { AgentOrigin, QueuedMessage } from '../../shared/types'
import { ArrowTurnForward, Trash2 } from '../lib/icons'
import { mousseToUIMessages } from '../chat/adapters/mousseToUI'
import { AgentMessageGroup } from '../chat/components/agent-elements/agent-message-row'
import { UserMessage } from '../chat/components/agent-elements/user-message'
import { formatMessageTime } from '../chat/components/agent-elements/utils/message-time'
import { isOptimisticQueueItem, type ThreadQueue } from '../hooks/useThreadQueue'

type AgentItem = QueuedMessage & { origin: AgentOrigin }

/** Whether another thread's agent queued it: it waits above the person's own messages as a small row. */
export const isAgentItem = (item: QueuedMessage): item is AgentItem => item.origin?.kind === 'agent'

/** The whole queue's order for a new `order` of the person's messages: the agents' ones keep their places. */
export function queueOrderWith(all: readonly QueuedMessage[], order: readonly string[]): string[] {
  let next = 0
  return all.flatMap((item) => (isAgentItem(item) ? item.id : isOptimisticQueueItem(item) ? [] : order[next++] ?? []))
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
 * What other agents sent and still waits, above the person's queued messages and apart from them: each the small row it
 * will be once it is sent, with Send now and Remove at its end, and several behind one row that opens on them. However
 * many there are, they take one line and push none of the person's messages out of view.
 */
export function QueuedAgentMessages({ items, queue, sendLabel, state }: {
  items: readonly AgentItem[]
  queue: Pick<ThreadQueue, 'busyIds' | 'steer' | 'remove'>
  sendLabel: (item: QueuedMessage) => string
  /** "Queued", when none of the person's messages below says it. */
  state?: ReactNode
}) {
  if (items.length === 0) return null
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
      {state}
    </div>
  )
}
