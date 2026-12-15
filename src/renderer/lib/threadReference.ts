import { parseThreadLink, threadLink } from '../../shared/threadLink'
import { isQualifiedId, qualifyId } from '../../shared/threadRef'
import { parseRef } from '../../shared/ref'
import { isLocalOnlyThread } from '../../shared/threadLineage'
import { useAppStore } from '../stores/appStore'
import { homeThreadId, threadIdOfHere } from './computers'

/**
 * A thread's reference: its `mousse://thread/<id>` link, copied from any place a thread shows and pasted into a
 * composer as text, in the line being typed; the sent message draws it as the thread's chip. The agent that gets the
 * message reads the thread with its thread tools, as far as it may (see `docs/chat-links-and-references.md`).
 */

/**
 * The id a thread is referenced by: a thread of another computer (`node`) by its qualified id, and one of this computer
 * by its id qualified with this computer while the user has others (`homeThreadId`), so a reference pasted on another
 * of their computers still names it.
 */
export function referenceIdOf(threadId: string, node?: string): string {
  if (isQualifiedId(threadId)) return threadId
  return node ? qualifyId(node, threadId) : homeThreadId(threadId)
}

/**
 * Puts the thread's link on the clipboard: `mousse://thread/cmp_<computer>:<id>`, which opens the same thread on every
 * one of the owner's devices (`refs.threadLink`). A thread of a computer whose id isn't known yet, or a service that
 * can't say, keeps the link as before.
 */
export async function copyThreadReference(threadId: string, node?: string): Promise<void> {
  const windowId = isQualifiedId(threadId) || !node ? threadId : qualifyId(node, threadId)
  const link = await window.mousse.platformRequest
    .request<{ link?: unknown }>('refs.threadLink', { thread: windowId })
    .then((answer) => (typeof answer?.link === 'string' && parseThreadLink(answer.link) ? answer.link : null), () => null)
  return navigator.clipboard.writeText(link ?? threadLink(referenceIdOf(threadId, node)))
}

/** A thread link in text, its id checked by `parseThreadLink`. */
const THREAD_LINK_IN_TEXT = /mousse:\/\/thread\/[\w-]+(?::[\w-]+)?\/?/gi

/** The threads the links in `text` name, each once. */
export function threadIdsInText(text: string): string[] {
  const ids: string[] = []
  for (const [link] of text.matchAll(THREAD_LINK_IN_TEXT)) {
    const id = parseThreadLink(link)
    if (id && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/** Why a thread cannot be referenced or tagged here: the line a refused paste shows, and the short one its `#` row shows. */
export interface ThreadRefusal {
  full: string
  row: string
}

/**
 * Why a thread cannot be referenced from `from`, else null: a private thread only in a private one, since another
 * thread's agent could not read it; and a private thread reaches no thread of another computer.
 */
export function threadRefusal(linked: string, from: { privateThread: boolean }): ThreadRefusal | null {
  const { threads } = useAppStore.getState()
  // A link copied here names this computer's thread with this computer's node: the same thread, the same rule.
  const threadId = threadIdOfHere(linked)
  // A reference left as one names another computer (`threadIdOfHere` made one naming this computer its plain id).
  if (from.privateThread && (isQualifiedId(threadId) || parseRef(threadId))) {
    return { full: 'A private thread can\u2019t reach threads on your other computers.', row: 'A private thread can\u2019t reach another computer' }
  }
  const listed = threads.find((thread) => thread.id === threadId)
  if (listed && !from.privateThread && isLocalOnlyThread(listed, threads)) {
    return { full: `\u201c${listed.name}\u201d is private: only a private thread can reference it.`, row: 'Private \u00b7 only a private thread can tag it' }
  }
  return null
}

/** `threadRefusal`'s line for a refused paste. */
export function threadReferenceRefusal(linked: string, from: { privateThread: boolean }): string | null {
  return threadRefusal(linked, from)?.full ?? null
}

/**
 * Why a bot cannot be given `threadId`, else null: a bot never reads a private thread. A thread this
 * window does not list (another computer's) is left to the bot's tools, which say why when it is out of reach.
 */
export function botThreadRefusal(linked: string): ThreadRefusal | null {
  const { threads } = useAppStore.getState()
  const threadId = threadIdOfHere(linked)
  const listed = threads.find((thread) => thread.id === threadId)
  if (!listed) return null
  if (isLocalOnlyThread(listed, threads)) return { full: `\u201c${listed.name}\u201d is private: bots can't read private threads.`, row: 'Private \u00b7 bots can\u2019t read it' }
  return null
}

/** `botThreadRefusal`'s line for a refused paste. */
export function botThreadReferenceRefusal(linked: string): string | null {
  return botThreadRefusal(linked)?.full ?? null
}
