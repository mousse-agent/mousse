import { inboxShowsThread, useInboxShowsThread, useInboxStore } from '../components/automations/inbox/inboxStore'
import { botThreadShownNow, useShownBotThread } from './botThread'
import { useAppStore } from '../stores/appStore'

/**
 * Whether the app panel (files, browser, terminal…) has a place on screen. App.tsx lays it out beside a thread's
 * conversation, including a run shown by Automations or a subagent beside a thread in Chats.
 */
export function mainAreaAvailable(): boolean {
  const app = useAppStore.getState()
  return app.sidebarMode !== 'chats' || (app.scheduledOpen && inboxShowsThread(useInboxStore.getState())) ||
    (app.mainView === 'subagent' && botThreadShownNow())
}

export function useMainAreaAvailable(): boolean {
  const inboxThread = useInboxShowsThread()
  const botThread = useShownBotThread()
  return useAppStore((s) => s.sidebarMode !== 'chats' || (s.scheduledOpen && inboxThread) ||
    (s.mainView === 'subagent' && botThread !== null))
}

/**
 * Whether the open thread's conversation is on screen: outside Chats, as a run shown by Automations, or as a bot's
 * thread in its chat pane. In Chats otherwise (a bot's or a chat's own pane) `activeThreadId` still names the thread
 * last opened, which is not shown.
 */
export function openThreadShown(): boolean {
  const app = useAppStore.getState()
  return app.sidebarMode !== 'chats' || (app.scheduledOpen && inboxShowsThread(useInboxStore.getState())) || botThreadShownNow()
}
