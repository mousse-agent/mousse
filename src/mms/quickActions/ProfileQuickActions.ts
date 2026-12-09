import { existsSync, readFileSync } from 'fs'
import {
  builtInQuickActions,
  QUICK_ACTIONS_MAX,
  readQuickAction,
  type QuickAction,
  type QuickActionChange,
  type QuickActionsSnapshot
} from '../../shared/quickActions'
import { atomicWriteJsonSync, quarantineUnreadableFileSync } from '../data/AtomicFs'
import { DomainRpcError } from '../protocol/domainRegistry'

/** The layout of `quick-actions.json` this Mousse writes. */
export const QUICK_ACTIONS_SCHEMA_VERSION = 1

interface Kept {
  /** Whether the profile has a list here (the file exists); until it has, it shows the built-in actions. */
  stored: boolean
  /** Whether a window's own list was merged in (`adopt`): after that, no window's list is taken again. */
  windowsMerged: boolean
  /** The ids removed here before a window's list was merged in: that merge never brings them back. */
  removed: string[]
  version: number
  actions: QuickAction[]
}

/** The most removed ids kept for the merge, newest last. */
const REMOVED_KEPT = 1000

/**
 * A profile's quick actions for every project, the built-in ones among them, kept by this computer's service in the
 * profile's `quick-actions.json` (`{ schemaVersion, version, windowsMerged, removed, actions }`). Windows read and change them here,
 * and other devices read them with the projects' actions (`ProjectManager.sideCardQuickActions`).
 *
 * Until the file exists the profile has the built-in actions. Windows kept these actions in their own storage before:
 * the first window of this version hands its list over (`adopt`), merged in once per profile. Into a profile with no
 * list here it is taken as it is (the window's copy of the built-in actions, perhaps changed or removed, among it).
 * Into one with a list here (an agent's action, an edit or a removal came first) only its actions with new ids are
 * added: it never changes an action kept here, and never brings back one removed here. Every action handed over is
 * kept, beyond the limit too (which holds for adding one). A list too long for one request comes in parts: as each only
 * adds new ids, they merge as they come, and the last closes the merge; one a window stopped sending halfway is
 * finished by the next window's, with nothing twice. A file from a newer Mousse (a higher schema version) is read but
 * not changed.
 */
export class ProfileQuickActions {
  private kept: Kept
  private readOnly = false

  constructor(private readonly path: string) {
    this.kept = this.load()
  }

  snapshot(): QuickActionsSnapshot {
    return { version: this.kept.version, actions: this.kept.actions.map((action) => ({ ...action })) }
  }

  /**
   * Applies a change; `changed` is false when it changed nothing. For an `adopt`, `changed` says the window's list was
   * merged in now: only then may the window let go of its copy.
   */
  change(change: QuickActionChange): { snapshot: QuickActionsSnapshot; changed: boolean } {
    if (this.readOnly) throw new DomainRpcError('read_only', 'These quick actions were saved by a newer Mousse. Update Mousse to change them.')
    const next = this.apply(change)
    if (!next) return { snapshot: this.snapshot(), changed: false }
    const kept: Kept = { stored: true, windowsMerged: next.windowsMerged, removed: next.removed, version: this.kept.version + 1, actions: next.actions }
    atomicWriteJsonSync(this.path, {
      schemaVersion: QUICK_ACTIONS_SCHEMA_VERSION,
      version: kept.version,
      windowsMerged: kept.windowsMerged,
      removed: kept.removed,
      actions: kept.actions
    })
    this.kept = kept
    return { snapshot: this.snapshot(), changed: true }
  }

  private apply(change: QuickActionChange): Pick<Kept, 'windowsMerged' | 'removed' | 'actions'> | undefined {
    const { windowsMerged, removed } = this.kept
    const current = this.kept.actions
    const keep = (actions: QuickAction[]) => ({ windowsMerged, removed, actions })
    if (change.op === 'adopt') {
      if (windowsMerged) return undefined
      const handed = readActions(change.actions).filter((action) => !action.projectId)
      // A window's list replaces the built-in actions a profile with no list here shows. Into a list kept here it adds
      // only new ids: never over an action kept here, never one removed here. Nothing handed over is dropped.
      const base = this.kept.stored ? current : []
      const known = new Set([...base.map((action) => action.id), ...removed])
      const added = handed.filter((action) => !known.has(action.id))
      const last = change.last !== false
      if (!last && !added.length) return undefined
      return { windowsMerged: last, removed: last ? [] : removed, actions: [...base, ...added] }
    }
    if (change.op === 'remove') {
      if (!current.some((action) => action.id === change.id)) return undefined
      // Until a window's list was merged in, a removal is kept so that merge does not bring the action back.
      return {
        windowsMerged,
        removed: windowsMerged ? removed : [...removed.filter((id) => id !== change.id), change.id].slice(-REMOVED_KEPT),
        actions: current.filter((action) => action.id !== change.id)
      }
    }
    const action = readQuickAction(change.action)
    if (!action) throw new DomainRpcError('invalid_params', 'This quick action breaks a rule: check its name, kind and content.')
    if (action.projectId) throw new DomainRpcError('invalid_params', 'A project\'s quick action is kept with the project (projects.setSettings).')
    const index = current.findIndex((entry) => entry.id === action.id)
    if (index < 0) {
      if (change.op === 'edit') throw new DomainRpcError('not_found', 'This action was removed.')
      if (current.length >= QUICK_ACTIONS_MAX)
        throw new DomainRpcError('limit_reached', `You already have ${QUICK_ACTIONS_MAX} quick actions for every project. Remove one first.`)
      return keep([...current, action])
    }
    if (JSON.stringify(current[index]) === JSON.stringify(action)) return undefined
    return keep(current.map((entry, at) => (at === index ? action : entry)))
  }

  private load(): Kept {
    const fresh = (): Kept => ({ stored: false, windowsMerged: false, removed: [], version: 0, actions: builtInQuickActions(new Date(0).toISOString()) })
    try {
      if (!existsSync(this.path)) return fresh()
      const saved = JSON.parse(readFileSync(this.path, 'utf-8')) as Record<string, unknown> | null
      const schemaVersion = saved?.schemaVersion
      if (!saved || !Number.isSafeInteger(schemaVersion) || (schemaVersion as number) < 1 || !Array.isArray(saved.actions))
        throw new Error('quick-actions.json is not a list of quick actions')
      this.readOnly = (schemaVersion as number) > QUICK_ACTIONS_SCHEMA_VERSION
      const version = Number.isSafeInteger(saved.version) && (saved.version as number) >= 0 ? (saved.version as number) : 0
      const removed = Array.isArray(saved.removed) ? saved.removed.filter((id): id is string => typeof id === 'string' && id.length <= 256).slice(-REMOVED_KEPT) : []
      return { stored: true, windowsMerged: saved.windowsMerged === true, removed, version, actions: readActions(saved.actions) }
    } catch (error) {
      quarantineUnreadableFileSync(this.path, error)
      return fresh()
    }
  }
}

/** The actions that keep the rules, at most once per id. */
function readActions(raw: readonly unknown[]): QuickAction[] {
  const seen = new Set<string>()
  return raw.flatMap((entry) => {
    const action = readQuickAction(entry)
    if (!action || seen.has(action.id)) return []
    seen.add(action.id)
    return [action]
  })
}
