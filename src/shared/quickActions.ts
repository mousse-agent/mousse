export type QuickActionKind = 'send-current' | 'send-new-chat' | 'bash'

export interface QuickAction {
  id: string
  label: string
  kind: QuickActionKind
  payload: string
  isBuiltIn?: boolean
  projectId?: string
  createdAt: string
  updatedAt: string
}

export type ProjectQuickAction = Omit<QuickAction, 'isBuiltIn' | 'projectId'>
export type ProjectQuickActionChange =
  | { op: 'save' | 'edit' | 'import'; action: ProjectQuickAction }
  | { op: 'remove'; id: string }

export interface ProjectQuickActionsSnapshot {
  version: number
  actions: ProjectQuickAction[]
}

export interface ProjectQuickActions extends ProjectQuickActionsSnapshot {
  imported: string[]
}

export const QUICK_ACTION_KINDS: readonly QuickActionKind[] = ['send-current', 'send-new-chat', 'bash']

export function isValidQuickActionKind(value: unknown): value is QuickActionKind {
  return value === 'send-current' || value === 'send-new-chat' || value === 'bash'
}

export function isQuickActionId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,110}$/.test(value)
}

export function readProjectQuickAction(raw: unknown): ProjectQuickAction | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const { id, label, kind, payload, createdAt, updatedAt } = raw as Record<string, unknown>
  if (!isQuickActionId(id) || typeof label !== 'string' || typeof payload !== 'string' || !isValidQuickActionKind(kind) ||
      typeof createdAt !== 'string' || createdAt.length > 64 || typeof updatedAt !== 'string' || updatedAt.length > 64 ||
      validateQuickAction({ label, kind, payload })) return undefined
  return { id, label: label.trim(), kind, payload, createdAt, updatedAt }
}

export function validateQuickAction(input: {
  label: string
  kind: unknown
  payload: string
}): string | undefined {
  if (!input.label.trim()) return 'Give the action a name.'
  if (input.label.trim().length > 60) return 'Name must be 60 characters or fewer.'
  if (!isValidQuickActionKind(input.kind)) return 'Pick an action type.'
  if (!input.payload.trim()) {
    return input.kind === 'bash' ? 'Enter a shell command.' : 'Enter the message to send.'
  }
  if (input.payload.length > 4000) return 'Content must be 4000 characters or fewer.'
  return undefined
}

/** The most actions a profile keeps for every project. */
export const QUICK_ACTIONS_MAX = 600

/**
 * The actions for every project that come with Mousse. This computer's service does not store them: each shows unless
 * the profile changed or removed it.
 */
export function builtInQuickActions(timestamp: string): QuickAction[] {
  return [
    {
      id: 'built-in-commit-push',
      label: 'Commit and push',
      kind: 'send-current',
      payload: 'Commit and push your changes feature wise',
      isBuiltIn: true,
      createdAt: timestamp,
      updatedAt: timestamp
    }
  ]
}

/**
 * An action as the service keeps it, checked as a project's action is, with whether it is built in and the project it
 * was made for (a window's older entry, not yet moved to its project). Undefined when it breaks a rule.
 */
export function readQuickAction(raw: unknown): QuickAction | undefined {
  const action = readProjectQuickAction(raw)
  if (!action) return undefined
  const { isBuiltIn, projectId } = raw as Record<string, unknown>
  if (projectId !== undefined && (typeof projectId !== 'string' || !projectId || projectId.length > 256)) return undefined
  return { ...action, ...(isBuiltIn === true ? { isBuiltIn: true } : {}), ...(typeof projectId === 'string' ? { projectId } : {}) }
}

/** A profile's actions for every project, as this computer's service keeps them; `version` grows with each change. */
export interface QuickActionsSnapshot {
  version: number
  actions: QuickAction[]
}

/**
 * A change to a profile's actions for every project (`quickActions.change`). `adopt` hands the service the list a
 * window kept in its own storage before the service kept it, merged in by id; `removed` names the built-in actions that
 * list lacks (removed there). A merge only adds, so a list too long for one request goes in parts, and one sent again
 * adds nothing twice.
 */
export type QuickActionChange =
  | { op: 'save' | 'edit'; action: QuickAction }
  | { op: 'remove'; id: string }
  | { op: 'adopt'; actions: QuickAction[]; removed?: string[] }

/** What `quickActions.list` answers: the actions a thread's (or a project's) side card shows on this computer. */
export interface SideCardQuickActions {
  actions: QuickAction[]
}

/**
 * The actions for every project and the projects' actions as one list, as the side card lists them: those for every
 * project first, then each project's. A project's copy of an action replaces a window's older entry made for it.
 */
export function combineQuickActions(own: QuickAction[], shared: Readonly<Record<string, readonly ProjectQuickAction[]>>): QuickAction[] {
  const fromProjects = Object.entries(shared).flatMap(([projectId, actions]) => actions.map((action) => ({ ...action, projectId })))
  if (fromProjects.length === 0) return own
  const keys = new Set(fromProjects.map((action) => JSON.stringify([action.projectId, action.id])))
  return [...own.filter((action) => !keys.has(JSON.stringify([action.projectId, action.id]))), ...fromProjects]
}

/**
 * The actions a thread's side card shows: those for every project, and those of the projects in its project's group
 * (`projectGroupIds`). A thread with no project shows only those for every project.
 */
export function quickActionsForProject(actions: readonly QuickAction[], projectId: string | undefined, groupOf: ReadonlyMap<string, string>): QuickAction[] {
  const groupId = projectId ? groupOf.get(projectId) ?? projectId : undefined
  return actions.filter((action) => !action.projectId || (groupId !== undefined && (groupOf.get(action.projectId) ?? action.projectId) === groupId))
}
