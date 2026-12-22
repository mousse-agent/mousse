import type { AppletReference } from '../../../shared/applets'
import { isSideChatThread } from '../../../shared/threadLineage'
import type { AppletBotRef } from '../../../shared/appletRuntime'
import { useAppStore, type AppState } from '../../stores/appStore'
import { useSideChatsStore } from '../../stores/sideChatsStore'
import { botThreadShownNow } from '../../lib/botThread'
import { openThread } from '../../lib/openThread'
import { isSubagentOfActiveThread, showSubagentBeside } from '../../lib/sideThreadActions'
import { openSurface } from '../../lib/surfaces'
import { readAppletAppearance } from './appearance'

/**
 * Where an applet shows outside a thread's transcript (a bot's chat): the thread it was published in, which the app reads it
 * from, and the composer its text goes to (false when it could not take it). A thread's applet needs none.
 */
export interface AppletConversation {
  threadId: string
  addToDraft(text: string): boolean
  /**
   * A bot of another computer's applet: read from that computer through the bot, by the message that shows it, and
   * saved there (`threadId` is then only a key here). `computer`: its name; `offline` while it is not reached, when the
   * copy kept here shows, read only.
   */
  bot?: AppletBotRef & { computer: string; offline: boolean }
}

/** The bot and message a remote bot's applet is read through, as main takes them. */
export function appletBot(conversation: AppletConversation | undefined): { bot: AppletBotRef } | Record<string, never> {
  return conversation?.bot ? { bot: { botId: conversation.bot.botId, messageId: conversation.bot.messageId } } : {}
}

/**
 * Whether the chat of the thread an applet is in can still take the applet's text: the thread is open or still listed,
 * and a side chat is not archived, since its parent's panel no longer shows it then.
 */
export function chatTakesText({ activeThreadId, threads }: Pick<AppState, 'activeThreadId' | 'threads'>, threadId: string): boolean {
  if (activeThreadId === threadId) return true
  const thread = threads.find((entry) => entry.id === threadId)
  return Boolean(thread && !(isSideChatThread(thread) && thread.archivedAt))
}

/**
 * Adds `text` to the draft of the thread the applet is in, which may be one shown beside the open thread (a side chat, a
 * subagent). False when the window has moved to another profile, or that chat can't take it (`chatTakesText`).
 */
function appendToDraft(profileId: string | null, threadId: string, text: string): boolean {
  const state = useAppStore.getState()
  if (state.profileId !== profileId || !chatTakesText(state, threadId)) return false
  const draft = state.composerDrafts[threadId] ?? ''
  state.setComposerDraft(threadId, draft ? `${draft}\n\n${text}` : text)
  return true
}

/** What an applet asked to add to the conversation, as the composer gets it. */
export function appletInputText(reference: AppletReference, input: string): string {
  return `From applet "${reference.title}":\n${input}`
}

/** The request to fix an applet, as the composer gets it. */
export function appletRepairText(reference: AppletReference, error: string | null): string {
  return `Please fix applet "${reference.title}" (appletId: ${reference.appletId}, expectedRevision: ${reference.revisionId}). Runtime diagnostic: ${(error ?? 'The applet needs repair.').slice(0, 2000)}`
}

export function addAppletInputToDraft(profileId: string | null, threadId: string, reference: AppletReference, input: string, conversation?: AppletConversation): boolean {
  const text = appletInputText(reference, input)
  return conversation ? conversation.addToDraft(text) : appendToDraft(profileId, threadId, text)
}

export function requestAppletRepair(profileId: string | null, threadId: string, reference: AppletReference, error: string | null, conversation?: AppletConversation): boolean {
  const text = appletRepairText(reference, error)
  return conversation ? conversation.addToDraft(text) : appendToDraft(profileId, threadId, text)
}

/**
 * Opens a thread's applet in the side panel's Documents tab, beside the open thread. A bot's chat has no such panel: an
 * applet of a thread shown beside it opens with its thread.
 */
export async function openThreadApplet(threadId: string, reference: AppletReference): Promise<void> {
  if (useAppStore.getState().sidebarMode === 'chats' && !botThreadShownNow()) {
    await openThread(threadId)
    if (useAppStore.getState().activeThreadId !== threadId) return
  }
  useAppStore.getState().openAppletDocument(threadId, reference)
}

/**
 * Shows the chat whose draft just took an applet's text, when the Documents tab is in front of it: a side chat or a
 * subagent of the open thread, which share the panel with that tab. The open thread's own composer is always in view.
 */
export function showAppletThread(threadId: string): void {
  const { activeThreadId, threads } = useAppStore.getState()
  if (!activeThreadId || activeThreadId === threadId) return
  const lineage = threads.find((thread) => thread.id === threadId)?.lineage
  if (lineage?.relationship === 'side' && lineage.parentThreadId === activeThreadId) {
    useSideChatsStore.getState().open(activeThreadId, threadId)
    openSurface('sideChats')
  } else if (isSubagentOfActiveThread(threadId)) showSubagentBeside(activeThreadId, threadId)
}

export async function exportApplet(
  threadId: string,
  reference: AppletReference,
  format: 'html' | 'source' | 'png',
  runtimeId: string | null,
  conversation?: AppletConversation
): Promise<void> {
  await window.mousse.applets.export({
    threadId,
    ...appletBot(conversation),
    appletId: reference.appletId,
    revisionId: reference.revisionId,
    format,
    appearance: readAppletAppearance(),
    runtimeId: runtimeId ?? undefined
  })
}
