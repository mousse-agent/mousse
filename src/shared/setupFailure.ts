/**
 * What a person reads when a thread's worktree could not be set up (`Thread.setupFailure`): one plain line for the chat
 * and the sidebar row, and what Git or the system said, for the tooltip.
 */
import type { Thread } from './types'

const DETAIL_MAX = 600

/** The lines of Git's or the system's message that say what went wrong, without Mousse's own command prefix. */
export function setupFailureDetail(message: string): string {
  const lines = message.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  // Git's own words (`fatal: …`, `error: …`) say it best; otherwise the message as it is.
  const said = lines.filter((line) => /^(fatal|error):/i.test(line))
  const detail = (said.length ? said : lines).join('\n')
  return detail.length > DETAIL_MAX ? `${detail.slice(0, DETAIL_MAX - 1)}…` : detail
}

/**
 * Git (2.35.2 and later) refuses a repository whose folder another account owns (`safe.directory`), so every Git
 * command in it fails, and so does every worktree. On Windows this follows a profile migration, a copy from another
 * account, or a folder an elevated process made. Git 2.35.2 said "unsafe repository ('<path>' is owned by someone
 * else)"; later versions say "detected dubious ownership in repository at '<path>'".
 */
const DUBIOUS_OWNERSHIP = /detected dubious ownership in repository|unsafe repository \('/i
// Git puts the folder between quotes as it is, so a folder may itself hold an apostrophe: the path runs to the last
// quote of its line.
const DUBIOUS_OWNERSHIP_AT = [
  /detected dubious ownership in repository at '(.+)'[ \t]*$/im,
  /unsafe repository \('(.+)' is owned by someone else\)/i
]
export const DUBIOUS_OWNERSHIP_REASON = "Couldn't create the worktree: Git doesn't trust the project's folder."

/** What fixes a setup failure: the command the person runs once, and the shell it is written for. */
export interface SetupFailureFix {
  /** The folder Git refused. */
  path: string
  /** The command to run once, quoted for `shell`. */
  command: string
  /** PowerShell for a Windows folder, a POSIX shell (Terminal) otherwise. */
  shell: 'PowerShell' | 'Terminal'
}

/** A Windows folder (`C:/…`, `C:\…`, `\\server\…`, `//server/…`): the computer that refused it runs Windows. */
const windowsPath = (path: string): boolean => /^[A-Za-z]:[\\/]|^[\\/]{2}[^\\/]/.test(path)

/**
 * The folder as one literal argument: single quotes keep `$`, `%`, backticks, `!` and spaces as they are. PowerShell
 * doubles a quote inside; a POSIX shell closes, escapes and reopens it. A plain path stays unquoted.
 */
function quoteFor(shell: SetupFailureFix['shell'], path: string): string {
  if (/^[\w/:.\\-]+$/.test(path)) return path
  return shell === 'PowerShell' ? `'${path.replace(/'/g, "''")}'` : `'${path.replace(/'/g, `'\\''`)}'`
}

/**
 * The fix for a folder Git refuses because another account owns it: the command Git itself suggests, which trusts that
 * one folder for the person's account, quoted for the shell of the computer that refused it. It changes their global
 * Git config, so Mousse runs it only when the person presses Trust this folder (`trustSetupFolder`); otherwise it is
 * shown, to copy.
 */
export function setupFailureFix(detail: string | undefined): SetupFailureFix | undefined {
  const path = detail ? DUBIOUS_OWNERSHIP_AT.map((pattern) => pattern.exec(detail)?.[1]).find(Boolean) : undefined
  if (!path) return undefined
  const shell = windowsPath(path) ? 'PowerShell' : 'Terminal'
  return { path, shell, command: `git config --global --add safe.directory ${quoteFor(shell, path)}` }
}

/** One plain line saying why the worktree could not be set up. */
export function setupFailureReason(message: string): string {
  // The project's own folder is gone (`ProjectFolderMissingError`): its message already says what to do.
  if (/^This project's folder can't be found: /.test(message)) return message
  // The folder's disk does not answer (`FolderNotAnsweringError`): the same.
  if (/^The folder .+ isn't answering\. /.test(message)) return message
  if (/filename too long|file ?name too long|path too long|too big|ENAMETOOLONG|name too long/i.test(message))
    return "Couldn't create the worktree: Git says the folder path is too long."
  if (DUBIOUS_OWNERSHIP.test(message)) return DUBIOUS_OWNERSHIP_REASON
  if (/ENOSPC|no space left/i.test(message)) return "Couldn't create the worktree: the disk is full."
  if (/EACCES|EPERM|permission denied|access is denied/i.test(message)) return "Couldn't create the worktree: Mousse isn't allowed to write its folder."
  if (/not a git repository/i.test(message)) return "Couldn't create the worktree: the project's Git repository wasn't found."
  // A branch named like the thread's prefix (`mousse`) blocks every `mousse/…` branch.
  const blocking = /cannot lock ref '[^']+': '(?:refs\/heads\/)?([^']+)' exists/i.exec(message)
  if (blocking) return `Couldn't create this thread's branch: the branch "${blocking[1]}" is in the way.`
  if (/already exists/i.test(message)) return "Couldn't create the worktree: its folder or branch already exists."
  if (/invalid reference|not a valid object name|unknown revision/i.test(message)) return "Couldn't create the worktree: the commit it starts from wasn't found."
  return "Couldn't set up this thread's worktree."
}

/**
 * Why a thread's last message did not start, as its row and links say it. Undefined once a later message did, also when
 * the failed one is still kept for Retry: the thread's own notice says that.
 */
export function lastMessageFailure(thread: Pick<Thread, 'setupFailure'>): string | undefined {
  return thread.setupFailure?.passed ? undefined : thread.setupFailure?.reason
}
