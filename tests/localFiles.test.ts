/**
 * A file or folder of this computer that a bot's chat names (src/main/localFiles.ts): shown selected in its folder,
 * opened (a folder), or saved as a copy where the person picks. Each takes only an existing one by its absolute
 * path; a copy takes a file only.
 * Real files on disk; Electron's shell and dialog are stand-ins.
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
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
  it.each(nowhere)('refuses %s', async (_what, path) => {
    await expect(showFileInFolder(path())).rejects.toThrow()
    expect(electron.shell.showItemInFolder).not.toHaveBeenCalled()
  })
})

describe('openLocalPath', () => {
  it('leaves a file to the window, and opens nothing', async () => {
    expect(await openLocalPath(picture)).toBe('file')
    expect(electron.shell.openPath).not.toHaveBeenCalled()
  })
  it('on macOS shows a folder that may be an app selected, and never opens it', async () => {
    const app = join(folder, 'Tool.app')
    mkdirSync(app)
    expect(await openLocalPath(app, 'darwin')).toBe('folder')
    expect(electron.shell.openPath).not.toHaveBeenCalled()
    expect(electron.shell.showItemInFolder).toHaveBeenCalledWith(app)
  })
  it.each(nowhere)('refuses %s', async (_what, path) => {
    await expect(openLocalPath(path())).rejects.toThrow()
    expect(electron.shell.openPath).not.toHaveBeenCalled()
  })
})

describe('saveFileCopy', () => {
  it.each(refused)('refuses %s, before any dialog', async (_what, path) => {
    await expect(saveFileCopy(path(), null, folder)).rejects.toThrow()
    expect(electron.dialog.showSaveDialog).not.toHaveBeenCalled()
  })
})

describe('localFileStamp', () => {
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

  it.each([
    ['a folder that is not a bot\'s files folder', () => folder],
    ['a relative folder', () => 'bots/files/bot-1'],
    ['a bot files folder that is not there', () => join(folder, 'bots', 'files', 'gone')]
  ])('keeps nothing in %s', async (_what, where) => {
    await expect(writeFilePreview(where(), pdf, preview)).rejects.toThrow()
    await expect(readFilePreview(where(), pdf)).rejects.toThrow()
    expect(existsSync(join(folder, '.mousse-previews'))).toBe(false)
  })
})

describe('savePictureBytes', () => {
  it('keeps a name from leaving the folder it starts in', async () => {
    electron.dialog.showSaveDialog.mockResolvedValue({ canceled: true, filePath: '' })
    expect(await savePictureBytes(new Uint8Array([1]), '../../etc/frame.png', null, '/home/me/Downloads')).toBeNull()
    expect(electron.dialog.showSaveDialog.mock.calls[0]![0]).toMatchObject({ defaultPath: join('/home/me/Downloads', 'frame.png') })
  })
})
