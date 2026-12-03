import { useAppStore } from '../stores/appStore'
import { profileBound } from './readAfterBinding'

/** What `bridge.nicknames` answers: this computer's nickname, and the other devices' by node id. */
export interface DeviceNicknamesView {
  self?: string
  nodes: Record<string, string>
}

/**
 * Reads the name given this computer on itself (Settings → Devices) into the window, which then shows it wherever it
 * names this computer. A daemon without nicknames answers nothing, and the computer keeps its own name.
 */
export async function readSelfNickname(): Promise<void> {
  const profile = useAppStore.getState().profileId
  let view: DeviceNicknamesView | undefined
  try {
    view = await window.mousse.platformRequest.request<DeviceNicknamesView>('bridge.nicknames', {})
  } catch {
    return
  }
  if (useAppStore.getState().profileId !== profile) return
  useAppStore.getState().setSelfNickname(view?.self || undefined)
}

let following = false

/** Keeps this computer's nickname current: once the profile is bound, on a networking change, and on a profile switch. */
export function followSelfNickname(): void {
  if (following || typeof window === 'undefined' || !window.mousse?.platformRequest) return
  following = true
  const read = () => {
    if (profileBound()) void readSelfNickname()
  }
  read()
  useAppStore.subscribe((state, previous) => {
    if (state.profileReady && (!previous.profileReady || state.profileId !== previous.profileId)) {
      if (state.profileId !== previous.profileId) state.setSelfNickname(undefined)
      read()
    }
  })
  // A nickname saved in any window (or by the CLI) is told as a networking change.
  window.mousse.netEngine?.onChanged?.((change) => {
    if (!change.profileId || change.profileId === useAppStore.getState().profileId) read()
  })
}
