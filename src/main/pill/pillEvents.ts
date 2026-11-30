import { bridgeProtocolEvent } from '../mms/protocolEventBridge'
import type { PresentationState } from '../mms/PresentationState'
import type { ProtocolEvent } from '../../mms/protocol/types'

const profileEvents = new Set<ProtocolEvent['type']>(['settings.changed', 'bots.changed', 'bots.activity', 'meetings.activeChanged'])
const threadEvents = new Set<ProtocolEvent['type']>([
  'thread.message', 'thread.message-updated', 'thread.messages',
  'turn.state', 'questions.pending', 'questions.cleared'
])

export function forwardPillEvent(
  event: ProtocolEvent,
  presentation: PresentationState,
  send: (channel: string, data: unknown) => void
): void {
  if (profileEvents.has(event.type)) {
    bridgeProtocolEvent(event, send, presentation)
    return
  }
  const threadId = presentation.getActiveThreadId()
  if (!threadId || event.threadId !== threadId || !threadEvents.has(event.type)) return
  // A turn.state event can also carry a snapshot of every thread's turn.
  bridgeProtocolEvent(event, (channel, data) => {
    if (channel !== 'turns:state') send(channel, data)
  }, presentation)
}
