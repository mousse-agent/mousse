import type { CannotRun } from '../lib/cannotRun'
import { AskFullButton } from './AskFullButton'
import './CannotWrite.css'

/** In place of the composer, for a chat on a computer that does not let this one work there: why, and how to change it. */
export function CannotWrite({ node, why }: { node: string; why: CannotRun }) {
  return (
    <div className="cannot-write" role="status">
      <span>{why.reason}</span>
      <AskFullButton node={node} className="btn btn-ghost btn-sm" />
    </div>
  )
}
