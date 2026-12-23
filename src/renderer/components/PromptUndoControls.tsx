import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight, IconArrowBackUp, Pencil } from '../lib/icons'
import { showToast } from './ui/Toast'
import { failureTone } from '../lib/actionToast'
import { useAppStore } from '../stores/appStore'
import { isSessionClosing, readableError } from '../lib/errorText'
import { pendingChangesDetails, type PendingChangesDetails } from '../../shared/workspace'
import { PendingChangesNotice } from './PendingChangesNotice'
import { useComposerNotice, type ComposerNoticeProps } from './ComposerNotice'
import { invalidateThreadActionHistory, readPromptHistory, type ThreadActionHistory } from '../utils/threadActionHistory'
import { editablePromptAction, isRestoreReview, type PromptHistory, type RestoreReview } from '../../shared/promptHistory'
import { useThreadCached } from '../hooks/useThreadFreshness'
import { UndoConfirm } from './UndoConfirm'

export interface PromptUndoState {
  threadId?: string | null
  /** What the prompts show (Undo, Redo, Edit, versions); null while a turn runs or the history can't be read. */
  history: PromptHistory | null
  busy: boolean
  working: boolean
  /** A failed Undo or Redo the person asked for. Background history reads never set it. */
  error: string | null
  changes: { details: PendingChangesDetails; retry: () => void } | null
  /** What a finished Undo or Redo wants said next to its result, such as commits that were already pushed. */
  notice: string | null
  /** An Undo that was asked for and waits: for its files (no `review` yet), then for the person to confirm them. */
  question: UndoQuestion | null
  /** Asks what Undo would change, or undoes what `question` shows. It undoes at once when no file would change. */
  undo: (messageId: string, confirmed?: RestoreReview) => Promise<void>
  closeQuestion: () => void
  redo: () => Promise<void>
  clearError: () => void
  clearNotice: () => void
  /** Reads the prompts' history again, after a change this window made that no event reports to it. */
  refresh: () => void
}
interface UndoQuestion { messageId: string; journalGeneration: number; review?: RestoreReview }
const PromptUndoContext = createContext<PromptUndoState | null>(null)

/** Undo and Redo return a refusal over a conflict instead of throwing it, so its details survive IPC. */
function throwPendingChanges(result: unknown): void {
  if (result && typeof result === 'object' && 'pendingChangesError' in result) throw result.pendingChangesError
}

/** The line a finished Undo or Redo returned with its action, if any. */
function noticeOf(result: unknown): string | null {
  const action = result && typeof result === 'object' ? (result as { action?: unknown }).action : undefined
  const notice = action && typeof action === 'object' ? (action as { notice?: unknown }).notice : undefined
  return typeof notice === 'string' && notice ? notice : null
}

