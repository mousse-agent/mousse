import { useState } from 'react'
import type { SubagentSummary } from '../../shared/subagents'
import { removeTakeaway, tooltipText } from '../lib/subagentTakeaway'
import { Paperclip, X } from '../lib/icons'
import '../styles/composerReview.css'

/**
 * Takeaways this thread's subagents left for its next message (issue #3456), above its composer: one quiet line each,
 * saying it goes with the next message, with × to take it back. Nothing shows while there are none.
 */
export function ComposerTakeaways({ threadId, subagents }: { threadId: string; subagents: readonly SubagentSummary[] }) {
  const [removing, setRemoving] = useState<string | null>(null)
  // Why the last × did not take a takeaway back, by its transfer id.
  const [error, setError] = useState<{ transferId: string; message: string } | null>(null)
  const pending = subagents.filter((subagent) => subagent.pendingTakeaway)
  if (pending.length === 0) return null
  return (
    <div className="composer-review composer-takeaways" data-find-ignore>
      {pending.map((subagent) => {
        const takeaway = subagent.pendingTakeaway!
        const name = subagent.title.trim() || 'Subagent'
        return (
          <div key={takeaway.transferId}>
          <div className="composer-review-line composer-review-anchor composer-takeaway" title={tooltipText(takeaway.text)}>
            <Paperclip size={13} className="composer-review-icon" aria-hidden />
            <span className="composer-review-anchor-text">Takeaway from {name} goes with your next message</span>
            <button
              type="button"
              className="composer-review-remove"
              aria-label={`Remove takeaway from ${name}`}
              title="Remove takeaway"
              disabled={removing === takeaway.transferId}
              onClick={() => {
                setRemoving(takeaway.transferId)
                setError(null)
                void removeTakeaway({ threadId, transferId: takeaway.transferId }, subagent.childThreadId, (request) => window.mousse.subagents.cancelTakeaway(request))
                  .then(
                    (result) => { if (!result.cancelled && result.code === 'delivering') setError({ transferId: takeaway.transferId, message: result.message }) },
                    (caught: unknown) => setError({ transferId: takeaway.transferId, message: caught instanceof Error && caught.message ? caught.message : "Couldn't remove the takeaway." })
                  )
                  .finally(() => setRemoving((current) => (current === takeaway.transferId ? null : current)))
              }}
            >
              <X size={13} aria-hidden />
            </button>
          </div>
          {error?.transferId === takeaway.transferId && (
            <p className="composer-review-refusal" role="alert"><span className="composer-review-refusal-text">{error.message}</span></p>
          )}
          </div>
        )
      })}
    </div>
  )
}
