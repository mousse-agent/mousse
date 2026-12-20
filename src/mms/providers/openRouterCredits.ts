import type { ProviderUsage, UsageCredit, UsageProblem } from '../../shared/providerAuth'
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
  const balance = Math.max(0, totalCredits - totalUsage)
  return {
    balanceUsd: balance,
    ...(totalUsage >= 0 ? { usedUsd: totalUsage } : {}),
    ...(totalCredits > 0 ? { limitUsd: totalCredits } : {})
  }
}

/** Per-key spend cap from `GET /api/v1/key`, only when `limit` is a finite positive number. */
export function parseOpenRouterKeyLimit(value: unknown): UsageCredit | undefined {
  const data = parseData(value)
  if (!data) return undefined
  const limit = finiteNumber(data.limit)
  if (limit === undefined || limit <= 0) return undefined
  const remaining = finiteNumber(data.limit_remaining)
  const usage = finiteNumber(data.usage)
  const balance = remaining !== undefined ? Math.max(0, remaining) : usage !== undefined ? Math.max(0, limit - usage) : undefined
  if (balance === undefined) return undefined
  return {
    balanceUsd: balance,
    ...(usage !== undefined && usage >= 0 ? { usedUsd: usage } : {}),
    limitUsd: limit
  }
}

export type OpenRouterCreditsUsage = Pick<ProviderUsage, 'status' | 'windows' | 'message' | 'credit' | 'problem'>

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

  if (!creditsRes && !keyRes) return failed('Not reachable')
  if (creditsRes?.status === 401 || creditsRes?.status === 403 || keyRes?.status === 401 || keyRes?.status === 403) {
    return failed('Key rejected', 'key_rejected')
  }
  if (creditsRes?.status === 429 && (!keyRes || keyRes.status === 429)) {
    return failed('Rate limited')
  }

  const keyLimit = keyRes && keyRes.status >= 200 && keyRes.status < 300 ? parseOpenRouterKeyLimit(keyRes.body) : undefined
  const accountCredit = creditsRes && creditsRes.status >= 200 && creditsRes.status < 300 ? parseOpenRouterCredits(creditsRes.body) : undefined
  // Prefer a configured per-key cap when present (it is the tighter limit for this key), else account balance.
  const credit = keyLimit ?? accountCredit
  if (credit) return { status: 'available', windows: [], credit }
  if (creditsRes?.status === 429 || keyRes?.status === 429) return failed('Rate limited')
  if ((creditsRes && creditsRes.status >= 200 && creditsRes.status < 300) || (keyRes && keyRes.status >= 200 && keyRes.status < 300)) {
    return failed('No balance reported')
  }
  return failed('Not reachable')
}
