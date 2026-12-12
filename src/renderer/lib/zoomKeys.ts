/**
 * Who holds the zoom keys (Control or Command with +, - or 0) instead of the app. While anything holds them the window
 * stops zooming on them (`zoom.pageKeyboard` in the preload), so the holder gets the keys: a browser page that has the
 * keyboard zooms its page, a file viewer zooms its file. The app gets them back once the last holder lets go.
 */
const holders = new Set<unknown>()

function tellApp(on: boolean): void {
  try {
    void window.mousse?.zoom?.pageKeyboard(on)?.catch(() => undefined)
  } catch {
    // An older app's bridge: the app keeps its zoom keys.
  }
}

/** `holder` takes the zoom keys (`on`) or lets them go. Taking twice or letting go of keys not held changes nothing. */
export function holdZoomKeys(holder: unknown, on: boolean): void {
  const before = holders.size > 0
  if (on) holders.add(holder)
  else holders.delete(holder)
  const after = holders.size > 0
  if (before !== after) tellApp(after)
}

/** Whether anything holds the zoom keys. */
export const zoomKeysHeld = (): boolean => holders.size > 0
