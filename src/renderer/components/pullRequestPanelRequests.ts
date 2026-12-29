import { useSyncExternalStore } from 'react'
import { pullRequestIdentityKey, type PullRequestIdentity } from '../../shared/pullRequests'

// A Merge asked for from outside the PR panel (the Automations inbox's run strip): the panel opens and asks its own
// Merge question for that pull request, with its own merge rules, so the merge path stays the panel's.

let pending: { threadId: string; number: number; at: number } | null = null

/** How long an asked Merge waits for the panel to show that pull request. */
const WAIT_MS = 30_000

export function requestPanelMerge(threadId: string, number: number): void {
  pending = { threadId, number, at: Date.now() }
}

/** The panel shows this thread's pull request: whether a Merge was asked for it (and it is taken). */
export function takePanelMerge(threadId: string | null, number: number | null): boolean {
  if (!pending || !threadId || number === null) return false
  if (Date.now() - pending.at > WAIT_MS) {
    pending = null
    return false
  }
  if (pending.threadId !== threadId || pending.number !== number) return false
  pending = null
  return true
}

// A link to one comment or review: the page opens as for any link, then shows that one.

/** What an address says after `#` for a comment, a line comment or a review. */
const REMARK_HASH = /#((?:issuecomment-|discussion_r|pullrequestreview-)\d+)$/

/** Which remark an address leads to; null for one that leads to the page. */
export function remarkHash(url: string): string | null {
  return REMARK_HASH.exec(url)?.[1] ?? null
}

export interface RemarkRequest {
  /** The page's identity (`pullRequestIdentityKey`). */
  page: string
  hash: string
  /** Each click is a request of its own. */
  at: number
}

let remark: RemarkRequest | null = null
const listeners = new Set<() => void>()

export function requestPanelRemark(page: PullRequestIdentity, url: string): void {
  const hash = remarkHash(url)
  if (!hash) return
  remark = { page: pullRequestIdentityKey(page), hash, at: performance.now() }
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** The remark that a link asked this page to show, until it was shown (`tookPanelRemark`). */
export function useAskedRemark(page: PullRequestIdentity | null): RemarkRequest | null {
  const asked = useSyncExternalStore(subscribe, () => remark, () => null)
  return asked && page && asked.page === pullRequestIdentityKey(page) && performance.now() - asked.at <= WAIT_MS ? asked : null
}

export function tookPanelRemark(asked: RemarkRequest): void {
  if (remark !== asked) return
  remark = null
  for (const listener of listeners) listener()
}
