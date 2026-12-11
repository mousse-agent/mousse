export const MOUSSE_BROWSER_PARTITION = 'persist:mousse-browser'

export function profileBrowserPartition(profileId: string): string {
  const id = profileId.trim().toLowerCase()
  if (!id) return MOUSSE_BROWSER_PARTITION
  return `persist:mousse-profile-${id}`
}

/** Only normal web pages and an initial blank popup may stay inside Mousse. */
export function isAllowedBrowserPopupUrl(url: string): boolean {
  if (url === 'about:blank') return true
  try {
    const protocol = new URL(url).protocol
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Where a new window a browser page asks for goes (`setWindowOpenHandler`), by Chromium's disposition:
 * - `popup`: a real window of its own over the app, with its `window.opener`. A sized `window.open` (`new-window`:
 *   sign-in and payment popups that post back to their opener and close themselves); a blank one, which the page
 *   scripts through the window it gets back; and a form posted to a new window, whose body a tab's address would lose.
 * - `tab`: an in-app tab next to the opener's, loading the address. A `target=_blank` link or a plain `window.open(url)`
 *   (`foreground-tab`, shown) or a middle or Ctrl click (`background-tab`, left behind the opener). It has no opener.
 * - `same-tab`: any other disposition loads the address in the opener's own tab.
 * - `deny`: an address that is not a web page (`file:`, `javascript:`, a custom scheme).
 */
export type WindowOpenRoute =
  | { kind: 'popup' }
  | { kind: 'tab'; url: string; activate: boolean }
  | { kind: 'same-tab'; url: string }
  | { kind: 'deny' }

export function classifyWindowOpen(details: { url: string; disposition: string; postBody?: unknown }): WindowOpenRoute {
  const { url, disposition } = details
  if (!isAllowedBrowserPopupUrl(url)) return { kind: 'deny' }
  if (disposition === 'new-window' || url === 'about:blank' || details.postBody) return { kind: 'popup' }
  if (disposition === 'foreground-tab' || disposition === 'background-tab') return { kind: 'tab', url, activate: disposition === 'foreground-tab' }
  return { kind: 'same-tab', url }
}

export interface PopupRect { x: number; y: number; width: number; height: number }

/** A popup's size when its page names none, about that of a sign-in popup. */
export const DEFAULT_POPUP_SIZE = { width: 520, height: 640 } as const
const MIN_POPUP_SIZE = 200

/** The `width` and `height` a page asked for in `window.open`'s features (`'width=500,height=600'`), when it named them. */
function featureSize(features: string, name: 'width' | 'height'): number | undefined {
  for (const part of features.split(/[,\s]+/)) {
    const [key, value] = part.split('=')
    if (key?.trim().toLowerCase() !== name) continue
    const size = Number.parseInt(value ?? '', 10)
    return Number.isFinite(size) && size > 0 ? size : undefined
  }
  return undefined
}

/**
 * Where a popup opens: the size its page asked for (else `DEFAULT_POPUP_SIZE`), never smaller than 200 px or larger
 * than the screen's work area, centered over the app window and kept on that screen.
 */
export function centeredPopupBounds(parent: PopupRect, features: string, workArea: PopupRect): PopupRect {
  const fit = (size: number, room: number) => Math.round(Math.max(MIN_POPUP_SIZE, Math.min(size, room)))
  const width = fit(featureSize(features, 'width') ?? DEFAULT_POPUP_SIZE.width, workArea.width)
  const height = fit(featureSize(features, 'height') ?? DEFAULT_POPUP_SIZE.height, workArea.height)
  const keep = (start: number, size: number, areaStart: number, areaSize: number) =>
    Math.round(Math.min(Math.max(start, areaStart), areaStart + Math.max(0, areaSize - size)))
  return {
    x: keep(parent.x + (parent.width - width) / 2, width, workArea.x, workArea.width),
    y: keep(parent.y + (parent.height - height) / 2, height, workArea.y, workArea.height),
    width,
    height
  }
}
