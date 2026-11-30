import { createContext, useContext } from 'react'

/**
 * The chat a chip or picture is in: its bot (for short names in its files folder), how it opens a file, and how it
 * says that an action on a file failed (above the composer). `remote`: the bot lives on another computer, so a path in
 * its words names a file there, never one here: it shows as plain text, and a picture in the bot's files folder there is
 * read from that computer, named `computer` when one can't be.
 */
export interface BotFilesHost { botId: string; open(path: string): void; failed?(message: string): void; remote?: boolean; computer?: string }

export const BotFilesContext = createContext<BotFilesHost | null>(null)

/** The chat's files host, or null outside a bot's chat. */
export function useBotFiles(): BotFilesHost | null {
  return useContext(BotFilesContext)
}
