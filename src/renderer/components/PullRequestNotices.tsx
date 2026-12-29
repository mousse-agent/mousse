import { useEffect, useState, type ReactNode } from 'react'
import { GITHUB_SIGN_IN_COMMAND } from '../lib/githubSignIn'
import { Check, CircleAlert, Clock, Cloud, Copy, ExternalLink, GitPullRequest, RefreshCw, Terminal } from '../lib/icons'
import { openExternalUrl, retryAfterLine, type FailedRead } from './pullRequestPanelLogic'

/** Why the GitHub tab has nothing to show: for a page, and for the lists. */

/**
 * Why there is no pull request to show, calmly: a neutral icon, one short line, what it means, and a next step when
 * there is one. An unexpected failure is said the same way, with the host's own words under Details.
 */
export function EmptyState({ icon: Glyph, title, children, action, details, role = 'status' }: {
  icon: typeof GitPullRequest
  title: string
  children?: ReactNode
  action?: ReactNode
  details?: string
  role?: 'status' | 'alert'
}) {
  return (
    <div className="pr-panel-notice pr-panel-empty-state" role={role}>
      <span className="pr-panel-empty-icon" aria-hidden="true"><Glyph size={18} strokeWidth={1.8} /></span>
      <p className="pr-panel-empty-title">{title}</p>
      {children ? <p className="pr-panel-empty-line">{children}</p> : null}
      {action}
      {details ? <details className="pr-panel-details"><summary>Details</summary><pre>{details}</pre></details> : null}
    </div>
  )
}

/** Open on GitHub for a pull request that is known but could not be read; nothing without one. */
function OpenOnHost({ url }: { url: string | null }) {
  if (!url) return null
  return (
    <button type="button" className="pr-panel-action" onClick={() => openExternalUrl(url)}>
      <ExternalLink size={13} strokeWidth={2} aria-hidden="true" />
      Open on GitHub
    </button>
  )
}

/** Try again, and Open on GitHub when the pull request is known. */
function RetryActions({ url, onRetry }: { url: string | null; onRetry: () => void }) {
  return (
    <div className="pr-panel-retry-row">
      <button type="button" className="pr-panel-action" onClick={onRetry}>Try again</button>
      <OpenOnHost url={url} />
    </div>
  )
}

/** How long Copied (or the copy failure) stays. */
const COPIED_MS = 2_000

/**
 * GitHub CLI is not signed in: what to run and where, a copy of that command, Try again once it is done, and the
 * CLI's own words under Details. The command is fixed text; nothing from the failure is copied.
 */
function SignedOutNotice({ message, computerName, onRetry, url = null, what = 'Pull requests' }: {
  message: string
  computerName: string | null
  onRetry: () => void
  url?: string | null
  what?: 'Pull requests' | 'Issues'
}) {
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle')
  useEffect(() => {
    if (copy === 'idle') return
    const timer = setTimeout(() => setCopy('idle'), COPIED_MS)
    return () => clearTimeout(timer)
  }, [copy])
  const where = computerName ? `Run it in a terminal on ${computerName}` : 'Run it in a terminal'
  const copyCommand = () => {
    void Promise.resolve()
      .then(() => navigator.clipboard.writeText(GITHUB_SIGN_IN_COMMAND))
      .then(() => setCopy('copied'), () => setCopy('failed'))
  }
  return (
    <div className="pr-panel-notice pr-panel-empty-state pr-panel-signin" role="status">
      <span className="pr-panel-empty-icon" aria-hidden="true"><GitPullRequest size={18} strokeWidth={1.8} /></span>
      <p className="pr-panel-empty-title pr-panel-signin-title">{computerName ? `Sign in to GitHub CLI on ${computerName}` : 'Sign in to GitHub CLI'}</p>
      <p className="pr-panel-empty-line">{what} are read with GitHub CLI.</p>
      <div className="pr-panel-signin-row">
        <code className="pr-panel-signin-command" title={where}>{GITHUB_SIGN_IN_COMMAND}</code>
        <button type="button" className="pr-panel-action" title={where} onClick={copyCommand}>
          {copy === 'copied' ? <Check size={13} strokeWidth={2} aria-hidden="true" /> : <Copy size={13} strokeWidth={2} aria-hidden="true" />}
          {copy === 'copied' ? 'Copied' : 'Copy command'}
        </button>
        <button type="button" className="pr-panel-action" onClick={onRetry} title="Read it again">
          <RefreshCw size={13} strokeWidth={2} aria-hidden="true" />
          Try again
        </button>
        <OpenOnHost url={url} />
      </div>
      {copy === 'failed' && <p className="pr-panel-signin-failed">Could not copy. Select the command and copy it.</p>}
      <details className="pr-panel-details">
        <summary>Details</summary>
        <pre>{message}</pre>
      </details>
    </div>
  )
}

/** What a failed read says, and what to do about it. */
export function FailedReadNotice({ failure, what, url = null, computerName = null, now, onRetry }: {
  failure: FailedRead
  /** What could not be read. */
  what: 'the pull request' | 'the issue' | 'the pull requests' | 'the issues'
  url?: string | null
  computerName?: string | null
  now: number
  onRetry: () => void
}) {
  const things = what.includes('issue') ? 'Issues' : 'Pull requests'
  const retry = <RetryActions url={url} onRetry={onRetry} />
  switch (failure.kind) {
    case 'no-remote':
      return <EmptyState icon={Cloud} title="No remote yet" action={retry}>This project isn’t on GitHub yet. Add a remote and push a branch to open pull requests.</EmptyState>
    case 'not-github':
      return <EmptyState icon={Cloud} title="Not on GitHub">This project’s remote isn’t a GitHub repository, so its {things.toLowerCase()} aren’t shown here.</EmptyState>
    case 'gh-missing':
      return <EmptyState icon={Terminal} title="GitHub CLI isn’t installed" action={retry}>{things} are read with GitHub CLI (gh). Install it, then try again.</EmptyState>
    case 'signed-out':
      return <SignedOutNotice message={failure.message} computerName={computerName} onRetry={onRetry} url={url} what={things} />
    case 'rate-limited':
      return <EmptyState icon={Clock} title="GitHub’s request limit is used up" details={failure.message} action={retry}>{retryAfterLine(failure.resetAt, now)}</EmptyState>
    case 'error':
      return <EmptyState icon={CircleAlert} title={`Couldn’t read ${what}`} role="alert" details={failure.message} action={retry}>It may be a network or GitHub problem.</EmptyState>
  }
}
