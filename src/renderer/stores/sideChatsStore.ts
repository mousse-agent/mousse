import { create } from 'zustand'
import type { ChatMessage, Thread } from '../../shared/types'
import { isDefaultThreadName } from '../../shared/threadTitle'
import { isQualifiedId } from '../../shared/threadRef'
import { cursorIndex } from '../../shared/pageCursor'
import { errorText } from '../lib/errorText'
import { withTakenCopy } from '../lib/sentCopies'
import { computerFailureKind } from '../../shared/bridge/computerErrors'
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

// As for the open thread: once the store has the new transcript, and before anything else hears of it. Dropped any sooner,
// a reply that just ended reads as its first words again, and voice chat reads it aloud twice.
useSideChatsStore.subscribe(({ transcripts }, previous) => {
  if (transcripts === previous.transcripts) return
  for (const [threadId, before] of Object.entries(previous.transcripts)) {
    const now = transcripts[threadId]
    if (now && now !== before) dropSettledLiveText(now, before)
  }
})

function writeTranscript(threadId: string, change: (current: readonly ChatMessage[]) => readonly ChatMessage[]): void {
  useSideChatsStore.setState((state) => {
    const current = state.transcripts[threadId]
    if (!current) return state
    const next = change(current)
    if (next === current) return state
    return { transcripts: { ...state.transcripts, [threadId]: next } }
  })
  // A copy no panel shows can still grow (another panel keeps its events coming): it is held to the limits too.
  if (!shownThreads.has(threadId) && shownOrder.includes(threadId)) trimKept()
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
 * Threads whose transcript here was read whole, so its rows run from the thread's first message: a replacement of its
 * newest part keeps the rows before where it begins. Any other copy (the main view's, maybe only its newest part, or a
 * new one) is read whole again instead.
 */
const readWhole = new Set<string>()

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
      readWhole.delete(threadId)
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
    // A thread the main view showed before starts from its copy there, until its whole transcript is read.
    const copy = hasTranscript ? undefined : peekCachedMessages(threadId)
    if (!hasTranscript) readWhole.delete(threadId)
    return {
      transcripts: hasTranscript ? state.transcripts : { ...state.transcripts, [threadId]: copy ? [...copy] : [] },
      loadErrors
    }
  })
}

/**
 * `current` once a read of the whole transcript (`read`) is in: the rows a copy held as the read began (`copy`) that
 * the read no longer has were taken back on the thread's computer (an undo) while no panel followed it, and go. Rows
 * that arrived while it was read were not in the copy, and stay, as do prompts not saved yet.
 */
function withoutTakenBack(current: readonly ChatMessage[], copy: readonly ChatMessage[], read: readonly ChatMessage[]): readonly ChatMessage[] {
  if (!copy.length) return current
  const readIds = new Set(read.map((message) => message.id))
  const gone = new Set(copy.filter((message) => !readIds.has(message.id) && !message.id.startsWith('optimistic:')).map((message) => message.id))
  return gone.size ? current.filter((message) => !gone.has(message.id)) : current
}

/**
 * Answers that the thread is gone, or no longer this computer's to read: its computer refuses this one (`denied`), or
 * no longer has it for this one (deleted, or made private there: `thread_not_found`). A copy of it is not shown.
 */
const GONE_CODES: ReadonlySet<string> = new Set(['thread_not_found', 'stream_unknown', 'not_found', 'forbidden'])

function refusesThread(error: unknown): boolean {
  if (computerFailureKind(error) === 'denied') return true
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  return typeof code === 'string' && GONE_CODES.has(code)
}

/**
 * The waits before each quiet retry of a read that failed while a copy is on screen (a busy, slow or offline
 * computer): sooner at first, about a minute in all. Then the panel says it couldn't refresh, with Retry.
 */
export const SIDE_READ_RETRY_MS: readonly number[] = [2_000, 4_000, 8_000, 16_000, 30_000]
/** The newest read of each thread: a retry of an older one does nothing. */
const readTurns = new Map<string, number>()
let lastReadTurn = 0
const retries = new Map<string, ReturnType<typeof setTimeout>>()

