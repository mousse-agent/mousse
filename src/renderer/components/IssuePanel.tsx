import type { CSSProperties } from 'react'
import type { IssueDetail } from '../../shared/issues'
import { GitPullRequest, Milestone, User } from '../lib/icons'
import { openExternalUrl } from './PullRequestMarkdown'
import { RemarkMediaProvider } from './PullRequestMedia'
import { Conversation, Description } from './PullRequestPanelParts'
import { issueBadge, relativeTime, type RemarkLink } from './pullRequestPanelLogic'

/** Under an issue's title: where it stands, who opened it and when, then its labels, people, milestone and pull requests. */
export function IssueFacts({ issue, now, onOpenLink }: { issue: IssueDetail; now: number; onOpenLink: (link: RemarkLink) => void }) {
  const badge = issueBadge(issue)
  const age = relativeTime(issue.createdAt, now)
  const repository = issue.identity.nameWithOwner
  const more = issue.labels.length + issue.assignees.length + issue.pullRequests.length > 0 || issue.milestone !== null
  return (
    <>
      <div className="pr-panel-meta">
        <span className="pr-panel-badge" data-tone={badge.tone} title={issue.closedAt ?? undefined}>{badge.label}</span>
        <span className="pr-panel-repo" title={repository}>{repository}</span>
        <span className="pr-panel-time" title={issue.createdAt}>{[`by ${issue.author}`, age].filter(Boolean).join(' · ')}</span>
      </div>
      {more && (
        <div className="pr-panel-meta">
          {issue.labels.map((label) => (
            <span
              key={label.name}
              className="pr-panel-label"
              title={label.description || undefined}
              style={label.color ? { '--label': `#${label.color}` } as CSSProperties : undefined}
            >
              {label.name}
            </span>
          ))}
          {issue.assignees.length > 0 && (
            <span className="pr-panel-fact" title={`Assigned to ${issue.assignees.join(', ')}`}>
              <User size={12} strokeWidth={2} aria-hidden="true" />{issue.assignees.join(', ')}
            </span>
          )}
          {issue.milestone && (
            <span className="pr-panel-fact" title={`Milestone ${issue.milestone}`}>
              <Milestone size={12} strokeWidth={2} aria-hidden="true" />{issue.milestone}
            </span>
          )}
          {issue.pullRequests.map((pullRequest) => {
            const name = `${pullRequest.repository === repository ? '' : pullRequest.repository}#${pullRequest.number}`
            return (
              <button
                key={pullRequest.url}
                type="button"
                className="pr-panel-fact"
                title={`Open pull request ${name}`}
                aria-label={`Open pull request ${name}`}
                onClick={(event) => (event.ctrlKey || event.metaKey ? openExternalUrl(pullRequest.url) : onOpenLink({ url: pullRequest.url }))}
              >
                <GitPullRequest size={12} strokeWidth={2} aria-hidden="true" />{name}
              </button>
            )
          })}
        </div>
      )}
    </>
  )
}

/** An issue's description and comments. */
export function IssueBody({ issue, now, refreshing, onRefresh }: { issue: IssueDetail; now: number; refreshing: boolean; onRefresh: () => void }) {
  return (
    <RemarkMediaProvider copies={issue.imageProxies} refreshing={refreshing} onRefresh={onRefresh}>
      <Description of={issue} />
      {issue.comments.length > 0 ? <Conversation comments={issue.comments} now={now} /> : <p className="pr-panel-empty">No comments yet.</p>}
    </RemarkMediaProvider>
  )
}
