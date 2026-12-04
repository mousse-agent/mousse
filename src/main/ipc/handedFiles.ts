import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dialog, type BrowserWindow } from 'electron'
import type { FileAsset } from '../../shared/types'
import { readAssetInPieces, type AssetPiece } from './assetPieces'

/**
 * A file a thread's reply hands the person (`files_attach`), as the window reads it from the thread's computer
 * (`thread.handedFile`): its bytes, joined from pieces, and whether it changed since it was handed.
 */

/** One `thread.handedFile` reply. */
export type HandedFilePieceReply = AssetPiece & { changed?: boolean }

export type HandedFileAsset = FileAsset & { changed: boolean }

/** Reads the whole file piece by piece, as `request` answers each `offset`. */
export async function readHandedFileInPieces(request: (offset: number, length: number) => Promise<HandedFilePieceReply>): Promise<HandedFileAsset> {
  let changed = false
  const asset = await readAssetInPieces(async (offset, length) => {
    const piece = await request(offset, length)
    if (offset === 0) changed = piece.changed === true
    return piece
  })
  return { ...asset, changed }
}

/** A file name the save dialog may start with: the record's name, without folders or characters a system refuses. */
export function saveName(name: unknown): string {
  const base = typeof name === 'string' ? name.split(/[\\/]/).pop() ?? '' : ''
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/^[. ]+|[. ]+$/g, '').slice(0, 120)
  return clean || 'file'
}

/**
 * Saves a copy of a handed file where the person picks, starting in `folder` with the file's name. The file is read
 * first, so a file that can't be read is said before any dialog opens. The path saved to, or null when the dialog was
 * closed.
 */
export async function saveHandedFileCopy(read: () => Promise<FileAsset>, name: unknown, window: BrowserWindow | null, folder: string): Promise<string | null> {
  const asset = await read()
  const options: Electron.SaveDialogOptions = { defaultPath: join(folder, saveName(name)) }
  const picked = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
  if (picked.canceled || !picked.filePath) return null
  await writeFile(picked.filePath, asset.data)
  return picked.filePath
}
