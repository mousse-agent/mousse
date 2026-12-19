/**
 * The records the lifecycle code reads from a thread folder (agents, subagent sessions, messages that embed
 * artifacts), wherever the thread keeps them: its JSON files, or `thread.db`. A record kept in the database is named
 * `<folder>/thread.db#<file name>`, so ownership evidence still names one source per record.
 */
import { existsSync, lstatSync, readFileSync } from 'fs'
import { readFile } from 'fs/promises'
import { basename, dirname, join } from 'path'
import { sharedThreadDbClient, threadDbWriteCount } from './threadDb/threadDbClient'
import { THREAD_DB_FILE, ThreadDbError } from './threadDb/threadDbEngine'
import { stampOf } from './threadDb/threadIndex'
import { backgroundSaveAt } from './backgroundSaves'

const SEPARATOR = '#'

/** Strings that mark a transcript row as embedding an artifact; see `ResourceInventory`. */
export const ARTIFACT_MARKERS = ['"sha256"', '"artifactId"', '"artifactRef"', '"blobId"']

export const DURABLE_SESSION_RECORD = 'mousse-agent-sessions.json'

/** Where a thread's record lives: the JSON file, or the record inside the thread's database. */
export function threadRecordPath(location: string, name: string): string {
  const database = join(location, THREAD_DB_FILE)
  return name === DURABLE_SESSION_RECORD || existsSync(database) ? `${database}${SEPARATOR}${name}` : join(location, name)
}

function split(path: string): { location: string; name: string } | undefined {
  const index = path.lastIndexOf(`${THREAD_DB_FILE}${SEPARATOR}`)
  if (index < 0) return undefined
  return { location: dirname(path.slice(0, index + THREAD_DB_FILE.length)), name: path.slice(index + THREAD_DB_FILE.length + 1) }
}

function assertStandaloneRecordSupported(path: string): void {
  if (basename(path) === DURABLE_SESSION_RECORD) throw new Error(`Unsupported standalone session record: ${path}`)
}

/** The file name a record path stands for (`agents.json` for both a file and a database record). */
export function threadRecordName(path: string): string {
  return split(path)?.name ?? basename(path)
}

/** The folder a record path belongs to. */
export function threadRecordFolder(path: string): string {
  return split(path)?.location ?? dirname(path)
}

/** The file on disk that holds the record (the database for a database record). */
export function threadRecordFile(path: string): string {
  const parts = split(path)
  return parts ? join(parts.location, THREAD_DB_FILE) : path
}

/**
 * Reads a record: the raw text its evidence digest is taken from, and the parsed value. `undefined` when there is no
 * such record. Database records are read by the write worker and its connection is closed again.
 */
export function readThreadRecordSync(path: string): { raw: string; data: unknown } | undefined {
  const parts = split(path)
  if (!parts) {
    assertStandaloneRecordSupported(path)
    if (!existsSync(path)) return undefined
    const raw = readFileSync(path, 'utf8')
    return { raw, data: JSON.parse(raw) as unknown }
  }
  const stat = lstatSync(join(parts.location, THREAD_DB_FILE))
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Thread database is not a regular file')
  const data = sharedThreadDbClient().callSync('readRecord', parts.location, parts.name, parts.name === 'messages.json' ? ARTIFACT_MARKERS : [])
  if (data === undefined) return undefined
  return { raw: JSON.stringify(data), data }
}

/** The raw text of a thread's lifecycle records, as last read from its database with the stamp it had then. */
interface LifecycleRecordsText { stamp: string; agents?: string; sessions?: string; messages: string; size: number }

/** A thread's lifecycle records, each as its raw text (what its evidence digest is taken from) and a fresh parsed copy. */
export interface ThreadLifecycleRecords {
  agents?: { raw: string; data: unknown }
  sessions?: { raw: string; data: unknown }
  messages: { raw: string; data: unknown }
}

