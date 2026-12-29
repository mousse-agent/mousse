import { modelFacingReplyText } from '../../shared/applets'
import type { InboxRun, RunAnswer } from '../../shared/automationInbox'
import { handedFilesOf } from '../../shared/handedFiles'
import type { ChatMessage } from '../../shared/types'
import { isSilentOutput } from '../scheduled/computeNextRun'

/**
 * What an ended run said and made: the last reply of its turn, with the files that reply hands over. A thread can hold
 * many runs and the person's own messages, so the run's turn picks the reply. A bot's run, whose turns the ledger does
 * not keep, is read by its time instead; any other run without a turn failed before it had one, and said nothing.
 * `earlier` gives the messages before one, newest page first; undefined when there are none.
 */
export async function runAnswer(
  run: Pick<InboxRun, 'startedAt' | 'endedAt' | 'botId'> & { turnId?: string },
  earlier: (before?: string) => Promise<ChatMessage[] | undefined>
): Promise<RunAnswer> {
  if (!run.endedAt || (!run.turnId && !run.botId)) return {}
  const from = Date.parse(run.startedAt)
  const to = Date.parse(run.endedAt)
  let before: string | undefined
  for (;;) {
    const messages = await earlier(before)
    if (!messages?.length || messages[0]!.id === before) return {}
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]!
      const at = Date.parse(message.timestamp)
      if (at < from) return {}
      if (message.role !== 'assistant' || message.kind || message.hidden) continue
      if (run.turnId ? message.turnId !== run.turnId : at > to) continue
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
}
