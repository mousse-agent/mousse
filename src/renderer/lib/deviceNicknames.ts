import { useAppStore } from '../stores/appStore'
import { profileBound, readWhenIdleAfterBinding } from './readAfterBinding'

/** How long after the window opens this computer's nickname is read, when the window never goes idle first. */
const SELF_NICKNAME_FIRST_READ_MS = 10_000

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
  // Reads can overlap (a save, a networking change): only the latest one's answer is taken.
  const read = ++reads
  const profile = useAppStore.getState().profileId
  let view: DeviceNicknamesView | undefined
  try {
    view = await window.mousse.platformRequest.request<DeviceNicknamesView>('bridge.nicknames', {})
  } catch {
    return
  }
  if (read !== reads || useAppStore.getState().profileId !== profile) return
  useAppStore.getState().setSelfNickname(view?.self || undefined)
}

let reads = 0
let following = false

/** Keeps this computer's nickname current: once idle after the binding, on a networking change, and on a profile switch. */
export function followSelfNickname(): void {
  if (following || typeof window === 'undefined' || !window.mousse?.platformRequest) return
  following = true
  const read = () => {
    if (profileBound()) void readSelfNickname()
  }
  // Opening the app waits on nothing: the first read is when the window is idle after the binding.
  readWhenIdleAfterBinding(read, SELF_NICKNAME_FIRST_READ_MS)
  // A profile switch drops the other profile's name for this computer and reads this one's.
  useAppStore.subscribe((state, previous) => {
    if (state.profileId === previous.profileId || !previous.profileReady) return
    state.setSelfNickname(undefined)
    read()
  })
  // A nickname saved in any window (or by the CLI) is told as a networking change.
  window.mousse.netEngine?.onChanged?.((change) => {
    if (!change.profileId || change.profileId === useAppStore.getState().profileId) read()
  })
}
