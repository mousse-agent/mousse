import { useEffect, useRef, useState } from 'react'
import { useAppStore } from '../../stores/appStore'
import { useComposerNotice, type ComposerNoticeAction, type ComposerNoticeProps } from '../../components/ComposerNotice'
import { Check, Copy } from '../../lib/icons'
import { ipcErrorMessage } from '../../utils/voiceErrors'
import { DUBIOUS_OWNERSHIP_REASON, setupFailureFix } from '../../../shared/setupFailure'
import type { ThreadSetupFailure } from '../../../shared/types'

export type SetupFailureCopyState = 'idle' | 'copied' | 'failed'

export interface SetupFailureNoticeInput {
  failure: ThreadSetupFailure
  busy: boolean
  error: string | null
  /** Retry was pressed and setting up failed again for the same reason: nothing changed in between. */
  again?: boolean
  copy?: SetupFailureCopyState
  onRetry: () => void
  /** Copies `text` (the fix's command, or what Git said). */
  onCopy?: (text: string) => void
  onDismissError: () => void
}

/**
 * A thread whose message could not start because its worktree could not be set up (`Thread.setupFailure`), as the
 * composer's notice: the reason in one line, then what Git said (or, for a folder Git refuses, the command that trusts
 * it), Copy for that text, and Retry when the message was kept. The full wording is in the tooltip.
 */
export function setupFailureNotice({ failure, busy, error, again = false, copy = 'idle', onRetry, onCopy, onDismissError }: SetupFailureNoticeInput): ComposerNoticeProps {
  const fix = setupFailureFix(failure.detail)
  // A failure recorded before Mousse knew this case has the generic reason; the detail still says what it is.
  const reason = fix ? DUBIOUS_OWNERSHIP_REASON : failure.reason
  // The command is what the person needs, so the line before it stays short enough to leave it room.
  const line = fix ? "Git doesn't trust this project's folder" : reason
  const tooltip = [
    again ? 'Retry failed the same way: fix the cause first, then Retry.' : '',
    reason,
    failure.detail ? `Git said: ${failure.detail}` : '',
    fix ? `Another account owns ${fix.path}. To trust this folder, run once in ${fix.shell}:\n${fix.command}` : '',
    failure.retryable ? 'Retry sends the same message again on this thread.' : 'Send the message again to retry.'
  ].filter(Boolean).join('\n')
  const copyText = fix?.command ?? failure.detail
  const copyLabel = copy === 'copied' ? 'Copied' : copy === 'failed' ? 'Couldn’t copy' : fix ? 'Copy the command that trusts this folder' : 'Copy what Git said'
  const actions: ComposerNoticeAction[] = []
  if (copyText && onCopy) actions.push({ label: copyLabel, icon: copy === 'copied' ? <Check size={14} strokeWidth={1.8} /> : <Copy size={14} strokeWidth={1.8} />, onClick: () => onCopy(copyText) })
  if (failure.retryable) actions.push({ label: busy ? 'Retrying…' : 'Retry', title: 'Send the same message again on this thread', primary: true, blocked: busy, busy, onClick: onRetry })
  return {
    tone: 'error',
    label: "This thread's message didn't start",
    title: error ?? (again ? `Failed again. ${line}` : line),
    ...(fix ? { detail: fix.command } : failure.detail ? { detail: failure.detail } : {}),
    tooltip: error ? `${error}\n${tooltip}` : tooltip,
    actions,
    ...(error ? { onDismiss: onDismissError } : {})
  }
}

/** Why the thread's last message did not start, from the thread's record; undefined when it did. */
export function useSetupFailure(threadId: string | null | undefined): ThreadSetupFailure | undefined {
  return useAppStore((state) => (threadId ? state.threads.find((thread) => thread.id === threadId)?.setupFailure : undefined))
}

const COPIED_MS = 1500

/**
 * What a failure says, to tell a Retry that failed the same way from one that failed for a new reason. Git's own words
 * when there are any: a failure stored by an older Mousse has another reason for the same error.
 */
const failureKey = (failure: ThreadSetupFailure): string => failure.detail ? `detail:${failure.detail}` : `reason:${failure.reason}`

/** The notice for a thread whose worktree could not be set up. Shows nothing otherwise. */
export function SetupFailureNotice({ threadId }: { threadId?: string | null }) {
  const failure = useSetupFailure(threadId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copy, setCopy] = useState<SetupFailureCopyState>('idle')
  const [again, setAgain] = useState(false)
  // The failure Retry was pressed on: a new failure that says the same means nothing changed in between.
  const retried = useRef<{ threadId: string; at: string; key: string } | null>(null)
  // Another thread, or a new failure, starts clean.
  useEffect(() => {
    setBusy(false)
    setError(null)
    setCopy('idle')
    const pressed = retried.current?.threadId === threadId ? retried.current : null
    // Retry clears the failure first; the next one, if any, is the retry's outcome.
    const settled = Boolean(failure && pressed && pressed.at !== failure.at)
    setAgain(settled && pressed!.key === failureKey(failure!))
    if (!pressed || settled) retried.current = null
  }, [threadId, failure?.at])
  useEffect(() => {
    if (copy !== 'copied') return
    const timer = setTimeout(() => setCopy('idle'), COPIED_MS)
    return () => clearTimeout(timer)
  }, [copy])
  const retry = async (): Promise<void> => {
    if (busy || !threadId) return
    if (failure) retried.current = { threadId, at: failure.at, key: failureKey(failure) }
    setBusy(true)
    setError(null)
    try {
      await window.mousse.orchestrator.retrySetup(threadId)
    } catch (failed) {
      setError(ipcErrorMessage(failed) || "Couldn't send it again.")
    } finally {
      setBusy(false)
    }
  }
  const copyText = async (text: string): Promise<void> => {
    try {
      if (!navigator.clipboard) throw new Error('No clipboard')
      await navigator.clipboard.writeText(text)
      setCopy('copied')
    } catch {
      setCopy('failed')
    }
  }
  useComposerNotice(failure ? setupFailureNotice({ failure, busy, error, again, copy, onRetry: () => void retry(), onCopy: (text) => void copyText(text), onDismissError: () => setError(null) }) : null)
  return null
}
