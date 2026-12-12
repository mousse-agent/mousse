/**
 * The element lifted over the whole window (a file shown full screen, in the page's top layer), if any. Floating
 * layers (menus, popovers) open inside it while it is there: anything outside it is drawn behind it.
 */
let host: HTMLElement | null = null

export function setTopLayerHost(element: HTMLElement | null): void {
  host = element
}

export const topLayerHost = (): HTMLElement | null => (host?.isConnected ? host : null)
