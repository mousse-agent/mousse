import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ChatImageAttachment, QueuedMessage, SteerWaitState } from '../../shared/types'
import { findWords } from '../dictation/missingSpeech'
import { settleAnsweredItem } from '../lib/answeredItem'
import { readableError } from '../lib/errorText'
import { hydrateQueuedImages, queuedImagesVersion, showQueuedImagesOf, subscribeQueuedImages, withQueuedImageBytes } from '../lib/messageImages'
import { errorCodeOf } from '../lib/threadSetup'
import { canEditQueued, isOptimisticQueueItem, queuedWords, sameSteerWait, splitQueuedContent, type QueueEditDraft } from '../lib/queuedContent'
import { useAppStore } from '../stores/appStore'

export { isOptimisticQueueItem }

/** Waits before the first tries of a queue load that failed; after these it tries every `QUEUE_LOAD_RETRY_CAP_MS`. */
export const QUEUE_LOAD_RETRY_DELAYS_MS: readonly number[] = [500, 1000, 2000]
export const QUEUE_LOAD_RETRY_CAP_MS = 5000
/**
 * How long the first queued message stays in the list after the daemon takes it for its turn, waiting for its
 * prompt to show in the transcript. Its turn takes well under a second to show; past this it goes anyway.
 */
export const STARTING_ITEM_HOLD_MS = 2500

/** The composer's notice when an unsaved edit of a queued message went to the composer. */
export const QUEUE_DRAFT_MOVED_NOTICE = 'Your edit is in the composer: the message had already started.'

/** Above the composer when a message its send had queued is found neither in the queue nor in the thread. */
export const ANSWERED_ITEM_UNCLEAR = 'Couldn’t confirm that your message arrived: it is no longer queued, and the thread doesn’t show it. Its text is back in the composer.'
/** Above the composer when Remove finds the message already gone from the queue. */
export const ALREADY_LEFT_QUEUE = 'That message was no longer queued: it was already sent or removed.'

/**
 * The composer's text with `text` added: alone when the composer is empty, else on a new line after what it has. Words
 * that come `instead` of others written there take their place.
 */
export function withDraftAppended(current: string, text: string, instead?: string): string {
  const place = findWords(current, instead)
  if (place) return current.slice(0, place.start) + text + current.slice(place.end)
  if (!current.trim()) return text
  return current.endsWith('\n') ? `${current}${text}` : `${current}\n${text}`
}

export interface UseThreadQueueOptions {
  threadId: string | null
  /** The service does not have the thread yet: there is no list to read. */
  unmade?: boolean
  /** A side panel owns only its thread. The main composer handles edits in other threads. */
  sidePanel?: boolean
  /** Messages just sent while a reply runs, shown until the daemon lists them. */
  optimisticItems?: QueuedMessage[]
  /**
   * Whether the shown thread's transcript has the queued message `itemId`, reading the thread again when what is loaded
   * does not show it. Rejects when the thread cannot be read. Settles a message kept with `keepAnswered`.
   */
  arrivedInThread?: (threadId: string, item: QueuedMessage) => Promise<boolean>
  onQueueObserved?: (threadId: string, items: QueuedMessage[], previous: readonly QueuedMessage[]) => void
  /** A compaction holds the queue until it ends; null when nothing does. */
  hold?: QueueHold | null
  /**
   * Puts an unsaved edit whose message left the queue in that thread's composer, with the message's attachments
   * and references. The thread may not be the one shown.
   */
  onDraftToComposer?: (threadId: string, recovered: RecoveredQueueDraft) => void
  /**
   * The transcript's last prompt: its id, and the queued message it came from. The first queued message stays in
   * the list until its turn's prompt shows, so it moves from the queue to the transcript in one step.
   */
  lastPromptId?: string | null
  lastPromptQueueItemId?: string | null
  /**
   * Whether the thread's next turn is being set up (phase `queued`): the message the daemon took for it stays first in
   * the list until the setup ends, however long that takes, instead of only for `STARTING_ITEM_HOLD_MS`.
   */
  turnSettingUp?: boolean
  /**
   * Whether the thread's turn runs and takes a steer now (`turnTakesSteer`): its steers show in the reply. Until then
   * (the turn they are bound to is still being set up) they wait first in this list, never in the finished reply.
   */
  replyTakesSteer?: boolean
}

/** An unsaved edit whose message left the queue, as the composer takes it. */
export interface RecoveredQueueDraft {
  text: string
  /** The message's composer markers: attached files, voice messages, browser elements, references. */
  markers: string
  images?: ChatImageAttachment[]
  /** The queued message it was an edit of: its images that came by name only are fetched by this id. */
  itemId?: string
}

/** What holds the queue: a running compaction, and the size of the history it would replace. */
export interface QueueHold {
  historyTokens?: number
}

