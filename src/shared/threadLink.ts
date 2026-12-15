import { parseRef } from './ref'
import { parseQualifiedId } from './threadRef'

/**
 * A link to a Mousse thread, written in a thread's or a bot's reply: `mousse://thread/<threadId>`, or
 * `mousse://thread/<node>:<threadId>` for a thread of another of the user's computers. The thread tools
 * return it as `link`; a chat draws it as a chip that opens the thread in the app (`ThreadChip`), with the thread's title
 * when the link's text is the address itself, and its live status. See `docs/chat-links-and-references.md`.
 */
export const THREAD_LINK_PREFIX = 'mousse://thread/'

/**
 * What a thread id may hold: letters, digits, `-` and `_`. A thread of another of the user's computers is named
 * `<node>:<id>` (`threadRef.ts`), so one colon may join a node id and the thread's id there.
 */
const THREAD_ID = /^[A-Za-z0-9_-]{1,200}$/

/**
 * What agents and bots are told of a `#` thread tag (the composer's `#` list) and any thread link in a message: the id is
 * in the link, with its computer when it is another one, and is read as it is.
 */
export const THREAD_TAG_GUIDANCE =
  'A # thread tag is a mousse://thread/ link to one thread. Its thread ID is the part after mousse://thread/; a thread on another of the user\'s computers already carries its computer (<computer id>:<thread id>). Pass that ID to thread_read as it is, with no search first; if the read is refused, say why.'

/** The link to `threadId`. */
export function threadLink(threadId: string): string {
  return `${THREAD_LINK_PREFIX}${threadId}`
}

/**
 * The thread a `mousse://thread/<id>` link names, else null: a plain id, `<node>:<id>`, or a reference
 * (`cmp_<computer>:<id>`, `ref.ts`), which is opened through `resolve` (`refs.openThread`).
 */
export function parseThreadLink(href: string): string | null {
  const value = href.trim()
  if (value.slice(0, THREAD_LINK_PREFIX.length).toLowerCase() !== THREAD_LINK_PREFIX) return null
  const id = value.slice(THREAD_LINK_PREFIX.length).replace(/\/$/, '')
  if (THREAD_ID.test(id)) return id
  if (parseRef(id)) return id
  const remote = parseQualifiedId(id)
  return remote && THREAD_ID.test(remote.id) ? id : null
}
