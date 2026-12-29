import { formatChatReferences } from '../../shared/chatReferences'
import type { PullRequestCheckLog, StartPullRequestThreadInput, ViewedPullRequest } from '../../shared/pullRequests'
import type { PullRequestTarget } from '../../shared/pullRequestChanges'
import type { SubagentForkRequest } from '../../shared/subagents'
import { invokeCommand, isCommandRegistered } from '../commands/commandRegistry'
import { flushComposerDrafts, useAppStore } from '../stores/appStore'
import { pullRequestIdentityKey } from '../../shared/pullRequests'
import { cannotStartIn } from './cannotRun'
import { sendComposerReview, setComposerReviewTarget, type ComposerReviewTarget } from './composerReview'
import { sendInCurrentChat, type SentWords } from './executeQuickAction'
import type { ReviewPick } from './modelReviewTargets'
import { profilePreferenceKey } from './profilePreferences'
import { createAndSelectProjectThread, openThreadFromPullRequest } from './threadActions'
import type { Ask } from '../components/pullRequestAskLogic'

/** Handing something from a pull request or issue to an agent: into the thread on screen, a new one, or only its message box. */

const contentOf = ({ text, reference }: Ask): string => `${text}\n\n${formatChatReferences([reference])}`

function focusComposer(): void {
  // Once the menu it was chosen from has given its focus back.
  requestAnimationFrame(() => { if (isCommandRegistered('composer.focus')) invokeCommand('composer.focus') })
}

/** Takes the ask out of a message box that still has it, so asking again never says it twice. */
function takeFromComposer(threadId: string | null, { text, reference }: Ask): void {
  flushComposerDrafts()
  const { composerDrafts, setComposerDraft, removeComposerReference } = useAppStore.getState()
  removeComposerReference(threadId, reference.id)
  const draft = composerDrafts[threadId ?? '__blank__'] ?? ''
  if (draft.includes(text)) setComposerDraft(threadId, draft.replace(text, '').replace(/\n{3,}/g, '\n\n').trim())
}

/** Puts the ask in a message box, after what is typed there, for the person to read, change and send. */
export function putInComposer(threadId: string | null, ask: Ask): void {
  takeFromComposer(threadId, ask)
  const { composerDrafts, setComposerDraft, addComposerReference } = useAppStore.getState()
  setComposerDraft(threadId, [composerDrafts[threadId ?? '__blank__']?.trimEnd(), ask.text].filter(Boolean).join('\n\n'))
  addComposerReference(threadId, ask.reference)
  if (useAppStore.getState().activeThreadId === threadId) focusComposer()
}

/**
 * Hands it to the agent of the thread on screen, as a typed message goes. Words of people who are not of the repository
 * wait in the message box for the person instead.
 */
export async function askHere(ask: Ask): Promise<void> {
  const { activeThreadId, profileId } = useAppStore.getState()
  if (!ask.trusted) return putInComposer(activeThreadId, ask)
  const words: SentWords = { take: (threadId) => takeFromComposer(threadId, ask), back: (threadId) => putInComposer(threadId, ask) }
  await sendInCurrentChat(contentOf(ask), profileId, words)
}

/** Hands it to a new thread in a worktree at the pull request's newest commit. */
export async function askInNewThread(input: StartPullRequestThreadInput, ask: Ask): Promise<void> {
  const threadId = await openThreadFromPullRequest({ ...input, allowDuplicate: true, allowClosed: true }, false)
  // The person went elsewhere while it was made: it waits there.
  if (await comesOnScreen(threadId)) await askHere(ask)
  else putInComposer(threadId, ask)
}

/** How long a thread that is being opened may take to show. */
const OPENING_MS = 10_000

/** Resolves once the thread that is being opened shows; false when another one was opened instead, or it takes too long. */
function comesOnScreen(threadId: string): Promise<boolean> {
  const shows = (): boolean | null => {
    const { activeThreadId, openingThreadId, transcriptPending } = useAppStore.getState()
    if (openingThreadId === threadId) return null
    return activeThreadId !== threadId ? false : transcriptPending ? null : true
  }
  return new Promise((resolve) => {
    const settle = (shown: boolean) => { unsubscribe(); clearTimeout(timer); resolve(shown) }
    const look = () => { const shown = shows(); if (shown !== null) settle(shown) }
    const timer = setTimeout(() => settle(false), OPENING_MS)
    const unsubscribe = useAppStore.subscribe(look)
    look()
  })
}

