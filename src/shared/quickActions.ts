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

/** What `quickActions.list` answers: the actions a thread's (or a project's) side card shows on this computer. */
export interface SideCardQuickActions {
  actions: QuickAction[]
  /**
   * Whether a window's own actions (those for every project, the built-in ones among them) are in the list. A window
   * sends them whenever they change (`quickActions.setWindowCopy`); until one has, only the projects' actions are.
   */
  windowCopy: boolean
}

/**
 * A window's copy goes in numbered parts (`quickActions.setWindowCopy`), each well within a request's 512 KiB: at most
 * this many bytes of JSON and this many actions. A copy has at most `WINDOW_COPY_PARTS_MAX` parts (16 MiB, more than a
 * window's storage holds).
 */
export const WINDOW_COPY_PART_BYTES = 256 * 1024
export const WINDOW_COPY_PART_ACTIONS = 500
export const WINDOW_COPY_PARTS_MAX = 64

/**
 * The most actions a window keeps for itself (those for every project). Any list this long fits in one copy: an action
 * is at most about 25 KB of JSON (a 4000-character payload of characters JSON escapes takes six bytes each), so every
 * part holds at least ten, and 600 take at most 60 of the 64 parts.
 */
export const WINDOW_QUICK_ACTIONS_MAX = 600

/**
 * A window's actions split into the parts of one copy, in order: each at most `WINDOW_COPY_PART_ACTIONS` actions and
 * `WINDOW_COPY_PART_BYTES` of JSON. One action is always far smaller than a part. An empty list is one empty part.
 */
export function windowCopyParts(actions: readonly QuickAction[]): QuickAction[][] {
  const parts: QuickAction[][] = [[]]
  let bytes = 2
  for (const action of actions) {
    const size = new TextEncoder().encode(JSON.stringify(action)).length + 1
    const last = parts[parts.length - 1]!
    if (last.length && (last.length >= WINDOW_COPY_PART_ACTIONS || bytes + size > WINDOW_COPY_PART_BYTES)) {
      parts.push([action])
      bytes = 2 + size
    } else {
      last.push(action)
      bytes += size
    }
  }
  return parts
}

/**
 * An action as a window keeps it, checked as a project's action is, with the project it was made for (an action not
 * yet moved to its project) and whether it is built in. Undefined when it breaks a rule.
 */
export function readWindowQuickAction(raw: unknown): QuickAction | undefined {
  const action = readProjectQuickAction(raw)
  if (!action) return undefined
  const { isBuiltIn, projectId } = raw as Record<string, unknown>
  if (projectId !== undefined && (typeof projectId !== 'string' || !projectId || projectId.length > 256)) return undefined
  return { ...action, ...(isBuiltIn === true ? { isBuiltIn: true } : {}), ...(typeof projectId === 'string' ? { projectId } : {}) }
}

/**
 * A window's own actions and the projects' actions as one list, as the side card lists them: the window's first, then
 * each project's. A project's copy of an action replaces the window's (one the window has not finished moving there).
 * Without project actions the window's own list comes back as it is.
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
