import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { runningAppImage, shLauncherText, writeLauncher } from '../mms/netEngine/ssh/launcherShims'
import { HEADLESS_DISPLAY_SWITCHES } from '../shared/headlessSwitches'
import { resolveCliPathForInstall } from './cliLaunch'
import { installMmsStartup } from './serviceLocator'

/**
 * Writes the startup entry that runs `mousse-cli service run` at login for `homeDir` (`MOUSSE_HOME`). The one way it
 * is written: `mousse-cli service install`, and the networking's "Start at login" in a window, which the daemon runs.
 * `scriptPath` is the CLI script this process runs, when it is not a packaged app.
 */
export async function installServiceEntry(opts: {
  homeDir: string
  headless?: boolean
  scriptPath?: string
}): Promise<{ reloadStarted?: true }> {
  return installMmsStartup({
    cliPath: appImageLauncher(opts.homeDir) ?? resolveCliPathForInstall(opts.scriptPath ?? process.argv[1]),
    homeDir: opts.homeDir,
    // The service shows no windows, so Chromium's sandbox protects nothing it uses; an unpacked
    // headless build has no setuid helper and would not start without the opt-out.
    ...(opts.headless
      ? {
          environment: { ELECTRON_DISABLE_SANDBOX: '1' },
          // No display either: the daemon would stop at "Missing X server or $DISPLAY".
          execArguments: HEADLESS_DISPLAY_SWITCHES
        }
      : {})
  })
}

/**
 * For a program running from its AppImage file, the launcher `$MOUSSE_HOME/bin/mousse-cli`: the CLI beside the binary
 * is in the AppImage's mount, gone once this run exits. The service writes the same launcher when it starts, and an
 * update points it at the new file. Undefined for every other install.
 */
function appImageLauncher(homeDir: string): string | undefined {
  const file = runningAppImage(process.env, process.execPath, process.platform, () => true)
  if (!file) return undefined
  if (!existsSync(file)) {
    throw new Error(
      `Mousse can't start at login from ${file}: that file is gone. Start Mousse from the AppImage file you keep, then try again.`
    )
  }
  const bin = join(homeDir, 'bin')
  // The home may not exist yet; only this account reads it.
  mkdirSync(bin, { recursive: true, mode: 0o700 })
  const launcher = join(bin, 'mousse-cli')
  writeLauncher(launcher, shLauncherText(homeDir, [file, '--cli']))
  return launcher
}
