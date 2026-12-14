import { FILES_BOT_HOME_CAPABILITY } from '../../mms/protocol/types'
import { isBotFilesScope } from '../../shared/botFilesScope'
import { isQualifiedId } from '../../shared/threadRef'

export const BOT_FILES_UNAVAILABLE = "This bot's files can't be opened here. Update Mousse, or open the bot on the computer that keeps it."

/**
 * The daemon parameters of a window's `fs:*` scope: a project and a thread id, or a bot's files scope. A bot scope is
 * sent only to a service that names `FILES_BOT_HOME_CAPABILITY`, only for a thread of this computer and never with a
 * project; anything else is refused here rather than answered for another folder.
 */
export function filesScopeParams(projectId: unknown, threadRef: unknown, capabilities: readonly string[] | undefined): Record<string, unknown> {
  if (threadRef !== null && typeof threadRef === 'object') {
    if (!isBotFilesScope(threadRef) || threadRef.threadId.includes(':') || isQualifiedId(threadRef.threadId) || (typeof projectId === 'string' && projectId)
      || !capabilities?.includes(FILES_BOT_HOME_CAPABILITY)) throw new Error(BOT_FILES_UNAVAILABLE)
    return { threadId: threadRef.threadId, botId: threadRef.botId }
  }
  return {
    ...(typeof projectId === 'string' && projectId ? { projectId } : {}),
    ...(typeof threadRef === 'string' && threadRef ? { threadId: threadRef } : {})
  }
}

/** A `files.root` answer for a bot scope is used only when the service says it is that bot's folder. */
export function checkedFilesRoot(reply: { root?: unknown; bot?: { botId?: unknown } } | null | undefined, threadRef: unknown): string {
  const root = reply?.root
  if (typeof root !== 'string' || !root) throw new Error('The service sent no folder')
  if (isBotFilesScope(threadRef) && reply?.bot?.botId !== threadRef.botId) throw new Error(BOT_FILES_UNAVAILABLE)
  return root
}

/**
 * The last check of a bot files call, made on the connection that sends it (a window's own, opened again after a
 * reconnect): a call naming `botId` goes only to a service whose hello names `FILES_BOT_HOME_CAPABILITY`. An older
 * service would answer it for the thread's other folder.
 */
export function assertBotFilesClient(hello: { capabilities?: readonly string[] } | null | undefined, method: string, params: unknown): void {
  // Only the `files.*` calls: `bots.*`, `pty.bot.*` and the rest name a bot on their own terms, from any service.
  if (!method.startsWith('files.')) return
  if (!params || typeof params !== 'object' || (params as { botId?: unknown }).botId === undefined) return
  if (!hello?.capabilities?.includes(FILES_BOT_HOME_CAPABILITY)) throw new Error(BOT_FILES_UNAVAILABLE)
}
