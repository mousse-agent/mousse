import { randomUUID } from 'node:crypto'
import { open, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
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

/** One piece of a handed file Save as… asks for at a time: a large file is written a piece at a time, never held whole. */
export const HANDED_FILE_SAVE_PIECE_BYTES = 1024 * 1024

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

const changedSince = (name: unknown) => new Error(`${saveName(name)} changed since you opened it. Open it again to see this version, then save.`)
const changedWhileSaving = (name: unknown) => new Error(`${saveName(name)} changed while it was being saved. Try again.`)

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
    throw changedSince(name)
  const options: Electron.SaveDialogOptions = { defaultPath: join(folder, saveName(name)) }
  const picked = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
  if (picked.canceled || !picked.filePath) return null
  await writeFile(picked.filePath, asset.data)
  return picked.filePath
}

/**
 * Saves a copy of a handed file where the person picks, read from the thread's computer a piece at a time
 * (`HANDED_FILE_SAVE_PIECE_BYTES`) and written straight to disk, so a file of any size that computer hands out is
 * saved without being held whole here. The first piece is read before the dialog opens, so a file that can't be read,
 * or is no longer the version the window showed (`shown`), is said before anything is asked. The copy is written
 * beside the picked path and put in its place only once whole; a file that changes on the way leaves nothing.
 * The path saved to, or null when the dialog was closed.
 */
export async function saveHandedFileInPages(request: (offset: number, length: number) => Promise<HandedFilePieceReply>, name: unknown, window: BrowserWindow | null, folder: string, shown?: unknown): Promise<string | null> {
  const first = await request(0, HANDED_FILE_SAVE_PIECE_BYTES)
  const { size, mtimeMs } = first
  if (!Number.isSafeInteger(size) || size < 0) throw new Error(`The other computer sent an unreadable ${saveName(name)}.`)
  const seen = versionOf(shown)
  if (seen && (seen.size !== size || seen.mtimeMs !== mtimeMs)) throw changedSince(name)
  const head = Buffer.from(first.data, 'base64')
  if (head.length !== Math.min(HANDED_FILE_SAVE_PIECE_BYTES, size)) throw changedWhileSaving(name)
  const options: Electron.SaveDialogOptions = { defaultPath: join(folder, saveName(name)) }
  const picked = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
  if (picked.canceled || !picked.filePath) return null
  const target = picked.filePath
  const partial = join(dirname(target), `.${basename(target)}.${randomUUID()}.part`)
  const handle = await open(partial, 'wx', 0o600)
  let done = false
  try {
    await handle.write(head, 0, head.length, 0)
    for (let offset = head.length; offset < size;) {
      const piece = await request(offset, HANDED_FILE_SAVE_PIECE_BYTES)
      const bytes = Buffer.from(piece.data, 'base64')
      // Pieces of two versions would make a file that never was.
      if (piece.size !== size || piece.mtimeMs !== mtimeMs || bytes.length !== Math.min(HANDED_FILE_SAVE_PIECE_BYTES, size - offset)) throw changedWhileSaving(name)
      await handle.write(bytes, 0, bytes.length, offset)
      offset += bytes.length
    }
    await handle.close()
    await rename(partial, target)
    done = true
    return target
  } finally {
    if (!done) {
      await handle.close().catch(() => undefined)
      await rm(partial, { force: true }).catch(() => undefined)
    }
  }
}
