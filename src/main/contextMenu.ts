import { Menu, type BrowserWindow, type WebContents } from 'electron'
import { systemClipboard } from './clipboard/systemClipboard'

/** A menu click's copy: a failure is logged, never left as an unhandled rejection. */
export function copyText(text: string): void {
  systemClipboard().writeText(text).catch((error: unknown) => console.warn('[contextMenu] copy failed', error))
}

/**
 * The window's right-click menu. A picture under the pointer (a thread's attachment, screenshot or markdown image, a
 * bot's picture, the preview) offers Copy image, which puts the picture itself on the clipboard, whatever its address
 * (`data:`, `blob:`, a file or the app's own protocol) or format (a GIF gives its frame on screen), and Save image as…,
 * which asks where to save the picture's own file. A link under the pointer offers Copy link, which puts its address on
 * the clipboard. Selected or editable text adds Cut, Copy, Paste and Select all.
 */
export function attachContextMenu(
  webContents: WebContents,
  getWindow?: () => BrowserWindow | null
): void {
  webContents.on('context-menu', (_event, params) => {
    const template: Electron.MenuItemConstructorOptions[] = []

    if (params.mediaType === 'image' && params.hasImageContents) {
      const { x, y } = params
      template.push({ label: 'Copy image', click: () => webContents.copyImageAt(x, y) })
      const source = params.srcURL
      if (source) template.push({ label: 'Save image as…', click: () => webContents.downloadURL(source) })
    }

    const link = params.linkURL
    if (link) {
      if (template.length > 0) template.push({ type: 'separator' })
      template.push({ label: 'Copy link', click: () => copyText(link) })
    }

    const text: Electron.MenuItemConstructorOptions[] = []
    if (params.editFlags.canCut) {
      text.push({ role: 'cut' })
    }
    if (params.editFlags.canCopy) {
      text.push({ role: 'copy' })
    }
    if (params.editFlags.canPaste) {
      text.push({ role: 'paste' })
    }
    if (params.editFlags.canSelectAll) {
      if (text.length > 0) {
        text.push({ type: 'separator' })
      }
      text.push({ role: 'selectAll' })
    }
    if (template.length > 0 && text.length > 0) template.push({ type: 'separator' })
    template.push(...text)

    if (template.length === 0) return

    Menu.buildFromTemplate(template).popup({ window: getWindow?.() ?? undefined })
  })
}

/**
 * Puts a picture the window has drawn as PNG bytes on the clipboard as an image, so other apps paste the picture
 * itself. Anything but PNG bytes, or a PNG that can't be read, is refused and the clipboard is left as it was.
 */
export async function writePngToClipboard(png: unknown): Promise<void> {
  if (!(await systemClipboard().writePng(png))) throw new Error("This picture can't be copied.")
}

export function showCopyMenu(
  getWindow: () => BrowserWindow | null,
  x: number,
  y: number,
  text: string
): void {
  Menu.buildFromTemplate([
    {
      label: 'Copy',
      click: () => {
        copyText(text)
      }
    }
  ]).popup({ window: getWindow() ?? undefined, x: Math.round(x), y: Math.round(y) })
}
