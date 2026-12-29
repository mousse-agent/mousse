import { execFile } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { basename } from 'node:path'
import { mousseGitEnv } from './gitEnv'
import { assertGitAllowed, type UserAction } from './gitPolicy'
import { repoProgramEnv, withoutRepoProgramsAsync } from './repoPrograms'
import { gitEnvFor, gitFile } from './gitExecutable'
import { runFollowed, type GitLine } from './gitProcess'
import { execFileGitAsync, withGitDiskAdmission } from './gitSpawn'

export interface ExecutableResult {
  stdout: string
  stderr: string
}

export type ExecutableRunner = (
  executable: string,
  args: readonly string[],
  options?: {
    cwd?: string
    /** Added to the process environment. */ env?: Record<string, string>
    /** Longer than the default minute, for a download. */ timeoutMs?: number
    /** Bytes it may print, where more than the default megabyte is expected. */ maxOutput?: number
    /**
     * Any of the next three makes it a followed command, for a download of any length: it has no total time limit, and
     * a stop ends everything it started.
     */
    /** Stops the command when it prints nothing for this long. */ silenceMs?: number
    /** Stops the command when this aborts. */ signal?: AbortSignal
    /** Gets every line the command prints, as it arrives. */ onLine?: (line: GitLine) => void
    /** The user's request, for a command that changes something (a pull request, a branch on GitHub, a clone). */
    userRequested?: UserAction
  }
) => Promise<ExecutableResult>

/** Runs a program; `git` runs no program the repository configures (`repoPrograms`). */
export const execRunner: ExecutableRunner = async (executable, args, options) => {
  const cwd = options?.cwd ?? process.cwd()
  if (/^gh(\.exe)?$/i.test(basename(executable))) assertGitAllowed({ executable: 'gh', cwd, args, userRequested: options?.userRequested })
  const timeout = options?.timeoutMs ?? 60_000
  const maxBuffer = options?.maxOutput ?? 1024 * 1024
  const env = { ...process.env, ...options?.env }
  if (options?.signal || options?.onLine || options?.silenceMs !== undefined) {
    const { silenceMs, signal, onLine } = options
    const follow = async (file: string, argv: readonly string[], childEnv: NodeJS.ProcessEnv): Promise<ExecutableResult> => {
      const run = await runFollowed(file, argv, { cwd, env: childEnv, silenceMs, signal, onLine, failsAtExit: true })
      if (run.ok) return { stdout: run.stdout, stderr: '' }
      const message = run.cancelled ? 'The command was cancelled.' : run.stalled ? 'The command stopped answering.' : `Command failed: ${basename(executable)}`
      throw Object.assign(new Error(message), { code: run.code, cancelled: run.cancelled, stalled: run.stalled, stdout: run.stdout, stderr: run.output })
    }
    if (executable !== 'git') return follow(executable, args, mousseGitEnv(env))
    return withGitDiskAdmission(cwd, async () => {
      const argv = await withoutRepoProgramsAsync(cwd, args, { userRequested: options.userRequested, signal })
      return follow(gitFile(), argv, gitEnvFor(repoProgramEnv(env)))
    }, signal)
  }
  if (executable === 'git') return withGitDiskAdmission(cwd, async () => {
    const argv = await withoutRepoProgramsAsync(cwd, args, { userRequested: options?.userRequested })
    return execFileGitAsync(gitFile(), argv, { cwd, env: gitEnvFor(repoProgramEnv(env)), windowsHide: true, timeout, maxBuffer })
  })
  return new Promise((resolvePromise, reject) => {
    execFile(
      executable,
      [...args],
      {
        cwd: options?.cwd,
        // `gh` runs Git itself (remotes, `pr checkout`), so its Git gets the same settings as Mousse's own.
        env: mousseGitEnv(env),
        windowsHide: true,
        encoding: 'utf8',
        timeout,
        maxBuffer
      },
      (error, stdout, stderr) => {
        if (error) {
          Object.assign(error, { stdout, stderr })
          reject(error)
          return
        }
        resolvePromise({ stdout, stderr })
      }
    )
  })
}

/**
 * Where gh is when it is not found by name: a packaged macOS app gets a minimal PATH, so Homebrew's gh is missed, and a
 * gh that winget just installed is not on the PATH Mousse started with.
 */
function ghInstallPaths(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === 'darwin' || platform === 'linux') return ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/home/linuxbrew/.linuxbrew/bin/gh']
  if (platform !== 'win32') return []
  const folders = [env.ProgramFiles ?? 'C:\\Program Files', env.LOCALAPPDATA ? `${env.LOCALAPPDATA}\\Programs` : null]
  return folders.flatMap((folder) => (folder ? [`${folder}\\GitHub CLI\\gh.exe`] : []))
}

/** Tries each supported installation only when the executable could not be started. */
export function createGitHubCli(platform = process.platform, env = process.env) {
  const paths = ghInstallPaths(platform, env)
  let installed: string | undefined
  return async <T>(operate: (executable: string) => Promise<T>): Promise<T> => {
    const candidates = new Set([installed ?? 'gh', 'gh', ...paths])
    let missing: unknown
    for (const candidate of candidates) {
      try {
        const result = await operate(candidate)
        installed = candidate
        return result
      } catch (error) {
        if (!isMissingExecutable(error)) {
          installed = candidate
          throw error
        }
        missing ??= error
      }
    }
    installed = undefined
    throw missing
  }
}

export const withGitHubCli = createGitHubCli()

export const gitHubRunner: ExecutableRunner = (executable, args, options) =>
  executable === 'gh' ? withGitHubCli((gh) => execRunner(gh, args, options)) : execRunner(executable, args, options)

export function processMessage(error: unknown): string {
  if (!error || typeof error !== 'object') return String(error)
  const value = error as { stderr?: unknown; message?: unknown }
  const stderr = typeof value.stderr === 'string' ? value.stderr.trim() : ''
  const message = typeof value.message === 'string' ? value.message.trim() : ''
  return stderr || message || 'Unknown command failure'
}

/**
 * Removes a temp folder, retrying briefly, and never throws. A scanner or a just-ended gh can hold the
 * file for a moment on Windows; a leftover temp folder must not turn a pull request that was created
 * into an error.
 */
export async function removeTempFolder(directory: string, remove: typeof rm = rm): Promise<void> {
  try {
    await remove(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch {
    // Left for the operating system's temp cleanup.
  }
}

/** The first line of a failed `gh` call that says something, without gh's leading cross mark. */
export function ghFailureText(error: unknown): string {
  const message = processMessage(error)
  const line = message.split(/\r?\n/).map((part) => part.replace(/^[X✗!]\s+/, '').trim()).find(Boolean)
  return line ?? message
}

export function isMissingExecutable(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === 'ENOENT')
}

export type GhFailureKind = 'none' | 'not-github' | 'unauthenticated' | 'rate-limited' | 'not-found' | 'error'

/** Classifies a failed `gh` call by its error text. */
export function classifyGhFailure(message: string): GhFailureKind {
  const text = message.toLowerCase()
  if (text.includes('no pull requests found')) return 'none'
  if (text.includes('point to a known github host') || text.includes('not a github repository')) return 'not-github'
  // A rate-limit message can suggest signing in; the limit is what the caller must wait out.
  if (text.includes('rate limit')) return 'rate-limited'
  if (text.includes('gh auth login') || text.includes('not logged in')) return 'unauthenticated'
  if (text.includes('could not resolve to a pullrequest') || text.includes('could not resolve to an issue') || text.includes('http 404')) return 'not-found'
  return 'error'
}
