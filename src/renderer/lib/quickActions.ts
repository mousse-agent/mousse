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

/**
 * The list this window kept in its own storage before this computer's service kept the actions for every project:
 * those, and older entries made for a project not yet moved there. Null when there is none (or it is unreadable).
 * An entry stored without an id gets one made from what it says, the same on every read, so handing the list over
 * again never adds it twice.
 */
export function readStoredQuickActions(profileId: string): QuickAction[] | null {
  try {
    const raw = localStorage.getItem(profilePreferenceKey(profileId, 'quickActions.v1'))
    if (!raw) return null
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return null
    const seen = new Map<string, number>()
    const actions = parsed.flatMap((entry: unknown) => {
      const action = sanitizeQuickAction(entry)
      if (!action) return []
      const own = (entry as { id?: unknown }).id
      if (typeof own === 'string' && own) return [action]
      const content = JSON.stringify([action.label, action.kind, action.payload, action.projectId ?? ''])
      const count = (seen.get(content) ?? 0) + 1
      seen.set(content, count)
      return [{ ...action, id: `qa-stored-${contentHash(content)}${count > 1 ? `-${count}` : ''}` }]
    })
    // Only broken entries: this window read that as the built-in actions, as it does no list.
    if (!actions.length && parsed.length) return null
    return actions
  } catch {
    return null
  }
}

/** A short hash of `text` that is the same on every run (two 32-bit FNV-1a hashes); not for anything secret. */
function contentHash(text: string): string {
  let first = 0x811c9dc5
  let second = 0x01000193 ^ text.length
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    first = Math.imul(first ^ code, 0x01000193)
    second = Math.imul(second ^ code, 0x5bd1e995)
  }
  return (first >>> 0).toString(16).padStart(8, '0') + (second >>> 0).toString(16).padStart(8, '0')
}

/** Where an installation from before profiles kept this list; the profile menu copies it to the default profile. */
const PRE_PROFILE_KEY = 'mousse.quickActions.v1'

/**
 * Whether the list may still sit under the key from before profiles, not yet copied to this profile's key: the
 * profile has no list of its own, and that key holds one.
 */
export function preProfileQuickActionsWaiting(profileId: string): boolean {
  try {
    return localStorage.getItem(profilePreferenceKey(profileId, 'quickActions.v1')) === null && localStorage.getItem(PRE_PROFILE_KEY) !== null
  } catch {
    return false
  }
}

/** Whether this window has handed its own list to the service for the profile; then it keeps only older project entries. */
export function quickActionsMoved(profileId: string): boolean {
  try {
    return localStorage.getItem(profilePreferenceKey(profileId, 'quickActions.movedToService')) === '1'
  } catch {
    return false
  }
}

/** Records that the list was handed over; false when storage refused it (full, say). */
export function markQuickActionsMoved(profileId: string): boolean {
  try {
    localStorage.setItem(profilePreferenceKey(profileId, 'quickActions.movedToService'), '1')
    return true
  } catch {
    return false
  }
}

export function saveQuickActions(actions: QuickAction[], profileId: string): void {
  try {
    localStorage.setItem(profilePreferenceKey(profileId, 'quickActions.v1'), JSON.stringify(actions))
  } catch {
    /* ignore quota / private mode */
  }
}
