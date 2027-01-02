import { bridgeProtocolEvent } from '../mms/protocolEventBridge'
import type { PresentationState } from '../mms/PresentationState'
import type { ProtocolEvent } from '../../mms/protocol/types'

const profileEvents = new Set<ProtocolEvent['type']>(['settings.changed', 'bots.changed', 'bots.activity', 'meetings.activeChanged', 'voice.ask', 'voiceLearning.changed'])
const threadEvents = new Set<ProtocolEvent['type']>([
  'thread.message', 'thread.message-updated', 'thread.messages',
  'turn.state', 'questions.pending', 'questions.cleared'
])
/** What of a followed bot's home thread the pill reads: its reply as it is written (`botLiveReplies.ts`). */
const homeThreadEvents = new Set<ProtocolEvent['type']>(['thread.message', 'thread.message-updated'])

/**
 * The bot whose chat the pill talks in (`pill:followBot`): its chat rows and the reply it writes (its home thread's, or
 * `bots.reply` from another computer) reach the pill while it is followed.
 */
export interface PillFollowedBot {
  botId: string
  homeThreadId?: string
}

export function forwardPillEvent(
  event: ProtocolEvent,
  presentation: PresentationState,
  send: (channel: string, data: unknown) => void,
  followed?: PillFollowedBot | null
): void {
  if (profileEvents.has(event.type)) {
    bridgeProtocolEvent(event, send, presentation)
    return
  }
  // `bots.reply`: what a bot of another computer writes, which has no home thread here.
  if (followed && (event.type === 'bots.message' || event.type === 'bots.reply') && (event.data as { botId?: unknown } | null)?.botId === followed.botId) {
    bridgeProtocolEvent(event, send, presentation)
    return
  }
  if (followed?.homeThreadId && event.threadId === followed.homeThreadId && homeThreadEvents.has(event.type)) {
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
