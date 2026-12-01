import { create } from 'zustand'
import type { ChatMessage, Thread } from '../../shared/types'
import { isDefaultThreadName } from '../../shared/threadTitle'
import { isQualifiedId } from '../../shared/threadRef'
import { cursorIndex } from '../../shared/pageCursor'
import { errorText } from '../lib/errorText'
import { reconcileMessageSnapshot, sortMessagesDeterministic, upsertMessage, useAppStore } from './appStore'

/**
 * Side chats (`Thread.lineage.relationship: 'side'`) shown in a thread's Side chats panel, and any other thread
 * shown beside a chat (`SideThreadColumn`): which side chat each thread has open, and the transcripts of the threads
 * shown. The app store's transcript is the open thread's; a thread shown in a side panel is not the open thread, so
 * its messages are kept here, from the same message events.
 */
interface SideChatsState {
  /** The side chat each thread's panel shows, by parent thread; none: the list. */
  openByParent: Readonly<Record<string, string>>
  /** Transcripts of the side threads shown since the profile opened, by thread id. */
  transcripts: Readonly<Record<string, readonly ChatMessage[]>>
  /** Threads whose initial transcript read has completed. */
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
    return next === current ? state : { transcripts: { ...state.transcripts, [threadId]: next } }
  })
}

/** The rows before the message `cursor` names, or undefined when it is not among them. */
function rowsBefore(messages: readonly ChatMessage[], cursor: string): ChatMessage[] | undefined {
  const at = cursorIndex(messages, cursor)
  return at < 0 ? undefined : messages.slice(0, at)
}

function startTranscript(threadId: string): void {
  useSideChatsStore.setState((state) => {
    const hasError = threadId in state.loadErrors
    const hasTranscript = Boolean(state.transcripts[threadId])
    if (hasTranscript && !hasError) return state
    const loadErrors = hasError ? Object.fromEntries(Object.entries(state.loadErrors).filter(([id]) => id !== threadId)) : state.loadErrors
    return {
      transcripts: hasTranscript ? state.transcripts : { ...state.transcripts, [threadId]: [] },
      loadErrors
    }
  })
}

/** Reads `threadId`'s transcript and follows it from now on. */
export async function loadSideChat(threadId: string): Promise<void> {
  const profileId = useAppStore.getState().profileId
  startTranscript(threadId)
  try {
    const messages = await window.mousse.orchestrator.getMessages(threadId)
    if (useAppStore.getState().profileId !== profileId) return
    writeTranscript(threadId, (current) => reconcileMessageSnapshot([...current], messages ?? []))
    useSideChatsStore.setState((state) => ({ loaded: { ...state.loaded, [threadId]: true } }))
  } catch (caught) {
    if (useAppStore.getState().profileId !== profileId) return
    useSideChatsStore.setState((state) => ({
      loaded: { ...state.loaded, [threadId]: true },
      loadErrors: { ...state.loadErrors, [threadId]: errorText(caught) || 'Could not load this thread.' }
    }))
  }
}

/** Shows `content` in `threadId`'s transcript until the service's copy of it arrives. */
export function showSentPrompt(threadId: string, content: string): string {
  const id = `optimistic:${crypto.randomUUID()}`
  writeTranscript(threadId, (current) => upsertMessage([...current], { id, role: 'user', content, timestamp: new Date().toISOString() }))
  return id
}

/** Takes back a prompt `showSentPrompt` showed, for a send that did not go ahead. */
export function dropSentPrompt(threadId: string, id: string): void {
  writeTranscript(threadId, (current) => (current.some((message) => message.id === id) ? current.filter((message) => message.id !== id) : current))
}

function landMessage(threadId: string, message: ChatMessage): void {
  writeTranscript(threadId, (current) => {
    // The service's copy of a prompt sent here takes the place of the one shown since the click.
    const shown = message.role === 'user' ? current.findIndex((entry) => entry.id.startsWith('optimistic:') && entry.content === message.content) : -1
    const held = shown === -1 ? [...current] : current.filter((_, index) => index !== shown)
    return upsertMessage(held, message)
  })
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
    const pending = new Map<string, Map<string, ChatMessage>>()
    let frame: number | null = null
    const flush = () => {
      frame = null
      const updates = [...pending]
      pending.clear()
      for (const [threadId, messages] of updates) {
        writeTranscript(threadId, (current) => {
          let next = [...current]
          for (const message of messages.values()) next = upsertMessage(next, message)
          return next
        })
      }
    }
    const followed = (threadId: string) => Boolean(useSideChatsStore.getState().transcripts[threadId])
    const offs = [
      window.mousse.orchestrator.onThreadMessage(({ threadId, message }) => {
        if (!followed(threadId)) return
        flush()
        landMessage(threadId, message)
      }),
      window.mousse.orchestrator.onThreadMessageUpdated(({ threadId, message }) => {
        if (!followed(threadId)) return
        const held = pending.get(threadId) ?? new Map<string, ChatMessage>()
        held.set(message.id, message)
        pending.set(threadId, held)
        frame ??= requestAnimationFrame(flush)
      }),
      window.mousse.orchestrator.onThreadMessages((snapshot) => {
        if (!followed(snapshot.threadId)) return
        flush()
        let whole = true
        writeTranscript(snapshot.threadId, (current) => {
          if (!snapshot.replace) return reconcileMessageSnapshot([...current], snapshot.messages)
          // A replacement of a long side chat is its newest part (`earlier`): the rows before where it begins stay.
          const kept = snapshot.earlier ? rowsBefore(current, snapshot.earlier.before) : []
          whole = !snapshot.earlier || kept !== undefined
          return sortMessagesDeterministic([...(kept ?? []), ...snapshot.messages])
        })
        // Where its newest part begins is not among the rows shown (another branch): the rest is read again.
        if (!whole) void loadSideChat(snapshot.threadId)
      }),
      // Another profile's side chats are not this one's.
      useAppStore.subscribe((state, previous) => {
        if (state.profileId === previous.profileId) return
        pending.clear()
        useSideChatsStore.setState({ openByParent: {}, transcripts: {}, loaded: {}, loadErrors: {} })
      })
    ]
    stopWatching = () => {
      if (frame !== null) cancelAnimationFrame(frame)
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
      // Not followed from here on: a panel shown again reads them afresh.
      useSideChatsStore.setState({ transcripts: {}, loaded: {}, loadErrors: {} })
    }
  }
}

/** Watches a transcript before acquiring its window lease, then reads what was already there. */
export function followSideThread(threadId: string): () => void {
  const unwatch = watchSideChats()
  const profileId = useAppStore.getState().profileId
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
    unwatch()
    void window.mousse.threads.focus(threadId, false).catch(() => undefined)
  }
}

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
