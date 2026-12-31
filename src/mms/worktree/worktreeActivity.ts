import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { readOnlyGitAsync } from '../git/readOnlyGit'
import { LISTING_MAX_BUFFER } from '../git/runGitProcess'
import { lstatAll } from '../lifecycle/verifiedDelete'
import { MOUSSE_CONTROL_FILE_PATHS } from './controlFiles'
import { worktreeRegistrationOf } from './worktreeLayout'

/**
 * When a worktree was last really used, from its content. The times of Git's own files say nothing about that: `git gc`,
 * which Git and Mousse run by themselves, writes every worktree's HEAD log anew, and any `git status`, an editor's for
 * one, refreshes the index.
 *
 * A look answers with a time and with a name for the content, because some uses leave no time behind: a deleted file,
 * `git add`, a file moved in with its old time, a commit where Git keeps no HEAD log. They change `content` alone, so a
 * caller compares it with the last look's. The time can also go back (an edit put back, old log entries dropped by Git):
 * a caller keeps the newest it was told.
 *
 * Not seen by either: ignored files, and edits inside a submodule or another repository in the worktree, where Mousse
 * runs no Git. A worktree with a repository inside it is never removed (`worktreeSave.ts`).
 */

/** What a look at a worktree's content found. Reads only, and nothing it does counts as use. */
export interface WorktreeLook {
  /** When its content last changed, as far as the content itself says (ms), or 0 when nothing says. */
  changedAt: number
  /** Names the content seen: equal while HEAD, the branch, the staged state and the changed files are the same. */
  content: string
}

/** How far the branch is from its upstream is not asked: a fetch changes it, and counting it walks the history. */
const STATUS_ARGS = ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--ignore-submodules=dirty', '--no-renames', '--no-ahead-behind']
/** The headers that say what is checked out. The others (the upstream, how far apart, the stash) change from elsewhere. */
const CHECKED_OUT = /^# branch\.(?:oid|head) /
/** A changed (`1`), conflicted (`u`) or untracked (`?`) record: its fields, then the path, which may hold anything. */
const CHANGED = /^(?:1 (?:\S+ ){7}|u (?:\S+ ){9}|\? )([^]+)$/
/** What Mousse itself leaves in a worktree: its control files, and a folder being trimmed (`dependencyTrim.ts`), renamed aside. */
const CONTROL_FILES = new Set(MOUSSE_CONTROL_FILE_PATHS)
const TRIMMED_ASIDE = /\.mousse-trim-[0-9a-f]{12}\//

/** Changed files looked at before other work gets its turn. */
const RECORDS_AT_ONCE = 1_000

/** `<old> <new> <name> <mail> <seconds> <zone>`, then a tab and the message when there is one. */
const LOG_ENTRY = /^[0-9a-f]{40,64} [0-9a-f]{40,64} [^\t]*> (\d+) [+-]\d{4}(?:\t|$)/
/** How much of the HEAD log's end is read: some hundred entries. */
const LOG_END_BYTES = 64 * 1024

/**
 * How far ahead of now a time still counts, as now: a clock put right since, another computer's clock on a network drive,
 * a change made since the caller's `now`. One further ahead says nothing: counted, it would keep the worktree until then.
 */
const AHEAD_MS = 24 * 60 * 60_000

/** Throws when Git cannot answer or a changed file cannot be looked at: that says nothing about use, least of all "unused". */
export async function lookAtWorktree(path: string, now: number = Date.now()): Promise<WorktreeLook> {
  // Also keeps Git from answering for a repository above a folder that is no worktree any more.
  const registration = await worktreeRegistrationOf(path)
  if ('problem' in registration) throw new Error(registration.problem)
  const [status, times] = await Promise.all([
    readOnlyGitAsync(path, STATUS_ARGS, LISTING_MAX_BUFFER),
    headLogTimes(join(registration.adminDir, 'logs', 'HEAD'))
  ])
  let changedAt = 0
  const changed = (time: number): void => { if (time <= now + AHEAD_MS) changedAt = Math.max(changedAt, Math.floor(Math.min(time, now))) }
  times.forEach(changed)

  const content = createHash('sha256')
  const records = status.split('\0')
  for (let start = 0; start < records.length; start += RECORDS_AT_ONCE) {
    const files: Array<{ record: string; name: string }> = []
    for (const record of records.slice(start, start + RECORDS_AT_ONCE)) {
      if (CHECKED_OUT.test(record)) content.update(`${record}\0`)
      if (!record || record.startsWith('# ')) continue
      const name = CHANGED.exec(record)?.[1]
      if (name === undefined) throw new Error(`Unexpected git status record: ${record.slice(0, 80)}`)
      if (!CONTROL_FILES.has(name) && !TRIMMED_ASIDE.test(name)) files.push({ record, name })
    }
    const stats = await lstatAll(files.map(({ name }) => join(path, name)))
    for (const [index, { record, name }] of files.entries()) {
      const stat = stats[index]!
      if ('error' in stat) {
        const { code } = stat.error as NodeJS.ErrnoException
        // Gone, unless its name is not UTF-8: then it is there under a name that cannot be written here.
        if (code !== 'ENOENT' && code !== 'ENOTDIR' || name.includes('\uFFFD')) throw new Error(`A changed file could not be checked: ${name}`)
        content.update(`${record}\0gone\0`)
        continue
      }
      changed(stat.mtimeMs)
      content.update(`${record}\0${stat.size} ${stat.mtimeMs}\0`)
    }
  }
  return { changedAt, content: content.digest('hex') }
}

/**
 * The times written in the last entries of a worktree's HEAD log; none without a log, or with an empty one. More than the
 * last entry, because Git writes `GIT_COMMITTER_DATE` there when it is set: one entry can say any time.
 */
async function headLogTimes(log: string): Promise<number[]> {
  const file = await open(log, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!file) return []
  try {
    const { size } = await file.stat()
    const end = Buffer.alloc(Math.min(size, LOG_END_BYTES))
    const { bytesRead } = await file.read(end, 0, end.length, size - end.length)
    return end.toString('utf8', 0, bytesRead).split('\n').flatMap((line) => {
      const seconds = LOG_ENTRY.exec(line)?.[1]
      return seconds ? [Number(seconds) * 1000] : []
    })
  } finally {
    await file.close()
  }
}
