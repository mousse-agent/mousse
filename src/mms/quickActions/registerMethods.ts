import type { QuickAction, QuickActionChange } from '../../shared/quickActions'
import type { ProjectManager } from '../data/ProjectManager'
import { DomainRpcError, domainObject, type DomainHandlerRegistry } from '../protocol/domainRegistry'
import type { HandlerContext } from '../protocol/handlers'
import { KEYS } from '../../shared/bridge/refDeclarations'

/** Told by the daemon when it keeps each profile's quick actions for every project (`quickActions.get`/`change`). */
export const QUICK_ACTIONS_CAPABILITY = 'quickActions.v1'

/** The event every window of the profile gets when its actions for every project change: `{ version }`. */
export const QUICK_ACTIONS_UPDATED_EVENT = 'quickActions.updated'

/**
 * The profile a window means: named on every request, so one sent just as the window's connection moved to another
 * profile is refused (`DomainHandlerRegistry` refuses a profileId other than the connection's), never read or applied
 * there.
 */
function profileOf(p: Record<string, unknown>): void {
  if (typeof p.profileId !== 'string' || !p.profileId) throw new DomainRpcError('invalid_params', 'profileId names the profile these actions are for')
}

/** A change as sent, its shape checked; each action is checked again as it is kept (`ProfileQuickActions`). */
export function quickActionChangeOf(value: unknown): QuickActionChange {
  const p = domainObject(value ?? {}, ['profileId', 'change'])
  profileOf(p)
  const change = domainObject(p.change ?? {}, ['op', 'action', 'id', 'actions', 'removed'])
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
      if (change.removed !== undefined && (!Array.isArray(change.removed) || change.removed.length > 100 ||
          change.removed.some((id) => typeof id !== 'string' || !id || id.length > 256)))
        throw new DomainRpcError('invalid_params', 'change.removed names the built-in actions the window\'s list lacks')
      return { op: 'adopt', actions: change.actions as QuickAction[], ...(change.removed ? { removed: change.removed as string[] } : {}) }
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
    method: 'quickActions.get', refs: KEYS,
    scope: 'profile',
    capability: QUICK_ACTIONS_CAPABILITY,
    validate: (value: unknown) => {
      profileOf(domainObject(value ?? {}, ['profileId']))
      return undefined
    },
    async handle(context, _params, binding) {
      fromWindow(context)
      return (await projectsFor(binding!.profileId)).quickActions.snapshot()
    }
  })
  domains.register({
    method: 'quickActions.change', refs: KEYS,
    scope: 'profile',
    capability: QUICK_ACTIONS_CAPABILITY,
    validate: quickActionChangeOf,
    async handle(context, change, binding) {
      fromWindow(context)
      const { snapshot, changed } = (await projectsFor(binding!.profileId)).quickActions.change(change)
      if (changed) context.emitEvent?.(QUICK_ACTIONS_UPDATED_EVENT, { version: snapshot.version })
      // Answered once applied: for `adopt`, the window's list is merged in, so the window may let go of its copy.
      return snapshot
    }
  })
}
