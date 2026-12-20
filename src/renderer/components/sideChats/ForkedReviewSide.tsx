import { useState } from 'react'
import type { SubagentForkOrigin, SubagentSummary } from '../../../shared/subagents'
import { SUBAGENT_TAKEAWAY_MAX_CHARS } from '../../../shared/subagents'
import { lastReplyMarkdown } from '../../chat/components/agent-elements/tools/subagent-card-logic'
import { removeTakeaway, sendTakeaway, takeawayDraft, tooltipText } from '../../lib/subagentTakeaway'
import { useSideChatsStore } from '../../stores/sideChatsStore'
import { Check, X } from '../../lib/icons'

/**
 * A forked subagent beside its parent (issue #3456): where its conversation came from, and its takeaway for the parent's
 * next message. Ordinary subagents and side chats show neither.
 */

/** "Forked from this thread · read-only", with the passage the review was asked about. */
export function ForkedBreadcrumb({ origin }: { origin: SubagentForkOrigin }) {
  const excerpt = origin.excerpt?.text.trim()
  return (
    <div className="side-chat-fork-origin">
      <p className="side-chat-fork">{origin.readOnly ? 'Forked from this thread · read-only' : 'Forked from this thread'}</p>
      {excerpt && <blockquote className="side-chat-fork-excerpt" title={tooltipText(excerpt)}>{excerpt}</blockquote>}
    </div>
  )
}

const NO_MESSAGES: readonly never[] = []

/**
 * Send takeaways to main: an editable copy of the review's latest reply, attached to the parent's next message. Once
 * attached it says so, with Edit and Remove, until the parent's next message takes it.
 */
export function TakeawayBar({ parentThreadId, subagent }: { parentThreadId: string; subagent: SubagentSummary }) {
  const transcript = useSideChatsStore((state) => state.transcripts[subagent.childThreadId] ?? NO_MESSAGES)
  const reply = lastReplyMarkdown(transcript)
  const pending = subagent.pendingTakeaway
  const [draft, setDraft] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const attach = async () => {
    if (draft === null || busy) return
    setBusy(true)
    setError(null)
    try {
      const result = await sendTakeaway({
        threadId: parentThreadId,
        childThreadId: subagent.childThreadId,
        text: draft,
        attach: (request) => window.mousse.subagents.attachTakeaway(request)
      })
      if (result.attached) setDraft(null)
      else setError(result.message)
    } finally {
      setBusy(false)
    }
  }

  const remove = async () => {
    if (!pending || busy) return
    setBusy(true)
    setError(null)
    try {
      const result = await removeTakeaway({ threadId: parentThreadId, transferId: pending.transferId }, subagent.childThreadId, (request) => window.mousse.subagents.cancelTakeaway(request))
      if (!result.cancelled && result.code === 'delivering') setError(result.message)
    } catch (caught) {
      setError(caught instanceof Error && caught.message ? caught.message : "Couldn't remove the takeaway.")
    } finally {
      setBusy(false)
    }
  }

  if (draft !== null) {
    const empty = !draft.trim()
    return (
      <div className="side-thread-takeaway is-editing" role="group" aria-label="Takeaway for the main thread">
        <textarea
          className="side-thread-takeaway-text"
          aria-label="Takeaway"
          value={draft}
          maxLength={SUBAGENT_TAKEAWAY_MAX_CHARS}
          rows={5}
          autoFocus
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setDraft(null)
          }}
        />
        {error && <p className="side-thread-takeaway-error" role="alert">{error}</p>}
        <div className="side-thread-takeaway-actions">
          <button type="button" className="settings-btn" disabled={busy} onClick={() => { setDraft(null); setError(null) }}>Cancel</button>
          <button type="button" className="settings-btn" disabled={busy || empty} onClick={() => void attach()}>Attach to next message</button>
        </div>
      </div>
    )
  }

  if (pending) {
    return (
      <div className="side-thread-takeaway is-attached">
        <Check size={13} className="side-thread-takeaway-icon" aria-hidden />
        <span className="side-thread-takeaway-label" role="status" title={tooltipText(pending.text)}>Takeaway ready for next message</span>
        <button type="button" className="side-thread-takeaway-link" disabled={busy} onClick={() => { setError(null); setDraft(pending.text) }}>Edit</button>
        <button type="button" className="side-thread-action" disabled={busy} aria-label="Remove takeaway" title="Remove takeaway" onClick={() => void remove()}>
          <X size={13} aria-hidden />
        </button>
        {error && <p className="side-thread-takeaway-error" role="alert">{error}</p>}
      </div>
    )
  }

  if (!reply) return null
  return (
    <div className="side-thread-takeaway">
      <button type="button" className="side-thread-takeaway-link" onClick={() => { setError(null); setDraft(takeawayDraft(reply)) }}>
        Send takeaways to main
      </button>
    </div>
  )
}
