/**
 * A page in a bot's browser, or a thread's, asks for files (the app's main process, `bots:chooseBrowserFiles`, `browser:chooseViewFiles`): this
 * computer's own open-file dialog names the site that asks and whether it takes one file or several;
 * cancelled, nothing goes; over the limits (16 files, 512 MB in all), or anything that is not a file,
 * a plain refusal and nothing goes; otherwise the paths go to the service on the window's connection,
 * and the renderer gets only the one-time token, never a path. A request that is not one is refused.
 * A thread of another computer gets the files' names and bytes instead of paths, within the limits and types a message's
 * files have there; an older computer there is named as needing an update.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { chooseBrowserViewFiles, readFileUpTo, REMOTE_FILES_LIMIT_TEXT, type BrowserViewFilesDeps } from '../src/main/ipc/browserViewFiles'
import { requestTimeoutFor } from '../src/mms/protocol/client'
import { MMS_PROTOCOL_DEFAULT_REQUEST_TIMEOUT_MS } from '../src/mms/protocol/types'
import { THREAD_FILES_MAX_BYTES } from '../src/shared/bridge/threadFiles'
import { BOT_BROWSER_FILES_LIMIT_TEXT, BOT_BROWSER_FILES_METHOD } from '../src/shared/bots/personal/browser'
import { BROWSER_VIEW_FILES_METHOD } from '../src/shared/browser/threadView'
import { qualifyId } from '../src/shared/threadRef'

const REQUEST = { botId: 'bot-aaaaaaaaaaaa', viewId: 'view-1', holdId: 'hold_1', multiple: false, site: 'upload.example.com' }

function deps(picked: { canceled?: boolean; filePaths?: string[] }, sizes: Record<string, number | 'folder'> = {}, read: Record<string, number> = {}) {
  const showOpenDialog = vi.fn(async () => ({ canceled: picked.canceled ?? false, filePaths: picked.filePaths ?? [] }))
  const request = vi.fn(async () => ({ token: 'files_0123456789ab', count: (picked.filePaths ?? []).length }))
  const stat = vi.fn(async (path: string) => {
    const size = sizes[path]
    if (size === undefined) throw new Error('missing')
    return { isFile: () => size !== 'folder', size: size === 'folder' ? 0 : size }
  })
  // What a file holds when it is read; by default what it held when it was looked at.
  const readFile = vi.fn(async (path: string, _max: number) => {
    const size = read[path] ?? sizes[path]
    if (typeof size !== 'number') throw new Error('missing')
    return Buffer.alloc(size, 'a')
  })
  return { showOpenDialog, request, stat, readFile, all: { showOpenDialog, request, stat, readFile } as unknown as BrowserViewFilesDeps }
}

describe('a page\'s file picker answered from this computer\'s own dialog', () => {
  it('carries the picker the person saw to every route, unchanged, and never drops it; a malformed one is refused', async () => {
    const paths = ['/Users/me/note.txt']
    const sizes = { '/Users/me/note.txt': 12 }
    const bot = deps({ filePaths: paths }, sizes)
    await chooseBrowserViewFiles({ ...REQUEST, chooserId: 7 }, 'botId', bot.all)
    expect(bot.request).toHaveBeenCalledWith(BOT_BROWSER_FILES_METHOD, expect.objectContaining({ chooserId: 7, paths }))
    const local = deps({ filePaths: paths }, sizes)
    await chooseBrowserViewFiles({ threadId: 'thread-1', viewId: 'view-1', holdId: 'hold_1', multiple: false, chooserId: 7 }, 'threadId', local.all)
    expect(local.request).toHaveBeenCalledWith(BROWSER_VIEW_FILES_METHOD, expect.objectContaining({ chooserId: 7, paths }))
    const remote = deps({ filePaths: paths }, sizes)
    await chooseBrowserViewFiles({ threadId: qualifyId('nod_0123456789abcdefghjkmnpqrs', 'thread-1'), viewId: 'view-1', holdId: 'hold_1', multiple: false, chooserId: 7 }, 'threadId', remote.all)
    expect(remote.request).toHaveBeenCalledWith(BROWSER_VIEW_FILES_METHOD, expect.objectContaining({ chooserId: 7, files: [expect.objectContaining({ name: 'note.txt' })] }))
    // An older view sends none: nothing is added.
    const older = deps({ filePaths: paths }, sizes)
    await chooseBrowserViewFiles(REQUEST, 'botId', older.all)
    expect(older.request.mock.calls[0]![1]).not.toHaveProperty('chooserId')
    // A refusal (the picker changed) is told as it is: the files are not sent again without the picker.
    const changed = deps({ filePaths: paths }, sizes)
    changed.request.mockRejectedValueOnce(new Error('The page is no longer asking for those files. Choose them again.'))
    expect(await chooseBrowserViewFiles({ ...REQUEST, chooserId: 7 }, 'botId', changed.all)).toEqual({ refused: 'The page is no longer asking for those files. Choose them again.' })
    expect(changed.request).toHaveBeenCalledTimes(1)
    for (const chooserId of [0, 1.5, '7', -1]) {
      const bad = deps({ filePaths: paths }, sizes)
      expect(await chooseBrowserViewFiles({ ...REQUEST, chooserId }, 'botId', bad.all)).toEqual({ refused: 'That file request is not one Mousse can answer.' })
      expect(bad.showOpenDialog).not.toHaveBeenCalled()
    }
  })

  it('a thread\'s browser sends the paths to its own method; each route takes only its own browser\'s key', async () => {
    const thread = { threadId: 'thread-1', viewId: 'view-1', holdId: 'hold_1', multiple: false }
    const fake = deps({ filePaths: ['/Users/me/note.txt'] }, { '/Users/me/note.txt': 12 })
    expect(await chooseBrowserViewFiles(thread, 'threadId', fake.all)).toEqual({ token: 'files_0123456789ab', count: 1 })
    expect(fake.request).toHaveBeenCalledWith(BROWSER_VIEW_FILES_METHOD, { threadId: 'thread-1', viewId: 'view-1', holdId: 'hold_1', paths: ['/Users/me/note.txt'] })
    const crossed = deps({ filePaths: ['/Users/me/note.txt'] }, { '/Users/me/note.txt': 12 })
    expect(await chooseBrowserViewFiles(thread, 'botId', crossed.all)).toEqual({ refused: 'That file request is not one Mousse can answer.' })
    expect(await chooseBrowserViewFiles(REQUEST, 'threadId', crossed.all)).toEqual({ refused: 'That file request is not one Mousse can answer.' })
    expect(crossed.showOpenDialog).not.toHaveBeenCalled()
  })

  it('names the site and how many files it takes, and hands the renderer only a token', async () => {
    const fake = deps({ filePaths: ['/Users/me/note.txt'] }, { '/Users/me/note.txt': 12 })
    expect(await chooseBrowserViewFiles(REQUEST, 'botId', fake.all)).toEqual({ token: 'files_0123456789ab', count: 1 })
    expect(fake.showOpenDialog).toHaveBeenCalledWith({ title: 'upload.example.com asks for a file', message: 'upload.example.com asks for a file. Only what you choose here goes to the page.', buttonLabel: 'Give to the page', properties: ['openFile'] })
    expect(fake.request).toHaveBeenCalledWith(BOT_BROWSER_FILES_METHOD, { botId: REQUEST.botId, viewId: 'view-1', holdId: 'hold_1', paths: ['/Users/me/note.txt'] })
    const several = deps({ filePaths: [] })
    await chooseBrowserViewFiles({ ...REQUEST, multiple: true }, 'botId', several.all)
    expect(several.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({ title: 'upload.example.com asks for files', properties: ['openFile', 'multiSelections'] }))
  })

  it('gives nothing when cancelled', async () => {
    const fake = deps({ canceled: true })
    expect(await chooseBrowserViewFiles(REQUEST, 'botId', fake.all)).toEqual({ cancelled: true })
    expect(fake.request).not.toHaveBeenCalled()
  })

  it('refuses in plain words over the limits, or what is not a file, and gives nothing', async () => {
    const many = Array.from({ length: 17 }, (_, index) => `/f/${index}`)
    const tooMany = deps({ filePaths: many }, Object.fromEntries(many.map((path) => [path, 1])))
    expect(await chooseBrowserViewFiles({ ...REQUEST, multiple: true }, 'botId', tooMany.all)).toEqual({ refused: BOT_BROWSER_FILES_LIMIT_TEXT })
    const tooLarge = deps({ filePaths: ['/f/a', '/f/b'] }, { '/f/a': 300 * 1024 * 1024, '/f/b': 300 * 1024 * 1024 })
    expect(await chooseBrowserViewFiles({ ...REQUEST, multiple: true }, 'botId', tooLarge.all)).toEqual({ refused: 'Choose at most 16 files, 512 MB in all.' })
    const folder = deps({ filePaths: ['/f/folder'] }, { '/f/folder': 'folder' })
    expect(await chooseBrowserViewFiles(REQUEST, 'botId', folder.all)).toEqual({ refused: 'folder is not a file Mousse can give the page.' })
    const two = deps({ filePaths: ['/f/a', '/f/b'] }, { '/f/a': 1, '/f/b': 1 })
    expect(await chooseBrowserViewFiles(REQUEST, 'botId', two.all)).toEqual({ refused: 'The page takes one file here.' })
    for (const fake of [tooMany, tooLarge, folder, two]) expect(fake.request).not.toHaveBeenCalled()
  })

  it('says what the service refused, and refuses a request that is not one without opening a dialog', async () => {
    const fake = deps({ filePaths: ['/Users/me/note.txt'] }, { '/Users/me/note.txt': 12 })
    fake.request.mockRejectedValueOnce({ code: 'not_actionable', message: 'The page is not asking for a file now.' })
    expect(await chooseBrowserViewFiles(REQUEST, 'botId', fake.all)).toEqual({ refused: 'The page is not asking for a file now.' })
    const forged = deps({ filePaths: ['/etc/passwd'] }, { '/etc/passwd': 1 })
    expect(await chooseBrowserViewFiles({ ...REQUEST, paths: ['/etc/passwd'] }, 'botId', forged.all)).toEqual({ refused: 'That file request is not one Mousse can answer.' })
    expect(forged.showOpenDialog).not.toHaveBeenCalled()
    // A site name that is not a host is not shown.
    const odd = deps({ canceled: true })
    await chooseBrowserViewFiles({ ...REQUEST, site: '<b>bank</b>' }, 'botId', odd.all)
    expect(odd.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({ title: 'The page asks for a file' }))
  })
})

describe("a page of another computer's thread asks for files", () => {
  const REMOTE = { threadId: qualifyId('nod_0123456789abcdefghjkmnpqrs', 'thread-1'), viewId: 'view-1', holdId: 'hold_1', multiple: true }

  it("sends the files' names and bytes, never a path, and hands the renderer only the token", async () => {
    const fake = deps({ filePaths: ['/Users/me/note.txt', '/Users/me/clip.mp4'] }, { '/Users/me/note.txt': 3, '/Users/me/clip.mp4': 4 })
    expect(await chooseBrowserViewFiles(REMOTE, 'threadId', fake.all)).toEqual({ token: 'files_0123456789ab', count: 2 })
    expect(fake.request).toHaveBeenCalledExactlyOnceWith(BROWSER_VIEW_FILES_METHOD, {
      threadId: REMOTE.threadId,
      viewId: 'view-1',
      holdId: 'hold_1',
      files: [{ name: 'note.txt', data: Buffer.from('aaa').toString('base64') }, { name: 'clip.mp4', data: Buffer.from('aaaa').toString('base64') }]
    })
    // Each read stops one byte past what is left of the limit.
    expect(fake.readFile.mock.calls).toEqual([['/Users/me/note.txt', THREAD_FILES_MAX_BYTES], ['/Users/me/clip.mp4', THREAD_FILES_MAX_BYTES - 3]])
  })

  it('refuses a file that grew past the limit after it was looked at, and sends nothing', async () => {
    const fake = deps({ filePaths: ['/f/log.txt'] }, { '/f/log.txt': 10 }, { '/f/log.txt': THREAD_FILES_MAX_BYTES + 1 })
    expect(await chooseBrowserViewFiles(REMOTE, 'threadId', fake.all)).toEqual({ refused: REMOTE_FILES_LIMIT_TEXT })
    expect(fake.request).not.toHaveBeenCalled()
  })

  it("waits for the upload as long as a message's, not the default minute", () => {
    expect(requestTimeoutFor('browser.view.files')).toBeGreaterThan(MMS_PROTOCOL_DEFAULT_REQUEST_TIMEOUT_MS)
  })

  it('refuses, before reading anything, what that computer would not take', async () => {
    // The limits and types of a message's files there: 10 files, 18 MB in all, no programs, no SVG.
    const eleven = Array.from({ length: 11 }, (_, index) => `/f/${index}.txt`)
    const rows: Array<[string, { filePaths: string[] }, Record<string, number>, string]> = [
      ['eleven files', { filePaths: eleven }, Object.fromEntries(eleven.map((path) => [path, 1])), REMOTE_FILES_LIMIT_TEXT],
      ['over 18 MB', { filePaths: ['/f/a.pdf', '/f/b.pdf'] }, { '/f/a.pdf': 10 * 1024 * 1024, '/f/b.pdf': 9 * 1024 * 1024 }, REMOTE_FILES_LIMIT_TEXT],
      ['a program', { filePaths: ['/f/setup.exe'] }, { '/f/setup.exe': 1 }, 'setup.exe is not a type Mousse gives a page on another computer.'],
      ['an SVG', { filePaths: ['/f/logo.svg'] }, { '/f/logo.svg': 1 }, 'logo.svg is not a type Mousse gives a page on another computer.'],
      ['no extension', { filePaths: ['/f/README'] }, { '/f/README': 1 }, 'README is not a type Mousse gives a page on another computer.']
    ]
    for (const [label, picked, sizes, text] of rows) {
      const fake = deps(picked, sizes)
      expect(await chooseBrowserViewFiles(REMOTE, 'threadId', fake.all), label).toEqual({ refused: text })
      expect(fake.readFile, label).not.toHaveBeenCalled()
      expect(fake.request, label).not.toHaveBeenCalled()
    }
  })

  it('says what that computer said: an older Mousse there needs an update', async () => {
    const fake = deps({ filePaths: ['/Users/me/note.txt'] }, { '/Users/me/note.txt': 3 })
    fake.request.mockRejectedValueOnce({ code: 'computer_outdated', message: 'Update Mousse on Studio to give its pages files.' })
    expect(await chooseBrowserViewFiles(REMOTE, 'threadId', fake.all)).toEqual({ refused: 'Update Mousse on Studio to give its pages files.' })
  })
})

describe('reading a chosen file up to a limit', () => {
  it('reads at most one byte past the limit, the whole of a smaller file, and closes it either way', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'mousse-read-up-to-'))
    const path = join(folder, 'ten.txt')
    writeFileSync(path, '0123456789')
    expect((await readFileUpTo(path, 4)).toString()).toBe('01234')
    expect((await readFileUpTo(path, 10)).toString()).toBe('0123456789')
    expect((await readFileUpTo(path, 100)).toString()).toBe('0123456789')
    await expect(readFileUpTo(join(folder, 'missing.txt'), 4)).rejects.toThrow()
    // Nothing still holds the file open (Windows refuses to remove an open one).
    rmSync(folder, { recursive: true })
  })
})
