import { create } from 'zustand'
import { shownPlusAccount, type NetEnginePlus, type NetEngineStatus, type ShownPlusAccount } from '../../../shared/netEngine/local'
import { useAppStore } from '../../stores/appStore'
import { errorText } from '../devices/useDaemonCall'
import { plusDashboardUrl } from '../../../shared/netEngine/plusLink'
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
  /**
   * While the service does not say yet whether this computer is signed in (it starts, or its networking helper does):
   * the account last known, if there was one.
   */
  last?: ShownPlusAccount
  read: () => void
} {
  const { status, read } = useEngineStatus()
  const plus = status?.on ? status.plus : undefined
  const said = shownPlusAccount(status)
  const profileId = useAppStore((state) => (state.profileReady ? state.profileId : state.warmView?.profileId ?? state.profileId))
  const known = useAppStore((state) => state.knownAccount)
  return {
    available: !!plus?.configured,
    offline: said !== undefined && plusWhenOn(status),
    plus: plus?.configured ? plus : undefined,
    ...(said === undefined && known?.profileId === profileId && known.account ? { last: known.account } : {}),
    read
  }
}

/**
 * Whether Mousse ID comes once networking is on: it is off, this build has networking, and no Plus address setting
 * turns Plus off. Sign in shows then, as it does with networking on.
 */
export function plusWhenOn(status: NetEngineStatus | undefined): boolean {
  return !!status && !status.on && plusAllowed(status)
}

/** Whether Mousse ID can come at all, now or once networking is on. */
export function plusAllowed(status: NetEngineStatus): boolean {
  if (status.plusOff || status.helper?.state === 'not_in_build') return false
  const off = (value: string | undefined) => value?.trim().toLowerCase() === 'off'
  return !off(status.plusAddress?.setting) && !off(status.plusAddress?.environment)
}

/** How long Sign in waits for networking it turned on to have Mousse ID ready. */
export const PLUS_READY_MS = 30_000

/**
 * A Sign in that turns networking on, kept outside any one component: the Devices card it starts from goes away when
 * networking comes on, and its failure still shows where Sign in is (`PlusSignInError`).
 */
export const useOfflineSignIn = create<{ busy: boolean; error: string }>(() => ({ busy: false, error: '' }))

/** Clears a failed Sign in's words (a new sign-in, or Dismiss). */
export const clearOfflineSignInError = (): void => useOfflineSignIn.setState({ error: '' })

/**
 * Sign in with networking off: networking is turned on first (as the Devices switch does), then the sign-in starts
 * once its helper has Mousse ID ready. A switch to another profile meanwhile ends it quietly: the sign-in is never
 * started for the other profile. Kept in `useOfflineSignIn`; throws what the daemon said, or that Mousse ID did not
 * get ready in time.
 */
export async function signInTurningNetworkingOn(): Promise<void> {
  const request = window.mousse.platformRequest.request
  const profile = useAppStore.getState().profileId
  const moved = () => useAppStore.getState().profileId !== profile
  useOfflineSignIn.setState({ busy: true, error: '' })
  try {
    await request('netEngine.enable', {})
    const until = Date.now() + PLUS_READY_MS
    for (;;) {
      if (moved()) return
      const status = await request<NetEngineStatus>('netEngine.status', {})
      if (moved()) return
      if (status?.on && status.helper.state === 'running' && status.plus?.configured) break
      if (Date.now() > until) throw new Error("Networking is on, but Mousse ID isn't ready yet. Try Sign in again.")
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    if (moved()) return
    await startPlusSignIn()
  } catch (error) {
    if (!moved()) useOfflineSignIn.setState({ error: errorText(error) })
    throw error
  } finally {
    useOfflineSignIn.setState({ busy: false })
  }
}

/**
 * The name the account shows by in the open: its Mousse ID username, or "Mousse ID" without one (a Plus without
 * profiles, or the profile not read yet). Its email is never shown in the clear, only scrambled until clicked
 * (`HiddenEmail`, as provider account emails are), from `plusAccountEmail`.
 */
export const plusAccountName = (plus?: NetEnginePlus): string => plus?.profile?.username || 'Mousse ID'

/** The email Plus named for the linked account, for `HiddenEmail` only; undefined when it named none. */
export const plusAccountEmail = (plus: NetEnginePlus | undefined): string | undefined => plus?.linkedAccount || undefined

/** Opens a page in the system browser: only an https page (or http on loopback, for a local stand-in). */
export function openPlusPage(url: string): void {
  if (/^https:\/\//.test(url) || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(url))
    void window.mousse.providers?.openLoginUrl?.(url)
}

/** A page of the Plus website this computer uses: its plan, or its account (password, sessions and history). */
export const openPlusDashboard = (plus: NetEnginePlus | undefined, page?: '/plan' | '/account'): void =>
  openPlusPage(plusDashboardUrl(plus?.dashboard, page))

/** The dashboard's Devices page: where a phone or computer is removed from the account. */
export const openPlusDevices = (plus: NetEnginePlus | undefined): void =>
  openPlusPage(plusDashboardUrl(plus?.dashboard, '/devices'))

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
