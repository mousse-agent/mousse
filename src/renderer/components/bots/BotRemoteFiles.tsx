import { useCallback, useMemo, useState } from 'react'
import { RefreshCw } from '../../lib/icons'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import type { BotFolderListing } from '../../../shared/bots/personal/remoteFiles'
import type { FileEntry } from '../../../shared/types'
import { FileTree } from '../FileTree'
import { FileTreeMemory } from '../fileTreeState'
import { botsClient, readRemoteFile } from '../../stores/botsStore'
import { remoteFileToOpen } from '../../stores/remoteBotFiles'
import { BotFilePane } from './BotFiles'
import { reason, useBotFiles } from './botFilesHost'

/**
 * The Files of a bot of another computer, in its side panel: its files folder there, a folder at a time
 * (`bots.remote.files`, which that computer answers only inside the folder of the bot named and only while it lets this
 * computer reach that bot), and a file opened from it as a copy here (`bots.remote.file`, the same read a file pill of
 * its chat makes). Nothing on this computer is listed or opened in its place.
 */

/** Reads one folder of a bot's files folder on its computer; `path` is its place there, '' for the folder itself. */
export type ReadBotFolder = (botId: string, path: string) => Promise<BotFolderListing>

/** The refusals that mean the bot's computer is away for now, not that the folder is gone or out of reach. */
const AWAY = new Set(['computer_offline', 'computer_connecting', 'computer_slow', 'deadline_exceeded', 'cancelled'])
const codeOf = (error: unknown): string => String((error as { code?: unknown } | null)?.code ?? '')

/** The tree rows of a listing of folder `path`: each entry named by its place in the bot's files folder. */
export function remoteFolderEntries(path: string, listing: BotFolderListing): FileEntry[] {
  return listing.entries.map((entry) => ({ name: entry.name, kind: entry.kind, path: path ? `${path}/${entry.name}` : entry.name }))
}

/**
 * What this window last read of each folder, by bot and place, and each bot's tree (its open folders and scroll), so the
 * panel opened again shows them at once while it reads them again behind them. Kept in memory only.
 */
const lastRead = new Map<string, FileEntry[]>()
const trees = new Map<string, FileTreeMemory>()
const keyOf = (botId: string, path: string) => `${botId}\n${path}`

/** Forgets what was read of every bot's folders (a profile switch; tests). */
export function forgetRemoteFolders(): void {
  lastRead.clear()
  trees.clear()
}

/**
 * Lists a folder of `botId`'s files folder through `read`. While the bot's computer is away, a folder read before shows
 * as it was (`away` is told so), so a link that drops and comes back does not empty the tree; any other refusal (the
 * folder is gone, this computer no longer reaches the bot) is the folder's error, and what was read of it is let go.
 */
export function remoteFolderLister(botId: string, read: ReadBotFolder, away: (stale: boolean) => void, cut: (path: string, more: boolean) => void) {
  return async (path: string): Promise<FileEntry[]> => {
    const key = keyOf(botId, path)
    try {
      const listing = await read(botId, path)
      const entries = remoteFolderEntries(path, listing)
      lastRead.set(key, entries)
      away(false)
      cut(path, listing.more === true)
      return entries
    } catch (error) {
      const before = lastRead.get(key)
      if (before && AWAY.has(codeOf(error))) {
        away(true)
        return before
      }
      lastRead.delete(key)
      throw error
    }
  }
}

/** Reads through the window's own computer, which asks the bot's (`bots.remote.files`). */
const readThroughClient: ReadBotFolder = (botId, path) => botsClient().remoteFolder(botId, path)

export function BotRemoteFiles({ bot, file, opened, onFile, read = readThroughClient }: {
  bot: BotSummary
  /** The file shown: its copy on this computer. */
  file: string | null
  opened: number
  onFile(path: string | null): void
  read?: ReadBotFolder
}) {
  const host = useBotFiles()
  const [refresh, setRefresh] = useState(0)
  const [stale, setStale] = useState(false)
  const [cutFolders, setCutFolders] = useState<ReadonlySet<string>>(() => new Set())
  const memory = useMemo(() => {
    let tree = trees.get(bot.id)
    if (!tree) trees.set(bot.id, (tree = new FileTreeMemory()))
    return tree
  }, [bot.id])
  const cut = useCallback((path: string, more: boolean) => setCutFolders((before) => {
    if (before.has(path) === more) return before
    const next = new Set(before)
    if (more) next.add(path)
    else next.delete(path)
    return next
  }), [])
  const list = useMemo(() => remoteFolderLister(bot.id, read, setStale, cut), [bot.id, read, cut])
  const openFile = useCallback((ref: string) => {
    // Read again each time it is opened: the bot may have changed it since.
    void remoteFileToOpen(bot.id, ref, readRemoteFile, undefined, (path) => window.mousse.localFiles.open(path))
      .then((copy) => onFile(copy), (error: unknown) => host?.failed?.(reason(error)))
  }, [bot.id, host, onFile])

  if (file) return <BotFilePane key={`${opened}:${file}`} botId={bot.id} path={file} onClose={() => onFile(null)} />
  const computer = bot.lives?.name
  return <div className="bot-side-files">
    <div className="bot-side-files-head">
      <span className="bot-side-files-name" title={computer ? `${bot.name}’s files on ${computer}` : undefined}>{bot.name}’s files</span>
      <button type="button" className="bot-file-button" title="Refresh" aria-label="Refresh files" onClick={() => setRefresh((count) => count + 1)}>
        <RefreshCw size={15} aria-hidden />
      </button>
    </div>
    {stale && <p className="bot-side-files-note" role="status">{computer ?? 'Its computer'} is away. These are the files as they were.</p>}
    <FileTree filesRoot={`bot:${bot.id}`} threadId={null} selectedPath={null} refreshKey={refresh} memory={memory} listFolder={list} onSelectFile={openFile} />
    {cutFolders.size > 0 && <p className="bot-side-files-note">Some folders have more files than show here.</p>}
  </div>
}