/** True when two history reads say the same thing (each read arrives as a new object). */
export function sameHistory(a: PromptHistory | null, b: PromptHistory | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * One read of the prompts' history for the entire visible transcript. It is read when the thread opens, when a turn
 * ends, when the transcript changes, when the service says the history changed or a turn settled (`actions.onUpdated`,
 * which a thread on another computer forwards too) and when such a thread's copy is current again after its stream was down;
 * never on a timer. Undo and Redo read it again before they act.
 */
export function PromptUndoProvider({ threadId, busy, revision, children }: {
  threadId?: string | null; busy: boolean; revision: unknown; children: ReactNode
}) {
  const profileId = useAppStore(state => state.profileId)
  const [history, setHistory] = useState<PromptHistory | null>(null)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** Discard for an Undo refused over a conflict, and the prompt to undo again afterwards. */
  const [changes, setChanges] = useState<{ details: PendingChangesDetails; retry: () => void } | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [question, setQuestion] = useState<UndoQuestion | null>(null)
  const pending = useRef(false)
  const binding = useRef({ threadId, profileId, busy })
  binding.current = { threadId, profileId, busy }
  const isCurrent = useCallback(() => binding.current.threadId === threadId
    && binding.current.profileId === profileId && useAppStore.getState().profileId === profileId, [threadId, profileId])
  /** The latest read: an older one that answers after it is dropped. */
  const latestRead = useRef(0)

  /** Reads the prompts' history now and shows it; an unchanged history keeps its object, so the prompts do not re-render. */
  const refresh = useCallback(() => {
    if (!threadId || binding.current.busy || !isCurrent()) return
    const read = ++latestRead.current
    void readPromptHistory(threadId).then(value => {
      if (read === latestRead.current && isCurrent()) setHistory(previous => sameHistory(previous, value) ? previous : value)
    }).catch(() => {
      // A background read says nothing: Undo hides until the next change or a reconnect brings a read that succeeds.
      // An away computer is shown by the bar above the thread; a closing window needs nothing at all.
      if (read === latestRead.current && isCurrent()) setHistory(null)
    })
  }, [threadId, isCurrent])

  useEffect(() => {
    setHistory(null); setError(null); setChanges(null); setNotice(null); setQuestion(null)
    if (!threadId || busy) { latestRead.current++; return }
    refresh()
  }, [threadId, profileId, busy, revision, refresh])

  // A save, Undo, Redo, Git action or retention change, in this window or any other, here or on the thread's computer.
  useEffect(() => {
    if (!threadId) return
    return window.mousse.actions.onUpdated?.(event => { if (event?.threadId === threadId) refresh() })
  }, [threadId, refresh])

  // A thread of another computer whose copy was out of date is current again: its stream reconnected and caught up.
  // Changes made there meanwhile sent no `actions.updated` here, and the transcript may be the same, so read again.
  const cached = useThreadCached(threadId)
  const wasCached = useRef(cached)
  useEffect(() => {
    const was = wasCached.current
    wasCached.current = cached
    if (was && !cached) refresh()
  }, [cached, refresh])

  const undo = async (messageId: string, confirmed?: RestoreReview) => {
    const target = history?.undoTarget
    if (!threadId || !target || target.messageId !== messageId || busy || pending.current) return
    const asked = { messageId, journalGeneration: target.journalGeneration }
    pending.current = true; setWorking(Boolean(confirmed)); setError(null); setChanges(null); setNotice(null); setQuestion(confirmed ? null : asked)
    try {
      const fresh = await readPromptHistory(threadId)
      if (!isCurrent() || binding.current.busy) throw new Error('The active conversation changed. Review it before undoing.')
      if (fresh.undoTarget?.actionId !== target.actionId || fresh.undoTarget.turnId !== target.turnId
        || fresh.undoTarget.messageId !== messageId || fresh.undoTarget.journalGeneration !== target.journalGeneration) {
        latestRead.current++; setHistory(fresh)
        throw new Error('Conversation history changed. Review the latest prompt and try again.')
      }
      const result = await window.mousse.actions.undoLatest(threadId, target.journalGeneration, target.turnId, confirmed?.diffSha)
      throwPendingChanges(result)
      if (isRestoreReview(result)) {
        // Closed while its files were read: it stays closed. A confirmed one whose files changed since is asked again.
        if (isCurrent()) setQuestion(open => confirmed || open ? { ...asked, review: result } : null)
        return
      }
      if (isCurrent()) { setNotice(noticeOf(result)); setQuestion(null) }
      // The daemon publishes the restored transcript; never remove messages locally.
      invalidateThreadActionHistory(threadId)
      const read = ++latestRead.current
      const next = await readPromptHistory(threadId)
      if (read === latestRead.current && isCurrent()) setHistory(next)
    } catch (cause) {
      if (isCurrent() && !isSessionClosing(cause)) {
        setQuestion(null)
        setError(readableError(cause, 'Undo did not finish. Try again.'))
        const details = pendingChangesDetails(cause)
        if (details) setChanges({ details, retry: () => void undo(messageId) })
      }
    } finally {
      pending.current = false
      if (isCurrent()) setWorking(false)
    }
  }

  const redo = async () => {
    const target = history?.redoTarget
    if (!threadId || !target || busy || pending.current) return
    pending.current = true; setWorking(true); setError(null); setChanges(null); setNotice(null)
    try {
      const fresh = await readPromptHistory(threadId)
      if (!isCurrent() || binding.current.busy) throw new Error('The active conversation changed. Review it before redoing.')
      if (fresh.redoTarget?.actionId !== target.actionId || fresh.redoTarget.turnId !== target.turnId
        || fresh.redoTarget.journalGeneration !== target.journalGeneration) {
        latestRead.current++; setHistory(fresh)
        throw new Error('Conversation history changed. This turn can no longer be redone.')
      }
      const result = await window.mousse.actions.redo(threadId, target.journalGeneration)
      throwPendingChanges(result)
      if (isCurrent()) setNotice(noticeOf(result))
      invalidateThreadActionHistory(threadId)
      const read = ++latestRead.current
      const next = await readPromptHistory(threadId)
      if (read === latestRead.current && isCurrent()) setHistory(next)
    } catch (cause) {
      if (isCurrent() && !isSessionClosing(cause)) {
        setError(readableError(cause, 'Redo did not finish. Try again.'))
        const details = pendingChangesDetails(cause)
        if (details) setChanges({ details, retry: () => void redo() })
      }
    } finally {
      pending.current = false
      if (isCurrent()) setWorking(false)
    }
  }

  // Every prompt in the transcript reads this context: a new value on each render (each keystroke in the
  // composer re-renders the shell) would re-render all of them. The actions keep one identity and run the
  // latest closure.
  const actions = useRef({ undo, redo })
  actions.current = { undo, redo }
  const stableUndo = useCallback((messageId: string, confirmed?: RestoreReview) => actions.current.undo(messageId, confirmed), [])
  const stableRedo = useCallback(() => actions.current.redo(), [])
  const clearError = useCallback(() => { setError(null); setChanges(null) }, [])
  const clearNotice = useCallback(() => setNotice(null), [])
  const closeQuestion = useCallback(() => setQuestion(null), [])
  const value = useMemo(
    () => ({ threadId, history, busy, working, error, changes, notice, question, undo: stableUndo, redo: stableRedo, clearError, clearNotice, closeQuestion, refresh }),
    [threadId, history, busy, working, error, changes, notice, question, stableUndo, stableRedo, clearError, clearNotice, closeQuestion, refresh]
  )
  return <PromptUndoContext.Provider value={value}>
    {children}
  </PromptUndoContext.Provider>
}

/**
 * Redo, progress and a failed Undo or Redo, as the composer's notice. Null when there is nothing to say, or
 * when a conflict refused the Undo: `PromptUndoNotice` then shows the notice with Discard instead.
 */
export function promptUndoNotice(state: PromptUndoState): ComposerNoticeProps | null {
  const { history, busy, working, error, changes, notice } = state
  if (error) return changes && state.threadId ? null : { tone: 'error', title: error, onDismiss: state.clearError }
  if (working) return { tone: 'info', title: 'Updating conversation…' }
  const undone = Boolean(history?.redoTarget)
  if (!undone && !notice) return null
  return {
    tone: 'info',
    title: undone ? 'Turn undone' : notice!,
    ...(undone && notice ? { detail: notice } : {}),
    ...(undone ? { actions: [{ label: 'Redo', title: 'Redo last undo', disabled: busy, onClick: () => void state.redo() }] } : {}),
    ...(notice ? { onDismiss: state.clearNotice } : {})
  }
}

/** The Undo notice above the composer. It renders inside the composer block, so it shares the composer's one notice slot. */
export function PromptUndoNotice() {
  const state = useContext(PromptUndoContext)
  useComposerNotice(state ? promptUndoNotice(state) : null)
  const { threadId, error, changes } = state ?? {}
  if (!state || !error || !changes || !threadId) return null
  return <PendingChangesNotice threadId={threadId} message={error} details={changes.details}
    onResolved={() => { state.clearError(); changes.retry() }} onDismiss={state.clearError} />
}

/** The thread whose prompts the toolbar shows; null outside a thread's chat. */
export function usePromptThreadId(): string | null {
  return useContext(PromptUndoContext)?.threadId ?? null
}

/**
 * This is the actual control in each prompt toolbar, not a parallel history action. It shows the files Undo would change
 * now and undoes on confirm; when there are none it undoes at once. `onOpenChange` keeps the toolbar shown meanwhile.
 */
export function PromptUndoButton({ messageId, onOpenChange }: { messageId: string; onOpenChange?: (open: boolean) => void }) {
  const state = useContext(PromptUndoContext)
  const target = state?.history?.undoTarget?.messageId === messageId ? state.history.undoTarget : undefined
  const anchorRef = useRef<HTMLButtonElement>(null)
  // Once the history it was asked about changes, the question closes.
  const question = target && state?.question?.messageId === messageId && state.question.journalGeneration === target.journalGeneration ? state.question : undefined
  const open = question !== undefined
  useEffect(() => { onOpenChange?.(open) }, [open, onOpenChange])
  if (!state || !target) return null
  const available = !state.busy && !state.working
  const reason = state.working ? 'Undoing turn…' : state.busy ? 'Wait for the active turn to finish before undoing.'
    : 'Undo this turn'
  const review = question?.review
  return <>
    <button ref={anchorRef} type="button" aria-label="Undo" title={reason} disabled={!available}
      aria-haspopup="dialog" aria-expanded={open}
      onClick={() => { if (available) open ? state.closeQuestion() : void state.undo(messageId) }}
      onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}
      className="size-6 flex items-center justify-center rounded-md opacity-50 bg-transparent enabled:hover:opacity-100 enabled:hover:bg-an-foreground/10 aria-expanded:opacity-100 aria-expanded:bg-an-foreground/10 disabled:cursor-not-allowed">
      <IconArrowBackUp className="w-3.5 h-3.5 text-an-foreground-muted" />
    </button>
    {review && <UndoConfirm open={available} anchorRef={anchorRef} review={review} onConfirm={() => void state.undo(messageId, review)} onClose={state.closeQuestion} />}
  </>
}

