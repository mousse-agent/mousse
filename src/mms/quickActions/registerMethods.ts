import { readWindowQuickAction, WINDOW_QUICK_ACTIONS_MAX, type QuickAction } from '../../shared/quickActions'
import type { ProjectManager } from '../data/ProjectManager'
import { DomainRpcError, domainObject, type DomainHandlerRegistry } from '../protocol/domainRegistry'

/** Told by the daemon when it keeps a window's copy of its own quick actions (`quickActions.setWindowCopy`). */
export const QUICK_ACTIONS_WINDOW_COPY_CAPABILITY = 'quickActions.windowCopy.v1'

/** A window's actions as it sent them, each checked as a project's is; one that breaks a rule is left out. */
export function windowCopyOf(value: unknown): QuickAction[] {
  const p = domainObject(value ?? {}, ['profileId', 'actions'])
  if (!Array.isArray(p.actions) || p.actions.length > WINDOW_QUICK_ACTIONS_MAX)
    throw new DomainRpcError('invalid_params', `actions must be a list of at most ${WINDOW_QUICK_ACTIONS_MAX} quick actions`)
  return p.actions.flatMap((raw) => {
    const action = readWindowQuickAction(raw)
    return action ? [action] : []
  })
}

/**
 * A window's own quick actions (those for every project, the built-in ones among them) live in that window's storage.
 * The window hands this computer a copy whenever they change, so other devices read them with the projects' actions
 * (`quickActions.list`), even while no window is open. Only a Mousse window here sends it: never an agent, the CLI or
 * another computer.
 */
export function registerQuickActionMethods(domains: DomainHandlerRegistry, projectsFor: (profileId: string) => Promise<ProjectManager>): void {
  domains.register({
    method: 'quickActions.setWindowCopy',
    scope: 'profile',
    capability: QUICK_ACTIONS_WINDOW_COPY_CAPABILITY,
    validate: (params) => ({ actions: windowCopyOf(params) }),
    async handle(context, params, binding) {
      const connection = context.connection
      if (connection?.clientType !== 'gui' || connection.bridgeCaller || !binding)
        throw new DomainRpcError('forbidden', 'Only a Mousse window on this computer sends its quick actions.')
      const projects = await projectsFor(binding.profileId)
      projects.setWindowQuickActions(params.actions)
      return { ok: true }
    }
  })
}
