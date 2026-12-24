import { create } from 'zustand'
import { errorText } from '../components/devices/useDaemonCall'
import { useAppStore } from './appStore'
import { useGroupsStore } from './groupsStore'

/** How long to wait, after turning networking on, for Group creation to be offered. */
export const GROUPS_READY_MS = 30_000

/** Turning networking on for Groups: busy while it does, and what went wrong. */
export const useGroupsNetworking = create<{ busy: boolean; error: string }>(() => ({ busy: false, error: '' }))

const clearError = () => {
  if (useGroupsNetworking.getState().error) useGroupsNetworking.setState({ error: '' })
}
// What went wrong stays only while it is still true: Group creation came after all, or another profile is shown.
useGroupsStore.subscribe((state, previous) => {
  if (state.creation && !previous.creation) clearError()
})
useAppStore.subscribe((state, previous) => {
  if (state.profileId !== previous.profileId) clearError()
})

/** Networking came on another way (Settings): what the Groups list said about turning it on is no longer true. */
export const networkingNoLongerOff = clearError

/**
 * Turns on Mousse Net (only the engine: `leaveBridge` keeps the old Bridge as it is) and waits for this window to be
 * offered Group creation: true once it is. With networking `on` already, it only waits again. A switch to another
 * profile meanwhile ends it quietly.
 */
export async function turnNetworkingOnForGroups({ on = false, wait = GROUPS_READY_MS } = {}): Promise<boolean> {
  const profile = useAppStore.getState().profileId
  const moved = () => useAppStore.getState().profileId !== profile
  useGroupsNetworking.setState({ busy: true, error: '' })
  try {
    if (!on) await window.mousse.platformRequest.request('netEngine.enable', { leaveBridge: true })
    const ready = await new Promise<boolean>((resolve) => {
      if (useGroupsStore.getState().creation) return resolve(true)
      let timer: ReturnType<typeof setTimeout> | undefined
      const off = useGroupsStore.subscribe((state) => {
        if (!state.creation && !moved()) return
        clearTimeout(timer)
        off()
        resolve(!!state.creation)
      })
      timer = setTimeout(() => {
        off()
        resolve(false)
      }, wait)
    })
    if (moved()) return false
    if (!ready) throw new Error("Networking is on, but Groups aren't ready yet. Try again in a moment.")
    return true
  } catch (error) {
    if (!moved()) useGroupsNetworking.setState({ error: errorText(error) })
    return false
  } finally {
    useGroupsNetworking.setState({ busy: false })
  }
}
