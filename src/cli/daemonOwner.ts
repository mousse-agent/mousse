/**
 * Sole production factory for the exclusive MMS daemon owner process.
 * Normal CLI commands and Electron must never import this module.
 * Tests may use MousseMainService.create directly.
 */

import { piInstanceId, piProviderIdOf } from '../shared/providerInstances'
import { providerEntry } from './providerSetup'
import type { CliGlobals } from './parseArgs'
import { resolveMousseHome } from './paths'
import { startupPhase } from '../mms/startup/startupTiming'
import type { MousseMainService } from './contract'
import type { MmsOptions } from './contract'
import { daemonCalendarOwner, type CalendarInstallations } from '../mms/groups/runtime/calendarHost'
import type { CalendarJobs } from '../mms/groups/runtime/calendarWorker'
import { isElectronMainProcess } from './cliLaunch'
import { pickGroupCalendarClient } from './groupCalendarClientPicker'

/**
 * Create and optionally start the exclusive daemon-owned MousseMainService.
 * `ownerKind` is always `daemon` for production service run. A home another live service holds throws
 * `MmsOwnerBusyError`: the caller decides how the process ends (`runDaemonForeground`).
 */
export async function createDaemonOwner(
  globals: Pick<CliGlobals, 'homeDir' | 'mode' | 'provider' | 'model' | 'apiKey'>,
  opts?: {
    start?: boolean
    calendarInstallations?: CalendarInstallations
    calendarLifetime?: AbortSignal
    calendarJobs?: CalendarJobs
    /** See `MmsOptions.ownerToken`. */
    ownerToken?: string
  }
): Promise<{ homeDir: string; mms: MousseMainService }> {
  const homeDir = resolveMousseHome(globals.homeDir || undefined)
  const { MousseMainService } = await startupPhase('create.loadCode', () => import('../mms/MousseMainService'))
  const { createCalendarCatalogue } = await import('../mms/groups/runtime/calendarCatalogue')
  const calendar = createCalendarCatalogue(opts?.calendarInstallations, opts?.calendarLifetime ?? new AbortController().signal)
  const createOpts: MmsOptions = {
    homeDir,
    repoRoot: process.cwd(),
    headless: true,
    ownerKind: 'daemon',
    groupCalendarOwner: daemonCalendarOwner(calendar.installations, isElectronMainProcess() ? pickGroupCalendarClient : undefined),
    groupCalendarJobs: opts?.calendarJobs && calendar.guard(opts.calendarJobs),
    ownerToken: opts?.ownerToken,
    version: process.env.MOUSSE_VERSION ?? process.env.npm_package_version
  }
  const mms = await MousseMainService.create(createOpts)
  await startupPhase('create.providersAgain', () => mms.providerAuth.init())

  if (globals.apiKey && globals.provider) {
    const providerId = piProviderIdOf(globals.provider) ?? globals.provider
    await mms.providerAuth.setApiKey(providerId, globals.apiKey)
    const entry = mms.providerInstances.get(piInstanceId(providerId))
    if (entry) mms.providerInstances.setEntry(piInstanceId(providerId), entry)
  }
  if (globals.provider || globals.model) {
    const provider = globals.provider ? providerEntry(globals.provider, (id) => mms.providerInstances.get(id)) : undefined
    mms.settings.set({ provider: { ...provider, ...(globals.model ? { model: globals.model } : {}) } })
  }

  if (opts?.start !== false) {
    await mms.start()
  }

  return { homeDir, mms }
}
