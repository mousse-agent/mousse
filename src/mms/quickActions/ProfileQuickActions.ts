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

/** The most removed ids kept, newest last: far more than anyone removes, so a removed action never comes back. */
export const REMOVED_KEPT = 100_000

/** The built-in actions as this Mousse has them, shown unless a profile changed or removed them. */
const BUILT_IN_LIST = builtInQuickActions(new Date(0).toISOString())
const BUILT_IN_IDS = new Set(BUILT_IN_LIST.map((action) => action.id))
const BUILT_INS = BUILT_IN_LIST.map(marked)

interface Kept {
  version: number
  /** The profile's own actions, and its changed copies of built-in ones, in the order they came. */
  actions: QuickAction[]
  /** Every id removed here, built-in ones among them: never shown again, and never brought back by a window's list. */
  removed: string[]
}

/**
 * A profile's quick actions for every project, the built-in ones among them, kept by this computer's service in the
 * profile's `quick-actions.json` (`{ schemaVersion, version, removed, actions }`). Windows read and change them here,
 * and other devices read them with the projects' actions (`ProjectManager.sideCardQuickActions`).
 *
 * The built-in actions are not stored: each shows, first, unless the profile keeps a changed copy of it or removed it.
 * Windows kept these actions in their own storage before: each window hands its own list over once (`adopt`), and it
 * is merged by id. An action whose id is kept or removed here is left as it is here; a built-in one the window's list
 * lacks was removed there, and is removed here too unless the profile changed it; every other action is added, beyond
 * the limit too (which holds for adding one). As a merge only adds, a list sent again, or in parts, adds nothing twice.
 * A file from a newer Mousse (a higher schema version) is read but not changed.
 */
export class ProfileQuickActions {
  private kept: Kept
  private readOnly = false

  constructor(private readonly path: string) {
    this.kept = this.load()
  }

  snapshot(): QuickActionsSnapshot {
    return { version: this.kept.version, actions: this.shown().map((action) => ({ ...action })) }
  }

  /** Applies a change; `changed` is false when it changed nothing. */
  change(change: QuickActionChange): { snapshot: QuickActionsSnapshot; changed: boolean } {
    if (this.readOnly) throw new DomainRpcError('read_only', 'These quick actions were saved by a newer Mousse. Update Mousse to change them.')
    const next = this.apply(change)
    if (!next) return { snapshot: this.snapshot(), changed: false }
    const kept: Kept = { version: this.kept.version + 1, ...next }
    atomicWriteJsonSync(this.path, { schemaVersion: QUICK_ACTIONS_SCHEMA_VERSION, version: kept.version, removed: kept.removed, actions: kept.actions })
    this.kept = kept
    return { snapshot: this.snapshot(), changed: true }
  }

  /** The list as shown: the built-in actions not removed (a changed copy in place of one), then the profile's own. */
  private shown(): QuickAction[] {
    const { actions, removed } = this.kept
    const gone = new Set(removed)
    const own = new Map(actions.map((action) => [action.id, action]))
    return [
      ...BUILT_INS.filter((action) => !gone.has(action.id)).map((action) => own.get(action.id) ?? action),
      ...actions.filter((action) => !BUILT_IN_IDS.has(action.id))
    ]
  }

  private apply(change: QuickActionChange): Omit<Kept, 'version'> | undefined {
    const { actions, removed } = this.kept
    if (change.op === 'adopt') {
      const known = new Set([...actions.map((action) => action.id), ...removed])
      const added = readActions(change.actions).filter((action) => !action.projectId && !known.has(action.id) && !sameAsBuiltIn(action))
      const gone = [...new Set(change.removed ?? [])].filter((id) => BUILT_IN_IDS.has(id) && !known.has(id))
      if (!added.length && !gone.length) return undefined
      return { removed: [...removed, ...gone].slice(-REMOVED_KEPT), actions: [...actions, ...added.map(marked)] }
    }
    const shown = this.shown()
    if (change.op === 'remove') {
      if (!shown.some((action) => action.id === change.id)) return undefined
      return {
        removed: [...removed.filter((id) => id !== change.id), change.id].slice(-REMOVED_KEPT),
        actions: actions.filter((action) => action.id !== change.id)
      }
    }
    const read = readQuickAction(change.action)
    if (!read) throw new DomainRpcError('invalid_params', 'This quick action breaks a rule: check its name, kind and content.')
    if (read.projectId) throw new DomainRpcError('invalid_params', 'A project\'s quick action is kept with the project (projects.setSettings).')
    const action = marked(read)
    const current = shown.find((entry) => entry.id === action.id)
    if (!current) {
      if (change.op === 'edit') throw new DomainRpcError('not_found', 'This action was removed.')
      if (shown.length >= QUICK_ACTIONS_MAX)
        throw new DomainRpcError('limit_reached', `You already have ${QUICK_ACTIONS_MAX} quick actions for every project. Remove one first.`)
      return { removed: removed.filter((id) => id !== action.id), actions: [...actions, action] }
    }
    // Saved with nothing a person changes (name, kind, content) changed: nothing changes, so a built-in action stays built in.
    if (sameContent(current, action)) return undefined
    const index = actions.findIndex((entry) => entry.id === action.id)
    return { removed, actions: index < 0 ? [...actions, action] : actions.map((entry, at) => (at === index ? action : entry)) }
  }

  private load(): Kept {
    const fresh = (): Kept => ({ version: 0, actions: [], removed: [] })
    try {
      if (!existsSync(this.path)) return fresh()
      const saved = JSON.parse(readFileSync(this.path, 'utf-8')) as Record<string, unknown> | null
      const schemaVersion = saved?.schemaVersion
      if (!saved || !Number.isSafeInteger(schemaVersion) || (schemaVersion as number) < 1 || !Array.isArray(saved.actions))
        throw new Error('quick-actions.json is not a list of quick actions')
      this.readOnly = (schemaVersion as number) > QUICK_ACTIONS_SCHEMA_VERSION
      const version = Number.isSafeInteger(saved.version) && (saved.version as number) >= 0 ? (saved.version as number) : 0
      const removed = Array.isArray(saved.removed) ? saved.removed.filter((id): id is string => typeof id === 'string' && id.length <= 256).slice(-REMOVED_KEPT) : []
      return { version, actions: readActions(saved.actions).filter((action) => !action.projectId).map(marked), removed }
    } catch (error) {
      quarantineUnreadableFileSync(this.path, error)
      return fresh()
    }
  }
}

/** Built in exactly when its id is a built-in action's. */
function marked(action: QuickAction): QuickAction {
  const { isBuiltIn: _isBuiltIn, ...rest } = action
  return BUILT_IN_IDS.has(action.id) ? { ...rest, isBuiltIn: true } : rest
}

/** Whether two actions say the same: name, kind and content (their times aside). */
function sameContent(one: QuickAction, other: QuickAction): boolean {
  return one.label === other.label && one.kind === other.kind && one.payload === other.payload
}

/** A window's copy of a built-in action it never changed: it stays built in, so it is not kept as a change. */
function sameAsBuiltIn(action: QuickAction): boolean {
  const builtIn = BUILT_INS.find((entry) => entry.id === action.id)
  return !!builtIn && sameContent(builtIn, action)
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
