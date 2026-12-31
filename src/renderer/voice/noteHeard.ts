import type { HeardPart } from '../../shared/heardReply'
import type { VoiceConversation } from '../../shared/microphone'
import type { VoiceAsk, VoiceValues } from '../../shared/voiceAsk'
import { createPersonalBotsClient } from '../services/personalBotsClient'

/** Tells the computer a thread or bot is on what was not heard of its replies (`HeardPart`). */
export async function noteHeard(conversation: VoiceConversation, parts: HeardPart[]): Promise<void> {
  const { platformRequest } = window.mousse
  if ('botId' in conversation) await createPersonalBotsClient(platformRequest).noteHeard(conversation.botId, parts)
  else await platformRequest.request('threads.noteHeard', { threadId: conversation.threadId, parts })
}

/** Answers what an agent's voice tool asked the voice chat here (`voice.ask`), at the computer that asked. */
export async function answerVoiceAsk(ask: VoiceAsk, values: VoiceValues): Promise<void> {
  const { platformRequest } = window.mousse
  if ('botId' in ask) await createPersonalBotsClient(platformRequest).voiceAnswer(ask.botId, ask.askId, values)
  else await platformRequest.request('threads.voiceAnswer', { threadId: ask.threadId, askId: ask.askId, values })
}
