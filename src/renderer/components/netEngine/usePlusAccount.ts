import type { NetEnginePlus } from '../../../shared/netEngine/local'
import { PLUS_DASHBOARD_URL } from '../../../shared/netEngine/plusLink'
import { useEngineStatus } from './useEngineStatus'

/**
 * The Mousse Plus account of this window's profile, as the networking helper says it: for the profile footer and
 * setup. `available` while networking is on and this build has a Plus address; Mousse ID is not shown then.
 */
export function usePlusAccount(): {
  available: boolean
  plus?: NetEnginePlus
  read: () => void
} {
  const { status, read } = useEngineStatus()
  const plus = status?.on ? status.plus : undefined
  return { available: !!plus?.configured, plus: plus?.configured ? plus : undefined, read }
}

/** The name the account shows by: its email, or Mousse Plus when Plus did not name it. */
export const plusAccountName = (plus: NetEnginePlus | undefined): string => plus?.linkedAccount ?? 'Mousse Plus'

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
