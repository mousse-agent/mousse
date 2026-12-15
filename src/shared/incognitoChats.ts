/**
 * What a window says when its service is too old for incognito chats (`INCOGNITO_THREADS_CAPABILITY`, issue #3164): such
 * a service would keep the chat as an ordinary thread, so none is made.
 */
export const INCOGNITO_UNSUPPORTED_MESSAGE = 'Incognito chats need an updated Mousse service. Restart Mousse to use them.'

const INCOGNITO_DRAFT_PREFIX = 'incognito-draft-'
const INCOGNITO_DRAFT_KEY = /^incognito-draft-[A-Za-z0-9-]{1,100}$/

/**
 * A new chat with Incognito on is a draft with a key of its own (`incognito-draft-<uuid>`), never an ordinary thread's
 * id: its browser session is named by it until its send makes the chat, which then owns that session (once).
 */
export function newIncognitoDraftKey(): string {
  return `${INCOGNITO_DRAFT_PREFIX}${crypto.randomUUID()}`
}

/** Whether `key` is a new incognito chat's draft key (`newIncognitoDraftKey`). */
export function isIncognitoDraftKey(key: unknown): key is string {
  return typeof key === 'string' && INCOGNITO_DRAFT_KEY.test(key)
}
