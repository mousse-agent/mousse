import type { MainView } from '../../shared/types'
import { pullRequestIdentityKey, type ViewedPullRequest } from '../../shared/pullRequests'

/** The pull requests and issues open in the side panel, each a tab of its own beside the lists. No store imports, so the stores can load it. */

export interface OpenPullRequest extends ViewedPullRequest {
  /** As it was last read, for the tab's name. */
  title?: string
}

export interface OpenPullRequests {
  openPullRequests: OpenPullRequest[]
  /** The one shown; null shows the lists. */
  viewedPullRequest: ViewedPullRequest | null
}

/**
 * The key of a viewed pull request's or issue's entry: its identity and kind, and for one linked in a thread of another computer that thread
 * too, since that one is read with the other computer's GitHub login and may answer differently.
 */
export function viewedPullRequestKey(viewed: ViewedPullRequest): string {
  const key = viewed.kind ? `${pullRequestIdentityKey(viewed)}\u0000${viewed.kind}` : pullRequestIdentityKey(viewed)
  return viewed.threadId ? `${key}\u0000${viewed.threadId}` : key
}

export const sameViewed = (a: ViewedPullRequest | null, b: ViewedPullRequest | null): boolean =>
  a !== null && b !== null && viewedPullRequestKey(a) === viewedPullRequestKey(b)

/** Every open one. Older panels saved only the one they showed. */
export function openPullRequestTabs({ openPullRequests, viewedPullRequest }: Partial<OpenPullRequests>): OpenPullRequest[] {
  const open = Array.isArray(openPullRequests) ? openPullRequests : []
  return !viewedPullRequest || open.some((tab) => sameViewed(tab, viewedPullRequest)) ? open : [...open, viewedPullRequest]
}

/** Shows `page`, in the tab it has or in a new one at the end. */
export function withPullRequestOpen(state: OpenPullRequests, page: OpenPullRequest): OpenPullRequests {
  const { title: _title, ...viewedPullRequest } = page
  const open = openPullRequestTabs(state)
  return { openPullRequests: open.some((tab) => sameViewed(tab, page)) ? open : [...open, page], viewedPullRequest }
}

/** Shows the lists; what is open stays open. */
export const withPullRequestLists = (state: OpenPullRequests): OpenPullRequests => ({ openPullRequests: openPullRequestTabs(state), viewedPullRequest: null })

/** Puts `next` in the place of an open one: its new title, or the pull request that an issue's number turned out to be. */
export function withPullRequestTab(state: OpenPullRequests, from: ViewedPullRequest, next: OpenPullRequest): Partial<OpenPullRequests> {
  const open = openPullRequestTabs(state)
  const at = open.findIndex((tab) => sameViewed(tab, from))
  if (at < 0 || (sameViewed(from, next) && open[at]!.title === next.title)) return {}
  const { title: _title, ...page } = next
  return {
    openPullRequests: open.flatMap((tab, index) => (index === at ? [next] : sameViewed(tab, next) ? [] : [tab])),
    ...(sameViewed(state.viewedPullRequest, from) ? { viewedPullRequest: page } : {})
  }
}

/** Closes one. The tab next to it shows in its place, and after the last one the lists, or another view when those are closed. */
export function withoutPullRequest(state: OpenPullRequests & { openedSurfaceKinds: readonly MainView[]; mainView: MainView }, page: ViewedPullRequest): Partial<OpenPullRequests & { mainView: MainView }> {
  const open = openPullRequestTabs(state)
  const openPullRequests = open.filter((tab) => !sameViewed(tab, page))
  if (!sameViewed(state.viewedPullRequest, page)) return { openPullRequests }
  const at = open.findIndex((tab) => sameViewed(tab, page))
  const next = openPullRequests[at] ?? openPullRequests[at - 1]
  if (next) return { openPullRequests, viewedPullRequest: next }
  const lists = state.openedSurfaceKinds.includes('pullRequest')
  return { openPullRequests, viewedPullRequest: null, ...(state.mainView === 'pullRequest' && !lists && state.openedSurfaceKinds[0] ? { mainView: state.openedSurfaceKinds[0] } : {}) }
}

/** Closes the lists; the pages stay, and the first of them shows in their place. */
export function withoutPullRequestLists(state: OpenPullRequests): Partial<OpenPullRequests> {
  return state.viewedPullRequest ? {} : { viewedPullRequest: openPullRequestTabs(state)[0] ?? null }
}
