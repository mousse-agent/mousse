import { isPermissionMode, type PermissionMode } from '../../shared/permissionMode'
import type { ModelOverride } from '../../shared/providerInstances'

/** The model and permission mode last picked in a composer on one computer. */
export interface NewThreadPick {
  model?: ModelOverride
  permissionMode?: PermissionMode
}

/**
 * What a new chat starts with when nothing more specific says otherwise (a pick in that chat, or its project's own
 * choice): the last picks made for each computer (`HERE` for this one, else its node id), and the latest pick made on
 * any of them, for a computer nothing was picked for yet.
 */
export interface NewThreadPicks {
  byComputer: Record<string, NewThreadPick>
  latest: NewThreadPick
}

export const HERE_PICKS = 'here'

export const EMPTY_NEW_THREAD_PICKS: NewThreadPicks = { byComputer: {}, latest: {} }

const computerKey = (node: string | undefined): string => node ?? HERE_PICKS

/** The picks with `pick` recorded as the latest for `node` (none: this computer). */
export function withNewThreadPick(picks: NewThreadPicks, node: string | undefined, pick: NewThreadPick): NewThreadPicks {
  const key = computerKey(node)
  return {
    byComputer: { ...picks.byComputer, [key]: { ...picks.byComputer[key], ...pick } },
    latest: { ...picks.latest, ...pick }
  }
}

/**
 * What a new chat on `node` (none: this computer) starts with: each field as last picked for that computer, else as
 * last picked anywhere. A model another computer does not offer is the caller's to drop.
 */
export function newThreadPickFor(picks: NewThreadPicks, node: string | undefined): NewThreadPick {
  const own = picks.byComputer[computerKey(node)]
  const model = own?.model ?? picks.latest.model
  const permissionMode = own?.permissionMode ?? picks.latest.permissionMode
  return { ...(model ? { model } : {}), ...(permissionMode ? { permissionMode } : {}) }
}

function readModel(value: unknown): ModelOverride | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { llmProvider, model, instanceId, effort, name } = value as Record<string, unknown>
  if (typeof instanceId !== 'string' || !instanceId.trim() || typeof llmProvider !== 'string' || typeof model !== 'string' || !model) return undefined
  return {
    llmProvider,
    model,
    instanceId,
    ...(typeof effort === 'string' ? { effort } : {}),
    ...(typeof name === 'string' ? { name } : {})
  }
}

function readPick(value: unknown): NewThreadPick {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const { model, permissionMode } = value as Record<string, unknown>
  const read = readModel(model)
  return { ...(read ? { model: read } : {}), ...(isPermissionMode(permissionMode) ? { permissionMode } : {}) }
}

/** Saved picks as read back from storage; anything malformed is dropped. */
export function readNewThreadPicks(value: unknown): NewThreadPicks {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return EMPTY_NEW_THREAD_PICKS
  const { byComputer, latest } = value as Record<string, unknown>
  const computers: Record<string, NewThreadPick> = {}
  if (byComputer && typeof byComputer === 'object' && !Array.isArray(byComputer)) {
    for (const [key, pick] of Object.entries(byComputer)) computers[key] = readPick(pick)
  }
  return { byComputer: computers, latest: readPick(latest) }
}