/** Opens a new thread of the project with the ask in its message box. */
export async function askInProjectThread(projectId: string, ask: Ask): Promise<void> {
  await createAndSelectProjectThread(projectId)
  const { openingThreadId, activeThreadId } = useAppStore.getState()
  putInComposer(openingThreadId ?? activeThreadId, ask)
}

/**
 * Answers it without a change: a read-only copy of the conversation on `pick` (`subagents.fork`), which the thread's own
 * agent is not told of. What may not go by itself, or was refused, waits in the message box with the same target.
 */
export async function explainHere(threadId: string, ask: Ask, pick: ReviewPick): Promise<void> {
  let target: ComposerReviewTarget = { ...pick }
  if (ask.trusted) {
    // Asked once more with the same id after a lost answer, which finds the one that did start.
    const fork = (request: SubagentForkRequest) => window.mousse.subagents.fork(request).catch(() => window.mousse.subagents.fork(request))
    const outcome = await sendComposerReview({ threadId, prompt: contentOf(ask), target, fork })
    if (outcome.started) return takeFromComposer(threadId, ask)
    target = outcome.target
  }
  putInComposer(threadId, ask)
  setComposerReviewTarget(threadId, target)
}

// ---------------------------------------------------------------------------------------------
// Where the last one went
// ---------------------------------------------------------------------------------------------

export type AskPlace = 'here' | 'new'

const PLACE = 'pull-request-ask-place'

/** Where this person sent the last one: the same choice is offered first in every menu. */
export function lastAskPlace(): AskPlace {
  try {
    return localStorage.getItem(profilePreferenceKey(useAppStore.getState().profileId, PLACE)) === 'new' ? 'new' : 'here'
  } catch {
    return 'here'
  }
}

export function keepAskPlace(place: AskPlace): void {
  try {
    localStorage.setItem(profilePreferenceKey(useAppStore.getState().profileId, PLACE), place)
  } catch {
    // Storage unavailable: the next menu starts with this thread.
  }
}

// ---------------------------------------------------------------------------------------------
// The project of a repository
// ---------------------------------------------------------------------------------------------

/** How a project's `repositoryOrigin` names the repository (`mms/sourceControl/projectOrigin.ts`). */
async function originOf({ host, nameWithOwner }: Pick<ViewedPullRequest, 'host' | 'nameWithOwner'>): Promise<string | null> {
  const key = `${host.toLowerCase()}/${host.toLowerCase() === 'github.com' ? nameWithOwner.toLowerCase() : nameWithOwner}`
  const digest = await globalThis.crypto?.subtle?.digest('SHA-256', new TextEncoder().encode(key)).catch(() => null)
  return digest ? `origin_${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}` : null
}

/** The project a thread about this repository starts in: `preferred` when it is one of its checkouts, else the first, on this computer if there is one. */
export async function projectOfRepository(repository: Pick<ViewedPullRequest, 'host' | 'nameWithOwner'>, preferred: string | null): Promise<string | null> {
  const origin = await originOf(repository)
  if (!origin) return null
  const checkouts = useAppStore.getState().projects.filter((project) => project.repositoryOrigin === origin && !cannotStartIn(project))
  return (checkouts.find(({ id }) => id === preferred) ?? checkouts.find(({ node }) => !node) ?? checkouts[0])?.id ?? null
}

// ---------------------------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------------------------

/** The logs that were read, by page and job. A job's log is final; a check that runs again is another job. */
const logs = new Map<string, Promise<PullRequestCheckLog>>()
const MAX_LOGS_HELD = 100

export function checkLog(target: PullRequestTarget, job: string): Promise<PullRequestCheckLog> {
  const key = `${target.threadId ?? target.projectId ?? ''}\u0000${pullRequestIdentityKey(target)}\u0000${job}`
  const held = logs.get(key)
  if (held) return held
  const read = window.mousse.pullRequests.checkLog(target, job)
  logs.set(key, read)
  while (logs.size > MAX_LOGS_HELD) logs.delete(logs.keys().next().value!)
  // One without lines may have them later, and a failed read is tried again.
  read.then((log) => { if (log.none !== null) logs.delete(key) }, () => logs.delete(key))
  return read
}
