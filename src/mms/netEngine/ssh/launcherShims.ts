import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'

/**
 * The switch that makes the app's binary become its network helper (`src/main/netHelperEntry.ts`): what
 * `$MOUSSE_HOME/bin/mousse-helper` passes the AppImage file on a Linux AppImage install, where the helper binary has
 * no path that outlives one run.
 */
export const NET_HELPER_SWITCH = '--net-helper'

/** The `sh` launchers in `$MOUSSE_HOME/bin` on macOS and Linux. */
export const SH_LAUNCHERS = ['mousse-cli', 'mousse-helper'] as const

/** Writes `text` to `path` in one step, readable by this account only. */
export function writePrivate(path: string, text: string): void {
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, text, { mode: 0o600 })
  renameSync(temporary, path)
  try {
    chmodSync(path, 0o600)
  } catch {
    // Windows: the folder's rights hold.
  }
}

/** Writes a launcher that only this account can run, unless it already says `text`. */
export function writeLauncher(path: string, text: string): void {
  if (existsSync(path) && readFileSync(path, 'utf8') === text) return
  writePrivate(path, text)
  chmodSync(path, 0o700)
}

/** `text` as one `sh` word. */
export function shQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

/** An `sh` launcher: sets `MOUSSE_HOME` to exactly `home` and runs `command` with the session's arguments. */
export function shLauncherText(home: string, command: readonly string[]): string {
  return `#!/bin/sh\nMOUSSE_HOME=${shQuote(home)}; export MOUSSE_HOME\nexec ${command.map(shQuote).join(' ')} "$@"\n`
}

/**
 * The AppImage file this process runs from, on Linux. The AppImage runtime mounts the file at a new
 * `/tmp/.mount_*` (`$APPDIR`) on every start and removes it once that run exits, so a launcher must name the file
 * (`$APPIMAGE`), never a path in the mount. Undefined unless this program sits in `$APPDIR`: an `APPIMAGE` inherited
 * from another AppImage app (an editor) names that app's file.
 */
export function runningAppImage(
  env: NodeJS.ProcessEnv,
  execPath: string,
  platform: NodeJS.Platform,
  exists: (path: string) => boolean
): string | undefined {
  if (platform !== 'linux') return undefined
  const file = env.APPIMAGE
  const mount = env.APPDIR?.replace(/\/+$/, '')
  if (!file || !mount || !posix.isAbsolute(file) || !posix.isAbsolute(mount)) return undefined
  if (!execPath.startsWith(`${mount}/`)) return undefined
  return exists(file) ? file : undefined
}

/**
 * An AppImage update that puts the new release under a new name removes the old file: launchers naming it would fail
 * until the new service writes them again. They are pointed at the new file as soon as it is in place.
 */
export function retargetLaunchers(home: string, previous: string, next: string): void {
  if (previous === next) return
  for (const name of SH_LAUNCHERS) {
    const path = join(home, 'bin', name)
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      continue
    }
    const before = `\nexec ${shQuote(previous)} `
    if (!text.includes(before)) continue
    try {
      // A function, so a `$` in the path is not read as a replacement pattern.
      writeLauncher(path, text.replace(before, () => `\nexec ${shQuote(next)} `))
    } catch (error) {
      // The service writes it again when it starts.
      console.warn(`${path} not updated: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
