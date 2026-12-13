// The shared vector of `usage.limits` (test-vectors/usage-limits-1.json, the same file in the phone app): what this
// computer tells a device of each kind of reading. The phone app parses the same `answer` in its own test. Synthetic
// accounts only (example.com). `UPDATE_USAGE_VECTOR=1` writes the file from the code instead of checking it.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { deviceUsageOf, DEVICE_USAGE_VERSION } from '../../../../src/mms/bridge/remote/deviceUsageLimits'
import type { ProviderUsage } from '../../../../src/shared/providerAuth'

const FILE = join(__dirname, '../../../../test-vectors/usage-limits-1.json')
const NOW = '2026-12-13T10:00:00.000Z'
const at = (hours: number) => new Date(Date.parse(NOW) + hours * 3_600_000).toISOString()

const CASES: Array<{ name: string; slot: { id: string; label: string; signedOut?: true }; provider: string; usage?: ProviderUsage }> = [
  {
    name: 'one account the provider names, with a model pool and a window that reset since',
    slot: { id: 'claude-subscription', label: 'Claude subscription' }, provider: 'claude-subscription',
    usage: {
      id: 'claude-subscription', label: 'Claude subscription', status: 'available', readAt: at(-0.1), plan: 'Max',
      signedInAs: { email: 'Sam.Rivera@example.com', organization: 'Example Labs' },
      message: 'never told', proxy: { address: '127.0.0.1:8317', key: 'saved' },
      windows: [
        { id: 'seven_day_fable', label: 'Weekly · Fable', remainingPercent: 88.4, resetsAt: at(52) },
        { id: 'five_hour', label: '5-hour', remainingPercent: 3, resetsAt: at(-1) },
        { id: 'seven_day', label: 'Weekly', remainingPercent: 41.6, resetsAt: at(52) },
      ],
    },
  },
  {
    name: 'a ChatGPT sign-in with its email and plan',
    slot: { id: 'codex', label: 'Codex' }, provider: 'openai-codex',
    usage: { id: 'codex', label: 'Codex', status: 'available', plan: 'Pro', signedInAs: { email: 'dev@example.com' }, windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: 18, resetsAt: at(1.5) }] },
  },
  {
    name: 'a proxy with several sign-ins: each its own, a label never keyed',
    slot: { id: 'claude-proxy', label: 'Claude via proxy' }, provider: 'claude-subscription',
    usage: {
      id: 'claude-proxy', label: 'Claude via proxy', status: 'available', windows: [], readAt: at(-0.5),
      accounts: [
        { id: 'cred-1.json', label: 'first@example.com', plan: 'Pro', windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: 50 }] },
        { id: 'cred-2.json', label: 'Backup sign-in', windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: 50 }] },
        { id: 'cred-3.json', label: 'expired@example.com', windows: [], problem: 'Sign-in expired' },
        { id: 'cred-4.json', label: 'pending@example.com', windows: [], pending: true },
      ],
    },
  },
  {
    name: 'a key with a spend budget: its share, never its amounts',
    slot: { id: 'openrouter', label: 'OpenRouter' }, provider: 'openrouter',
    usage: { id: 'openrouter', label: 'OpenRouter', status: 'available', windows: [], credit: { balanceUsd: 12.5, limitUsd: 50 } as ProviderUsage['credit'] },
  },
  { name: 'signed out', slot: { id: 'gemini', label: 'Gemini', signedOut: true }, provider: 'gemini' },
  { name: 'not read yet', slot: { id: 'antigravity', label: 'Antigravity' }, provider: 'antigravity' },
  { name: 'a failed read', slot: { id: 'openai', label: 'OpenAI' }, provider: 'openai', usage: { id: 'openai', label: 'OpenAI', status: 'error', windows: [], message: 'Not reachable' } },
  { name: 'no limits reported', slot: { id: 'xai', label: 'xAI' }, provider: 'xai', usage: { id: 'xai', label: 'xAI', status: 'unavailable', windows: [] } },
]

function build() {
  const now = Date.parse(NOW)
  const providers = CASES.map((entry) => deviceUsageOf(entry.slot, entry.provider, entry.usage, now))
  return {
    description: 'usage.limits as a computer answers a paired device (desktop deviceUsageLimits.ts) and as the phone keeps it (phone src/connection/usageLimits.ts). Synthetic accounts only.',
    cases: CASES.map((entry, index) => ({ name: entry.name, told: providers[index] })),
    answer: { version: DEVICE_USAGE_VERSION, providers, now: NOW },
  }
}

describe('usage.limits shared vector', () => {
  it('is what this computer tells', () => {
    const built = build()
    if (process.env.UPDATE_USAGE_VECTOR === '1') {
      const kept = (() => { try { return JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, unknown> } catch { return {} } })()
      writeFileSync(FILE, `${JSON.stringify({ ...built, ...(kept.phone ? { phone: kept.phone } : {}) }, null, 2)}\n`)
    }
    const vector = JSON.parse(readFileSync(FILE, 'utf8')) as ReturnType<typeof build>
    expect({ description: vector.description, cases: vector.cases, answer: vector.answer }).toEqual(built)
    // Nothing of a key, proxy, amount, message, or a proxy's own sign-in ids leaves.
    expect(JSON.stringify(vector.answer)).not.toMatch(/127\.0\.0\.1|8317|12\.5|never told|Not reachable|cred-\d|Sign-in expired|balanceUsd/)
  })
})
