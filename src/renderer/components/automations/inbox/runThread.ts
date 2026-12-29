// From an automation to where it is talked to: the thread its run went on in, or its bot's chat.
import type { AutomationItem } from '../../../../shared/automations'
import type { InboxRun } from '../../../../shared/automationInbox'
import { closeRailPages } from '../../../lib/railPages'
import { createAndSelectProjectThread, createAndSelectThread, selectThread } from '../../../lib/threadActions'
import { useAppStore } from '../../../stores/appStore'
import { useChatsStore } from '../../../stores/chatsStore'

/** Opens the run's thread with its message box ready, or its bot's chat. */
export async function continueRun(run: Pick<InboxRun, 'threadId' | 'botId'>): Promise<void> {
  if (run.botId) {
    closeRailPages()
    await useChatsStore.getState().openBot(run.botId)
  } else if (run.threadId) {
    await selectThread(run.threadId, { newChat: true })
  }
}

/** The bot whose chat a run goes on in, by name; undefined for a run with a thread of its own. */
export function runBotName(run: InboxRun, item: AutomationItem | undefined): string | undefined {
  if (!run.botId) return undefined
  return item?.who.kind === 'bot' ? item.who.name : 'the bot'
}

/**
 * New automation: an ordinary new thread whose message starts with what to make, for the person to finish and send. Its
 * agent writes the draft, which shows there and on the Automations page. `prompt`: words to run again (Repeat this…).
 */
export async function startAutomation({ prompt = '', projectId }: { prompt?: string; projectId?: string } = {}): Promise<void> {
  await (projectId ? createAndSelectProjectThread(projectId) : createAndSelectThread())
  const store = useAppStore.getState()
  const threadId = store.activeThreadId
  if (store.composerDrafts[threadId ?? '__blank__']?.trim()) return
  store.setComposerDraft(threadId, `New automation: ${prompt}`)
  useAppStore.setState((state) => ({ newChatFocusKey: state.newChatFocusKey + 1 }))
}