/**
 * Whether the prompt of turn `turnId` can be edited: its turn finished on the active conversation branch, recorded the
 * files and conversation before it began, and no turn runs now. A fork's copies of its source name no turn. A thread with
 * no Git worktree has none.
 */
export function editablePrompt(history: ThreadActionHistory | null, turnId: string | undefined): ThreadActionHistory['actions'][number] | undefined {
  return history && !history.editsUnavailable ? editablePromptAction(history.actions, history.activeBranchId, turnId) : undefined
}

/** The editable turns of one history read, made once for all the prompts that ask. */
const editableTurnSets = new WeakMap<PromptHistory, ReadonlySet<string>>()
function editableTurns(history: PromptHistory): ReadonlySet<string> {
  let turns = editableTurnSets.get(history)
  if (!turns) editableTurnSets.set(history, turns = new Set(history.editableTurnIds))
  return turns
}

/** Edit on a prompt: opens it for editing (which reads the whole history again first). Hidden when the prompt can't be edited. */
export function PromptEditButton({ turnId, onEdit }: { turnId?: string; onEdit: () => void }) {
  const state = useContext(PromptUndoContext)
  if (!state || state.busy || state.working || !turnId || !state.history || !editableTurns(state.history).has(turnId)) return null
  return <button type="button" aria-label="Edit" title="Edit message. The conversation continues from here; files stay as they are."
    onClick={onEdit} onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}
    className="size-6 flex items-center justify-center rounded-md opacity-50 bg-transparent hover:opacity-100 hover:bg-an-foreground/10">
    <Pencil className="w-3.5 h-3.5 text-an-foreground-muted" />
  </button>
}

