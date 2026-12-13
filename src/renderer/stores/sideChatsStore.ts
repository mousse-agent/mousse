import { create } from 'zustand'
import type { ChatMessage, Thread } from '../../shared/types'
import { isDefaultThreadName } from '../../shared/threadTitle'
import { isQualifiedId } from '../../shared/threadRef'
import { cursorIndex } from '../../shared/pageCursor'
import { errorText } from '../lib/errorText'
import { applyStreamedUpdates, dropSettledLiveText, landTranscriptMessage } from './liveTextStore'
import { createMessageUpdateBatcher } from './messageUpdateBatcher'
import { watchThreadTranscripts } from './threadTranscriptEvents'
import { MESSAGE_CACHE_MAX_BYTES, estimateMessagesBytes, peekCachedMessages, pendingOptimisticMessages, reconcileMessageSnapshot, sortMessagesDeterministic, upsertMessage, useAppStore } from './appStore'

/**
 * Side chats (`Thread.lineage.relationship: 'side'`) shown in a thread's Side chats panel, and any other thread
 * shown beside a chat (`SideThreadColumn`): which side chat each thread has open, and the transcripts of the threads
 * shown. The app store's transcript is the open thread's; a thread shown in a side panel is not the open thread, so
 * its messages are kept here, from the same message events.
 */
interface SideChatsState {
  /** The side chat each thread's panel shows, by parent thread; none: the list. */
  openByParent: Readonly<Record<string, string>>
  /**
   * Transcripts of the side threads shown, by thread id: the ones shown now, and copies of the ones shown before
   * (`KEPT_MAX`), so a panel that shows one again shows it at once.
   */
  transcripts: Readonly<Record<string, readonly ChatMessage[]>>
  /** Threads whose transcript read has completed since a panel began to follow them. */
  loaded: Readonly<Record<string, true>>
  /** Last read failure for a side thread whose transcript could not be loaded. */
  loadErrors: Readonly<Record<string, string>>
  /** Shows `sideChatId` in `parentThreadId`'s panel, or the list with null. */
  open: (parentThreadId: string, sideChatId: string | null) => void
}

export const useSideChatsStore = create<SideChatsState>((set) => ({
  openByParent: {},
  transcripts: {},
  loaded: {},
  loadErrors: {},
  open: (parentThreadId, sideChatId) => set((state) => {
    const openByParent = { ...state.openByParent }
    if (sideChatId) openByParent[parentThreadId] = sideChatId
    else delete openByParent[parentThreadId]
    return { openByParent }
  })
}))

function writeTranscript(threadId: string, change: (current: readonly ChatMessage[]) => readonly ChatMessage[]): void {
  useSideChatsStore.setState((state) => {
    const current = state.transcripts[threadId]
    if (!current) return state
    const next = change(current)
    if (next === current) return state
    dropSettledLiveText(next, current)
    return { transcripts: { ...state.transcripts, [threadId]: next } }
  })
}

/** The rows before the message `cursor` names, or undefined when it is not among them. */
function rowsBefore(messages: readonly ChatMessage[], cursor: string): ChatMessage[] | undefined {
  const at = cursorIndex(messages, cursor)
  return at < 0 ? undefined : messages.slice(0, at)
}

/**
 * Side threads whose copy stays here when no panel shows them, and the most they may hold together (by
 * `estimateMessagesBytes`): a side panel holds a thread's whole transcript, so half of what the main view's cache keeps
 * of newest pages. The one shown longest ago leaves first.
 */
const KEPT_MAX = 8
const KEPT_MAX_BYTES = MESSAGE_CACHE_MAX_BYTES / 2
/** Threads a panel shows now, by how many panels show them: their transcripts always stay. */
const shownThreads = new Map<string, number>()
/** Threads with a transcript here, the one shown longest ago first. */
const shownOrder: string[] = []
/**
 * Threads whose transcript here was read whole: its rows run from the thread's first message, so a read again can stop
 * once it reaches rows it holds (`loadSideChat`). A copy the main view had may be only the newest part, and is not one.
 */
const wholeTranscripts = new Set<string>()

function noteShown(threadId: string): void {
  const at = shownOrder.indexOf(threadId)
  if (at >= 0) shownOrder.splice(at, 1)
  shownOrder.push(threadId)
}

/** Drops the copies of threads no panel shows, the one shown longest ago first, past `KEPT_MAX` or `KEPT_MAX_BYTES`. */
function trimKept(): void {
  useSideChatsStore.setState((state) => {
    const transcripts = { ...state.transcripts }
    let changed = false
    const drop = (threadId: string) => {
      delete transcripts[threadId]
      wholeTranscripts.delete(threadId)
      const at = shownOrder.indexOf(threadId)
      if (at >= 0) shownOrder.splice(at, 1)
      changed = true
    }
    for (const threadId of Object.keys(transcripts)) {
      // Nothing to show is no copy; a thread no panel ever showed has no place in the order.
      if (!shownThreads.has(threadId) && (!transcripts[threadId]!.length || !shownOrder.includes(threadId))) drop(threadId)
    }
    const kept = () => shownOrder.filter((threadId) => !shownThreads.has(threadId) && transcripts[threadId])
    const bytes = (threadIds: string[]) => threadIds.reduce((sum, threadId) => sum + estimateMessagesBytes(transcripts[threadId] as ChatMessage[]), 0)
    for (let left = kept(); left.length > KEPT_MAX || (left.length > 0 && bytes(left) > KEPT_MAX_BYTES); left = kept()) drop(left[0]!)
    return changed ? { transcripts } : state
  })
}

