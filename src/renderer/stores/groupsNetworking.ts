import { create } from 'zustand'
import { errorText } from '../components/devices/useDaemonCall'
import { useAppStore } from './appStore'
import { type CreationSession, useGroupsStore } from './groupsStore'

/** How long to wait, after turning networking on, for Group creation to be offered. */
export const GROUPS_READY_MS = 30_000

// A private server alone also offers creation, but cannot prepare a hosted invitation.
export const offersHostedGroups = (creation: CreationSession | null) =>
  !creation?.away && creation?.port.signedIn !== undefined

/** Turning networking on for Groups: busy while it does, and what went wrong. */
export const useGroupsNetworking = create<{ busy: boolean; error: string }>(() => ({ busy: false, error: '' }))

const clearError = () => {
  if (useGroupsNetworking.getState().error) useGroupsNetworking.setState({ error: '' })
}
// What went wrong stays only while it is still true: Group creation came after all, or another profile is shown.
useGroupsStore.subscribe((state, previous) => {
  if (offersHostedGroups(state.creation) && !offersHostedGroups(previous.creation)) clearError()
})
useAppStore.subscribe((state, previous) => {
  if (state.profileId !== previous.profileId) clearError()
})

/** Networking came on another way (Settings): what the Groups list said about turning it on is no longer true. */
export const networkingNoLongerOff = clearError

/**
 * Turns on Mousse Net (only the engine: `leaveBridge` keeps the old Bridge as it is) and waits for this window to be
 * offered Group creation: true once it is. With networking `on` already, it only waits again. A switch to another
 * profile or discarding an invitation ends its wait quietly. An invitation needs hosted Groups specifically, and so does
 * a window that can create on a private server already (`hosted`).
 */
export async function turnNetworkingOnForGroups({
  on = false,
  wait = GROUPS_READY_MS,
  invitation,
  hosted = !!invitation
}: { on?: boolean; wait?: number; invitation?: AbortSignal; hosted?: boolean } = {}): Promise<boolean> {
  const offered = (creation: CreationSession | null) => hosted ? offersHostedGroups(creation) : !!creation
  const profile = useAppStore.getState().profileId
  const moved = () => invitation?.aborted || useAppStore.getState().profileId !== profile
  useGroupsNetworking.setState({ busy: true, error: '' })
  try {
    if (!on) await window.mousse.platformRequest.request('netEngine.enable', { leaveBridge: true })
    const ready = await new Promise<boolean>((resolve) => {
      if (moved() || offered(useGroupsStore.getState().creation)) return resolve(!moved())
      const stop = () => {
        clearTimeout(timer)
        off()
        invitation?.removeEventListener('abort', stop)
        resolve(offered(useGroupsStore.getState().creation))
      }
      const off = useGroupsStore.subscribe((state) => {
        if (offered(state.creation) || moved()) stop()
      })
      const timer = setTimeout(stop, wait)
      invitation?.addEventListener('abort', stop)
    })
    if (moved()) return false
    if (!ready) throw new Error("Groups aren't ready yet. Try again in a moment.")
    return true
  } catch (error) {
    if (!moved()) useGroupsNetworking.setState({ error: errorText(error) })
    return false
  } finally {
    useGroupsNetworking.setState({ busy: false })
  }
}
