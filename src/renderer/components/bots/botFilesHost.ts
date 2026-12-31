import { createContext, useContext } from 'react'

/**
 * The chat a chip or picture is in: its bot (for short names in its files folder), how it opens a file, and how it
 * says that an action on a file failed (above the composer). `remote`: the bot lives on another computer, so a path in
 * its words names a file there, never one here: it shows as plain text, and a picture in the bot's files folder there is
 * read from that computer, named `computer` when one can't be. `openLink`: opens a web link of its chat in the bot's
 * own browser, in its side panel; none for a bot of another computer.
 */
export interface BotFilesHost { botId: string; open(path: string): void; failed?(message: string): void; openLink?(url: string): void; remote?: boolean; computer?: string; filesFolder?: string | null }

/**
 * A relative path a bot links (`notes/plan.md`) as a file in its files folder, or null when there is no folder or the
 * path leaves it (`../secret.txt`) or is not relative.
 */
export function resolveInBotFolder(folder: string | null | undefined, path: string): string | null {
  if (!folder || !path || /^(?:[a-zA-Z]:|[\\/~])/.test(path)) return null
  const parts: string[] = []
  for (const part of path.split(/[\\/]+/)) {
    if (!part || part === '.') continue
    if (part === '..') { if (!parts.pop()) return null; continue }
    parts.push(part)
  }
  if (!parts.length) return null
  const separator = folder.includes('\\') ? '\\' : '/'
  return `${folder.replace(/[\\/]+$/, '')}${separator}${parts.join(separator)}`
}

export const BotFilesContext = createContext<BotFilesHost | null>(null)

/** The chat's files host, or null outside a bot's chat. */
export function useBotFiles(): BotFilesHost | null {
  return useContext(BotFilesContext)
}

/** What a failed action says, without the bridge's "Error invoking remote method" prefix. */
export const reason = (error: unknown) => String((error as { message?: string })?.message ?? error).replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '')