/**
 * "Edited ‹ 2/3 ›" under an edited prompt, always shown: each version is a conversation branch, and switching shows its
 * conversation. Files stay as they are. Hidden when the prompt has one version.
 */
export function PromptVersionSwitcher({ turnId }: { turnId?: string }) {
  const state = useContext(PromptUndoContext)
  const [switching, setSwitching] = useState(false)
  const entry = turnId ? state?.history?.promptVersions?.find((item) => item.turnId === turnId) : undefined
  if (!state?.threadId || !entry || entry.versions.length < 2) return null
  const threadId = state.threadId
  const disabled = state.busy || state.working || switching
  const go = (index: number) => {
    const branchId = entry.versions[index]
    if (disabled || !branchId) return
    setSwitching(true)
    void window.mousse.actions.activateBranch({ threadId, conversationBranchId: branchId })
      .then(() => { invalidateThreadActionHistory(threadId); state.refresh() })
      .catch((error: unknown) => { showToast({ tone: failureTone(error), message: readableError(error, "Couldn't switch to that version. Try again.") }) })
      .finally(() => setSwitching(false))
  }
  const arrow = 'size-6 flex items-center justify-center rounded-md opacity-50 bg-transparent enabled:hover:opacity-100 enabled:hover:bg-an-foreground/10 disabled:opacity-25 disabled:cursor-default'
  return <div className="flex justify-end pt-1"><span className="flex items-center gap-0.5 text-xs tabular-nums text-an-foreground-muted" data-find-ignore onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}>
    <span className="pr-1">Edited</span>
    <button type="button" aria-label="Previous version" title="Previous version (conversation only)" className={arrow} disabled={disabled || entry.current === 0} onClick={() => go(entry.current - 1)}>
      <ChevronLeft className="w-3.5 h-3.5 text-an-foreground-muted" />
    </button>
    <span aria-label={`Version ${entry.current + 1} of ${entry.versions.length}`}>{entry.current + 1}/{entry.versions.length}</span>
    <button type="button" aria-label="Next version" title="Next version (conversation only)" className={arrow} disabled={disabled || entry.current === entry.versions.length - 1} onClick={() => go(entry.current + 1)}>
      <ChevronRight className="w-3.5 h-3.5 text-an-foreground-muted" />
    </button>
  </span></div>
}
