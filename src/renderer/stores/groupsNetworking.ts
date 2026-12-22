import { create } from 'zustand'
import { errorText } from '../components/devices/useDaemonCall'
import { useAppStore } from './appStore'
import { useChatsStore } from './chatsStore'
import { useGroupsStore } from './groupsStore'

/** How long Create a new Group waits, after turning networking on, for Group creation to be offered. */
export const GROUPS_READY_MS = 30_000

/** Create a new Group with networking off: busy while it turns networking on, and what went wrong. */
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
 * Create a new Group on a profile with networking off: turns on Mousse Net (only the engine: `leaveBridge` keeps the
 * old Bridge as it is), waits for this window to be offered Group creation, then opens the create dialog. A switch
 * to another profile meanwhile ends it quietly.
 */
export async function createGroupTurningNetworkingOn(wait = GROUPS_READY_MS): Promise<void> {
  const profile = useAppStore.getState().profileId
  const moved = () => useAppStore.getState().profileId !== profile
  useGroupsNetworking.setState({ busy: true, error: '' })
  try {
    await window.mousse.platformRequest.request('netEngine.enable', { leaveBridge: true })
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
    if (moved()) return
    if (!ready) throw new Error("Networking is on, but Groups aren't ready yet. Try again in a moment.")
    useChatsStore.setState({ newChatOpen: true })
  } catch (error) {
    if (!moved()) useGroupsNetworking.setState({ error: errorText(error) })
  } finally {
    useGroupsNetworking.setState({ busy: false })
  }
}
