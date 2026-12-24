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
  /** Databases left alone because a file is damaged or linked, or SQLite could not read them; looked at again on the next pass. */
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
const { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } = require('node:fs')
const { DatabaseSync } = require('node:sqlite')
const report = { settled: 0, bytes: 0, inUse: 0, failed: 0 }
// Only a file of its own: a link would let SQLite write to a file somewhere else.
const isOwnFile = (path) => {
  const file = lstatSync(path, { throwIfNoEntry: false })
  return file !== undefined && file.isFile() && file.nlink === 1
}
const withFile = (path, read) => {
  const file = openSync(path, 'r')
  try { return read(file) } finally { closeSync(file) }
}
// Beside a main file that is empty or damaged, the log may be the only good copy, and SQLite's close would remove it.
const isWalDatabase = (path) => withFile(path, (file) => {
  const header = Buffer.alloc(20)
  readSync(file, header, 0, 20, 0)
  return header.toString('latin1', 0, 16) === 'SQLite format 3\0' && header[18] === 2 && header[19] === 2
})
// SQLite reads a log up to its first damaged frame and its close removes the rest. So the log is read first
// (https://sqlite.org/walformat.html): it must end with its last good commit, so that every byte the
// close removes is known to be in the database. Bytes after that commit may be an unfinished write or older frames, but
// also a damaged commit, and nothing tells them apart for certain: such a log stays.
const isWholeLog = (path, index) => withFile(path, (file) => {
  const header = Buffer.alloc(32)
  const size = fstatSync(file).size
  if (readSync(file, header, 0, 32, 0) < 32) return size === 0
  const magic = header.readUInt32BE(0)
  const page = header.readUInt32BE(8)
  if ((magic !== 0x377f0682 && magic !== 0x377f0683) || page < 512 || page > 65536 || (page & (page - 1))) return false
  const salt = header.toString('latin1', 16, 24)
  let s0 = 0
  let s1 = 0
  const sum = (bytes, from, to) => {
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)
    for (let i = from / 4; i < to / 4; i += 2) {
      s0 = (s0 + words[i] + s1) >>> 0
      s1 = (s1 + words[i + 1] + s0) >>> 0
    }
  }
  const stored = [header.readUInt32BE(24), header.readUInt32BE(28)]
  if (magic === 0x377f0683) header.swap32()
  sum(header, 0, 24)
  if (s0 !== stored[0] || s1 !== stored[1]) return false
  const frame = Buffer.from(new ArrayBuffer(24 + page))
  let committed = 0
  for (let at = 32, number = 1; readSync(file, frame, 0, frame.length, at) === frame.length; at += frame.length, number += 1) {
    const commit = frame.readUInt32BE(4) !== 0
    const expected = [frame.readUInt32BE(16), frame.readUInt32BE(20)]
    if (frame.toString('latin1', 8, 16) !== salt) break
    if (magic === 0x377f0683) frame.swap32()
    sum(frame, 0, 8)
    sum(frame, 24, frame.length)
    if (s0 !== expected[0] || s1 !== expected[1]) break
    if (commit) committed = number
  }
  if (size !== 32 + committed * frame.length) return false
  // Nor may SQLite's own index of the log name a later commit, which the log has lost.
  return withFile(index, (shm) => {
    // The header is kept twice, and differs while it is written or after a crash.
    const known = Buffer.from(new ArrayBuffer(96))
    return readSync(shm, known, 0, 96, 0) === 96 && known.subarray(0, 48).equals(known.subarray(48)) &&
      known.toString('latin1', 32, 40) === salt && new Uint32Array(known.buffer)[4] === committed
  })
})
const rest = new Int32Array(new SharedArrayBuffer(4))
for (const { path, wal, uri, uris } of workerData.logs) {
  const shm = path + '-shm'
  const held = []
  const hold = (file) => {
    const connection = new DatabaseSync(file)
    held.push(connection)
    return connection
  }
  try {
    const before = statSync(wal, { throwIfNoEntry: false })
    // Written again, or gone, since it was listed.
    if (!before || before.mtimeMs > workerData.writtenBefore) continue
    // Open but not read, SQLite has touched nothing yet. Windows neither moves nor replaces a file SQLite has open, nor
    // moves a folder above it, so with all three files held, what is checked now is what the read and the close use.
    const db = hold(uri)
    const sidecars = [hold(uris.wal), hold(uris.shm)]
    db.exec('PRAGMA busy_timeout=0')
    if (realpathSync.native(path) !== path) throw new Error('a moved folder')
    if (![path, wal, shm].every(isOwnFile)) throw new Error('a linked file')
    if (!isWalDatabase(path)) throw new Error('not a WAL database')
    if (!isWholeLog(wal, shm)) throw new Error('a log that does not end with its last commit')
    // The first read is what opens the log.
    db.prepare('SELECT count(*) FROM sqlite_schema').get()
    // The database's own connection holds the log and its index now, and its close removes them.
    for (const sidecar of sidecars) sidecar.close()
    db.close()
    held.length = 0
    if (statSync(wal, { throwIfNoEntry: false })) report.inUse += 1
    else { report.settled += 1; report.bytes += before.size }
  } catch (error) {
    report.failed += 1
    report.error ??= String((error && error.message) || error)
    for (const connection of held) try { connection.close() } catch {}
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
      if (inside && !inside.startsWith('..') && !isAbsolute(inside)) folders.push(real)
    }
  }
  return folders
}

interface IdleLog { path: string; wal: string; uri: string; uris: { wal: string; shm: string } }

/** The logs in `folder` last written before `writtenBefore`, each beside its database. */
async function idleLogs(folder: string, writtenBefore: number): Promise<IdleLog[]> {
  const names = new Set(await readdir(folder).catch(() => [] as string[]))
  const logs: IdleLog[] = []
  for (const name of names) {
    if (!name.endsWith('.db') || !names.has(`${name}-wal`)) continue
    const path = join(folder, name)
    const wal = `${path}-wal`
    const [database, log] = await Promise.all([lstat(path), lstat(wal)]).catch(() => [undefined, undefined])
    if (database?.isFile() && log?.isFile() && log.mtimeMs <= writtenBefore) logs.push({ path, wal, uri: existingSqliteFileUri(path), uris: { wal: existingSqliteFileUri(wal), shm: existingSqliteFileUri(`${path}-shm`) } })
  }
  return logs
}

/** One pass over a profile's saved conversations. `signal` ends it at once, as safely as any interrupted checkpoint; what is left waits for the next. */
export async function settleIdleConversations(profileHome: string, options: { signal?: AbortSignal; now?: number; restMs?: number } = {}): Promise<SettleReport> {
  const none: SettleReport = { settled: 0, bytes: 0, inUse: 0, failed: 0 }
  const writtenBefore = (options.now ?? Date.now()) - CONVERSATION_IDLE_MS
  const logs: IdleLog[] = []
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
 *
 * Windows only: elsewhere a file or folder can be swapped for a link between the worker's check and SQLite's use of the path,
 * so staying inside the profile cannot be assured, and the logs are left as they are.
 */
export function scheduleConversationSettle(profileHome: string, options: { done?(report: SettleReport): void } = {}): () => void {
  if (process.platform !== 'win32') return () => undefined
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
