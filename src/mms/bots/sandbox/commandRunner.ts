import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BotRunnerLifetime, BotSandboxPolicy } from '../../../shared/bots/personal/sandbox'
import { mousseHeldSpawn, type MousseRunnerFolders } from './mousseRunner'

/**
 * Mousse's command runner: the one place a bot's background command (`watch_start`) is started from
 * (docs/plans/bot-command-runner.md). It
 * - checks, at the moment it starts a command, that the sandbox setting the turn read is still the bot's (`current`), so
 *   an owner's change fences every start that read the old one;
 * - starts the command so that Mousse owns its whole lifetime (`runnerSpawn`): on Windows inside a Job object assigned
 *   before the command's first instruction (`native/bot-runner`), on Linux in the sandbox's PID namespace, elsewhere in a
 *   process group of its own;
 * - keeps a command that provably never started because the sandbox can't start (`hold`), for the owner's Allow once or
 *   Keep allowing on the card; an owner's change drops it (`fence`);
 * - knows which running commands started under which setting (`started`), so a change stops the ones it must.
 *
 * `MOUSSE_BOT_RUNNER=legacy` turns the route off (`botRunnerRoute`): commands start as before, and the saved settings
 * keep their meaning.
 */

/** Whether background commands start through the runner (the default) or as before it (`MOUSSE_BOT_RUNNER=legacy`). */
export function botRunnerRoute(env: NodeJS.ProcessEnv = process.env): 'runner' | 'legacy' {
  const value = env.MOUSSE_BOT_RUNNER?.trim().toLowerCase()
  return value === 'legacy' || value === 'off' || value === '0' ? 'legacy' : 'runner'
}

/** Where this code sits in a checkout of Mousse: its source, or a bundle of it. */
const CHECKOUT_LAYOUTS = [
  ['src', 'mms', 'bots', 'sandbox'],
  ['out', 'main'],
  ['out', 'main', 'chunks'],
  ['out', 'cli'],
  ['out', 'cli', 'chunks']
]

function checkoutRoot(moduleFolder: string): string | undefined {
  if (/[\\/]app\.asar(?:[\\/]|$)/iu.test(moduleFolder)) return undefined
  const parts = moduleFolder.split(/[\\/]+/u).filter(Boolean)
  for (const tail of CHECKOUT_LAYOUTS) {
    const at = parts.length - tail.length
    if (at < 1 || !tail.every((part, index) => parts[at + index]!.toLowerCase() === part)) continue
    const root = resolve(moduleFolder, ...tail.map(() => '..'))
    try {
      if ((JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: unknown }).name === 'mousse') return root
    } catch {
      // Not a checkout.
    }
  }
  return undefined
}

/**
 * The Windows helper (`mousse-bot-run.exe`). A packaged app takes only its own `resources\bot-runner`; a checkout only
 * `native\bot-runner\target\release` under its own root, found from this code's folder. No other folder is looked in, so a
 * copy planted elsewhere is never run. Undefined when there is none (then a command runs without its Job object).
 */
export function findBotRunnerHelper(
  moduleFolder: string = dirname(fileURLToPath(import.meta.url)),
  resources: string | undefined = (process as { resourcesPath?: string }).resourcesPath,
  executable: string = process.execPath
): string | undefined {
  const packaged: string[] = []
  if (resources) packaged.push(join(resources, 'bot-runner', 'mousse-bot-run.exe'))
  if (/^mousse(?:-cli)?\.exe$/iu.test(basename(executable))) packaged.push(join(dirname(executable), 'resources', 'bot-runner', 'mousse-bot-run.exe'))
  const found = packaged.find((path) => existsSync(path))
  if (found) return found
  const root = checkoutRoot(moduleFolder)
  if (!root) return undefined
  const built = join(root, 'native', 'bot-runner', 'target', 'release', 'mousse-bot-run.exe')
  return existsSync(built) ? built : undefined
}

/** The exit code the Windows helper gives a command it could not start in its Job object: the command never ran. */
export const RUNNER_NOT_STARTED = 125

/**
 * How Mousse owns a command's lifetime here, for a policy of `kind`:
 * - `job_object` (Windows, with the helper): the command and everything it starts, detached or not, end when it ends or
 *   is stopped; only a program a service outside the job starts for it gets away;
 * - `pid_namespace` (Linux, held): the sandbox's own process namespace, which ends with its first process;
 * - `process_group` (macOS, and Linux without the sandbox): a stop ends the command's process group; a program that leaves
 *   the group (`setsid`, `nohup … &` into a new session) keeps running;
 * - `process_tree` (Windows without the helper): a stop ends the command's tree as it stands; a program it detached keeps
 *   running.
 */
export function runnerLifetime(platform: NodeJS.Platform, kind: BotSandboxPolicy['kind'], helper: string | undefined): BotRunnerLifetime {
  if (platform === 'win32') return helper ? 'job_object' : 'process_tree'
  if (platform === 'linux' && kind === 'held') return 'pid_namespace'
  return 'process_group'
}

