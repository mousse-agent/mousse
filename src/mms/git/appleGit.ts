import { accessSync, constants, readlinkSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { execFileGit } from './gitSpawn'

/**
 * The real Git behind macOS's `/usr/bin/git`.
 *
 * `/usr/bin/git` is a launcher: it looks up which developer tools are selected (Xcode or the Command Line Tools) and
 * then becomes their `usr/bin/git`. The look-up costs about twice what a short Git command does, on every command.
 * Mousse asks once which Git that is and starts it itself, with the environment the launcher gives it.
 *
 * The launcher stays the answer whenever the real Git is not known to be the same one:
 *
 * - Another Git comes first on PATH (Homebrew's, MacPorts'): that one runs, by name, as before.
 * - No tools are installed, or the selected ones have no Git: the launcher runs and says so, as before. The check never
 *   starts the launcher then, so it never opens Apple's offer to install them.
 * - The launcher and the real Git do not both run and report the same `--exec-path` (where Git's helper programs are).
 * - The tools were switched, moved, updated or removed since the check. {@link AppleGit.current} looks for that before
 *   every command, with a few file reads, and a new check starts in the background.
 */

/** What the launcher sets for the Git it becomes, and so for the hooks and helpers Git starts. */
const LAUNCHER_VARIABLES = ['DEVELOPER_DIR', 'SDKROOT', 'CPATH', 'LIBRARY_PATH', 'MANPATH'] as const

/** Has the launcher's Git print where its helper programs are, then each of those variables, each ended by a NUL. */
const PRINT_LAUNCHED = ['-c', `alias.mousse-launched=!printf '%s\\0' ${['GIT_EXEC_PATH', ...LAUNCHER_VARIABLES].map((name) => `"$${name}"`).join(' ')}`, 'mousse-launched']

/** An answer is checked again after this long: what no file shows (the Xcode license accepted, a check that timed out). */
export const APPLE_GIT_RECHECK_MS = 10 * 60_000

const CHECK_TIMEOUT_MS = 15_000

/** Where macOS keeps the launcher and the selection; tests name folders of their own. */
export interface AppleGitPlaces {
  launcher: string
  xcodeSelect: string
  /** The links `xcode-select --switch` writes. */
  selected: readonly string[]
  /** Where macOS looks when nothing was selected. */
  standard: readonly string[]
}

const MACOS: AppleGitPlaces = {
  launcher: '/usr/bin/git',
  xcodeSelect: '/usr/bin/xcode-select',
  selected: ['/var/db/xcode_select_link', '/var/select/developer_dir'],
  standard: ['/Applications/Xcode.app/Contents/Developer', '/Library/Developer/CommandLineTools']
}

export interface AppleGitProgram {
  file: string
  /** What the launcher would have set; undefined when `file` is not the real Git behind it. */
  variables?: Readonly<Record<string, string>>
}

const BY_NAME: AppleGitProgram = { file: 'git' }

interface Answer {
  selection: string
  checkedAt: number
  /** The selected tools' Git and what it was when checked (undefined when it was not there). */
  file?: string
  stamp?: string
  /** Set when that Git may be started directly. */
  program?: AppleGitProgram
}

function attempt<T>(read: () => T): T | undefined {
  try { return read() } catch { return undefined }
}

/** Which file is at `path`: another one, or a changed one, has another stamp. */
function stampOf(path: string | undefined): string | undefined {
  const stat = path === undefined ? undefined : attempt(() => statSync(path))
  return stat?.isFile() ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}` : undefined
}

function isProgram(path: string): boolean {
  return attempt(() => { accessSync(path, constants.X_OK); return statSync(path).isFile() }) ?? false
}

/** Runs a program outside every repository; its output, or undefined when it fails. */
function output(file: string, args: readonly string[]): Promise<string | undefined> {
  return new Promise((settle) => {
    execFileGit(file, args, { cwd: '/', env: process.env, encoding: 'utf8', timeout: CHECK_TIMEOUT_MS }, (error, stdout) => settle(error ? undefined : stdout))
  })
}

export class AppleGit {
  private answer?: Answer
  private checking?: Promise<void>
  /** What {@link current} last returned: the environment is built for that program. */
  last?: AppleGitProgram

  constructor(private readonly places: AppleGitPlaces = MACOS, private readonly now: () => number = Date.now) {}

  /** The Git to start now. Never waits: until a check is done it is `git` by name, as before. */
  current(): AppleGitProgram {
    return this.last = this.decide()
  }

  /** Settles once the running check is done (immediately when none is). */
  settled(): Promise<void> {
    return this.checking ?? Promise.resolve()
  }

  private decide(): AppleGitProgram {
    const selection = this.selection()
    if (selection === undefined) return BY_NAME
    const answer = this.answer
    const holds = answer !== undefined && answer.selection === selection && stampOf(answer.file) === answer.stamp
    if (!holds || this.now() - answer.checkedAt >= APPLE_GIT_RECHECK_MS) this.check(selection)
    return holds && answer.program ? answer.program : BY_NAME
  }

  /** Names the selected developer tools, or undefined when `git` on PATH is not Apple's launcher. */
  private selection(): string | undefined {
    if (!this.findsLauncher()) return undefined
    const named = process.env.DEVELOPER_DIR
    if (named) return `env ${named}`
    const links = this.places.selected.map((link) => attempt(() => readlinkSync(link)) ?? '')
    if (links.some(Boolean)) return `selected ${links.join('\n')}`
    return `standard ${this.places.standard.filter((folder) => attempt(() => statSync(folder)) !== undefined).join('\n')}`
  }

  private findsLauncher(): boolean {
    for (const dir of (process.env.PATH ?? '').split(':')) {
      // An empty or relative entry is a folder below wherever Git runs: what it finds is not known here.
      if (!isAbsolute(dir)) return false
      const file = join(dir, 'git')
      if (isProgram(file)) return file === this.places.launcher || attempt(() => realpathSync(file)) === this.places.launcher
    }
    return false
  }

  private check(selection: string): void {
    // Known to be running before it starts anything, so that asking for Git meanwhile never starts a second one.
    this.checking ??= Promise.resolve()
      .then(() => this.find(selection))
      .catch((): Answer => ({ selection, checkedAt: this.now() }))
      .then((answer) => {
        this.answer = answer
        this.checking = undefined
      })
  }

  private async find(selection: string): Promise<Answer> {
    const { launcher, xcodeSelect } = this.places
    // Prints the folder without looking inside it, and never offers to install anything.
    const folder = (await output(xcodeSelect, ['--print-path']))?.trim()
    const file = folder && isAbsolute(folder) ? join(folder, 'usr', 'bin', 'git') : undefined
    const stamp = stampOf(file)
    if (!file || !stamp) return { selection, checkedAt: this.now(), file }
    const [launched, execPath] = await Promise.all([output(launcher, PRINT_LAUNCHED), output(file, ['--exec-path'])])
    const [launchedHelpers, ...values] = (launched ?? '').split('\0')
    const helpers = attempt(() => realpathSync((execPath ?? '').trim()))
    const same = helpers !== undefined && helpers === attempt(() => realpathSync(launchedHelpers ?? ''))
    const variables = Object.fromEntries(LAUNCHER_VARIABLES.flatMap((name, index) => values[index] ? [[name, values[index]]] : []))
    // `stamp` was read before both ran: a Git replaced since has another one, and is checked again before it is used.
    return { selection, checkedAt: this.now(), file, stamp, ...(same ? { program: { file, variables } } : {}) }
  }
}

/**
 * `env` with what Apple's launcher sets before it becomes Git. The launcher's answer depends on what is set already, and
 * `variables` is its answer for `own` (Mousse's environment): a variable the caller set differently is left alone.
 */
export function withAppleVariables(env: NodeJS.ProcessEnv, variables: Readonly<Record<string, string>>, own: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env }
  for (const [name, value] of Object.entries(variables)) if (out[name] === own[name]) out[name] = value
  return out
}
