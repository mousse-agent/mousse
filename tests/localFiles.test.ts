/**
 * A file or folder of this computer that a bot's chat names (src/main/localFiles.ts): shown selected in its folder,
 * opened (a folder), or saved as a copy where the person picks. Each takes only an existing one by its absolute
 * path; a copy takes a file only.
 * Real files on disk; Electron's shell and dialog are stand-ins.
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({
  shell: { showItemInFolder: vi.fn(), openPath: vi.fn() },
  dialog: { showSaveDialog: vi.fn() }
}))
vi.mock('electron', () => electron)

const { localFileStamp, openLocalPath, readFilePreview, saveFileCopy, savePictureBytes, showFileInFolder, writeFilePreview } = await import('../src/main/localFiles')

let folder: string
let picture: string
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'mousse-local-files-'))
  picture = join(folder, 'chip-clouds-boy.png')
  writeFileSync(picture, Buffer.from([137, 80, 78, 71, 1, 2, 3]))
  mkdirSync(join(folder, 'pictures.png'))
  electron.shell.openPath.mockReset().mockResolvedValue('')
  for (const mock of [electron.shell.showItemInFolder, electron.dialog.showSaveDialog]) mock.mockReset()
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

// Everything but an existing file or folder by its absolute path is refused, and nothing is shown, opened or saved.
const nowhere: Array<[string, () => unknown]> = [
  ['a relative path', () => 'chip-clouds-boy.png'],
  ['a file that is not there', () => join(folder, 'gone.png')],
  ['a path with a NUL', () => `${picture}\0.png`],
  ['not a string', () => ({ path: picture })]
]
// Saving a copy takes a file only, and refuses a folder too.
const refused: Array<[string, () => unknown]> = [...nowhere, ['a folder', () => join(folder, 'pictures.png')]]

describe('showFileInFolder', () => {
  it('selects an existing file, or an existing folder, in the folder it is in', async () => {
    await showFileInFolder(picture)
    expect(electron.shell.showItemInFolder).toHaveBeenCalledWith(picture)
    await showFileInFolder(join(folder, 'pictures.png'))
    expect(electron.shell.showItemInFolder).toHaveBeenLastCalledWith(join(folder, 'pictures.png'))
  })
  it.each(nowhere)('refuses %s', async (_what, path) => {
    await expect(showFileInFolder(path())).rejects.toThrow()
    expect(electron.shell.showItemInFolder).not.toHaveBeenCalled()
  })
  it('says a path with nothing at it by its name', async () => {
    await expect(showFileInFolder(join(folder, 'gone.png'))).rejects.toThrow("Can't find gone.png. It may have been moved or deleted.")
  })
})

describe('openLocalPath', () => {
  it('leaves a file to the window, and opens nothing', async () => {
    expect(await openLocalPath(picture)).toBe('file')
    expect(electron.shell.openPath).not.toHaveBeenCalled()
  })
  it('opens a folder in the file manager, one with a dot or a space in its name too', async () => {
    const net = join(folder, '.mousse', 'net keys')
    mkdirSync(net, { recursive: true })
    expect(await openLocalPath(net, 'win32')).toBe('folder')
    expect(electron.shell.openPath).toHaveBeenCalledWith(net)
    expect(await openLocalPath(join(folder, '.mousse'), 'darwin')).toBe('folder')
    expect(electron.shell.openPath).toHaveBeenLastCalledWith(join(folder, '.mousse'))
  })
  it('on macOS shows a folder that may be an app selected, and never opens it', async () => {
    const app = join(folder, 'Tool.app')
    mkdirSync(app)
    expect(await openLocalPath(app, 'darwin')).toBe('folder')
    expect(electron.shell.openPath).not.toHaveBeenCalled()
    expect(electron.shell.showItemInFolder).toHaveBeenCalledWith(app)
  })
  it('says a folder the file manager could not open', async () => {
    electron.shell.openPath.mockResolvedValue('Failed to open path')
    await expect(openLocalPath(join(folder, 'pictures.png'), 'win32')).rejects.toThrow("Can't open pictures.png.")
  })
  it.each(nowhere)('refuses %s', async (_what, path) => {
    await expect(openLocalPath(path())).rejects.toThrow()
    expect(electron.shell.openPath).not.toHaveBeenCalled()
  })
})

describe('saveFileCopy', () => {
  it('copies the file where the person picks, starting in the folder given with its own name', async () => {
    const target = join(folder, 'saved.png')
    electron.dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: target })
    expect(await saveFileCopy(picture, null, '/home/me/Downloads')).toBe(target)
    expect(electron.dialog.showSaveDialog.mock.calls[0]![0]).toEqual({ defaultPath: join('/home/me/Downloads', 'chip-clouds-boy.png') })
    expect(readFileSync(target)).toEqual(readFileSync(picture))
  })
  it('does nothing when the dialog is closed', async () => {
    electron.dialog.showSaveDialog.mockResolvedValue({ canceled: true, filePath: '' })
    expect(await saveFileCopy(picture, null, folder)).toBeNull()
  })
  it.each(refused)('refuses %s, before any dialog', async (_what, path) => {
    await expect(saveFileCopy(path(), null, folder)).rejects.toThrow()
    expect(electron.dialog.showSaveDialog).not.toHaveBeenCalled()
  })
  it('says a folder is a folder', async () => {
    await expect(saveFileCopy(join(folder, 'pictures.png'), null, folder)).rejects.toThrow('That is a folder, not a file.')
  })
})

describe('localFileStamp', () => {
  it('gives a file\'s size and write time', async () => {
    const stamp = await localFileStamp(picture)
    expect(stamp.size).toBe(7)
    expect(stamp.mtimeMs).toBeGreaterThan(0)
  })
  it.each(refused)('refuses %s', async (_what, path) => {
    await expect(localFileStamp(path())).rejects.toThrow()
  })
})

// A bot's drawn file previews, kept in its files folder by the file's path, size and write time.
describe('file previews', () => {
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
  let bot: string
  let pdf: string
  beforeEach(() => {
    bot = join(folder, 'profiles', 'p1', 'bots', 'files', 'bot-1')
    mkdirSync(bot, { recursive: true })
    pdf = join(bot, 'report.pdf')
    writeFileSync(pdf, '%PDF-1.7 three pages')
  })
  const preview = { pages: 3, width: 640, height: 905, mimeType: 'image/jpeg' as const, data: JPEG }

  it('keeps a preview in a hidden folder of the bot\'s files folder and reads it back', async () => {
    expect(await readFilePreview(bot, pdf)).toBeNull()
    await writeFilePreview(bot, pdf, preview)
    expect(readdirSync(join(bot, '.mousse-previews'))).toHaveLength(1)
    const kept = await readFilePreview(bot, pdf)
    expect(kept).toMatchObject({ pages: 3, width: 640, height: 905, mimeType: 'image/jpeg' })
    expect([...kept!.data]).toEqual([...JPEG])
  })

  it('never shows the preview of a file as it was once the file changed', async () => {
    await writeFilePreview(bot, pdf, preview)
    writeFileSync(pdf, '%PDF-1.7 now four pages')
    expect(await readFilePreview(bot, pdf)).toBeNull()
    await writeFilePreview(bot, pdf, preview)
    // Same size, newer write time: still another file.
    utimesSync(pdf, new Date(), new Date(Date.now() + 60_000))
    expect(await readFilePreview(bot, pdf)).toBeNull()
  })

  // The bot may write in its own folder, so it can plant a link where a preview is kept.
  const keyOf = (file: string) => createHash('sha256').update(`${resolve(file)}\n${statSync(file).size}\n${statSync(file).mtimeMs}`).digest('hex').slice(0, 40)

  // Making a link on Windows needs rights a test run lacks.
  it.skipIf(process.platform === 'win32')('writes over a link left at a preview\'s place, never through it', async () => {
    const outside = join(folder, 'settings.json')
    writeFileSync(outside, '{"keep":true}')
    mkdirSync(join(bot, '.mousse-previews'))
    const kept = join(bot, '.mousse-previews', `${keyOf(pdf)}.json`)
    symlinkSync(outside, kept)
    await writeFilePreview(bot, pdf, preview)
    expect(readFileSync(outside, 'utf8')).toBe('{"keep":true}')
    expect(lstatSync(kept).isSymbolicLink()).toBe(false)
    expect((await readFilePreview(bot, pdf))?.pages).toBe(3)
    expect(readdirSync(join(bot, '.mousse-previews'))).toEqual([`${keyOf(pdf)}.json`])
  })

  it.skipIf(process.platform === 'win32')('keeps nothing when the previews folder is a link, and reads no preview through a link', async () => {
    const elsewhere = join(folder, 'elsewhere')
    mkdirSync(elsewhere)
    symlinkSync(elsewhere, join(bot, '.mousse-previews'))
    await expect(writeFilePreview(bot, pdf, preview)).rejects.toThrow()
    expect(readdirSync(elsewhere)).toEqual([])
    rmSync(join(bot, '.mousse-previews'))
    mkdirSync(join(bot, '.mousse-previews'))
    const real = join(folder, 'preview.json')
    writeFileSync(real, JSON.stringify({ width: 1, height: 1, mimeType: 'image/jpeg', data: Buffer.from(JPEG).toString('base64') }))
    symlinkSync(real, join(bot, '.mousse-previews', `${keyOf(pdf)}.json`))
    expect(await readFilePreview(bot, pdf)).toBeNull()
  })

  it('reads no kept preview larger than one it would keep', async () => {
    mkdirSync(join(bot, '.mousse-previews'))
    writeFileSync(join(bot, '.mousse-previews', `${keyOf(pdf)}.json`), JSON.stringify({ width: 1, height: 1, mimeType: 'image/jpeg', data: 'A'.repeat(4 * 1024 * 1024) }))
    expect(await readFilePreview(bot, pdf)).toBeNull()
  })

  it('keeps nothing drawn from the file as it was before it changed', async () => {
    const before = { size: statSync(pdf).size, mtimeMs: statSync(pdf).mtimeMs }
    writeFileSync(pdf, '%PDF-1.7 rewritten while it was drawn')
    await writeFilePreview(bot, pdf, preview, before)
    expect(existsSync(join(bot, '.mousse-previews'))).toBe(false)
    const now = { size: statSync(pdf).size, mtimeMs: statSync(pdf).mtimeMs }
    await writeFilePreview(bot, pdf, preview, now)
    expect(await readFilePreview(bot, pdf, before)).toBeNull()
    expect((await readFilePreview(bot, pdf, now))?.pages).toBe(3)
  })

  it.each([
    ['a folder that is not a bot\'s files folder', () => folder],
    ['a relative folder', () => 'bots/files/bot-1'],
    ['a bot files folder that is not there', () => join(folder, 'bots', 'files', 'gone')]
  ])('keeps nothing in %s', async (_what, where) => {
    await expect(writeFilePreview(where(), pdf, preview)).rejects.toThrow()
    await expect(readFilePreview(where(), pdf)).rejects.toThrow()
    expect(existsSync(join(folder, '.mousse-previews'))).toBe(false)
  })

  it.each([
    ['bytes that are not the picture type named', { ...preview, data: new Uint8Array([1, 2, 3]) }],
    ['a PNG named a JPEG', { ...preview, data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]) }],
    ['no size', { ...preview, width: 0 }],
    ['no bytes', { ...preview, data: new Uint8Array() }],
    ['bytes that are not bytes', { ...preview, data: 'abc' }]
  ])('refuses a preview of %s', async (_what, value) => {
    await expect(writeFilePreview(bot, pdf, value)).rejects.toThrow('Not a preview.')
    expect(existsSync(join(bot, '.mousse-previews'))).toBe(false)
  })
})

describe('savePictureBytes', () => {
  it('saves a frame where the person picks, starting with the name given', async () => {
    const target = join(folder, 'frame.png')
    electron.dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: target })
    expect(await savePictureBytes(new Uint8Array([137, 80, 78, 71]), 'clip 3s.png', null, '/home/me/Downloads')).toBe(target)
    expect(electron.dialog.showSaveDialog.mock.calls[0]![0]).toMatchObject({ defaultPath: join('/home/me/Downloads', 'clip 3s.png') })
    expect([...readFileSync(target)]).toEqual([137, 80, 78, 71])
  })
  it('keeps a name from leaving the folder it starts in', async () => {
    electron.dialog.showSaveDialog.mockResolvedValue({ canceled: true, filePath: '' })
    expect(await savePictureBytes(new Uint8Array([1]), '../../etc/frame.png', null, '/home/me/Downloads')).toBeNull()
    expect(electron.dialog.showSaveDialog.mock.calls[0]![0]).toMatchObject({ defaultPath: join('/home/me/Downloads', 'frame.png') })
  })
})
