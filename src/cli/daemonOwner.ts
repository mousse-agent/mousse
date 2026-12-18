/**
 * Sole production factory for the exclusive MMS daemon owner process.
 * Normal CLI commands and Electron must never import this module.
 * Tests may use MousseMainService.create directly.
 */

import { piProviderIdOf } from '../shared/providerInstances'
import { providerEntry } from './providerSetup'
import type { CliGlobals } from './parseArgs'
import { resolveMousseHome } from './paths'
import {
  formatOwnerBusyMessage,
  MmsOwnerBusyError
} from '../mms/ownership/MmsOwnerLease'
import { exitWithError } from './output'
import { startupPhase } from '../mms/startup/startupTiming'
import type { MousseMainService } from './contract'
import type { MmsOptions } from './contract'

/**
 * Create and optionally start the exclusive daemon-owned MousseMainService.
 * `ownerKind` is always `daemon` for production service run.
 */
export async function createDaemonOwner(
  globals: Pick<CliGlobals, 'homeDir' | 'mode' | 'provider' | 'model' | 'apiKey'>,
  opts?: {
    start?: boolean
    requireOwnership?: boolean
    /** See `MmsOptions.ownerToken`. */
    ownerToken?: string
  }
): Promise<{ homeDir: string; mms: MousseMainService }> {
  const homeDir = resolveMousseHome(globals.homeDir || undefined)
  try {
    const { MousseMainService } = await startupPhase('create.loadCode', () => import('../mms/MousseMainService'))
    const createOpts: MmsOptions = {
      homeDir,
      repoRoot: process.cwd(),
      headless: true,
      ownerKind: 'daemon',
      requireOwnership: opts?.requireOwnership,
      ownerToken: opts?.ownerToken,
      version: process.env.MOUSSE_VERSION ?? process.env.npm_package_version
    }
    const mms = await MousseMainService.create(createOpts)
    await startupPhase('create.providersAgain', () => mms.providerAuth.init())

    if (globals.apiKey && globals.provider) {
      await mms.providerAuth.setApiKey(piProviderIdOf(globals.provider) ?? globals.provider, globals.apiKey)
    }
    if (globals.provider || globals.model) {
      const provider = globals.provider ? providerEntry(globals.provider, (id) => mms.providerInstances.get(id)) : undefined
      mms.settings.set({ provider: { ...provider, ...(globals.model ? { model: globals.model } : {}) } })
    }

    if (opts?.start !== false) {
      await mms.start()
    }

    return { homeDir, mms }
  } catch (err) {
    if (err instanceof MmsOwnerBusyError) {
      exitWithError(
        formatOwnerBusyMessage(err.owner, err.heldUnreadable),
        globals.mode || 'text'
      )
    }
    throw err
  }
}
