import { isAbsolute, posix, relative, resolve, sep, win32 } from 'node:path'

/** Default Pi bash timeout when the model omits one (Pi itself has no default). */
export const DEFAULT_BASH_TIMEOUT_SECONDS = 120

/** Cap model-requested bash timeouts so a single tool call cannot run indefinitely. */
export const MAX_BASH_TIMEOUT_SECONDS = 300

/**
 * Convert Git Bash / MSYS absolute paths (/c/Users/...) and WSL (/mnt/c/...) paths
 * into native Windows paths. Non-Windows platforms leave input unchanged except for
 * trivial trimming.
 */
export function normalizeOsPath(input: string): string {
  const trimmed = input.trim()
  if (!trimmed) return trimmed

  if (process.platform === 'win32') {
    const gitBash = trimmed.match(/^\/([a-zA-Z])\/(.*)$/)
    if (gitBash) {
      const drive = gitBash[1]!.toUpperCase()
      const rest = (gitBash[2] ?? '').replace(/\//g, '\\')
      return `${drive}:\\${rest}`
    }

    const wsl = trimmed.match(/^\/mnt\/([a-zA-Z])\/(.*)$/)
    if (wsl) {
      const drive = wsl[1]!.toUpperCase()
      const rest = (wsl[2] ?? '').replace(/\//g, '\\')
      return `${drive}:\\${rest}`
    }
  }

  return trimmed
}

export function resolveToolPath(filePath: string, cwd: string): string {
  const normalized = normalizeOsPath(filePath)
  const normalizedCwd = normalizeOsPath(cwd)
  return isAbsolute(normalized) ? resolve(normalized) : resolve(normalizedCwd, normalized)
}

export function isPathInsideCwd(filePath: string, cwd: string): boolean {
  const resolvedCwd = resolve(normalizeOsPath(cwd))
  const resolvedPath = resolveToolPath(filePath, resolvedCwd)
  const rel = relative(resolvedCwd, resolvedPath)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** Why a search from a filesystem or drive root is refused; tool results show it to the model. */
export const FILESYSTEM_WIDE_SEARCH_REFUSAL =
  'Blocked filesystem-wide search: searches from a filesystem or drive root (`/`, `C:\\`) are refused because they take hours.'

/** Commands that walk a directory tree, lowercased and without `.exe`. */
const TREE_SEARCH_COMMANDS = new Set(['find', 'grep', 'egrep', 'fgrep', 'rg', 'dir', 'get-childitem', 'gci'])

/**
 * Splits a command line into the words of each simple command. Quotes group words and are removed;
 * `;`, `|`, `&`, `(`, `)`, backticks and newlines outside quotes end a command. Backslashes stay as
 * they are, so Windows paths like `C:\` survive.
 */
function commandWords(command: string): string[][] {
  const commands: string[][] = []
  let words: string[] = []
  let word = ''
  let inWord = false
  let quote: '"' | "'" | null = null
  const endWord = () => {
    if (inWord) words.push(word)
    word = ''
    inWord = false
  }
  const endCommand = () => {
    endWord()
    if (words.length > 0) commands.push(words)
    words = []
  }
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = null
      else word += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      inWord = true
    } else if (/\s/.test(ch)) {
      if (ch === '\n' || ch === '\r') endCommand()
      else endWord()
    } else if (';|&()`'.includes(ch)) {
      endCommand()
    } else {
      word += ch
      inWord = true
    }
  }
  endCommand()
  return commands
}

/**
 * A filesystem root or drive root: `/`, `/*`, `C:`, `C:\*.log`, `C:\`, `C:/`, `\`, and the Git Bash and WSL drive
 * roots `/c`, `/c/`, `/mnt/c/`. A folder under a root (`/home/me/project`, `/proc`, `C:\src`) is not.
 */
function isRootPath(word: string): boolean {
  // A wildcard in the last part searches its folder: `/*` and `C:\*.log` search the root.
  const path = word.replace(/([\\/])[^\\/]*[*?][^\\/]*$/, '$1')
  if (/^[a-zA-Z]:$/.test(path)) return true
  if (/^[a-zA-Z]:[\\/]/.test(path)) return /^[a-zA-Z]:\\$/.test(win32.normalize(path))
  if (/^[\\]+$/.test(path)) return true
  if (!path.startsWith('/')) return false
  const normalized = posix.normalize(path).replace(/\/+$/, '')
  return normalized === '' || /^\/(?:mnt\/)?[a-zA-Z]$/.test(normalized)
}

/**
 * Detect shell commands that search or traverse from a filesystem root or drive root.
 * These commonly hang for hours, notably on Windows (`grep -rl foo /`, `find /`, `dir C:\ /s`).
 * A search under a folder, even an absolute one, is not filesystem-wide.
 */
export function isFilesystemWideBashCommand(command: string): boolean {
  for (const words of commandWords(command)) {
    const at = words.findIndex((word) => TREE_SEARCH_COMMANDS.has(commandName(word)))
    if (at < 0) continue
    const name = commandName(words[at]!)
    const args = words.slice(at + 1)
    if (name === 'dir' || name === 'get-childitem' || name === 'gci') {
      // `dir` and `Get-ChildItem` only walk the tree when asked to recurse; cmd's `dir` takes `/s`-style flags.
      const recurses = args.some((arg) => /^\/s$/i.test(arg) || isRecurseFlag(arg))
      const paths = name === 'dir' ? args.filter((arg) => !/^\/[a-zA-Z](?::.*)?$/.test(arg)) : args
      if (recurses && paths.some((arg) => !arg.startsWith('-') && isRootPath(arg))) return true
      continue
    }
    if (args.some((arg) => !arg.startsWith('-') && isRootPath(arg))) return true
  }
  return false
}

function commandName(word: string): string {
  const base = word.split(/[\\/]/).pop() ?? word
  return base.toLowerCase().replace(/\.exe$/, '')
}

/** PowerShell accepts any prefix of `-Recurse`, down to `-r`. */
function isRecurseFlag(arg: string): boolean {
  const lower = arg.toLowerCase()
  return lower.length >= 2 && '-recurse'.startsWith(lower)
}

export function clampBashTimeoutSeconds(timeout: unknown): number {
  if (typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0) {
    return Math.min(Math.floor(timeout), MAX_BASH_TIMEOUT_SECONDS)
  }
  return DEFAULT_BASH_TIMEOUT_SECONDS
}

const PATH_ARG_KEYS = ['path', 'file_path', 'filePath', 'directory', 'dir'] as const

/**
 * Normalize path-like tool arguments and optionally reject writes/edits outside cwd.
 */
export function sanitizeToolArgs(
  toolName: string,
  args: Record<string, unknown>,
  cwd: string
): { args: Record<string, unknown>; error?: string } {
  const next: Record<string, unknown> = { ...args }

  for (const key of PATH_ARG_KEYS) {
    if (typeof next[key] === 'string' && next[key]) {
      const original = String(next[key])
      const resolved = resolveToolPath(original, cwd)
      // Prefer cwd-relative paths when the target is inside the project.
      next[key] = isPathInsideCwd(resolved, cwd)
        ? relative(resolve(normalizeOsPath(cwd)), resolved) || '.'
        : resolved
    }
  }

  if (toolName === 'write' || toolName === 'edit') {
    const pathValue = typeof next.path === 'string' ? next.path : typeof next.file_path === 'string' ? next.file_path : ''
    if (pathValue && !isPathInsideCwd(pathValue, cwd)) {
      return {
        args: next,
        error: `Refusing ${toolName} outside the project/worktree cwd: ${pathValue}`
      }
    }
  }

  if (toolName === 'bash') {
    const command = typeof next.command === 'string' ? next.command : ''
    if (isFilesystemWideBashCommand(command)) {
      return {
        args: next,
        error: FILESYSTEM_WIDE_SEARCH_REFUSAL
      }
    }
    next.timeout = clampBashTimeoutSeconds(next.timeout)
  }

  return { args: next }
}
