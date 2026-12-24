import { lstat, readdir, realpath } from 'node:fs/promises'
import { join, relative, isAbsolute } from 'node:path'
import { Worker } from 'node:worker_threads'
import { existingSqliteFileUri } from '../../../../data/sqliteFilePath'
import { logInfo, logWarn } from '../../../../log/diag'
import { ANTIGRAVITY_APP_DATA_DIR, antigravityGeminiHome } from '../antigravity'

/**
 * Folds the write-ahead logs `agy` leaves behind into its saved conversations.
 *
 * `agy` keeps one SQLite database per conversation, in WAL mode with 32 KiB pages, so SQLite's own checkpoint (1,000
 * pages) is due only at about 32 MB: most conversations get their only checkpoint when `agy` closes them. Mousse ends
 * an agent by killing its process tree (`treeKilledChild`), a crash ends it the same way, and then nothing closes the
 * database. No committed work is lost, but the log stays at its full size for good. Seen on agy 1.6.2 and 1.6.3:
 * `session/close` does not close the database either.
 *
 * The repair is an ordinary SQLite open, read and close. When the last connection to a database closes, SQLite
 * checkpoints the log and removes it; while any other connection is open (an `agy` still running, of this Mousse or
 * not), the same close changes nothing. So SQLite's locks decide who is in use, and no log is ever deleted by hand.
 */

/** How long a log must have been unwritten: recent work, and a chat about to go on, are left for a later pass. */
export const CONVERSATION_IDLE_MS = 10 * 60_000
/** How long after the daemon is ready the first pass runs: never on the start path. */
export const CONVERSATION_SETTLE_DELAY_MS = 2 * 60_000
/** How often it runs again while the daemon runs. */
export const CONVERSATION_SETTLE_INTERVAL_MS = 30 * 60_000

export interface SettleReport {
  /** Logs checkpointed and removed by SQLite, with their size. */
  settled: number
  bytes: number
  /** Logs SQLite kept: another connection has the database open. */
  inUse: number
  /** Databases that could not be opened, read or closed; tried again on the next pass. */
  failed: number
  /** The first failure, in SQLite's words. */
  error?: string
}

/**
 * Plain JS run in a one-shot worker, one database at a time with a rest between them, so neither the daemon's event
 * loop nor the disk is held by a long backlog. It never waits for a lock and never checkpoints by itself: only the
 * close of a last connection does.
 */
