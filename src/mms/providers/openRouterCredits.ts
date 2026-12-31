import type { ApiUsage, ApiReading, ProviderUsage, UsageCredit, UsageProblem } from '../../shared/providerAuth'
import type { CreditsFetch } from './vercelGatewayCredits'

/**
 * OpenRouter credits (`GET /api/v1/credits`) and optional per-key cap (`GET /api/v1/key`):
 * account prepaid balance lives on `/credits` (`total_credits - total_usage`); standard keys have
 * `limit: null` on `/key`, so `/key` only overrides/augments when a numeric per-key cap is set.
 * Read only; the key goes only to OpenRouter's endpoints and is never logged or redirected.
 */
export const OPENROUTER_CREDITS_URL = 'https://openrouter.ai/api/v1/credits'
export const OPENROUTER_KEY_URL = 'https://openrouter.ai/api/v1/key'
export const OPENROUTER_TIMEOUT_MS = 8_000
const MAX_BODY_BYTES = 64 * 1024

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function parseData(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const root = value as Record<string, unknown>
  const data = root.data
  return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : root
}

/** Account balance and spend from `GET /api/v1/credits`. */
export function parseOpenRouterCredits(value: unknown): UsageCredit | undefined {
  const data = parseData(value)
  if (!data) return undefined
  const totalCredits = finiteNumber(data.total_credits)
  const totalUsage = finiteNumber(data.total_usage)
  if (totalCredits === undefined || totalUsage === undefined) return undefined
  return { balanceUsd: totalCredits - totalUsage, usedUsd: totalUsage }
}

function interval(value: unknown): string {
  return value === 'daily' || value === 'weekly' || value === 'monthly' ? ', ' + value : ''
}

/** Whose spending each of OpenRouter's budget layers counts. */
const BUDGETS: Record<string, string> = {
  workspace_default_member: 'Member budget', workspace_default_key: 'Key budget', member: 'Member budget',
  api_key: 'Key budget', workspace: 'Workspace budget', key_limit: 'Key cap'
}

function budgets(data: Record<string, unknown>): ApiReading[] {
  const result: ApiReading[] = []
  for (const budget of Array.isArray(data.budgets) && data.budgets.length ? data.budgets : [data.effective_budget]) {
    if (!Object.hasOwn(BUDGETS, String(budget?.scope))) continue
    const limit = finiteNumber(budget.limit_usd)
    if (limit === undefined || limit < 0) continue
    const used = finiteNumber(budget.spend_usd)
    const left = finiteNumber(budget.remaining_usd)
    const reset = typeof budget.resets_at === 'string' ? Date.parse(budget.resets_at) : NaN
    const name = BUDGETS[budget.scope]!
    result.push({
      label: name + interval(budget.reset_interval), limit,
      ...(used !== undefined ? { used } : {}),
      ...(left !== undefined ? { left } : {}),
      ...(Number.isFinite(reset) ? { resetsAt: new Date(reset).toISOString() } : {})
    })
  }
  return result
}

export type OpenRouterCreditsUsage = Pick<ProviderUsage, 'status' | 'windows' | 'message' | 'credit' | 'problem' | 'apiUsage'>

async function fetchJson(
  fetchImpl: CreditsFetch,
  url: string,
  apiKey: string,
  timeoutMs: number
): Promise<{ status: number; body: unknown } | undefined> {
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      // Keep the stored API key on OpenRouter only; never follow redirects.
      redirect: 'error'
    })
    let body: unknown
    try {
      const text = await response.text()
      body = text.length > MAX_BODY_BYTES ? undefined : JSON.parse(text)
    } catch {
      body = undefined
    }
    return { status: response.status, body }
  } catch {
    return undefined
  }
}

/** Reads OpenRouter's account credit balance, using the per-key cap when one is configured. */
export async function readOpenRouterCredits(
  apiKey: string,
  options: { fetch?: CreditsFetch; timeoutMs?: number } = {}
): Promise<OpenRouterCreditsUsage> {
  const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as CreditsFetch)
  const timeoutMs = options.timeoutMs ?? OPENROUTER_TIMEOUT_MS
  const failed = (message: string, problem: UsageProblem = 'unavailable'): OpenRouterCreditsUsage => ({ status: 'error', windows: [], message, problem })

  const [creditsRes, keyRes] = await Promise.all([
    fetchJson(fetchImpl, OPENROUTER_CREDITS_URL, apiKey, timeoutMs),
    fetchJson(fetchImpl, OPENROUTER_KEY_URL, apiKey, timeoutMs)
  ])

  const account = creditsRes?.status === 200 ? parseOpenRouterCredits(creditsRes.body) : undefined
  const data = keyRes?.status === 200 ? parseData(keyRes.body) : undefined
  const used = finiteNumber(data?.usage)
  const limit = finiteNumber(data?.limit)
  const remaining = finiteNumber(data?.limit_remaining)
  const readings = data ? budgets(data) : []
  if (!account && used === undefined && limit === undefined && !readings.length) {
    if (keyRes?.status === 401) return failed('Key rejected', 'key_rejected')
    if (creditsRes?.status === 429 || keyRes?.status === 429) return failed('Rate limited')
    if (keyRes?.status === 403) return failed('Key usage permission required')
    return failed(!creditsRes && !keyRes ? 'Not reachable' : 'No balance reported')
  }
  const apiUsage: ApiUsage = { unit: 'USD', readings }
  // Lifetime usage cannot be subtracted from a recurring cap. Prefer the counted window from budgets.
  if (limit !== undefined && limit >= 0 && !readings.some(r => r.label.startsWith('Key cap'))) {
    const left = remaining ?? (data?.limit_reset === null && data.include_byok_in_limit === false && used !== undefined ? Math.max(0, limit - used) : undefined)
    readings.unshift({ label: 'Key cap' + interval(data?.limit_reset), limit,
      ...(left !== undefined ? { left, used: limit - left } : { note: 'Amount left unknown' }) })
  }
  const cap = readings.find(r => r.label.startsWith('Key cap'))
  if (used !== undefined) apiUsage.counter = { scope: 'Key', used }
  else readings.push({ label: 'Key use', note: keyRes?.status === 403 ? 'Not allowed for this key' : 'Unavailable' })
  readings.push({ label: 'Account balance', ...(account ? { left: account.balanceUsd } : { note: creditsRes?.status === 403 ? 'Needs an admin’s key' : 'Unavailable' }) })
  const credit = cap?.left !== undefined && cap.limit !== undefined
    ? { balanceUsd: cap.left, limitUsd: cap.limit, ...(cap.used !== undefined ? { usedUsd: cap.used } : {}) }
    : account
  return { status: 'available', windows: [], apiUsage, ...(credit ? { credit } : {}) }
}
