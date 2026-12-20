import type { ProviderUsageWindow, UsageAccount, UsageStaleReason } from '../../shared/providerAuth'
import type { AccountUsage, ComputerUsage } from './subscriptionUsage'

/**
 * Another computer's current limits on this computer's Usage page: its `usage.limits` answer (the same one a phone
 * reads, `deviceUsageLimits.ts`), checked field by field and turned into the readings the page draws. Anything the
 * reply carries that is not a limit, a plan or an account's email is dropped.
 */

export class RemoteUsageReplyError extends Error {
  override name = 'RemoteUsageReplyError'
}

const MAX_PROVIDERS = 24
const MAX_ACCOUNTS = 12
const MAX_LIMITS = 8
const STALE_REASONS = new Set<UsageStaleReason>(['other_account', 'cli_missing', 'read_failed'])
const READING_MESSAGE = 'Reading its limits'

/** Backoff between fast re-polls while a remote computer still has a provider in `state: 'reading'`. */
export const REMOTE_READING_BACKOFF_MS = [3_000, 6_000, 12_000] as const

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.trim() && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : undefined
const time = (value: unknown): string | undefined => {
  const at = text(value, 64)
  return at && !Number.isNaN(Date.parse(at)) ? at : undefined
}
const share = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : undefined
const staleReasonOf = (value: unknown): UsageStaleReason | undefined =>
  typeof value === 'string' && STALE_REASONS.has(value as UsageStaleReason) ? (value as UsageStaleReason) : undefined
const list = (value: unknown, max: number): unknown[] => (Array.isArray(value) ? value.slice(0, max) : [])

function windowsOf(value: unknown): ProviderUsageWindow[] {
  return list(value, MAX_LIMITS).flatMap((row): ProviderUsageWindow[] => {
    if (!isRecord(row)) return []
    const id = text(row.id, 128), label = text(row.label, 48), left = share(row.left), resetsAt = time(row.resetsAt)
    return id && label && left !== undefined ? [{ id, label, remainingPercent: left, ...(resetsAt ? { resetsAt } : {}) }] : []
  })
}

interface RemoteAccount { key?: string; email?: string; organization?: string; plan?: string; windows: ProviderUsageWindow[]; failed: boolean }

function accountOf(value: unknown): RemoteAccount | undefined {
  if (!isRecord(value)) return undefined
  const key = text(value.key, 64), email = text(value.email, 254), organization = text(value.organization, 128), plan = text(value.plan, 48)
  return {
    ...(key ? { key } : {}), ...(email ? { email } : {}), ...(organization ? { organization } : {}), ...(plan ? { plan } : {}),
    windows: windowsOf(value.limits), failed: value.problem === 'read_failed' || value.problem === 'signed_out'
  }
}

/** One provider of the other computer as the page draws it, or nothing when the reply's row is unreadable. */
function providerOf(value: unknown): AccountUsage | undefined {
  if (!isRecord(value)) return undefined
  const id = text(value.id, 128), label = text(value.label, 80)
  if (!id || !label) return undefined
  const readAt = time(value.readAt)
  const staleReason = staleReasonOf(value.staleReason)
  const base = { id, label, ...(readAt ? { readAt } : {}), ...(staleReason ? { staleReason } : {}) }
  const accounts = list(value.accounts, MAX_ACCOUNTS).map(accountOf).filter((account): account is RemoteAccount => !!account)
  switch (value.state) {
    case 'shown': {
      const budget = share(value.budgetLeft)
      if (!accounts.length && budget !== undefined)
        return { ...base, status: 'available', windows: [{ id: 'budget', label: 'Key budget', remainingPercent: budget }] }
      if (accounts.length === 1 && !accounts[0]!.failed) {
        const [account] = accounts as [RemoteAccount]
        // Named only when the provider itself named the account (it has a key), never by a proxy's label.
        const signedInAs = account.key && account.email ? { email: account.email, ...(account.organization ? { organization: account.organization } : {}) } : undefined
        return {
          ...base, status: 'available', windows: account.windows,
          ...(account.plan ? { plan: account.plan } : {}),
          ...(signedInAs ? { signedInAs } : account.email ? { accountLabel: account.email } : {}),
          ...(account.key ? { account: account.key } : {})
        }
      }
      // Several sign-ins (a proxy): each with its own limits, never added up.
      const rows: UsageAccount[] = accounts.map((account, index) => ({
        id: account.key ?? `account-${index}`,
        label: account.email ?? `Account ${index + 1}`,
        windows: account.windows,
        ...(account.plan ? { plan: account.plan } : {}),
        ...(account.failed || !account.windows.length ? { problem: 'Couldn’t read' } : {})
      }))
      return { ...base, status: 'available', windows: [], accounts: rows }
    }
    case 'signed_out':
      return { ...base, status: 'unavailable', windows: [], signedOut: true }
    case 'read_failed':
      return { ...base, status: 'error', windows: [], message: 'Couldn’t read its limits' }
    case 'reading':
      return { ...base, status: 'unavailable', windows: [], message: READING_MESSAGE }
    case 'no_info':
      return { ...base, status: 'unavailable', windows: [], message: 'Reports no limits' }
    default:
      return undefined
  }
}

/** Checks another computer's `usage.limits` reply; a reply that is not one throws, and is shown as unreadable. */
export function parseRemoteUsageLimits(value: unknown, computer: { id: string; name: string }): ComputerUsage {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.providers)) throw new RemoteUsageReplyError('Not a usage.limits reply')
  const providers = list(value.providers, MAX_PROVIDERS).map(providerOf).filter((provider): provider is AccountUsage => !!provider)
  return { id: computer.id, name: computer.name, providers }
}

/** Whether any provider in a parsed remote reply is still being read (`state: 'reading'`). */
export function remoteUsageReading(reading: Pick<ComputerUsage, 'providers'>): boolean {
  return reading.providers.some((provider) => provider.status === 'unavailable' && provider.windows.length === 0 && provider.message === READING_MESSAGE)
}

/** Codes that mean the other computer's Mousse is older than this read. */
const OUTDATED_CODES = new Set(['computer_outdated', 'computer_needs_update', 'method_not_found', 'method_not_available', 'unknown_method', 'upgrade_required'])
const OFFLINE_CODES = new Set(['peer_offline', 'computer_offline', 'route_unreachable', 'deadline_exceeded'])
const FORBIDDEN_CODES = new Set(['forbidden', 'computer_forbidden', 'not_member'])

/** Why another computer's limits could not be shown, and what to do, in one plain line. */
export function remoteUsageFailure(error: unknown, name: string): string {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && OUTDATED_CODES.has(code)) return `Update Mousse on ${name} to see its limits here.`
  if (typeof code === 'string' && OFFLINE_CODES.has(code)) return `${name} didn’t answer. Check that it’s on and Mousse is open.`
  // An older Mousse there refuses a read it doesn't know with the same plain refusal as a missing permission.
  if (typeof code === 'string' && FORBIDDEN_CODES.has(code)) return `Update Mousse on ${name} to see its limits here. If it’s up to date, allow this computer in Settings → Devices on ${name}.`
  if (error instanceof RemoteUsageReplyError) return `${name} sent a reply this Mousse can’t read. Update Mousse on both computers.`
  return `Couldn’t read limits from ${name}.`
}
