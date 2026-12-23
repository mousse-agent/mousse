/**
 * MMS contract types for CLI code, re-exported from the real src/mms modules.
 * CLI modules import types from here or serviceLocator — not from ../mms/* directly.
 */

import type { MmsOptions, MousseMainService } from '../mms/MousseMainService'
import type { StartupPlatform } from '../mms/startup'

export type { MmsOptions, MousseMainService }
export type { StartupPlatform }

export interface MmsStartupModule {
  detectPlatform(): StartupPlatform
  installStartup(opts: {
    cliPath: string
    homeDir: string
    environment?: Record<string, string>
    execArguments?: readonly string[]
  }): Promise<{ reloadStarted?: true }>
  uninstallStartup(): Promise<void>
  startupStatus(): Promise<{ installed: boolean; detail: string }>
}