/** The open thread's queued messages and what can be done with them. */
export interface ThreadQueue {
  threadId: string | null
  /** In send order: the daemon's list, then the optimistic items it does not list yet. Never internal items. */
  items: QueuedMessage[]
  /** Whether this thread's list has been read since the window opened: until then `items` is not known to be empty. */
  read: boolean
  /**
   * The first queued message, taken by the daemon for the turn now starting, until that turn's prompt shows: the
   * transcript shows it as that turn's prompt, above the turn's Working row, never in the queue under it.
   */
  opening: QueuedMessage | null
  /**
   * Shows a queued message a send was answered with before any list showed it, until the computer that runs the thread
   * lists it or no longer has it (`settleAnsweredItem`).
   */
  keepAnswered: (item: QueuedMessage) => void
  /** Items with a change in flight. */
  busyIds: Readonly<Record<string, boolean>>
  /** The last failed change, for the composer's notice line; it stays until dismissed or a change succeeds. */
  error: string | null
  clearError: () => void
  /** What a change did that the person should know, for the composer's notice line (Send now came too late to skip a compaction). */
  notice: string | null
  clearNotice: () => void
  /** An unsaved edit of this thread went to the composer (its message had started), for the composer's notice line. */
  draftMoved: boolean
  dismissDraftMoved: () => void
  /** This thread's open edit, if any. */
  editDraft: QueueEditDraft | null
  startEdit: (item: QueuedMessage, width: number | null) => void
  updateEdit: (patch: Partial<Pick<QueueEditDraft, 'base' | 'draft' | 'images'>>) => void
  closeEdit: () => void
  /** While a compaction runs, the queue waits for it; Send now then skips the compaction. */
  hold: QueueHold | null
  /** Sends the item into the running reply now; while a compaction holds the queue, stops it and sends the item first. */
  steer: (itemId: string, known?: QueuedMessage) => Promise<void>
  /**
   * The live turn's steers it has not read yet (`intent: 'steer'`), oldest first: the transcript shows them at the tail
   * of the reply, until each one's own row (the same id) arrives.
   */
  steers: QueuedMessage[]
  /** Messages whose delivery is uncertain: shown in the reply with Resend and Dismiss. */
  uncertain: QueuedMessage[]
  /**
   * Send now on the live turn's wait (`TurnState.steerWait`): its button, and the steer chord. It names the wait it was
   * shown for (`waitRev`), so one that comes after the wait changed (the tool ended and another began, a question
   * appeared) is refused and the new wait shows instead.
   */
  interrupt: (wait: SteerWaitState) => Promise<void>
  /** The wait Send now was pressed for and not refused: that wait takes no second one. */
  interrupting: SteerWaitState | null
  /** A person's answer to a message that may have been delivered: send it again, or dismiss it. */
  resolveUncertain: (itemId: string, action: 'resend' | 'dismiss') => Promise<void>
  remove: (itemId: string) => Promise<void>
  /** Saves a new order; shown at once, put back when the save fails. */
  reorder: (orderedIds: string[]) => Promise<void>
  /**
   * Replaces the item's text in place. With `expectedContent` (the content the edit started from) it is not saved
   * when the text changed meanwhile: `changed`, and the item shows the new text. A save closes the open edit.
   */
  edit: (itemId: string, content: string, expectedContent?: string) => Promise<QueueEditOutcome>
}

export type QueueEditOutcome = 'saved' | 'changed' | 'failed'

/** Send now on a message held for a compaction that had just finished: it goes first, with the compacted context. */
export const COMPACTION_FINISHED_NOTICE = 'Compaction already finished · sent first with the compacted context'

export function reorderByIds(items: QueuedMessage[], orderedIds: string[]): QueuedMessage[] {
  const byId = new Map(items.map((item) => [item.id, item]))
  const next: QueuedMessage[] = []
  for (const id of orderedIds) {
    const item = byId.get(id)
    if (item) next.push(item)
  }
  // Append any missing ids (race with remote updates) in prior order.
  for (const item of items) {
    if (!orderedIds.includes(item.id)) next.push(item)
  }
  return next
}

/**
 * The message the daemon just took from the front of the queue for its turn: the first waiting message, when it
 * is the only one that left the list. Not one removed or sent now here (`skip`), nor a list cleared at once.
 */
export function startingItem(previous: QueuedMessage[], next: QueuedMessage[], skip: (id: string) => boolean): QueuedMessage | null {
  const shown = previous.filter((item) => !item.internal)
  const head = shown.find((item) => item.state === 'pending' && item.intent === 'normal')
  if (!head || skip(head.id) || next.some((item) => item.id === head.id)) return null
  return shown.every((item) => item === head || next.some((entry) => entry.id === item.id)) ? head : null
}

