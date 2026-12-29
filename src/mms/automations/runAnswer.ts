import { modelFacingReplyText } from '../../shared/applets'
import type { InboxRun, RunAnswer } from '../../shared/automationInbox'
import { handedFilesOf } from '../../shared/handedFiles'
import type { ChatMessage } from '../../shared/types'
import { isSilentOutput } from '../scheduled/computeNextRun'

/** How far back a long thread is searched for a run's reply, in pages. */
const MAX_PAGES = 40

/**
 * What an ended run said and made: the last reply its thread got while the run went, with the files that reply hands
 * over. A thread can hold many runs and the person's own messages, so the run's time picks the reply. `earlier` gives
 * the messages before one, newest page first; undefined when there are none.
 */
export async function runAnswer(
  run: Pick<InboxRun, 'startedAt' | 'endedAt'>,
  earlier: (before?: string) => Promise<ChatMessage[] | undefined>
): Promise<RunAnswer> {
  if (!run.endedAt) return {}
  const from = Date.parse(run.startedAt)
  const to = Date.parse(run.endedAt)
  let before: string | undefined
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const messages = await earlier(before)
    if (!messages?.length) return {}
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]!
      const at = Date.parse(message.timestamp)
      if (at < from) return {}
      if (at > to || message.role !== 'assistant' || message.kind || message.hidden) continue
      const text = modelFacingReplyText(message).trim()
      const files = handedFilesOf(message.handedFiles)
      if (!text && !files.length) continue
      // One that ended with nothing new said so in words for Mousse, not for the person.
      const silent = isSilentOutput(text)
      if (silent && !files.length) return {}
      return { messageId: message.id, ...(text && !silent ? { text } : {}), ...(files.length ? { files } : {}) }
    }
    before = messages[0]!.id
  }
  return {}
}
