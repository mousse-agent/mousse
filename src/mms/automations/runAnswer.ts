import { modelFacingReplyText } from '../../shared/applets'
import type { InboxRun, RunAnswer } from '../../shared/automationInbox'
import { handedFilesOf } from '../../shared/handedFiles'
import type { ChatMessage } from '../../shared/types'
import { isSilentOutput } from '../scheduled/computeNextRun'

/** What a message of the thread says to the person and the files it hands over; undefined for none. */
function saidBy(message: ChatMessage): RunAnswer | undefined {
  if (message.role !== 'assistant' || message.kind || message.hidden) return undefined
  const text = modelFacingReplyText(message).trim()
  const files = handedFilesOf(message.handedFiles)
  if (!text && !files.length) return undefined
  // One that ended with nothing new said so in words for Mousse, not for the person.
  const silent = isSilentOutput(text)
  if (silent && !files.length) return {}
  return { messageId: message.id, ...(text && !silent ? { text } : {}), ...(files.length ? { files } : {}) }
}

/**
 * What an ended run said and made: the last reply of its newest turn that has one. `turns` are the run's own and those
 * its answers started. A thread can hold many runs and the person's own messages, and not every reply names its turn,
 * so the message that opened a turn tells whose the replies after it are. A bot's, a saved agent's and a workflow's
 * runs have no turn here: theirs is the last reply while they went. `read` gives a page of the thread, the newest first.
 */
export async function runAnswer(
  run: Pick<InboxRun, 'startedAt' | 'endedAt' | 'state' | 'botId'>,
  turns: readonly string[],
  read: (before?: string) => Promise<{ messages: ChatMessage[]; earlier?: { before: string } } | undefined>
): Promise<RunAnswer> {
  // One that failed before it had a turn said nothing.
  if (!run.endedAt || (!turns.length && !run.botId && run.state === 'failed')) return {}
  const from = Date.parse(run.startedAt)
  const to = Date.parse(run.endedAt)
  let said: RunAnswer | undefined
  let before: string | undefined
  do {
    const page = await read(before)
    for (const message of [...(page?.messages ?? [])].reverse()) {
      const at = Date.parse(message.timestamp)
      if (at < from) return {}
      if (at > to) continue
      if (message.role !== 'user') {
        said ??= saidBy(message)
        if (said && !turns.length) return said
      } else if (!turns.length) {
        if (!run.botId && !message.steered) return {}
      } else if (message.turnId) {
        if (said && turns.includes(message.turnId)) return said
        said = undefined
      }
    }
    before = page?.earlier?.before
  } while (before)
  return {}
}
