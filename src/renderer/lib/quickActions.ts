import { profilePreferenceKey } from './profilePreferences'

import { isValidQuickActionKind, type QuickAction, type QuickActionKind } from '../../shared/quickActions'
export { QUICK_ACTION_KINDS, validateQuickAction } from '../../shared/quickActions'
export type { QuickAction, QuickActionKind } from '../../shared/quickActions'

export function quickActionKindLabel(kind: QuickActionKind): string {
  if (kind === 'send-new-chat') return 'New thread + send'
  if (kind === 'bash') return 'Run command'
  return 'Send here'
}

function now(): string {
  return new Date().toISOString()
}

function makeId(): string {
  try {
    return crypto.randomUUID()
  } catch {
    return `qa-${Date.now()}-${Math.floor(Math.random() * 1e9)}`
  }
}

export function createQuickAction(input: {
  label: string
  kind: QuickActionKind
  payload: string
  isBuiltIn?: boolean
  projectId?: string
}): QuickAction {
  const timestamp = now()
  return {
    id: makeId(),
    label: input.label.trim(),
    kind: input.kind,
    payload: input.payload,
    isBuiltIn: input.isBuiltIn,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    createdAt: timestamp,
    updatedAt: timestamp
  }
}

export function getDefaultSeed(): QuickAction[] {
  const timestamp = now()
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
 * Validate an action from any source (localStorage, agent-created payloads).
 * Returns null for anything malformed — never throws.
 */
export function sanitizeQuickAction(raw: unknown): QuickAction | null {
  if (!raw || typeof raw !== 'object') return null
  const candidate = raw as Partial<QuickAction>
  if (typeof candidate.label !== 'string' || !candidate.label.trim()) return null
  if (typeof candidate.payload !== 'string' || !candidate.payload.trim()) return null
  if (!isValidQuickActionKind(candidate.kind)) return null
  const timestamp = now()
  return {
    id: typeof candidate.id === 'string' && candidate.id ? candidate.id : makeId(),
    label: candidate.label.trim().slice(0, 60),
    kind: candidate.kind,
    payload: candidate.payload.slice(0, 4000),
    isBuiltIn: candidate.isBuiltIn === true,
    ...(typeof candidate.projectId === 'string' && candidate.projectId ? { projectId: candidate.projectId } : {}),
    createdAt: typeof candidate.createdAt === 'string' ? candidate.createdAt : timestamp,
    updatedAt: typeof candidate.updatedAt === 'string' ? candidate.updatedAt : timestamp
  }
}

export function loadQuickActions(profileId: string): QuickAction[] {
  try {
    const raw = localStorage.getItem(profilePreferenceKey(profileId, 'quickActions.v1'))
    if (!raw) {
      const seed = getDefaultSeed()
      saveQuickActions(seed, profileId)
      return seed
    }
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) {
      const seed = getDefaultSeed()
      saveQuickActions(seed, profileId)
      return seed
    }
    const actions = parsed
      .map(sanitizeQuickAction)
      .filter((action): action is QuickAction => action !== null)
    if (actions.length === 0 && parsed.length > 0) {
      // Storage held only invalid entries — reset to seed rather than empty.
      const seed = getDefaultSeed()
      saveQuickActions(seed, profileId)
      return seed
    }
    return actions
  } catch {
    return getDefaultSeed()
  }
}

export function saveQuickActions(actions: QuickAction[], profileId: string): void {
  try {
    localStorage.setItem(profilePreferenceKey(profileId, 'quickActions.v1'), JSON.stringify(actions))
  } catch {
    /* ignore quota / private mode */
  }
}
