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
  /**
   * How new the list is: from the window's clock, and always above its copy before, so the computer keeps the newest
   * list of any window's (`ProjectManager.setWindowQuickActions`).
   */
  generation: number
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
  const p = domainObject(value ?? {}, ['profileId', 'generation', 'copy', 'part', 'parts', 'actions'])
  // Named on every part, so a list never lands under a profile the window has since left (`DomainHandlerRegistry`
  // refuses a profileId other than the binding's).
  if (typeof p.profileId !== 'string' || !p.profileId) throw new DomainRpcError('invalid_params', 'profileId names the profile whose list this is')
  if (!isCount(p.generation, 1, Number.MAX_SAFE_INTEGER)) throw new DomainRpcError('invalid_params', 'generation must be a positive whole number')
  if (!isCount(p.copy, 1, Number.MAX_SAFE_INTEGER)) throw new DomainRpcError('invalid_params', 'copy must be a positive whole number')
  if (!isCount(p.parts, 1, WINDOW_COPY_PARTS_MAX)) throw new DomainRpcError('invalid_params', `parts must be from 1 to ${WINDOW_COPY_PARTS_MAX}`)
  if (!isCount(p.part, 0, p.parts - 1)) throw new DomainRpcError('invalid_params', 'part must be one of the copy\'s parts')
  if (!Array.isArray(p.actions) || p.actions.length > WINDOW_COPY_PART_ACTIONS)
    throw new DomainRpcError('invalid_params', `actions must be a list of at most ${WINDOW_COPY_PART_ACTIONS} quick actions`)
  const actions = p.actions.flatMap((raw) => {
    const action = readWindowQuickAction(raw)
    return action ? [action] : []
  })
  return { profileId: p.profileId, generation: p.generation, copy: p.copy, part: p.part, parts: p.parts, actions }
}

const sameActions = (a: readonly QuickAction[], b: readonly QuickAction[]): boolean => JSON.stringify(a) === JSON.stringify(b)

/**
 * A window's latest copy: its parts as they arrive, kept after the copy is (so a part sent again is still compared), and
 * whether it was refused (then no part of it is taken again, so it is never kept).
 */
interface Copying {
  profileId: string
  generation: number
  copy: number
  parts: number
  received: Map<number, QuickAction[]>
  /** Actions in the parts received so far. */
  count: number
  committed: boolean
  refused: boolean
}

/**
 * A window's own quick actions (those for every project, the built-in ones among them) live in that window's storage.
 * The window hands this computer a copy whenever they change and whenever it binds to a profile, so other devices read
 * them with the projects' actions (`quickActions.list`), even while no window is open. Only a Mousse window here sends
 * it: never an agent, the CLI or another computer.
 *
 * A copy comes in numbered parts, each within a request's limit, and holds at most `WINDOW_QUICK_ACTIONS_MAX` actions,
 * as a window does. It is kept once its last part arrives, if, then, its window is still bound to the profile and its
 * generation is newer than the kept list's. A part that breaks a rule refuses only its own copy; the kept list stays.
 */
export function registerQuickActionMethods(domains: DomainHandlerRegistry, projectsFor: (profileId: string) => Promise<ProjectManager>): () => void {
  // A connection's copy is dropped when it closes, and when it binds to another profile (`notifyConnectionClosed`).
  const copies = new Map<string, Copying>()
  const unsubscribe = domains.onConnectionClosed((connectionId) => { copies.delete(connectionId) })
  domains.register({
    method: 'quickActions.setWindowCopy',
    scope: 'profile',
    capability: QUICK_ACTIONS_WINDOW_COPY_CAPABILITY,
    // Checked in `handle`, once the caller is known to be a window: a part that breaks a rule refuses its own copy.
    validate: (value: unknown) => value,
    async handle(context, raw, binding) {
      const connection = context.connection
      if (connection?.clientType !== 'gui' || connection.bridgeCaller || !binding)
        throw new DomainRpcError('forbidden', 'Only a Mousse window on this computer sends its quick actions.')
      const projects = await projectsFor(binding.profileId)
      // From here on nothing waits, so a copy is kept, or not, as the window is bound now: one whose window moved to
      // another binding meanwhile (its lifetime ends with the binding) is dropped, never kept for the profile it left.
      if (connection.lifetime?.aborted) {
        copies.delete(connection.id)
        throw new DomainRpcError('profile_changed', 'This window moved to another profile before its copy was kept.')
      }
      const kept = copies.get(connection.id)
      let current = kept?.profileId === binding.profileId ? kept : undefined
      /** Refuses this part and its own copy, which is then never kept; nothing else changes. */
      const refuse = (message: string): never => {
        current!.refused = true
        throw new DomainRpcError('invalid_params', message)
      }
      let params: WindowCopyPart
      try {
        params = windowCopyPartOf(raw)
      } catch (error) {
        const copy = (raw as { copy?: unknown } | null)?.copy
        if (isCount(copy, 1, Number.MAX_SAFE_INTEGER)) {
          if (current?.copy === copy) current.refused = true
          else if (!current || copy > current.copy)
            copies.set(connection.id, { profileId: binding.profileId, generation: 0, copy, parts: 0, received: new Map(), count: 0, committed: false, refused: true })
        }
        throw error
      }
      // A part of an older copy than this window's latest is dropped.
      if (current && params.copy < current.copy) return { ok: true, saved: false }
      if (current?.refused && params.copy === current.copy) throw new DomainRpcError('invalid_params', `copy ${params.copy} was refused`)
      if (!current || params.copy > current.copy) {
        current = { profileId: binding.profileId, generation: params.generation, copy: params.copy, parts: params.parts, received: new Map(), count: 0, committed: false, refused: false }
        copies.set(connection.id, current)
      }
      if (params.parts !== current.parts || params.generation !== current.generation) refuse('parts or generation changed within one copy')
      const earlier = current.received.get(params.part)
      if (earlier) {
        // The same part again is taken once, also after its copy is kept; one with other actions is refused.
        if (!sameActions(earlier, params.actions)) refuse(`part ${params.part} of copy ${params.copy} came twice with different actions`)
        return { ok: true, saved: false }
      }
      if (current.count + params.actions.length > WINDOW_QUICK_ACTIONS_MAX)
        refuse(`a window keeps at most ${WINDOW_QUICK_ACTIONS_MAX} quick actions for every project`)
      current.received.set(params.part, params.actions)
      current.count += params.actions.length
      if (current.received.size < current.parts) return { ok: true, saved: false }
      current.committed = true
      // Kept only if newer than the profile's list, which another window may have sent since.
      const actions = Array.from({ length: current.parts }, (_, index) => current!.received.get(index)!).flat()
      return { ok: true, saved: projects.setWindowQuickActions(actions, current.generation) }
    }
  })
  return unsubscribe
}
