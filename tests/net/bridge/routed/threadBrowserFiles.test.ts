/**
 * Files a person picks on this computer for a page in the browser of a thread on another computer (#2202), across two
 * real daemons linked over a real Net session: the window's call goes to the thread's computer as `browser.view.files`,
 * staged when large; that computer checks them as a message's files, keeps them in the thread's attachment folder under
 * their own names, and asks its thread's browser for the hold's token as this device (`remote:<node>`), so the hold
 * stays bound to the device that took it. A refusal there takes the files back off its disk; a file it would not take
 * never reaches the browser.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { BrowserAutomationError } from '../../../../src/mms/browser/automation/BrowserSessionManager'
import { RemoteThreadBrowsers } from '../../../../src/mms/bridge/remote/RemoteThreadBrowsers'
import { threadAttachmentsRoot } from '../../../../src/mms/bridge/routed/threadFiles'
import type { ThreadBrowsers } from '../../../../src/mms/browser/viewer/ThreadBrowsers'
import { cleanupAll, linked } from './routerFixture'

afterAll(cleanupAll)

let t: Awaited<ReturnType<typeof linked>>
let chooseFiles: ReturnType<typeof vi.spyOn<ThreadBrowsers, 'chooseFiles'>>
const threads: string[] = []

beforeAll(async () => {
  t = await linked()
  chooseFiles = vi.spyOn(t.owner.platform.browser.views as ThreadBrowsers, 'chooseFiles')
}, 120_000)

afterAll(() => {
  for (const id of threads) rmSync(join(threadAttachmentsRoot(), id), { recursive: true, force: true })
})

function shared(name: string) {
  const thread = t.thread(name)
  threads.push(thread.id)
  return thread
}

const file = (name: string, bytes: Buffer) => ({ name, data: bytes.toString('base64') })

describe('files for a page in the browser of a thread on another computer', () => {
  it('are kept there under their own names, and the token is asked for as this device', async () => {
    chooseFiles.mockReset().mockResolvedValue({ token: 'files_0123', count: 2 })
    const thread = shared('Upload')
    const note = Buffer.from('notes for the form\n')
    // Larger than a call carries inline: it is staged first.
    const big = Buffer.alloc(300 * 1024, 'b')
    const answer = await t.dispatch('browser.view.files', {
      threadId: t.qualified(thread.id),
      viewId: 'view-1',
      holdId: 'hold_1',
      files: [file('notes.txt', note), file('data.csv', big)]
    })
    expect(answer).toEqual({ token: 'files_0123', count: 2 })
    expect(chooseFiles).toHaveBeenCalledOnce()
    const [threadId, viewId, holdId, paths, connectionId] = chooseFiles.mock.calls[0]!
    expect([threadId, viewId, holdId, connectionId]).toEqual([thread.id, 'view-1', 'hold_1', RemoteThreadBrowsers.connectionOf(t.callerNode)])
    // Each in a folder of its own in the thread's attachment folder, under the name the page sees.
    expect(paths.map((path) => basename(path))).toEqual(['notes.txt', 'data.csv'])
    for (const path of paths) expect(dirname(dirname(path))).toBe(join(threadAttachmentsRoot(), thread.id))
    expect(readFileSync(paths[0]!)).toEqual(note)
    expect(readFileSync(paths[1]!)).toEqual(big)
  }, 60_000)

  it('takes the files back off the disk when the browser refuses them, and says why', async () => {
    chooseFiles.mockReset().mockRejectedValue(new BrowserAutomationError({ code: 'not_actionable', message: 'The page is not asking for a file now.' }))
    const thread = shared('No picker')
    const refused = await t.refused(t.dispatch('browser.view.files', { threadId: t.qualified(thread.id), viewId: 'view-1', holdId: 'hold_1', files: [file('notes.txt', Buffer.from('hi'))] }))
    expect(refused).toMatchObject({ code: 'not_actionable', message: 'The page is not asking for a file now.' })
    const [, , , paths] = chooseFiles.mock.calls[0]!
    expect(existsSync(paths[0]!)).toBe(false)
  }, 60_000)

  it('refuses a file of a type it would not take with a message, before the browser is asked', async () => {
    chooseFiles.mockReset()
    const thread = shared('Types')
    const rows: Array<[string, Buffer, string]> = [
      ['setup.exe', Buffer.from('MZ\x90\x00'), 'file_unsupported'],
      ['logo.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'file_unsupported'],
      // Named as text, holding something else.
      ['notes.txt', Buffer.from([0, 1, 2, 3]), 'file_unsupported']
    ]
    for (const [name, bytes, code] of rows) {
      const refused = await t.refused(t.dispatch('browser.view.files', { threadId: t.qualified(thread.id), viewId: 'view-1', holdId: 'hold_1', files: [file(name, bytes)] }))
      expect(refused, name).toMatchObject({ code })
    }
    expect(chooseFiles).not.toHaveBeenCalled()
  }, 60_000)

  it('to a computer whose Mousse takes no files for its pages, says to update it and sends nothing', async () => {
    chooseFiles.mockReset()
    const thread = shared('Older')
    const client = t.client()
    const versions = vi.spyOn(client, 'versionsOrRefusal').mockResolvedValue({ 'browser.view.get': 1 })
    const call = vi.spyOn(client, 'call')
    try {
      const refused = await t.refused(t.dispatch('browser.view.files', { threadId: t.qualified(thread.id), viewId: 'view-1', holdId: 'hold_1', files: [file('notes.txt', Buffer.from('hi'))] }))
      expect(refused).toMatchObject({ code: 'computer_outdated', message: expect.stringMatching(/^Update Mousse on .+ to give its pages files\.$/) })
      expect(call).not.toHaveBeenCalled()
      expect(chooseFiles).not.toHaveBeenCalled()
    } finally {
      versions.mockRestore()
      call.mockRestore()
    }
  }, 60_000)
})
