import { accessSync, constants } from 'node:fs'
import { findNetHelper } from '../mms/netEngine/helper/process'
import { NET_HELPER_SWITCH } from '../mms/netEngine/ssh/launcherShims'

type Execve = (file: string, args: string[], env: NodeJS.ProcessEnv) => never

/** Where the app's own arguments start: after the app path in a development run (`electron <app> ...`). */
function firstArg(): number {
  return process.defaultApp || /[\\/]electron(\.\w+)?$/i.test(process.execPath) ? 2 : 1
}

/**
 * The arguments for the network helper when this process was started as `<app> [--no-sandbox] --net-helper <args>`,
 * else undefined. The AppImage's `AppRun` may put `--no-sandbox` first; anything else before the switch is not this.
 */
export function netHelperArgs(argv: readonly string[], first = 1): string[] | undefined {
  const at = argv.indexOf(NET_HELPER_SWITCH)
  if (at < first || !argv.slice(first, at).every((arg) => arg === '--no-sandbox')) return undefined
  return argv.slice(at + 1)
}

/**
 * Linux, `<AppImage> --net-helper <args>`: what `$MOUSSE_HOME/bin/mousse-helper` runs on an AppImage install, where
 * the helper binary sits in the AppImage's mount, which has a new path on every start (remote.ts `helperCommand`).
 * This process becomes this build's helper with the arguments after the switch. `execve` keeps the PID, stdin and
 * stdout for the SSH session, and the mount for as long as the helper runs. Call while main JS first runs, before
 * anything else. Answers true when the caller must not go on: the start failed, and the process is exiting with a
 * message.
 */
export function startNetHelperInstead(
  app: { exit(code: number): void },
  platform: NodeJS.Platform = process.platform,
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
  helper: () => string | undefined = findNetHelper,
  execve: Execve | null = (process as { execve?: Execve }).execve?.bind(process) ?? null,
  canExecute: (path: string) => void = (path) => accessSync(path, constants.X_OK),
  first = firstArg()
): boolean {
  if (platform !== 'linux') return false
  const args = netHelperArgs(argv, first)
  if (!args) return false
  let reason = 'this build has no network helper'
  const binary = helper()
  if (binary) {
    reason = 'this runtime cannot start a program in its place'
    if (execve) {
      try {
        // Node aborts the process when the execve call itself fails: check the program first.
        canExecute(binary)
        execve(binary, [binary, ...args], env)
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error)
      }
    }
  }
  process.stderr.write(`mousse-helper: the network helper could not start: ${reason}.\n`)
  app.exit(1)
  return true
}
