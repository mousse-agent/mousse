import { readFileSync } from 'node:fs'
import type { WebContents, WebPreferences } from 'electron'
import { atomicWriteJsonSync } from '../mms/data/AtomicFs'
import { KEPT_ZOOM_CHANNEL } from '../shared/keptZoom'

const ZOOM_STEP = 0.5

/** What a zoom key or a View menu item does to a page. */
export type ZoomChange = 'in' | 'out' | 'reset'

/** Keeps the new zoom of a page that has one kept (`keepZoom`). */
const keepers = new WeakMap<WebContents, () => void>()

/** The one way Mousse changes a page's zoom, so a kept zoom is never missed. */
export function changeZoom(webContents: WebContents, change: ZoomChange): void {
  webContents.setZoomLevel(change === 'reset' ? 0 : webContents.getZoomLevel() + (change === 'in' ? ZOOM_STEP : -ZOOM_STEP))
  keepers.get(webContents)?.()
}

function readZoom(file: string): number {
  try {
    const { level } = JSON.parse(readFileSync(file, 'utf8')) as { level?: unknown }
    return typeof level === 'number' ? level : 0
  } catch {
    return 0
  }
}

/**
 * For a window that opens at the zoom it was last left at, kept in `file` at each change. Chromium keeps zoom by the
 * page's address, which is new at every start of an AppImage (it runs from a new folder each time). In `isolated` mode
 * it neither reads nor writes that memory for this page: a reload or another address keeps the window's zoom.
 *
 * Chromium still opens a new page at the zoom of its address, and corrects it only once it hears that the page is there.
 * On a busy computer the page's first script and frame come sooner, so the window needs `KEPT_ZOOM_ARGUMENT` too: its
 * preload then sets the zoom before them.
 */
export function keptZoomPreferences(file: string): Pick<WebPreferences, 'zoomFactor' | 'zoomMode'> {
  return { zoomFactor: 1.2 ** readZoom(file), zoomMode: 'isolated' }
}

function keepZoom(webContents: WebContents, file: string): void {
  let level = readZoom(file)
  webContents.ipc.on(KEPT_ZOOM_CHANNEL, (event) => { event.returnValue = level })
  keepers.set(webContents, () => {
    const next = webContents.getZoomLevel()
    if (next === level) return
    level = next
    try {
      atomicWriteJsonSync(file, { level })
    } catch (error) {
      console.warn('The window\'s zoom could not be kept:', error instanceof Error ? error.message : String(error))
    }
  })
}

function hasZoomModifier(input: Electron.Input): boolean {
  return input.control || input.meta
}

function isZoomInKey(input: Electron.Input): boolean {
  return (
    input.code === 'Equal' ||
    input.code === 'NumpadAdd' ||
    input.key === '+' ||
    input.key === '='
  )
}

function isZoomOutKey(input: Electron.Input): boolean {
  return input.code === 'Minus' || input.code === 'NumpadSubtract' || input.key === '-'
}

function isZoomResetKey(input: Electron.Input): boolean {
  return input.code === 'Digit0' || input.code === 'Numpad0' || input.key === '0'
}

/**
 * Windows where a page the window draws has the keyboard (a browser without a window, taken over): the zoom keys are
 * that view's (it zooms its page), not the app's. The window says so as the page gets and loses the keyboard; a
 * window that loads again starts without.
 */
const pageKeyboards = new Set<number>()

export function setPageKeyboard(webContentsId: number, on: boolean): void {
  if (on) pageKeyboards.add(webContentsId)
  else pageKeyboards.delete(webContentsId)
}

/** The app's zoom keys in a window, and its zoom kept in `file` for the next start (`keptZoomPreferences`). */
export function attachZoomShortcuts(webContents: WebContents, file: string): void {
  keepZoom(webContents, file)
  const id = webContents.id
  webContents.on('did-start-navigation', (details) => { if (details.isMainFrame && !details.isSameDocument) pageKeyboards.delete(id) })
  webContents.once('destroyed', () => pageKeyboards.delete(id))
  webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !hasZoomModifier(input) || pageKeyboards.has(id)) return

    const change: ZoomChange | null = isZoomInKey(input) ? 'in' : isZoomOutKey(input) ? 'out' : isZoomResetKey(input) ? 'reset' : null
    if (!change) return
    event.preventDefault()
    changeZoom(webContents, change)
  })
}
