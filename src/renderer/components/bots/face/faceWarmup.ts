import { useAppStore } from '../../../stores/appStore'
import { useBotsStore } from '../../../stores/botsStore'
import { warmFaceRendererAfterPaint } from './faceRenderer'

interface WarmupAppState {
  sidebarMode: string
  threadsSidebarView: string
}

interface WarmupBotsState {
  bots: readonly unknown[]
  newBotOpen: boolean
}

interface Subscribable<T> {
  getState: () => T
  subscribe: (listener: (state: T) => void) => () => void
}

export interface FaceWarmupOptions {
  platform?: string
  warm?: () => void
  appStore?: Subscribable<WarmupAppState>
  botsStore?: Subscribable<WarmupBotsState>
}

function wantsFaceRenderer(app: WarmupAppState, bots: WarmupBotsState): boolean {
  return bots.bots.length > 0 || bots.newBotOpen || app.sidebarMode === 'chats' || app.threadsSidebarView === 'chats'
}

/**
 * Starts compiling the shared bot-face WebGL shader after the first paint.
 *
 * On Windows (#1073 cold Direct3D 11) and macOS it warms unconditionally right after paint.
 * On Linux it defers until bots exist, Chats is selected, or New bot is requested so an empty
 * thread-only window avoids creating a WebGL context; the lazy real renderer still starts on
 * demand if any face or portrait mounts first.
 */
export function scheduleFaceRendererWarmup(options: FaceWarmupOptions = {}): () => void {
  const platform = options.platform ?? window.mousse?.platform
  const warm = options.warm ?? warmFaceRendererAfterPaint
  if (platform !== 'linux') {
    warm()
    return () => {}
  }

  const appStore = options.appStore ?? useAppStore
  const botsStore = options.botsStore ?? useBotsStore

  if (wantsFaceRenderer(appStore.getState(), botsStore.getState())) {
    warm()
    return () => {}
  }

  let done = false
  let unsubApp = () => {}
  let unsubBots = () => {}
  const stop = () => {
    if (done) return
    done = true
    unsubApp()
    unsubBots()
  }
  const check = () => {
    if (!done && wantsFaceRenderer(appStore.getState(), botsStore.getState())) {
      stop()
      warm()
    }
  }
  unsubApp = appStore.subscribe(check)
  unsubBots = botsStore.subscribe(check)
  return stop
}
