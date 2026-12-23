import type { OpenQuestionCloseReason, OpenQuestionRecord } from '../run/OpenQuestions'
import type { UserQuestionService } from '../orchestrator/UserQuestionService'
import type { AgentBrowser, AgentBrowserOptions, AgentBrowserParkedAsk } from './AgentBrowser'

/**
 * A step an ordinary thread's agent asks a person to do in its browser (`browser_request_human`), kept as one of the
 * thread's open questions: the turn ends, and the answer starts the next one. The card and the tab end together:
 *
 * | the request is           | because                                        | the tab                        | the agent gets                       |
 * |--------------------------|------------------------------------------------|--------------------------------|--------------------------------------|
 * | open                     | the agent asked                                | waits, whoever holds it        | told to end its turn                 |
 * | answered                 | Done or own words on the card, or the tab was handed back | free for the agent  | the answer, once: observe, then go on |
 * | dismissed                | the person skipped it                          | free, or still the person's    | told it was not done                 |
 * | withdrawn                | the agent took it back                         | free, or still the person's    | nothing more                         |
 * | closed (stop, archive, delete) | the thread stopped                       | free, or still the person's    | nothing                              |
 * | closed (`tab_closed`)    | the tab closed, by itself or by a person       | gone                           | told once: it may be done; look and go on |
 * | closed (`restarted`)     | Mousse closed or restarted                     | gone                           | nothing; the thread says why         |
 */
export function threadBrowserAsks(deps: {
  questions: UserQuestionService
  browser(): AgentBrowser | undefined
  /** Whether the app that shows the tabs is still connected. */
  hostAttached(): boolean
  /** The person did the step at the tab itself. */
  answer(record: OpenQuestionRecord): void
  /** Closes requests nothing would act on any more, and says so in the thread. */
  close(threadId: string, reason: OpenQuestionCloseReason, only: readonly OpenQuestionRecord[]): void
}): { park(ask: AgentBrowserParkedAsk): string; ended: NonNullable<AgentBrowserOptions['onParkedAskEnded']> } {
  const { questions } = deps
  questions.on('cleared', ({ requestId }: { requestId: string }) => {
    const record = questions.openQuestionStore?.get(requestId)
    const tabId = record?.questions[0]?.browser?.tabId
    if (tabId) deps.browser()?.endParkedAsk(tabId, requestId, record.status === 'answered')
  })
  return {
    // Only the agent's own words: the page's title, address and text stay out of the card.
    park: (ask) => questions.ask([{
      id: 'step',
      prompt: ask.reason,
      // The one answer the card offers; anything else a person says there is their own words.
      options: [{ id: 'done', label: 'Done' }],
      browser: { tabId: ask.tabId }
    }], ask.threadId, ask.runId),
    ended: ({ askId, outcome }) => {
      const record = questions.openQuestionStore?.get(askId)
      if (record?.status !== 'open') return
      if (outcome === 'resumed') deps.answer(record)
      // Every tab goes at once when Mousse stops or its window does; that is not a tab someone closed.
      else deps.close(record.threadId, deps.hostAttached() ? 'tab_closed' : 'restarted', [record])
    }
  }
}
