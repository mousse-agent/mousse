import type { ReactNode } from 'react'
import type { IssueDetail } from '../../shared/issues'
import { ActivitySection } from './PullRequestActivity'
import { RemarkMediaProvider } from './PullRequestMedia'

/** An issue's description, and what happened on it. */
export function IssueBody({ issue, now, description, refreshing, onRefresh }: { issue: IssueDetail; now: number; description: ReactNode; refreshing: boolean; onRefresh: () => void }) {
  return (
    <RemarkMediaProvider copies={issue.imageProxies} refreshing={refreshing} onRefresh={onRefresh}>
      {description}
      <ActivitySection page={issue} kind="issue" now={now} />
    </RemarkMediaProvider>
  )
}
