import { useEffect, useRef, useState } from 'react'
import { useAppStore } from '../../stores/appStore'
import { useComposerNotice, type ComposerNoticeAction, type ComposerNoticeProps } from '../../components/ComposerNotice'
import { Check, Copy } from '../../lib/icons'
import { ipcErrorMessage } from '../../utils/voiceErrors'
import { DUBIOUS_OWNERSHIP_REASON, filesInTheWay, setupFailureFix } from '../../../shared/setupFailure'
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
  /**
   * Trust this folder, for a folder Git refuses because another account owns it: adds it to the person's global Git
   * config as a `safe.directory`, then retries when the message was kept.
   */
  onTrust?: () => void
  /** Copies `text` (the fix's command, or what Git said). */
  onCopy?: (text: string) => void
  onDismissError: () => void
}

/**
 * A thread whose message could not start because its worktree could not be set up (`Thread.setupFailure`), as the
 * composer's notice: the reason in one line, then what Git said (or, for a folder Git refuses, the command that trusts
 * it), Copy for that text, and Retry when the message was kept. For a folder Git refuses, Trust this folder runs that
 * command when pressed (and retries), so the person need not open a shell. The full wording is in the tooltip.
 */
export function setupFailureNotice({ failure, busy, error, again = false, copy = 'idle', onRetry, onTrust, onCopy, onDismissError }: SetupFailureNoticeInput): ComposerNoticeProps {
  const fix = setupFailureFix(failure.detail)
  // A failure recorded before Mousse knew this case has the generic reason; the detail still says what it is.
  const reason = fix ? DUBIOUS_OWNERSHIP_REASON : failure.reason
  // The command is what the person needs, so the line before it stays short enough to leave it room.
  // The files in the way are what the person has to look at: they are named on the line, whole.
  const files = fix ? undefined : filesInTheWay(failure.detail)
  const line = fix ? "Git doesn't trust this project's folder" : files ? `Couldn't set up this thread's worktree. In the way: ${[...files.names, ...(files.more ? [`and ${files.more} more`] : [])].join(', ')}` : reason
  const tooltip = [
    again ? 'Retry failed the same way: fix the cause first, then Retry.' : '',
    reason,
    failure.detail ? `Git said: ${failure.detail}` : '',
    fix ? `Another account owns ${fix.path}. To trust this folder, press ${trustLabel(failure)}, or run once in ${fix.shell}:\n${fix.command}` : '',
    failure.retryable ? 'Retry sends the same message again on this thread.' : 'Send the message again to retry.'
  ].filter(Boolean).join('\n')
  const copyText = fix?.command ?? failure.detail
  const copyLabel = copy === 'copied' ? 'Copied' : copy === 'failed' ? 'Couldn’t copy' : fix ? 'Copy the command that trusts this folder' : 'Copy what Git said'
  const actions: ComposerNoticeAction[] = []
  if (copyText && onCopy) actions.push({ label: copyLabel, icon: copy === 'copied' ? <Check size={14} strokeWidth={1.8} /> : <Copy size={14} strokeWidth={1.8} />, onClick: () => onCopy(copyText) })
  // Trusting the folder is what lets the next try work, so it is the action the notice asks for; Retry stays for a
  // folder trusted some other way.
  const trusts = Boolean(fix && onTrust)
  if (fix && onTrust) actions.push({ label: busy ? 'Trusting…' : trustLabel(failure), title: `Adds ${fix.path} to safe.directory in your global Git config${failure.retryable ? ', then sends the same message again' : ''}`, primary: true, blocked: busy, busy, onClick: onTrust })
  if (failure.retryable) actions.push({ label: busy && !trusts ? 'Retrying…' : 'Retry', title: 'Send the same message again on this thread', primary: !trusts, blocked: busy, busy: busy && !trusts, onClick: onRetry })
  return {
    tone: 'error',
    label: "This thread's message didn't start",
    title: error ?? (again ? `Failed again. ${line}` : line),
    // Without Git's words, the reason is all there is: which folder it is and what to do about it.
    ...(fix ? { detail: fix.command } : files ? { wrap: true } : failure.detail ? { detail: failure.detail } : { wrap: true }),
    tooltip: error ? `${error}\n${tooltip}` : tooltip,
    actions,
    ...(error ? { onDismiss: onDismissError } : {})
  }
}

/** The Trust this folder button's text: it also retries when the message was kept. */
const trustLabel = (failure: ThreadSetupFailure): string => failure.retryable ? 'Trust folder and retry' : 'Trust this folder'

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
  const trust = async (): Promise<void> => {
    if (busy || !threadId || !failure) return
    // The failure the person saw: a newer one (another window sent meanwhile) is neither trusted nor retried for them.
    const seen = failure.at
    setBusy(true)
    setError(null)
    try {
      await window.mousse.orchestrator.trustSetupFolder(threadId, seen)
    } catch (failed) {
      setError(ipcErrorMessage(failed) || "Couldn't trust this folder.")
      setBusy(false)
      return
    }
    setBusy(false)
    // Trusted: the kept message goes again, as Retry sends it.
    const now = useAppStore.getState().threads.find((thread) => thread.id === threadId)?.setupFailure
    if (failure.retryable && now?.at === seen) await retry()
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
  useComposerNotice(failure ? setupFailureNotice({ failure, busy, error, again, copy, onRetry: () => void retry(), onTrust: () => void trust(), onCopy: (text) => void copyText(text), onDismissError: () => setError(null) }) : null)
  return null
}
