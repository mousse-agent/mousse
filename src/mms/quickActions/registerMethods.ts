import {
  readWindowQuickAction,
  WINDOW_COPY_PART_ACTIONS,
  WINDOW_COPY_PARTS_MAX,
  WINDOW_QUICK_ACTIONS_MAX,
  type QuickAction
} from '../../shared/quickActions'
import type { ProjectManager } from '../data/ProjectManager'
import { DomainRpcError, domainObject, type DomainHandlerRegistry } from '../protocol/domainRegistry'

/** Told by the daemon when it keeps a window's copy of its own quick actions (`quickActions.setWindowCopy`). */
export const QUICK_ACTIONS_WINDOW_COPY_CAPABILITY = 'quickActions.windowCopy.v1'

/** One part of a window's copy, as it sent it. */
export interface WindowCopyPart {
  /** The profile whose list it is: a part sent for another profile than the window's binding is refused. */
  profileId: string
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
  // Named on every part, so a list never lands under a profile the window has since left (`DomainHandlerRegistry`
  // refuses a profileId other than the binding's).
  if (typeof p.profileId !== 'string' || !p.profileId) throw new DomainRpcError('invalid_params', 'profileId names the profile whose list this is')
  if (!isCount(p.copy, 1, Number.MAX_SAFE_INTEGER)) throw new DomainRpcError('invalid_params', 'copy must be a positive whole number')
  if (!isCount(p.parts, 1, WINDOW_COPY_PARTS_MAX)) throw new DomainRpcError('invalid_params', `parts must be from 1 to ${WINDOW_COPY_PARTS_MAX}`)
  if (!isCount(p.part, 0, p.parts - 1)) throw new DomainRpcError('invalid_params', 'part must be one of the copy\'s parts')
  if (!Array.isArray(p.actions) || p.actions.length > WINDOW_COPY_PART_ACTIONS)
    throw new DomainRpcError('invalid_params', `actions must be a list of at most ${WINDOW_COPY_PART_ACTIONS} quick actions`)
  const actions = p.actions.flatMap((raw) => {
    const action = readWindowQuickAction(raw)
    return action ? [action] : []
  })
  return { profileId: p.profileId, copy: p.copy, part: p.part, parts: p.parts, actions }
}

const sameActions = (a: readonly QuickAction[], b: readonly QuickAction[]): boolean => JSON.stringify(a) === JSON.stringify(b)

/** A window's latest copy: its parts as they arrive, until the last one does; then none, as it is kept. */
interface Copying {
  profileId: string
  copy: number
  parts: number
  received: Map<number, QuickAction[]> | null
  /** Actions in the parts received so far. */
  count: number
}

/**
 * A window's own quick actions (those for every project, the built-in ones among them) live in that window's storage.
 * The window hands this computer a copy whenever they change, so other devices read them with the projects' actions
 * (`quickActions.list`), even while no window is open. A copy comes in numbered parts, each within a request's limit;
 * it replaces the kept one once its last part arrives. The kept one is let go as soon as a copy of several parts starts,
 * and when a copy is refused, so a copy that stops halfway leaves no list rather than one the window has since changed.
 * A copy holds at most `WINDOW_QUICK_ACTIONS_MAX` actions, as a window does. Only a Mousse window here sends it: never
 * an agent, the CLI or another computer.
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
      if (params.profileId !== binding.profileId)
        throw new DomainRpcError('profile_mismatch', 'This list is another profile\'s than the one this window is on.')
      const projects = await projectsFor(binding.profileId)
      /** Refuses this copy and lets go of the kept list, which the window has changed since. */
      const refuse = (message: string): never => {
        copies.delete(connection.id)
        projects.clearWindowQuickActions()
        throw new DomainRpcError('invalid_params', message)
      }
      let current = copies.get(connection.id)
      const same = current?.profileId === binding.profileId
      // A part of an older copy than this window's latest, or of a copy already kept, is dropped: it never replaces a
      // newer list.
      if (current && same && (params.copy < current.copy || (params.copy === current.copy && !current.received))) return { ok: true, saved: false }
      if (!current || !same || params.copy > current.copy) {
        current = { profileId: binding.profileId, copy: params.copy, parts: params.parts, received: new Map(), count: 0 }
        copies.set(connection.id, current)
        // A copy of several parts replaces the kept list only once its last part arrives; until then, and if it never
        // does, no list is served rather than the one the window has changed since.
        if (current.parts > 1) projects.clearWindowQuickActions()
      }
      const received = current.received!
      if (params.parts !== current.parts) refuse('parts changed within one copy')
      const earlier = received.get(params.part)
      if (earlier) {
        // The same part again is taken once; one with other actions means the copy cannot be trusted.
        if (!sameActions(earlier, params.actions)) refuse(`part ${params.part} of copy ${params.copy} came twice with different actions`)
        return { ok: true, saved: false }
      }
      if (current.count + params.actions.length > WINDOW_QUICK_ACTIONS_MAX) refuse(`a window keeps at most ${WINDOW_QUICK_ACTIONS_MAX} quick actions for every project`)
      received.set(params.part, params.actions)
      current.count += params.actions.length
      if (received.size < current.parts) return { ok: true, saved: false }
      current.received = null
      const actions = Array.from({ length: current.parts }, (_, index) => received.get(index)!).flat()
      projects.setWindowQuickActions(actions)
      return { ok: true, saved: true }
    }
  })
  return unsubscribe
}
