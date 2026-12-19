import type { QuickAction, QuickActionKind } from '../../shared/quickActions'
export { QUICK_ACTION_KINDS, validateQuickAction } from '../../shared/quickActions'
export type { QuickAction, QuickActionKind } from '../../shared/quickActions'

export function quickActionKindLabel(kind: QuickActionKind): string {
  if (kind === 'send-new-chat') return 'New thread + send'
  if (kind === 'bash') return 'Run command'
  return 'Send here'
}

export function createQuickAction(input: {
  label: string
  kind: QuickActionKind
  payload: string
  isBuiltIn?: boolean
  projectId?: string
}): QuickAction {
  const timestamp = new Date().toISOString()
  return {
    id: crypto.randomUUID(),
    label: input.label.trim(),
    kind: input.kind,
    payload: input.payload,
    isBuiltIn: input.isBuiltIn,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    createdAt: timestamp,
    updatedAt: timestamp
  }
}
