import { viewedPullRequestKey } from '../lib/openPullRequests'
import { useAppStore } from '../stores/appStore'
import { PullRequestPanel } from './PullRequestPanel'
import { RepositoryLists } from './repositoryLists/RepositoryLists'

/** The side panel's GitHub tabs: an open pull request or issue, or the lists they are opened from. */
export function GitHubPanel() {
  const viewed = useAppStore((state) => state.viewedPullRequest)
  return viewed ? <PullRequestPanel key={viewedPullRequestKey(viewed)} viewed={viewed} /> : <RepositoryLists />
}
