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
