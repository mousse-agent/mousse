import { memo } from 'react'
import type { ListedRow } from '../../../shared/repositoryLists'
import { CheckIcon } from '../PullRequestChecks'
import { pageState } from '../PullRequestHeader'
import { PersonMark, labelStyle } from '../PullRequestPickers'
import type { ListedWait } from '../pullRequestWaits'
import { rowDetails } from './repositoryListLogic'

function Wait({ wait }: { wait: ListedWait }) {
  return (
    <span className="repo-row-wait" data-tone={wait.tone}>
      {wait.check && <CheckIcon tone={wait.check} />}
      {wait.text}
    </span>
  )
}

/**
 * One pull request or issue, always as high as any other. The title goes first: labels, and what stands after the age,
 * show whole or not at all. In a narrow panel what it waits for starts the second line.
 */
export const ListRow = memo(function ListRow({ row, wait, now, reachable, onOpen }: {
  row: ListedRow
  wait?: ListedWait
  now: number
  /** Tab reaches this row; the arrows reach every one. */
  reachable: boolean
  onOpen: (row: ListedRow) => void
}) {
  const { label, tone, Icon } = pageState(row.kind === 'pull' ? { kind: 'pull', page: row } : { kind: 'issue', page: row })
  const said = wait?.text ? wait : null
  return (
    <li className="repo-row-item">
      <button type="button" className="repo-row" data-list-item data-url={row.url} tabIndex={reachable ? 0 : -1} title={row.title} onClick={() => onOpen(row)}>
        <span className="repo-row-icon pr-head-state" data-tone={tone}><Icon size={16} strokeWidth={1.8} role="img" aria-label={label} /></span>
        <span className="repo-row-main">
          <span className="repo-row-top">
            <span className="repo-row-title">{row.title}</span>
            <span className="repo-row-number">#{row.number}</span>
            {row.labels.length > 0 && (
              <span className="repo-row-labels">
                {row.labels.map((entry) => <span key={entry.name} className="pr-panel-label" style={labelStyle(entry)}><span className="pr-label-name">{entry.name}</span></span>)}
              </span>
            )}
          </span>
          <span className="repo-row-sub">
            {said && <Wait wait={said} />}
            {rowDetails(row, now).map((detail) => <span key={detail} className="repo-row-detail">{detail}</span>)}
          </span>
        </span>
        {said && <Wait wait={said} />}
        <span className="repo-row-author" title={row.author}><PersonMark name={row.author} photo={row.photo} /></span>
      </button>
    </li>
  )
})

/** Rows on their way, as high as the ones to come. */
export function LoadingRows({ count, label }: { count: number; label: string }) {
  return (
    <div className="repo-rows-loading" role="status" aria-label={label}>
      {Array.from({ length: count }, (_, index) => <span key={index} className="repo-row-ghost" aria-hidden="true"><i /><i /></span>)}
    </div>
  )
}
