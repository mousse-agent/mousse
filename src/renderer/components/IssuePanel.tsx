import type { ReactNode } from 'react'
import type { IssueDetail } from '../../shared/issues'
import { ImageProxyContext } from './PullRequestMarkdown'
import { Conversation } from './PullRequestPanelParts'

/** An issue's description and comments. */
export function IssueBody({ issue, now, description }: { issue: IssueDetail; now: number; description: ReactNode }) {
  return (
    <ImageProxyContext.Provider value={issue.imageProxies}>
      <div className="pr-panel-body">
        {description}
        {issue.comments.length > 0 ? <Conversation comments={issue.comments} now={now} /> : <p className="pr-panel-empty">No comments yet.</p>}
      </div>
    </ImageProxyContext.Provider>
  )
}
