import { readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import type { Session, WebContents } from 'electron'
import { botPartitionHomeThread, parseBotBrowserPartition } from '../../shared/browser/botTabs'

/**
 * Which Electron sessions are bots' own (`persist:mousse-profile-<profile>-bot-<home thread>`). Main fills it when
 * `will-attach-webview` accepts a bot partition, and reads it from the real `guest.session` of an attached tab, so a
 * tab's bot binding never comes from the window's page.
 */
const botSessions = new WeakMap<object, string>()

/** `will-attach-webview` accepted a bot partition: its session is that bot's. */
export function markBotSession(target: Session, homeThreadId: string): void {
  botSessions.set(target, homeThreadId)
}

/** The home thread of the bot whose session a guest page runs in, or undefined for any other session. */
export function botHomeThreadOfGuest(guest: Pick<WebContents, 'session'>): string | undefined {
  try { return botSessions.get(guest.session) } catch { return undefined }
}

/** What the purge needs from Electron and the disk (tests pass fakes). */
export interface BotPartitionPurgeDeps {
  /** Electron's `userData` folder: partitions live in its `Partitions` folder. */
  readonly userDataPath: string
  readonly fromPartition: (partition: string) => Pick<Session, 'clearStorageData' | 'clearCache'>
}

const QUEUE_FILE = 'bot-browser-purges.json'

/** The folder Electron keeps a persistent partition in, or undefined for anything that is not a valid bot partition. */
export function botPartitionDirectory(userDataPath: string, partition: string): string | undefined {
  if (!parseBotBrowserPartition(partition)) return undefined
  const root = resolve(userDataPath, 'Partitions')
  const dir = resolve(root, partition.slice('persist:'.length))
  return dir.startsWith(root + sep) ? dir : undefined
}

async function readQueue(userDataPath: string): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(userDataPath, QUEUE_FILE), 'utf8'))
    return Array.isArray(parsed) ? parsed.filter((item): item is string => Boolean(parseBotBrowserPartition(item))) : []
  } catch { return [] }
}

async function writeQueue(userDataPath: string, partitions: readonly string[]): Promise<void> {
  const file = join(userDataPath, QUEUE_FILE)
  if (partitions.length === 0) { await rm(file, { force: true }); return }
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify([...new Set(partitions)]), 'utf8')
}

/**
 * A deleted bot's browser data goes: its cookies, storage and cache are cleared now, and its partition folder is
 * queued for removal at the next start, before any page can open in it (a live session keeps files open). Refuses
 * anything that is not a bot partition of `profileId`, so a profile's own session is never wiped by mistake. The
 * caller closes the bot's tabs first: a page still open could write new cookies until the folder goes.
 */
export async function purgeBotBrowserPartition(deps: BotPartitionPurgeDeps, profileId: string, partition: string): Promise<void> {
  if (!botPartitionHomeThread(profileId, partition) || !botPartitionDirectory(deps.userDataPath, partition)) throw new Error('Not a bot browser partition')
  // Queued first: if the app quits mid-clear, the next start still removes it.
  await writeQueue(deps.userDataPath, [...await readQueue(deps.userDataPath), partition])
  const target = deps.fromPartition(partition)
  await target.clearStorageData()
  await target.clearCache()
}

/** At start, before any browser session opens: removes the folders of bot partitions purged earlier. */
export async function drainBotPartitionPurges(userDataPath: string): Promise<string[]> {
  const queued = await readQueue(userDataPath)
  const left: string[] = [], removed: string[] = []
  for (const partition of queued) {
    const dir = botPartitionDirectory(userDataPath, partition)
    if (!dir) continue
    try { await rm(dir, { recursive: true, force: true }); removed.push(partition) } catch { left.push(partition) }
  }
  await writeQueue(userDataPath, left)
  return removed
}
