import type { QuickAction, QuickActionChange } from '../../shared/quickActions'
import type { ProjectManager } from '../data/ProjectManager'
import { DomainRpcError, domainObject, type DomainHandlerRegistry } from '../protocol/domainRegistry'
import type { HandlerContext } from '../protocol/handlers'

/** Told by the daemon when it keeps each profile's quick actions for every project (`quickActions.get`/`change`). */
export const QUICK_ACTIONS_CAPABILITY = 'quickActions.v1'

/** The event every window of the profile gets when its actions for every project change: `{ version }`. */
export const QUICK_ACTIONS_UPDATED_EVENT = 'quickActions.updated'

/** A change as sent, its shape checked; each action is checked again as it is kept (`ProfileQuickActions`). */
export function quickActionChangeOf(value: unknown): QuickActionChange {
  const p = domainObject(value ?? {}, ['profileId', 'change'])
  const change = domainObject(p.change ?? {}, ['op', 'action', 'id', 'actions'])
  switch (change.op) {
    case 'save':
    case 'edit':
      if (!change.action || typeof change.action !== 'object') throw new DomainRpcError('invalid_params', 'change.action is the quick action')
      return { op: change.op, action: change.action as QuickAction }
    case 'remove':
      if (typeof change.id !== 'string' || !change.id || change.id.length > 256) throw new DomainRpcError('invalid_params', 'change.id names the action')
      return { op: 'remove', id: change.id }
    case 'adopt':
      if (!Array.isArray(change.actions) || change.actions.length > 10_000) throw new DomainRpcError('invalid_params', 'change.actions is the window\'s list')
      return { op: 'adopt', actions: change.actions as QuickAction[] }
    default:
      throw new DomainRpcError('invalid_params', 'change.op is save, edit, remove or adopt')
  }
}

/** Only a Mousse window on this computer changes them, or reads them this way; other devices use `quickActions.list`. */
function fromWindow(context: HandlerContext): void {
  const connection = context.connection
  if (connection?.clientType !== 'gui' || connection.bridgeCaller)
    throw new DomainRpcError('forbidden', 'Only a Mousse window on this computer reads and changes these quick actions.')
}

/**
 * Each profile's quick actions for every project, kept by this computer's service (`ProfileQuickActions`): a window
 * reads them (`quickActions.get`) and changes them (`quickActions.change`), and every window of the profile is told
 * when they change (`quickActions.updated`), so each shows the same list.
 */
export function registerQuickActionMethods(domains: DomainHandlerRegistry, projectsFor: (profileId: string) => Promise<ProjectManager>): void {
  domains.register({
    method: 'quickActions.get',
    scope: 'profile',
    capability: QUICK_ACTIONS_CAPABILITY,
    validate: (value: unknown) => {
      domainObject(value ?? {}, ['profileId'])
      return undefined
    },
    async handle(context, _params, binding) {
      fromWindow(context)
      return (await projectsFor(binding!.profileId)).quickActions.snapshot()
    }
  })
  domains.register({
    method: 'quickActions.change',
    scope: 'profile',
    capability: QUICK_ACTIONS_CAPABILITY,
    validate: quickActionChangeOf,
    async handle(context, change, binding) {
      fromWindow(context)
      const { snapshot, changed } = (await projectsFor(binding!.profileId)).quickActions.change(change)
      if (changed) context.emitEvent?.(QUICK_ACTIONS_UPDATED_EVENT, { version: snapshot.version })
      return snapshot
    }
  })
}
