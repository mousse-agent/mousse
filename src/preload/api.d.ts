import type { MousseAPI } from '../preload/index'

/** `window.mousse.extensions` (marketplace, installed extensions, side panels). */
export type { ExtensionsApi, ExtensionPanelAttachResult, ExtensionPanelRuntimeUiEvent } from '../preload/index'

declare global {
  interface Window {
    mousse: MousseAPI
  }
}

export {}
