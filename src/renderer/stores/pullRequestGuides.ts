import { create } from 'zustand'
import { GUIDE_NO_MODEL_CODE, type PullRequestGuide } from '../../shared/pullRequestGuide'
import type { PullRequestIdentity } from '../../shared/pullRequests'
import { isQualifiedId } from '../../shared/threadRef'
import { errorMessage, ipcErrorLine } from '../lib/errorText'
import { shownServiceThread } from '../lib/newChats'
import { useAppStore } from './appStore'
import { draftKey } from './pullRequestDrafts'

/**
 * The guides an agent wrote to pull requests: the last one of each, kept per profile in this window's storage, so it is
 * there after a restart, and the ones on their way. One is written in the background, whatever tab is looked at meanwhile.
 */

interface GuidesState {
  /** By `draftKey`; the one written last comes last, and goes last when there are too many. */
  guides: Readonly<Record<string, PullRequestGuide>>
  writing: Readonly<Record<string, { id: string; since: number }>>
  /** Why the last one was not written; `noModel` when a model has to be chosen first. */
  failed: Readonly<Record<string, { reason: string; noModel: boolean }>>
}

const STORAGE_KEY = 'mousse.pullRequestGuides'
const MAX_GUIDES = 40
/** Characters of all guides together. Code is in them, and the storage is shared with other things the window keeps. */
const MAX_CHARS = 1_000_000

function saved(): Record<string, PullRequestGuide> {
  try {
    const value = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '{}') as unknown
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, PullRequestGuide> : {}
  } catch {
    // A broken list starts empty.
    return {}
  }
}

export const usePullRequestGuides = create<GuidesState>(() => ({ guides: saved(), writing: {}, failed: {} }))

function without<T>(held: Readonly<Record<string, T>>, key: string): Record<string, T> {
  const { [key]: _gone, ...others } = held
  return others
}

function keep(key: string, guide: PullRequestGuide): void {
  // Another window may have written one since.
  let kept = [...Object.entries(without(saved(), key)), [key, guide] as const].slice(-MAX_GUIDES)
  while (kept.length > 1 && JSON.stringify(kept).length > MAX_CHARS) kept = kept.slice(1)
  const guides = Object.fromEntries(kept)
  usePullRequestGuides.setState({ guides })
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(guides))
  } catch {
    // Storage full or unavailable: the guide is still there until the window closes.
  }
}

/** Writes the guide to a pull request as it is at `headSha`, in place of the one it had. */
export async function writeGuide(page: PullRequestIdentity, headSha: string): Promise<void> {
  const key = draftKey(page)
  if (usePullRequestGuides.getState().writing[key]) return
  const id = crypto.randomUUID()
  usePullRequestGuides.setState(({ writing, failed }) => ({ writing: { ...writing, [key]: { id, since: Date.now() } }, failed: without(failed, key) }))
  // Cancelled, or cancelled and begun again: what comes back then is not this page's guide any more.
  const current = () => usePullRequestGuides.getState().writing[key]?.id === id
  const app = useAppStore.getState()
  const threadId = shownServiceThread(app)
  const projectId = app.threads.find((thread) => thread.id === threadId)?.projectId
  try {
    const guide = await window.mousse.pullRequests.guide(
      { host: page.host, nameWithOwner: page.nameWithOwner, number: page.number },
      { id, headSha, ...(projectId && !isQualifiedId(projectId) ? { projectId } : {}), ...(threadId && !isQualifiedId(threadId) ? { threadId } : {}) }
    )
    if (current()) keep(key, guide)
  } catch (error) {
    if (current()) usePullRequestGuides.setState(({ failed }) => ({ failed: { ...failed, [key]: { reason: errorMessage(error) ? ipcErrorLine(error) : 'The guide could not be written.', noModel: (error as { code?: unknown } | null)?.code === GUIDE_NO_MODEL_CODE } } }))
  } finally {
    if (current()) usePullRequestGuides.setState(({ writing }) => ({ writing: without(writing, key) }))
  }
}

export function cancelGuide(page: PullRequestIdentity): void {
  const key = draftKey(page)
  const id = usePullRequestGuides.getState().writing[key]?.id
  if (!id) return
  usePullRequestGuides.setState(({ writing }) => ({ writing: without(writing, key) }))
  void window.mousse.pullRequests.cancelGuide(id).catch(() => undefined)
}
