import type { NetEnginePlus, NetEngineStatus } from '../../../shared/netEngine/local'
import { PLUS_DASHBOARD_URL } from '../../../shared/netEngine/plusLink'
import { useEngineStatus } from './useEngineStatus'

/**
 * The Mousse Plus account of this window's profile, as the networking helper says it: for the profile footer and
 * setup. `available` while networking is on and this build has a Plus address.
 */
export function usePlusAccount(): {
  available: boolean
  /** Networking is off, and turning it on brings Mousse ID (a fresh install): Sign in shows and turns it on first. */
  offline: boolean
  plus?: NetEnginePlus
  read: () => void
} {
  const { status, read } = useEngineStatus()
  const plus = status?.on ? status.plus : undefined
  return { available: !!plus?.configured, offline: plusWhenOn(status), plus: plus?.configured ? plus : undefined, read }
}

/**
 * Whether Mousse ID comes once networking is on: it is off, this build has networking, and no Plus address setting
 * turns Plus off. Sign in shows then, as it does with networking on.
 */
export function plusWhenOn(status: NetEngineStatus | undefined): boolean {
  if (!status || status.on || status.helper.state === 'not_in_build') return false
  const off = (value: string | undefined) => value?.trim().toLowerCase() === 'off'
  return !off(status.plusAddress?.setting) && !off(status.plusAddress?.environment)
}

/** How long Sign in waits for networking it turned on to have Mousse ID ready. */
export const PLUS_READY_MS = 30_000

/**
 * Sign in with networking off: networking is turned on first (as the Devices switch does), then the sign-in starts
 * once its helper has Mousse ID ready. Throws what the daemon said, or that it did not get ready in time.
 */
export async function signInTurningNetworkingOn(): Promise<void> {
  const request = window.mousse.platformRequest.request
  await request('netEngine.enable', {})
  const until = Date.now() + PLUS_READY_MS
  for (;;) {
    const status = await request<NetEngineStatus>('netEngine.status', {})
    if (status?.on && status.helper.state === 'running' && status.plus?.configured) break
    if (Date.now() > until) throw new Error("Networking is on, but Mousse ID isn't ready yet. Try Sign in again.")
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  await startPlusSignIn()
}

/** The name the account shows by: its email, or Mousse ID when Plus did not name it. */
export const plusAccountName = (plus: NetEnginePlus | undefined): string => plus?.linkedAccount ?? 'Mousse ID'

/** Opens a page in the system browser: only an https page (or http on loopback, for a local stand-in). */
export function openPlusPage(url: string): void {
  if (/^https:\/\//.test(url) || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(url))
    void window.mousse.providers?.openLoginUrl?.(url)
}

/** Manage in dashboard: the Plus dashboard, where the account, plan and devices are managed. */
export const openPlusDashboard = (): void => openPlusPage(PLUS_DASHBOARD_URL)

/**
 * Starts a Plus sign-in from outside Settings: a newer Plus's page opens in the browser at once. Settings → Devices
 * shows how it goes (Finish in your browser, Paste code), and an older Plus's typed code. Throws what the daemon said.
 */
export async function startPlusSignIn(): Promise<void> {
  const started = await window.mousse.platformRequest.request<{ browserUrl?: string }>('netEngine.plus.signIn', {})
  if (started?.browserUrl) openPlusPage(started.browserUrl)
}

/** Sign out: the helper unlinks this computer from the account. */
export async function signOutOfPlus(): Promise<void> {
  await window.mousse.platformRequest.request('netEngine.plus.signOut', {})
}
