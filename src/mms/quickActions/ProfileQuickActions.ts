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
  /** Whether a window's own list was handed over (`adopt`): after that, no window's list is taken again. */
  adopted: boolean
  version: number
  actions: QuickAction[]
}

/**
 * A profile's quick actions for every project, the built-in ones among them, kept by this computer's service in the
 * profile's `quick-actions.json` (`{ schemaVersion, version, adopted, actions }`). Windows read and change them here,
 * and other devices read them with the projects' actions (`ProjectManager.sideCardQuickActions`).
 *
 * Until the file exists the profile has the built-in actions. Windows kept these actions in their own storage before:
 * the first window of this version hands its list over (`adopt`), which is taken once and never over a list already
 * handed over. A file from a newer Mousse (a higher schema version) is read but not changed.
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

  /** Applies a change; `changed` is false when it changed nothing (an `adopt` after one was taken, say). */
  change(change: QuickActionChange): { snapshot: QuickActionsSnapshot; changed: boolean } {
    if (this.readOnly) throw new DomainRpcError('read_only', 'These quick actions were saved by a newer Mousse. Update Mousse to change them.')
    const next = this.apply(change)
    if (!next) return { snapshot: this.snapshot(), changed: false }
    const kept: Kept = { adopted: next.adopted ?? this.kept.adopted, version: this.kept.version + 1, actions: next.actions }
    atomicWriteJsonSync(this.path, { schemaVersion: QUICK_ACTIONS_SCHEMA_VERSION, version: kept.version, adopted: kept.adopted, actions: kept.actions })
    this.kept = kept
    return { snapshot: this.snapshot(), changed: true }
  }

  private apply(change: QuickActionChange): { actions: QuickAction[]; adopted?: boolean } | undefined {
    const current = this.kept.actions
    if (change.op === 'adopt') {
      if (this.kept.adopted) return undefined
      const handed = readActions(change.actions).filter((action) => !action.projectId)
      const ids = new Set(handed.map((action) => action.id))
      // What the service holds before any window handed its list over is the built-in actions and what agents added
      // since. The window's list replaces the built-in ones (it has its own, perhaps changed or removed); agents' stay.
      const added = current.filter((action) => !action.isBuiltIn && !ids.has(action.id))
      return { actions: [...handed, ...added].slice(0, QUICK_ACTIONS_MAX), adopted: true }
    }
    if (change.op === 'remove') {
      if (!current.some((action) => action.id === change.id)) return undefined
      return { actions: current.filter((action) => action.id !== change.id) }
    }
    const action = readQuickAction(change.action)
    if (!action) throw new DomainRpcError('invalid_params', 'This quick action breaks a rule: check its name, kind and content.')
    if (action.projectId) throw new DomainRpcError('invalid_params', 'A project\'s quick action is kept with the project (projects.setSettings).')
    const index = current.findIndex((entry) => entry.id === action.id)
    if (index < 0) {
      if (change.op === 'edit') throw new DomainRpcError('not_found', 'This action was removed.')
      if (current.length >= QUICK_ACTIONS_MAX)
        throw new DomainRpcError('limit_reached', `You already have ${QUICK_ACTIONS_MAX} quick actions for every project. Remove one first.`)
      return { actions: [...current, action] }
    }
    if (JSON.stringify(current[index]) === JSON.stringify(action)) return undefined
    return { actions: current.map((entry, at) => (at === index ? action : entry)) }
  }

  private load(): Kept {
    const fresh = (): Kept => ({ adopted: false, version: 0, actions: builtInQuickActions(new Date(0).toISOString()) })
    try {
      if (!existsSync(this.path)) return fresh()
      const saved = JSON.parse(readFileSync(this.path, 'utf-8')) as Record<string, unknown> | null
      const schemaVersion = saved?.schemaVersion
      if (!saved || !Number.isSafeInteger(schemaVersion) || (schemaVersion as number) < 1 || !Array.isArray(saved.actions))
        throw new Error('quick-actions.json is not a list of quick actions')
      this.readOnly = (schemaVersion as number) > QUICK_ACTIONS_SCHEMA_VERSION
      const version = Number.isSafeInteger(saved.version) && (saved.version as number) >= 0 ? (saved.version as number) : 0
      return { adopted: saved.adopted === true, version, actions: readActions(saved.actions) }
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
