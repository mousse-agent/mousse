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
  /**
   * Whether the profile has a list here (the file exists): once it has any, from a window's move, an edit, a removal or
   * an agent, no window's own list is taken again (`adopt`).
   */
  stored: boolean
  version: number
  actions: QuickAction[]
}

/**
 * A profile's quick actions for every project, the built-in ones among them, kept by this computer's service in the
 * profile's `quick-actions.json` (`{ schemaVersion, version, actions }`). Windows read and change them here,
 * and other devices read them with the projects' actions (`ProjectManager.sideCardQuickActions`).
 *
 * Until the file exists the profile has the built-in actions. Windows kept these actions in their own storage before:
 * the first window of this version hands its list over (`adopt`), which is taken only while the profile has no list
 * here at all, so it never undoes an edit or a removal made here, or brings back what was removed. A file from a newer
 * Mousse (a higher schema version) is read but not changed.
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

  /** Applies a change; `changed` is false when it changed nothing (an `adopt` once the profile has a list, say). */
  change(change: QuickActionChange): { snapshot: QuickActionsSnapshot; changed: boolean } {
    if (this.readOnly) throw new DomainRpcError('read_only', 'These quick actions were saved by a newer Mousse. Update Mousse to change them.')
    const next = this.apply(change)
    if (!next) return { snapshot: this.snapshot(), changed: false }
    const kept: Kept = { stored: true, version: this.kept.version + 1, actions: next }
    atomicWriteJsonSync(this.path, { schemaVersion: QUICK_ACTIONS_SCHEMA_VERSION, version: kept.version, actions: kept.actions })
    this.kept = kept
    return { snapshot: this.snapshot(), changed: true }
  }

  private apply(change: QuickActionChange): QuickAction[] | undefined {
    const current = this.kept.actions
    if (change.op === 'adopt') {
      // Only into a profile with no list here: the window's list replaces the built-in actions it started with.
      if (this.kept.stored) return undefined
      return readActions(change.actions).filter((action) => !action.projectId).slice(0, QUICK_ACTIONS_MAX)
    }
    if (change.op === 'remove') {
      if (!current.some((action) => action.id === change.id)) return undefined
      return current.filter((action) => action.id !== change.id)
    }
    const action = readQuickAction(change.action)
    if (!action) throw new DomainRpcError('invalid_params', 'This quick action breaks a rule: check its name, kind and content.')
    if (action.projectId) throw new DomainRpcError('invalid_params', 'A project\'s quick action is kept with the project (projects.setSettings).')
    const index = current.findIndex((entry) => entry.id === action.id)
    if (index < 0) {
      if (change.op === 'edit') throw new DomainRpcError('not_found', 'This action was removed.')
      if (current.length >= QUICK_ACTIONS_MAX)
        throw new DomainRpcError('limit_reached', `You already have ${QUICK_ACTIONS_MAX} quick actions for every project. Remove one first.`)
      return [...current, action]
    }
    if (JSON.stringify(current[index]) === JSON.stringify(action)) return undefined
    return current.map((entry, at) => (at === index ? action : entry))
  }

  private load(): Kept {
    const fresh = (): Kept => ({ stored: false, version: 0, actions: builtInQuickActions(new Date(0).toISOString()) })
    try {
      if (!existsSync(this.path)) return fresh()
      const saved = JSON.parse(readFileSync(this.path, 'utf-8')) as Record<string, unknown> | null
      const schemaVersion = saved?.schemaVersion
      if (!saved || !Number.isSafeInteger(schemaVersion) || (schemaVersion as number) < 1 || !Array.isArray(saved.actions))
        throw new Error('quick-actions.json is not a list of quick actions')
      this.readOnly = (schemaVersion as number) > QUICK_ACTIONS_SCHEMA_VERSION
      const version = Number.isSafeInteger(saved.version) && (saved.version as number) >= 0 ? (saved.version as number) : 0
      return { stored: true, version, actions: readActions(saved.actions) }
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
