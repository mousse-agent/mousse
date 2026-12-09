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

/**
 * A window's latest copy: its parts as they arrive, kept after the copy is (so a part sent again is still compared), and
 * whether it was refused (then no part of it is taken again, so it is never kept).
 */
interface Copying {
  profileId: string
  copy: number
  parts: number
  received: Map<number, QuickAction[]>
  /** Actions in the parts received so far. */
  count: number
  saved: boolean
  refused: boolean
}

/**
 * A window's own quick actions (those for every project, the built-in ones among them) live in that window's storage.
 * The window hands this computer a copy whenever they change, so other devices read them with the projects' actions
 * (`quickActions.list`), even while no window is open. A copy comes in numbered parts, each within a request's limit;
 * it replaces the kept one once its last part arrives. A copy holds at most `WINDOW_QUICK_ACTIONS_MAX` actions, as a
 * window does. Only a Mousse window here sends it: never an agent, the CLI or another computer.
 *
 * No list is served rather than one the window may have changed since: the kept one is let go as a copy of several
 * parts starts, when a window refuses a part, and when a window moves to another profile (its change there may not have
 * arrived, and it can no longer send it). The next copy a window there sends whole is kept again.
 */
export function registerQuickActionMethods(domains: DomainHandlerRegistry, projectsFor: (profileId: string) => Promise<ProjectManager>): () => void {
  const copies = new Map<string, Copying>()
  const unsubscribeClosed = domains.onConnectionClosed((connectionId) => { copies.delete(connectionId) })
  const unsubscribeRebound = domains.onConnectionRebound((_connectionId, { from, to, clientType }) => {
    if (clientType !== 'gui' || from.profileId === to.profileId) return
    void projectsFor(from.profileId).then((projects) => projects.clearWindowQuickActions(), () => undefined)
  })
  domains.register({
    method: 'quickActions.setWindowCopy',
    scope: 'profile',
    capability: QUICK_ACTIONS_WINDOW_COPY_CAPABILITY,
    // Checked in `handle`, once the caller is known to be a window: a part of its that breaks a rule lets go of its list.
    validate: (value: unknown) => value,
    async handle(context, raw, binding) {
      const connection = context.connection
      if (connection?.clientType !== 'gui' || connection.bridgeCaller || !binding)
        throw new DomainRpcError('forbidden', 'Only a Mousse window on this computer sends its quick actions.')
      const projects = await projectsFor(binding.profileId)
      const kept = copies.get(connection.id)
      let current = kept?.profileId === binding.profileId ? kept : undefined
      /** Refuses this part and the copy it belongs to (never kept, whatever comes of it), and lets go of the kept list. */
      const refuse = (error: DomainRpcError, copy = current?.copy): never => {
        if (copy !== undefined) {
          if (current && current.copy === copy) current.refused = true
          else if (!current || copy > current.copy)
            copies.set(connection.id, { profileId: binding.profileId, copy, parts: 0, received: new Map(), count: 0, saved: false, refused: true })
        }
        projects.clearWindowQuickActions()
        throw error
      }
      let params: WindowCopyPart
      try {
        params = windowCopyPartOf(raw)
      } catch (error) {
        const copy = (raw as { copy?: unknown } | null)?.copy
        return refuse(error instanceof DomainRpcError ? error : new DomainRpcError('invalid_params', 'Invalid quick actions part'), isCount(copy, 1, Number.MAX_SAFE_INTEGER) ? copy : undefined)
      }
      // A part of an older copy than this window's latest never replaces a newer list.
      if (current && params.copy < current.copy) return { ok: true, saved: false }
      if (current?.refused && params.copy === current.copy) throw new DomainRpcError('invalid_params', `copy ${params.copy} was refused`)
      if (!current || params.copy > current.copy) {
        current = { profileId: binding.profileId, copy: params.copy, parts: params.parts, received: new Map(), count: 0, saved: false, refused: false }
        copies.set(connection.id, current)
        // A copy of several parts replaces the kept list only once its last part arrives; until then, and if it never
        // does, no list is served rather than the one the window has changed since.
        if (current.parts > 1) projects.clearWindowQuickActions()
      }
      if (params.parts !== current.parts) refuse(new DomainRpcError('invalid_params', 'parts changed within one copy'))
      const earlier = current.received.get(params.part)
      if (earlier) {
        // The same part again is taken once, also after its copy is kept; one with other actions means the copy cannot
        // be trusted, kept or not.
        if (!sameActions(earlier, params.actions))
          refuse(new DomainRpcError('invalid_params', `part ${params.part} of copy ${params.copy} came twice with different actions`))
        return { ok: true, saved: false }
      }
      if (current.count + params.actions.length > WINDOW_QUICK_ACTIONS_MAX)
        refuse(new DomainRpcError('invalid_params', `a window keeps at most ${WINDOW_QUICK_ACTIONS_MAX} quick actions for every project`))
      current.received.set(params.part, params.actions)
      current.count += params.actions.length
      if (current.received.size < current.parts) return { ok: true, saved: false }
      current.saved = true
      projects.setWindowQuickActions(Array.from({ length: current.parts }, (_, index) => current!.received.get(index)!).flat())
      return { ok: true, saved: true }
    }
  })
  return () => {
    unsubscribeClosed()
    unsubscribeRebound()
  }
}
