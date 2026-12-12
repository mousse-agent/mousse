import { useSyncExternalStore } from 'react'

/**
 * The element lifted over the whole window (a file shown full screen, in the page's top layer), if any. Floating
 * layers (menus, popovers) open inside it while it is there: anything outside it is drawn behind it. A layer already
 * open moves in and out with it.
 */
let host: HTMLElement | null = null
const listeners = new Set<() => void>()

export function setTopLayerHost(element: HTMLElement | null): void {
  if (host === element) return
  host = element
  for (const listener of listeners) listener()
}

export const topLayerHost = (): HTMLElement | null => (host?.isConnected ? host : null)

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** The element floating layers open inside now; re-renders when it changes. */
export const useTopLayerHost = (): HTMLElement | null => useSyncExternalStore(subscribe, topLayerHost, () => null)
