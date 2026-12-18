import { useEffect, useState } from 'react'
import { create } from 'zustand'
import type { NetStatus } from '../../shared/net/local'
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
    useChatsStore.setState({ newChatOpen: true, newChatKind: 'createGroup' })
  } catch (error) {
    if (!moved()) useGroupsNetworking.setState({ error: errorText(error) })
  } finally {
    useGroupsNetworking.setState({ busy: false })
  }
}

/** How often, and how far apart, a failed read of the older Spaces is tried again (then on the next reconnect). */
const OLDER_SPACES_TRIES = 5
const OLDER_SPACES_RETRY_MS = 2_000

/**
 * Whether this profile has the older Mousse Net Spaces on (`net init` or `bridge join` turned them on). Only then does
 * the Groups list offer "Open a Space"; every other profile uses Groups. Read once the profile is ready, again after a
 * failed read (a few times, further apart each time) and after the background service or this window reconnects; a
 * failed read keeps what was last known.
 */
export function useOlderSpaces(): boolean {
  const profile = useAppStore((state) => (state.profileReady ? state.profileId : undefined))
  const [known, setKnown] = useState<{ profile: string; on: boolean }>()
  useEffect(() => {
    const platform = window.mousse?.platformRequest
    if (!profile || !platform) return
    let active = true
    let tries = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = () => {
      clearTimeout(timer)
      void platform.request<NetStatus>('net.status', {}).then(
        (status) => {
          if (active) setKnown({ profile, on: status?.enabled === true && status.features?.netSpaces === true })
        },
        () => {
          if (active && ++tries < OLDER_SPACES_TRIES) timer = setTimeout(read, OLDER_SPACES_RETRY_MS * tries)
        }
      )
    }
    const again = () => {
      tries = 0
      read()
    }
    read()
    const app = window.mousse?.app
    const off = [
      app?.onServiceConnectionChanged?.((state: string) => {
        if (state === 'ready') again()
      }),
      app?.onWindowReconnected?.(again)
    ]
    return () => {
      active = false
      clearTimeout(timer)
      off.forEach((stop) => stop?.())
    }
  }, [profile])
  return !!known && known.profile === profile && known.on
}
