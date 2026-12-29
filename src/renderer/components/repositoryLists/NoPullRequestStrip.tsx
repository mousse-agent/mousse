import { useRef } from 'react'
import { useTransientError } from '../../hooks/useTransientError'
import type { ActiveThreadPullRequest } from '../../hooks/useActiveThreadPullRequest'
import { gitScopeFor } from '../../lib/activeProject'
import { GitBranch } from '../../lib/icons'
import { createPullRequestForBranch, useGitPullRequestStore } from '../../stores/pullRequestStore'
import { useGitActionRunner } from '../git/useGitActionRunner'
import { PullRequestCreateForm } from '../sideCard/PullRequestCreateForm'
import { gitActionLock, gitActionRowModel, gitErrorMessage } from '../sideCard/gitSectionLogic'

/** Over the lists while the thread's branch is pushed and has no pull request: the form that opens one. */
export function NoPullRequestStrip({ source: { path, location, projectId, ownThreadId, git, lookup } }: { source: ActiveThreadPullRequest }) {
  const { running, begin, end } = useGitActionRunner()
  const [error, setError] = useTransientError()
  const anchorRef = useRef<HTMLButtonElement>(null)
  const form = useGitPullRequestStore((state) => (state.createFormHost === 'pull-request-panel' ? state.createForm : null))
  if (!path || lookup?.state !== 'none') return null
  const { branch, createRow, createScope } = gitActionRowModel({ path, scope: gitScopeFor(location), projectId, ownThreadId, status: git.status, commitCount: git.commits.length, pullRequest: lookup })
  if (!branch || !createRow?.enabled || !createScope) return null
  const lock = gitActionLock(running, 'pullRequest')
  const create = async () => {
    if (!begin('pullRequest')) return
    setError(null)
    try {
      await createPullRequestForBranch(createScope, 'pull-request-panel')
    } catch (reason) {
      setError(gitErrorMessage(reason))
    } finally {
      end()
    }
  }
  return (
    <>
      <div className="pr-head-strip repo-strip">
        <GitBranch size={15} strokeWidth={1.8} aria-hidden="true" />
        <span className="pr-head-strip-text">{branch} has no pull request</span>
        <button ref={anchorRef} type="button" className="pr-panel-action" title={lock.reason ?? undefined} disabled={lock.disabled} onClick={() => void create()}>Create PR</button>
        <PullRequestCreateForm scope={form && form.path === path && form.branch === branch ? form : null} anchorRef={anchorRef} />
      </div>
      {error && <p className="pr-panel-error repo-strip" role="alert">{error}</p>}
    </>
  )
}