function stopRetrying(threadId: string): void {
  const timer = retries.get(threadId)
  if (timer !== undefined) clearTimeout(timer)
  retries.delete(threadId)
}

/**
 * A replacement of the thread's transcript came (an undo, a branch switch, a resync): reads already under way are older
 * than it and are not applied, retries stop, and a note that the copy couldn't be refreshed goes. It is the transcript.
 */
function supersedeReads(threadId: string): void {
  readTurns.set(threadId, ++lastReadTurn)
  stopRetrying(threadId)
  useSideChatsStore.setState((state) => {
    if (state.loaded[threadId] && !(threadId in state.loadErrors)) return state
    const { [threadId]: _gone, ...loadErrors } = state.loadErrors
    return { loaded: { ...state.loaded, [threadId]: true }, loadErrors }
  })
}

/**
 * Reads `threadId`'s whole transcript and follows it from now on. A copy shown before stays on screen while it runs. A
 * read that fails behind a copy is tried again quietly (`SIDE_READ_RETRY_MS`) while a panel shows the thread; one that
 * says the thread is gone or refused clears the copy, so the panel says why. `retry`: a later attempt of a read
 * (`turn`), or a read whose failure is said at once (`attempt` past the last wait).
 */
export async function loadSideChat(threadId: string, retry?: { turn?: number; attempt: number }): Promise<void> {
  const profileId = useAppStore.getState().profileId
  const turn = retry?.turn ?? ++lastReadTurn
  if (retry?.turn === undefined) {
    readTurns.set(threadId, turn)
    stopRetrying(threadId)
  }
  const stillCurrent = () => readTurns.get(threadId) === turn && useAppStore.getState().profileId === profileId
  startTranscript(threadId)
  const copy = useSideChatsStore.getState().transcripts[threadId] ?? []
  try {
    const messages = await window.mousse.orchestrator.getMessages(threadId) ?? []
    // A newer read, or a replacement that came meanwhile (an undo), is newer than this answer: it is not applied.
    if (!stillCurrent()) return
    writeTranscript(threadId, (current) => reconcileMessageSnapshot([...withoutTakenBack(current, copy, messages)], messages))
    if (useSideChatsStore.getState().transcripts[threadId]) readWhole.add(threadId)
    useSideChatsStore.setState((state) => ({ loaded: { ...state.loaded, [threadId]: true } }))
  } catch (caught) {
    if (!stillCurrent()) return
    const refused = refusesThread(caught)
    const attempt = retry?.attempt ?? 0
    // A copy is what the pane shows: a side chat's inherited rows alone are not one (`sideChatMessages`).
    const behindCopy = !refused && sideChatMessages(useSideChatsStore.getState().transcripts[threadId] ?? []).length > 0
    if (behindCopy && attempt < SIDE_READ_RETRY_MS.length && shownThreads.has(threadId)) {
      retries.set(threadId, setTimeout(() => {
        retries.delete(threadId)
        if (stillCurrent() && shownThreads.has(threadId)) void loadSideChat(threadId, { turn, attempt: attempt + 1 })
      }, SIDE_READ_RETRY_MS[attempt]))
      return
    }
    useSideChatsStore.setState((state) => ({
      ...(refused && state.transcripts[threadId] ? { transcripts: { ...state.transcripts, [threadId]: [] } } : {}),
      loaded: { ...state.loaded, [threadId]: true },
      loadErrors: { ...state.loadErrors, [threadId]: errorText(caught) || 'Could not load this thread.' }
    }))
  }
  // Its panel closed while it was read: the copy it grew is held to the limits.
  if (!shownThreads.has(threadId) && shownOrder.includes(threadId)) trimKept()
}

/** The panel's Retry: the thread is read again now, and a failure is said at once rather than tried again quietly. */
export function refreshSideChat(threadId: string): Promise<void> {
  return loadSideChat(threadId, { attempt: SIDE_READ_RETRY_MS.length })
}

