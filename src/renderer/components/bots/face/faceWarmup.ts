import { useAppStore } from '../../../stores/appStore'
import { useBotsStore } from '../../../stores/botsStore'
import { warmFaceRendererAfterPaint } from './faceRenderer'

function wantsFaceRenderer(): boolean {
  const { sidebarMode, threadsSidebarView } = useAppStore.getState()
  const { bots, newBotOpen } = useBotsStore.getState()
  return bots.length > 0 || newBotOpen || sidebarMode === 'chats' || threadsSidebarView === 'chats'
}

/** Keep the early compile on Windows (slow Direct3D first paint) and macOS.
 * Linux thread-only windows can wait until the first sign of a face. */
export function scheduleFaceRendererWarmup({
  platform = window.mousse?.platform,
  warm = warmFaceRendererAfterPaint
}: { platform?: string; warm?: () => void } = {}): () => void {
  if (platform !== 'linux' || wantsFaceRenderer()) {
    warm()
    return () => {}
  }

  const check = () => {
    if (wantsFaceRenderer()) {
      stop()
      warm()
    }
  }
  const unsubscribeApp = useAppStore.subscribe(check)
  const unsubscribeBots = useBotsStore.subscribe(check)
  const stop = () => {
    unsubscribeApp()
    unsubscribeBots()
  }
  return stop
}
