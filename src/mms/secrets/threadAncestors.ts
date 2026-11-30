import type { Thread } from '../../shared/types'

interface ThreadLookup {
  peekThread(id: string): Thread | undefined
  getThread(id: string): Thread | undefined
}

/**
 * The threads above a subagent's thread (its root first, then its parent and theirs), whose secrets mask its text:
 * their agents may hand it the value. Asked for every piece of a streamed reply, so a thread is taken from the warm
 * lists when they have it and read in full only when not: a thread's lineage never changes, and one the lists still
 * hold after it went to the trash is masked with more secrets, never fewer.
 */
export function threadAncestors(threads: ThreadLookup, threadId: string): string[] {
  const lineageOf = (id: string) => (threads.peekThread(id) ?? threads.getThread(id))?.lineage
  const lineage = lineageOf(threadId)
  if (!lineage) return []
  const ancestors = [lineage.rootThreadId]
  for (let id: string | undefined = lineage.parentThreadId; id && !ancestors.includes(id) && ancestors.length < 32; id = lineageOf(id)?.parentThreadId) ancestors.push(id)
  return ancestors
}
