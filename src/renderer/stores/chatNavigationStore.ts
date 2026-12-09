import { useEffect } from 'react'
import { create } from 'zustand'

/**
 * Requests other parts of the app make of the open thread's transcript: show a message, show the
 * message a reply's quote came from, or show the thread's waiting request. A request waits until the transcript that has the message (or the thread
 * with the request) is open, then the transcript takes it; one nobody takes in time is dropped, so a
 * stale request never moves the view later.
 */

/** How long a request waits for its message or thread to open. */
export const CHAT_NAVIGATION_TIMEOUT_MS = 10_000

export interface MessageRequest {
  messageId: string
  /** Tells two requests for the same message apart. */
  seq: number
  at: number
}

export interface SubagentRequest {
  /** The call that started the subagent: its card in the transcript carries this id. */
  toolCallId: string
  seq: number
  at: number
}

/**
 * A reply's quote to show (#2041): the message it came from, by its id when known (a reply picked here and not sent
 * yet), else by the quoted words.
 */
export interface QuoteRequest {
  /** The thread whose transcript shows it: only that transcript takes the request. */
  threadId: string
  /** The quoted words, as the quote carries them. */
  text: string
  /** The message quoted, when known. */
  messageId?: string
  /** The message that quotes it: the words are looked for in the messages before it, nearest first. */
  before?: string
  seq: number
  at: number
}

export interface PendingRequestFocus {
  threadId: string
  seq: number
  at: number
}

interface ChatNavigationState {
  message: MessageRequest | null
  /**
   * A runtime's own subagent to show (it has no thread to open). It stays set while the transcript
   * lands its turn, so the folded group and the card it is in open themselves when they mount.
   */
  subagent: SubagentRequest | null
  pendingRequest: PendingRequestFocus | null
  quote: QuoteRequest | null
  /**
   * Scrolls the transcript to the message and briefly highlights it. The message may be in a thread
   * that is still opening: select the thread first, then call this.
   */
  scrollToMessage(messageId: string): void
  /**
   * Shows the message a reply's quote came from: the transcript loads earlier pages of a long thread until it has it,
   * scrolls to it, and the message blinks twice while the quoted words in it light up. A quote whose message is gone
   * shows nothing.
   */
  showQuote(quote: Omit<QuoteRequest, 'seq' | 'at'>): void
  /** Scrolls the open thread's transcript to a runtime's own subagent card, opens it and focuses it. */
  revealSubagent(toolCallId: string): void
  /** Shows the thread's waiting request (a permission request in the transcript) once the thread is open. */
  focusPendingRequest(threadId: string): void
  /** The transcript took the message request `seq` (or gave up on it). */
  settleMessage(seq: number): void
  /** The transcript took the quote request `seq` (or gave up on it). */
  settleQuote(seq: number): void
  /** The transcript showed the subagent request `seq` (or gave up on it). */
  settleSubagent(seq: number): void
  /** The chat took the focus request `seq` (or gave up on it). */
  settlePendingRequest(seq: number): void
}

let seq = 0

export const useChatNavigationStore = create<ChatNavigationState>((set, get) => ({
  message: null,
  subagent: null,
  pendingRequest: null,
  quote: null,
  scrollToMessage(messageId) {
    set({ message: { messageId, seq: ++seq, at: Date.now() } })
  },
  showQuote(quote) {
    set({ quote: { ...quote, seq: ++seq, at: Date.now() } })
  },
  revealSubagent(toolCallId) {
    const request = { toolCallId, seq: ++seq, at: Date.now() }
    set({ subagent: request })
    // Cards open themselves while a request waits, so one no transcript takes must not wait for a later card.
    setTimeout(() => get().settleSubagent(request.seq), CHAT_NAVIGATION_TIMEOUT_MS)
  },
  focusPendingRequest(threadId) {
    set({ pendingRequest: { threadId, seq: ++seq, at: Date.now() } })
  },
  settleMessage(done) {
    if (get().message?.seq === done) set({ message: null })
  },
  settleQuote(done) {
    if (get().quote?.seq === done) set({ quote: null })
  },
  settleSubagent(done) {
    if (get().subagent?.seq === done) set({ subagent: null })
  },
  settlePendingRequest(done) {
    if (get().pendingRequest?.seq === done) set({ pendingRequest: null })
  }
}))

/** Whether a request made at `at` has waited too long to act on. */
export function isStale(request: { at: number }, now = Date.now()): boolean {
  return now - request.at > CHAT_NAVIGATION_TIMEOUT_MS
}

/** See `ChatNavigationState.scrollToMessage`. */
export function scrollToMessage(messageId: string): void {
  useChatNavigationStore.getState().scrollToMessage(messageId)
}

/** See `ChatNavigationState.showQuote`. */
export function showQuote(quote: Omit<QuoteRequest, 'seq' | 'at'>): void {
  useChatNavigationStore.getState().showQuote(quote)
}

/** See `ChatNavigationState.revealSubagent`. */
export function revealSubagent(toolCallId: string): void {
  useChatNavigationStore.getState().revealSubagent(toolCallId)
}

/**
 * The waiting subagent request that names one of `toolCallIds`, by its `seq`, else null. A card or a
 * folded group of cards opens once for each new `seq`.
 */
export function useSubagentRevealSeq(toolCallIds: readonly string[]): number | null {
  return useChatNavigationStore((state) =>
    state.subagent && toolCallIds.includes(state.subagent.toolCallId) ? state.subagent.seq : null
  )
}

/** See `ChatNavigationState.focusPendingRequest`. */
export function focusPendingRequest(threadId: string): void {
  useChatNavigationStore.getState().focusPendingRequest(threadId)
}

/**
 * Takes a `focusPendingRequest` for `threadId` once that thread is open and its waiting request has
 * a row in the transcript (`rowId`), and scrolls to the row. Called by the open thread's chat.
 */
export function usePendingRequestFocus(threadId: string | null | undefined, rowId: string | null): void {
  const request = useChatNavigationStore((state) => state.pendingRequest)
  useEffect(() => {
    if (!request) return
    const { settlePendingRequest } = useChatNavigationStore.getState()
    if (isStale(request)) {
      settlePendingRequest(request.seq)
      return
    }
    if (request.threadId !== threadId || !rowId) return
    settlePendingRequest(request.seq)
    scrollToMessage(rowId)
  }, [request, threadId, rowId])
}
