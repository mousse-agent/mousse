import type { ReactNode } from 'react'
import type { IssueDetail } from '../../shared/issues'
import { RemarkMediaProvider } from './PullRequestMedia'
import { Conversation } from './PullRequestPanelParts'

/** An issue's description and comments. */
export function IssueBody({ issue, now, description, refreshing, onRefresh }: { issue: IssueDetail; now: number; description: ReactNode; refreshing: boolean; onRefresh: () => void }) {
  return (
    <RemarkMediaProvider copies={issue.imageProxies} refreshing={refreshing} onRefresh={onRefresh}>
      {description}
      {issue.comments.length > 0 ? <Conversation comments={issue.comments} now={now} /> : <p className="pr-panel-empty">No comments yet.</p>}
    </RemarkMediaProvider>
  )
}
