import {
  CONTEXT_DRAFT_CATEGORY,
  type CacheObservation,
  type ContextMeasurement,
  type ContextUsageSnapshot,
  type ThreadContextState
} from '../../shared/types'

export const MESSAGE_OVERHEAD = 4

export function estimateTokens(text: string): number {
  const normalized = text.trim()
  if (!normalized) return 0
  return Math.ceil(normalized.length / 4)
}

export const CONTEXT_CATEGORY_COLORS = {
  systemPrompt: '#6b7280', mcpTools: '#f59e0b', otherTools: '#ec4899',
  conversation: '#06b6d4', thinking: '#3b82f6', toolData: '#14b8a6',
  summary: '#f97316', draft: '#8b5cf6', cacheRead: '#22c55e', newMessages: '#818cf8'
} as const

/** The measured request's parts in the gauge's breakdown. */
export const CONTEXT_CACHE_READ_CATEGORY = 'Read from cache'
export const CONTEXT_CACHE_WRITE_CATEGORY = 'Written to cache'
export const CONTEXT_UNCACHED_CATEGORY = 'Sent uncached'

export interface ComputeContextUsageParams {
  draftInput: string
  contextLimit: number
  modelName: string | null
  measurement: { input: number; cacheRead: number; cacheWrite: number } | null
}

export function computeContextUsage(params: ComputeContextUsageParams): ContextUsageSnapshot {
  const { draftInput, contextLimit, modelName, measurement } = params
  const draftTokens = draftInput.trim() ? estimateTokens(draftInput.trim()) + MESSAGE_OVERHEAD : 0
  const hasMeasurement = measurement !== null &&
    measurement.input + measurement.cacheRead + measurement.cacheWrite > 0
  const categories: ContextUsageSnapshot['categories'] = []

  let request: ContextUsageSnapshot['request']
  if (hasMeasurement) {
    const read = Math.max(0, measurement.cacheRead)
    const written = Math.max(0, measurement.cacheWrite)
    const uncached = Math.max(0, measurement.input)
    request = { cached: read, uncached: written + uncached }
    if (read) categories.push({ label: CONTEXT_CACHE_READ_CATEGORY, color: CONTEXT_CATEGORY_COLORS.cacheRead, tokens: read })
    if (written) categories.push({ label: CONTEXT_CACHE_WRITE_CATEGORY, color: CONTEXT_CATEGORY_COLORS.mcpTools, tokens: written })
    if (uncached) categories.push({ label: CONTEXT_UNCACHED_CATEGORY, color: CONTEXT_CATEGORY_COLORS.conversation, tokens: uncached })
  }
  if (draftTokens) categories.push({ label: CONTEXT_DRAFT_CATEGORY, color: CONTEXT_CATEGORY_COLORS.draft, tokens: draftTokens })
  const used = categories.reduce((sum, category) => sum + category.tokens, 0)
  // An unknown window stays 0 (and the share 0), never a guessed capacity: the ring then shows nothing.
  const limit = contextLimit > 0 ? contextLimit : 0
  return {
    percent: limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0,
    used,
    limit,
    modelName,
    source: hasMeasurement ? 'measured' : 'estimated',
    categories,
    ...(request ? { request } : {})
  }
}

export function isContextMeasurement(value: unknown): value is ContextMeasurement {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  if (record.kind === 'unknown') return true
  if (record.kind !== 'reported') return false
  return typeof record.provider === 'string' &&
    typeof record.selectedModel === 'string' &&
    typeof record.modelName === 'string' &&
    typeof record.input === 'number' && Number.isFinite(record.input) && record.input >= 0 &&
    typeof record.cacheRead === 'number' && Number.isFinite(record.cacheRead) && record.cacheRead >= 0 &&
    typeof record.cacheWrite === 'number' && Number.isFinite(record.cacheWrite) && record.cacheWrite >= 0 &&
    (record.contextWindow === undefined || (typeof record.contextWindow === 'number' && Number.isFinite(record.contextWindow) && record.contextWindow > 0)) &&
    (record.instanceId === undefined || typeof record.instanceId === 'string') &&
    (record.headEntryId === null || typeof record.headEntryId === 'string')
}

export function isCacheObservation(value: unknown): value is CacheObservation {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  if (record.kind === 'unknown') return true
  if (record.kind !== 'last_request' && record.kind !== 'expiry') return false
  const validCommon = typeof record.instanceId === 'string' &&
    typeof record.modelKey === 'string' &&
    typeof record.lastRequestAt === 'number' && Number.isFinite(record.lastRequestAt) && record.lastRequestAt > 0 &&
    (record.headEntryId === null || typeof record.headEntryId === 'string')
  if (!validCommon) return false
  if (record.kind === 'expiry') {
    return typeof record.ttlMs === 'number' && Number.isFinite(record.ttlMs) && record.ttlMs > 0
  }
  return true
}

export function normalizeContextState(value: unknown): { measurement: ContextMeasurement; cache: CacheObservation } {
  const record = value && typeof value === 'object' ? (value as Partial<ThreadContextState>) : undefined
  return {
    measurement: isContextMeasurement(record?.measurement) ? record!.measurement : { kind: 'unknown' },
    cache: isCacheObservation(record?.cache) ? record!.cache : { kind: 'unknown' }
  }
}

export function nextCacheObservation(
  previous: CacheObservation,
  turn: { instanceId: string; modelKey: string; at: number; ttlMs?: number; headEntryId: string | null }
): CacheObservation {
  const sameTarget = previous.kind === 'expiry' &&
    previous.instanceId === turn.instanceId &&
    previous.modelKey === turn.modelKey
  const ttlMs = turn.ttlMs && turn.ttlMs > 0
    ? Math.max(turn.ttlMs, sameTarget ? previous.ttlMs : 0)
    : sameTarget ? previous.ttlMs : undefined
  if (ttlMs && ttlMs > 0) {
    return {
      kind: 'expiry',
      instanceId: turn.instanceId,
      modelKey: turn.modelKey,
      lastRequestAt: turn.at,
      ttlMs,
      headEntryId: turn.headEntryId
    }
  }
  return {
    kind: 'last_request',
    instanceId: turn.instanceId,
    modelKey: turn.modelKey,
    lastRequestAt: turn.at,
    headEntryId: turn.headEntryId
  }
}
