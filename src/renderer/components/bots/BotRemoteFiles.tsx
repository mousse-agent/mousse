import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RefreshCw } from '../../lib/icons'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import type { BotFolderListing } from '../../../shared/bots/personal/remoteFiles'
import type { FileEntry } from '../../../shared/types'
import { PRESENCE_RECONNECTING_AFTER_MS } from '../../../shared/net/limits'
import { FileTree } from '../FileTree'
import { FileTreeMemory } from '../fileTreeState'
import { botsClient, readRemoteFile, useBotsStore } from '../../stores/botsStore'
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
/**
 * How the Files of a bot of another computer ride out a dropped link, as its other views do: for `ms` (the protocol's
 * reconnecting time, `PRESENCE_RECONNECTING_AFTER_MS`) a folder read before stays as it was with nothing said, and one
 * never read is asked again every `retryMs`; only then is its computer said to be away, or the folder to fail.
 */
export interface QuietReconnect { ms: number; retryMs: number }
export const QUIET_RECONNECT: QuietReconnect = { ms: PRESENCE_RECONNECTING_AFTER_MS, retryMs: 5_000 }
let quietNow: QuietReconnect = QUIET_RECONNECT
/** Sets the quiet time Files use (tests ride a dropped link out in milliseconds); no argument puts it back. */
export function setQuietReconnect(quiet: QuietReconnect = QUIET_RECONNECT): void {
  quietNow = quiet
}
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

/** Whether this window keeps any folder read of `botId`. */
const hasRead = (botId: string): boolean => [...lastRead.keys()].some((key) => key.startsWith(`${botId}\n`))

/**
 * Forgets every folder read of `botId` and its tree; whether any folder had been read (a tree that read nothing yet has
 * nothing to forget, so a tree started again is not started again for it).
 */
function forgetBot(botId: string): boolean {
  purges.set(botId, (purges.get(botId) ?? 0) + 1)
  let had = false
  for (const key of [...lastRead.keys()]) if (key.startsWith(`${botId}\n`)) had = lastRead.delete(key) || had
  if (had) trees.delete(botId)
  return had
}

/**
 * A bot that leaves this window's list (this computer taken off it there, or the bot gone) leaves nothing of its folders
 * behind: they are forgotten as it goes, whether or not its panel is open.
 */
let watchingList = false
function forgetBotsThatLeave(): void {
  if (watchingList) return
  watchingList = true
  useBotsStore.subscribe((state, before) => {
    if (state.bots === before.bots) return
    const listed = new Set(state.bots.map((bot) => bot.id))
    const known = new Set([...trees.keys(), ...[...lastRead.keys()].map((key) => key.slice(0, key.indexOf('\n')))])
    for (const botId of known) if (!listed.has(botId)) forgetBot(botId)
  })
}

/** The bot's computer refused the bot's files folder itself (not a folder in it): this computer no longer reaches it. */
const REVOKED = new Set(['stream_unknown', 'bot_not_found', 'forbidden', 'not_found'])

/** The latest read of each folder, by bot and place: only the latest writes what is kept of it, or says it is away. */
const readSeq = new Map<string, number>()
/** Moves each time a bot's folders are forgotten, so a read started before then never writes them back. */
const purges = new Map<string, number>()

/**
 * Lists a folder of `botId`'s files folder through `read`. While the bot's computer is away, a folder read before shows
 * as it was (`stale` is told so for that folder), so a link that drops and comes back does not empty the tree; any other
 * refusal is the folder's error, and what was read of it is let go. A refusal of the files folder itself (this computer
 * taken off the bot there, or the bot gone) lets go of every folder read of the bot, and `revoked` is told so its tree
 * starts again. Only the latest read of a folder keeps what it read or tells anything: an older one answering later never
 * puts back what a newer one let go.
 */
export function remoteFolderLister(
  botId: string,
  read: ReadBotFolder,
  stale: (path: string, away: boolean) => void,
  cut: (path: string, more: boolean) => void,
  revoked: () => void = () => {},
  quiet: QuietReconnect = quietNow
) {
  return async (path: string): Promise<FileEntry[]> => {
    const key = keyOf(botId, path)
    const seq = (readSeq.get(key) ?? 0) + 1
    readSeq.set(key, seq)
    const purge = purges.get(botId) ?? 0
    const latest = () => readSeq.get(key) === seq && (purges.get(botId) ?? 0) === purge
    const started = Date.now()
    for (;;) {
      try {
        const listing = await read(botId, path)
        const entries = remoteFolderEntries(path, listing)
        if (latest()) {
          lastRead.set(key, entries)
          stale(path, false)
          cut(path, listing.more === true)
        }
        return entries
      } catch (error) {
        const away = AWAY.has(codeOf(error))
        const before = lastRead.get(key)
        if (before && away) {
          if (latest()) stale(path, true)
          return before
        }
        // Nothing kept to show while its computer is away: asked again quietly (the tree shows it loading) until the
        // quiet time is up, so a link that drops for a moment never shows as a failure.
        const left = quiet.ms - (Date.now() - started)
        if (away && latest() && left > 0) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(quiet.retryMs, left)))
          if (latest()) continue
        }
        if (latest()) {
          lastRead.delete(key)
          stale(path, false)
          // A refusal (not an absence) is never waited out: what was read of the bot goes at once.
          if (path === '' && REVOKED.has(codeOf(error)) && forgetBot(botId)) revoked()
        }
        throw error
      }
    }
  }
}