function startTranscript(threadId: string): void {
  useSideChatsStore.setState((state) => {
    const hasError = threadId in state.loadErrors
    const hasTranscript = Boolean(state.transcripts[threadId])
    if (hasTranscript && !hasError) return state
    const loadErrors = hasError ? Object.fromEntries(Object.entries(state.loadErrors).filter(([id]) => id !== threadId)) : state.loadErrors
    // A thread the main view showed before starts from its copy there, which may be only its newest part.
    const copy = hasTranscript ? undefined : peekCachedMessages(threadId)
    if (!hasTranscript) wholeTranscripts.delete(threadId)
    return {
      transcripts: hasTranscript ? state.transcripts : { ...state.transcripts, [threadId]: copy ? [...copy] : [] },
      loadErrors
    }
  })
}

/**
 * `current` without the rows a copy held before a read (`copy`) that the read no longer has, from the read's first row
 * on: they were taken back on the thread's computer (an undo) while no panel followed the thread. Rows before where the
 * read begins are older history it did not read again; rows that arrived while it was read were not in the copy, and
 * stay. A read with no rows takes nothing away.
 */
function withoutTakenBack(current: readonly ChatMessage[], copy: readonly ChatMessage[], read: readonly ChatMessage[]): readonly ChatMessage[] {
  if (!copy.length || !read.length) return current
  const readIds = new Set(read.map((message) => message.id))
  const from = Math.max(0, copy.findIndex((message) => message.id === read[0]!.id))
  const gone = new Set(copy.slice(from).filter((message) => !readIds.has(message.id) && !message.id.startsWith('optimistic:')).map((message) => message.id))
  return gone.size ? current.filter((message) => !gone.has(message.id)) : current
}

/**
 * Reads `threadId`'s transcript and follows it from now on. A whole copy names the rows it holds, so the read brings
 * only what is newer than them, and the copy stays on screen while it runs.
 */
export async function loadSideChat(threadId: string): Promise<void> {
  const profileId = useAppStore.getState().profileId
  startTranscript(threadId)
  const copy = useSideChatsStore.getState().transcripts[threadId] ?? []
  const held = wholeTranscripts.has(threadId) ? copy.map((message) => message.id).filter((id) => !id.startsWith('optimistic:')) : []
  try {
    const messages = (held.length
      ? await window.mousse.orchestrator.getMessages(threadId, { held })
      : await window.mousse.orchestrator.getMessages(threadId)) ?? []
    if (useAppStore.getState().profileId !== profileId) return
    writeTranscript(threadId, (current) => reconcileMessageSnapshot([...withoutTakenBack(current, copy, messages)], messages))
    if (useSideChatsStore.getState().transcripts[threadId]) wholeTranscripts.add(threadId)
    useSideChatsStore.setState((state) => ({ loaded: { ...state.loaded, [threadId]: true } }))
  } catch (caught) {
    if (useAppStore.getState().profileId !== profileId) return
    useSideChatsStore.setState((state) => ({
      loaded: { ...state.loaded, [threadId]: true },
      loadErrors: { ...state.loadErrors, [threadId]: errorText(caught) || 'Could not load this thread.' }
    }))
  }
}

/** Writes an optimistic prompt to the transcript of the thread it was sent to. */
export function addSideThreadMessage(threadId: string, message: ChatMessage): void {
  writeTranscript(threadId, (current) => upsertMessage([...current], message))
}

export function dropSideThreadMessage(threadId: string, id: string): void {
  writeTranscript(threadId, (current) => current.some((message) => message.id === id) ? current.filter((message) => message.id !== id) : current)
}

function updateSideThreadMessages(threadId: string, messages: ChatMessage[]): void {
  writeTranscript(threadId, (current) => messages.reduce(upsertMessage, [...current]))
}

let watchers = 0
let stopWatching: (() => void) | null = null

/**
 * Follows the message events of the side chats in `transcripts` while a panel shows one. Streamed updates land once
 * per frame. Returns the stop.
 */