/** Writes an optimistic prompt to the transcript of the thread it was sent to. */
export function addSideThreadMessage(threadId: string, message: ChatMessage): void {
  writeTranscript(threadId, (current) => upsertMessage([...current], message))
}

export function dropSideThreadMessage(threadId: string, id: string): void {
  writeTranscript(threadId, (current) => current.some((message) => message.id === id) ? current.filter((message) => message.id !== id) : current)
}

export function markSideThreadMessageTaken(threadId: string, id: string): void {
  writeTranscript(threadId, (current) => withTakenCopy(current, id))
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
          if (snapshot.replace) supersedeReads(snapshot.threadId)
          let whole = true
          writeTranscript(snapshot.threadId, (current) => {
            if (!snapshot.replace) return reconcileMessageSnapshot([...current], snapshot.messages)
            // A replacement of a long side chat is its newest part (`earlier`): the rows before where it begins stay.
            const kept = snapshot.earlier ? rowsBefore(current, snapshot.earlier.before) : []
            whole = !snapshot.earlier || (kept !== undefined && readWhole.has(snapshot.threadId))
            // A prompt painted at send and not saved yet stays until its saved message comes.
            const pending = pendingOptimisticMessages(current.slice(kept?.length ?? 0), snapshot.messages)
            return sortMessagesDeterministic([...(kept ?? []), ...snapshot.messages, ...pending])
          })
          // Where its newest part begins is not among the rows shown (another branch), or the rows before it may not all
          // be here (a copy not read whole yet, its read just made stale): the rest is read again. Until that read is in,
          // the copy is not whole, so a later replacement that cancels the read starts another.
          if (whole && snapshot.replace && !snapshot.earlier) readWhole.add(snapshot.threadId)
          if (!whole) {
            readWhole.delete(snapshot.threadId)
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
    else {
      shownThreads.delete(threadId)
      stopRetrying(threadId)
    }
    // A panel of the profile before keeps nothing in this one's copies.
    if (useAppStore.getState().profileId === profileId) noteShown(threadId)
    unwatch()
    trimKept()
    void window.mousse.threads.focus(threadId, false).catch(() => undefined)
  }
}

/** Side chats just made here (`startSideChat`), until their pane takes them: `send` sends the draft it opens with. */
const starts = new Map<string, { send: boolean }>()

/**
 * Makes a side chat of `parentThreadId` (`/sidechat`, New side chat) and shows it in that thread's panel when the
 * thread is still the open one; its pane then focuses its box (`takeSideChatStart`). `question` is the side chat's
 * draft, which the pane sends as its first message; when the person moved on meanwhile it stays there as the draft.
 * Nothing reaches the parent thread. Returns the side chat shown, or null.
 */
export async function startSideChat(parentThreadId: string, question?: string): Promise<string | null> {
  const profileId = useAppStore.getState().profileId
  const { threadId } = await window.mousse.threads.newSideChat(parentThreadId)
  const app = useAppStore.getState()
  if (app.profileId !== profileId) return null
  if (question) app.setComposerDraft(threadId, question)
  if (app.activeThreadId !== parentThreadId) return null
  starts.set(threadId, { send: Boolean(question) })
  useSideChatsStore.getState().open(parentThreadId, threadId)
  return threadId
}

/** What the pane of a side chat just made here does once it is ready: focus its box, and send its draft with `send`. */
export function takeSideChatStart(threadId: string): { send: boolean } | undefined {
  const start = starts.get(threadId)
  starts.delete(threadId)
  return start
}

// Another profile's side threads are not this one's, followed or kept.
useAppStore.subscribe((state, previous) => {
  if (state.profileId === previous.profileId) return
  starts.clear()
  shownOrder.splice(0)
  readWhole.clear()
  for (const threadId of [...retries.keys()]) stopRetrying(threadId)
  readTurns.clear()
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
