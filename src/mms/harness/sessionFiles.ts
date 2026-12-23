import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { removeOwnedEntry } from '../data/removeOwnedEntry'

/**
 * The files an agent CLI keeps of a session in its own home, found by the session's id and removed when the thread it
 * ran for is deleted for good (issue #683, `DriverRuntime.forgetThread`). Only entries named by a session id go, each
 * through `removeOwnedEntry` inside that home, never a folder other sessions share (a Claude Code project folder, a day
 * of Codex sessions) and never a file of the CLI's own (its settings, its history, its databases).
 */

/** A session id as the CLIs name files by it: letters, digits, `-` and `_`, so it never names another folder. */
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

const gone = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

async function names(folder: string): Promise<string[]> {
  try {
    return await readdir(folder)
  } catch (error) {
    if (gone(error)) return []
    throw error
  }
}

async function present(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (gone(error)) return false
    throw error
  }
}

/** Removes `paths` inside `owner`, each by `removeOwnedEntry`; a link on the way is reported and left. */
async function removeInside(owner: string, paths: readonly string[], what: string): Promise<void> {
  for (const path of paths) {
    const removed = await removeOwnedEntry(owner, path)
    if (removed.result === 'refused') console.warn(`${what} of a deleted thread was left: a link is on its way`, { reason: removed.reason })
  }
}

/**
 * Claude Code's files of `sessionIds` in its home (`CLAUDE_CONFIG_DIR`, else `~/.claude`): the transcript in the
 * project folder of the session's working folder (`projects/<folder>/<id>.jsonl`), the folder of its subagents and tool
 * results beside it (`projects/<folder>/<id>/`), and the folders named by the session (`session-env/<id>`,
 * `file-history/<id>`). The project folder itself stays: other sessions of that folder share it.
 */
export async function removeClaudeSessions(home: string, sessionIds: readonly string[]): Promise<void> {
  const ids = [...new Set(sessionIds)].filter((id) => SESSION_ID.test(id))
  if (!ids.length) return
  const projects = await names(join(home, 'projects'))
  const paths: string[] = []
  for (const id of ids) {
    // A session's transcript is in one project folder: the one of the folder it ran in.
    for (const project of projects) {
      const folder = join(home, 'projects', project)
      if (!(await present(join(folder, `${id}.jsonl`)))) continue
      // The transcript last: a next try finds the folder by it.
      paths.push(join(folder, id), join(folder, `${id}.jsonl`))
      break
    }
    paths.push(join(home, 'session-env', id), join(home, 'file-history', id))
  }
  await removeInside(home, paths, 'A Claude Code session')
}

/**
 * Codex's session files of `threadIds` in its home (`CODEX_HOME`, else `~/.codex`): `sessions/<year>/<month>/<day>/
 * rollout-<time>-<id>.jsonl`, and the same name in `archived_sessions/`. What the CLI keeps about them in its own
 * databases stays: only Codex removes that (`thread/delete`), which `CodexProviderService.forgetThread` asks first.
 */
export async function removeCodexRollouts(home: string, threadIds: readonly string[]): Promise<void> {
  const ids = new Set([...threadIds].filter((id) => SESSION_ID.test(id)))
  if (!ids.size) return
  const named = (name: string): boolean => name.startsWith('rollout-') && [...ids].some((id) => name.endsWith(`-${id}.jsonl`))
  const paths: string[] = []
  const sessions = join(home, 'sessions')
  for (const year of await names(sessions))
    for (const month of await names(join(sessions, year)))
      for (const day of await names(join(sessions, year, month)))
        for (const name of await names(join(sessions, year, month, day))) if (named(name)) paths.push(join(sessions, year, month, day, name))
  for (const name of await names(join(home, 'archived_sessions'))) if (named(name)) paths.push(join(home, 'archived_sessions', name))
  await removeInside(home, paths, 'A Codex session')
}