/**
 * The lifecycle records last read from each thread's database, by folder. An ownership pass reads every thread's
 * records, and a pass runs for each receipt released and each cleanup; opening every database each time made a pass
 * take seconds on the main thread with a few hundred threads. A database whose stamp (`stampOf`) is unchanged holds
 * the same records, so only the text is kept and each caller gets freshly parsed copies. Bounded: past the cap, the
 * records of further threads are read each time, as before.
 */
const lifecycleRecordsCache = new Map<string, LifecycleRecordsText>()
let lifecycleRecordsCacheSize = 0
const LIFECYCLE_RECORDS_CACHE_MAX_CHARS = 16 * 1024 * 1024

/** For tests: how many times a thread's records were read from its database, by either worker. */
export const lifecycleRecordReads = { count: 0 }

function assertRegularDatabase(location: string): void {
  const stat = lstatSync(join(location, THREAD_DB_FILE))
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Thread database is not a regular file')
}

/**
 * What the records read now hold for. This process's own writes are counted too, whatever the file system's time
 * resolution (`threadDbWriteCount`); a write sent in the background is counted when it is sent.
 */
function lifecycleStamp(location: string): string {
  return `${stampOf(location)}|${threadDbWriteCount(location)}`
}

function recordsText(loaded: { agents?: unknown; sessions?: unknown; messages: unknown[] }, stamp: string): LifecycleRecordsText {
  const agents = loaded.agents !== undefined ? JSON.stringify(loaded.agents) : undefined
  const sessions = loaded.sessions !== undefined ? JSON.stringify(loaded.sessions) : undefined
  const messages = loaded.messages.length ? JSON.stringify(loaded.messages) : '[]'
  return { stamp, ...(agents !== undefined ? { agents } : {}), ...(sessions !== undefined ? { sessions } : {}), messages, size: (agents?.length ?? 0) + (sessions?.length ?? 0) + messages.length }
}

function remember(location: string, fresh: LifecycleRecordsText): void {
  const previous = lifecycleRecordsCache.get(location)
  if (previous) {
    lifecycleRecordsCache.delete(location)
    lifecycleRecordsCacheSize -= previous.size
  }
  if (lifecycleRecordsCacheSize + fresh.size <= LIFECYCLE_RECORDS_CACHE_MAX_CHARS) {
    lifecycleRecordsCache.set(location, fresh)
    lifecycleRecordsCacheSize += fresh.size
  }
}

function parsedCopies(text: LifecycleRecordsText): ThreadLifecycleRecords {
  return {
    ...(text.agents !== undefined ? { agents: { raw: text.agents, data: JSON.parse(text.agents) as unknown } } : {}),
    ...(text.sessions !== undefined ? { sessions: { raw: text.sessions, data: JSON.parse(text.sessions) as unknown } } : {}),
    messages: { raw: text.messages, data: JSON.parse(text.messages) as unknown }
  }
}

/** Whether the records kept for the thread still hold, so reading them needs no database read at all. */
export function threadLifecycleRecordsKept(location: string): boolean {
  const kept = lifecycleRecordsCache.get(location)
  if (!kept) return false
  try { return kept.stamp === lifecycleStamp(location) } catch { return false }
}

/**
 * Records read ahead, off the event loop, by {@link prefetchThreadLifecycleRecords}: what the database held (or the
 * error its read gave) while its stamp was `stamp`, with no save of the thread on its way.
 */
export interface PrefetchedLifecycleRecords { stamp: string; text?: LifecycleRecordsText; error?: unknown }

/**
 * Reads `agents.json`, `mousse-agent-sessions.json` and artifact-bearing `messages.json` from a thread's database
 * in a single worker call and database open, or from what that read returned while the database is unchanged.
 * `prefetched`: records read ahead off the event loop; taken instead of a read while the database is unchanged since.
 * Otherwise the read goes to the write worker and waits for it, behind every write sent before it.
 */
