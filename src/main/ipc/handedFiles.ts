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

/** The version of a file a window showed: its size and write time, as read. */
export interface HandedFileVersion { size: number; mtimeMs?: number }

/** The version a window names, or undefined for anything that isn't one (no preview was read). */
function versionOf(value: unknown): HandedFileVersion | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { size, mtimeMs } = value as Record<string, unknown>
  if (typeof size !== 'number' || !Number.isFinite(size)) return undefined
  return { size, ...(typeof mtimeMs === 'number' && Number.isFinite(mtimeMs) ? { mtimeMs } : {}) }
}

/**
 * Saves a copy of a handed file where the person picks, starting in `folder` with the file's name. The file is read
 * first, so a file that can't be read is said before any dialog opens. When the window showed a version (`shown`) and
 * the file is no longer that version, nothing is saved and the person is told, so a copy is never of a version they
 * didn't see. The path saved to, or null when the dialog was closed.
 */
export async function saveHandedFileCopy(read: () => Promise<FileAsset>, name: unknown, window: BrowserWindow | null, folder: string, shown?: unknown): Promise<string | null> {
  const asset = await read()
  const seen = versionOf(shown)
  if (seen && (seen.size !== asset.size || seen.mtimeMs !== asset.mtimeMs))
    throw new Error(`${saveName(name)} changed since you opened it. Open it again to see this version, then save.`)
  const options: Electron.SaveDialogOptions = { defaultPath: join(folder, saveName(name)) }
  const picked = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
  if (picked.canceled || !picked.filePath) return null
  await writeFile(picked.filePath, asset.data)
  return picked.filePath
}
