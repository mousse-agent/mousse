import { useEffect, useState } from 'react'
import { describeClone, type CloneFailure } from '../lib/clone'
import type { GitOperationState } from './git/gitOperationLogic'
import { Spinner } from './ui/Spinner'
import './cloneProgress.css'

/** A running clone: its stage, a bar while Git gives a percentage, what was downloaded and for how long. */
export function CloneProgress({ clone, computer }: { clone: GitOperationState; computer?: string }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  // Between two ticks an event is newer than the clock.
  const view = describeClone(clone, Math.max(now, clone.heardAt), computer)
  return (
    <div className="clone-progress">
      <div className="clone-progress-head">
        <span role="status">{view.title}</span>
        {view.percent === null ? <Spinner size={13} /> : <span className="clone-progress-percent" aria-hidden="true">{view.percent}%</span>}
      </div>
      {/* The bar's place stays while there is no percentage, so the lines around it do not move. */}
      <div className="clone-progress-place">
        {view.percent !== null && (
          <div className="clone-progress-track" role="progressbar" aria-label={view.title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={view.percent}>
            <div className="clone-progress-fill" style={{ width: `${view.percent}%` }} />
          </div>
        )}
      </div>
      <div className="clone-progress-facts">
        <span>{view.facts}</span>
        {view.note && <span>{view.note}</span>}
      </div>
    </div>
  )
}

/** Why a clone failed, with what Git printed one click away. */
export function CloneError({ failure }: { failure: Pick<CloneFailure, 'message' | 'output'> }) {
  return (
    <div className="clone-error">
      <p role="alert">{failure.message}</p>
      {failure.output.length > 0 && (
        <details>
          <summary>Show Git’s output</summary>
          <pre tabIndex={0} aria-label="Git output">{failure.output.join('\n')}</pre>
        </details>
      )}
    </div>
  )
}