export function readThreadLifecycleRecordsSync(location: string, prefetched?: PrefetchedLifecycleRecords): ThreadLifecycleRecords {
  assertRegularDatabase(location)
  // Taken before the read: a write during or after it gives the next pass a different stamp.
  const stamp = lifecycleStamp(location)
  let text = lifecycleRecordsCache.get(location)
  if (text?.stamp !== stamp) {
    if (prefetched?.stamp === stamp) {
      if (!prefetched.text) throw prefetched.error
      text = prefetched.text
    } else {
      lifecycleRecordReads.count += 1
      text = recordsText(sharedThreadDbClient().callSync('readLifecycleRecords', location, ARTIFACT_MARKERS) as { agents?: unknown; sessions?: unknown; messages: unknown[] }, stamp)
      remember(location, text)
    }
  }
  return parsedCopies(text)
}

/** How long a read ahead waits for a save of the thread on its way, checking this often. */
const SAVE_WAIT_MS = 2_000
const SAVE_POLL_MS = 5

/**
 * The thread's lifecycle records read on the read worker, so the event loop runs on and nothing waits behind the
 * writes of other threads. A save of the thread on its way (`backgroundSaves.ts`) is waited for first: the write
 * worker may not have committed it, and a synchronous read would have read after it. A read during which the
 * database changed is neither kept nor handed on, and is made again; undefined when it kept changing, the database
 * failed its checks or the read failed for a reason other than the database's own, so the synchronous read decides.
 * Kept like a synchronous read when the database is unchanged.
 */
export async function prefetchThreadLifecycleRecords(location: string): Promise<PrefetchedLifecycleRecords | undefined> {
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const until = Date.now() + SAVE_WAIT_MS; backgroundSaveAt(location) && Date.now() < until;) await new Promise<void>((resume) => setTimeout(resume, SAVE_POLL_MS))
    if (backgroundSaveAt(location)) return undefined
    let stamp: string
    try {
      assertRegularDatabase(location)
      stamp = lifecycleStamp(location)
    } catch {
      return undefined
    }
    const kept = lifecycleRecordsCache.get(location)
    if (kept?.stamp === stamp) return { stamp, text: kept }
    lifecycleRecordReads.count += 1
    let read: PrefetchedLifecycleRecords
    try {
      read = { stamp, text: recordsText(await sharedThreadDbClient().call('readLifecycleRecords', location, ARTIFACT_MARKERS) as { agents?: unknown; sessions?: unknown; messages: unknown[] }, stamp) }
    } catch (error) {
      // What the database itself answered (missing, damaged, a record that is not JSON) is handed on; a worker that
      // stopped or a busy file is not the database's answer, so the synchronous read decides. An error from the worker
      // keeps only its name (`fromWireError`), so a parse failure is told by its name.
      if (!(error instanceof ThreadDbError) && !(error instanceof Error && error.name === 'SyntaxError')) return undefined
      read = { stamp, error }
    }
    // A write sent or made meanwhile (counted when sent) or by another process (the file's stamp) may not be in it.
    let now: string | undefined
    try { now = lifecycleStamp(location) } catch { now = undefined }
    if (now !== stamp || backgroundSaveAt(location)) continue
    if (read.text) remember(location, read.text)
    return read
  }
  return undefined
}

/**
 * {@link readThreadLifecycleRecordsSync} without blocking the event loop: read on the read worker, with the same
 * checks, cache and copies. A database that kept changing while it was read is read the way the synchronous read does.
 */
export async function readThreadLifecycleRecords(location: string): Promise<ThreadLifecycleRecords> {
  return readThreadLifecycleRecordsSync(location, await prefetchThreadLifecycleRecords(location))
}

/** `readThreadRecordSync` for a caller that can wait; a file is read without blocking. */
export async function readThreadRecord(path: string): Promise<unknown> {
  const parts = split(path)
  if (!parts) {
    assertStandaloneRecordSupported(path)
    return JSON.parse(await readFile(path, 'utf8')) as unknown
  }
  return sharedThreadDbClient().call('readRecord', parts.location, parts.name, parts.name === 'messages.json' ? ARTIFACT_MARKERS : [])
}
