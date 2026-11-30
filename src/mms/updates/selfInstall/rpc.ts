import { isReleaseVersion } from '../../../shared/remoteUpdates'
import { DomainRpcError, domainObject, type DomainHandlerRegistry } from '../../protocol/domainRegistry'
import type { HandlerContext } from '../../protocol/handlers'
import type { RemoteUpdates } from '../remoteUpdates'
import { SELF_INSTALLER } from './headlessAgent'
import { activeSelfInstaller, selfInstallReason } from './index'

/**
 * `mousse-cli update` asks its own service through these, so an update from the command line takes the same path as
 * one from another computer or Update everywhere: one request at a time, the confirmed turns, the service's installer.
 */
export const SELF_UPDATE_METHODS = {
  info: 'updates.self.info',
  prepare: 'updates.self.prepare',
  status: 'updates.self.status',
  install: 'updates.self.install',
  cancel: 'updates.self.cancel'
} as const

/** The requester the command line is, as the hub keeps it. */
export const CLI_NODE = 'cli'
const JOB = /^[0-9A-Za-z-]{1,64}$/

function local(ctx: HandlerContext): void {
  const type = ctx.connection?.clientType
  if (type !== 'cli' && type !== 'gui') throw new DomainRpcError('forbidden', 'Only this computer updates itself.')
}

function job(params: unknown, extra: readonly string[] = []): Record<string, unknown> & { job: string } {
  const p = domainObject(params ?? {}, ['job', ...extra])
  if (typeof p.job !== 'string' || !JOB.test(p.job)) throw new DomainRpcError('invalid_params', 'A request id is required')
  return p as Record<string, unknown> & { job: string }
}

/** What `updates.self.info` answers. */
export interface SelfUpdateInfo {
  /** Who installs requests here now: the desktop app, this service, or nobody (`reason` says why). */
  installer: 'app' | 'service' | 'none'
  reason?: string
  runningTurns: number
  install?: { root: string; launcher: string; flavor: string; previous?: string }
}

export function registerSelfUpdateMethods(registry: DomainHandlerRegistry, hub: RemoteUpdates): void {
  const empty = (params: unknown) => domainObject(params ?? {}, [])
  registry.register({
    method: SELF_UPDATE_METHODS.info,
    scope: 'installation',
    validate: empty,
    handle: (ctx): SelfUpdateInfo => {
      local(ctx)
      const installer = activeSelfInstaller()
      const ours = installer ? hub.installs(SELF_INSTALLER) : false
      const kind = !hub.accepts() ? 'none' : ours ? 'service' : 'app'
      return {
        installer: kind,
        ...(kind === 'none' ? { reason: selfInstallReason() ?? 'Nothing here installs updates now.' } : {}),
        runningTurns: hub.runningTurns(),
        ...(installer
          ? {
              install: {
                root: installer.install.root,
                launcher: installer.install.launcher,
                flavor: installer.install.flavor,
                ...(installer.rollbackVersion() ? { previous: installer.rollbackVersion() } : {})
              }
            }
          : {})
      }
    }
  })
  registry.register({
    method: SELF_UPDATE_METHODS.prepare,
    scope: 'installation',
    validate: (params) => {
      const p = domainObject(params ?? {}, ['version'])
      if (!isReleaseVersion(p.version)) throw new DomainRpcError('invalid_params', 'A release version is required')
      return { version: p.version }
    },
    handle: (ctx, input) => {
      local(ctx)
      return hub.prepare({ node: CLI_NODE, name: 'This computer', local: true, stillAllowed: () => true }, input.version)
    }
  })
  registry.register({
    method: SELF_UPDATE_METHODS.status,
    scope: 'installation',
    validate: (params) => ({ job: job(params).job }),
    handle: (ctx, input) => {
      local(ctx)
      return hub.status(CLI_NODE, input.job)
    }
  })
  registry.register({
    method: SELF_UPDATE_METHODS.install,
    scope: 'installation',
    validate: (params) => {
      const p = job(params, ['runningTurns'])
      const turns = p.runningTurns
      if (!Number.isSafeInteger(turns) || (turns as number) < 0) throw new DomainRpcError('invalid_params', 'runningTurns is required')
      return { job: p.job, runningTurns: turns as number }
    },
    handle: (ctx, input) => {
      local(ctx)
      return hub.install(CLI_NODE, input.job, input.runningTurns)
    }
  })
  registry.register({
    method: SELF_UPDATE_METHODS.cancel,
    scope: 'installation',
    validate: (params) => ({ job: job(params).job }),
    handle: (ctx, input) => {
      local(ctx)
      return hub.cancel(CLI_NODE, input.job)
    }
  })
}
