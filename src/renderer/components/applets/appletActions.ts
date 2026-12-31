import { flushSync } from 'react-dom'
import type { AppletReference } from '../../../shared/applets'
import { isSideChatThread } from '../../../shared/threadLineage'
import type { AppletBotRef } from '../../../shared/appletRuntime'
import { flushComposerDrafts, useAppStore, type AppState } from '../../stores/appStore'
import { openSideChat } from '../../stores/sideChatsStore'
import { botThreadShownNow } from '../../lib/botThread'
import { openThread } from '../../lib/openThread'
import { isSubagentOfActiveThread, showSubagentBeside } from '../../lib/sideThreadActions'
import { readAppletAppearance } from './appearance'

/**
 * Where an applet shows outside a thread's transcript (a bot's chat): the thread it was published in, which the app reads it
 * from, and the composer its text goes to. A thread's applet needs none.
 */
export interface AppletConversation {
  threadId: string
  draft(): string
  setDraft(text: string): void
  focusComposer(): void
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

/** `draft` with `text` in the place of `last` while that still stands there as it was added, else at its end. */
export function draftWithAppletText(draft: string, text: string, last?: string): string {
  const start = last ? draft.lastIndexOf(last) : -1
  const end = start + (last?.length ?? 0)
  // Words written right against it make it the person's own text.
  if (start >= 0 && (start === 0 || draft[start - 1] === '\n') && (end === draft.length || draft[end] === '\n')) {
    return draft.slice(0, start) + text + draft.slice(end)
  }
  return draft.trim() ? `${draft}\n\n${text}` : text
}

/** Changes a draft, with the caret of a composer someone is typing in left between the same words. */
function keepingCaret(change: () => void): void {
  const box = document.activeElement
  if (!(box instanceof HTMLTextAreaElement)) return change()
  const { value, selectionStart, selectionEnd } = box
  flushSync(change)
  if (box.value === value) return
  let same = 0
  while (same < value.length && value[same] === box.value[same]) same++
  const now = (at: number) => at <= same ? at : Math.max(same, at + box.value.length - value.length)
  box.setSelectionRange(now(selectionStart), now(selectionEnd))
}

/**
 * Adds `text` to the draft of the chat the applet is in: a bot's, or a thread's, which may be one shown beside the open
 * thread (a side chat, a subagent). False when the window has moved to another profile, or that chat can't take it
 * (`chatTakesText`).
 */
function addToDraft(profileId: string | null, threadId: string, text: string, conversation?: AppletConversation, last?: string): boolean {
  // A composer holds what was just typed for a moment.
  flushComposerDrafts()
  if (conversation) {
    keepingCaret(() => conversation.setDraft(draftWithAppletText(conversation.draft(), text, last)))
    return true
  }
  const state = useAppStore.getState()
  if (state.profileId !== profileId || !chatTakesText(state, threadId)) return false
  keepingCaret(() => state.setComposerDraft(threadId, draftWithAppletText(state.composerDrafts[threadId] ?? '', text, last)))
  return true
}

/** What each applet last added to a chat's draft. */
const lastAdded = new Map<string, string>()

/** What an applet handed back, as the composer gets it. */
export function appletInputText(reference: AppletReference, input: string): string {
  return `From applet "${reference.title}":\n${input}`
}

/** The request to fix an applet, as the composer gets it. */
export function appletRepairText(reference: AppletReference, error: string | null): string {
  return `Please fix applet "${reference.title}" (appletId: ${reference.appletId}, expectedRevision: ${reference.revisionId}). Runtime diagnostic: ${(error ?? 'The applet needs repair.').slice(0, 2000)}`
}

/**
 * Adds what an applet handed back to its chat's draft, never sent by itself. Pressed again, the new text takes the place
 * of the one before it, unless that was edited or sent meanwhile.
 */
export function addAppletInputToDraft(profileId: string | null, threadId: string, reference: AppletReference, input: string, conversation?: AppletConversation): boolean {
  const text = appletInputText(reference, input)
  const key = `${conversation ? 'bot' : 'thread'}\0${threadId}\0${reference.appletId}`
  if (!addToDraft(profileId, threadId, text, conversation, lastAdded.get(key))) return false
  lastAdded.set(key, text)
  return true
}

export function requestAppletRepair(profileId: string | null, threadId: string, reference: AppletReference, error: string | null, conversation?: AppletConversation): boolean {
  const added = addToDraft(profileId, threadId, appletRepairText(reference, error), conversation)
  conversation?.focusComposer()
  return added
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
    openSideChat(activeThreadId, threadId)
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
