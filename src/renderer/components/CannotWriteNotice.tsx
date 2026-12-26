import type { CannotRun } from '../lib/cannotRun'
import { AskFullButton } from './AskFullButton'
import './subagentComposerBanner.css'

/** Top of a composer that takes nothing: the computer its thread runs on, or would, does not let this one work there. */
export function CannotWriteNotice({ node, why }: { node: string | undefined; why: CannotRun | undefined }) {
  if (!node || !why) return null
  return (
    <div className="composer-banner composer-cannot-write" role="status">
      <div className="composer-banner-row">
        <span className="composer-banner-text">{why.reason}</span>
        <AskFullButton node={node} className="btn btn-ghost btn-sm" />
      </div>
    </div>
  )
}