/**
 * Whether a listed item is the message a copy shown while its send is on its way stands for: the same item, or the
 * item that send queued (the same `clientRequestId`), whichever of the list and the send's answer arrives first.
 */
export function sameQueuedSend(item: QueuedMessage, optimistic: QueuedMessage): boolean {
  return item.threadId === optimistic.threadId && (item.id === optimistic.id || Boolean(optimistic.clientRequestId && item.clientRequestId === optimistic.clientRequestId))
}

/**
 * Loads the thread's queue, keeps it in step with `queue:updated`, and wraps the queue's changes
 * (send now, remove, reorder, edit) with busy marks and error text.
 */
const EMPTY_QUEUE: QueuedMessage[] = []

// A visible side composer can recover its own edits and keep their attachments with it.
const sideQueueOwners = new Set<string>()

export function useThreadQueue({ threadId, unmade = false, sidePanel = false, optimisticItems = [], arrivedInThread, onQueueObserved, hold = null, onDraftToComposer, lastPromptId = null, lastPromptQueueItemId = null, turnSettingUp = false, replyTakesSteer = true }: UseThreadQueueOptions): ThreadQueue {
  const [loadedItems, setItems] = useState<QueuedMessage[]>([])
  const recentQueues = useRef(new Map<string, QueuedMessage[]>())
  const queueObserved = useRef(onQueueObserved)
  queueObserved.current = onQueueObserved
  // Messages known only from their send's answer (`keepAnswered`), by id, and the copy of them that renders.
  const answered = useRef(new Map<string, QueuedMessage>())
  const [answeredItems, setAnsweredItems] = useState<QueuedMessage[]>(EMPTY_QUEUE)
  const dropAnswered = useCallback((gone: (item: QueuedMessage) => boolean) => {
    let changed = false
    for (const item of [...answered.current.values()]) if (gone(item)) changed = answered.current.delete(item.id) || changed
    if (changed) setAnsweredItems([...answered.current.values()])
  }, [])
  const rememberQueue = useCallback((id: string, list: QueuedMessage[]) => {
    dropAnswered((item) => list.some((entry) => sameQueuedSend(entry, item)))
    const cache = recentQueues.current
    queueObserved.current?.(id, list, cache.get(id) ?? EMPTY_QUEUE)
    cache.delete(id)
    cache.set(id, list)
    if (cache.size > 8) cache.delete(cache.keys().next().value!)
  }, [dropAnswered])
  // The first queued message, just taken by the daemon for its turn, kept in the list until that turn's prompt shows
  // (the transcript's last prompt is no longer `promptId`, or is this message's).
  const [starting, setStarting] = useState<{ item: QueuedMessage; promptId: string | null } | null>(null)
  const lastPromptIdRef = useRef(lastPromptId)
  lastPromptIdRef.current = lastPromptId
  // Removed here: it leaves the list at once.
  const removing = useRef(new Set<string>())
  // The thread `items` were read for; null until the shown thread's list arrives.
  const [itemsThread, setItemsThread] = useState<string | null>(null)
  const listedItems = itemsThread === threadId ? loadedItems : (threadId && recentQueues.current.get(threadId)) || EMPTY_QUEUE
  const read = itemsThread === threadId || Boolean(threadId && recentQueues.current.has(threadId))
  // The list, then the messages it does not show yet.
  const items = useMemo(() => {
    const waiting = answeredItems.filter((item) => item.threadId === threadId && !listedItems.some((entry) => sameQueuedSend(entry, item)))
    return waiting.length ? [...listedItems, ...waiting] : listedItems
  }, [listedItems, answeredItems, threadId])
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  // Open edits and "your edit is in the composer" notices live in the app store, by thread: they outlast the thread
  // shown, and the open edits are saved with the profile's workspace, so a reload keeps them.
  const shownEdit = useAppStore((state) => (threadId ? state.queueEditDrafts[threadId] : undefined))
  const draftMoved = useAppStore((state) => Boolean(threadId && state.queueDraftNotices[threadId]))
  // The last list of each thread with an open edit seen while that thread was not shown: a save that fails there
  // decides on it.
  const hiddenLists = useRef(new Map<string, QueuedMessage[]>())
  // The queue of a thread being opened (`openingThreadId`): its select sends it before the view that shows the thread.
  const openingList = useRef<{ threadId: string; items: QueuedMessage[] } | null>(null)
  // A list is kept only while its thread has an open edit: a save, a cancel, a recovery or the thread's deletion
  // drops it, so the lists (and their images) do not pile up over a session.
  useEffect(() => useAppStore.subscribe((state, previous) => {
    if (state.queueEditDrafts === previous.queueEditDrafts) return
    for (const thread of hiddenLists.current.keys()) {
      if (!state.queueEditDrafts[thread]) hiddenLists.current.delete(thread)
    }
  }), [])
  const toComposer = useRef(onDraftToComposer)
  toComposer.current = onDraftToComposer
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({})
  const [interrupting, setInterrupting] = useState<SteerWaitState | null>(null)
  const itemsRef = useRef(items)
  itemsRef.current = items
  const listedRef = useRef(listedItems)
  listedRef.current = listedItems
  const itemsThreadRef = useRef(itemsThread)
  itemsThreadRef.current = itemsThread

  const threadIdRef = useRef(threadId)
  threadIdRef.current = threadId
  // Bumped by every load, every queue update, and when the thread changes or the component unmounts,
  // so a load that finishes or wakes late changes nothing and stops retrying.
  const loadGeneration = useRef(0)
  const retryTimer = useRef<number | null>(null)
  const loggedLoadFailure = useRef(false)
  // Bumped when the thread changes or the component unmounts, so a change that answers later (send now,
  // remove, reorder, edit) changes nothing in the thread shown now.
  const threadSession = useRef(0)
  /** Whether a change started now for `id` still belongs to the thread shown when it answers. */
  const changeScope = useCallback((id: string) => {
    const session = threadSession.current
    return () => threadSession.current === session && threadIdRef.current === id
  }, [])

  // A failed load is never shown: the last list stays, and the load keeps retrying quietly with
  // backoff until it succeeds or is superseded. Only the first failure of a streak is logged.
  // Resolves with the list it showed, or undefined when something newer took its place.
  const loadQueue = useCallback(async (id: string, onList?: (list: QueuedMessage[]) => void): Promise<QueuedMessage[] | undefined> => {
    // A load for a thread no longer shown must not supersede the shown thread's load.
    if (threadIdRef.current !== id) return
    const generation = ++loadGeneration.current
    const current = () => loadGeneration.current === generation && threadIdRef.current === id
    for (let attempt = 0; ; attempt += 1) {
      try {
        const list = await window.mousse.queue.list(id)
        if (!current()) return
        loggedLoadFailure.current = false
        rememberQueue(id, list)
        onList?.(list)
        setItems(list)
        setItemsThread(id)
        return list
      } catch (err) {
        if (!current()) return
        if (!loggedLoadFailure.current) {
          loggedLoadFailure.current = true
          console.warn('Loading the queued messages failed; retrying in the background.', err)
        }
        const delay = QUEUE_LOAD_RETRY_DELAYS_MS[attempt] ?? QUEUE_LOAD_RETRY_CAP_MS
        await new Promise<void>((resolve) => {
          retryTimer.current = window.setTimeout(resolve, delay)
        })
        if (!current()) return
      }
    }
  }, [rememberQueue])

  // The message of an open edit left the queue or started (sent, or removed elsewhere), here or while its thread
  // was not shown: the edit closes, and a draft with changes of its own goes to that thread's composer with the
  // message's attachments, so it is not lost. While a save is in flight this waits for its outcome: a saved edit
  // is not recovered. The message's text changed elsewhere while the draft has no changes: the draft follows it. An
  // edit read back after a reload gets the message's images again from the queue.
  const reconcileEdit = useCallback((thread: string, list: QueuedMessage[]) => {
    if (thread !== threadIdRef.current && sideQueueOwners.has(thread)) return
    const store = useAppStore.getState()
    const draft = store.queueEditDrafts[thread]
    if (!draft || draft.saving) return
    const item = list.find((entry) => entry.id === draft.itemId)
    const base = splitQueuedContent(queuedWords(draft.base, item?.origin))
    if (item && canEditQueued(item)) {
      if (item.content !== draft.base && draft.draft === base.text) {
        store.updateQueueEditDraft(thread, draft.itemId, (open) => ({ ...open, base: item.content, draft: splitQueuedContent(queuedWords(item.content, item.origin)).text, images: item.images }))
      } else if (!draft.images && item.images?.length && item.content === draft.base) {
        store.updateQueueEditDraft(thread, draft.itemId, (open) => ({ ...open, images: item.images }))
      }
      return
    }
    // Taken out of the store at once: a second update before the next render finds nothing to recover, and the
    // saved workspace no longer has it, so a reload does not recover it again.
    const taken = store.takeQueueEditDraft(thread, draft.itemId)
    hiddenLists.current.delete(thread)
    if (!taken) return
    const text = taken.draft.trim()
    const images = taken.images?.length ? taken.images : undefined
    // Changed is not the same as having text: an edit that cleared the text of a message with attachments still
    // gives the attachments back.
    if (text === base.text || (!text && !base.markers && !images)) return
    toComposer.current?.(thread, { text, markers: base.markers, itemId: draft.itemId, ...(images ? { images } : {}) })
    store.setQueueDraftNotice(thread, true)
    // The notice says what happened; an error about the same message (its edit refused) adds nothing.
    if (thread === threadIdRef.current) setError(null)
  }, [])

  // Rendered with the new list, so the message is never missing from both the queue and the transcript.
  const holdStarting = useCallback((id: string, next: QueuedMessage[]) => {
    const left = itemsThreadRef.current === id ? startingItem(listedRef.current, next, (itemId) => removing.current.has(itemId)) : null
    if (left) setStarting({ item: left, promptId: lastPromptIdRef.current })
  }, [])
  // The end of a reply settles its steers and starts the next message. The update that says so can be lost on its way
  // from another computer, and nothing else would take those rows away: a list that still has some is read again.
  const reply = useRef({ threadId, takesSteer: replyTakesSteer })
  useEffect(() => {
    const before = reply.current
    reply.current = { threadId, takesSteer: replyTakesSteer }
    if (!threadId || before.threadId !== threadId || !before.takesSteer || replyTakesSteer || !listedRef.current.length) return
    void loadQueue(threadId, (list) => holdStarting(threadId, list))
  }, [threadId, replyTakesSteer, loadQueue, holdStarting])

  const arrived = useRef(arrivedInThread)
  arrived.current = arrivedInThread
  // Wakes the messages that wait for their thread to be shown again. After the hook unmounts nothing is held.
  const shownWaiters = useRef(new Set<() => void>())
  useEffect(() => {
    for (const wake of [...shownWaiters.current]) wake()
  }, [threadId])
  useEffect(() => () => {
    answered.current.clear()
    for (const wake of [...shownWaiters.current]) wake()
  }, [])
  const keepAnswered = useCallback((item: QueuedMessage) => {
    const { id, threadId: thread } = item
    const settling = answered.current.has(id)
    answered.current.set(id, item)
    setAnsweredItems([...answered.current.values()])
    if (settling) return
    const profile = useAppStore.getState().profileId
    const held = () => answered.current.has(id) && useAppStore.getState().profileId === profile
    const isShown = () => threadIdRef.current === thread
    void settleAnsweredItem({
      held,
      shown: async () => {
        while (held() && !isShown()) {
          await new Promise<void>((resolve) => {
            const wake = () => { shownWaiters.current.delete(wake); resolve() }
            shownWaiters.current.add(wake)
          })
        }
      },
      // Read past the updates, which may be what went missing. A list an update overtook is not shown: it may be older.
      listed: async () => {
        for (;;) {
          const generation = loadGeneration.current
          const list = await window.mousse.queue.list(thread)
          const has = list.some((entry) => sameQueuedSend(entry, item))
          if (!has || !held()) return has
          if (!isShown()) throw new Error('The thread was left.')
          if (loadGeneration.current !== generation) continue
          loadGeneration.current += 1
          rememberQueue(thread, list)
          setItems(list)
          setItemsThread(thread)
          return true
        }
      },
      arrived: async () => {
        if (!arrived.current) return false
        const found = await arrived.current(thread, item)
        if (!found && !isShown()) throw new Error('The thread was left.')
        return found
      }
    }).then((outcome) => {
      if (outcome === 'dropped') return dropAnswered((entry) => entry.id === id)
      const kept = answered.current.get(id) ?? item
      dropAnswered((entry) => entry.id === id)
      if (outcome !== 'unclear') return
      const { text, markers } = splitQueuedContent(queuedWords(kept.content, kept.origin))
      toComposer.current?.(thread, { text, markers, itemId: id, ...(kept.images?.length ? { images: kept.images } : {}) })
      if (isShown()) setError(ANSWERED_ITEM_UNCLEAR)
    })
  }, [dropAnswered, rememberQueue])

  useEffect(() => {
    const cached = threadId ? recentQueues.current.get(threadId) : undefined
    setItems(cached ?? EMPTY_QUEUE)
    setStarting(null)
    removing.current.clear()
    setItemsThread(cached ? threadId : null)
    setError(null)
    setNotice(null)
    setBusyIds({})
    setInterrupting(null)
    // Prefer the select snapshot's queue:updated so we don't race thread.snapshot with queue.list.
    // Pushes for hidden threads also reconcile sends whose acknowledgements have yet to arrive.
    let settled = false
    if (sidePanel && threadId && !unmade) sideQueueOwners.add(threadId)
    const unsub = window.mousse.queue.onUpdated(({ threadId: updatedId, items: next }) => {
      if (sidePanel && updatedId !== threadId) return
      rememberQueue(updatedId, next)
      if (updatedId !== threadId) {
        if (updatedId === useAppStore.getState().openingThreadId) openingList.current = { threadId: updatedId, items: next }
        if (useAppStore.getState().queueEditDrafts[updatedId]) hiddenLists.current.set(updatedId, next)
        reconcileEdit(updatedId, next)
        return
      }
      settled = true
      loadGeneration.current += 1
      holdStarting(updatedId, next)
      setItems(next)
      setItemsThread(updatedId)
    })
    if (!threadId || unmade) return unsub
    const early = openingList.current
    openingList.current = null
    if (early?.threadId === threadId) {
      settled = true
      rememberQueue(threadId, early.items)
      setItems(early.items)
      setItemsThread(threadId)
    }
    const fallback = window.setTimeout(() => {
      if (!settled) void loadQueue(threadId)
    }, 120)
    return () => {
      unsub()
      if (sidePanel) sideQueueOwners.delete(threadId)
      window.clearTimeout(fallback)
      // The list this thread had when it stopped being shown, for an edit of it still saving.
      if (useAppStore.getState().queueEditDrafts[threadId] && itemsThreadRef.current === threadId) hiddenLists.current.set(threadId, listedRef.current)
      // Stops a load that is retrying for this thread, and makes its changes still in flight change nothing.
      loadGeneration.current += 1
      threadSession.current += 1
      loggedLoadFailure.current = false
      if (retryTimer.current !== null) window.clearTimeout(retryTimer.current)
      retryTimer.current = null
    }
  }, [threadId, unmade, sidePanel, loadQueue, reconcileEdit, rememberQueue, holdStarting])

  useEffect(() => {
    if (threadId && itemsThread === threadId) reconcileEdit(threadId, items)
  }, [threadId, itemsThread, items, shownEdit, reconcileEdit])

  const markBusy = useCallback((itemId: string, busy: boolean) => {
    setBusyIds((current) => {
      const next = { ...current }
      if (busy) next[itemId] = true
      else delete next[itemId]
      return next
    })
  }, [])

  // Every change below checks, once it answers, that its thread is still the one shown (`changeScope`):
  // the answer of a thread left behind neither shows nor reloads anything here.
  const reorder = useCallback(async (orderedIds: string[]) => {
    if (!threadId) return
    const live = changeScope(threadId)
    const previous = listedRef.current
    setItems(reorderByIds(itemsRef.current, orderedIds))
    try {
      const next = await window.mousse.queue.reorder(threadId, orderedIds)
      if (!live()) return
      setItems(next)
      setError(null)
    } catch (err) {
      if (!live()) return
      setItems(previous)
      setError(readableError(err, 'Could not reorder the queue.'))
      void loadQueue(threadId)
    }
  }, [threadId, loadQueue, changeScope])

  // A change to one message was refused. The queue is read again from the computer that runs the thread: a message it no
  // longer has leaves the list, and `gone` says so in place of the refusal; one it still has shows why it was refused.
  const refused = useCallback((itemId: string, line: string, code: string | undefined, live: () => boolean, gone: () => void) => {
    if (!threadId) return
    if (code !== 'queue_item_not_found') setError(line)
    void loadQueue(threadId).then((list) => {
      if (!live()) return
      if ((list ?? recentQueues.current.get(threadId) ?? EMPTY_QUEUE).some((item) => item.id === itemId)) { setError(line); return }
      setError((current) => (current === line ? null : current))
      gone()
    })
  }, [threadId, loadQueue])

  const remove = useCallback(async (itemId: string) => {
    if (!threadId) return
    const live = changeScope(threadId)
    markBusy(itemId, true)
    removing.current.add(itemId)
    try {
      await window.mousse.queue.remove(threadId, itemId)
      dropAnswered((item) => item.id === itemId)
      if (!live()) return
      setError(null)
    } catch (err) {
      // Still listed: if it leaves later, that is not this remove.
      removing.current.delete(itemId)
      if (!live()) return
      refused(itemId, readableError(err, 'Could not remove the queued message.'), errorCodeOf(err), live, () => {
        dropAnswered((item) => item.id === itemId)
        setNotice(ALREADY_LEFT_QUEUE)
      })
    } finally {
      if (live()) markBusy(itemId, false)
    }
  }, [threadId, refused, dropAnswered, markBusy, changeScope])

  // Send now requests in flight, by item: a second click before the first answers (and before the button shows
  // busy) sends nothing more. The message then shows in the reply it joins (a steer row of the queue) until the turn
  // reads it; one the turn cannot take stays first in the queue.
  const steering = useRef(new Set<string>())
  const steer = useCallback(async (itemId: string) => {
    if (!threadId) return
    const key = `${threadId}\n${itemId}`
    if (steering.current.has(key)) return
    steering.current.add(key)
    const live = changeScope(threadId)
    const stillQueued = 'Could not send it now; the reply may have ended. The message is still queued.'
    const item = itemsRef.current.find((entry) => entry.id === itemId)
    // Not in the queue any more: whether it was delivered decides if its text comes back.
    const gone = () => { if (item) keepAnswered(item) }
    markBusy(itemId, true)
    setError(null)
    setNotice(null)
    try {
      const sent = await window.mousse.queue.promoteToSteer(threadId, itemId)
      if (!live()) return
      if (!sent.ok) {
        refused(itemId, stillQueued, undefined, live, gone)
      } else if (sent.notice === 'compaction_finished') setNotice(COMPACTION_FINISHED_NOTICE)
    } catch (err) {
      if (!live()) return
      refused(itemId, readableError(err, stillQueued), errorCodeOf(err), live, gone)
    } finally {
      steering.current.delete(key)
      if (live()) markBusy(itemId, false)
    }
  }, [threadId, refused, keepAnswered, markBusy, changeScope])
  const interrupt = useCallback(async (wait: SteerWaitState): Promise<void> => {
    if (!threadId || sameSteerWait(wait, interrupting)) return
    setInterrupting(wait)
    // Refused or failed: the message still waits, and Send now is offered again.
    const { ok } = await window.mousse.queue.interrupt({ threadId, runId: wait.runId, waitRev: wait.waitRev }).catch(() => ({ ok: false }))
    if (!ok) setInterrupting((current) => (current === wait ? null : current))
  }, [threadId, interrupting])
  const resolveUncertain = useCallback(async (itemId: string, action: 'resend' | 'dismiss') => {
    if (!threadId) return
    const live = changeScope(threadId)
    markBusy(itemId, true)
    try {
      await window.mousse.queue.resolveUncertain(threadId, itemId, action, crypto.randomUUID())
      if (live()) setError(null)
    } catch (err) {
      if (!live()) return
      setError(readableError(err, action === 'resend' ? 'Could not send the message again.' : 'Could not dismiss the message.'))
      void loadQueue(threadId)
    } finally {
      if (live()) markBusy(itemId, false)
    }
  }, [threadId, loadQueue, markBusy, changeScope])

  // The editor stays open until the edit answers, so the item keeps its text until then. Its open edit learns the
  // outcome even when another thread is shown by then: saved closes it, anything else keeps the draft.
  const edit = useCallback(async (itemId: string, content: string, expectedContent?: string): Promise<QueueEditOutcome> => {
    if (!threadId) return 'failed'
    const thread = threadId
    const live = changeScope(threadId)
    markBusy(itemId, true)
    useAppStore.getState().updateQueueEditDraft(thread, itemId, (open) => ({ ...open, saving: true }))
    let outcome: QueueEditOutcome = 'failed'
    try {
      const { item, changed } = await window.mousse.queue.edit(threadId, itemId, content, expectedContent)
      outcome = changed ? 'changed' : 'saved'
      if (!live()) return 'failed'
      setItems((current) => current.map((entry) => (entry.id === item.id ? item : entry)))
      if (answered.current.has(item.id)) {
        answered.current.set(item.id, item)
        setAnsweredItems([...answered.current.values()])
      }
      if (changed) return 'changed'
      setError(null)
      return 'saved'
    } catch (err) {
      if (!live()) return 'failed'
      // The message left the queue meanwhile (it started): its draft goes to the composer, which says so.
      if (!itemsRef.current.some((entry) => entry.id === itemId)) return 'failed'
      setError(readableError(err, 'Could not edit the queued message.'))
      void loadQueue(threadId)
      return 'failed'
    } finally {
      // A deleted thread's edit is gone from the store: nothing here brings it back.
      useAppStore.getState().updateQueueEditDraft(thread, itemId, (open) => (outcome === 'saved' ? null : { ...open, saving: false }))
      if (live()) markBusy(itemId, false)
      // Not saved while the thread is not shown: the last list seen of it decides whether the draft is recovered.
      // (The thread shown decides on its own list, in the effect above.)
      const hidden = hiddenLists.current.get(thread)
      if (outcome !== 'saved' && thread !== threadIdRef.current && hidden) reconcileEdit(thread, hidden)
    }
  }, [threadId, loadQueue, markBusy, changeScope, reconcileEdit])

  const clearError = useCallback(() => setError(null), [])
  const clearNotice = useCallback(() => setNotice(null), [])
  const dismissDraftMoved = useCallback(() => {
    const thread = threadIdRef.current
    if (thread) useAppStore.getState().setQueueDraftNotice(thread, false)
  }, [])
  const editDraft = shownEdit ?? null
  const startEdit = useCallback((item: QueuedMessage, width: number | null) => {
    const thread = threadIdRef.current
    if (!thread) return
    // An agent's message opens on its words, not on the header Mousse wrote around them.
    useAppStore.getState().setQueueEditDraft(thread, { itemId: item.id, width, base: item.content, draft: splitQueuedContent(queuedWords(item.content, item.origin)).text, ...(item.images?.length ? { images: item.images } : {}) })
  }, [])
  const updateEdit = useCallback((patch: Partial<Pick<QueueEditDraft, 'base' | 'draft' | 'images'>>) => {
    const thread = threadIdRef.current
    const store = useAppStore.getState()
    const open = thread ? store.queueEditDrafts[thread] : undefined
    if (thread && open) store.updateQueueEditDraft(thread, open.itemId, (draft) => ({ ...draft, ...patch }))
  }, [])
  const closeEdit = useCallback(() => {
    const thread = threadIdRef.current
    const store = useAppStore.getState()
    const open = thread ? store.queueEditDrafts[thread] : undefined
    if (thread && open) store.updateQueueEditDraft(thread, open.itemId, () => null)
  }, [])

  // The message taken for its turn stays first until its turn's prompt shows in the transcript.
  const startingShown = starting && starting.item.threadId === threadId && lastPromptId === starting.promptId &&
    lastPromptQueueItemId !== starting.item.id && !items.some((item) => item.id === starting.item.id)
    ? starting.item
    : null
  useEffect(() => {
    if (!starting) return
    if (!startingShown) { setStarting(null); return }
    // Its turn's setup can take a minute: the prompt shows only after it. The wait for the prompt starts when it ends.
    if (turnSettingUp) return
    const timer = window.setTimeout(() => setStarting(null), STARTING_ITEM_HOLD_MS)
    return () => window.clearTimeout(timer)
  }, [starting, startingShown, turnSettingUp])
  // A steer (bound to the live turn) and a message whose delivery is uncertain show in the transcript, in the reply, not
  // here; so does one whose turn's prompt is in the transcript. A steer whose turn is still set up waits here, first.
  // Taken for its turn, it is that turn's prompt: the transcript shows it (`opening`), not the queue.
  const shown = useMemo(() => [
    ...items,
    ...optimisticItems.filter((optimistic) => optimistic.threadId === threadId && !items.some((item) => sameQueuedSend(item, optimistic)))
  ].filter((item) => !item.internal && (item.intent !== 'steer' || (!replyTakesSteer && item.state === 'steering')) && item.state !== 'uncertain' && item.state !== 'claimed' &&
    item.id !== lastPromptQueueItemId),
  [startingShown, items, optimisticItems, threadId, lastPromptQueueItemId, replyTakesSteer])
  const steers = useMemo(
    () => (replyTakesSteer ? items.filter((item) => !item.internal && item.intent === 'steer' && (item.state === 'steering' || item.state === 'claimed')) : EMPTY_QUEUE),
    [items, replyTakesSteer]
  )
  const uncertain = useMemo(() => items.filter((item) => !item.internal && item.state === 'uncertain'), [items])
  // Images the list sent by name only (a queue past its preview budget, a thread of another computer) are fetched while
  // the thread shows them, and drawn from what was fetched across the list's updates, which send them by name again.
  const fetchedImages = useSyncExternalStore(subscribeQueuedImages, queuedImagesVersion)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const shownWithImages = useMemo(() => (threadId ? withQueuedImageBytes(threadId, shown) : shown), [threadId, shown, fetchedImages])
  // The message taken for its turn shows its pictures in the transcript as it did in the queue.
  const opening = useMemo(() => (startingShown && threadId ? withQueuedImageBytes(threadId, [startingShown])[0] ?? startingShown : startingShown), [threadId, startingShown, fetchedImages])
  const withOpening = useMemo(() => (startingShown ? [startingShown, ...shown] : shown), [startingShown, shown])
  useEffect(() => {
    showQueuedImagesOf(threadId, withOpening)
    if (threadId) void hydrateQueuedImages(threadId, withOpening)
  }, [threadId, withOpening])
  useEffect(() => () => showQueuedImagesOf(null, []), [])
  // The message on its way into its turn takes no change.
  const busy = useMemo(() => (startingShown ? { ...busyIds, [startingShown.id]: true } : busyIds), [busyIds, startingShown])

  return useMemo(
    () => ({ threadId, items: shownWithImages, read, opening, keepAnswered, busyIds: busy, error, clearError, notice, clearNotice, draftMoved, dismissDraftMoved, editDraft, startEdit, updateEdit, closeEdit, hold, steer, steers, uncertain, interrupt, interrupting, resolveUncertain, remove, reorder, edit }),
    [threadId, shownWithImages, read, opening, keepAnswered, busy, error, clearError, notice, clearNotice, draftMoved, dismissDraftMoved, editDraft, startEdit, updateEdit, closeEdit, hold, steer, steers, uncertain, interrupt, interrupting, resolveUncertain, remove, reorder, edit]
  )
}