export function watchSideChats(): () => void {
  watchers += 1
  if (watchers === 1) {
    const read = (threadId: string) => useSideChatsStore.getState().transcripts[threadId]
    const updates = createMessageUpdateBatcher({
      isCurrent: (threadId) => Boolean(read(threadId)),
      apply: (threadId, messages) => applyStreamedUpdates(messages, read(threadId) ?? [], (batch) => updateSideThreadMessages(threadId, batch))
    })
    const offs = [
      watchThreadTranscripts({
        message: ({ threadId, message }) => {
          if (!read(threadId)) return
          updates.flush()
          landTranscriptMessage(message, {
            read: () => read(threadId) ?? [],
            update: (batch) => updateSideThreadMessages(threadId, batch),
            replace: (messages) => writeTranscript(threadId, () => sortMessagesDeterministic(messages)),
            append: (next) => addSideThreadMessage(threadId, next)
          })
        },
        update: ({ threadId, message }) => {
          if (read(threadId)) updates.push(threadId, message)
        },
        snapshot: (snapshot) => {
          if (!read(snapshot.threadId)) return
          updates.flush()
          let whole = true
          writeTranscript(snapshot.threadId, (current) => {
            if (!snapshot.replace) return reconcileMessageSnapshot([...current], snapshot.messages)
            // A replacement of a long side chat is its newest part (`earlier`): the rows before where it begins stay.
            const kept = snapshot.earlier ? rowsBefore(current, snapshot.earlier.before) : []
            whole = !snapshot.earlier || kept !== undefined
            // A prompt painted at send and not saved yet stays until its saved message comes.
            const pending = pendingOptimisticMessages(current.slice(kept?.length ?? 0), snapshot.messages)
            return sortMessagesDeterministic([...(kept ?? []), ...snapshot.messages, ...pending])
          })
          // Where its newest part begins is not among the rows shown (another branch): the rest is read again, whole.
          if (!whole) {
            wholeTranscripts.delete(snapshot.threadId)
            void loadSideChat(snapshot.threadId)
          }
        }
      }),
      // Another profile's side chats are not this one's.
      useAppStore.subscribe((state, previous) => {
        if (state.profileId === previous.profileId) return
        updates.clear()
        useSideChatsStore.setState({ openByParent: {}, transcripts: {}, loaded: {}, loadErrors: {} })
      })
    ]
    stopWatching = () => {
      updates.clear()
      for (const off of offs) off()
    }
  }
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    watchers -= 1
    if (watchers === 0) {
      stopWatching?.()
      stopWatching = null
      // Not followed from here on: their live text goes, and their transcripts stay as copies. A panel that shows one
      // again shows it at once and reads it again (`loadSideChat`).
      for (const messages of Object.values(useSideChatsStore.getState().transcripts)) dropSettledLiveText([], messages)
      useSideChatsStore.setState({ loaded: {}, loadErrors: {} })
      trimKept()
    }
  }
}

/** Watches a transcript before acquiring its window lease, then reads what was already there. */
export function followSideThread(threadId: string): () => void {
  const unwatch = watchSideChats()
  const profileId = useAppStore.getState().profileId
  shownThreads.set(threadId, (shownThreads.get(threadId) ?? 0) + 1)
  noteShown(threadId)
  startTranscript(threadId)
  let open = true
  const load = () => {
    if (open && useAppStore.getState().profileId === profileId) void loadSideChat(threadId)
  }
  // Register the side panel with main before reading. On another computer, wait for the event stream to open.
  const focused = window.mousse.threads.focus(threadId, true).catch(() => undefined)
  if (isQualifiedId(threadId)) void focused.then(load)
  else load()
  const offReconnect = window.mousse.app.onWindowReconnected(load)
  return () => {
    open = false
    offReconnect()
    const panels = (shownThreads.get(threadId) ?? 1) - 1
    if (panels > 0) shownThreads.set(threadId, panels)
    else shownThreads.delete(threadId)
    noteShown(threadId)
    unwatch()
    trimKept()
    void window.mousse.threads.focus(threadId, false).catch(() => undefined)
  }
}

// Another profile's side threads are not this one's, followed or kept.
useAppStore.subscribe((state, previous) => {
  if (state.profileId === previous.profileId) return
  wholeTranscripts.clear()
  shownOrder.splice(0)
  useSideChatsStore.setState({ transcripts: {}, loaded: {}, loadErrors: {} })
})

/**
 * The side chat's own conversation: what it carries from its parent (the inherited copies and the fork's marker) is the
 * parent's, already on screen beside it.
 */
export function sideChatMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.filter((message) => !message.inherited && !(message.kind === 'context_handoff' && message.contextHandoff?.transfer === 'fork'))
}

/** A side chat's name in its row and its tab: its title, or "New side chat" until it has one. */
export function sideChatTitle(thread: Pick<Thread, 'name'> | undefined): string {
  return thread && !isDefaultThreadName(thread.name) ? thread.name : 'New side chat'
}

/** The side chat `parentThreadId`'s panel shows, while it is still one of its side chats. */
export function useOpenSideChat(parentThreadId: string | null): Thread | undefined {
  const openId = useSideChatsStore((state) => (parentThreadId ? state.openByParent[parentThreadId] : undefined))
  return useAppStore((state) => {
    if (!openId || !parentThreadId) return undefined
    const thread = state.threads.find((entry) => entry.id === openId)
    return thread && !thread.archivedAt && thread.lineage?.parentThreadId === parentThreadId ? thread : undefined
  })
}