const SETTLE_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads')
const { statSync } = require('node:fs')
const { DatabaseSync } = require('node:sqlite')
const report = { settled: 0, bytes: 0, inUse: 0, failed: 0 }
const rest = new Int32Array(new SharedArrayBuffer(4))
for (const { uri, wal } of workerData.logs) {
  let db
  try {
    const before = statSync(wal, { throwIfNoEntry: false })
    // Written again, or gone, since it was listed.
    if (!before || before.mtimeMs > workerData.writtenBefore) continue
    db = new DatabaseSync(uri)
    db.exec('PRAGMA busy_timeout=0')
    // The first read is what opens the log.
    db.prepare('SELECT count(*) FROM sqlite_schema').get()
    db.close()
    db = undefined
    if (statSync(wal, { throwIfNoEntry: false })) report.inUse += 1
    else { report.settled += 1; report.bytes += before.size }
  } catch (error) {
    report.failed += 1
    report.error ??= String((error && error.message) || error)
    try { db && db.close() } catch {}
  }
  Atomics.wait(rest, 0, 0, workerData.restMs)
}
parentPort.postMessage(report)
`

/** The rest between two databases. */
const REST_MS = 20

/** The conversation folders of a profile's Antigravity entries: the first one's, and each added entry's own home. */
async function conversationFolders(profileHome: string): Promise<string[]> {
  const roots = [join(profileHome, 'providers', 'antigravity')]
  const entries = await readdir(join(profileHome, 'harness')).catch(() => [] as string[])
  for (const name of entries) if (name.startsWith('antigravity_')) roots.push(join(profileHome, 'harness', name, 'home'))
  const profile = await realpath(profileHome)
  const folders: string[] = []
  for (const root of roots) {
    for (const bot of [false, true]) {
      const folder = join(antigravityGeminiHome(root, bot), ANTIGRAVITY_APP_DATA_DIR, 'conversations')
      const real = await realpath(folder).catch(() => undefined)
      if (!real) continue
      // A folder linked to somewhere else (the user's own `~/.gemini`) is not Mousse's to maintain.
      const inside = relative(profile, real)
      if (inside && !inside.startsWith('..') && !isAbsolute(inside)) folders.push(folder)
    }
  }
  return folders
}

/** The logs in `folder` last written before `writtenBefore`, each beside its database. */
async function idleLogs(folder: string, writtenBefore: number): Promise<Array<{ uri: string; wal: string }>> {
  const names = new Set(await readdir(folder).catch(() => [] as string[]))
  const logs: Array<{ uri: string; wal: string }> = []
  for (const name of names) {
    if (!name.endsWith('.db') || !names.has(`${name}-wal`)) continue
    const path = join(folder, name)
    const wal = `${path}-wal`
    const [database, log] = await Promise.all([lstat(path), lstat(wal)]).catch(() => [undefined, undefined])
    if (database?.isFile() && log?.isFile() && log.mtimeMs <= writtenBefore) logs.push({ uri: existingSqliteFileUri(path), wal })
  }
  return logs
}

/** One pass over a profile's saved conversations. `signal` ends it between two databases; what is left waits for the next. */
export async function settleIdleConversations(profileHome: string, options: { signal?: AbortSignal; now?: number; restMs?: number } = {}): Promise<SettleReport> {
  const none: SettleReport = { settled: 0, bytes: 0, inUse: 0, failed: 0 }
  const writtenBefore = (options.now ?? Date.now()) - CONVERSATION_IDLE_MS
  const logs: Array<{ uri: string; wal: string }> = []
  for (const folder of await conversationFolders(profileHome)) logs.push(...await idleLogs(folder, writtenBefore))
  const { signal } = options
  if (!logs.length || signal?.aborted) return none
  return new Promise((resolve, reject) => {
    const worker = new Worker(SETTLE_WORKER_SOURCE, {
      eval: true,
      workerData: { logs, writtenBefore, restMs: options.restMs ?? REST_MS },
      resourceLimits: { maxOldGenerationSizeMb: 32 }
    })
    let report: SettleReport | undefined
    const abort = () => void worker.terminate()
    signal?.addEventListener('abort', abort, { once: true })
    worker.once('message', (message: SettleReport) => { report = message })
    worker.once('error', reject)
    worker.once('exit', () => {
      signal?.removeEventListener('abort', abort)
      if (report || signal?.aborted) resolve(report ?? none)
      else reject(new Error('the worker ended without a report'))
    })
    worker.unref()
  })
}

/**
 * Runs {@link settleIdleConversations} for a profile {@link CONVERSATION_SETTLE_DELAY_MS} after its daemon is ready,
 * then every {@link CONVERSATION_SETTLE_INTERVAL_MS}, never two passes at once. Returns its cancel, which also ends a
 * running pass.
 */
export function scheduleConversationSettle(profileHome: string, options: { done?(report: SettleReport): void } = {}): () => void {
  const stop = new AbortController()
  let timer: ReturnType<typeof setTimeout>
  const next = (ms: number) => {
    if (stop.signal.aborted) return
    timer = setTimeout(() => void run(), ms)
    timer.unref?.()
  }
  const run = async () => {
    try {
      const report = await settleIdleConversations(profileHome, { signal: stop.signal })
      if (report.settled) logInfo('antigravity', `Checkpointed ${report.settled} idle conversations (${Math.round(report.bytes / 1024 / 1024)} MB of logs), ${report.inUse} in use`)
      if (report.failed) logWarn('antigravity', 'Some idle conversations could not be checkpointed', undefined, { failed: report.failed, error: report.error })
      options.done?.(report)
    } catch (error) {
      logWarn('antigravity', 'The pass over idle conversations failed', error)
    }
    next(CONVERSATION_SETTLE_INTERVAL_MS)
  }
  next(CONVERSATION_SETTLE_DELAY_MS)
  return () => {
    stop.abort()
    clearTimeout(timer)
  }
}