/** cmd.exe, by its full path: never one found in the command's own folder. */
function commandShell(env: NodeJS.ProcessEnv): string {
  const comspec = process.env.ComSpec ?? env.ComSpec
  if (comspec && /^[a-z]:\\/iu.test(comspec)) return comspec
  return join(process.env.SystemRoot ?? env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe')
}

/**
 * The program and arguments that start `command` under `policy` here, and how its lifetime is owned. Held: in Mousse's
 * sandbox (`mousseHeldSpawn`). Open on Windows with the helper: the helper, given exactly the command line Node gives a
 * shell (`cmd.exe /d /s /c "<command>"`). Otherwise no program: a shell, as before.
 */
export function runnerSpawn(input: {
  policy: Extract<BotSandboxPolicy, { kind: 'open' | 'held' }>
  command: string
  folders: MousseRunnerFolders
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  helper: string | undefined
}): { program?: { file: string; args: string[] }; lifetime: BotRunnerLifetime } {
  const lifetime = runnerLifetime(input.platform, input.policy.kind, input.helper)
  if (input.policy.kind === 'held') {
    const held = mousseHeldSpawn(input.policy, input.command, input.folders, input.platform, input.env)
    return { program: { file: held.program, args: held.args }, lifetime }
  }
  if (input.platform === 'win32' && input.helper) {
    const shell = commandShell(input.env)
    const quoted = /\s/u.test(shell) ? `"${shell}"` : shell
    return { program: { file: input.helper, args: [`${quoted} /d /s /c "${input.command}"`] }, lifetime }
  }
  return { lifetime }
}

/** A command the runner keeps because the sandbox can't start: it never started. */
export interface HeldLaunch<T> {
  id: string
  botId: string
  /** The setting's revision it was read under; any change drops it. */
  revision: number
  command: string
  at: number
  /** What starting it needs (the caller's). */
  start: T
}

/** How long a held command waits for its owner. */
export const HELD_LAUNCH_MS = 24 * 60 * 60_000

export class BotCommandRunnerError extends Error {
  constructor(readonly code: 'launch_gone' | 'stale', message: string) {
    super(message)
    this.name = 'BotCommandRunnerError'
  }
}

export class BotCommandRunner<T> {
  private readonly held = new Map<string, HeldLaunch<T>>()
  /** Commands running now: the bot and the setting's revision each started under. */
  private readonly running = new Map<string, { botId: string; revision: number }>()

  constructor(private readonly deps: { revision(botId: string): number; now?: () => number }) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /** Whether a start that read the setting at `revision` may go ahead: the bot's setting hasn't changed since. */
  current(botId: string, revision: number): boolean {
    return this.deps.revision(botId) === revision
  }

  /** Keeps a command that never started, for the owner's card, under the caller's `id` (its wake's). */
  hold(launch: Omit<HeldLaunch<T>, 'at'>): HeldLaunch<T> {
    this.prune()
    const kept: HeldLaunch<T> = { ...launch, at: this.now() }
    this.held.set(kept.id, kept)
    return kept
  }

  /** Whether `id` is kept now. */
  holds(id: string): boolean {
    this.prune()
    return this.held.has(id)
  }

  /** Drops one kept command (its wake ended without it); false when it was not kept. */
  drop(id: string): boolean {
    return this.held.delete(id)
  }

  /** The ids of the bot's commands waiting for its owner. */
  launches(botId: string): string[] {
    this.prune()
    return [...this.held.values()].filter((launch) => launch.botId === botId).map((launch) => launch.id)
  }

  /** The bots with commands waiting for their owner. */
  bots(): string[] {
    this.prune()
    return [...new Set([...this.held.values()].map((launch) => launch.botId))]
  }

  /**
   * The owner's answer takes a held command, once: it must be the bot's, still held, and read under the setting the
   * owner saw (`revision`), which must still be the bot's. A stale one is dropped.
   */
  take(botId: string, id: string, revision: number): HeldLaunch<T> {
    this.prune()
    const launch = this.held.get(id)
    if (!launch || launch.botId !== botId) throw new BotCommandRunnerError('launch_gone', 'This command is no longer waiting: it ran, the setting changed, or Mousse restarted.')
    if (launch.revision !== revision || !this.current(botId, revision)) {
      this.held.delete(id)
      throw new BotCommandRunnerError('stale', 'The sandbox setting changed since this card was posted, so the command was dropped.')
    }
    this.held.delete(id)
    return launch
  }

  /** A command started under `revision`. */
  started(id: string, botId: string, revision: number): void {
    this.running.set(id, { botId, revision })
  }

  /** A command ended: the bot and revision it started under, when it started through the runner. */
  ended(id: string): { botId: string; revision: number } | undefined {
    const run = this.running.get(id)
    this.running.delete(id)
    return run
  }

  /**
   * The bot's setting is now `revision`: every held command read under another is dropped (the ids), and the running
   * ones that started under another are named (`stale`), for the caller to stop where the change asks it.
   */
  fence(botId: string, revision: number): { dropped: string[]; stale: string[] } {
    const dropped: string[] = []
    for (const launch of [...this.held.values()]) {
      if (launch.botId !== botId || launch.revision === revision) continue
      this.held.delete(launch.id)
      dropped.push(launch.id)
    }
    const stale = [...this.running].filter(([, run]) => run.botId === botId && run.revision !== revision).map(([id]) => id)
    return { dropped, stale }
  }

  /** The bot is gone, paused or can no longer run commands: its kept commands are dropped (their ids). */
  forget(botId: string): string[] {
    const dropped: string[] = []
    for (const launch of [...this.held.values()]) {
      if (launch.botId !== botId) continue
      this.held.delete(launch.id)
      dropped.push(launch.id)
    }
    return dropped
  }

  private prune(): void {
    const now = this.now()
    for (const launch of [...this.held.values()]) if (now - launch.at > HELD_LAUNCH_MS) this.held.delete(launch.id)
  }
}
