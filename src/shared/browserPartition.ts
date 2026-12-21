import { createHash } from 'node:crypto'
import type { BrowserSession } from './nativeBrowser'

/**
 * The session partition of a bot's browser (shared by its threads) or a thread's own, in one profile. Its sign-ins and
 * site data live there; erasing it (`clearStorageData`, `clearCache`) is how a deleted bot or thread leaves nothing.
 */
export function browserPartition(profileId: string, session: BrowserSession, threadId: string): string {
  const id = session.kind === 'bot' ? session.botId : threadId
  const key = JSON.stringify([profileId, session.kind, id])
  return 'persist:browser-' + createHash('sha256').update(key).digest('hex')
}

/**
 * Every partition the native browser can have opened for one profile (`browserPartition`): each of its threads' own,
 * and each of its bots'. What disk usage measures and "Clear browser cache" clears for the profile, so two profiles
 * never count or clear each other's.
 */
export function profileBrowserPartitions(profileId: string, owners: { threadIds: Iterable<string>; botIds: Iterable<string> }): string[] {
  const partitions = new Set<string>()
  for (const threadId of owners.threadIds) partitions.add(browserPartition(profileId, { kind: 'thread' }, threadId))
  for (const botId of owners.botIds) partitions.add(browserPartition(profileId, { kind: 'bot', botId }, ''))
  return [...partitions]
}
