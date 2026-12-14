/**
 * The Files panel's name for a local bot's files folder: the bot's home thread and the bot it belongs to. Passed where
 * a thread id goes in the window's `fs:*` and `app:getFilesRoot` calls. The service answers for that bot's folder or
 * refuses; it never falls back to another folder (`FILES_BOT_HOME_CAPABILITY`).
 */
export interface BotFilesScope {
  threadId: string
  botId: string
}

/** A thread id, or a bot's files scope. */
export type FilesThreadRef = string | BotFilesScope

export function isBotFilesScope(value: unknown): value is BotFilesScope {
  if (!value || typeof value !== 'object') return false
  const scope = value as Record<string, unknown>
  return typeof scope.threadId === 'string' && scope.threadId.length > 0 && typeof scope.botId === 'string' && scope.botId.length > 0
}

/** The thread id a reference names. */
export function filesThreadId(ref: FilesThreadRef | null | undefined): string | undefined {
  if (typeof ref === 'string') return ref || undefined
  return isBotFilesScope(ref) ? ref.threadId : undefined
}
