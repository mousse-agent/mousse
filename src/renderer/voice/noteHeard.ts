import type { HeardPart } from '../../shared/heardReply'
import type { VoiceConversation } from '../../shared/microphone'
import { createPersonalBotsClient } from '../services/personalBotsClient'

/** Tells the computer a thread or bot is on what was not heard of its replies (`HeardPart`). */
export async function noteHeard(conversation: VoiceConversation, parts: HeardPart[]): Promise<void> {
  const { platformRequest } = window.mousse
  if ('botId' in conversation) await createPersonalBotsClient(platformRequest).noteHeard(conversation.botId, parts)
  else await platformRequest.request('threads.noteHeard', { threadId: conversation.threadId, parts })
}