/** `paths` with `path` in it (`on`) or not; the same set when nothing changes. */
function withPath(paths: ReadonlySet<string>, path: string, on: boolean): ReadonlySet<string> {
  if (paths.has(path) === on) return paths
  const next = new Set(paths)
  if (on) next.add(path)
  else next.delete(path)
  return next
}

/** Reads through the window's own computer, which asks the bot's (`bots.remote.files`). */
const readThroughClient: ReadBotFolder = (botId, path) => botsClient().remoteFolder(botId, path)

export function BotRemoteFiles({ bot, file, opened, onFile, read = readThroughClient, quiet = quietNow }: {
  bot: BotSummary
  /** The file shown: its copy on this computer. */
  file: string | null
  opened: number
  onFile(path: string | null): void
  read?: ReadBotFolder
  quiet?: QuietReconnect
}) {
  const host = useBotFiles()
  const [refresh, setRefresh] = useState(0)
  const [staleFolders, setStaleFolders] = useState<ReadonlySet<string>>(() => new Set())
  const [cutFolders, setCutFolders] = useState<ReadonlySet<string>>(() => new Set())
  // Moves when the bot's folders were forgotten (`revoked`): the tree starts again with nothing read.
  const [generation, setGeneration] = useState(0)
  useEffect(forgetBotsThatLeave, [])
  const memory = useMemo(() => {
    void generation
    let tree = trees.get(bot.id)
    if (!tree) trees.set(bot.id, (tree = new FileTreeMemory()))
    return tree
  }, [bot.id, generation])
  const cut = useCallback((path: string, more: boolean) => setCutFolders((before) => withPath(before, path, more)), [])
  const stale = useCallback((path: string, away: boolean) => setStaleFolders((before) => withPath(before, path, away)), [])
  const revoked = useCallback(() => {
    setStaleFolders(new Set())
    setCutFolders(new Set())
    setGeneration((count) => count + 1)
  }, [])
  const list = useMemo(() => remoteFolderLister(bot.id, read, stale, cut, revoked, quiet), [bot.id, read, stale, cut, revoked, quiet])

  // Its computer away (offline, or a folder shown from before): nothing is said until the quiet time is up.
  const offline = bot.lives?.offline === true
  const away = offline || staleFolders.size > 0
  const [awaySince, setAwaySince] = useState<number | null>(null)
  useEffect(() => { setAwaySince((since) => (away ? since ?? Date.now() : null)) }, [away])
  const [, setTick] = useState(0)
  useEffect(() => {
    if (awaySince === null) return
    const left = awaySince + quiet.ms - Date.now()
    if (left <= 0) return
    const timer = window.setTimeout(() => setTick((count) => count + 1), left)
    return () => window.clearTimeout(timer)
  }, [awaySince, quiet.ms])
  const longAway = awaySince !== null && Date.now() - awaySince >= quiet.ms
  // Back online: the folders shown are read again by themselves, the open ones included, with what was kept shown meanwhile.
  const wasOffline = useRef(offline)
  useEffect(() => {
    if (wasOffline.current && !offline) setRefresh((count) => count + 1)
    wasOffline.current = offline
  }, [offline])
  // A folder shown from before while its computer is still listed online (a read that timed out): asked again quietly.
  useEffect(() => {
    if (staleFolders.size === 0 || offline) return
    const timer = window.setInterval(() => setRefresh((count) => count + 1), quiet.retryMs)
    return () => window.clearInterval(timer)
  }, [staleFolders.size, offline, quiet.retryMs])
  // Only the latest file asked for opens: one asked for before it, or before the pane closed, answers into nothing.
  const opening = useRef(0)
  useEffect(() => () => { opening.current += 1 }, [])
  const openFile = useCallback((ref: string) => {
    const asked = ++opening.current
    // Asked for each time it is opened: that computer checks the copy here against the file, which may have changed.
    void remoteFileToOpen(bot.id, ref, readRemoteFile, undefined, (path) => window.mousse.localFiles.open(path))
      .then((copy) => { if (opening.current === asked) onFile(copy) }, (error: unknown) => { if (opening.current === asked) host?.failed?.(reason(error)) })
  }, [bot.id, host, onFile])
  const closeFile = useCallback(() => {
    opening.current += 1
    onFile(null)
  }, [onFile])

  if (file) return <BotFilePane key={`${opened}:${file}`} botId={bot.id} path={file} onClose={closeFile} />
  const computer = bot.lives?.name
  return <div className="bot-side-files">
    <div className="bot-side-files-head">
      <span className="bot-side-files-name" title={computer ? `${bot.name}’s files on ${computer}` : undefined}>{bot.name}’s files</span>
      <button type="button" className="bot-file-button" title="Refresh" aria-label="Refresh files" onClick={() => setRefresh((count) => count + 1)}>
        <RefreshCw size={15} aria-hidden />
      </button>
    </div>
    {longAway && hasRead(bot.id) && <p className="bot-side-files-note" role="status">{computer ?? 'Its computer'} is away. These are the files as they were.</p>}
    <FileTree filesRoot={`bot:${bot.id}`} threadId={null} selectedPath={null} refreshKey={refresh} memory={memory} listFolder={list} onSelectFile={openFile} />
    {cutFolders.size > 0 && <p className="bot-side-files-note">Some folders have more files than show here.</p>}
  </div>
}
