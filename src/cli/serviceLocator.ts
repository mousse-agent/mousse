/**
 * CLI service locator for startup install helpers and type re-exports.
 * Does NOT construct MousseMainService — daemon ownership lives in daemonOwner.ts.
 */

import type { MmsStartupModule } from './contract'

export async function loadMmsStartup(): Promise<MmsStartupModule> {
  return import('../mms/startup')
}

export async function detectStartupPlatform(): Promise<import('./contract').StartupPlatform> {
  const startup = await loadMmsStartup()
  return startup.detectPlatform()
}

export async function installMmsStartup(opts: {
  cliPath: string
  homeDir: string
  environment?: Record<string, string>
  execArguments?: readonly string[]
}): Promise<{ reloadStarted?: true }> {
  const startup = await loadMmsStartup()
  return startup.installStartup(opts)
}

export async function uninstallMmsStartup(): Promise<void> {
  const startup = await loadMmsStartup()
  return startup.uninstallStartup()
}

export async function getMmsStartupStatus(): Promise<{ installed: boolean; detail: string }> {
  const startup = await loadMmsStartup()
  return startup.startupStatus()
}
