import type { CommitChecks, PullRequestCommit } from '../../../shared/pullRequestFiles'
import type { PullRequestTarget } from '../../../shared/pullRequestChanges'
import { ChevronDown, CircleCheck, CircleX, Clock, type IconComponent } from '../../lib/icons'
import { readEarlierCommits, readPullRequestCommits, usePullRequestCommits } from '../../stores/pullRequestFilesStore'
import { plural } from '../changes/changesModel'
import { relativeTime } from '../pullRequestPanelLogic'
import { useKept } from '../pullRequestPanelMemory'
import { DelayedLoader } from '../ui/DelayedLoader'

const CHECKS: Record<CommitChecks, { icon: IconComponent; says: string }> = {
  passing: { icon: CircleCheck, says: 'Checks passed' },
  failing: { icon: CircleX, says: 'A check failed' },
  pending: { icon: Clock, says: 'Checks are running' }
}

function CommitRow({ commit, now, onOpen }: { commit: PullRequestCommit; now: number; onOpen: () => void }) {
  const age = relativeTime(commit.committedAt, now)
  const checks = commit.checks && CHECKS[commit.checks]
  const [open, setOpen] = useKept(`commit:${commit.sha}`, false)
  return (
    <li className="pr-commit-item">
      <button type="button" className="pr-commit" data-commit={commit.sha} title={commit.title} onClick={onOpen}>
        <span className="pr-commit-checks" data-tone={commit.checks ?? undefined} title={checks?.says} role={checks ? 'img' : undefined} aria-label={checks?.says}>
          {checks && <checks.icon size={14} strokeWidth={1.8} aria-hidden="true" />}
        </span>
        <span className="pr-commit-title">{commit.title}</span>
        <span className="pr-commit-facts">
          <span>{commit.author}</span>
          <span title={commit.committedAt}>{age === 'now' ? 'just now' : `${age} ago`}</span>
          <code>{commit.sha.slice(0, 7)}</code>
        </span>
      </button>
      {commit.body && (
        <>
          <button type="button" className="pr-panel-icon-btn pr-commit-more" title={open ? 'Hide the description' : 'Show the description'} aria-label={open ? 'Hide the description' : 'Show the description'} aria-expanded={open} onClick={() => setOpen(!open)}>
            <ChevronDown size={14} strokeWidth={2} aria-hidden="true" className="pr-panel-toggle-chevron" />
          </button>
          {open && <p className="pr-commit-body">{commit.body}</p>}
        </>
      )}
    </li>
  )
}

/** The commits, newest first; one opens its files. */
export function PullRequestCommitsView({ target, headSha, now, onOpen }: { target: PullRequestTarget; headSha: string; now: number; onOpen: (sha: string) => void }) {
  const read = usePullRequestCommits(target, headSha)
  const listed = read?.value
  if (!listed) {
    return read?.error ? (
      <p className="changes-card-note" role="alert" title={read.error}>
        Couldn't load the commits
        <button type="button" className="changes-link" onClick={() => void readPullRequestCommits(target, headSha, true)}>Retry</button>
      </p>
    ) : <div className="pr-panel-notice"><DelayedLoader label="Loading the commits" /></div>
  }
  return (
    <>
      <ul className="pr-commits" aria-label="Commits">
        {listed.commits.map((commit) => <CommitRow key={commit.sha} commit={commit} now={now} onOpen={() => onOpen(commit.sha)} />)}
      </ul>
      {listed.before && (
        <button type="button" className="pr-panel-more" disabled={read.reading} onClick={() => void readEarlierCommits(target)}>
          {read.reading ? 'Loading…' : read.error ? 'Couldn’t load them. Try again' : `Show earlier commits`}
          <span className="pr-panel-more-count">{plural(listed.total - listed.commits.length, 'commit')} not shown</span>
        </button>
      )}
    </>
  )
}
