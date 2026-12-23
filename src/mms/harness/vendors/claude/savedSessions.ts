import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileSync } from '../../../data/AtomicFs'

/** The file a Claude service whose state is kept in `stateDir` saves a thread's session in. */
export function savedSessionFile(stateDir: string, threadId: string): string {
  return join(stateDir, 'sessions', `${createHash('sha256').update(threadId).digest('hex')}.json`)
}

/**
 * The Claude Code session each thread continues, one small file per thread under `<stateDir>/sessions`: a turn writes its
 * own thread's file only, however many threads there are. A file is read when its thread is first asked for. A missing
 * or damaged file, or one whose session is not `valid`, is no session: the thread's next turn starts a new one with the
 * history in its prompt.
 */
export class SavedSessions<T extends object> {
  private readonly read = new Map<string, T | undefined>()
  private readonly dir: string

  constructor(private readonly stateDir: string, private readonly writable: () => boolean, private readonly valid: (session: object) => session is T) {
    this.dir = join(stateDir, 'sessions')
  }

  get(threadId: string): T | undefined {
    if (!this.read.has(threadId)) this.read.set(threadId, this.load(this.file(threadId))?.session)
    return this.read.get(threadId)
  }

  set(threadId: string, session: T): void {
    this.read.set(threadId, session)
    this.save(threadId)
  }

  /** Writes a session that was changed in place. */
  save(threadId: string): void {
    const session = this.read.get(threadId)
    if (!session || !this.writable()) return
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    atomicWriteFileSync(this.file(threadId), JSON.stringify({ threadId, session }), { mode: 0o600 })
  }

  drop(threadId: string): void {
    this.read.set(threadId, undefined)
    if (this.writable()) rmSync(this.file(threadId), { force: true })
  }

  clear(): void {
    this.read.clear()
    if (this.writable()) rmSync(this.dir, { recursive: true, force: true })
  }

  /** The first thread whose session `matches`, its files read one by one: for a fork, which knows a turn and not its thread. */
  find(matches: (session: T, threadId: string) => boolean): [threadId: string, session: T] | undefined {
    let files: string[]
    try { files = readdirSync(this.dir) } catch { return undefined }
    for (const name of files) {
      if (!name.endsWith('.json')) continue
      const threadId = this.load(join(this.dir, name))?.threadId
      const session = threadId === undefined ? undefined : this.get(threadId)
      if (session && matches(session, threadId!)) return [threadId!, session]
    }
    return undefined
  }

  private file(threadId: string): string {
    return savedSessionFile(this.stateDir, threadId)
  }

  private load(path: string): { threadId: string; session: T } | undefined {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { threadId?: unknown; session?: unknown } | null
      if (typeof parsed?.threadId !== 'string' || typeof parsed.session !== 'object' || parsed.session === null || !this.valid(parsed.session)) return undefined
      return { threadId: parsed.threadId, session: parsed.session }
    } catch {
      return undefined
    }
  }
}
