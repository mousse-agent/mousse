import type { BrowserAction, BrowserObservation } from '../../shared/browser/types'

/**
 * Shared by the managed and the in-app sessions: how a repeated action is told apart from progress, and which
 * navigations keep their document.
 */

/** What the agent can see of a page, to tell an action that changed it from one that did not (`no_progress`). */
export function progressSignature(observation: BrowserObservation): string {
  const elements = observation.elements.map((element) => [element.role, element.name, element.text, element.states.join(',')].join('\u0001')).join('\u0002')
  let hash = 2166136261
  for (let index = 0; index < elements.length; index += 1) hash = Math.imul(hash ^ elements.charCodeAt(index), 16777619) >>> 0
  return [observation.url, observation.title, observation.viewport.scrollX, observation.viewport.scrollY, observation.elements.length, hash].join('|')
}

/** The parts of an action that make it a different action: the same type with another URL, key or text is not a repeat. */
export function actionFingerprint(action: BrowserAction): string {
  const fields = action as unknown as Record<string, unknown>
  const pick: Record<string, unknown> = { type: action.type }
  for (const key of ['target', 'from', 'to', 'url', 'key', 'text', 'deltaX', 'deltaY', 'values', 'checked', 'button', 'accept', 'promptText']) {
    if (fields[key] !== undefined) pick[key] = fields[key]
  }
  return JSON.stringify(pick)
}

/** Two URLs of the same document: they differ at most by their `#fragment`. */
export function sameDocumentUrl(from: string, to: string): boolean {
  try {
    const a = new URL(from)
    const b = new URL(to)
    if (!b.hash) return false
    a.hash = ''
    b.hash = ''
    return a.href === b.href
  } catch {
    return false
  }
}

/** The error code an action that may have taken effect reports: what actually stopped it. */
export function unknownEffectCode(error: unknown): 'cancelled' | 'timeout' | 'worker_disconnected' | 'human_controlled' {
  const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined
  if (code === 'cancelled' || code === 'timeout' || code === 'human_controlled') return code
  return 'worker_disconnected'
}

/** Message of the `no_progress` refusal. */
export const NO_PROGRESS_MESSAGE = 'Repeated browser action made no observable progress; refresh or request human takeover'

/**
 * Counts the same action repeated while the page stays as it was. An action that differs (another URL, key, text,
 * target) or that changed what the page shows starts the count again.
 */
export class RepeatedActionTracker {
  private lastAction = ''
  private lastPage = ''
  private count = 0

  /** Records an action and the page after it; true when it is the fourth or later identical action that changed nothing. */
  record(action: BrowserAction, after: BrowserObservation): boolean {
    const fingerprint = actionFingerprint(action)
    const page = progressSignature(after)
    this.count = fingerprint === this.lastAction && page === this.lastPage ? this.count + 1 : 1
    this.lastAction = fingerprint
    this.lastPage = page
    return this.count > 3
  }
}
