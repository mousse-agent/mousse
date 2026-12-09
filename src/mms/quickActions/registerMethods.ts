import {
  readWindowQuickAction,
  WINDOW_COPY_PART_ACTIONS,
  WINDOW_COPY_PARTS_MAX,
  type QuickAction
} from '../../shared/quickActions'
import type { ProjectManager } from '../data/ProjectManager'
import { DomainRpcError, domainObject, type DomainHandlerRegistry } from '../protocol/domainRegistry'

/** Told by the daemon when it keeps a window's copy of its own quick actions (`quickActions.setWindowCopy`). */
export const QUICK_ACTIONS_WINDOW_COPY_CAPABILITY = 'quickActions.windowCopy.v1'

/** One part of a window's copy, as it sent it. */
export interface WindowCopyPart {
  /** Which copy: each window numbers its copies upward, so a part of an older one is never mixed into a newer one. */
  copy: number
  part: number
  parts: number
  actions: QuickAction[]
}

const isCount = (value: unknown, min: number, max: number): value is number =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max

/** A part of a window's copy, each action checked as a project's is; one that breaks a rule is left out. */
export function windowCopyPartOf(value: unknown): WindowCopyPart {
  const p = domainObject(value ?? {}, ['profileId', 'copy', 'part', 'parts', 'actions'])
  if (!isCount(p.copy, 1, Number.MAX_SAFE_INTEGER)) throw new DomainRpcError('invalid_params', 'copy must be a positive whole number')
  if (!isCount(p.parts, 1, WINDOW_COPY_PARTS_MAX)) throw new DomainRpcError('invalid_params', `parts must be from 1 to ${WINDOW_COPY_PARTS_MAX}`)
  if (!isCount(p.part, 0, p.parts - 1)) throw new DomainRpcError('invalid_params', 'part must be one of the copy\'s parts')
  if (!Array.isArray(p.actions) || p.actions.length > WINDOW_COPY_PART_ACTIONS)
    throw new DomainRpcError('invalid_params', `actions must be a list of at most ${WINDOW_COPY_PART_ACTIONS} quick actions`)
  const actions = p.actions.flatMap((raw) => {
    const action = readWindowQuickAction(raw)
    return action ? [action] : []
  })
  return { copy: p.copy, part: p.part, parts: p.parts, actions }
}

/** A window's latest copy: its parts as they arrive, until the last one does; then none, as it is kept. */
interface Copying {
  profileId: string
  copy: number
  parts: number
  received: Map<number, QuickAction[]> | null
}

/**
 * A window's own quick actions (those for every project, the built-in ones among them) live in that window's storage.
 * The window hands this computer a copy whenever they change, so other devices read them with the projects' actions
 * (`quickActions.list`), even while no window is open. A copy comes in numbered parts, each within a request's limit;
 * it replaces the kept one once its last part arrives, so a copy that stops halfway changes nothing. Only a Mousse
 * window here sends it: never an agent, the CLI or another computer.
 */
export function registerQuickActionMethods(domains: DomainHandlerRegistry, projectsFor: (profileId: string) => Promise<ProjectManager>): () => void {
  const copies = new Map<string, Copying>()
  const unsubscribe = domains.onConnectionClosed((connectionId) => { copies.delete(connectionId) })
  domains.register({
    method: 'quickActions.setWindowCopy',
    scope: 'profile',
    capability: QUICK_ACTIONS_WINDOW_COPY_CAPABILITY,
    validate: windowCopyPartOf,
    async handle(context, params, binding) {
      const connection = context.connection
      if (connection?.clientType !== 'gui' || connection.bridgeCaller || !binding)
        throw new DomainRpcError('forbidden', 'Only a Mousse window on this computer sends its quick actions.')
      let current = copies.get(connection.id)
      const same = current?.profileId === binding.profileId
      // A part of an older copy than this window's latest, or of a copy already kept, is dropped: it never replaces a
      // newer list.
      if (current && same && (params.copy < current.copy || (params.copy === current.copy && !current.received))) return { ok: true, saved: false }
      if (!current || !same || params.copy > current.copy) {
        current = { profileId: binding.profileId, copy: params.copy, parts: params.parts, received: new Map() }
        copies.set(connection.id, current)
      }
      const received = current.received!
      if (params.parts !== current.parts) throw new DomainRpcError('invalid_params', 'parts changed within one copy')
      received.set(params.part, params.actions)
      if (received.size < current.parts) return { ok: true, saved: false }
      current.received = null
      const actions = Array.from({ length: current.parts }, (_, index) => received.get(index)!).flat()
      const projects = await projectsFor(binding.profileId)
      projects.setWindowQuickActions(actions)
      return { ok: true, saved: true }
    }
  })
  return unsubscribe
}
