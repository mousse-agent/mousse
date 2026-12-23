import { statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { sqliteFilePath } from '../data/sqliteFilePath'

const SQLITE_BUSY = 5
const SQLITE_IOERR = 10
const SQLITE_FULL = 13
const SQLITE_CANTOPEN = 14
/** The primary SQLite result code of an error (an extended code's low byte), as elsewhere in the codebase. */
function sqliteCode(error: unknown): number | undefined {
  const code = (error as { errcode?: unknown } | null)?.errcode
  return typeof code === 'number' ? code & 0xff : undefined
}

/** The lock file could not be opened or locked for now (a scanner holding it, a network drive's lock failing): try again. */
export class LockUnavailableError extends Error {
  constructor(cause: unknown) { super('The lock file could not be opened or locked', { cause }); this.name = 'LockUnavailableError' }
}

/**
 * A lock the operating system holds for this process: an exclusive transaction an open SQLite connection keeps on the
 * file at `path` (`LockFileEx` on Windows, `fcntl` locks elsewhere). The system lets it go when the process ends,
 * however it ends. The file itself stays, empty; it says nothing.
 *
 * Off Windows, closing any other descriptor of the file in this process drops the lock (`fcntl`), so nothing here may
 * open a lock file: what reads whole folders leaves them out.
 *
 * It needs a file system whose locks work: not WebDAV, NFS without a lock manager, or (on macOS) msdos and exFAT
 * volumes. The journal is kept in memory, so locking writes no file next to it.
 */
export class OsLock {
  private db: DatabaseSync | undefined
  /** The journal is kept in memory (set once the connection may set it: not while another holds the lock). */
  private memoryJournal = false
  /** Off Windows, the lock file this connection opened, to tell when another file has taken its name since. */
  private opened: { dev: number; ino: number } | undefined
  constructor(private readonly path: string) {}

  /** True once this connection holds the lock, false while another connection does. The connection is kept for the next try. */
  tryLock(): boolean {
    // Off Windows a kept connection may have a file that is no longer at the lock path (its folder trashed, or deleted and
    // made again): it is opened again before it tries.
    if (this.db && this.opened && !sameFile(this.opened, fileIdentity(this.path))) this.release()
    try {
      if (!this.db) {
        this.db = new DatabaseSync(sqliteFilePath(this.path), { timeout: 0 })
        this.memoryJournal = false
        this.opened = process.platform === 'win32' ? undefined : fileIdentity(this.path)
      }
      if (!this.memoryJournal) {
        this.db.exec('PRAGMA journal_mode = MEMORY')
        this.memoryJournal = true
      }
      this.db.exec('BEGIN EXCLUSIVE')
    } catch (error) {
      const code = sqliteCode(error)
      if (code === SQLITE_BUSY) return false
      this.release()
      if (code === SQLITE_CANTOPEN || code === SQLITE_IOERR || code === SQLITE_FULL) throw new LockUnavailableError(error)
      throw error
    }
    // Off Windows a lock file can be removed while it is open; a lock on a file no longer at the path excludes nobody.
    if (this.opened && !sameFile(this.opened, fileIdentity(this.path))) {
      this.release()
      return false
    }
    return true
  }

  /** Lets go of the lock, if it is held, and closes the file. */
  release(): void {
    const db = this.db
    this.db = undefined
    try { db?.close() } catch { /* the system lets go with the handle */ }
  }
}

function fileIdentity(path: string): { dev: number; ino: number } | undefined {
  try { const stat = statSync(path); return { dev: stat.dev, ino: stat.ino } } catch { return undefined }
}
function sameFile(opened: { dev: number; ino: number }, now: { dev: number; ino: number } | undefined): boolean {
  return now !== undefined && now.dev === opened.dev && now.ino === opened.ino
}
