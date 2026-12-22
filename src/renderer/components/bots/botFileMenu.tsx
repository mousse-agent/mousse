import { copyPathToClipboard, FileMenu, useContextMenu, type FileMenuItem, type MenuAt } from '../FileLinkMenu'
import { copyImage } from '../../lib/copyImage'
import { fileActions, reason, useBotFiles } from './BotFiles'
import type { BotFileKind } from './botFileKinds'
import { showToast } from '../ui/Toast'
import '../integrations/rowMenu.css'

/**
 * The one menu of a file in a bot's chat, on its picture, preview or chip: right-click, or the menu key (Shift+F10)
 * once it has the focus. Open, then Save as…, Show in folder and Copy path for a file of this computer; Copy image on a
 * picture; Save frame and Copy frame on a video showing a frame. A file of another computer's bot without a copy here
 * offers Open (which reads it from there) and Copy path (its place there).
 */
export type BotFileMenuTarget = {
  kind: BotFileKind | 'image'
  name: string
  /** The file here; absent for a file of another computer's bot not read yet. */
  path?: string
  /** Its place in the files folder of a bot of another computer. */
  remote?: string
  /** Open: the preview for a picture, the Files pane for anything else. */
  onOpen?(): void
  /** The picture's address once drawn (Copy image). */
  imageUrl?: string
  /** The video whose frame on screen Save frame and Copy frame take. */
  video?: () => HTMLVideoElement | null
}

/** The frame a video shows now, as PNG bytes at its own size; refused before it has one. */
async function frameBytes(video: HTMLVideoElement): Promise<Uint8Array> {
  const canvas = document.createElement('canvas')
  canvas.width = video.videoWidth
  canvas.height = video.videoHeight
  const context = canvas.getContext('2d')
  if (!context || !canvas.width || !canvas.height) throw new Error("This video has no frame to copy yet.")
  context.drawImage(video, 0, 0)
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/png'))
  if (!blob) throw new Error("This frame can't be copied.")
  return new Uint8Array(await blob.arrayBuffer())
}

/** The rows the menu offers for `target`, in order. */
export function botFileMenuItems(target: BotFileMenuTarget, failed?: (message: string) => void): FileMenuItem[] {
  const fail = (error: unknown) => failed?.(reason(error))
  const items: FileMenuItem[] = []
  if (target.onOpen) items.push({ label: 'Open', run: target.onOpen })
  const path = target.path
  if (path) {
    items.push({ label: 'Save as…', run: () => fileActions.saveAs(path, failed) })
    items.push({ label: 'Show in folder', run: () => fileActions.showInFolder(path, failed) })
  }
  if (path || target.remote) items.push({ label: 'Copy path', title: path || target.remote, run: () => copyPathToClipboard(path || target.remote!) })
  const url = target.imageUrl
  if (target.kind === 'image' && url) items.push({ label: 'Copy image', run: () => { void copyImage(url).catch(fail) } })
  const video = target.kind === 'video' ? target.video?.() : null
  if (video && video.videoWidth > 0) {
    const stem = target.name.replace(/\.[^.]+$/, '') || 'video'
    const second = Math.floor(video.currentTime)
    items.push({ label: 'Save frame…', run: () => { void frameBytes(video).then((bytes) => window.mousse.localFiles.savePicture(bytes, `${stem} ${second}s.png`)).catch(fail) } })
    items.push({ label: 'Copy frame', run: () => { void frameBytes(video).then((bytes) => window.mousse.clipboard.writeImage(bytes)).catch(fail) } })
  }
  return items
}

/** The menu at `at` for `target`. */
export function BotFileMenu({ at, target, onClose }: { at: MenuAt; target: BotFileMenuTarget; onClose(refocus: boolean): void }) {
  const host = useBotFiles()
  // A thread's chat has no line above its composer for a failed action: a toast says it there.
  const failed = host?.failed ?? ((message: string) => showToast({ key: 'file-menu-failed', tone: 'error', message }))
  return <FileMenu at={at} label={`Actions for ${target.name}`} items={botFileMenuItems(target, failed)} className={`bot-file-menu${target.kind === 'image' ? ' bot-picture-menu' : ''}`} onClose={onClose} />
}

/**
 * The menu for a file's preview or chip: spread `bind` on the element it opens from (a video's player included: its
 * controls hand a right-click to the frame around them) and render `menu` beside it. `open`: it is showing.
 */
export function useBotFileMenu(target: BotFileMenuTarget | null) {
  return useContextMenu(target ? (at, close) => <BotFileMenu at={at} target={target} onClose={close} /> : null)
}
